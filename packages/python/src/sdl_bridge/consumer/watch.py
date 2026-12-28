"""``watch``: keep snapshots and artifacts in sync until interrupted.

One background thread per connector (HTTP/SSE, file, command) and per document
watcher. Each source's artifact pipeline is serialized by a per-source lock;
distinct sources run concurrently and fail in isolation. Behavior mirrors the JS
``BridgeCoordinator.start()``.
"""

from __future__ import annotations

import codecs
import fnmatch
import json
import logging
import os
import random as _random
import re
import socket
import threading
from collections.abc import Callable, Collection, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import watchfiles

from ..errors import ConnectorError
from .config import (
    CommandEndpoint,
    ConsumerConfig,
    FileEndpoint,
    HttpEndpoint,
    SourceConfig,
    resolve_headers,
    resolve_path,
)
from .documents import EXCLUDED_SEGMENTS, expand_braces
from .lockfile import LockEntry, hash_bytes, match_sdl_snapshot, read_lockfile
from .sources import (
    DEFAULT_FETCH_TIMEOUT_S,
    NotEventStreamError,
    SdlPayload,
    etag_for,
    fetch_http,
    fetch_sdl,
    is_sha256_hex,
    is_static_sdl_url,
    open_event_stream,
)
from .sse import SseMessage, SseParser, compute_backoff_delay
from .sync import SyncOutcome, local_state_is_current, sync_payload
from .validate import generated_paths

logger = logging.getLogger("sdl_bridge.consumer")

DEFAULT_POLL_INTERVAL_MS = 5_000
DEFAULT_DEBOUNCE_MS = 200
# The producer sends a heartbeat every 15s; a stream silent for this long is
# treated as dead and reconnected (with a catch-up fetch).
SSE_IDLE_TIMEOUT_S = 60.0
# How often an idle file watcher wakes up; the first wake-up marks it as attached.
_WATCH_TICK_MS = 1_000
_DOCUMENT_SUFFIXES = frozenset({".graphql", ".gql", ".py"})
_GLOB_MAGIC = re.compile(r"[*?\[]")

Reason = Literal["initial", "event", "poll", "catchup"]
OnSchema = Callable[[SdlPayload, Reason], None]
OnUnchanged = Callable[[str, Reason], bool]


class _Unset:
    pass


_UNSET = _Unset()


@dataclass(frozen=True)
class _Unchanged:
    hash: str | None


def _real(path: Path | str) -> Path:
    """Symlink-resolved absolute path: watch events report paths under real roots."""
    return Path(os.path.realpath(path))


class _Worker:
    """A daemon thread that runs until the shared stop event is set."""

    def __init__(self, label: str, stop: threading.Event) -> None:
        self.label = label
        self._stop = stop
        self._thread: threading.Thread | None = None

    @property
    def stopped(self) -> bool:
        return self._stop.is_set()

    def start(self) -> None:
        self._thread = threading.Thread(
            target=self._main, name=f"sdl-bridge-{self.label}", daemon=True
        )
        self._thread.start()

    def interrupt(self) -> None:
        """Unblock pending I/O after the stop event is set."""

    def join(self, timeout_s: float) -> None:
        if self._thread is not None:
            self._thread.join(timeout_s)

    def _main(self) -> None:
        try:
            self.run()
        except Exception as exc:  # noqa: BLE001 - a watcher must never crash silently
            self._report(exc)

    def run(self) -> None:
        raise NotImplementedError

    def _report(self, exc: BaseException) -> None:
        if not self.stopped:
            logger.warning("[%s] %s", self.label, exc)


# --- HTTP / SSE -------------------------------------------------------------


def _socket_of(response: Any) -> socket.socket | None:
    """The socket under a urllib response, used to bound reads and to unblock them."""
    raw = getattr(getattr(response, "fp", None), "raw", None)
    sock = getattr(raw, "_sock", None)
    return sock if isinstance(sock, socket.socket) else None


