"""Diagnostics, exit-code mapping and the report model for the consumer."""

from __future__ import annotations

import os
from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

Severity = Literal["error", "warning"]

DiagnosticCode = Literal[
    "CONFIG_ERROR",
    "LOCKFILE_INVALID",
    "SDL_MISSING",
    "SDL_INVALID",
    "DOCUMENT_PARSE_ERROR",
    "SYNTAX_ERROR",
    "INVALID_OPERATION",
    "UNKNOWN_FRAGMENT",
    "DUPLICATE_OPERATION",
    "DYNAMIC_DOCUMENT",
    "UNMAPPED_SCALAR",
    "CODEGEN_SKIPPED_OPERATION",
    "TAMPERED_ARTIFACT",
    "MISSING_ARTIFACT",
    "STALE_ARTIFACT",
    "STALE_SOURCE",
    "SOURCE_UNREACHABLE",
    "SOURCE_HEALTH_ERROR",
    "RUNTIME_ERROR",
]

EXIT_OK, EXIT_INVALID_OPERATIONS, EXIT_STALE, EXIT_TAMPERED, EXIT_UNREACHABLE, EXIT_CONFIG = (
    0,
    1,
    2,
    3,
    4,
    5,
)

# Exit code implied by an error-severity diagnostic. Warning-only codes
# (UNMAPPED_SCALAR, CODEGEN_SKIPPED_OPERATION) map to config if ever an error.
_EXIT_CODE_BY_CODE: dict[str, int] = {
    "CONFIG_ERROR": EXIT_CONFIG,
    "LOCKFILE_INVALID": EXIT_CONFIG,
    "SDL_MISSING": EXIT_CONFIG,
    "SDL_INVALID": EXIT_CONFIG,
    "RUNTIME_ERROR": EXIT_CONFIG,
    "UNMAPPED_SCALAR": EXIT_CONFIG,
    "CODEGEN_SKIPPED_OPERATION": EXIT_CONFIG,
    "DOCUMENT_PARSE_ERROR": EXIT_INVALID_OPERATIONS,
    "SYNTAX_ERROR": EXIT_INVALID_OPERATIONS,
    "INVALID_OPERATION": EXIT_INVALID_OPERATIONS,
    "UNKNOWN_FRAGMENT": EXIT_INVALID_OPERATIONS,
    "DUPLICATE_OPERATION": EXIT_INVALID_OPERATIONS,
    "DYNAMIC_DOCUMENT": EXIT_INVALID_OPERATIONS,
    "TAMPERED_ARTIFACT": EXIT_TAMPERED,
    "MISSING_ARTIFACT": EXIT_TAMPERED,
    "STALE_ARTIFACT": EXIT_TAMPERED,
    "STALE_SOURCE": EXIT_STALE,
    "SOURCE_UNREACHABLE": EXIT_UNREACHABLE,
    "SOURCE_HEALTH_ERROR": EXIT_UNREACHABLE,
}

# 5 > 3 > 1 > 4 > 2 > 0; source ordering cannot change the result.
_PRECEDENCE = (EXIT_CONFIG, EXIT_TAMPERED, EXIT_INVALID_OPERATIONS, EXIT_UNREACHABLE, EXIT_STALE)


@dataclass(frozen=True)
class Diagnostic:
    code: DiagnosticCode
    severity: Severity
    message: str
    source: str | None = None
    file: str | None = None
    line: int | None = None
    column: int | None = None
    hint: str | None = None

    def to_json(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "code": self.code,
            "severity": self.severity,
            "message": self.message,
            "source": self.source,
            "file": self.file,
            "line": self.line,
            "column": self.column,
            "hint": self.hint,
        }
        return {key: value for key, value in data.items() if value is not None}


def compute_exit_code(diagnostics: Iterable[Diagnostic]) -> int:
    candidates = {
        _EXIT_CODE_BY_CODE[d.code] for d in diagnostics if d.severity == "error"
    }
    for exit_code in _PRECEDENCE:
        if exit_code in candidates:
            return exit_code
    return EXIT_OK


@dataclass
class SourceReport:
    source: str
    ok: bool
    document_count: int
    diagnostics: list[Diagnostic] = field(default_factory=list)
    sdl_path: str | None = None

    def to_json(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "source": self.source,
            "ok": self.ok,
            "sdlPath": self.sdl_path,
            "documentCount": self.document_count,
            "diagnostics": [d.to_json() for d in self.diagnostics],
        }
        return {key: value for key, value in data.items() if value is not None}


@dataclass
class Report:
    ok: bool
    exit_code: int
    sources: dict[str, SourceReport]
    diagnostics: list[Diagnostic]


def build_report(
    sources: dict[str, SourceReport], extra: Iterable[Diagnostic] = ()
) -> Report:
    diagnostics = list(extra)
    resolved: dict[str, SourceReport] = {}
    for name, source_report in sources.items():
        ok = not any(d.severity == "error" for d in source_report.diagnostics)
        resolved[name] = replace(source_report, ok=ok, diagnostics=list(source_report.diagnostics))
        diagnostics.extend(source_report.diagnostics)
    sources = resolved
    exit_code = compute_exit_code(diagnostics)
    return Report(
        ok=exit_code == EXIT_OK,
        exit_code=exit_code,
        sources=sources,
        diagnostics=diagnostics,
    )


def display_path(config_dir: Path, path: Path) -> str:
    """Lexical POSIX path relative to ``config_dir`` (``../`` allowed, as in JS).

    Falls back to the absolute POSIX path for ``config_dir`` itself or when no
    relative path exists (different drive).
    """
    target = os.path.abspath(path)
    try:
        relative = os.path.relpath(target, os.path.abspath(config_dir))
    except ValueError:
        return Path(target).as_posix()
    if relative == os.curdir:
        return Path(target).as_posix()
    return Path(relative).as_posix()
