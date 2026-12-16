from __future__ import annotations

import hashlib
import logging
import socket
import sys

import pytest

from sdl_bridge.consumer.config import CommandEndpoint, FileEndpoint, HttpEndpoint
from sdl_bridge.consumer.sources import (
    Health,
    Probe,
    fetch_sdl,
    is_static_sdl_url,
    probe_source,
)
from sdl_bridge.errors import ConnectorError

SDL = 'type Query {\n  """Grüße"""\n  hello: String\n}\n'.encode()
SDL_HASH = hashlib.sha256(SDL).hexdigest()


def free_url() -> str:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    return f"http://127.0.0.1:{port}"


def test_is_static_sdl_url():
    assert is_static_sdl_url("https://x.test/a/schema.GRAPHQL")
    assert is_static_sdl_url("https://x.test/a/schema.gql?v=1")
    assert not is_static_sdl_url("https://x.test/graphql")


def test_http_v1_fetch_hashes_exact_bytes(fake_upstream, tmp_path):
    fake_upstream.sdl = SDL
    payload = fetch_sdl(HttpEndpoint(fake_upstream.url, {}, None), tmp_path, environ={})
    assert payload.data == SDL and payload.hash == hashlib.sha256(SDL).hexdigest()
    assert payload.source_id == "upstream"
    assert payload.text == SDL.decode("utf-8")
    assert fake_upstream.requests[-1]["path"] == "/v1/schema.graphql"


def test_http_304_returns_none(fake_upstream, tmp_path):
    fake_upstream.sdl = SDL
    result = fetch_sdl(
        HttpEndpoint(fake_upstream.url, {}, None),
        tmp_path,
        environ={},
        if_none_match_hash=SDL_HASH,
    )
    assert result is None
    assert fake_upstream.requests[-1]["headers"]["if-none-match"] == f'"sha256-{SDL_HASH}"'


def test_http_static_url_fetched_directly(fake_upstream, tmp_path):
    fake_upstream.sdl = SDL
    payload = fetch_sdl(
        HttpEndpoint(fake_upstream.url + "/schema.graphql", {}, None),
        tmp_path,
        environ={},
    )
    assert payload.data == SDL
    assert payload.source_id is None
    assert [r["path"] for r in fake_upstream.requests] == ["/schema.graphql"]


def test_http_sends_resolved_headers(fake_upstream, tmp_path):
    endpoint = HttpEndpoint(
        fake_upstream.url, {"Authorization": "Bearer ${T}"}, None
    )
    fetch_sdl(endpoint, tmp_path, environ={"T": "x"})
    assert fake_upstream.requests[-1]["headers"]["authorization"] == "Bearer x"
    assert "text/graphql" in fake_upstream.requests[-1]["headers"]["accept"]


def test_http_503_raises_connector_error(fake_upstream, tmp_path):
    fake_upstream.schema_status = 503
    with pytest.raises(ConnectorError) as info:
        fetch_sdl(HttpEndpoint(fake_upstream.url, {}, None), tmp_path, environ={})
    assert info.value.status == 503


def test_header_hash_mismatch_uses_byte_hash(fake_upstream, tmp_path, caplog):
    fake_upstream.sdl = SDL
    fake_upstream.schema_hash_header = "0" * 64
    with caplog.at_level(logging.WARNING):
        payload = fetch_sdl(
            HttpEndpoint(fake_upstream.url, {}, None), tmp_path, environ={}
        )
    assert payload.hash == SDL_HASH
    assert "X-SDL-Hash" in caplog.text


def test_unreachable_http_raises(tmp_path):
    with pytest.raises(ConnectorError):
        fetch_sdl(
            HttpEndpoint(free_url(), {}, None), tmp_path, environ={}, timeout_s=1.0
        )


def test_explicit_timeout_wins_over_endpoint_timeout(fake_upstream, tmp_path):
    fake_upstream.sdl = SDL
    payload = fetch_sdl(
        HttpEndpoint(fake_upstream.url, {}, 1), tmp_path, environ={}, timeout_s=5.0
    )
    assert payload.hash == SDL_HASH


def test_file_source(tmp_path):
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "schema.graphql").write_bytes(SDL)
    payload = fetch_sdl(FileEndpoint("sub/schema.graphql"), tmp_path, environ={})
    assert payload.data == SDL and payload.hash == SDL_HASH


def test_missing_file_raises(tmp_path):
    with pytest.raises(ConnectorError):
        fetch_sdl(FileEndpoint("nope.graphql"), tmp_path, environ={})


def test_command_source_stdout_and_failure(tmp_path):
    ok = CommandEndpoint(
        f"{sys.executable} -c \"print('type Query {{ a: Int }}')\"", None
    )
    payload = fetch_sdl(ok, tmp_path, environ={})
    assert payload.data == b"type Query { a: Int }\n"

    bad = CommandEndpoint(
        f"{sys.executable} -c \"import sys; sys.stderr.write('boom'); sys.exit(3)\"",
        None,
    )
    with pytest.raises(ConnectorError, match="boom"):
        fetch_sdl(bad, tmp_path, environ={})


def test_command_cwd_resolved_against_config_dir(tmp_path):
    (tmp_path / "work").mkdir()
    endpoint = CommandEndpoint(
        f"{sys.executable} -c \"import os; print(os.path.basename(os.getcwd()))\"",
        "work",
    )
    assert fetch_sdl(endpoint, tmp_path, environ={}).data == b"work\n"


