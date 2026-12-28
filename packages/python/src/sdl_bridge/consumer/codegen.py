"""Generate a plain-Python ``TypedDict`` module for consumer operations.

The generated module imports only from ``typing`` and uses the functional
``TypedDict`` syntax so keyword-named fields (``from``) and dunder keys
(``__typename``) are legal.
"""

from __future__ import annotations

import keyword
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from graphql import (
    FieldNode,
    FragmentDefinitionNode,
    FragmentSpreadNode,
    GraphQLEnumType,
    GraphQLInputObjectType,
    GraphQLList,
    GraphQLNonNull,
    GraphQLObjectType,
    GraphQLScalarType,
    GraphQLSchema,
    is_abstract_type,
    InlineFragmentNode,
    OperationDefinitionNode,
    OperationType,
    SelectionSetNode,
    parse,
    print_ast,
    type_from_ast,
)
from graphql.pyutils import Undefined

from ..errors import CodegenError
from .diagnostics import Diagnostic
from .documents import ExtractedDocument, offset_position

_BUILTIN_SCALARS = {
    "ID": "str",
    "String": "str",
    "Int": "int",
    "Float": "float",
    "Boolean": "bool",
}

_GRAPHQL_ERROR_FIELDS: list[tuple[str, str, bool, bool]] = [
    ("message", "str", False, False),
    ("locations", "list[dict[str, int]]", False, True),
    ("path", "list[str | int]", False, True),
    ("extensions", "dict[str, Any]", False, True),
]

# (key, type text, mentions a generated name, optional key)
_Field = tuple[str, str, bool, bool]
# (definition text, is a class statement)
_Block = tuple[str, bool]
# The @include/@skip directives that must all hold for a selection to apply
_Conditions = frozenset[str]
_Selections = list[tuple[SelectionSetNode, _Conditions]]

# Builtins used in type expressions of the generated module
_USED_BUILTINS = frozenset({"str", "int", "float", "bool", "list", "dict"})


@dataclass(frozen=True)
class CodegenResult:
    text: str
    diagnostics: list[Diagnostic]


def generate_types(
    schema: GraphQLSchema,
    documents: Sequence[ExtractedDocument],
    *,
    source_name: str,
    scalars: Mapping[str, str],
    min_python: tuple[int, int],
) -> CodegenResult:
    return _Generator(schema, source_name, scalars, min_python).run(documents)


