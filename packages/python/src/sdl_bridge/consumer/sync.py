"""``sync`` pipeline: fetch -> snapshot -> codegen -> custom command -> lockfile."""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from graphql import GraphQLError, build_schema

from sdl_bridge.canonical import write_atomic

from ..errors import CodegenError, ConfigError, ConnectorError, SdlBridgeError
from .commands import run_shell_command
from .codegen import generate_types
from .config import ConsumerConfig, SourceConfig, resolve_path
from .diagnostics import Diagnostic, display_path
from .documents import discover_documents, extract_documents
from .lockfile import (
    LockEntry,
    hash_artifact,
    hash_bytes,
    match_sdl_snapshot,
    read_lockfile,
    update_source,
)
from .sources import SdlPayload, fetch_sdl
from .validate import generated_paths, validate_documents

CUSTOM_TIMEOUT_S = 300.0
INPUTS_HASH_VERSION = 2
_MAX_REPORTED_ERRORS = 5


@dataclass(frozen=True)
class SyncOutcome:
    source: str
    status: Literal["updated", "unchanged", "failed"]
    message: str
    warnings: tuple[Diagnostic, ...] = ()


@dataclass(frozen=True)
class RenderResult:
    files: dict[Path, bytes]
    diagnostics: list[Diagnostic]


def _discover(config: ConsumerConfig, source: SourceConfig) -> list[Path]:
    return discover_documents(
        config.config_dir, source.documents, generated_paths(config)
    )


def _read_documents(documents: Sequence[Path]) -> dict[Path, bytes]:
    """Contents by path; files deleted since discovery are left out."""
    contents = {path: _read_optional(path) for path in documents}
    return {path: data for path, data in contents.items() if data is not None}


def _hash_files(config: ConsumerConfig, contents: Mapping[Path, bytes]) -> list[list[str]]:
    return sorted(
        [display_path(config.config_dir, path), hash_artifact(data)]
        for path, data in contents.items()
    )


def _hash_operations(
    config: ConsumerConfig, source: SourceConfig, contents: Mapping[Path, bytes]
) -> list[list[str]]:
    """Fingerprint only the GraphQL that codegen sees, not the code around it."""
    names = [name.encode("utf-8") for name in config.validation.call_names]
    # Skip parsing Python files that cannot contain a document call.
    candidates = [
        path
        for path, data in contents.items()
        if path.suffix.lower() != ".py" or any(name in data for name in names)
    ]
    extraction = extract_documents(
        config.config_dir,
        candidates,
        source_name=source.name,
        call_names=config.validation.call_names,
        fail_on_warnings=config.validation.fail_on_warnings,
    )
    # A file that cannot be extracted counts as a whole, so its error is not
    # hidden behind an "unchanged" result.
    broken = {d.file for d in extraction.diagnostics if d.severity == "error"}
    entries = [
        [document.display_file, hash_artifact(document.text.encode("utf-8"))]
        for document in extraction.documents
        if document.display_file not in broken
    ]
    whole = {
        path: data
        for path, data in contents.items()
        if display_path(config.config_dir, path) in broken
    }
    return [*entries, *_hash_files(config, whole)]


def compute_inputs_hash(
    config: ConsumerConfig,
    source: SourceConfig,
    sdl_hash: str,
    documents: Sequence[Path],
) -> str:
    """Hash everything the source's generated artifacts depend on.

    Codegen depends on the extracted operations; a custom command may read
    anything, so for it whole files count. An SDL-only source uses no documents.
    """
    uses_documents = source.codegen is not None or source.custom is not None
    contents = _read_documents(documents) if uses_documents else {}
    material = {
        "version": INPUTS_HASH_VERSION,
        "sdlHash": sdl_hash,
        "operations": (
            _hash_operations(config, source, contents)
            if source.codegen is not None
            else None
        ),
        "files": _hash_files(config, contents) if source.custom is not None else None,
        "codegen": (
            {
                "path": source.codegen.path,
                "scalars": source.codegen.scalars,
                "minPython": list(config.min_python),
                "callNames": sorted(config.validation.call_names),
            }
            if source.codegen is not None
            else None
        ),
        "custom": (
            {
                "command": source.custom.command,
                "cwd": source.custom.cwd,
                "outputs": list(source.custom.outputs),
            }
            if source.custom is not None
            else None
        ),
    }
    encoded = json.dumps(
        material, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )
    return hash_bytes(encoded.encode("utf-8"))


def _format_error(diagnostic: Diagnostic) -> str:
    where = diagnostic.file or "<unknown>"
    if diagnostic.line is not None:
        where += f":{diagnostic.line}"
    return f"{where} {diagnostic.message}"


