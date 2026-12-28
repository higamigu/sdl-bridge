"""Shared pytest fixtures for the sdl-bridge Python package."""

from __future__ import annotations

import hashlib
import json
import queue
import textwrap
import threading
import uuid
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import inspect

import pytest
from click.testing import CliRunner


def make_runner(**kwargs: Any) -> CliRunner:
    """CliRunner with separate stderr on every supported click version.

    click < 8.2 needs ``mix_stderr=False`` for ``result.stderr``; 8.2 removed the
    parameter (stderr is always captured separately).
    """
    if "mix_stderr" in inspect.signature(CliRunner.__init__).parameters:
        kwargs.setdefault("mix_stderr", False)
    return CliRunner(**kwargs)


class Project:
    """Temporary importable project used by worker/CLI/helper tests."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def write_module(
        self,
        source: str,
        *,
        name: str | None = None,
        attribute: str = "schema",
        filename: str = "schema.py",
    ) -> str:
        module_name = name or f"app_{uuid.uuid4().hex[:10]}"
        package = self.root / module_name
        package.mkdir(parents=True, exist_ok=True)
        (package / "__init__.py").write_text("", encoding="utf-8")
        (package / filename).write_text(textwrap.dedent(source), encoding="utf-8")
        return f"{module_name}.{filename.removesuffix('.py')}:{attribute}"

    def write_pyproject(self, contents: str) -> Path:
        path = self.root / "pyproject.toml"
        path.write_text(textwrap.dedent(contents), encoding="utf-8")
        return path


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Project:
    monkeypatch.chdir(tmp_path)
    monkeypatch.syspath_prepend(str(tmp_path))
    return Project(tmp_path)


class ConsumerProject:
    """Temporary directory holding a consumer ``pyproject.toml`` and sources."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def write_pyproject(self, contents: str) -> Path:
        path = self.root / "pyproject.toml"
        path.write_text(textwrap.dedent(contents), encoding="utf-8")
        return path

    def write(self, relpath: str, text: str) -> Path:
        path = self.root / relpath
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(text), encoding="utf-8")
        return path


@pytest.fixture
def consumer_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> ConsumerProject:
    monkeypatch.chdir(tmp_path)
    return ConsumerProject(tmp_path)


class FakeUpstream:
    """Threaded HTTP server mimicking the producer's v1 endpoints."""

    def __init__(self) -> None:
        self.sdl: bytes = b"type Query {\n  hello: String\n}\n"
        self.health_status: str = "ready"
        self.schema_status: int = 200
        self.static_path: str = "/schema.graphql"
        self.schema_hash_header: str | None = None
        self.events_enabled: bool = False
        self.requests: list[dict[str, Any]] = []
        self._streams: list[queue.Queue[tuple[str, dict[str, Any]] | bytes | None]] = []
        self._streams_lock = threading.Lock()
        self._stopped = False
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:  # silence stderr
                pass

            def _send(
                self, status: int, body: bytes, headers: dict[str, str]
            ) -> None:
                self.send_response(status)
                for key, value in headers.items():
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if status != 304:
                    self.wfile.write(body)

            def _stream_events(self, digest: str) -> None:
                inbox: queue.Queue[tuple[str, dict[str, Any]] | bytes | None] = (
                    queue.Queue()
                )
                inbox.put(("connected", {"sourceId": "upstream", "hash": digest}))
                with outer._streams_lock:
                    outer._streams.append(inbox)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                try:
                    while not outer._stopped:
                        try:
                            item = inbox.get(timeout=0.05)
                        except queue.Empty:
                            continue
                        if item is None:
                            return
                        if not isinstance(item, bytes):
                            event, data = item
                            item = f"event: {event}\ndata: {json.dumps(data)}\n\n".encode()
                        self.wfile.write(item)
                        self.wfile.flush()
                except OSError:
                    pass
                finally:
                    with outer._streams_lock:
                        outer._streams.remove(inbox)

            def do_GET(self) -> None:  # noqa: N802
                outer.requests.append(
                    {
                        "method": "GET",
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                    }
                )
                digest = hashlib.sha256(outer.sdl).hexdigest()
                if self.path == "/v1/events" and outer.events_enabled:
                    self._stream_events(digest)
                elif self.path == "/v1/health":
                    body = json.dumps(
                        {
                            "protocolVersion": 1,
                            "sourceId": "upstream",
                            "status": outer.health_status,
                            "hash": digest,
                        }
                    ).encode()
                    self._send(200, body, {"Content-Type": "application/json"})
                elif self.path == "/v1/schema.graphql":
                    if outer.schema_status != 200:
                        self._send(
                            outer.schema_status,
                            b'{"error": "unavailable"}',
                            {"Content-Type": "application/json"},
                        )
                        return
                    etag = f'"sha256-{digest}"'
                    headers = {
                        "ETag": etag,
                        "X-SDL-Hash": outer.schema_hash_header or digest,
                        "X-SDL-Protocol": "1",
                        "X-SDL-Source-Id": "upstream",
                        "Content-Type": "text/plain; charset=utf-8",
                    }
                    if self.headers.get("If-None-Match") == etag:
                        self._send(304, b"", headers)
                    else:
                        self._send(200, outer.sdl, headers)
                elif self.path == outer.static_path:
                    self._send(
                        200, outer.sdl, {"Content-Type": "text/plain; charset=utf-8"}
                    )
                else:
                    self._send(404, b"not found", {})

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self._thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._server.server_address[1]}"

    @property
    def stream_count(self) -> int:
        with self._streams_lock:
            return len(self._streams)

    def push_event(self, event: str, data: dict[str, Any]) -> None:
        with self._streams_lock:
            for inbox in self._streams:
                inbox.put((event, data))

    def push_raw(self, data: bytes) -> None:
        """Write *data* to every stream as is, without SSE framing."""
        with self._streams_lock:
            for inbox in self._streams:
                inbox.put(data)

    def close_streams(self) -> None:
        with self._streams_lock:
            for inbox in self._streams:
                inbox.put(None)

    def set_sdl(self, sdl: bytes) -> str:
        """Replace the served schema and return its hash."""
        self.sdl = sdl
        return hashlib.sha256(sdl).hexdigest()

    def stop(self) -> None:
        if self._stopped:
            return
        self._stopped = True
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


@pytest.fixture
def fake_upstream() -> Iterator[FakeUpstream]:
    upstream = FakeUpstream()
    try:
        yield upstream
    finally:
        upstream.stop()
