"""Generate a plain-Python ``TypedDict`` module for consumer operations.

The generated module imports only from ``typing`` and uses the functional
``TypedDict`` syntax so keyword-named fields (``from``) and dunder keys
(``__typename``) are legal.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from graphql import (
    FieldNode,
    FragmentSpreadNode,
    GraphQLEnumType,
    GraphQLInputObjectType,
    GraphQLList,
    GraphQLNonNull,
    GraphQLObjectType,
    GraphQLScalarType,
    GraphQLSchema,
    InlineFragmentNode,
    OperationDefinitionNode,
    OperationType,
    SelectionSetNode,
    parse,
    type_from_ast,
)
from graphql.pyutils import Undefined

from ..errors import CodegenError
from .diagnostics import Diagnostic
from .documents import ExtractedDocument

_NEWLINE = re.compile(r"\r\n|\r|\n")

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
        self.names: dict[str, str] = {}
        self.unmapped: set[str] = set()
        self.enums: dict[str, GraphQLEnumType] = {}
        self.inputs: dict[str, GraphQLInputObjectType] = {}
        self.imports: set[str] = {"TypedDict", "Any"}
        self._uses_literal = False
        self._uses_not_required = False

    # -- driver ---------------------------------------------------------

    def run(self, documents: Sequence[ExtractedDocument]) -> CodegenResult:
        operations: list[tuple[str, OperationDefinitionNode]] = []
        for doc in documents:
            ast = parse(doc.text)
            for definition in ast.definitions:
                if not isinstance(definition, OperationDefinitionNode):
                    continue
                if definition.name is None:
                    self._skip_anonymous(doc, definition)
                    continue
                operations.append((definition.name.value, definition))
        operations.sort(key=lambda item: item[0])

        self._claim("GraphQLError", "the built-in GraphQL error type")
        error_blocks = self._typed_dict("GraphQLError", _GRAPHQL_ERROR_FIELDS)

        op_blocks: list[_Block] = []
        for name, node in operations:
            op_blocks.extend(self._operation(name, node))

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
            self._claim(enum_name, "an enum type")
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
        if name in self.names:
            raise CodegenError(
                f"Generated name {name!r} ({what}) collides with {self.names[name]}"
            )
        self.names[name] = what

    def _skip_anonymous(self, doc: ExtractedDocument, node: OperationDefinitionNode) -> None:
        line, column = (doc.line, doc.column)
        if node.loc is not None:
            # Computed by hand: graphql-core 3.3.0's get_location miscounts.
            before = doc.text[: node.loc.start]
            breaks = list(_NEWLINE.finditer(before))
            line_no = len(breaks) + 1
            column_no = node.loc.start - (breaks[-1].end() if breaks else 0) + 1
            line, column = doc.map_location(line_no, column_no)
        self.diagnostics.append(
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
        if re.search(r"\bAny\b", mapped):
            self.imports.add("Any")
        return mapped

    def _input_type(self, type_: Any) -> tuple[str, bool]:
        if isinstance(type_, GraphQLNonNull):
            return self._input_inner(type_.of_type)
        text, generated = self._input_inner(type_)
        return f"{text} | None", generated

    def _input_inner(self, type_: Any) -> tuple[str, bool]:
        if isinstance(type_, GraphQLList):
            text, generated = self._input_type(type_.of_type)
            return f"list[{text}]", generated
        if isinstance(type_, GraphQLEnumType):
            self.enums.setdefault(type_.name, type_)
            return type_.name, True
        if isinstance(type_, GraphQLInputObjectType):
            self.inputs.setdefault(type_.name, type_)
            return type_.name, True
        assert isinstance(type_, GraphQLScalarType)
        return self._scalar_text(type_.name), False

    def _output_type(self, type_: Any, resolve_object: Any) -> tuple[str, bool]:
        if isinstance(type_, GraphQLNonNull):
            return self._output_inner(type_.of_type, resolve_object)
        text, generated = self._output_inner(type_, resolve_object)
        return f"{text} | None", generated

    def _output_inner(self, type_: Any, resolve_object: Any) -> tuple[str, bool]:
        if isinstance(type_, GraphQLList):
            text, generated = self._output_type(type_.of_type, resolve_object)
            return f"list[{text}]", generated
        if isinstance(type_, GraphQLEnumType):
            self.enums.setdefault(type_.name, type_)
            return type_.name, True
        if isinstance(type_, GraphQLObjectType):
            return resolve_object(type_), True
        if isinstance(type_, GraphQLScalarType):
            return self._scalar_text(type_.name), False
        raise NotImplementedError(f"abstract type {type_} is added with fragments support")

    # -- definitions ----------------------------------------------------

    def _enum_definition(self, enum: GraphQLEnumType) -> str:
        values = ", ".join(f'"{value}"' for value in enum.values)
        return f"{enum.name} = Literal[{values}]"

    def _input_definition(self, input_type: GraphQLInputObjectType) -> list[_Block]:
        self._claim(input_type.name, "an input type")
        fields: list[_Field] = []
        for key, field in input_type.fields.items():
            text, generated = self._input_type(field.type)
            has_default = field.default_value is not Undefined or (
                field.ast_node is not None and field.ast_node.default_value is not None
            )
            optional = has_default or not isinstance(field.type, GraphQLNonNull)
            fields.append((key, text, generated, optional))
        return self._typed_dict(input_type.name, fields)

    def _operation(self, name: str, node: OperationDefinitionNode) -> list[_Block]:
        blocks: list[_Block] = []
        if node.variable_definitions:
            fields: list[_Field] = []
            for var in node.variable_definitions:
                var_type = type_from_ast(self.schema, var.type)
                assert var_type is not None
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
        blocks.extend(self._object(result_name, root, [node.selection_set]))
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
        self, selection_sets: list[SelectionSetNode], parent: GraphQLObjectType
    ) -> dict[str, list[FieldNode]]:
        """Group selected fields by response key (Task 8 adds spreads here)."""
        grouped: dict[str, list[FieldNode]] = {}
        for selection_set in selection_sets:
            for selection in selection_set.selections:
                if isinstance(selection, (FragmentSpreadNode, InlineFragmentNode)):
                    raise NotImplementedError("fragments are added in a later step")
                assert isinstance(selection, FieldNode)
                if selection.directives:
                    raise NotImplementedError("@include/@skip are added in a later step")
                key = selection.alias.value if selection.alias else selection.name.value
                grouped.setdefault(key, []).append(selection)
        return grouped

    def _object(
        self,
        name: str,
        parent: GraphQLObjectType,
        selection_sets: list[SelectionSetNode],
    ) -> list[_Block]:
        blocks: list[_Block] = [("", False)]  # reserved: parent before children
        fields: list[_Field] = []
        for key, nodes in self._collect(selection_sets, parent).items():
            field_name = nodes[0].name.value
            if field_name == "__typename":
                self._uses_literal = True
                fields.append((key, f'Literal["{parent.name}"]', False, False))
                continue
            field = parent.fields[field_name]
            children = [n.selection_set for n in nodes if n.selection_set is not None]

            def resolve(obj: GraphQLObjectType, key: str = key, children: Any = children) -> str:
                child_name = f"{name}_{key}"
                self._claim(child_name, f"nested result of {name}")
                blocks.extend(self._object(child_name, obj, children))
                return child_name

            text, generated = self._output_type(field.type, resolve)
            fields.append((key, text, generated, False))
        blocks[0:1] = self._typed_dict(name, fields)
        return blocks
