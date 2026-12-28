from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path

import graphql
import pytest
import uvicorn
import watchfiles
from conftest import make_runner
from graphql import build_schema
from sdl_bridge.canonical import canonicalize_schema
from sdl_bridge.config import ProjectConfig
from sdl_bridge.consumer.cli import consumer
from sdl_bridge.consumer.config import load_consumer_config
from sdl_bridge.consumer.lockfile import hash_bytes, read_lockfile
from sdl_bridge.consumer.sse import (
    SseMessage,
    SseParser,
    compute_backoff_delay,
    parse_sse_frame,
)
from sdl_bridge.consumer.sync import sync_sources
from sdl_bridge.consumer.watch import (
    ConsumerWatch,
    HttpWatcher,
    document_roots,
    run_watch,
    watchers_for_paths,
)
from sdl_bridge.errors import ConfigError
from sdl_bridge.server import create_app
from sdl_bridge.watcher import SchemaWatcher
from sdl_bridge.worker import WorkerResult

SDL_V1 = b"type Query {\n  ping: String\n}\n"
SDL_V2 = b"type Query {\n  ping: String\n  pong: Int\n}\n"


def wait_for(predicate: Callable[[], bool], timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError("condition not met before timeout")


def read_or_none(path: Path) -> bytes | None:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


@contextmanager
def watching(config, **kwargs) -> Iterator[ConsumerWatch]:
    kwargs.setdefault("debounce_ms", 20)
    kwargs.setdefault("random", lambda: 0.5)
    session = ConsumerWatch(config, **kwargs)
    session.start()
    try:
        yield session
    finally:
        session.stop()


def http_project(project, url: str, *, extra_source: str = "", outputs: str | None = None):
    outputs = outputs or 'sdl = { path = "schema/up.graphql" }'
    project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.up]
        source = {{ type = "http", url = "{url}"{extra_source} }}
        documents = ["app/**/*.py"]

        [tool.sdl_bridge.sources.up.outputs]
        {outputs}
        """
    )
    return load_consumer_config()


# --- SSE parsing and backoff ------------------------------------------------


def test_sse_parser_handles_split_chunks_crlf_comments_and_multiline_data():
    parser = SseParser()
    assert parser.push(": comment\r\nevent: schema_updated\r\nda") == []
    assert parser.push('ta: {"hash":\r\ndata: "x"}\r\n\r\nevent: heartbeat\n') == [
        SseMessage("schema_updated", '{"hash":\n"x"}')
    ]
    assert parser.push("data: {}\n\n") == [SseMessage("heartbeat", "{}")]
    assert parser.push("id: 7\nretry: 1500\ndata: tail") == []
    assert parser.flush() == [SseMessage("message", "tail", "7", 1500)]


def test_parse_sse_frame_ignores_empty_and_bad_retry():
    assert parse_sse_frame(": only a comment") is None
    assert parse_sse_frame("retry: soon\ndata: x") == SseMessage("message", "x")
    assert parse_sse_frame("event: connected") == SseMessage("connected", "")


def test_backoff_doubles_caps_and_jitters():
    assert compute_backoff_delay(0, lambda: 0.5) == 500
    assert compute_backoff_delay(3, lambda: 0.5) == 4000
    assert compute_backoff_delay(10, lambda: 0.5) == 10_000
    assert compute_backoff_delay(0, lambda: 0.0) == 400
    assert compute_backoff_delay(0, lambda: 1.0) == 600


def test_document_roots_use_literal_prefix_and_drop_nested(tmp_path):
    roots = document_roots(
        tmp_path, ["src/**/*.py", "src/graphql/*.graphql", "{lib,tools}/*.gql", "q.graphql"]
    )
    assert roots == [tmp_path.resolve()]
    roots = document_roots(tmp_path, ["src/**/*.py", "src/graphql/*.graphql", "lib/x.gql"])
    assert roots == sorted([(tmp_path / "lib").resolve(), (tmp_path / "src").resolve()])


def test_watch_expands_the_home_directory(consumer_project, monkeypatch):
    home = (consumer_project.root / "home").resolve()
    (home / "docs").mkdir(parents=True)
    (home / "up.graphql").write_bytes(SDL_V1)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.file]
        source = { type = "file", path = "~/up.graphql" }
        documents = ["~/docs/*.graphql"]
        outputs = { codegen = { path = "gen/types.py" } }

        [tool.sdl_bridge.sources.command]
        source = { type = "command", cmd = "cat up.graphql", cwd = "~", watch_paths = ["~/up.graphql"] }
        documents = []
        outputs = { sdl = { path = "gen/up.graphql" } }
        """
    )
    session = ConsumerWatch(load_consumer_config())
    workers = [
        worker
        for source in session.sources
        for worker in (
            *session._document_watchers(source),
            *session._connector(source, None),
        )
    ]
    roots = {w.label: w.roots for w in workers if hasattr(w, "roots")}
    assert roots == {
        "file:documents": [home / "docs"],
        "file:files": [home],
        "command:files": [home],
    }


