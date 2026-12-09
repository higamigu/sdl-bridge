from __future__ import annotations

import asyncio
import json
import threading
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import graphql
import httpx
import pytest
import uvicorn
from graphql import build_schema

from sdl_bridge.canonical import canonicalize_schema
from sdl_bridge.config import ProjectConfig
from sdl_bridge.errors import ConfigError
from sdl_bridge.server import create_app, enforce_bind_safety, is_loopback_host
from sdl_bridge.watcher import SchemaWatcher
from sdl_bridge.worker import WorkerError, WorkerResult

REPO_ROOT = Path(__file__).resolve().parents[3]


def schema_result(sdl: str) -> WorkerResult:
    canonical = canonicalize_schema(build_schema(sdl))
    return WorkerResult(
        ok=True,
        sdl=canonical.sdl,
        hash=canonical.hash,
        sdl_bytes=len(canonical.sdl_bytes),
        adapter="graphql_core",
        adapter_version=graphql.__version__,
    )


def error_result(
    error_type: str = "SyntaxError", message: str = "invalid syntax"
) -> WorkerResult:
    return WorkerResult(
        ok=False,
        error=WorkerError(
            type=error_type,
            message=message,
            traceback=f"Traceback (most recent call last):\n{error_type}: {message}",
        ),
    )


class ScriptedWorker:
    def __init__(self, *results: WorkerResult) -> None:
        self.results = list(results)
        self.calls = 0

    def __call__(self, target: str, **kwargs) -> WorkerResult:
        index = min(self.calls, len(self.results) - 1)
        self.calls += 1
        return self.results[index]


def make_watcher(
    *results: WorkerResult,
    source_id: str = "test-source",
    heartbeat_interval_s: float = 30.0,
) -> SchemaWatcher:
    config = ProjectConfig(
        target="fake_module:schema",
        source_id=source_id,
        watch_paths=["."],
    )
    return SchemaWatcher(
        config,
        target="fake_module:schema",
        worker_fn=ScriptedWorker(*results),
        heartbeat_interval_s=heartbeat_interval_s,
        watch=False,
    )


@asynccontextmanager
async def live_server(app):
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=0,
        log_level="warning",
        lifespan="on",
    )
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())

    try:
        for _ in range(500):
            if server.started or task.done():
                break
            await asyncio.sleep(0.01)
        if not server.started:
            if task.done():
                task.result()
            raise RuntimeError("uvicorn server did not start")

        port = server.servers[0].sockets[0].getsockname()[1]
        async with httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{port}", timeout=10
        ) as client:
            yield client
    finally:
        server.should_exit = True
        try:
            await asyncio.wait_for(task, timeout=10)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task


async def read_sse_event(lines) -> tuple[str, dict]:
    event_name: str | None = None
    data_lines: list[str] = []

    while True:
        line = await anext(lines)
        if line == "":
            if event_name is None and not data_lines:
                continue
            return event_name or "message", json.loads("\n".join(data_lines))
        if line.startswith(":"):
            continue
        field, _, value = line.partition(":")
        value = value.removeprefix(" ")
        if field == "event":
            event_name = value
        elif field == "data":
            data_lines.append(value)


# ---------------------------------------------------------------------------
# Pure server/safety helpers
# ---------------------------------------------------------------------------
def test_loopback_detection_and_bind_safety() -> None:
    assert is_loopback_host("127.0.0.1")
    assert is_loopback_host("127.8.9.10")
    assert is_loopback_host("localhost")
    assert is_loopback_host("::1")
    assert is_loopback_host("[::1]")
    assert not is_loopback_host("0.0.0.0")
    assert not is_loopback_host("192.168.1.20")

    enforce_bind_safety("127.0.0.1", allow_remote=False)
    enforce_bind_safety("0.0.0.0", allow_remote=True)
    with pytest.raises(ConfigError):
        enforce_bind_safety("0.0.0.0", allow_remote=False)


