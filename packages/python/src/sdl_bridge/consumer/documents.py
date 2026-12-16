"""Static discovery and extraction of GraphQL documents.

Project code is never imported or executed: ``.py`` files are parsed with
``ast`` and ``.graphql``/``.gql`` files are read as UTF-8 text.
"""

from __future__ import annotations

import ast
import glob
import io
import re
import tokenize
from collections.abc import Collection, Sequence
from dataclasses import dataclass, field
from pathlib import Path

from .diagnostics import Diagnostic, display_path

IGNORE_MARKER = "# sdl-bridge-ignore"
_EXCLUDED_SEGMENTS = frozenset({".venv", "__pycache__", ".git", "node_modules"})
_NEWLINE = re.compile(r"\r\n|\r|\n")
_GRAPHQL_SUFFIXES = frozenset({".graphql", ".gql"})


@dataclass(frozen=True)
class ExtractedDocument:
    file: Path
    display_file: str
    text: str
    line: int
    column: int
    exact: bool

    def map_location(self, line: int, column: int) -> tuple[int, int]:
        """Map a 1-based position inside ``text`` to a host-file position."""
        if not self.exact:
            return (self.line, self.column)
        return (
            self.line + line - 1,
            self.column + column - 1 if line == 1 else column,
        )


@dataclass
class ExtractionResult:
    documents: list[ExtractedDocument] = field(default_factory=list)
    diagnostics: list[Diagnostic] = field(default_factory=list)
    files: list[Path] = field(default_factory=list)


def expand_braces(pattern: str) -> list[str]:
    """Expand ``{a,b}`` alternatives, including nested ones, in order."""
    start = pattern.find("{")
    if start == -1:
        return [pattern]
    depth = 0
    end = -1
    cuts = [start]
    for i in range(start, len(pattern)):
        ch = pattern[i]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                end = i
                break
        elif ch == "," and depth == 1:
            cuts.append(i)
    if end == -1:
        return [pattern]
    cuts.append(end)
    prefix, suffix = pattern[:start], pattern[end + 1 :]
    out: list[str] = []
    for a, b in zip(cuts, cuts[1:]):
        for alternative in expand_braces(pattern[a + 1 : b]):
            out.extend(expand_braces(prefix + alternative + suffix))
    return out


def discover_documents(
    config_dir: Path, patterns: Sequence[str], ignore: Collection[Path]
) -> list[Path]:
    """Files matching ``patterns`` under ``config_dir``, sorted and de-duplicated."""
    base = Path(config_dir).resolve()
    ignored = {Path(p).resolve() for p in ignore}
    found: dict[Path, Path] = {}
    for pattern in patterns:
        for expanded in expand_braces(pattern):
            for match in glob.glob(str(Path(config_dir) / expanded), recursive=True):
                path = Path(match)
                if not path.is_file():
                    continue
                resolved = path.resolve()
                if resolved in ignored:
                    continue
                try:
                    parts = resolved.relative_to(base).parts
                except ValueError:
                    parts = resolved.parts
                if _EXCLUDED_SEGMENTS.intersection(parts):
                    continue
                found.setdefault(resolved, path)
    return sorted(found.values())


def extract_documents(
    config_dir: Path,
    files: Sequence[Path],
    *,
    source_name: str,
    call_names: Sequence[str],
    fail_on_warnings: bool,
) -> ExtractionResult:
    result = ExtractionResult()
    names = set(call_names)
    for file in files:
        result.files.append(file)
        shown = display_path(config_dir, file)

        def diag(code, severity, message, line=None, column=None, *, _shown=shown):
            return Diagnostic(
                code=code,
                severity=severity,
                message=message,
                source=source_name,
                file=_shown,
                line=line,
                column=column,
            )

        suffix = Path(file).suffix.lower()
        if suffix not in _GRAPHQL_SUFFIXES and suffix != ".py":
            continue  # only GraphQL and Python files carry documents
        try:
            # utf-8-sig: a BOM is not part of the Python source
            encoding = "utf-8-sig" if suffix == ".py" else "utf-8"
            text = Path(file).read_bytes().decode(encoding)
        except (UnicodeDecodeError, OSError) as exc:
            result.diagnostics.append(
                diag("DOCUMENT_PARSE_ERROR", "error", f"Cannot read {shown} as UTF-8: {exc}")
            )
            continue
        if suffix == ".py":
            _extract_python(text, file, shown, names, fail_on_warnings, result, diag)
        else:
            result.documents.append(ExtractedDocument(Path(file), shown, text, 1, 1, True))
    return result


def _extract_python(text, file, shown, names, fail_on_warnings, result, diag) -> None:
    try:
        tree = ast.parse(text, filename=str(file))
    except SyntaxError as exc:
        result.diagnostics.append(
            diag(
                "DOCUMENT_PARSE_ERROR",
                "error",
                f"Cannot parse {shown}: {exc.msg}",
                exc.lineno,
                exc.offset or None,
            )
        )
        return
    except ValueError as exc:
        result.diagnostics.append(
            diag("DOCUMENT_PARSE_ERROR", "error", f"Cannot parse {shown}: {exc}")
        )
        return

    lines = _NEWLINE.split(text)
    calls = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and node.args and _call_name(node) in names
    ]
    calls.sort(key=lambda n: (n.lineno, n.col_offset))
    for call in calls:
        arg = call.args[0]
        if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
            result.documents.append(_literal_document(text, lines, file, shown, arg))
            continue
        if _is_ignored(lines, call.lineno):
            continue
        severity = "error" if fail_on_warnings else "warning"
        result.diagnostics.append(
            diag(
                "DYNAMIC_DOCUMENT",
                severity,
                "Cannot statically extract a GraphQL document from a non-literal argument; "
                f"use a string literal or add '{IGNORE_MARKER}'.",
                arg.lineno,
                _char_column(lines, arg.lineno, arg.col_offset),
            )
        )


def _call_name(call: ast.Call) -> str | None:
    func = call.func
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return None


def _is_ignored(lines: list[str], lineno: int) -> bool:
    here = lines[lineno - 1] if 0 < lineno <= len(lines) else ""
    above = lines[lineno - 2] if 1 < lineno <= len(lines) + 1 else ""
    return IGNORE_MARKER in here or IGNORE_MARKER in above


def _char_column(lines: list[str], lineno: int, byte_offset: int) -> int:
    """1-based character column for a UTF-8 byte offset on a line."""
    line = lines[lineno - 1] if 0 < lineno <= len(lines) else ""
    return len(line.encode("utf-8")[:byte_offset].decode("utf-8", errors="ignore")) + 1


def _literal_document(text, lines, file, shown, node: ast.Constant) -> ExtractedDocument:
    value: str = node.value
    segment = ast.get_source_segment(text, node) or ""
    prefix_len = len(segment) - len(segment.lstrip("rRuUbBfF"))
    rest = segment[prefix_len:]
    quote = rest[:3] if rest[:3] in ('"""', "'''") else rest[:1]
    body = rest[len(quote) : len(rest) - len(quote)]
    body = _NEWLINE.sub("\n", body)  # Python normalizes newlines inside literals
    exact = _is_single_string_token(segment) and body == value
    column = _char_column(lines, node.lineno, node.col_offset) + prefix_len + len(quote)
    return ExtractedDocument(Path(file), shown, value, node.lineno, column, exact)


def _is_single_string_token(segment: str) -> bool:
    if not segment:
        return False
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(segment).readline))
    except (tokenize.TokenError, SyntaxError):
        return False
    return sum(1 for t in tokens if t.type == tokenize.STRING) == 1