class _Generator:
    def __init__(
        self,
        schema: GraphQLSchema,
        source_name: str,
        scalars: Mapping[str, str],
        min_python: tuple[int, int],
    ) -> None:
        self.schema = schema
        self.source_name = source_name
        self.scalars = scalars
        self.use_not_required = min_python >= (3, 11)
        self.diagnostics: list[Diagnostic] = []
        self.skipped: list[Diagnostic] = []
        self.names: dict[str, str] = {}
        self.unmapped: set[str] = set()
        self.enums: dict[str, GraphQLEnumType] = {}
        self.inputs: dict[str, GraphQLInputObjectType] = {}
        self.imports: set[str] = {"TypedDict", "Any"}
        self._uses_literal = False
        self._uses_not_required = False

    # -- driver ---------------------------------------------------------

    def run(self, documents: Sequence[ExtractedDocument]) -> CodegenResult:
        operations: list[tuple[str, OperationDefinitionNode, dict[str, FragmentDefinitionNode]]] = []
        seen: dict[str, tuple[str, str]] = {}  # operation name -> (content, location)
        for doc in documents:
            ast = parse(doc.text)
            fragments = {
                d.name.value: d for d in ast.definitions if isinstance(d, FragmentDefinitionNode)
            }
            for definition in ast.definitions:
                if not isinstance(definition, OperationDefinitionNode):
                    continue
                if definition.name is None:
                    self._skip_anonymous(doc, definition)
                    continue
                name = definition.name.value
                content = _operation_text(definition, fragments)
                line, _ = _node_position(doc, definition)
                where = f"{doc.display_file}:{line}"
                if name not in seen:
                    seen[name] = (content, where)
                    operations.append((name, definition, fragments))
                elif seen[name][0] != content:
                    raise CodegenError(
                        f'Operation name "{name}" is used for different operations at '
                        f"{seen[name][1]} and {where}. Rename one: the generated types "
                        "are named after the operation."
                    )
        operations.sort(key=lambda item: item[0])
        self.skipped.sort(key=lambda d: (d.file or "", d.line or 0, d.column or 0))
        self.diagnostics.extend(self.skipped)

        self._claim("GraphQLError", "the built-in GraphQL error type")
        error_blocks = self._typed_dict("GraphQLError", _GRAPHQL_ERROR_FIELDS)

        op_blocks: list[_Block] = []
        for name, node, fragments in operations:
            op_blocks.extend(self._operation(name, node, fragments))

        # Input types may reference further inputs and enums: resolve to a fixpoint.
        input_blocks: list[_Block] = []
        done: set[str] = set()
        while True:
            pending = sorted(set(self.inputs) - done)
            if not pending:
                break
            for input_name in pending:
                done.add(input_name)
                for field in self.inputs[input_name].fields.values():
                    self._input_type(field.type)  # registers nested inputs/enums
        for input_name in sorted(done):
            input_blocks.extend(self._input_definition(self.inputs[input_name]))
        blocks: list[_Block] = []
        for enum_name in sorted(self.enums):
            self._claim(_type_name(enum_name), "an enum type")
            blocks.append((self._enum_definition(self.enums[enum_name]), False))
        blocks.extend(input_blocks)
        blocks.extend(error_blocks)
        blocks.extend(op_blocks)

        if self.unmapped:
            names = ", ".join(sorted(self.unmapped))
            self.diagnostics.append(
                Diagnostic(
                    code="UNMAPPED_SCALAR",
                    severity="warning",
                    message=f"Custom scalars generated as Any: {names}",
                    source=self.source_name,
                    hint="Map them under the source's `scalars` setting.",
                )
            )
        return CodegenResult(self._render(blocks), self.diagnostics)

    def _render(self, blocks: list[_Block]) -> str:
        imports = set(self.imports)
        if self.enums or self._uses_literal:
            imports.add("Literal")
        if self._uses_not_required:
            imports.add("NotRequired")
        head = (
            f'# Generated by sdl-bridge for source "{self.source_name}". Do not edit by hand.\n'
            f"# Regenerate with: sdl-bridge consumer sync --source {self.source_name}\n\n"
            f"from typing import {', '.join(sorted(imports))}\n\n"
        )
        body = ""
        for index, (text, is_class) in enumerate(blocks):
            if index:
                body += "\n\n\n" if is_class else "\n\n"
            body += text
        return head + body + "\n"

    # -- helpers --------------------------------------------------------

    def _claim(self, name: str, what: str) -> None:
        if name in self._typing_names():
            raise CodegenError(
                f"Schema type {name!r} ({what}) would shadow the {name!r} name that the "
                "generated module imports from typing; it cannot be generated as-is"
            )
        if name in self.names:
            raise CodegenError(
                f"Generated name {name!r} ({what}) collides with {self.names[name]}"
            )
        self.names[name] = what

    def _typing_names(self) -> frozenset[str]:
        """Names the generated module may import from ``typing``."""
        names = {"TypedDict", "Any", "Literal"}
        if self.use_not_required:
            names.add("NotRequired")
        return frozenset(names)

    def _skip_anonymous(self, doc: ExtractedDocument, node: OperationDefinitionNode) -> None:
        line, column = _node_position(doc, node)
        self.skipped.append(
            Diagnostic(
                code="CODEGEN_SKIPPED_OPERATION",
                severity="warning",
                message="Anonymous operation skipped: name it to generate types.",
                source=self.source_name,
                file=doc.display_file,
                line=line,
                column=column,
            )
        )

    def _typed_dict(self, name: str, fields: list[_Field]) -> list[_Block]:
        def entry(key: str, text: str, generated: bool, wrap: bool) -> str:
            inner = f'"{text}"' if generated else text
            if wrap:
                self._uses_not_required = True
                inner = f"NotRequired[{inner}]"
            return f'    "{key}": {inner},\n'

        def build(td_name: str, items: list[_Field], total: bool, wrap: bool) -> str:
            body = "".join(entry(k, t, g, wrap and o) for k, t, g, o in items)
            tail = ")" if total else ", total=False)"
            return f'{td_name} = TypedDict("{td_name}", {{\n{body}}}{tail}'

        if self.use_not_required:
            return [(build(name, fields, True, True), False)]
        required = [f for f in fields if not f[3]]
        optional = [f for f in fields if f[3]]
        if not optional:
            return [(build(name, required, True, False), False)]
        if not required:
            return [(build(name, optional, False, False), False)]
        req_name, opt_name = f"_{name}_required", f"_{name}_optional"
        self._claim(req_name, f"the required half of {name}")
        self._claim(opt_name, f"the optional half of {name}")
        return [
            (build(req_name, required, True, False), False),
            (build(opt_name, optional, False, False), False),
            (f"class {name}({req_name}, {opt_name}):\n    pass", True),
        ]

    # -- type expressions -----------------------------------------------

    def _scalar_text(self, name: str) -> str:
        if name in _BUILTIN_SCALARS:
            return _BUILTIN_SCALARS[name]
        mapped = self.scalars.get(name)
        if mapped is None:
            self.unmapped.add(name)
            return "Any"
        return mapped

    def _input_type(self, type_: Any) -> tuple[str, bool]:
        if isinstance(type_, GraphQLNonNull):
            return self._input_inner(type_.of_type)
        text, generated = self._input_inner(type_)
        return _nullable(text), generated

    def _input_inner(self, type_: Any) -> tuple[str, bool]:
        if isinstance(type_, GraphQLList):
            text, generated = self._input_type(type_.of_type)
            return f"list[{text}]", generated
        if isinstance(type_, GraphQLEnumType):
            self.enums.setdefault(type_.name, type_)
            return _type_name(type_.name), True
        if isinstance(type_, GraphQLInputObjectType):
            self.inputs.setdefault(type_.name, type_)
            return _type_name(type_.name), True
        if not isinstance(type_, GraphQLScalarType):
            raise CodegenError(f"{type_} is not an input type and cannot be used here")
        return self._scalar_text(type_.name), False

    def _output_type(self, type_: Any, resolve_object: Any) -> tuple[str, bool]:
        if isinstance(type_, GraphQLNonNull):
            return self._output_inner(type_.of_type, resolve_object)
        text, generated = self._output_inner(type_, resolve_object)
        return _nullable(text), generated

    def _output_inner(self, type_: Any, resolve_object: Any) -> tuple[str, bool]:
        if isinstance(type_, GraphQLList):
            text, generated = self._output_type(type_.of_type, resolve_object)
            return f"list[{text}]", generated
        if isinstance(type_, GraphQLEnumType):
            self.enums.setdefault(type_.name, type_)
            return _type_name(type_.name), True
        if isinstance(type_, GraphQLObjectType):
            return resolve_object(type_), True
        if isinstance(type_, GraphQLScalarType):
            return self._scalar_text(type_.name), False
        if not is_abstract_type(type_):
            raise CodegenError(f"Cannot generate a result type for {type_}")
        members = sorted(self.schema.get_possible_types(type_), key=lambda t: t.name)
        if not members:
            return "Any", False
        return " | ".join(resolve_object(member, member.name) for member in members), True

    # -- definitions ----------------------------------------------------

    def _enum_definition(self, enum: GraphQLEnumType) -> str:
        values = ", ".join(f'"{value}"' for value in enum.values)
        return f"{_type_name(enum.name)} = Literal[{values}]"

    def _input_definition(self, input_type: GraphQLInputObjectType) -> list[_Block]:
        name = _type_name(input_type.name)
        self._claim(name, "an input type")
        fields: list[_Field] = []
        for key, field in input_type.fields.items():
            text, generated = self._input_type(field.type)
            has_default = field.default_value is not Undefined or (
                field.ast_node is not None and field.ast_node.default_value is not None
            )
            optional = has_default or not isinstance(field.type, GraphQLNonNull)
            fields.append((key, text, generated, optional))
        return self._typed_dict(name, fields)

    def _operation(
        self,
        name: str,
        node: OperationDefinitionNode,
        fragments: Mapping[str, FragmentDefinitionNode],
    ) -> list[_Block]:
        blocks: list[_Block] = []
        if node.variable_definitions:
            fields: list[_Field] = []
            for var in node.variable_definitions:
                var_type = type_from_ast(self.schema, var.type)
                if var_type is None:
                    raise CodegenError(
                        f"Unknown type in variable ${var.variable.name.value} "
                        f"of operation {name}"
                    )
                text, generated = self._input_type(var_type)
                nullable = not isinstance(var_type, GraphQLNonNull)
                fields.append(
                    (var.variable.name.value, text, generated, nullable or var.default_value is not None)
                )
            self._claim(f"{name}Variables", f"operation {name} variables")
            blocks.extend(self._typed_dict(f"{name}Variables", fields))

        root = {
            OperationType.QUERY: self.schema.query_type,
            OperationType.MUTATION: self.schema.mutation_type,
            OperationType.SUBSCRIPTION: self.schema.subscription_type,
        }[node.operation]
        if root is None:
            raise CodegenError(f"Schema has no {node.operation.value} root type for operation {name}")

        result_name = f"{name}Result"
        self._claim(result_name, f"operation {name} result")
        blocks.extend(self._object(result_name, root, [(node.selection_set, frozenset())], fragments))
        self._claim(f"{name}Response", f"operation {name} response")
        blocks.extend(
            self._typed_dict(
                f"{name}Response",
                [
                    ("data", f"{result_name} | None", True, False),
                    ("errors", "list[GraphQLError]", True, True),
                ],
            )
        )
        return blocks

    # -- selection walk -------------------------------------------------

    def _collect(
        self,
        selections: _Selections,
        parent: GraphQLObjectType,
        fragments: Mapping[str, FragmentDefinitionNode],
    ) -> dict[str, list[tuple[FieldNode, _Conditions]]]:
        """Group fields selected for ``parent`` by response key.

        Each field comes with every ``@include``/``@skip`` between the operation
        root and the field, whether on fields, fragments or itself.
        """
        grouped: dict[str, list[tuple[FieldNode, _Conditions]]] = {}

        def applies(condition: Any) -> bool:
            if condition is None:
                return True
            cond_type = type_from_ast(self.schema, condition)
            if cond_type is None:
                return False
            if cond_type == parent:
                return True
            return is_abstract_type(cond_type) and self.schema.is_sub_type(cond_type, parent)

        def walk(
            selection_set: SelectionSetNode, conditions: _Conditions, active: tuple[str, ...]
        ) -> None:
            for selection in selection_set.selections:
                here = conditions | _conditions(selection)
                if isinstance(selection, FieldNode):
                    key = selection.alias.value if selection.alias else selection.name.value
                    grouped.setdefault(key, []).append((selection, here))
                elif isinstance(selection, InlineFragmentNode):
                    if applies(selection.type_condition):
                        walk(selection.selection_set, here, active)
                elif isinstance(selection, FragmentSpreadNode):
                    name = selection.name.value
                    fragment = fragments.get(name)
                    if fragment is None or name in active:  # unreachable after validation
                        continue
                    if applies(fragment.type_condition):
                        walk(fragment.selection_set, here, (*active, name))

        for selection_set, conditions in selections:
            walk(selection_set, conditions, ())
        return grouped

    def _object(
        self,
        name: str,
        parent: GraphQLObjectType,
        selections: _Selections,
        fragments: Mapping[str, FragmentDefinitionNode],
    ) -> list[_Block]:
        blocks: list[_Block] = [("", False)]  # reserved: parent before children
        fields: list[_Field] = []
        for key, nodes in self._collect(selections, parent, fragments).items():
            # Any of `selections` can be the reason this object exists. The key is
            # required if each of them also guarantees a selection of the key.
            optional = not all(
                any(needed <= given for _, needed in nodes) for _, given in selections
            )
            field_name = nodes[0][0].name.value
            if field_name == "__typename":
                self._uses_literal = True
                fields.append((key, f'Literal["{parent.name}"]', False, optional))
                continue
            field = parent.fields.get(field_name)
            if field is None:
                raise CodegenError(
                    f"Cannot generate types for field {field_name!r} selected on "
                    f"{parent.name} in {name}: introspection fields are not supported"
                )
            children = [
                (node.selection_set, conditions)
                for node, conditions in nodes
                if node.selection_set is not None
            ]

            def resolve(
                obj: GraphQLObjectType,
                suffix: str = "",
                key: str = key,
                children: Any = children,
            ) -> str:
                child_name = f"{name}_{key}" + (f"_{suffix}" if suffix else "")
                # `a_b` and `a { b }` map to the same name: number the later one.
                base, counter = child_name, 2
                while child_name in self.names:
                    child_name = f"{base}_{counter}"
                    counter += 1
                self._claim(child_name, f"nested result of {name}")
                blocks.extend(self._object(child_name, obj, children, fragments))
                return child_name

            text, generated = self._output_type(field.type, resolve)
            fields.append((key, text, generated, optional))
        blocks[0:1] = self._typed_dict(name, fields)
        return blocks