class HttpWatcher(_Worker):
    """Follow a v1 base URL over SSE with ETag catch-up, or poll a static SDL URL.

    The initial fetch is conditional on the lockfile hash. On disconnect it
    reconnects with jittered backoff and fetches before every reconnect, so
    events missed while the stream was down are never lost. An endpoint without
    ``/v1/events`` falls back to ETag polling.
    """

    def __init__(
        self,
        label: str,
        endpoint: HttpEndpoint,
        *,
        stop: threading.Event,
        environ: Mapping[str, str],
        initial_hash: str | None,
        on_schema: OnSchema,
        on_unchanged: OnUnchanged,
        timeout_s: float | None = None,
        poll_interval_s: float | None = None,
        random: Callable[[], float] = _random.random,
    ) -> None:
        super().__init__(label, stop)
        self.endpoint = endpoint
        self._environ = environ
        self._on_schema = on_schema
        self._on_unchanged = on_unchanged
        if timeout_s is None:
            timeout_s = (
                endpoint.timeout_ms / 1000
                if endpoint.timeout_ms is not None
                else DEFAULT_FETCH_TIMEOUT_S
            )
        if poll_interval_s is None:
            poll_interval_s = (endpoint.poll_interval_ms or DEFAULT_POLL_INTERVAL_MS) / 1000
        self._timeout_s = timeout_s
        self._poll_interval_s = poll_interval_s
        self._random = random
        self._last_hash = initial_hash
        self._last_etag: str | None = None
        self._static = is_static_sdl_url(endpoint.url)
        self._response: Any = None
        self._response_lock = threading.Lock()

    @property
    def is_static(self) -> bool:
        return self._static

    @property
    def last_hash(self) -> str | None:
        return self._last_hash

    def fetch_once(
        self, *, force: bool = False, etag_hash: str | None | _Unset = _UNSET
    ) -> SdlPayload | _Unchanged:
        """One GET; sends ``If-None-Match`` unless *force*.

        Prefers the server's own last ETag (static hosts often use opaque ETags)
        unless an explicit *etag_hash* is given; ``None`` sends no condition.
        """
        conditional = self._last_hash if isinstance(etag_hash, _Unset) else etag_hash
        if_none_match: str | None = None
        if not force:
            if isinstance(etag_hash, _Unset) and self._last_etag is not None:
                if_none_match = self._last_etag
            elif conditional is not None and is_sha256_hex(conditional):
                if_none_match = etag_for(conditional)
        result = fetch_http(
            self.endpoint,
            self._environ,
            timeout_s=self._timeout_s,
            if_none_match=if_none_match,
        )
        if result.payload is None:
            if result.etag is not None:
                self._last_etag = result.etag
            return _Unchanged(conditional)
        return result.payload

    def refresh(
        self,
        reason: Reason,
        *,
        force: bool = False,
        etag_hash: str | None | _Unset = _UNSET,
    ) -> None:
        if self.stopped:
            return
        outcome = self.fetch_once(force=force, etag_hash=etag_hash)
        if isinstance(outcome, _Unchanged):
            digest = outcome.hash or self._last_hash
            if digest is not None:
                self._last_hash = digest
            if not force and not self._on_unchanged(digest or "", reason):
                # Local artifacts are missing or tampered: download unconditionally.
                self.refresh(reason, force=True)
            return
        self._on_schema(outcome, reason)
        # Only after the pipeline accepted it, so a failed write is retried.
        # Remembering the ETag of a failed update would turn every retry into a 304.
        self._last_hash = outcome.hash
        self._last_etag = outcome.etag

    def run(self) -> None:
        try:
            self.refresh("initial")
        except Exception as exc:  # noqa: BLE001
            self._report(exc)
        if self.stopped:
            return
        if self._static:
            self._poll_loop()
        else:
            self._stream_loop()

    def interrupt(self) -> None:
        with self._response_lock:
            response = self._response
        if response is None:
            return
        sock = _socket_of(response)
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def _poll_loop(self) -> None:
        while not self._stop.wait(self._poll_interval_s):
            try:
                self.refresh("poll")
            except Exception as exc:  # noqa: BLE001
                self._report(exc)

    def _stream_loop(self) -> None:
        attempt = 0
        first = True
        while not self.stopped:
            if not first:
                delay_ms = compute_backoff_delay(attempt, self._random)
                attempt += 1
                logger.debug("[%s] reconnecting in %dms", self.label, delay_ms)
                if self._stop.wait(delay_ms / 1000):
                    return
                try:
                    self.refresh("catchup")
                except Exception as exc:  # noqa: BLE001
                    self._report(exc)
                if self.stopped:
                    return
            first = False
            try:
                if self._read_stream():
                    attempt = 0
            except NotEventStreamError as exc:
                if self.stopped:
                    return
                self._static = True
                logger.warning(
                    "[%s] %s does not expose /v1/events (%s); falling back to ETag "
                    "polling every %gs",
                    self.label,
                    self.endpoint.url,
                    exc,
                    self._poll_interval_s,
                )
                try:
                    self.refresh("poll")
                except Exception as poll_exc:  # noqa: BLE001
                    self._report(poll_exc)
                self._poll_loop()
                return
            except Exception as exc:  # noqa: BLE001
                self._report(exc)

    def _read_stream(self) -> bool:
        """Consume one SSE connection; True once it delivered ``connected``."""
        response = open_event_stream(self.endpoint, self._environ, self._timeout_s)
        with self._response_lock:
            self._response = response
        connected = False
        try:
            if self.stopped:
                return False
            sock = _socket_of(response)
            if sock is not None:
                sock.settimeout(SSE_IDLE_TIMEOUT_S)
            decoder = codecs.getincrementaldecoder("utf-8")("replace")
            parser = SseParser()
            while not self.stopped:
                try:
                    chunk = response.read1(65536)
                except Exception as exc:  # socket, TLS or chunked-encoding errors
                    if self.stopped:
                        return connected
                    raise ConnectorError(
                        f"Event stream from {self.endpoint.url} failed: {exc}"
                    ) from exc
                messages = parser.push(decoder.decode(chunk, final=not chunk))
                if not chunk:
                    # A server may close right after its last event, without the
                    # blank line. stop() also ends the stream; ignore that tail.
                    messages += [] if self.stopped else parser.flush()
                for message in messages:
                    if self._handle(message):
                        connected = True
                    if self.stopped:
                        return connected
                if not chunk:
                    break
            return connected
        finally:
            with self._response_lock:
                self._response = None
            with suppress(Exception):  # closing a shut-down socket may raise
                response.close()

    def _handle(self, message: SseMessage) -> bool:
        payload = _json_object(message.data)
        if message.event == "connected":
            remote = payload.get("hash")
            if is_sha256_hex(remote) and remote != self._last_hash:
                self.refresh("catchup", etag_hash=None)
            return True
        if message.event == "schema_updated":
            remote = payload.get("hash")
            if isinstance(remote, str) and remote != self._last_hash:
                self.refresh("event", etag_hash=None)
            return False
        if message.event == "schema_error":
            text = payload.get("message")
            serving = payload.get("servingLastKnownGood") is True
            logger.warning(
                "[%s] backend schema error: %s%s",
                self.label,
                text if isinstance(text, str) else "Unknown schema error",
                " (serving last known good schema)" if serving else "",
            )
            return False
        if message.event != "heartbeat":
            logger.debug("[%s] ignoring SSE event %r", self.label, message.event)
        return False


