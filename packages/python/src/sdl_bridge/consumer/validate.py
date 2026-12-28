"""Offline validation of extracted documents against the schema snapshot.

Every document is validated on its own: each fragment an operation spreads
(directly or transitively) must be defined in the same document, because a
Python call site sends exactly the string it wraps.
"""

from __future__ import annotations

import os
from collections.abc import Sequence
from pathlib import Path

from graphql import (
    DocumentNode,
    FragmentDefinitionNode,
    FragmentSpreadNode,
    GraphQLError,
    GraphQLSchema,
    GraphQLSyntaxError,
    Node,
    Visitor,
    OperationDefinitionNode,
    build_schema,
    parse,
    specified_rules,
    validate,
    visit,
)
from graphql.validation import (
    ExecutableDefinitionsRule,
    KnownFragmentNamesRule,
    LoneAnonymousOperationRule,
    NoUnusedFragmentsRule,
    UniqueFragmentNamesRule,
    UniqueOperationNamesRule,
)

from .config import (
    ConsumerConfig,
    RulePolicy,
    SourceConfig,
    ValidationConfig,
    resolve_path,
)
from .diagnostics import (
    Diagnostic,
    Report,
    Severity,
    SourceReport,
    build_report,
    display_path,
)
from .documents import (
    ExtractedDocument,
    discover_documents,
    extract_documents,
    offset_position,
)

_EXCLUDED_RULES = frozenset(
    {
        NoUnusedFragmentsRule,
        LoneAnonymousOperationRule,
        UniqueOperationNamesRule,
        KnownFragmentNamesRule,
    }
)
_RULES = tuple(rule for rule in specified_rules if rule not in _EXCLUDED_RULES)
_REQUIRE_NAMED_MESSAGE = (
    "Anonymous operations are not allowed because "
    "validation.require_named_operations is enabled. "
    'Give the operation a name (for example, "query MyQuery { ... }").'
)


def load_snapshot_schema(
    path: Path, *, source_name: str, config_dir: Path
) -> tuple[GraphQLSchema | None, list[Diagnostic]]:
    shown = display_path(config_dir, path)
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, [
            Diagnostic(
                "SDL_MISSING",
                "error",
                f"Schema snapshot {shown} does not exist.",
                source=source_name,
                file=shown,
                hint=f"Run: sdl-bridge consumer sync --source {source_name}",
            )
        ]
    except (OSError, UnicodeDecodeError) as exc:
        return None, [
            Diagnostic(
                "SDL_INVALID",
                "error",
                f"Schema snapshot {shown} cannot be read: {exc}",
                source=source_name,
                file=shown,
            )
        ]
    try:
        return build_schema(text), []
    except Exception as exc:  # noqa: BLE001 - any build failure is an invalid snapshot (as JS)
        line = column = None
        positions = exc.positions if isinstance(exc, GraphQLError) else None
        if positions:
            line, column = offset_position(text, positions[0])
        message = exc.message if isinstance(exc, GraphQLError) else str(exc) or type(exc).__name__
        return None, [
            Diagnostic(
                "SDL_INVALID",
                "error",
                f"Schema snapshot {shown} is not a valid GraphQL schema: {message}",
                source=source_name,
                file=shown,
                line=line,
                column=column,
                hint="Run `sdl-bridge consumer sync --force` to refetch it.",
            )
        ]


def _severity(policy: RulePolicy, fail_on_warnings: bool) -> Severity:
    if policy == "error" or fail_on_warnings:
        return "error"
    return "warning"


def _position(
    document: ExtractedDocument, error: GraphQLError
) -> tuple[int | None, int | None]:
    if error.locations:
        first = error.locations[0]
        return document.map_location(first.line, first.column)
    return _node_position(document, error.nodes[0] if error.nodes else None)


def _node_position(
    document: ExtractedDocument, node: Node | None
) -> tuple[int | None, int | None]:
    if node is None or node.loc is None:
        return (None, None)
    token = node.loc.start_token
    return document.map_location(token.line, token.column)


def _diagnostic(
    code: str,
    severity: Severity,
    message: str,
    source_name: str,
    document: ExtractedDocument,
    position: tuple[int | None, int | None],
) -> Diagnostic:
    return Diagnostic(
        code,  # type: ignore[arg-type]
        severity,
        message,
        source=source_name,
        file=document.display_file,
        line=position[0],
        column=position[1],
    )