def _nullable(text: str) -> str:
    """Append ``| None`` unless the top-level union already contains ``None``."""
    depth, start, parts = 0, 0, []
    for i, ch in enumerate(text):
        if ch in "[(":
            depth += 1
        elif ch in "])":
            depth -= 1
        elif ch == "|" and depth == 0:
            parts.append(text[start:i].strip())
            start = i + 1
    parts.append(text[start:].strip())
    return text if "None" in parts else f"{text} | None"


def _type_name(name: str) -> str:
    """A GraphQL type name as a Python name (``class`` -> ``class_``)."""
    return f"{name}_" if keyword.iskeyword(name) or name in _USED_BUILTINS else name


def _conditions(selection: Any) -> _Conditions:
    return frozenset(
        print_ast(directive)
        for directive in selection.directives or ()
        if directive.name.value in ("include", "skip")
    )


def _node_position(doc: ExtractedDocument, node: OperationDefinitionNode) -> tuple[int, int]:
    if node.loc is None:
        return (doc.line, doc.column)
    # Not graphql-core's get_location, which miscounts in 3.3.0.
    return doc.map_location(*offset_position(doc.text, node.loc.start))


def _operation_text(
    operation: OperationDefinitionNode, fragments: Mapping[str, FragmentDefinitionNode]
) -> str:
    """The operation and the fragments it uses, without comments and formatting."""
    used: dict[str, FragmentDefinitionNode] = {}

    def walk(selection_set: SelectionSetNode) -> None:
        for selection in selection_set.selections:
            if isinstance(selection, FragmentSpreadNode):
                name = selection.name.value
                if name in fragments and name not in used:
                    used[name] = fragments[name]
                    walk(fragments[name].selection_set)
            elif isinstance(selection, (FieldNode, InlineFragmentNode)):
                if selection.selection_set is not None:
                    walk(selection.selection_set)

    walk(operation.selection_set)
    return "\n".join(print_ast(node) for node in (operation, *used.values()))
