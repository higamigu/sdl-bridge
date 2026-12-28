"""Fetch and probe schema sources (``http``, ``file``, ``command``)."""

from __future__ import annotations

import http.client
import json
import logging
import subprocess
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from ..errors import ConnectorError
from .commands import run_shell_command
from .config import (
    CommandEndpoint,
    Endpoint,
    FileEndpoint,
    HttpEndpoint,
    resolve_headers,
)
from .lockfile import hash_bytes, match_sdl_snapshot, normalize_local_sdl

logger = logging.getLogger("sdl_bridge.consumer")

DEFAULT_FETCH_TIMEOUT_S = 10.0
DEFAULT_PROBE_TIMEOUT_S = 1.5
COMMAND_TIMEOUT_S = 30.0
_ACCEPT = "text/graphql, text/plain, */*"


@dataclass(frozen=True)
class SdlPayload:
    data: bytes
    hash: str
    source_id: str | None = None
    etag: str | None = None

    @property
    def text(self) -> str:
        return self.data.decode("utf-8")


@dataclass(frozen=True)
class Health:
    status: str
    hash: str | None


@dataclass(frozen=True)
class Probe:
    reachable: bool
    hash: str | None = None
    health: Health | None = None
    error: str | None = None


def is_static_sdl_url(url: str) -> bool:
    return urlsplit(url).path.lower().endswith((".graphql", ".gql"))


def etag_for(digest: str) -> str:
    """The protocol's strong ETag for an SDL hash."""
    return f'"sha256-{digest}"'


def is_sha256_hex(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) == 64
        and all(c in "0123456789abcdef" for c in value)
    )


def _resolve(config_dir: Path, relative: str) -> Path:
    return (config_dir / relative).resolve()


_ALWAYS_SENSITIVE = ("authorization", "cookie", "proxy-authorization")


def _origin(url: str) -> tuple[str, str, int | None]:
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    port = parts.port
    if port is None:
        port = {"http": 80, "https": 443}.get(scheme)
    return scheme, (parts.hostname or "").lower(), port


def _strip_on_cross_origin(
    old_url: str, request: urllib.request.Request, configured: Sequence[str]
) -> urllib.request.Request:
    """Drop credentials and configured headers when a redirect leaves the origin."""
    if _origin(old_url) == _origin(request.full_url):
        return request
    drop = {name.lower() for name in configured} | set(_ALWAYS_SENSITIVE)
    for store in (request.headers, request.unredirected_hdrs):
        for name in [key for key in store if key.lower() in drop]:
            del store[name]
    return request


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, configured: Sequence[str]) -> None:
        self._configured = tuple(configured)

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is None:
            return None
        return _strip_on_cross_origin(req.full_url, new, self._configured)


def _http_get(
    url: str,
    headers: Mapping[str, str],
    timeout_s: float,
    configured: Sequence[str] = (),
) -> tuple[int, Mapping[str, str], bytes]:
    """GET *url*; returns ``(status, headers, body)`` for any HTTP status.

    *configured* names the endpoint's own headers, which are never forwarded to a
    different origin on redirect.
    """
    request = urllib.request.Request(url, headers=dict(headers), method="GET")
    opener = urllib.request.build_opener(_SafeRedirectHandler(configured))
    try:
        with opener.open(request, timeout=timeout_s) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read()
        finally:
            exc.close()
        return exc.code, exc.headers, body
    except urllib.error.URLError as exc:
        raise ConnectorError(f"Could not reach {url}: {exc.reason}") from exc
    except (TimeoutError, OSError) as exc:
        raise ConnectorError(f"Could not reach {url}: {exc}") from exc


@dataclass(frozen=True)
class HttpFetch:
    """One schema GET: ``payload`` is ``None`` on 304; ``etag`` is the server's."""

    payload: SdlPayload | None
    etag: str | None


def schema_url(endpoint: HttpEndpoint) -> str:
    if is_static_sdl_url(endpoint.url):
        return endpoint.url
    return f"{endpoint.url.rstrip('/')}/v1/schema.graphql"


