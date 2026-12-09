from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest
from graphql import build_schema

from sdl_bridge import canonical
from sdl_bridge.canonical import canonicalize_schema, write_atomic


def test_canonicalize_sorts_schema_and_hashes_exact_bytes() -> None:
    schema = build_schema(
        """
        type Query {
          zebra: Int
          alpha: String
        }
        """
    )

    result = canonicalize_schema(schema)

    assert result.sdl.startswith("type Query")
    assert result.sdl.index("alpha") < result.sdl.index("zebra")
    assert result.sdl.endswith("\n")
    assert not result.sdl.endswith("\n\n")
    assert "\r" not in result.sdl
    assert result.sdl_bytes == result.sdl.encode("utf-8")
    assert result.hash == hashlib.sha256(result.sdl_bytes).hexdigest()
    assert len(result.hash) == 64
    assert result.hash == result.hash.lower()


def test_canonicalize_without_sort_preserves_declaration_order() -> None:
    schema = build_schema(
        """
        type Query {
          zebra: Int
          alpha: String
        }
        """
    )

    sorted_result = canonicalize_schema(schema, sort_schema=True)
    original_result = canonicalize_schema(schema, sort_schema=False)

    assert sorted_result.sdl.index("alpha") < sorted_result.sdl.index("zebra")
    assert original_result.sdl.index("zebra") < original_result.sdl.index("alpha")
    assert sorted_result.hash != original_result.hash


def test_canonicalize_normalizes_crlf_and_trailing_whitespace(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        canonical,
        "print_schema",
        lambda _schema: "type Query {\r\n  hello: String\r\n}\r\n\r\n",
    )

    result = canonicalize_schema(build_schema("type Query { hello: String }"))

    assert result.sdl == "type Query {\n  hello: String\n}\n"
    assert result.sdl_bytes == b"type Query {\n  hello: String\n}\n"
    assert result.hash == hashlib.sha256(result.sdl_bytes).hexdigest()


def test_canonicalize_empty_schema_has_known_empty_hash(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(canonical, "print_schema", lambda _schema: "")

    result = canonicalize_schema(build_schema("type Query { hello: String }"))

    assert result.sdl == "\n"
    assert result.sdl_bytes == b"\n"
    assert result.hash == hashlib.sha256(b"\n").hexdigest()


def test_write_atomic_replaces_content_and_leaves_no_temp_file(tmp_path: Path) -> None:
    target = tmp_path / "nested" / "schema.graphql"

    write_atomic(target, "type Query {\n  hello: String\n}\n")
    assert target.read_text(encoding="utf-8") == "type Query {\n  hello: String\n}\n"

    write_atomic(target, b"type Query {\n  goodbye: String\n}\n")
    assert target.read_bytes() == b"type Query {\n  goodbye: String\n}\n"

    leftovers = [path for path in target.parent.iterdir() if path.name != target.name]
    assert leftovers == []


def test_write_atomic_retries_permission_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "schema.graphql"
    target.write_text("old\n", encoding="utf-8")

    real_replace = os.replace
    calls = {"count": 0}
    temporary_sources: list[Path] = []

    def flaky_replace(source, destination):
        calls["count"] += 1
        temporary_sources.append(Path(source))
        if calls["count"] < 3:
            raise PermissionError("file is busy")
        return real_replace(source, destination)

    monkeypatch.setattr(canonical.os, "replace", flaky_replace)

    write_atomic(target, "new\n", retries=5, retry_delay=0.001)

    assert calls["count"] == 3
    assert target.read_text(encoding="utf-8") == "new\n"
    assert all(source.parent == target.parent for source in temporary_sources)


def test_write_atomic_cleans_up_and_raises_after_exhausting_retries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "schema.graphql"

    def always_busy(_source, _destination):
        raise PermissionError("still busy")

    monkeypatch.setattr(canonical.os, "replace", always_busy)

    with pytest.raises(PermissionError):
        write_atomic(target, "content\n", retries=2, retry_delay=0.001)

    assert not target.exists()
    assert list(tmp_path.iterdir()) == []