def test_command_not_found_raises(tmp_path):
    with pytest.raises(ConnectorError):
        fetch_sdl(CommandEndpoint("definitely-not-a-command-xyz", None), tmp_path, environ={})


def test_probe_reports_health_and_hash(fake_upstream, tmp_path):
    fake_upstream.sdl = SDL
    fake_upstream.health_status = "error"
    probe = probe_source(
        HttpEndpoint(fake_upstream.url, {}, None), tmp_path, None, environ={}
    )
    assert probe == Probe(reachable=True, hash=SDL_HASH, health=Health("error", SDL_HASH))


def test_probe_304_uses_expected_hash(fake_upstream, tmp_path):
    fake_upstream.sdl = SDL
    probe = probe_source(
        HttpEndpoint(fake_upstream.url, {}, None), tmp_path, SDL_HASH, environ={}
    )
    assert probe.reachable and probe.hash == SDL_HASH


def test_probe_health_ok_but_schema_failed(fake_upstream, tmp_path):
    fake_upstream.schema_status = 503
    probe = probe_source(
        HttpEndpoint(fake_upstream.url, {}, None), tmp_path, None, environ={}
    )
    assert probe.reachable is True
    assert probe.hash is None
    assert probe.health is not None and probe.error and "503" in probe.error


def test_probe_static_url_skips_health(fake_upstream, tmp_path):
    fake_upstream.sdl = SDL
    probe = probe_source(
        HttpEndpoint(fake_upstream.url + "/schema.graphql", {}, None),
        tmp_path,
        None,
        environ={},
    )
    assert probe == Probe(reachable=True, hash=SDL_HASH)
    assert [r["path"] for r in fake_upstream.requests] == ["/schema.graphql"]


def test_probe_unreachable(tmp_path):
    probe = probe_source(
        HttpEndpoint(free_url(), {}, None), tmp_path, None, environ={}, timeout_s=0.5
    )
    assert probe.reachable is False and probe.error


def test_probe_server_stopped(fake_upstream, tmp_path):
    url = fake_upstream.url
    fake_upstream.stop()
    probe = probe_source(HttpEndpoint(url, {}, None), tmp_path, None, environ={})
    assert probe.reachable is False


def test_probe_file_and_command(tmp_path):
    (tmp_path / "s.graphql").write_bytes(SDL)
    assert probe_source(FileEndpoint("s.graphql"), tmp_path, None, environ={}) == Probe(
        True, SDL_HASH
    )
    missing = probe_source(FileEndpoint("x.graphql"), tmp_path, None, environ={})
    assert missing.reachable is False and missing.error
    cmd = CommandEndpoint(f"{sys.executable} -c \"print('type Query {{ a: Int }}')\"", None)
    assert probe_source(cmd, tmp_path, None, environ={}).reachable is True


def _redirect_servers(location_host: str):
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    seen: dict[str, dict[str, str | None]] = {}

    class Target(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            seen["target"] = {
                "authorization": self.headers.get("Authorization"),
                "custom": self.headers.get("X-Api-Key"),
            }
            body = b"type Query { a: Int }\n"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    target = HTTPServer(("127.0.0.1", 0), Target)

    class Front(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            self.send_response(302)
            self.send_header(
                "Location", f"http://{location_host}:{target.server_port}/s.graphql"
            )
            self.send_header("Content-Length", "0")
            self.end_headers()

    front = HTTPServer(("127.0.0.1", 0), Front)
    servers = (target, front)
    for server in servers:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    return front, target, seen, servers


def test_cross_origin_redirect_drops_configured_headers(tmp_path):
    front, target, seen, servers = _redirect_servers("localhost")
    try:
        endpoint = HttpEndpoint(
            f"http://127.0.0.1:{front.server_port}/schema.graphql",
            {"Authorization": "Bearer ${T}", "X-Api-Key": "k"},
            None,
        )
        payload = fetch_sdl(endpoint, tmp_path, environ={"T": "secret"})
    finally:
        for server in servers:
            server.shutdown()
    assert payload.data == b"type Query { a: Int }\n"
    assert seen["target"] == {"authorization": None, "custom": None}


def test_same_origin_redirect_keeps_headers(tmp_path):
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    seen: list[str | None] = []

    class One(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == "/a.graphql":
                self.send_response(302)
                self.send_header("Location", "/b.graphql")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            seen.append(self.headers.get("Authorization"))
            body = b"type Query { a: Int }\n"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = HTTPServer(("127.0.0.1", 0), One)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        endpoint = HttpEndpoint(
            f"http://127.0.0.1:{server.server_port}/a.graphql",
            {"Authorization": "Bearer ${T}"},
            None,
        )
        fetch_sdl(endpoint, tmp_path, environ={"T": "secret"})
    finally:
        server.shutdown()
    assert seen == ["Bearer secret"]


def test_https_to_http_downgrade_drops_credentials():
    from urllib.request import Request

    from sdl_bridge.consumer.sources import _strip_on_cross_origin

    new = Request(
        "http://a.test/y", headers={"Authorization": "t", "Cookie": "c", "X-Api-Key": "k", "Accept": "a"}
    )
    cleaned = _strip_on_cross_origin("https://a.test/x", new, ("X-Api-Key",))
    assert cleaned.headers == {"Accept": "a"}