def render_artifacts(
    config: ConsumerConfig,
    source: SourceConfig,
    sdl: bytes,
    documents: Sequence[Path] | None = None,
) -> RenderResult:
    """Generate codegen output in memory (no files when codegen is not configured).

    ``documents`` is the already-discovered document list; discovered here when omitted.
    """
    if source.codegen is None:
        return RenderResult({}, [])
    try:
        schema = build_schema(sdl.decode("utf-8"))
    except (GraphQLError, UnicodeDecodeError) as exc:
        message = getattr(exc, "message", None) or str(exc)
        raise CodegenError(f"Fetched schema is not valid GraphQL: {message}") from exc
    extraction = extract_documents(
        config.config_dir,
        _discover(config, source) if documents is None else documents,
        source_name=source.name,
        call_names=config.validation.call_names,
        fail_on_warnings=config.validation.fail_on_warnings,
    )
    diagnostics = [
        *extraction.diagnostics,
        *validate_documents(
            schema,
            extraction.documents,
            source_name=source.name,
            validation=config.validation,
        ),
    ]
    errors = [d for d in diagnostics if d.severity == "error"]
    if errors:
        shown = "; ".join(_format_error(d) for d in errors[:_MAX_REPORTED_ERRORS])
        more = len(errors) - _MAX_REPORTED_ERRORS
        suffix = f" (and {more} more)" if more > 0 else ""
        raise CodegenError(
            f"Cannot generate types: {len(errors)} invalid document(s): {shown}{suffix}"
        )
    result = generate_types(
        schema,
        extraction.documents,
        source_name=source.name,
        scalars=source.codegen.scalars,
        min_python=config.min_python,
    )
    return RenderResult(
        {resolve_path(config.config_dir, source.codegen.path): result.text.encode("utf-8")},
        list(result.diagnostics),
    )


def _timestamp() -> str:
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def _read_optional(path: Path) -> bytes | None:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def _fetch(
    config: ConsumerConfig,
    source: SourceConfig,
    entry: LockEntry | None,
    snapshot: Path,
    *,
    ci: bool,
    force: bool,
    environ: Mapping[str, str],
) -> SdlPayload:
    endpoint = source.select_endpoint(ci)
    sent_hash = entry.sdl_hash if entry is not None and not force else None
    payload = fetch_sdl(
        endpoint,
        config.config_dir,
        environ=environ,
        if_none_match_hash=sent_hash,
    )
    if payload is not None:
        return payload
    # A 304 is only possible when a conditional request was sent (sent_hash set).
    disk = _read_optional(snapshot)
    if disk is not None and sent_hash is not None:
        original = match_sdl_snapshot(disk, sent_hash)
        if original is not None:
            return SdlPayload(original, sent_hash)
    refetched = fetch_sdl(endpoint, config.config_dir, environ=environ)
    if refetched is None:
        raise ConnectorError(
            "Upstream answered 304 Not Modified to an unconditional request",
            status=304,
        )
    return refetched


def _is_current(
    config: ConsumerConfig,
    entry: LockEntry | None,
    snapshot: Path,
    sdl_hash: str,
    inputs_hash: str,
) -> bool:
    if (
        entry is None
        or entry.sdl_hash != sdl_hash
        or entry.sdl_path != display_path(config.config_dir, snapshot)
        or entry.inputs_hash != inputs_hash
    ):
        return False
    disk = _read_optional(snapshot)
    if disk is None or match_sdl_snapshot(disk, sdl_hash) is None:
        return False
    for artifact, expected in entry.artifacts.items():
        data = _read_optional(config.config_dir / artifact)
        if data is None or hash_artifact(data) != expected:
            return False
    return True