# --- HTTP / SSE ---------------------------------------------------------------


def test_watch_sse_initial_sync_then_schema_updated_event(consumer_project, fake_upstream):
    fake_upstream.set_sdl(SDL_V1)
    fake_upstream.events_enabled = True
    config = http_project(consumer_project, fake_upstream.url)
    snapshot = consumer_project.root / "schema/up.graphql"

    with watching(config):
        wait_for(lambda: read_or_none(snapshot) == SDL_V1)
        wait_for(lambda: fake_upstream.stream_count == 1)
        digest = fake_upstream.set_sdl(SDL_V2)
        fake_upstream.push_event("schema_updated", {"hash": digest, "previousHash": None})
        wait_for(lambda: read_or_none(snapshot) == SDL_V2)
        wait_for(lambda: read_lockfile(config.lockfile)["up"].sdl_hash == digest)


def test_watch_sse_initial_request_is_conditional_on_lockfile(consumer_project, fake_upstream):
    fake_upstream.set_sdl(SDL_V1)
    fake_upstream.events_enabled = True
    config = http_project(consumer_project, fake_upstream.url)
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated"
    fake_upstream.requests.clear()

    with watching(config):
        wait_for(lambda: fake_upstream.stream_count == 1)

    first = next(r for r in fake_upstream.requests if r["path"] == "/v1/schema.graphql")
    assert first["headers"]["if-none-match"] == f'"sha256-{hash_bytes(SDL_V1)}"'
    schema_gets = [r for r in fake_upstream.requests if r["path"] == "/v1/schema.graphql"]
    # The 304 is trusted because local state is intact; no forced download.
    assert len(schema_gets) == 1


def test_watch_304_with_tampered_snapshot_forces_download(consumer_project, fake_upstream):
    fake_upstream.set_sdl(SDL_V1)
    config = http_project(consumer_project, fake_upstream.url)
    sync_sources(config, environ={})
    snapshot = consumer_project.root / "schema/up.graphql"
    snapshot.write_bytes(b"type Query { tampered: Int }\n")

    with watching(config, poll_interval_s=30):
        wait_for(lambda: read_or_none(snapshot) == SDL_V1)


def test_watch_reconnects_and_catches_up_after_stream_drop(consumer_project, fake_upstream):
    fake_upstream.set_sdl(SDL_V1)
    fake_upstream.events_enabled = True
    config = http_project(consumer_project, fake_upstream.url)
    snapshot = consumer_project.root / "schema/up.graphql"

    with watching(config):
        wait_for(lambda: fake_upstream.stream_count == 1)
        wait_for(lambda: read_or_none(snapshot) == SDL_V1)
        # The schema changes while the stream is down; no event is ever sent.
        fake_upstream.events_enabled = False
        fake_upstream.close_streams()
        wait_for(lambda: fake_upstream.stream_count == 0)
        fake_upstream.set_sdl(SDL_V2)
        fake_upstream.events_enabled = True
        wait_for(lambda: read_or_none(snapshot) == SDL_V2)