def _json_object(data: str) -> dict[str, Any]:
    try:
        parsed = json.loads(data) if data else None
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


# --- local paths ------------------------------------------------------------


class PathWatcher(_Worker):
    """Call ``on_change`` when accepted paths under ``roots`` change.

    ``initial`` runs first. Watch events that arrive while a callback runs are
    coalesced into one follow-up call. ``on_ready`` runs once the OS watcher is
    attached, closing the race between the initial read and the watch starting.

    ``watchfiles`` can drop a change made shortly after the loop resumes from a
    previous one, so after every change-triggered call ``settle`` (default:
    ``on_change``) runs once more on the next idle tick. It must be cheap and
    idempotent when nothing changed.

    Changes in directories named in ``ignore_dirs`` are dropped. Only directories
    below a root count, so a root may itself be inside e.g. ``node_modules``.
    """

    def __init__(
        self,
        label: str,
        roots: Sequence[Path],
        *,
        stop: threading.Event,
        accept: Callable[[Path], bool],
        on_change: Callable[[], None],
        on_ready: Callable[[], None] | None = None,
        initial: Callable[[], None] | None = None,
        settle: Callable[[], None] | None = None,
        recursive: bool = True,
        ignore_dirs: Collection[str] = watchfiles.DefaultFilter.ignore_dirs,
        debounce_ms: int = DEFAULT_DEBOUNCE_MS,
    ) -> None:
        super().__init__(label, stop)
        self.roots = sorted({_real(root) for root in roots})
        self._accept = accept
        self._on_change = on_change
        self._on_ready = on_ready
        self._initial = initial
        self._settle = settle or on_change
        self._recursive = recursive
        self._debounce_ms = debounce_ms
        self._ignore_dirs = frozenset(ignore_dirs)
        # Still drops editor swap and backup files.
        self._name_filter = watchfiles.DefaultFilter(ignore_dirs=())
        self.ready = threading.Event()

    def _filter(self, change: watchfiles.Change, path: str) -> bool:
        return (
            self._name_filter(change, path)
            and any(
                self._ignore_dirs.isdisjoint(Path(path).relative_to(root).parts)
                for root in self.roots
                if Path(path).is_relative_to(root)
            )
            and self._accept(_real(path))
        )

    def _call(self, callback: Callable[[], None]) -> None:
        try:
            callback()
        except Exception as exc:  # noqa: BLE001
            self._report(exc)

    def run(self) -> None:
        if self._initial is not None:
            self._call(self._initial)
        roots = [root for root in self.roots if root.is_dir()]
        if not roots:
            self.ready.set()
            logger.debug("[%s] nothing to watch", self.label)
            return
        unsettled = False
        for changes in watchfiles.watch(
            *roots,
            watch_filter=self._filter,
            debounce=self._debounce_ms,
            rust_timeout=_WATCH_TICK_MS,
            yield_on_timeout=True,
            stop_event=self._stop,
            raise_interrupt=False,
            recursive=self._recursive,
        ):
            if self.stopped:
                return
            if not self.ready.is_set():
                self.ready.set()
                if self._on_ready is not None:
                    self._call(self._on_ready)
            if changes:
                self._call(self._on_change)
                unsettled = True
            elif unsettled:
                unsettled = False
                self._call(self._settle)


