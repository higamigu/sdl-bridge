from __future__ import annotations

import json
import multiprocessing
import os
import time
from pathlib import Path

import pytest

from sdl_bridge.consumer.lockfile import (
    LockEntry,
    _lock_path,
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


def _entry_payload(**overrides: object) -> str:
    entry: dict[str, object] = {
        "sdlHash": "a" * 64,
        "sdlPath": "a.graphql",
        "updatedAt": "2026-01-01T00:00:00Z",
        "artifacts": {},
    }
    for key, value in overrides.items():
        if value is _MISSING:
            entry.pop(key, None)
        else:
            entry[key] = value
    return json.dumps({"lockfileVersion": 1, "sources": {"x": entry}})


_MISSING = object()


@pytest.mark.parametrize(
    ("payload", "message"),
    [
        ('{"lockfileVersion": 2, "sources": {}}', "unsupported lockfileVersion 2"),
        ('{"lockfileVersion": true, "sources": {}}', "unsupported lockfileVersion"),
        ('{"lockfileVersion": 1, "sources": []}', "sources must be an object"),
        ("[]", "expected a JSON object"),
        ('{"lockfileVersion": 1, "sources": {"x": {"sdlHash": "nothex"}}}', "sdlHash"),
        ("not json", "not valid JSON"),
        ('{"lockfileVersion": 1, "sources": {"": {}}}', "must not be empty"),
        ('{"lockfileVersion": 1, "sources": {"x": 3}}', "sources.x must be an object"),
        (_entry_payload(inputsHash=None), "inputsHash"),
        (_entry_payload(sdlPath="C:/abs"), "sdlPath"),
        (_entry_payload(sdlPath="/abs"), "sdlPath"),
        (_entry_payload(sdlPath="a\\b"), "sdlPath"),
        (_entry_payload(updatedAt="yesterday"), "updatedAt"),
        (_entry_payload(updatedAt=5), "updatedAt"),
        (_entry_payload(updatedAt=_MISSING), "updatedAt"),
        (_entry_payload(artifacts=[]), "artifacts must be an object"),
        (_entry_payload(artifacts=_MISSING), "artifacts must be an object"),
        (_entry_payload(artifacts={"/abs": "a" * 64}), "artifact path"),
        (_entry_payload(artifacts={"x.py": "nothex"}), "lowercase SHA-256"),
        ('{"lockfileVersion": 1, "sources": {"x": {"sdlHash": "%s", "sdlPath": "a.graphql", '
         '"updatedAt": "2026-01-01T00:00:00Z", "artifacts": {}, "inputsHash": NaN}}}' % ("a" * 64),
         "not valid JSON"),
        ('{"lockfileVersion": NaN, "sources": {}}', "not valid JSON"),
        ('{"lockfileVersion": 1, "sources": {}, "x": Infinity}', "not valid JSON"),
        ('{"lockfileVersion": 1, "sources": {}, "x": -Infinity}', "not valid JSON"),
    ],
)
def test_invalid_lockfiles_raise(tmp_path: Path, payload: str, message: str) -> None:
    path = tmp_path / "l.json"
    path.write_text(payload)
    with pytest.raises(LockfileError, match=message):
        read_lockfile(path)


@pytest.mark.parametrize(
    "stamp",
    [
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.5Z",
        "2026-01-01T00:00:00.123456789Z",
        "2026-01-01T00:00:00.12+05:30",
        "2026-01-01T00:00:00+0530",
        "2026-01-01T00:00:00-05:00",
        "2026-01-01T00:00:00",
        "2026-01-01",
    ],
)
def test_updated_at_accepts_iso_forms(tmp_path: Path, stamp: str) -> None:
    path = tmp_path / "l.json"
    path.write_text(_entry_payload(updatedAt=stamp))
    assert read_lockfile(path)["x"].updated_at == stamp


@pytest.mark.parametrize("stamp", ["", "yesterday", "2026-13-01T00:00:00Z", "2026-01-01T25:00:00Z"])
def test_updated_at_rejects_non_dates(tmp_path: Path, stamp: str) -> None:
    path = tmp_path / "l.json"
    path.write_text(_entry_payload(updatedAt=stamp))
    with pytest.raises(LockfileError, match="updatedAt"):
        read_lockfile(path)


def test_non_ascii_paths_are_written_as_raw_utf8(tmp_path: Path) -> None:
    path = tmp_path / "l.json"
    sdl_path = "app/schemas/grüße/日本.graphql"
    update_source(path, "s", LockEntry("a" * 64, sdl_path, "2026-01-01T00:00:00Z", {sdl_path: "b" * 64}))
    raw = path.read_bytes()
    assert sdl_path.encode("utf-8") in raw and b"\\u" not in raw
    assert read_lockfile(path)["s"].sdl_path == sdl_path


def test_non_utf8_lockfile_raises_lockfile_error(tmp_path: Path) -> None:
    path = tmp_path / "l.json"
    path.write_bytes(b'{"lockfileVersion": 1, "sources": {}}\xff\xfe')
    with pytest.raises(LockfileError):
        read_lockfile(path)


def test_hash_artifact_normalizes_crlf() -> None:
    assert hash_artifact(b"a\r\nb\n") == hash_artifact(b"a\nb\n") == hash_bytes(b"a\nb\n")


def test_hash_artifact_hashes_binary_data_as_is() -> None:
    binary = b"\x00\x01\r\n\x02"
    assert hash_artifact(binary) == hash_bytes(binary)


def test_stale_lock_is_reclaimed(tmp_path: Path) -> None:
    path = tmp_path / "l.json"
    lock = _lock_path(path)
    lock.write_text("{}")
    old = time.time() - 60
    os.utime(lock, (old, old))
    with file_lock(path, timeout_s=1.0):
        assert lock.exists()
    assert not lock.exists()


def test_unremovable_stale_lock_keeps_waiting_until_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "l.json"
    lock = _lock_path(path)
    lock.write_text("{}")
    old = time.time() - 60
    os.utime(lock, (old, old))

    def deny(self: Path, *args: object, **kwargs: object) -> None:
        raise PermissionError("denied")

    monkeypatch.setattr(Path, "unlink", deny)
    with pytest.raises(LockfileError, match="Timed out"):
        with file_lock(path, timeout_s=0.2):
            pass
    monkeypatch.undo()
    assert lock.exists()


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
    assert entries["two"].inputs_hash == f"{19:064x}"
    assert entries["one"].sdl_path == "one.graphql" and entries["two"].sdl_path == "two.graphql"
    assert not _lock_path(path).exists()
