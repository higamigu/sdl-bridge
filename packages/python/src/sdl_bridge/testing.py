"""pytest helpers for asserting schema validity, snapshots, and drift."""

from __future__ import annotations

import difflib
import sys
from dataclasses import dataclass
from pathlib import Path

from graphql import GraphQLSchema, build_schema, find_breaking_changes, validate_schema

from .adapters.registry import load_target, resolve_schema
from .canonical import canonicalize_schema, write_atomic
from .errors import ExtractionError
from .worker import execute_worker


@dataclass(frozen=True)
class ExtractedSchema:
    sdl: str
    hash: str
    adapter: str
    adapter_version: str | None
    graphql_schema: GraphQLSchema | None


def _normalize_snapshot_text(text: str) -> str:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    return f"{normalized.rstrip()}\n"


def extract_schema(
    target: str,
    *,
    adapter: str = "auto",
    sort_schema: bool = True,
    isolated: bool = True,
    env_file: str | Path | None = None,
) -> ExtractedSchema:
    """Extract a canonical schema using the isolated worker (default) or in-process."""

    if isolated:
        result = execute_worker(
            target,
            adapter=adapter,
            sort_schema=sort_schema,
            pythonpath=[entry for entry in sys.path if entry],
            env_file=env_file,
        )
        if not result.ok:
            error = result.error
            detail = (
                f"{error.type}: {error.message}" if error else "unknown worker error"
            )
            raise ExtractionError(
                detail, details={"traceback": error.traceback if error else ""}
            )
        assert result.sdl is not None and result.hash is not None
        return ExtractedSchema(
            sdl=result.sdl,
            hash=result.hash,
            adapter=result.adapter or "unknown",
            adapter_version=result.adapter_version,
            graphql_schema=None,
        )

    obj = load_target(target)
    adapter_result = resolve_schema(obj, adapter=adapter)
    canonical = canonicalize_schema(
        adapter_result.schema, sort_schema=sort_schema, sdl=adapter_result.sdl
    )
    return ExtractedSchema(
        sdl=canonical.sdl,
        hash=canonical.hash,
        adapter=adapter_result.adapter_name,
        adapter_version=adapter_result.adapter_version,
        graphql_schema=adapter_result.schema,
    )


def assert_schema_valid(
    target: str,
    *,
    adapter: str = "auto",
    isolated: bool = True,
) -> ExtractedSchema:
    """Assert that *target* extracts to a valid GraphQL schema."""

    extracted = extract_schema(target, adapter=adapter, isolated=isolated)
    try:
        schema = build_schema(extracted.sdl)
    except Exception as exc:
        raise AssertionError(
            f"Extracted SDL could not be parsed as a GraphQL schema: {exc}"
        ) from exc
    errors = validate_schema(schema)
    if errors:
        details = "\n".join(
            f"- {getattr(error, 'message', str(error))}" for error in errors
        )
        raise AssertionError(f"Extracted GraphQL schema is invalid:\n{details}")
    return extracted


def assert_schema_matches_snapshot(
    target: str,
    snapshot_path: str | Path,
    *,
    adapter: str = "auto",
    sort_schema: bool = True,
    update: bool = False,
) -> None:
    """Assert (or with ``update=True`` rewrite) canonical snapshot parity."""

    extracted = extract_schema(target, adapter=adapter, sort_schema=sort_schema)
    path = Path(snapshot_path)

    if update:
        write_atomic(path, extracted.sdl)
        return

    try:
        expected = _normalize_snapshot_text(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise AssertionError(f"Could not read schema snapshot {path}: {exc}") from exc

    if expected == extracted.sdl:
        return

    diff = "".join(
        difflib.unified_diff(
            expected.splitlines(keepends=True),
            extracted.sdl.splitlines(keepends=True),
            fromfile=str(path),
            tofile="extracted schema",
        )
    )
    raise AssertionError(
        f"Schema snapshot {path} is out of date. Run with update=True or "
        f"'sdl-bridge export -o {path}'.\n{diff}"
    )


def assert_no_breaking_changes(
    target: str,
    baseline_sdl_path: str | Path,
    *,
    adapter: str = "auto",
) -> None:
    """Assert that extraction introduces no breaking changes versus a baseline."""

    extracted = extract_schema(target, adapter=adapter)
    path = Path(baseline_sdl_path)
    try:
        baseline_text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise AssertionError(f"Could not read baseline SDL {path}: {exc}") from exc

    old_schema = build_schema(baseline_text)
    new_schema = build_schema(extracted.sdl)
    breaking = find_breaking_changes(old_schema, new_schema)
    if breaking:
        details = "\n".join(
            f"- {getattr(change, 'description', None) or getattr(change, 'message', change)}"
            for change in breaking
        )
        raise AssertionError(
            f"Extracted schema has {len(breaking)} breaking change(s) versus {path}:\n"
            f"{details}"
        )


def assert_operations_valid(
    source: str | None = None, *, config_dir: str | Path | None = None
) -> None:
    """Assert that every consumer operation is valid against its schema snapshot.

    Uses the consumer config in ``pyproject.toml`` (found from ``config_dir``, or
    the current directory). Validates one source when ``source`` is given, else
    all of them. The ``AssertionError`` message is the text-format report.
    """

    from .consumer.config import load_consumer_config
    from .consumer.formatters import format_report
    from .consumer.validate import validate_all

    config = load_consumer_config(config_dir)
    report = validate_all(config, [source] if source is not None else None)
    if report.exit_code != 0:
        raise AssertionError(format_report(report, "text"))