def watchers_for_paths(
    label: str,
    paths: Sequence[Path],
    *,
    stop: threading.Event,
    on_change: Callable[[], None],
    on_ready: Callable[[], None] | None = None,
    initial: Callable[[], None] | None = None,
    settle: Callable[[], None] | None = None,
    debounce_ms: int = DEFAULT_DEBOUNCE_MS,
) -> list[PathWatcher]:
    """Watch literal paths: directories recursively, files via their parent.

    Watching a file's parent (non-recursively) survives editors and tools that
    replace the file by rename. A path that does not exist yet is treated as a
    file and picked up when it appears.
    """
    targets = [_real(path) for path in paths]
    directories = [path for path in targets if path.is_dir()]
    files = [path for path in targets if not path.is_dir()]
    watchers: list[PathWatcher] = []
    if files:
        wanted = set(files)
        watchers.append(
            PathWatcher(
                f"{label}:files",
                [path.parent for path in files],
                stop=stop,
                accept=wanted.__contains__,
                on_change=on_change,
                on_ready=on_ready,
                initial=initial,
                settle=settle,
                recursive=False,
                ignore_dirs=(),
                debounce_ms=debounce_ms,
            )
        )
        on_ready = initial = None
    if directories:
        watchers.append(
            PathWatcher(
                f"{label}:dirs",
                directories,
                stop=stop,
                accept=lambda path: True,
                on_change=on_change,
                on_ready=on_ready,
                initial=initial,
                settle=settle,
                debounce_ms=debounce_ms,
            )
        )
    for path in files:
        if not path.parent.is_dir():
            logger.warning("[%s] cannot watch %s: its directory does not exist", label, path)
    return watchers


