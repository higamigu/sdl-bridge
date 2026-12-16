from __future__ import annotations

import json
import multiprocessing
import os
import time
from pathlib import Path

import pytest

from sdl_bridge.consumer.lockfile import (
    LockEntry,
    file_lock,
    hash_artifact,
    hash_bytes,
    read_lockfile,
    update_source,
)
from sdl_bridge.errors import LockfileError

JS_WRITTEN = """{
  "lockfileVersion": 1,
  "sources": {
    "web": {
      "sdlHash": "%s",
      "sdlPath": "src/graphql/web.schema.graphql",
      "updatedAt": "2026-01-01T00:00:00.000Z",
      "artifacts": {"src/graphql/web.schema.graphql": "%s"},
      "inputsHash": "%s"
    }
  }
}
""" % ("a" * 64, "a" * 64, "b" * 64)


def test_reads_js_written_lockfile(tmp_path: Path) -> None:
    path = tmp_path / ".sdl-bridge.lock.json"
    path.write_text(JS_WRITTEN)
    entries = read_lockfile(path)
    assert entries == {
        "web": LockEntry(
            "a" * 64,
            "src/graphql/web.schema.graphql",
            "2026-01-01T00:00:00.000Z",
            {"src/graphql/web.schema.graphql": "a" * 64},
            "b" * 64,
        )
    }


def test_missing_lockfile_is_empty(tmp_path: Path) -> None:
    assert read_lockfile(tmp_path / "nope.json") == {}


def test_update_preserves_other_sources_and_js_shape(tmp_path: Path) -> None:
    path = tmp_path / ".sdl-bridge.lock.json"
    path.write_text(JS_WRITTEN)
    update_source(
        path,
        "upstream",
        LockEntry(
            "c" * 64,
            "app/s.graphql",
            "2026-12-16T00:00:00.000Z",
            {"app/s.graphql": "c" * 64},
            "d" * 64,
        ),
    )
    data = json.loads(path.read_text())
    assert data["lockfileVersion"] == 1
    assert set(data["sources"]) == {"web", "upstream"}
    assert data["sources"]["web"] == json.loads(JS_WRITTEN)["sources"]["web"]
    assert data["sources"]["upstream"] == {
        "sdlHash": "c" * 64,
        "sdlPath": "app/s.graphql",
        "updatedAt": "2026-12-16T00:00:00.000Z",
        "artifacts": {"app/s.graphql": "c" * 64},
        "inputsHash": "d" * 64,
    }
    assert list(data["sources"]["upstream"]) == [
        "sdlHash",
        "sdlPath",
        "updatedAt",
        "artifacts",
        "inputsHash",
    ]
    assert path.read_text().endswith("\n")
    assert not (tmp_path / ".sdl-bridge.lock.json.lock").exists()


def test_update_omits_absent_inputs_hash(tmp_path: Path) -> None:
    path = tmp_path / "l.json"
    update_source(path, "s", LockEntry("a" * 64, "x.graphql", "2026-01-01T00:00:00Z", {}))
    assert "inputsHash" not in json.loads(path.read_text())["sources"]["s"]


@pytest.mark.parametrize(
    "payload",
    [
        '{"lockfileVersion": 2, "sources": {}}',
        '{"lockfileVersion": 1, "sources": {"x": {"sdlHash": "nothex"}}}',
        "not json",
        '{"lockfileVersion": 1, "sources": {"x": {"sdlHash": "%s", "sdlPath": "a.graphql", '
        '"updatedAt": "2026-01-01T00:00:00Z", "artifacts": {}, "inputsHash": null}}}' % ("a" * 64),
        '{"lockfileVersion": 1, "sources": {"x": {"sdlHash": "%s", "sdlPath": "C:\\\\abs", '
        '"updatedAt": "t", "artifacts": {}}}}' % ("a" * 64),
    ],
)
def test_invalid_lockfiles_raise(tmp_path: Path, payload: str) -> None:
    path = tmp_path / "l.json"
    path.write_text(payload)
    with pytest.raises(LockfileError):
        read_lockfile(path)


def test_non_utf8_lockfile_raises_lockfile_error(tmp_path: Path) -> None:
    path = tmp_path / "l.json"
    path.write_bytes(b'{"lockfileVersion": 1, "sources": {}}\xff\xfe')
    with pytest.raises(LockfileError):
        read_lockfile(path)


def test_hash_artifact_normalizes_crlf() -> None:
    assert hash_artifact(b"a\r\nb\n") == hash_artifact(b"a\nb\n") == hash_bytes(b"a\nb\n")


def _lock_path(path: Path) -> Path:
    return path.with_name(path.name + ".lock")


def test_stale_lock_is_reclaimed(tmp_path: Path) -> None:
    path = tmp_path / "l.json"
    lock = _lock_path(path)
    lock.write_text("{}")
    old = time.time() - 60
    os.utime(lock, (old, old))
    with file_lock(path, timeout_s=1.0):
        assert lock.exists()
    assert not lock.exists()


def test_live_lock_times_out(tmp_path: Path) -> None:
    path = tmp_path / "l.json"
    lock = _lock_path(path)
    lock.write_text("{}")
    with pytest.raises(LockfileError, match="Timed out"):
        with file_lock(path, timeout_s=0.2):
            pass
    assert lock.exists()


def _worker(path: str, name: str, count: int) -> None:
    for i in range(count):
        update_source(
            Path(path),
            name,
            LockEntry("a" * 64, f"{name}.graphql", "2026-01-01T00:00:00.000Z", {}, f"{i:064x}"),
        )


def test_concurrent_updates_do_not_lose_sources(tmp_path: Path) -> None:
    path = tmp_path / "l.json"
    ctx = multiprocessing.get_context("spawn")
    procs = [ctx.Process(target=_worker, args=(str(path), n, 20)) for n in ("one", "two")]
    for p in procs:
        p.start()
    for p in procs:
        p.join(60)
        assert p.exitcode == 0
    entries = read_lockfile(path)
    assert set(entries) == {"one", "two"}
    assert entries["one"].inputs_hash == f"{19:064x}"
    assert not _lock_path(path).exists()