def test_protocol_schema_contains_all_required_definitions() -> None:
    document = json.loads((REPO_ROOT / "protocol" / "v1-schema.json").read_text())

    definitions = document["$defs"]
    for name in (
        "sha256",
        "status",
        "errorInfo",
        "healthResponse",
        "metaResponse",
        "lockfileV1",
        "connectedEvent",
        "schemaUpdatedEvent",
        "schemaErrorEvent",
        "heartbeatEvent",
    ):
        assert name in definitions

    assert definitions["schemaUpdatedEvent"]["required"] == [
        "sourceId",
        "hash",
        "previousHash",
        "updatedAt",
    ]
    assert definitions["heartbeatEvent"]["required"] == ["ts"]
    assert "servingLastKnownGood" in definitions["schemaErrorEvent"]["properties"]


# ---------------------------------------------------------------------------
# Watcher state machine
# ---------------------------------------------------------------------------
async def test_watcher_noop_suppression_and_error_recovery() -> None:
    watcher = make_watcher(
        schema_result("type Query { a: String }"),
        schema_result("type Query { a: String }"),
        schema_result("type Query { b: String }"),
        error_result(),
        schema_result("type Query { b: String }"),
    )
    queue = watcher.subscribe()

    await watcher.start()
    initial = queue.get_nowait()
    assert initial is not None
    assert initial.event == "schema_updated"
    assert initial.data["previousHash"] is None
    assert watcher.status == "ready"

    await watcher.reload_once()  # identical hash -> suppressed
    assert queue.empty()
    assert watcher.status == "ready"

    await watcher.reload_once()  # changed hash -> update
    changed = queue.get_nowait()
    assert changed is not None
    assert changed.event == "schema_updated"
    assert changed.data["hash"] != changed.data["previousHash"]

    await watcher.reload_once()  # error retains last known good
    failed = queue.get_nowait()
    assert failed is not None
    assert failed.event == "schema_error"
    assert failed.data["servingLastKnownGood"] is True
    assert failed.data["hash"] == changed.data["hash"]
    assert watcher.status == "error"
    assert watcher.sdl == schema_result("type Query { b: String }").sdl
    assert watcher.hash == changed.data["hash"]

    await watcher.reload_once()  # recovery with same hash -> update event
    recovered = queue.get_nowait()
    assert recovered is not None
    assert recovered.event == "schema_updated"
    assert recovered.data["hash"] == changed.data["hash"]
    assert watcher.status == "ready"
    assert watcher.error is None

    await watcher.stop()


async def test_watcher_initial_error_has_no_last_known_good() -> None:
    watcher = make_watcher(
        error_result("ImportError", "cannot import name 'thing'"),
        schema_result("type Query { ok: Boolean }"),
    )
    queue = watcher.subscribe()

    await watcher.start()
    failure = queue.get_nowait()
    assert failure is not None
    assert failure.event == "schema_error"
    assert failure.data["servingLastKnownGood"] is False
    assert failure.data["hash"] is None
    assert watcher.status == "error"
    assert watcher.sdl is None
    assert watcher.hash is None
    assert watcher.meta()["error"]["type"] == "ImportError"

    await watcher.reload_once()
    recovered = queue.get_nowait()
    assert recovered is not None
    assert recovered.event == "schema_updated"
    assert recovered.data["previousHash"] is None
    assert watcher.status == "ready"

    await watcher.stop()


async def test_watcher_coalesces_reload_requests_single_flight() -> None:
    first_started = threading.Event()
    release_first = threading.Event()

    class BlockingWorker:
        def __init__(self) -> None:
            self.calls = 0
            self.lock = threading.Lock()

        def __call__(self, target: str, **kwargs) -> WorkerResult:
            with self.lock:
                self.calls += 1
                call_number = self.calls
            if call_number == 1:
                first_started.set()
                release_first.wait(timeout=10)
            return schema_result("type Query { hello: String }")

    worker = BlockingWorker()
    config = ProjectConfig(
        target="fake_module:schema",
        source_id="test-source",
        watch_paths=["."],
    )
    watcher = SchemaWatcher(
        config,
        target="fake_module:schema",
        worker_fn=worker,
        watch=False,
    )

    start_task = asyncio.create_task(watcher.start())
    for _ in range(500):
        if first_started.is_set():
            break
        await asyncio.sleep(0.01)
    assert first_started.is_set()

    watcher.request_reload()
    watcher.request_reload()
    watcher.request_reload()
    release_first.set()
    await asyncio.wait_for(start_task, timeout=5)

    for _ in range(500):
        if worker.calls >= 2:
            break
        await asyncio.sleep(0.01)
    assert worker.calls == 2

    await watcher.stop()