def _split_patterns(config_dir: Path, patterns: Sequence[str]) -> list[tuple[Path, list[str]]]:
    """Each glob pattern as its deepest literal directory and the segments below it."""
    split: list[tuple[Path, list[str]]] = []
    for pattern in patterns:
        for expanded in expand_braces(pattern):
            normalized = expanded.replace("\\", "/")
            match = _GLOB_MAGIC.search(normalized)
            literal = normalized[: match.start()] if match else normalized
            cut = literal.rfind("/") + 1
            head = normalized[:cut] or "."
            segments = [part for part in normalized[cut:].split("/") if part not in ("", ".")]
            split.append((_real(resolve_path(config_dir, head)), segments))
    return split


def _matches(parts: Sequence[str], segments: Sequence[str]) -> bool:
    """Match path parts like ``glob.glob(recursive=True)``, without reading the disk."""
    if not segments:
        return not parts
    head, rest = segments[0], segments[1:]
    if head == "**" and _matches(parts, rest):
        return True
    if not parts or (parts[0].startswith(".") and not head.startswith(".")):
        return False
    if head == "**":
        return _matches(parts[1:], segments)
    return fnmatch.fnmatch(parts[0], head) and _matches(parts[1:], rest)


def document_roots(config_dir: Path, patterns: Sequence[str]) -> list[Path]:
    """Deepest literal directory of each glob pattern, with nested roots dropped."""
    roots = {root for root, _ in _split_patterns(config_dir, patterns)}
    return [
        root
        for root in sorted(roots)
        if not any(other != root and other in root.parents for other in roots)
    ]


# --- coordinator --------------------------------------------------------------


def _log_outcome(outcome: SyncOutcome) -> None:
    if outcome.status == "updated":
        logger.info("[%s] updated: %s", outcome.source, outcome.message)
    else:
        logger.debug("[%s] %s: %s", outcome.source, outcome.status, outcome.message)
    for warning in outcome.warnings:
        where = f" ({warning.file})" if warning.file else ""
        logger.warning("[%s] warning: %s%s", outcome.source, warning.message, where)