def fetch_http(
    endpoint: HttpEndpoint,
    environ: Mapping[str, str],
    *,
    timeout_s: float,
    if_none_match: str | None,
) -> HttpFetch:
    """GET the schema, sending *if_none_match* verbatim when given."""
    url = schema_url(endpoint)
    headers = {**resolve_headers(endpoint, environ), "Accept": _ACCEPT}
    if if_none_match is not None:
        headers["If-None-Match"] = if_none_match
    status, response_headers, body = _http_get(
        url, headers, timeout_s, tuple(endpoint.headers)
    )
    etag = response_headers.get("ETag")
    if status == 304:
        return HttpFetch(None, etag)
    if status != 200:
        raise ConnectorError(f"{url} responded with HTTP {status}", status=status)
    digest = hash_bytes(body)
    claimed = response_headers.get("X-SDL-Hash")
    if claimed is not None and claimed.lower() != digest:
        logger.warning(
            "X-SDL-Hash header from %s (%s) does not match the received bytes (%s); "
            "using the computed hash.",
            url,
            claimed,
            digest,
        )
    return HttpFetch(
        SdlPayload(body, digest, response_headers.get("X-SDL-Source-Id"), etag), etag
    )


def _fetch_http(
    endpoint: HttpEndpoint,
    environ: Mapping[str, str],
    timeout_s: float,
    if_none_match_hash: str | None,
) -> SdlPayload | None:
    return fetch_http(
        endpoint,
        environ,
        timeout_s=timeout_s,
        if_none_match=None if if_none_match_hash is None else etag_for(if_none_match_hash),
    ).payload


class NotEventStreamError(ConnectorError):
    """The endpoint does not serve the v1 ``/v1/events`` stream."""


def open_event_stream(
    endpoint: HttpEndpoint, environ: Mapping[str, str], timeout_s: float
) -> http.client.HTTPResponse:
    """Open ``/v1/events``; the caller reads and closes the streaming response.

    Raises :class:`NotEventStreamError` for 404/405 or a non-SSE content type.
    """
    url = f"{endpoint.url.rstrip('/')}/v1/events"
    headers = {
        **resolve_headers(endpoint, environ),
        "Accept": "text/event-stream",
        "Cache-Control": "no-cache",
    }
    request = urllib.request.Request(url, headers=headers, method="GET")
    opener = urllib.request.build_opener(_SafeRedirectHandler(tuple(endpoint.headers)))
    try:
        response = opener.open(request, timeout=timeout_s)
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read()
        except OSError:
            body = b""
        finally:
            exc.close()
        if exc.code in (404, 405):
            raise NotEventStreamError(f"{url} responded with HTTP {exc.code}") from exc
        snippet = body.decode("utf-8", errors="replace").strip()[:200]
        raise ConnectorError(
            f"{url} rejected the event stream with HTTP {exc.code}"
            + (f": {snippet}" if snippet else ""),
            status=exc.code,
        ) from exc
    except urllib.error.URLError as exc:
        raise ConnectorError(f"Could not reach {url}: {exc.reason}") from exc
    except (TimeoutError, OSError) as exc:
        raise ConnectorError(f"Could not reach {url}: {exc}") from exc
    content_type = response.headers.get("Content-Type") or ""
    if "text/event-stream" not in content_type.lower():
        response.close()
        raise NotEventStreamError(
            f"{url} returned content type {content_type or '<missing>'}, not an event stream"
        )
    return response


def _read_file(endpoint: FileEndpoint, config_dir: Path) -> bytes:
    path = _resolve(config_dir, endpoint.path)
    try:
        return path.read_bytes()
    except OSError as exc:
        raise ConnectorError(f"Could not read schema file {path}: {exc}") from exc