async def test_watchfiles_triggers_a_reload(tmp_path: Path) -> None:
    watched = tmp_path / "app.py"
    watched.write_text("# initial\n", encoding="utf-8")

    class CountingWorker:
        def __init__(self) -> None:
            self.calls = 0

        def __call__(self, target: str, **kwargs) -> WorkerResult:
            self.calls += 1
            return schema_result("type Query { hello: String }")

    worker = CountingWorker()
    config = ProjectConfig(
        target="fake_module:schema",
        source_id="test-source",
        watch_paths=[str(tmp_path)],
        ignore_globs=[],
        debounce_ms=50,
    )
    watcher = SchemaWatcher(
        config,
        target="fake_module:schema",
        worker_fn=worker,
        watch=True,
    )

    await watcher.start()
    assert worker.calls == 1

    # Give the inotify/backend watcher a moment to attach before modifying.
    await asyncio.sleep(0.3)
    watched.write_text("# changed\n", encoding="utf-8")

    for _ in range(300):
        if worker.calls >= 2:
            break
        await asyncio.sleep(0.02)

    assert worker.calls >= 2
    await watcher.stop()


# ---------------------------------------------------------------------------
# HTTP routes
# ---------------------------------------------------------------------------
async def test_initializing_state_returns_503() -> None:
    watcher = make_watcher(schema_result("type Query { hello: String }"))
    app = create_app(watcher, start_watcher=False, heartbeat_interval_s=30)

    async with live_server(app) as client:
        health = await client.get("/v1/health")
        assert health.status_code == 200
        assert health.json() == {
            "protocolVersion": 1,
            "sourceId": "test-source",
            "status": "initializing",
            "hash": None,
        }

        meta = await client.get("/v1/meta")
        assert meta.status_code == 200
        assert meta.json()["status"] == "initializing"
        assert meta.json()["coreVersion"]

        schema = await client.get("/v1/schema.graphql")
        assert schema.status_code == 503
        assert schema.json()["status"] == "initializing"


async def test_lifespan_initial_extraction_and_schema_headers() -> None:
    watcher = make_watcher(schema_result("type Query { hello: String }"))
    app = create_app(watcher, heartbeat_interval_s=30)

    async with live_server(app) as client:
        health = (await client.get("/v1/health")).json()
        assert health["status"] == "ready"
        digest = health["hash"]
        assert len(digest) == 64

        response = await client.get("/v1/schema.graphql")
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/plain")
        assert response.text == "type Query {\n  hello: String\n}\n"
        assert response.headers["etag"] == f'"sha256-{digest}"'
        assert response.headers["x-sdl-hash"] == digest
        assert response.headers["x-sdl-protocol"] == "1"
        assert response.headers["x-sdl-source-id"] == "test-source"
        assert response.headers["cache-control"] == "no-store"

        not_modified = await client.get(
            "/v1/schema.graphql",
            headers={"If-None-Match": f'"sha256-{digest}"'},
        )
        assert not_modified.status_code == 304
        assert not_modified.content == b""
        assert not_modified.headers["etag"] == f'"sha256-{digest}"'

        weak_match = await client.get(
            "/v1/schema.graphql",
            headers={"If-None-Match": f'W/"sha256-{digest}"'},
        )
        assert weak_match.status_code == 304

        stale_match = await client.get(
            "/v1/schema.graphql",
            headers={"If-None-Match": '"sha256-deadbeef"'},
        )
        assert stale_match.status_code == 200

        meta = (await client.get("/v1/meta")).json()
        assert meta["sourceId"] == "test-source"
        assert meta["adapter"] == "graphql_core"
        assert meta["adapterVersion"]
        assert meta["sdlBytes"] == len(response.content)
        assert meta["error"] is None
        assert meta["updatedAt"].endswith("Z")