def test_watch_falls_back_to_polling_without_event_stream(
    consumer_project, fake_upstream, caplog
):
    fake_upstream.set_sdl(SDL_V1)
    config = http_project(
        consumer_project, fake_upstream.url, extra_source=", poll_interval_ms = 50"
    )
    snapshot = consumer_project.root / "schema/up.graphql"

    with caplog.at_level(logging.WARNING, logger="sdl_bridge.consumer"), watching(config):
        wait_for(lambda: read_or_none(snapshot) == SDL_V1)
        fake_upstream.set_sdl(SDL_V2)
        wait_for(lambda: read_or_none(snapshot) == SDL_V2)

    assert "falling back to ETag polling" in caplog.text


def test_watch_static_url_polls_with_server_etag(consumer_project, fake_upstream):
    fake_upstream.set_sdl(SDL_V1)
    config = http_project(
        consumer_project,
        fake_upstream.url + fake_upstream.static_path,
        extra_source=", poll_interval_ms = 50",
    )
    snapshot = consumer_project.root / "schema/up.graphql"

    with watching(config):
        wait_for(lambda: read_or_none(snapshot) == SDL_V1)
        fake_upstream.set_sdl(SDL_V2)
        wait_for(lambda: read_or_none(snapshot) == SDL_V2)

    assert not any(r["path"] == "/v1/events" for r in fake_upstream.requests)


def test_http_watcher_prefers_last_server_etag(fake_upstream):
    fake_upstream.set_sdl(SDL_V1)
    from sdl_bridge.consumer.config import HttpEndpoint

    received = []
    unchanged = []
    watcher = HttpWatcher(
        "up",
        HttpEndpoint(url=fake_upstream.url, headers={}, timeout_ms=None),
        stop=threading.Event(),
        environ={},
        initial_hash=None,
        on_schema=lambda payload, reason: received.append(payload),
        on_unchanged=lambda digest, reason: unchanged.append(digest) or True,
    )
    watcher.refresh("initial")
    assert "if-none-match" not in fake_upstream.requests[-1]["headers"]
    [payload] = received
    assert watcher.last_hash == payload.hash == hash_bytes(SDL_V1)
    watcher.refresh("poll")  # sends the server's own ETag and gets a 304
    assert fake_upstream.requests[-1]["headers"]["if-none-match"] == payload.etag
    assert unchanged == [payload.hash] and len(received) == 1


def test_http_watcher_retries_schema_whose_pipeline_failed(fake_upstream):
    from sdl_bridge.consumer.config import HttpEndpoint

    v1 = fake_upstream.set_sdl(SDL_V1)
    attempts = []

    def on_schema(payload, reason):
        attempts.append(payload.hash)
        if len(attempts) == 2:
            raise RuntimeError("transient codegen failure")

    watcher = HttpWatcher(
        "up",
        HttpEndpoint(url=fake_upstream.url, headers={}, timeout_ms=None),
        stop=threading.Event(),
        environ={},
        initial_hash=None,
        on_schema=on_schema,
        on_unchanged=lambda digest, reason: True,
    )
    watcher.refresh("initial")
    v2 = fake_upstream.set_sdl(SDL_V2)
    with pytest.raises(RuntimeError, match="transient"):
        watcher.refresh("poll")
    assert watcher.last_hash == v1

    watcher.refresh("poll")

    assert attempts == [v1, v2, v2]
    assert watcher.last_hash == v2


def test_watch_handles_final_event_without_trailing_blank_line(
    consumer_project, fake_upstream, caplog
):
    fake_upstream.set_sdl(SDL_V1)
    fake_upstream.events_enabled = True
    config = http_project(consumer_project, fake_upstream.url)

    with caplog.at_level(logging.WARNING, logger="sdl_bridge.consumer"), watching(config):
        wait_for(lambda: fake_upstream.stream_count == 1)
        fake_upstream.push_raw(b'event: schema_error\ndata: {"message": "last words"}')
        fake_upstream.close_streams()
        wait_for(lambda: "backend schema error: last words" in caplog.text)