class ConsumerWatch:
    """Watch every selected source until :meth:`stop`.

    ``watch`` follows each source's primary ``source`` endpoint (never
    ``ci_source``). Sources with ``codegen`` or ``custom`` outputs also watch
    their documents and regenerate from the local snapshot when one changes.
    """

    def __init__(
        self,
        config: ConsumerConfig,
        names: Sequence[str] | None = None,
        *,
        environ: Mapping[str, str] | None = None,
        debounce_ms: int = DEFAULT_DEBOUNCE_MS,
        http_timeout_s: float | None = None,
        poll_interval_s: float | None = None,
        random: Callable[[], float] = _random.random,
    ) -> None:
        self.config = config
        self.sources = config.selected(names)
        self._environ = os.environ if environ is None else environ
        for source in self.sources:
            # Fail fast (exit 5) on unset ${VAR} header references.
            if isinstance(source.source, HttpEndpoint):
                resolve_headers(source.source, self._environ)
        self._debounce_ms = debounce_ms
        self._http_timeout_s = http_timeout_s
        self._poll_interval_s = poll_interval_s
        self._random = random
        self._stop = threading.Event()
        self._locks = {source.name: threading.Lock() for source in self.sources}
        self.workers: list[_Worker] = []

    @property
    def source_names(self) -> list[str]:
        return [source.name for source in self.sources]

    def start(self) -> None:
        entries = read_lockfile(self.config.lockfile)
        for source in self.sources:
            # Documents first, so edits during the initial sync are not lost.
            self.workers.extend(self._document_watchers(source))
            self.workers.extend(self._connector(source, entries.get(source.name)))
        for worker in self.workers:
            worker.start()

    def stop(self, timeout_s: float = 5.0) -> None:
        self._stop.set()
        for worker in self.workers:
            worker.interrupt()
        for worker in self.workers:
            worker.join(timeout_s)

    # pipeline hooks ------------------------------------------------------

    def _apply(self, source: SourceConfig, payload: SdlPayload, reason: str) -> None:
        if self._stop.is_set():
            return
        logger.debug("[%s] received schema %s (%s)", source.name, payload.hash[:12], reason)
        with self._locks[source.name]:
            outcome = sync_payload(self.config, source, payload)
        _log_outcome(outcome)

    def _is_current(self, source: SourceConfig, sdl_hash: str, reason: str) -> bool:
        with self._locks[source.name]:
            current = bool(sdl_hash) and local_state_is_current(
                self.config, source, sdl_hash
            )
        logger.debug(
            "[%s] 304 Not Modified (%s); local artifacts %s",
            source.name,
            reason,
            "intact" if current else "missing or modified",
        )
        return current

    # workers ---------------------------------------------------------------

    def _connector(self, source: SourceConfig, entry: LockEntry | None) -> list[_Worker]:
        endpoint = source.source
        config_dir = self.config.config_dir
        if isinstance(endpoint, HttpEndpoint):
            return [
                HttpWatcher(
                    source.name,
                    endpoint,
                    stop=self._stop,
                    environ=self._environ,
                    initial_hash=entry.sdl_hash if entry is not None else None,
                    on_schema=lambda payload, reason: self._apply(source, payload, reason),
                    on_unchanged=lambda digest, reason: self._is_current(
                        source, digest, reason
                    ),
                    timeout_s=self._http_timeout_s,
                    poll_interval_s=self._poll_interval_s,
                    random=self._random,
                )
            ]
        if isinstance(endpoint, FileEndpoint):
            return [_FileWatcher(self, source, _real(resolve_path(config_dir, endpoint.path))).worker]
        assert isinstance(endpoint, CommandEndpoint)
        return _CommandWatcher(self, source, endpoint).workers

    def _document_watchers(self, source: SourceConfig) -> list[_Worker]:
        if source.codegen is None and source.custom is None:
            return []
        config_dir = self.config.config_dir
        ignored = {_real(path) for path in generated_paths(self.config)}
        ignored.add(_real(self.config.lockfile))
        snapshot = source.snapshot_path(config_dir)
        patterns = _split_patterns(config_dir, source.documents)

        def accept(path: Path) -> bool:
            if path in ignored:
                return False
            if path.suffix.lower() in _DOCUMENT_SUFFIXES:
                return True
            # A custom command may read any kind of file. Match the globs here, as
            # reacting to files that the command itself writes could loop forever.
            return source.custom is not None and any(
                path.is_relative_to(root) and _matches(path.relative_to(root).parts, segments)
                for root, segments in patterns
            )

        def regenerate() -> None:
            try:
                data = snapshot.read_bytes()
            except OSError as exc:
                logger.debug(
                    "[%s] document change ignored: local SDL unavailable (%s)",
                    source.name,
                    exc,
                )
                return
            # On a CRLF checkout, keep the upstream's hash instead of recording
            # the hash of the converted bytes.
            entry = read_lockfile(self.config.lockfile).get(source.name)
            if entry is not None:
                data = match_sdl_snapshot(data, entry.sdl_hash) or data
            logger.debug("[%s] documents changed; regenerating from local SDL", source.name)
            self._apply(source, SdlPayload(data, hash_bytes(data)), "event")

        return [
            PathWatcher(
                f"{source.name}:documents",
                document_roots(config_dir, source.documents),
                stop=self._stop,
                accept=accept,
                on_change=regenerate,
                ignore_dirs=EXCLUDED_SEGMENTS,
                debounce_ms=self._debounce_ms,
            )
        ]