async def test_initial_error_returns_503_and_recovers() -> None:
    watcher = make_watcher(
        error_result("SyntaxError", "invalid syntax"),
        schema_result("type Query { hello: String }"),
    )
    app = create_app(watcher, heartbeat_interval_s=30)

    async with live_server(app) as client:
        schema = await client.get("/v1/schema.graphql")
        assert schema.status_code == 503
        payload = schema.json()
        assert payload["status"] == "error"
        assert payload["hash"] is None
        assert payload["error"]["type"] == "SyntaxError"

        await watcher.reload_once()

        recovered = await client.get("/v1/schema.graphql")
        assert recovered.status_code == 200
        assert "hello: String" in recovered.text


async def test_error_after_success_serves_last_known_good() -> None:
    watcher = make_watcher(
        schema_result("type Query { hello: String }"),
        error_result("RuntimeError", "boom"),
    )
    app = create_app(watcher, heartbeat_interval_s=30)

    async with live_server(app) as client:
        first = await client.get("/v1/schema.graphql")
        assert first.status_code == 200
        digest = first.headers["x-sdl-hash"]

        await watcher.reload_once()

        meta = (await client.get("/v1/meta")).json()
        assert meta["status"] == "error"
        assert meta["hash"] == digest
        assert meta["error"]["type"] == "RuntimeError"

        still_served = await client.get("/v1/schema.graphql")
        assert still_served.status_code == 200
        assert still_served.text == first.text


async def test_cors_allows_loopback_and_rejects_foreign_origin() -> None:
    watcher = make_watcher(schema_result("type Query { hello: String }"))
    app = create_app(watcher, heartbeat_interval_s=30)

    async with live_server(app) as client:
        allowed = await client.get(
            "/v1/health", headers={"Origin": "http://localhost:5173"}
        )
        assert (
            allowed.headers.get("access-control-allow-origin")
            == "http://localhost:5173"
        )

        foreign = await client.get(
            "/v1/health", headers={"Origin": "https://evil.example"}
        )
        assert "access-control-allow-origin" not in foreign.headers


# ---------------------------------------------------------------------------
# SSE
# ---------------------------------------------------------------------------
async def test_sse_connected_updates_and_errors() -> None:
    watcher = make_watcher(
        schema_result("type Query { a: String }"),
        schema_result("type Query { b: String }"),
        error_result("RuntimeError", "boom"),
        heartbeat_interval_s=30,
    )
    app = create_app(watcher, heartbeat_interval_s=30)

    async with (
        live_server(app) as client,
        client.stream("GET", "/v1/events") as response,
    ):
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        assert response.headers["cache-control"] == "no-cache"
        assert response.headers["x-accel-buffering"] == "no"

        lines = response.aiter_lines()
        event, data = await asyncio.wait_for(read_sse_event(lines), timeout=5)
        assert event == "connected"
        assert data["protocolVersion"] == 1
        assert data["sourceId"] == "test-source"
        assert data["status"] == "ready"
        first_hash = data["hash"]

        await watcher.reload_once()
        event, data = await asyncio.wait_for(read_sse_event(lines), timeout=5)
        assert event == "schema_updated"
        assert data["previousHash"] == first_hash
        assert data["hash"] != first_hash
        second_hash = data["hash"]

        await watcher.reload_once()
        event, data = await asyncio.wait_for(read_sse_event(lines), timeout=5)
        assert event == "schema_error"
        assert data["servingLastKnownGood"] is True
        assert data["hash"] == second_hash
        assert data["message"].startswith("RuntimeError:")
        assert "Traceback" in data["traceback"]


async def test_sse_heartbeat_is_emitted_when_idle() -> None:
    watcher = make_watcher(schema_result("type Query { a: String }"))
    app = create_app(watcher, heartbeat_interval_s=0.05)

    async with (
        live_server(app) as client,
        client.stream("GET", "/v1/events") as response,
    ):
        lines = response.aiter_lines()
        event, data = await asyncio.wait_for(read_sse_event(lines), timeout=5)
        assert event == "connected"
        assert data["sourceId"] == "test-source"

        event, data = await asyncio.wait_for(read_sse_event(lines), timeout=5)
        assert event == "heartbeat"
        assert data["ts"].endswith("Z")