def test_watch_unset_header_variable_is_a_config_error(consumer_project, fake_upstream):
    config = http_project(
        consumer_project,
        fake_upstream.url,
        extra_source=', headers = { Authorization = "Bearer ${SDL_BRIDGE_UNSET_TOKEN}" }',
    )
    with pytest.raises(ConfigError, match="SDL_BRIDGE_UNSET_TOKEN"):
        ConsumerWatch(config, environ={})


# --- real producer server -------------------------------------------------------


class _Worker:
    def __init__(self, sdl: str) -> None:
        self.sdl = sdl

    def __call__(self, target: str, **kwargs) -> WorkerResult:
        canonical = canonicalize_schema(build_schema(self.sdl))
        return WorkerResult(
            ok=True,
            sdl=canonical.sdl,
            hash=canonical.hash,
            sdl_bytes=len(canonical.sdl_bytes),
            adapter="graphql_core",
            adapter_version=graphql.__version__,
        )


@contextmanager
def producer(sdl: str):
    worker = _Worker(sdl)
    schema_watcher = SchemaWatcher(
        ProjectConfig(target="fake:schema", source_id="producer", watch_paths=["."]),
        target="fake:schema",
        worker_fn=worker,
        watch=False,
    )
    server = uvicorn.Server(
        uvicorn.Config(
            create_app(schema_watcher), host="127.0.0.1", port=0, log_level="warning"
        )
    )
    loop = asyncio.new_event_loop()
    thread = threading.Thread(target=loop.run_until_complete, args=(server.serve(),))
    thread.start()
    try:
        wait_for(lambda: server.started)
        port = server.servers[0].sockets[0].getsockname()[1]

        def change(new_sdl: str) -> None:
            worker.sdl = new_sdl
            asyncio.run_coroutine_threadsafe(schema_watcher.reload_once(), loop).result(10)

        yield f"http://127.0.0.1:{port}", schema_watcher, change
    finally:
        server.should_exit = True
        thread.join(10)
        with suppress(Exception):
            loop.close()


def test_watch_follows_the_real_producer_event_stream(consumer_project):
    with producer("type Query { ping: String }") as (url, schema_watcher, change):
        config = http_project(consumer_project, url)
        snapshot = consumer_project.root / "schema/up.graphql"
        with watching(config):
            wait_for(lambda: read_or_none(snapshot) is not None)
            assert hash_bytes(snapshot.read_bytes()) == schema_watcher.hash
            wait_for(lambda: len(schema_watcher._subscribers) == 1)
            change("type Query { ping: String, pong: Int }")
            wait_for(lambda: b"pong" in (read_or_none(snapshot) or b""))
            assert read_lockfile(config.lockfile)["up"].sdl_hash == schema_watcher.hash


# --- file, command and documents ------------------------------------------------


def test_watch_file_source_rewrites_snapshot_on_change(consumer_project):
    upstream = consumer_project.write("upstream/schema.graphql", SDL_V1.decode())
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.up]
        source = { type = "file", path = "upstream/schema.graphql" }
        documents = ["app/**/*.py"]
        outputs = { sdl = { path = "schema/up.graphql" } }
        """
    )
    config = load_consumer_config()
    snapshot = consumer_project.root / "schema/up.graphql"

    with watching(config) as session:
        wait_for(lambda: read_or_none(snapshot) == SDL_V1)
        wait_for(lambda: all(w.ready.is_set() for w in session.workers))
        # Replace by rename, as editors and generators often do.
        staged = upstream.with_suffix(".tmp")
        staged.write_bytes(SDL_V2)
        staged.replace(upstream)
        wait_for(lambda: read_or_none(snapshot) == SDL_V2)


def test_watch_command_source_reruns_when_watch_paths_change(consumer_project):
    consumer_project.write("gen/schema.graphql", SDL_V1.decode())
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.up]
        source = { type = "command", cmd = "cat schema.graphql", cwd = "gen", watch_paths = ["schema.graphql"] }
        documents = ["app/**/*.py"]
        outputs = { sdl = { path = "schema/up.graphql" } }
        """
    )
    config = load_consumer_config()
    snapshot = consumer_project.root / "schema/up.graphql"

    with watching(config) as session:
        wait_for(lambda: read_or_none(snapshot) == SDL_V1)
        watchers = [w for w in session.workers if hasattr(w, "ready")]
        wait_for(lambda: all(w.ready.is_set() for w in watchers))
        (consumer_project.root / "gen/schema.graphql").write_bytes(SDL_V2)
        wait_for(lambda: read_or_none(snapshot) == SDL_V2)


