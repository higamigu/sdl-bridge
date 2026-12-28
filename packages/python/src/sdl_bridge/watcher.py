"""Single-flight schema reload coordinator and SSE fan-out."""

from __future__ import annotations

import asyncio
import fnmatch
import logging
import os
import traceback
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from watchfiles import awatch

from ._version import __version__
from .config import ProjectConfig
from .errors import ConfigError
from .worker import WorkerError, WorkerResult, execute_worker

logger = logging.getLogger("sdl_bridge.watcher")

DEFAULT_EXTENSIONS = {".py"}


def utc_now_iso() -> str:
    """Current UTC time as second-precision ISO-8601 with a ``Z`` suffix."""

    return (
        datetime.now(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


@dataclass(frozen=True)
class ErrorInfo:
    type: str
    message: str
    traceback: str
    occurred_at: str

    def to_dict(self) -> dict[str, str]:
        return {
            "type": self.type,
            "message": self.message,
            "traceback": self.traceback,
            "occurredAt": self.occurred_at,
        }


@dataclass(frozen=True)
class SseEvent:
    event: str
    data: dict[str, Any]


class SchemaWatcher:
    """Owns extraction state, reload coalescing, and per-client SSE queues."""

    def __init__(
        self,
        config: ProjectConfig,
        *,
        target: str | None = None,
        source_id: str | None = None,
        worker_fn: Callable[..., WorkerResult] | None = None,
        heartbeat_interval_s: float = 15.0,
        extensions: Iterable[str] | None = None,
        watch: bool = True,
    ) -> None:
        self.config = config
        self.target = target or config.target
        if not self.target:
            raise ConfigError("SchemaWatcher requires an extraction target.")
        self.source_id = source_id or config.resolved_source_id()
        self.adapter = config.adapter
        self.sort_schema = config.sort_schema
        self.watch_paths = list(config.watch_paths)
        self.ignore_globs = list(config.ignore_globs)
        self._project_root = os.path.abspath(config.base_dir or ".")
        # Relative globs refer to the project, or to the watched directory if that
        # is elsewhere. Changes may be reported below the real path of a symlink.
        roots = [self._project_root, *map(os.path.abspath, self.watch_paths)]
        self._ignore_roots = [
            variant for root in roots for variant in (root, os.path.realpath(root))
        ]
        self.env_file = config.env_file
        self.worker_timeout_s = config.worker_timeout_s
        self.debounce_ms = config.debounce_ms
        self.pythonpath = list(config.pythonpath)
        self.heartbeat_interval_s = heartbeat_interval_s
        self.extensions = {
            suffix if suffix.startswith(".") else f".{suffix}"
            for suffix in (extensions or DEFAULT_EXTENSIONS)
        }
        self._watch_enabled = watch
        self._worker_fn = worker_fn or execute_worker

        self._status = "initializing"
        self._hash: str | None = None
        self._sdl: str | None = None
        self._sdl_bytes: int | None = None
        self._adapter_name: str | None = None
        self._adapter_version: str | None = None
        self._updated_at: str | None = None
        self._error: ErrorInfo | None = None
        self._last_known_good_sdl: str | None = None
        self._last_known_good_hash: str | None = None

        self._subscribers: set[asyncio.Queue[SseEvent | None]] = set()
        self._reload_lock = asyncio.Lock()
        self._rerun_requested = False
        self._reload_task: asyncio.Task[None] | None = None
        self._watch_task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()
        self._started = False

    # ------------------------------------------------------------------
    # State accessors
    # ------------------------------------------------------------------
    @property
    def status(self) -> str:
        return self._status

    @property
    def hash(self) -> str | None:
        return self._hash

    @property
    def sdl(self) -> str | None:
        return self._sdl

    @property
    def sdl_bytes(self) -> int | None:
        return self._sdl_bytes

    @property
    def adapter_name(self) -> str | None:
        return self._adapter_name

    @property
    def adapter_version(self) -> str | None:
        return self._adapter_version

    @property
    def updated_at(self) -> str | None:
        return self._updated_at

    @property
    def error(self) -> ErrorInfo | None:
        return self._error

    @property
    def last_known_good_hash(self) -> str | None:
        return self._last_known_good_hash

    @property
    def last_known_good_sdl(self) -> str | None:
        return self._last_known_good_sdl

    def health(self) -> dict[str, Any]:
        return {
            "protocolVersion": 1,
            "sourceId": self.source_id,
            "status": self._status,
            "hash": self._hash,
        }

    def meta(self) -> dict[str, Any]:
        return {
            "protocolVersion": 1,
            "sourceId": self.source_id,
            "adapter": self._adapter_name,
            "adapterVersion": self._adapter_version,
            "coreVersion": __version__,
            "status": self._status,
            "hash": self._hash,
            "updatedAt": self._updated_at,
            "sdlBytes": self._sdl_bytes,
            "error": self._error.to_dict() if self._error is not None else None,
        }

    def connected_payload(self) -> dict[str, Any]:
        return {
            "protocolVersion": 1,
            "sourceId": self.source_id,
            "adapter": self._adapter_name,
            "status": self._status,
            "hash": self._hash,
            "updatedAt": self._updated_at,
        }

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    async def start(self) -> None:
        """Run the initial extraction, then begin watching for file changes.

        A failed initial extraction never prevents startup: the watcher stays in
        ``status="error"`` so the developer can fix the code and recover live.
        """

        if self._started:
            return
        self._started = True
        self._stop_event.clear()

        await self.reload_once()

        if self._watch_enabled:
            self._watch_task = asyncio.create_task(self._watch_loop())

    async def stop(self) -> None:
        if not self._started:
            return
        self._started = False
        self._stop_event.set()

        tasks = [
            task for task in (self._watch_task, self._reload_task) if task is not None
        ]
        for task in tasks:
            if not task.done():
                task.cancel()
        for task in tasks:
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:  # pragma: no cover - defensive shutdown
                logger.debug("Background task failed during shutdown", exc_info=True)
        self._watch_task = None
        self._reload_task = None

        for queue in list(self._subscribers):
            try:
                queue.put_nowait(None)
            except asyncio.QueueFull:  # pragma: no cover - slow consumer
                pass
        self._subscribers.clear()

    # ------------------------------------------------------------------
    # Reload coordination
    # ------------------------------------------------------------------
    async def reload_once(self) -> None:
        """Extract once, serialized against any in-flight reload."""

        async with self._reload_lock:
            await self._reload_once_unlocked()

    def request_reload(self) -> None:
        """Coalesce a file-change-triggered reload into one trailing run."""

        self._rerun_requested = True
        if self._reload_task is None or self._reload_task.done():
            self._reload_task = asyncio.create_task(self._reload_loop_wrapper())

    async def _reload_loop_wrapper(self) -> None:
        try:
            await self._reload_loop()
        except asyncio.CancelledError:
            raise
        except Exception:  # pragma: no cover - defensive
            logger.exception("Unexpected error during schema reload")

    async def _reload_loop(self) -> None:
        async with self._reload_lock:
            while self._rerun_requested and not self._stop_event.is_set():
                self._rerun_requested = False
                await self._reload_once_unlocked()
            self._rerun_requested = False

    async def _reload_once_unlocked(self) -> None:
        try:
            result = await asyncio.to_thread(
                self._worker_fn,
                self.target,
                adapter=self.adapter,
                sort_schema=self.sort_schema,
                pythonpath=self.pythonpath,
                env_file=self.env_file,
                timeout=self.worker_timeout_s,
            )
        except Exception as exc:  # noqa: BLE001 - worker_fn contract must not raise
            result = WorkerResult(
                ok=False,
                error=WorkerError(
                    type=type(exc).__name__,
                    message=str(exc),
                    traceback=traceback.format_exc(),
                ),
            )

        if result.ok and result.sdl is not None and result.hash is not None:
            self._apply_success(result)
        else:
            self._apply_error(
                result.error
                or WorkerError(
                    type="ExtractionError",
                    message="Worker returned no schema and no error details.",
                )
            )

    def _apply_success(self, result: WorkerResult) -> None:
        previous_status = self._status
        previous_hash = self._hash
        now = utc_now_iso()

        self._status = "ready"
        self._sdl = result.sdl
        self._hash = result.hash
        self._sdl_bytes = (
            result.sdl_bytes
            if result.sdl_bytes is not None
            else len((result.sdl or "").encode("utf-8"))
        )
        self._adapter_name = result.adapter or self._adapter_name
        self._adapter_version = result.adapter_version or self._adapter_version
        self._updated_at = now
        self._error = None
        self._last_known_good_sdl = result.sdl
        self._last_known_good_hash = result.hash

        # No-op suppression: clients already have this exact schema. Recovery
        # from an error state still emits so error banners clear.
        if previous_status == "ready" and previous_hash == result.hash:
            return

        self._publish(
            SseEvent(
                event="schema_updated",
                data={
                    "sourceId": self.source_id,
                    "hash": result.hash,
                    "previousHash": previous_hash,
                    "updatedAt": now,
                },
            )
        )

    def _apply_error(self, error: WorkerError) -> None:
        now = utc_now_iso()
        self._status = "error"
        self._error = ErrorInfo(
            type=error.type,
            message=error.message,
            traceback=error.traceback,
            occurred_at=now,
        )
        # Retain the last known good schema and hash; status tells clients it is
        # stale. If there was never a good extraction, both stay None.
        self._sdl = self._last_known_good_sdl
        self._hash = self._last_known_good_hash
        self._sdl_bytes = (
            len(self._last_known_good_sdl.encode("utf-8"))
            if self._last_known_good_sdl is not None
            else None
        )

        self._publish(
            SseEvent(
                event="schema_error",
                data={
                    "sourceId": self.source_id,
                    "message": f"{error.type}: {error.message}",
                    "traceback": error.traceback,
                    "servingLastKnownGood": self._last_known_good_sdl is not None,
                    "hash": self._last_known_good_hash,
                },
            )
        )

    # ------------------------------------------------------------------
    # SSE subscriptions
    # ------------------------------------------------------------------
    def subscribe(self) -> asyncio.Queue[SseEvent | None]:
        queue: asyncio.Queue[SseEvent | None] = asyncio.Queue(maxsize=32)
        self._subscribers.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue[SseEvent | None]) -> None:
        self._subscribers.discard(queue)

    def _publish(self, event: SseEvent) -> None:
        for queue in list(self._subscribers):
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                # Slow or dead consumer: drop it cleanly instead of blocking the
                # watcher or unboundedly growing memory.
                self._subscribers.discard(queue)
                try:
                    queue.get_nowait()
                    queue.put_nowait(None)
                except (asyncio.QueueEmpty, asyncio.QueueFull):  # pragma: no cover
                    pass

    # ------------------------------------------------------------------
    # watchfiles integration
    # ------------------------------------------------------------------
    async def _watch_loop(self) -> None:
        paths = [path for path in self.watch_paths if Path(path).exists()]
        if not paths:
            logger.warning(
                "No existing watch paths among %s; live reload is disabled.",
                self.watch_paths,
            )
            return

        try:
            async for changes in awatch(
                *paths,
                debounce=self.debounce_ms,
                watch_filter=self._watch_filter,
                stop_event=self._stop_event,
                yield_on_timeout=False,
            ):
                if changes:
                    self.request_reload()
        except asyncio.CancelledError:
            raise
        except Exception:  # pragma: no cover - watchfiles backend failures
            logger.exception("File watcher stopped unexpectedly")

    def _watch_filter(self, change: Any, path: str) -> bool:
        candidate = Path(path)
        if candidate.suffix.lower() not in self.extensions:
            return False
        return not self._is_ignored(path)

    def _is_ignored(self, path: str) -> bool:
        absolute = Path(os.path.abspath(path))
        root = next(
            (root for root in self._ignore_roots if absolute.is_relative_to(root)),
            absolute.anchor,
        )
        # Never match "**/tests/**" against directories above the root.
        relative = absolute.relative_to(root).as_posix()
        for pattern in self.ignore_globs:
            pattern = pattern.replace("\\", "/")
            candidates = [relative, f"/{relative}"]
            if Path(pattern).is_absolute():
                candidates.append(absolute.as_posix())
            elif pattern.startswith("../"):
                candidates = [_relative_path(absolute, self._project_root)]
            if any(fnmatch.fnmatch(candidate, pattern) for candidate in candidates):
                return True
        return False


def _relative_path(path: Path, start: str) -> str:
    try:
        return os.path.relpath(path, start).replace("\\", "/")
    except ValueError:  # pragma: no cover - Windows different drives
        return path.as_posix()