class _FileWatcher:
    """Read a local SDL file now and again whenever it changes."""

    def __init__(self, owner: ConsumerWatch, source: SourceConfig, path: Path) -> None:
        self._owner = owner
        self._source = source
        self._last_hash: str | None = None
        self._emit_lock = threading.Lock()
        endpoint = source.source
        assert isinstance(endpoint, FileEndpoint)
        self._endpoint = endpoint
        watchers = watchers_for_paths(
            source.name,
            [path],
            stop=owner._stop,
            on_change=self._read,
            on_ready=self._read,
            initial=self._read,
            debounce_ms=owner._debounce_ms,
        )
        # A single file target always yields exactly one watcher.
        self.worker = watchers[0]

    def _read(self) -> None:
        payload = fetch_sdl(
            self._endpoint, self._owner.config.config_dir, environ=self._owner._environ
        )
        if payload is None:
            return
        with self._emit_lock:
            if payload.hash == self._last_hash:
                return
            self._owner._apply(self._source, payload, "event")
            self._last_hash = payload.hash


class _CommandWatcher:
    """Run the command now and again when any of its ``watch_paths`` change."""

    def __init__(
        self, owner: ConsumerWatch, source: SourceConfig, endpoint: CommandEndpoint
    ) -> None:
        self._owner = owner
        self._source = source
        self._endpoint = endpoint
        self._run_lock = threading.Lock()
        cwd = _real(resolve_path(owner.config.config_dir, endpoint.cwd or "."))
        self._paths = [resolve_path(cwd, path) for path in endpoint.watch_paths]
        self._fingerprint: dict[str, tuple[int, int]] | None = None
        self.workers: list[_Worker] = [_OneShot(source.name, owner._stop, self._run)]
        self.workers.extend(
            watchers_for_paths(
                source.name,
                self._paths,
                stop=owner._stop,
                on_change=self._run,
                settle=self._run_if_changed,
                debounce_ms=owner._debounce_ms,
            )
        )

    def _run_if_changed(self) -> None:
        if _stat_fingerprint(self._paths) != self._fingerprint:
            self._run()

    def _run(self) -> None:
        with self._run_lock:
            self._fingerprint = _stat_fingerprint(self._paths)
            payload = fetch_sdl(
                self._endpoint, self._owner.config.config_dir, environ=self._owner._environ
            )
            if payload is not None:
                self._owner._apply(self._source, payload, "event")


def _stat_fingerprint(paths: Sequence[Path]) -> dict[str, tuple[int, int]]:
    """``(mtime_ns, size)`` of every file at or under *paths*."""
    found: dict[str, tuple[int, int]] = {}

    def add(path: str) -> None:
        try:
            stats = os.stat(path)
        except OSError:
            return
        found[path] = (stats.st_mtime_ns, stats.st_size)

    for path in paths:
        if path.is_dir():
            for directory, _, filenames in os.walk(path):
                for filename in filenames:
                    add(os.path.join(directory, filename))
        else:
            add(str(path))
    return found


class _OneShot(_Worker):
    def __init__(self, label: str, stop: threading.Event, action: Callable[[], None]) -> None:
        super().__init__(label, stop)
        self._action = action

    def run(self) -> None:
        if not self.stopped:
            self._action()


def run_watch(
    config: ConsumerConfig,
    names: Sequence[str] | None,
    *,
    stop: threading.Event,
    environ: Mapping[str, str] | None = None,
) -> None:
    """Start watching, block until *stop* is set, then shut down."""
    session = ConsumerWatch(config, names, environ=environ)
    try:
        session.start()
        logger.info("watching %s", ", ".join(session.source_names))
        while not stop.wait(0.5):
            pass
    finally:
        session.stop()
        logger.info("watch stopped")