def test_watch_regenerates_codegen_when_documents_change(consumer_project):
    consumer_project.write("upstream/schema.graphql", SDL_V2.decode())
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.up]
        source = { type = "file", path = "upstream/schema.graphql" }
        documents = ["app/**/*.py"]

        [tool.sdl_bridge.sources.up.outputs]
        sdl = { path = "schema/up.graphql" }
        codegen = { path = "app/gen/up_types.py" }
        """
    )
    config = load_consumer_config()
    types = consumer_project.root / "app/gen/up_types.py"

    with watching(config) as session:
        wait_for(lambda: b"PingResult" in (read_or_none(types) or b""))
        watchers = [w for w in session.workers if hasattr(w, "ready")]
        wait_for(lambda: all(w.ready.is_set() for w in watchers))
        consumer_project.write("app/more.py", 'gql("query Pong { pong }")\n')
        wait_for(lambda: b"PongResult" in (read_or_none(types) or b""))

    entry = read_lockfile(config.lockfile)["up"]
    assert "app/gen/up_types.py" in entry.artifacts


def documents_watcher(project, documents: str, outputs: str):
    project.write("up.graphql", SDL_V1.decode())
    project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.up]
        source = {{ type = "file", path = "up.graphql" }}
        documents = [{documents}]
        outputs = {{ {outputs} }}
        """
    )
    config = load_consumer_config()
    [watcher] = ConsumerWatch(config)._document_watchers(config.sources["up"])
    root = project.root.resolve()
    return lambda path: watcher._filter(watchfiles.Change.modified, str(root / path))


def test_watch_accepts_uppercase_document_extensions(consumer_project):
    accepts = documents_watcher(
        consumer_project, '"app/**/*"', 'codegen = { path = "app/gen/up.py" }'
    )
    assert accepts("app/QUERY.GRAPHQL") and accepts("app/Q.GQL") and accepts("app/X.PY")
    assert not accepts("app/data.json")
    assert not accepts("app/gen/up.py")


def test_watch_accepts_any_matching_document_for_custom_hooks(consumer_project):
    accepts = documents_watcher(
        consumer_project,
        '"inputs/**/*.{json,yaml}", "*.txt"',
        'custom = { command = "true", outputs = ["inputs/out.json"] }',
    )
    assert accepts("inputs/a.json") and accepts("inputs/x/y/a.yaml") and accepts("n.txt")
    # Other files must not start the hook: it could write them itself, in a loop.
    assert not accepts("inputs/a.log")
    assert not accepts("inputs/.a.json.x1.tmp")
    assert not accepts("inputs/.hidden/a.json")
    assert not accepts("inputs/out.json")
    assert not accepts("x/n.txt")


def test_watch_ignores_the_same_directories_as_discovery(consumer_project):
    accepts = documents_watcher(
        consumer_project, '"**/*.graphql"', 'codegen = { path = "gen/up.py" }'
    )
    assert accepts("dist/q.graphql") and accepts(".idea/q.graphql")
    for name in (".venv", "__pycache__", ".git", "node_modules"):
        assert not accepts(f"app/{name}/q.graphql")


def test_watch_only_ignores_directories_below_the_watched_root(tmp_path):
    root = (tmp_path / "node_modules/pkg").resolve()
    (root / "src").mkdir(parents=True)
    schema = root / "schema.graphql"
    schema.write_bytes(SDL_V1)
    [files, directories] = watchers_for_paths(
        "up", [schema, root / "src"], stop=threading.Event(), on_change=lambda: None
    )
    modified = watchfiles.Change.modified
    assert files._filter(modified, str(schema))
    assert directories._filter(modified, str(root / "src/a.py"))
    assert not directories._filter(modified, str(root / "src/.mypy_cache/a.json"))