def _run_custom(
    config: ConsumerConfig, source: SourceConfig, snapshot: Path, sdl_hash: str
) -> None:
    custom = source.custom
    if custom is None:
        raise ConfigError(f"Source {source.name!r} has no custom command configured.")
    cwd = resolve_path(config.config_dir, custom.cwd or ".")
    try:
        environment = os.environ.copy()
        environment.update(
            {
                "SDL_BRIDGE_SOURCE": source.name,
                "SDL_BRIDGE_SDL_PATH": str(snapshot.resolve()),
                "SDL_BRIDGE_HASH": sdl_hash,
            }
        )
        result = run_shell_command(
            custom.command,
            cwd=cwd,
            env=environment,
            timeout_s=CUSTOM_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired as exc:
        raise CodegenError(
            f"Custom command {custom.command!r} timed out after {CUSTOM_TIMEOUT_S:g}s"
        ) from exc
    except (OSError, ValueError) as exc:
        raise CodegenError(f"Could not run custom command {custom.command!r}: {exc}") from exc
    if result.returncode != 0:
        stderr = result.stderr.decode("utf-8", errors="replace").strip()
        raise CodegenError(
            f"Custom command {custom.command!r} exited with code {result.returncode}"
            + (f": {stderr}" if stderr else "")
        )


def local_state_is_current(
    config: ConsumerConfig, source: SourceConfig, sdl_hash: str
) -> bool:
    """True when the snapshot, artifacts and lockfile already match *sdl_hash*.

    Used by ``watch`` after a 304 to decide whether a forced download is needed.
    """
    try:
        entry = read_lockfile(config.lockfile).get(source.name)
        documents = _discover(config, source)
        inputs_hash = compute_inputs_hash(config, source, sdl_hash, documents)
    except (SdlBridgeError, OSError):
        return False
    return _is_current(
        config, entry, source.snapshot_path(config.config_dir), sdl_hash, inputs_hash
    )


def sync_payload(
    config: ConsumerConfig,
    source: SourceConfig,
    payload: SdlPayload,
    *,
    force: bool = False,
) -> SyncOutcome:
    """Run the artifact pipeline for SDL bytes that were already fetched.

    Raises on failure (unlike :func:`sync_sources`, which reports per source).
    """
    entry = read_lockfile(config.lockfile).get(source.name)
    return _apply_payload(config, source, payload, entry, force=force)


def _sync_source(
    config: ConsumerConfig,
    source: SourceConfig,
    *,
    ci: bool,
    force: bool,
    environ: Mapping[str, str],
) -> SyncOutcome:
    snapshot = source.snapshot_path(config.config_dir)
    entry = read_lockfile(config.lockfile).get(source.name)
    payload = _fetch(
        config, source, entry, snapshot, ci=ci, force=force, environ=environ
    )
    return _apply_payload(config, source, payload, entry, force=force)


def _apply_payload(
    config: ConsumerConfig,
    source: SourceConfig,
    payload: SdlPayload,
    entry: LockEntry | None,
    *,
    force: bool,
) -> SyncOutcome:
    snapshot = source.snapshot_path(config.config_dir)
    snapshot_shown = display_path(config.config_dir, snapshot)
    documents = _discover(config, source)
    inputs_hash = compute_inputs_hash(config, source, payload.hash, documents)
    if not force and _is_current(config, entry, snapshot, payload.hash, inputs_hash):
        return SyncOutcome(source.name, "unchanged", f"schema {payload.hash[:12]} unchanged")

    write_atomic(snapshot, payload.data)
    tracked: list[Path] = [snapshot] if source.sdl is not None else []

    rendered = render_artifacts(config, source, payload.data, documents)
    for path, data in rendered.files.items():
        write_atomic(path, data)
        tracked.append(path)

    if source.custom is not None:
        _run_custom(config, source, snapshot, payload.hash)
        for output in source.custom.outputs:
            path = resolve_path(config.config_dir, output)
            if not path.is_file():
                raise CodegenError(
                    f"Custom command {source.custom.command!r} did not produce {output}"
                )
            tracked.append(path)

    artifacts = {
        display_path(config.config_dir, path): hash_artifact(path.read_bytes())
        for path in tracked
    }
    update_source(
        config.lockfile,
        source.name,
        LockEntry(
            sdl_hash=payload.hash,
            sdl_path=snapshot_shown,
            updated_at=_timestamp(),
            artifacts=artifacts,
            inputs_hash=inputs_hash,
        ),
    )
    return SyncOutcome(
        source.name,
        "updated",
        f"schema {payload.hash[:12]} written to {snapshot_shown}",
        tuple(rendered.diagnostics),
    )


def sync_sources(
    config: ConsumerConfig,
    *,
    names: Sequence[str] | None = None,
    ci: bool = False,
    force: bool = False,
    environ: Mapping[str, str] | None = None,
) -> list[SyncOutcome]:
    env = os.environ if environ is None else environ
    outcomes: list[SyncOutcome] = []
    for source in config.selected(names):
        try:
            outcomes.append(_sync_source(config, source, ci=ci, force=force, environ=env))
        except ConfigError:
            raise
        except (SdlBridgeError, OSError) as exc:
            outcomes.append(SyncOutcome(source.name, "failed", str(exc)))
        except Exception as exc:  # noqa: BLE001 - isolate unexpected failures per source
            outcomes.append(
                SyncOutcome(source.name, "failed", f"{type(exc).__name__}: {exc}")
            )
    return outcomes
