"""Starlette HTTP/SSE server implementing protocol v1."""

from __future__ import annotations

import asyncio
import ipaddress
import json
from collections.abc import AsyncIterator, Iterable
from contextlib import asynccontextmanager
from typing import Any

from starlette.applications import Starlette
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import (
    JSONResponse,
    PlainTextResponse,
    Response,
    StreamingResponse,
)
from starlette.routing import Route

from .errors import ConfigError
from .watcher import SchemaWatcher, SseEvent, utc_now_iso

DEFAULT_CORS_ORIGIN_REGEX = r"^http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$"
DEFAULT_HEARTBEAT_INTERVAL_S = 15.0


def is_loopback_host(host: str) -> bool:
    """Return True for localhost, 127.0.0.0/8, and IPv6 loopback."""

    candidate = host.strip().lower()
    if candidate in {"localhost", "::1", "[::1]"}:
        return True
    if candidate.startswith("[") and candidate.endswith("]"):
        candidate = candidate[1:-1]
    try:
        return ipaddress.ip_address(candidate).is_loopback
    except ValueError:
        return False


def enforce_bind_safety(host: str, allow_remote: bool) -> None:
    """Refuse non-loopback binds unless the operator explicitly opted in."""

    if is_loopback_host(host) or allow_remote:
        return
    raise ConfigError(
        f"Refusing to bind sdl-bridge to non-loopback host {host!r}. "
        "Pass --allow-remote to expose the schema server on the network."
    )


def _etag_for(digest: str) -> str:
    return f'"sha256-{digest}"'


def _if_none_match_matches(header_value: str | None, etag: str) -> bool:
    if not header_value:
        return False
    normalized_target = etag.removeprefix("W/")
    for raw_candidate in header_value.split(","):
        candidate = raw_candidate.strip()
        if not candidate:
            continue
        if candidate == "*":
            return True
        if candidate.removeprefix("W/") == normalized_target:
            return True
    return False


def _unavailable_payload(watcher: SchemaWatcher) -> dict[str, Any]:
    error = watcher.error.to_dict() if watcher.error is not None else None
    return {
        "protocolVersion": 1,
        "sourceId": watcher.source_id,
        "status": watcher.status,
        "hash": watcher.hash,
        "error": error,
    }


def _format_sse(event: SseEvent) -> str:
    data = json.dumps(event.data, ensure_ascii=False, separators=(",", ":"))
    return f"event: {event.event}\ndata: {data}\n\n"


def create_app(
    watcher: SchemaWatcher,
    *,
    cors_origins: Iterable[str] | None = None,
    cors_origin_regex: str = DEFAULT_CORS_ORIGIN_REGEX,
    heartbeat_interval_s: float | None = None,
    start_watcher: bool = True,
) -> Starlette:
    """Build the protocol v1 Starlette application for *watcher*."""

    heartbeat = (
        heartbeat_interval_s
        if heartbeat_interval_s is not None
        else watcher.heartbeat_interval_s
    )

    async def health(_: Request) -> JSONResponse:
        return JSONResponse(watcher.health())

    async def meta(_: Request) -> JSONResponse:
        return JSONResponse(watcher.meta())

    async def schema_endpoint(request: Request) -> Response:
        if watcher.sdl is None or watcher.hash is None:
            return JSONResponse(_unavailable_payload(watcher), status_code=503)

        etag = _etag_for(watcher.hash)
        headers = {
            "ETag": etag,
            "X-SDL-Hash": watcher.hash,
            "X-SDL-Protocol": "1",
            "X-SDL-Source-Id": watcher.source_id,
            "Cache-Control": "no-store",
        }

        if _if_none_match_matches(request.headers.get("if-none-match"), etag):
            return Response(status_code=304, headers=headers)

        return PlainTextResponse(
            watcher.sdl,
            media_type="text/plain; charset=utf-8",
            headers=headers,
        )

    async def events(request: Request) -> StreamingResponse:
        queue = watcher.subscribe()

        async def stream() -> AsyncIterator[str]:
            try:
                yield _format_sse(
                    SseEvent(event="connected", data=watcher.connected_payload())
                )
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=heartbeat)
                    except asyncio.TimeoutError:
                        yield _format_sse(
                            SseEvent(event="heartbeat", data={"ts": utc_now_iso()})
                        )
                        continue
                    if item is None:
                        break
                    yield _format_sse(item)
            finally:
                watcher.unsubscribe(queue)

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @asynccontextmanager
    async def lifespan(_: Starlette) -> AsyncIterator[None]:
        if start_watcher:
            await watcher.start()
        try:
            yield
        finally:
            if start_watcher:
                await watcher.stop()

    app = Starlette(
        debug=False,
        routes=[
            Route("/v1/health", health, methods=["GET"]),
            Route("/v1/meta", meta, methods=["GET"]),
            Route("/v1/schema.graphql", schema_endpoint, methods=["GET"]),
            Route("/v1/events", events, methods=["GET"]),
        ],
        lifespan=lifespan,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cors_origins or ()),
        allow_origin_regex=cors_origin_regex,
        allow_methods=["GET", "OPTIONS"],
        allow_headers=["*"],
        expose_headers=[
            "ETag",
            "X-SDL-Hash",
            "X-SDL-Protocol",
            "X-SDL-Source-Id",
        ],
        max_age=600,
    )
    return app


def run_server(
    app: Starlette,
    host: str = "127.0.0.1",
    port: int = 4099,
    *,
    allow_remote: bool = False,
    log_level: str = "info",
) -> None:
    """Run *app* with Uvicorn (blocking until shutdown)."""

    enforce_bind_safety(host, allow_remote)

    import uvicorn

    config = uvicorn.Config(app, host=host, port=port, log_level=log_level)
    uvicorn.Server(config).run()