def test_watch_reruns_custom_hook_when_a_json_document_changes(consumer_project):
    consumer_project.write("up.graphql", SDL_V1.decode())
    consumer_project.write("inputs/data.json", "1\n")
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.up]
        source = { type = "file", path = "up.graphql" }
        documents = ["inputs/**/*.json"]
        outputs = { custom = { command = "cp inputs/data.json out.json", outputs = ["out.json"] } }
        """
    )
    out = consumer_project.root / "out.json"
    with watching(load_consumer_config()) as session:
        wait_for(lambda: read_or_none(out) == b"1\n")
        wait_for(lambda: all(w.ready.is_set() for w in session.workers))
        consumer_project.write("inputs/data.json", "2\n")
        wait_for(lambda: read_or_none(out) == b"2\n")


def test_watch_document_change_on_crlf_checkout_keeps_the_schema_hash(
    consumer_project, fake_upstream
):
    digest = fake_upstream.set_sdl(SDL_V2)
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    config = http_project(
        consumer_project,
        fake_upstream.url,
        outputs=(
            'sdl = { path = "schema/up.graphql" }\n'
            '        codegen = { path = "app/gen/up_types.py" }'
        ),
    )
    sync_sources(config, environ={})
    snapshot = consumer_project.root / "schema/up.graphql"
    snapshot.write_bytes(SDL_V2.replace(b"\n", b"\r\n"))
    types = consumer_project.root / "app/gen/up_types.py"

    with watching(config, poll_interval_s=30) as session:
        watchers = [w for w in session.workers if hasattr(w, "ready")]
        wait_for(lambda: all(w.ready.is_set() for w in watchers))
        consumer_project.write("app/more.py", 'gql("query Pong { pong }")\n')
        wait_for(lambda: b"PongResult" in (read_or_none(types) or b""))

    assert read_lockfile(config.lockfile)["up"].sdl_hash == digest


def test_watch_keeps_running_when_a_document_is_invalid(consumer_project, caplog):
    consumer_project.write("upstream/schema.graphql", SDL_V2.decode())
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.up]
        source = { type = "file", path = "upstream/schema.graphql" }
        documents = ["app/**/*.py"]

        [tool.sdl_bridge.sources.up.outputs]
        codegen = { path = "app/gen/up_types.py" }
        """
    )
    config = load_consumer_config()
    types = consumer_project.root / "app/gen/up_types.py"

    with caplog.at_level(logging.WARNING, logger="sdl_bridge.consumer"), watching(
        config
    ) as session:
        wait_for(lambda: read_or_none(types) is not None)
        watchers = [w for w in session.workers if hasattr(w, "ready")]
        wait_for(lambda: all(w.ready.is_set() for w in watchers))
        consumer_project.write("app/client.py", 'gql("query Ping { nope }")\n')
        wait_for(lambda: "Cannot generate types" in caplog.text)
        consumer_project.write("app/client.py", 'gql("query Ping { pong }")\n')
        wait_for(lambda: b"pong" in (read_or_none(types) or b""))


# --- CLI ------------------------------------------------------------------------------


def test_run_watch_stops_when_event_is_set(consumer_project, fake_upstream):
    fake_upstream.set_sdl(SDL_V1)
    fake_upstream.events_enabled = True
    config = http_project(consumer_project, fake_upstream.url)
    stop = threading.Event()
    thread = threading.Thread(target=run_watch, args=(config, None), kwargs={"stop": stop})
    thread.start()
    wait_for(lambda: fake_upstream.stream_count == 1)
    started = time.monotonic()
    stop.set()
    thread.join(10)
    # Stopping must unblock the open SSE read instead of waiting for the idle timeout.
    assert not thread.is_alive()
    assert time.monotonic() - started < 5


def test_cli_watch_unknown_source_exits_5(consumer_project, fake_upstream):
    http_project(consumer_project, fake_upstream.url)
    result = make_runner().invoke(consumer, ["watch", "--source", "nope"])
    assert result.exit_code == 5
    assert "Unknown source 'nope'" in result.stderr
