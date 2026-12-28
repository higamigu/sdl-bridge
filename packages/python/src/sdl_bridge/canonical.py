"""Canonical SDL printing, hashing, and atomic file writes.

Canonicalization is owned by the core package so every adapter and every
language binding observes byte-identical SDL and SHA-256 hashes.
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import time
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from graphql import (
    DEFAULT_DEPRECATION_REASON,
    DirectiveDefinitionNode,
    DocumentNode,
    EnumTypeDefinitionNode,
    EnumTypeExtensionNode,
    GraphQLSchema,
    InputObjectTypeDefinitionNode,
    InputObjectTypeExtensionNode,
    InterfaceTypeDefinitionNode,
    InterfaceTypeExtensionNode,
    ObjectTypeDefinitionNode,
    ObjectTypeExtensionNode,
    ScalarTypeDefinitionNode,
    ScalarTypeExtensionNode,
    SchemaDefinitionNode,
    SchemaExtensionNode,
    StringValueNode,
    UnionTypeDefinitionNode,
    UnionTypeExtensionNode,
    lexicographic_sort_schema,
    parse,
    print_ast,
    print_schema,
)
from graphql.language import TokenKind
from graphql.language.lexer import Lexer
from graphql.language.source import Source


@dataclass(frozen=True)
class CanonicalResult:
    """Canonical SDL plus its exact UTF-8 byte representation and SHA-256."""

    sdl: str
    hash: str
    sdl_bytes: bytes


def _node_name(node: object) -> str:
    name = getattr(node, "name", None)
    value = getattr(name, "value", None)
    return value if isinstance(value, str) else ""


def _children(node: object, attribute: str) -> tuple:
    return tuple(getattr(node, attribute, None) or ())


def _directive_arguments(directive: object) -> tuple[tuple[str, str], ...]:
    """Argument names and values, the same for every way to write them.

    ``@deprecated`` equals ``@deprecated(reason: "No longer supported")``, the order
    of arguments has no meaning, and a string may be written as a block string.
    """

    arguments: dict[str, str] = {}
    for argument in _children(directive, "arguments"):
        value = argument.value
        if isinstance(value, StringValueNode):
            value = StringValueNode(value=value.value, block=False)
        arguments[_node_name(argument)] = print_ast(value)
    if _node_name(directive) == "deprecated":
        arguments.setdefault(
            "reason", print_ast(StringValueNode(value=DEFAULT_DEPRECATION_REASON, block=False))
        )
    return tuple(sorted(arguments.items()))


_DirectiveKey = tuple[str, str, str, str, tuple[tuple[str, str], ...]]


def _collect_directive_keys(document: DocumentNode) -> Counter[_DirectiveKey]:
    """Count applied directives by location, name and arguments."""

    keys: Counter[_DirectiveKey] = Counter()

    def add(node: object, kind: str, type_name: str, field_name: str) -> None:
        for directive in _children(node, "directives"):
            keys[
                (
                    kind,
                    type_name,
                    field_name,
                    _node_name(directive),
                    _directive_arguments(directive),
                )
            ] += 1

    for definition in document.definitions:
        type_name = _node_name(definition)
        kind = "schema" if isinstance(
            definition, (SchemaDefinitionNode, SchemaExtensionNode)
        ) else "type"
        add(definition, kind, type_name, "")

        if isinstance(
            definition, (InputObjectTypeDefinitionNode, InputObjectTypeExtensionNode)
        ):
            for input_field in _children(definition, "fields"):
                add(input_field, "input_field", type_name, _node_name(input_field))
        else:
            for field in _children(definition, "fields"):
                add(field, "field", type_name, _node_name(field))
                for argument in _children(field, "arguments"):
                    add(
                        argument,
                        "argument",
                        type_name,
                        f"{_node_name(field)}.{_node_name(argument)}",
                    )
        if isinstance(definition, DirectiveDefinitionNode):
            for argument in _children(definition, "arguments"):
                add(
                    argument,
                    "directive_argument",
                    f"directive:{type_name}",
                    _node_name(argument),
                )
        for value in _children(definition, "values"):
            add(value, "enum_value", type_name, _node_name(value))

    return keys


def _rebuild(node: object, **overrides: object) -> object:
    """Copy an AST node, replacing only the supplied fields."""

    values = {key: getattr(node, key) for key in getattr(node, "keys", ())}
    values.update(overrides)
    return node.__class__(**values)


def _sort_key(node: object) -> tuple[int, str]:
    name = getattr(node, "name", None)
    value = getattr(name, "value", None)
    if not isinstance(value, str):
        value = getattr(node, "value", None)
    return (0, value) if isinstance(value, str) else (1, "")


def _sorted(nodes: Iterable[object]) -> tuple:
    return tuple(sorted(nodes, key=_sort_key))


def _sorted_unique(nodes: Iterable[object]) -> tuple:
    """Sort nodes by name/value, dropping exact name/value duplicates.

    Strawberry can emit e.g. ``ENUM | ENUM`` for ``@cost``; a directive
    definition must list each location only once to remain buildable.
    """

    unique: dict[str, object] = {}
    for node in sorted(nodes, key=_sort_key):
        key = _sort_key(node)[1]
        unique.setdefault(key, node)
    return tuple(unique.values())


def _directive_sort_key(node: object) -> tuple[str, str]:
    # Printed form is a stable tie-break for repeatable directives that share
    # a name (for example several @key applications).
    return (_node_name(node), print_ast(node))


def _sorted_directives(nodes: Iterable[object]) -> tuple:
    return tuple(sorted(map(_sort_child, nodes), key=_directive_sort_key))


def _sort_child(node: object) -> object:
    overrides: dict[str, object] = {}
    if hasattr(node, "arguments"):
        overrides["arguments"] = _sorted(
            map(_sort_child, _children(node, "arguments"))
        )
    if hasattr(node, "directives"):
        overrides["directives"] = _sorted_directives(_children(node, "directives"))
    return _rebuild(node, **overrides) if overrides else node


_OPERATION_ORDER = {"query": 0, "mutation": 1, "subscription": 2}


def _sort_definition(node: object) -> object:
    directives = _sorted_directives(_children(node, "directives"))
    if isinstance(node, (ObjectTypeDefinitionNode, ObjectTypeExtensionNode)):
        return _rebuild(
            node,
            interfaces=_sorted(_children(node, "interfaces")),
            fields=_sorted(map(_sort_child, _children(node, "fields"))),
            directives=directives,
        )
    if isinstance(node, (InterfaceTypeDefinitionNode, InterfaceTypeExtensionNode)):
        return _rebuild(
            node,
            interfaces=_sorted(_children(node, "interfaces")),
            fields=_sorted(map(_sort_child, _children(node, "fields"))),
            directives=directives,
        )
    if isinstance(node, (InputObjectTypeDefinitionNode, InputObjectTypeExtensionNode)):
        return _rebuild(
            node,
            fields=_sorted(map(_sort_child, _children(node, "fields"))),
            directives=directives,
        )
    if isinstance(node, (EnumTypeDefinitionNode, EnumTypeExtensionNode)):
        return _rebuild(
            node,
            values=_sorted(map(_sort_child, _children(node, "values"))),
            directives=directives,
        )
    if isinstance(node, (UnionTypeDefinitionNode, UnionTypeExtensionNode)):
        return _rebuild(
            node,
            types=_sorted(_children(node, "types")),
            directives=directives,
        )
    if isinstance(node, (ScalarTypeDefinitionNode, ScalarTypeExtensionNode)):
        return _rebuild(node, directives=directives)
    if isinstance(node, DirectiveDefinitionNode):
        return _rebuild(
            node,
            arguments=_sorted(map(_sort_child, _children(node, "arguments"))),
            locations=_sorted_unique(_children(node, "locations")),
        )
    if isinstance(node, (SchemaDefinitionNode, SchemaExtensionNode)):
        operation_types = tuple(
            sorted(
                _children(node, "operation_types"),
                key=lambda item: _OPERATION_ORDER.get(
                    getattr(getattr(item, "operation", None), "value", None), 3
                ),
            )
        )
        return _rebuild(
            node, directives=directives, operation_types=operation_types
        )
    return node


# Framework printers (notably Strawberry Federation with ``extend=True``) can
# emit type extensions without a matching base definition. Convert those
# orphans into definitions so the exported SDL builds under graphql-core and
# graphql-js, merging the core definition when one exists.
_EXTENSION_DEFINITIONS: dict[type, type] = {
    ObjectTypeExtensionNode: ObjectTypeDefinitionNode,
    InterfaceTypeExtensionNode: InterfaceTypeDefinitionNode,
    InputObjectTypeExtensionNode: InputObjectTypeDefinitionNode,
    EnumTypeExtensionNode: EnumTypeDefinitionNode,
    UnionTypeExtensionNode: UnionTypeDefinitionNode,
    ScalarTypeExtensionNode: ScalarTypeDefinitionNode,
}

_MERGEABLE_CHILDREN = ("fields", "values", "interfaces", "types")


def _merge_directives(primary: Iterable[object], secondary: Iterable[object]) -> tuple:
    """Combine applied directives, dropping exact duplicates.

    ``primary`` (the extension's directives) wins over ``secondary`` (the core
    definition's directives). Repeatable directives with different arguments
    are all retained.
    """

    seen: set[tuple[str, str]] = set()
    merged: list[object] = []
    for directive in [*primary, *secondary]:
        key = (_node_name(directive), print_ast(directive))
        if key in seen:
            continue
        seen.add(key)
        merged.append(directive)
    return tuple(merged)


def _extension_to_definition(
    node: object,
    definition_class: type,
    core_definition: object | None,
) -> object:
    """Convert a type extension into a definition, merging core-only content."""

    overrides: dict[str, object] = {
        "description": (
            getattr(core_definition, "description", None)
            if core_definition is not None
            else None
        )
    }
    for attribute in _MERGEABLE_CHILDREN:
        if not hasattr(node, attribute):
            continue
        core_children = (
            _children(core_definition, attribute)
            if core_definition is not None
            else ()
        )
        by_name: dict[str, object] = {}
        order: list[str] = []
        for child in core_children:
            name = _node_name(child)
            by_name[name] = child
            order.append(name)
        for child in _children(node, attribute):
            name = _node_name(child)
            if name not in by_name:
                order.append(name)
            by_name[name] = child  # The extension's version takes precedence.
        overrides[attribute] = tuple(by_name[name] for name in order)

    overrides["directives"] = _merge_directives(
        _children(node, "directives"),
        _children(core_definition, "directives")
        if core_definition is not None
        else (),
    )

    values = {key: getattr(node, key) for key in node.keys}
    values.update(overrides)
    return definition_class(**values)


def _merge_extension_nodes(nodes: list) -> object:
    """Fold several same-target type extensions into one extension node."""

    base = nodes[0]
    overrides: dict[str, object] = {}
    for attribute in _MERGEABLE_CHILDREN:
        if not hasattr(base, attribute):
            continue
        by_name: dict[str, object] = {}
        order: list[str] = []
        for node in nodes:
            for child in _children(node, attribute):
                name = _node_name(child)
                if name not in by_name:
                    order.append(name)
                by_name[name] = child  # Later extensions take precedence.
        overrides[attribute] = tuple(by_name[name] for name in order)
    overrides["directives"] = _merge_directives(
        (directive for node in nodes for directive in _children(node, "directives")),
        (),
    )
    return _rebuild(base, **overrides)


def _iter_nodes(node: object) -> Iterable[object]:
    """Yield *node* and every AST node reachable from its fields."""

    if isinstance(node, (tuple, list)):
        for item in node:
            yield from _iter_nodes(item)
        return
    if not hasattr(node, "keys"):
        return
    yield node
    for key in node.keys:
        child = getattr(node, key, None)
        if isinstance(child, (tuple, list)) or hasattr(child, "keys"):
            yield from _iter_nodes(child)


def _repeated_directive_names(document: DocumentNode) -> set[str]:
    """Directive names applied more than once on the same AST node."""

    repeated: set[str] = set()
    for node in _iter_nodes(document):
        counts: dict[str, int] = {}
        for directive in _children(node, "directives"):
            name = _node_name(directive)
            if name:
                counts[name] = counts.get(name, 0) + 1
        repeated.update(name for name, count in counts.items() if count > 1)
    return repeated


def _promote_repeatable(
    definitions: list[object], names: set[str]
) -> list[object]:
    """Mark directive definitions for names applied multiple times as repeatable."""

    if not names:
        return definitions
    promoted: list[object] = []
    for definition in definitions:
        if (
            isinstance(definition, DirectiveDefinitionNode)
            and _node_name(definition) in names
            and not definition.repeatable
        ):
            definition = _rebuild(definition, repeatable=True)
        promoted.append(definition)
    return promoted


def _strip_descriptions_before_extend(sdl: str) -> str:
    """Drop descriptions that Strawberry emits directly before ``extend``.

    Descriptions are legal on definitions but not on extensions, so
    ``graphql.parse`` rejects e.g. ``\"\"\"External user\"\"\"\\nextend type ...``.
    Remove only standalone description tokens whose next non-comment token is
    ``extend``; the real description is restored from the core definition.
    """

    lexer = Lexer(Source(sdl))
    tokens: list = []
    token = lexer.advance()
    while token.kind != TokenKind.EOF:
        tokens.append(token)
        token = lexer.advance()

    removals: list[tuple[int, int]] = []
    brace_depth = 0
    paren_depth = 0
    bracket_depth = 0
    for index, token in enumerate(tokens):
        if token.kind == TokenKind.BRACE_L:
            brace_depth += 1
        elif token.kind == TokenKind.BRACE_R:
            brace_depth = max(0, brace_depth - 1)
        elif token.kind == TokenKind.PAREN_L:
            paren_depth += 1
        elif token.kind == TokenKind.PAREN_R:
            paren_depth = max(0, paren_depth - 1)
        elif token.kind == TokenKind.BRACKET_L:
            bracket_depth += 1
        elif token.kind == TokenKind.BRACKET_R:
            bracket_depth = max(0, bracket_depth - 1)
        if token.kind not in (TokenKind.STRING, TokenKind.BLOCK_STRING):
            continue
        if brace_depth != 0 or paren_depth != 0 or bracket_depth != 0:
            continue
        following = index + 1
        while following < len(tokens) and tokens[following].kind == TokenKind.COMMENT:
            following += 1
        if following >= len(tokens) or tokens[following].kind != TokenKind.NAME:
            continue
        if tokens[following].value != "extend":
            continue
        removals.append((token.start, token.end))

    if not removals:
        return sdl
    pieces: list[str] = []
    cursor = 0
    for start, end in removals:
        pieces.append(sdl[cursor:start])
        cursor = end
    pieces.append(sdl[cursor:])
    return "".join(pieces)


def _definition_sort_key(node: object) -> tuple[int, str]:
    if isinstance(node, (SchemaDefinitionNode, SchemaExtensionNode)):
        return (0, "")
    if isinstance(node, DirectiveDefinitionNode):
        return (1, _node_name(node))
    return (2, _node_name(node))


def _merge_applied_directives(
    schema: GraphQLSchema, sdl: str, sort_schema: bool
) -> str | None:
    """Merge framework-printed directive applications into the core schema SDL.

    ``graphql-core`` does not retain every applied directive that a framework
    printer emits (notably Strawberry's ``@oneOf`` and federation ``@key`` /
    ``@link``). When the framework SDL adds applications, start from its
    definitions and append missing core definitions (directive definitions,
    helper scalars/enums) so the result remains buildable. The same goes for
    applications with different arguments. With no new applications, return ``None`` and leave canonicalization on the untouched
    core path so existing hashes stay byte-identical.
    """

    if not sdl.strip():
        return None
    core_sdl = print_schema(schema)
    if not core_sdl.strip():
        return None

    printed = parse(_strip_descriptions_before_extend(sdl))
    core = parse(core_sdl)

    printed_keys = _collect_directive_keys(printed)
    core_keys = _collect_directive_keys(core)
    if printed_keys <= core_keys:
        return None

    core_definitions: dict[tuple[bool, str], object] = {}
    for definition in core.definitions:
        name = _node_name(definition)
        if name:
            core_definitions.setdefault(
                (isinstance(definition, DirectiveDefinitionNode), name), definition
            )

    def extension_class(node: object) -> type | None:
        return next(
            (
                converted
                for extension_type, converted in _EXTENSION_DEFINITIONS.items()
                if isinstance(node, extension_type)
            ),
            None,
        )

    # Orphan extensions targeting the same type fold into a single definition
    # instead of emitting several conflicting definitions of that type.
    orphan_groups: dict[tuple[type, str], list] = {}
    for definition in printed.definitions:
        definition_class = extension_class(definition)
        if definition_class is None:
            continue
        name = _node_name(definition)
        has_base = any(
            isinstance(other, definition_class) and _node_name(other) == name
            for other in printed.definitions
        )
        if not has_base:
            orphan_groups.setdefault((definition_class, name), []).append(definition)

    definitions: list[object] = []
    for definition in printed.definitions:
        definition_class = extension_class(definition)
        if definition_class is None:
            definitions.append(definition)
            continue
        name = _node_name(definition)
        group = orphan_groups.get((definition_class, name))
        if group:
            if definition is group[0]:
                merged = _merge_extension_nodes(group)
                definitions.append(
                    _extension_to_definition(
                        merged, definition_class, core_definitions.get((False, name))
                    )
                )
            continue
        # A real base definition exists; leave the extension as-is so the
        # schema remains buildable and the core base is skipped below.
        definitions.append(definition)

    seen = {
        (isinstance(definition, DirectiveDefinitionNode), _node_name(definition))
        for definition in definitions
        if _node_name(definition)
    }
    for definition in core.definitions:
        if isinstance(definition, (SchemaDefinitionNode, SchemaExtensionNode)):
            continue
        name = _node_name(definition)
        key = (isinstance(definition, DirectiveDefinitionNode), name)
        if name and key in seen:
            continue
        definitions.append(definition)
        if name:
            seen.add(key)

    # A directive applied several times on one node requires a repeatable
    # definition; framework printers often omit that flag.
    definitions = _promote_repeatable(definitions, _repeated_directive_names(definitions))

    if sort_schema:
        definitions = [
            _sort_definition(definition)
            for definition in sorted(definitions, key=_definition_sort_key)
        ]

    return print_ast(DocumentNode(definitions=tuple(definitions)))


def canonicalize_schema(
    schema: GraphQLSchema,
    sort_schema: bool = True,
    *,
    sdl: str | None = None,
) -> CanonicalResult:
    """Return canonical SDL for *schema*.

    Rules (protocol v1, section 3.1): lexicographic sort (default), print with
    ``graphql-core``, normalize CRLF/CR to LF, strip trailing whitespace at EOF,
    append exactly one trailing newline, encode UTF-8 without BOM, then hash the
    exact bytes with SHA-256.

    Adapters may supply framework-printed SDL; it is merged into core SDL only
    when it carries applied directives, or directive arguments, that the core
    schema does not retain.
    """

    canonical_sdl = None
    if sdl is not None:
        canonical_sdl = _merge_applied_directives(schema, sdl, sort_schema)
    if canonical_sdl is None:
        printable = lexicographic_sort_schema(schema) if sort_schema else schema
        canonical_sdl = print_schema(printable)

    sdl = canonical_sdl.replace("\r\n", "\n").replace("\r", "\n")
    sdl = f"{sdl.rstrip()}\n"
    sdl_bytes = sdl.encode("utf-8")
    digest = hashlib.sha256(sdl_bytes).hexdigest()
    return CanonicalResult(sdl=sdl, hash=digest, sdl_bytes=sdl_bytes)


def write_atomic(
    path: str | Path,
    data: str | bytes,
    *,
    retries: int = 10,
    retry_delay: float = 0.05,
) -> Path:
    """Atomically write *data* to *path*.

    The temporary file is created as a sibling in the destination directory so
    ``os.replace`` is a same-filesystem atomic rename. On Windows, antivirus
    scanners or editors can briefly hold the destination open, so ``os.replace``
    is retried a small number of times on ``PermissionError``/``OSError``.
    """

    destination = Path(path)
    destination.parent.mkdir(parents=True, exist_ok=True)

    payload = data.encode("utf-8") if isinstance(data, str) else data

    if retries < 1:
        raise ValueError("retries must be at least 1")

    fd, temporary_name = tempfile.mkstemp(
        prefix=f".{destination.name}.",
        suffix=".tmp",
        dir=str(destination.parent),
    )
    temporary = Path(temporary_name)

    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())

        for attempt in range(retries):
            try:
                os.replace(temporary, destination)
                break
            except OSError:  # PermissionError is an OSError subclass.
                if attempt == retries - 1:
                    raise
                time.sleep(retry_delay)
    finally:
        if temporary.exists():
            try:
                temporary.unlink()
            except OSError:  # pragma: no cover - best-effort cleanup
                pass

    return destination


# Backwards-friendly alias for callers that prefer an explicit name.
atomic_write = write_atomic