class _SpreadCollector(Visitor):
    def __init__(self) -> None:
        super().__init__()
        self.spreads: list[FragmentSpreadNode] = []

    def enter_fragment_spread(self, node: FragmentSpreadNode, *_: object) -> None:
        self.spreads.append(node)


def _spreads(node: Node) -> list[FragmentSpreadNode]:
    collector = _SpreadCollector()
    visit(node, collector)
    return collector.spreads


def _dependencies(
    roots: Sequence[Node], fragments: dict[str, FragmentDefinitionNode]
) -> tuple[list[FragmentDefinitionNode], list[FragmentSpreadNode]]:
    """Fragments reachable from ``roots`` (excluding the roots) and missing spreads."""
    found: dict[str, FragmentDefinitionNode] = {}
    missing: list[FragmentSpreadNode] = []
    pending = [spread for root in roots for spread in _spreads(root)]
    while pending:
        spread = pending.pop(0)
        name = spread.name.value
        definition = fragments.get(name)
        if definition is None:
            missing.append(spread)
        elif name not in found:
            found[name] = definition
            pending.extend(_spreads(definition))
    unique = [d for d in found.values() if not any(d is root for root in roots)]
    return unique, missing


def _validate_unit(
    schema: GraphQLSchema,
    roots: Sequence[Node],
    fragments: dict[str, FragmentDefinitionNode],
    document: ExtractedDocument,
    source_name: str,
) -> tuple[list[Diagnostic], set[str]]:
    dependencies, missing = _dependencies(roots, fragments)
    used = {d.name.value for d in dependencies}
    out: list[Diagnostic] = []
    if missing:
        for spread in missing:
            out.append(
                _diagnostic(
                    "UNKNOWN_FRAGMENT",
                    "error",
                    f'Unknown fragment "{spread.name.value}". Fragments must be '
                    "defined in the same document as the operation that uses them.",
                    source_name,
                    document,
                    _node_position(document, spread),
                )
            )
        return out, used
    unit = DocumentNode(definitions=(*roots, *dependencies))  # type: ignore[arg-type]
    for error in validate(schema, unit, list(_RULES)):
        out.append(
            _diagnostic(
                "INVALID_OPERATION",
                "error",
                error.message,
                source_name,
                document,
                _position(document, error),
            )
        )
    return out, used


def _parse_document(
    document: ExtractedDocument, source_name: str
) -> tuple[DocumentNode | None, list[Diagnostic]]:
    """Parse once; a syntax error yields no document and one SYNTAX_ERROR."""
    try:
        return parse(document.text), []
    except GraphQLSyntaxError as error:
        return None, [
            _diagnostic(
                "SYNTAX_ERROR",
                "error",
                error.message,
                source_name,
                document,
                _position(document, error),
            )
        ]


def _validate_document(
    schema: GraphQLSchema,
    document: ExtractedDocument,
    parsed: DocumentNode,
    source_name: str,
    validation: ValidationConfig,
) -> list[Diagnostic]:
    operations = [d for d in parsed.definitions if isinstance(d, OperationDefinitionNode)]
    fragments: dict[str, FragmentDefinitionNode] = {}
    for definition in parsed.definitions:
        if isinstance(definition, FragmentDefinitionNode):
            fragments.setdefault(definition.name.value, definition)

    out: list[Diagnostic] = []
    for error in validate(schema, parsed, [ExecutableDefinitionsRule, UniqueFragmentNamesRule]):
        out.append(
            _diagnostic(
                "INVALID_OPERATION",
                "error",
                error.message,
                source_name,
                document,
                _position(document, error),
            )
        )

    reachable: set[str] = set()
    for operation in operations:
        found, used = _validate_unit(schema, [operation], fragments, document, source_name)
        out.extend(found)
        reachable |= used
    for name, fragment in fragments.items():
        if name in reachable:
            continue
        found, _ = _validate_unit(schema, [fragment], fragments, document, source_name)
        out.extend(found)
        if validation.no_unused_fragments != "off":
            out.append(
                _diagnostic(
                    "INVALID_OPERATION",
                    _severity(validation.no_unused_fragments, validation.fail_on_warnings),
                    f'Fragment "{name}" is never used.',
                    source_name,
                    document,
                    _node_position(document, fragment.name),
                )
            )

    if validation.require_named_operations:
        for operation in operations:
            if operation.name is None:
                out.append(
                    _diagnostic(
                        "INVALID_OPERATION",
                        "error",
                        _REQUIRE_NAMED_MESSAGE,
                        source_name,
                        document,
                        _node_position(document, operation),
                    )
                )
    elif validation.lone_anonymous_operation != "off":
        severity = _severity(validation.lone_anonymous_operation, validation.fail_on_warnings)
        for error in validate(schema, parsed, [LoneAnonymousOperationRule]):
            out.append(
                _diagnostic(
                    "INVALID_OPERATION",
                    severity,
                    error.message,
                    source_name,
                    document,
                    _position(document, error),
                )
            )
    return out