def _run_command(
    endpoint: CommandEndpoint, config_dir: Path, timeout_s: float
) -> bytes:
    cwd = _resolve(config_dir, endpoint.cwd or ".")
    try:
        result = run_shell_command(endpoint.cmd, cwd=cwd, timeout_s=timeout_s)
    except subprocess.TimeoutExpired as exc:
        raise ConnectorError(
            f"Command {endpoint.cmd!r} timed out after {timeout_s:g}s"
        ) from exc
    except (OSError, ValueError) as exc:
        raise ConnectorError(f"Could not run command {endpoint.cmd!r}: {exc}") from exc
    if result.returncode != 0:
        stderr = result.stderr.decode("utf-8", errors="replace").strip()
        raise ConnectorError(
            f"Command {endpoint.cmd!r} exited with code {result.returncode}"
            + (f": {stderr}" if stderr else "")
        )
    return result.stdout


def _read_local(
    endpoint: FileEndpoint | CommandEndpoint, config_dir: Path, timeout_s: float | None
) -> bytes:
    if isinstance(endpoint, FileEndpoint):
        return _read_file(endpoint, config_dir)
    return _run_command(
        endpoint, config_dir, COMMAND_TIMEOUT_S if timeout_s is None else timeout_s
    )


def fetch_sdl(
    endpoint: Endpoint,
    config_dir: Path,
    *,
    environ: Mapping[str, str],
    timeout_s: float | None = None,
    if_none_match_hash: str | None = None,
) -> SdlPayload | None:
    """Fetch the SDL; returns ``None`` only for an HTTP 304."""
    if isinstance(endpoint, HttpEndpoint):
        if timeout_s is None:
            timeout_s = (
                endpoint.timeout_ms / 1000
                if endpoint.timeout_ms is not None
                else DEFAULT_FETCH_TIMEOUT_S
            )
        return _fetch_http(endpoint, environ, timeout_s, if_none_match_hash)
    data = normalize_local_sdl(_read_local(endpoint, config_dir, timeout_s))
    return SdlPayload(data, hash_bytes(data))


def _fetch_health(
    endpoint: HttpEndpoint, headers: Mapping[str, str], timeout_s: float
) -> Health | None:
    url = f"{endpoint.url.rstrip('/')}/v1/health"
    try:
        status, _, body = _http_get(url, headers, timeout_s, tuple(endpoint.headers))
        if status != 200:
            return None
        parsed = json.loads(body)
    except (ConnectorError, ValueError):
        return None
    if not isinstance(parsed, dict) or not isinstance(parsed.get("status"), str):
        return None
    digest = parsed.get("hash")
    return Health(parsed["status"], digest if is_sha256_hex(digest) else None)


def _probe_http(
    endpoint: HttpEndpoint,
    expected_hash: str | None,
    environ: Mapping[str, str],
    timeout_s: float,
) -> Probe:
    headers = resolve_headers(endpoint, environ)
    health = (
        None
        if is_static_sdl_url(endpoint.url)
        else _fetch_health(endpoint, headers, timeout_s)
    )
    try:
        payload = _fetch_http(endpoint, environ, timeout_s, expected_hash)
    except ConnectorError as exc:
        if health is not None:
            return Probe(reachable=True, health=health, error=str(exc))
        return Probe(reachable=False, error=str(exc))
    digest = expected_hash if payload is None else payload.hash
    return Probe(reachable=True, hash=digest, health=health)


def probe_source(
    endpoint: Endpoint,
    config_dir: Path,
    expected_hash: str | None,
    *,
    environ: Mapping[str, str],
    timeout_s: float | None = None,
) -> Probe:
    """Report reachability, current hash and (v1) health of a source."""
    if isinstance(endpoint, HttpEndpoint):
        if timeout_s is None:
            timeout_s = (
                endpoint.timeout_ms / 1000
                if endpoint.timeout_ms is not None
                else DEFAULT_PROBE_TIMEOUT_S
            )
        return _probe_http(endpoint, expected_hash, environ, timeout_s)
    try:
        data = _read_local(endpoint, config_dir, timeout_s)
    except ConnectorError as exc:
        return Probe(reachable=False, error=str(exc))
    # A lockfile with the hash of the unconverted CRLF bytes is not drift either.
    if expected_hash is not None and match_sdl_snapshot(data, expected_hash) is not None:
        return Probe(reachable=True, hash=expected_hash)
    return Probe(reachable=True, hash=hash_bytes(normalize_local_sdl(data)))
