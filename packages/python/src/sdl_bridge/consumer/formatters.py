"""Render a consumer ``Report`` as text, JSON or GitHub annotations."""

from __future__ import annotations

import json
from typing import Literal

from .diagnostics import Diagnostic, Report

OutputFormat = Literal["text", "json", "github"]

_DEFAULT_HINTS: dict[str, str] = {
    "INVALID_OPERATION": "Fix the reported operation against the local SDL.",
    "SYNTAX_ERROR": "Fix the GraphQL syntax in the source document.",
    "DUPLICATE_OPERATION": "Rename one of the duplicate operations.",
    "UNKNOWN_FRAGMENT": (
        "Define the fragment in the same document; "
        "Python call sites send only the string they wrap."
    ),
    "DYNAMIC_DOCUMENT": (
        "Use a string literal, or add `# sdl-bridge-ignore` "
        "if the document is intentionally dynamic."
    ),
}


def _sort_key(d: Diagnostic) -> tuple[str, str, int, int, str, str]:
    return (d.source or "", d.file or "", d.line or 0, d.column or 0, d.code, d.message)


def _location(d: Diagnostic) -> str:
    parts = [d.file if d.file is not None else "<unknown>"]
    if d.line is not None:
        parts.append(str(d.line))
        if d.column is not None:
            parts.append(str(d.column))
    return ":".join(parts)


def _plural(count: int, word: str) -> str:
    return f"{count} {word}{'' if count == 1 else 's'}"


def _format_text(report: Report) -> str:
    lines: list[str] = []
    grouped: dict[str, list[Diagnostic]] = {}
    for d in sorted(report.diagnostics, key=_sort_key):
        grouped.setdefault(d.source or "(global)", []).append(d)

    for source in sorted(grouped):
        lines.append(f"[{source}]")
        for d in grouped[source]:
            lines.append(f"  {_location(d)}  {d.severity}  {d.code}  {d.message}")
            hint = d.hint if d.hint is not None else _DEFAULT_HINTS.get(d.code)
            if hint is not None:
                lines.append(f"    hint: {hint}")

    errors = sum(1 for d in report.diagnostics if d.severity == "error")
    warnings = sum(1 for d in report.diagnostics if d.severity == "warning")

    if lines:
        lines.append("")
    if errors == 0 and warnings == 0:
        lines.append(f"sdl-bridge: all checks passed ({_plural(len(report.sources), 'source')})")
    else:
        lines.append(
            f"sdl-bridge: {_plural(errors, 'error')}, {_plural(warnings, 'warning')} "
            f"(exit code {report.exit_code})"
        )
    return "\n".join(lines) + "\n"


def _format_json(report: Report) -> str:
    payload = {
        "ok": report.ok,
        "exitCode": report.exit_code,
        "sources": {name: s.to_json() for name, s in report.sources.items()},
        "diagnostics": [d.to_json() for d in report.diagnostics],
    }
    return json.dumps(payload, indent=2, ensure_ascii=False) + "\n"


def _escape_data(value: str) -> str:
    return value.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def _escape_property(value: str) -> str:
    return _escape_data(value).replace(":", "%3A").replace(",", "%2C")


def _format_github(report: Report) -> str:
    lines: list[str] = []
    for d in sorted(report.diagnostics, key=_sort_key):
        props: list[str] = []
        if d.file is not None:
            props.append(f"file={_escape_property(d.file)}")
            if d.line is not None:
                props.append(f"line={d.line}")
                if d.column is not None:
                    props.append(f"col={d.column}")
        level = "warning" if d.severity == "warning" else "error"
        prefix = f"::{level} {','.join(props)}::" if props else f"::{level}::"
        lines.append(f"{prefix}{_escape_data(d.message)}")
    return "\n".join(lines) + "\n" if lines else ""


def format_report(report: Report, fmt: OutputFormat = "text") -> str:
    if fmt == "json":
        return _format_json(report)
    if fmt == "github":
        return _format_github(report)
    return _format_text(report)