def _duplicate_operations(
    parsed_documents: Sequence[tuple[ExtractedDocument, DocumentNode]],
    source_name: str,
    validation: ValidationConfig,
) -> list[Diagnostic]:
    if validation.unique_operation_names == "off":
        return []
    severity = _severity(validation.unique_operation_names, validation.fail_on_warnings)
    seen: dict[str, tuple[str, int | None, int | None]] = {}
    out: list[Diagnostic] = []
    for document, parsed in parsed_documents:
        for definition in parsed.definitions:
            if not isinstance(definition, OperationDefinitionNode) or definition.name is None:
                continue
            name = definition.name.value
            position = _node_position(document, definition.name)
            previous = seen.get(name)
            if previous is None:
                seen[name] = (document.display_file, *position)
                continue
            out.append(
                _diagnostic(
                    "DUPLICATE_OPERATION",
                    severity,
                    f'Duplicate operation name "{name}" (also defined at '
                    f"{previous[0]}:{previous[1]}:{previous[2]}).",
                    source_name,
                    document,
                    position,
                )
            )
    return out


def validate_documents(
    schema: GraphQLSchema,
    documents: Sequence[ExtractedDocument],
    *,
    source_name: str,
    validation: ValidationConfig,
) -> list[Diagnostic]:
    diagnostics: list[Diagnostic] = []
    parsed_documents: list[tuple[ExtractedDocument, DocumentNode]] = []
    for document in documents:
        parsed, syntax = _parse_document(document, source_name)
        diagnostics.extend(syntax)
        if parsed is None:
            continue
        parsed_documents.append((document, parsed))
        diagnostics.extend(_validate_document(schema, document, parsed, source_name, validation))
    diagnostics.extend(_duplicate_operations(parsed_documents, source_name, validation))
    seen: set[Diagnostic] = set()
    unique: list[Diagnostic] = []
    for diagnostic in diagnostics:
        if diagnostic not in seen:
            seen.add(diagnostic)
            unique.append(diagnostic)
    return unique


def generated_paths(config: ConsumerConfig) -> set[Path]:
    """Files written by any configured source; never treated as input documents.

    Sibling outputs count too: a broad glob such as ``src/**/*.py`` also matches them.
    """
    paths: set[Path] = set()
    for source in config.sources.values():
        paths.add(source.snapshot_path(config.config_dir))
        if source.codegen is not None:
            paths.add(resolve_path(config.config_dir, source.codegen.path))
        if source.custom is not None:
            paths.update(
                resolve_path(config.config_dir, output)
                for output in source.custom.outputs
            )
    # Lexical (no symlink resolution), matching discover_documents.
    return {Path(os.path.abspath(path)) for path in paths}


def validate_source(config: ConsumerConfig, source: SourceConfig) -> SourceReport:
    snapshot = source.snapshot_path(config.config_dir)
    schema, snapshot_diagnostics = load_snapshot_schema(
        snapshot, source_name=source.name, config_dir=config.config_dir
    )
    files = discover_documents(
        config.config_dir, source.documents, generated_paths(config)
    )
    extraction = extract_documents(
        config.config_dir,
        files,
        source_name=source.name,
        call_names=config.validation.call_names,
        fail_on_warnings=config.validation.fail_on_warnings,
    )
    diagnostics = [*snapshot_diagnostics, *extraction.diagnostics]
    if schema is not None:
        diagnostics.extend(
            validate_documents(
                schema,
                extraction.documents,
                source_name=source.name,
                validation=config.validation,
            )
        )
    return SourceReport(
        source=source.name,
        ok=not any(d.severity == "error" for d in diagnostics),
        document_count=len(extraction.documents),
        diagnostics=diagnostics,
        sdl_path=display_path(config.config_dir, snapshot),
    )


def validate_all(config: ConsumerConfig, names: Sequence[str] | None = None) -> Report:
    reports = {
        source.name: validate_source(config, source) for source in config.selected(names)
    }
    return build_report(reports)
