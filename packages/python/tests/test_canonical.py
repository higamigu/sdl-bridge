import hashlib
import os
from pathlib import Path

import pytest
from graphql import build_schema, validate_schema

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


def test_canonicalize_keeps_input_and_argument_deprecation() -> None:
    schema = build_schema(
        '''
        type Query {
          q(old: String = null @deprecated(reason: "gone")): String
        }
        input In {
          old: String = null @deprecated(reason: "gone")
        }
        '''
    )

    result = canonicalize_schema(schema)

    assert 'q(old: String = null @deprecated(reason: "gone")): String' in result.sdl
    assert (
        'input In {\n  old: String = null @deprecated(reason: "gone")\n}'
        in result.sdl
    )


def test_canonicalize_preserves_strawberry_one_of() -> None:
    strawberry = pytest.importorskip("strawberry")
    from sdl_bridge.adapters.strawberry import StrawberryAdapter

    def build(one_of: bool):
        @strawberry.input(one_of=one_of)
        class ProductBy:
            id: strawberry.ID | None
            slug: str | None

        @strawberry.type
        class Query:
            @strawberry.field
            def product(self, by: ProductBy) -> str:
                return "x"

        return StrawberryAdapter().to_graphql_schema(strawberry.Schema(query=Query))

    one_of = build(True)
    canonical = canonicalize_schema(one_of.schema, sdl=one_of.sdl)

    assert "input ProductBy @oneOf" in canonical.sdl
    assert "directive @oneOf on INPUT_OBJECT" in canonical.sdl
    # The merged SDL must remain buildable, not just printable.
    build_schema(canonical.sdl)

    # Both schemas share identical type/field names; the only difference is
    # one_of=True vs one_of=False, so the hash assertion is not tautological.
    plain = build(False)
    plain_canonical = canonicalize_schema(plain.schema, sdl=plain.sdl)

    assert "@oneOf" not in plain_canonical.sdl
    assert plain_canonical.hash != canonical.hash
    build_schema(plain_canonical.sdl)


def test_canonicalize_preserves_strawberry_federation_directives() -> None:
    strawberry = pytest.importorskip("strawberry")
    from sdl_bridge.adapters.strawberry import StrawberryAdapter

    @strawberry.federation.type(keys=["id"])
    class FedProduct:
        id: strawberry.ID
        name: str

    @strawberry.type
    class Query:
        @strawberry.field
        def product(self) -> FedProduct:
            return FedProduct(id="1", name="x")

    result = StrawberryAdapter().to_graphql_schema(
        strawberry.federation.Schema(query=Query)
    )
    canonical = canonicalize_schema(result.schema, sdl=result.sdl)

    assert 'type FedProduct @key(fields: "id")' in canonical.sdl
    assert "@link(" in canonical.sdl
    build_schema(canonical.sdl)


def test_canonicalize_builds_federation_extend_true_types() -> None:
    strawberry = pytest.importorskip("strawberry")

    @strawberry.federation.type(keys=["id"], extend=True)
    class ExtUser:
        id: strawberry.ID
        name: str

    @strawberry.type
    class Query:
        @strawberry.field
        def user(self) -> ExtUser:
            return ExtUser(id="1", name="x")

    from sdl_bridge.adapters.strawberry import StrawberryAdapter
    result = StrawberryAdapter().to_graphql_schema(
        strawberry.federation.Schema(query=Query)
    )
    canonical = canonicalize_schema(result.schema, sdl=result.sdl)

    assert 'type ExtUser @key(fields: "id")' in canonical.sdl
    assert "extend type ExtUser" not in canonical.sdl
    build_schema(canonical.sdl)


def test_canonicalize_strawberry_federation_extend_with_description() -> None:
    strawberry = pytest.importorskip("strawberry")
    from sdl_bridge.adapters.strawberry import StrawberryAdapter

    @strawberry.federation.type(keys=["id"], extend=True, description="External user")
    class ExtUser:
        id: strawberry.ID
        name: str

    @strawberry.type
    class Query:
        @strawberry.field
        def user(self) -> ExtUser:
            return ExtUser(id="1", name="x")

    result = StrawberryAdapter().to_graphql_schema(
        strawberry.federation.Schema(query=Query)
    )
    canonical = canonicalize_schema(result.schema, sdl=result.sdl)

    assert 'type ExtUser @key(fields: "id")' in canonical.sdl
    assert '"""External user"""\ntype ExtUser' in canonical.sdl
    assert "extend type ExtUser" not in canonical.sdl
    assert validate_schema(build_schema(canonical.sdl)) == []


def test_canonicalize_deduplicates_directive_definition_locations() -> None:
    schema = build_schema("type Query { field: String }")
    sdl = '''
    directive @cost(weight: Int!) on ARGUMENT_DEFINITION | ENUM | FIELD_DEFINITION | INPUT_FIELD_DEFINITION | OBJECT | SCALAR | ENUM

    type Query {
      field: String @cost(weight: 5)
    }
    '''

    canonical = canonicalize_schema(schema, sdl=sdl)

    cost_line = next(
        line for line in canonical.sdl.splitlines() if "directive @cost" in line
    )
    assert cost_line.count("ENUM") == 1
    build_schema(canonical.sdl)


def test_canonicalize_promotes_multi_applied_directives_to_repeatable() -> None:
    schema = build_schema(
        """
        directive @composeDirective(name: String!) on SCHEMA
        directive @context(name: String!) on OBJECT | INTERFACE
        type Query {
          field: String
        }
        """
    )
    sdl = '''
    directive @composeDirective(name: String!) on SCHEMA
    directive @context(name: String!) on OBJECT | INTERFACE

    schema @composeDirective(name: "@foo") @composeDirective(name: "@bar") {
      query: Query
    }

    type Query @context(name: "a") @context(name: "b") {
      field: String
    }
    '''

    canonical = canonicalize_schema(schema, sdl=sdl)

    assert "directive @composeDirective(name: String!) repeatable on SCHEMA" in (
        canonical.sdl
    )
    assert "directive @context(name: String!) repeatable on " in canonical.sdl
    build_schema(canonical.sdl)


def test_canonicalize_folds_multiple_orphan_type_extensions() -> None:
    schema = build_schema("type Query { field: String }")
    sdl = '''
    directive @key(fields: String!) repeatable on OBJECT

    type Query {
      field: String
    }

    extend type Foo @key(fields: "id") {
      id: ID!
    }

    extend type Foo @key(fields: "sku") {
      sku: String
    }
    '''

    canonical = canonicalize_schema(schema, sdl=sdl)

    assert canonical.sdl.count("type Foo ") == 1
    assert 'type Foo @key(fields: "id") @key(fields: "sku")' in canonical.sdl
    assert "extend type Foo" not in canonical.sdl
    build_schema(canonical.sdl)


def test_canonicalize_collects_directives_on_directive_definition_arguments() -> None:
    schema = build_schema(
        """
        directive @tag(name: String!) repeatable on ARGUMENT_DEFINITION
        directive @custom(arg: String) on FIELD_DEFINITION
        type Query {
          field(arg: String): String @deprecated(reason: "old")
        }
        """
    )
    sdl = '''
    directive @tag(name: String!) repeatable on ARGUMENT_DEFINITION
    directive @custom(arg: String @tag(name: "x")) on FIELD_DEFINITION

    type Query {
      field(arg: String): String @deprecated(reason: "old")
    }
    '''

    canonical = canonicalize_schema(schema, sdl=sdl)

    assert 'directive @custom(arg: String @tag(name: "x")) on FIELD_DEFINITION' in (
        canonical.sdl
    )
    build_schema(canonical.sdl)


def test_canonicalize_plain_strawberry_is_unchanged_by_sdl_path() -> None:
    strawberry = pytest.importorskip("strawberry")
    from sdl_bridge.adapters.strawberry import StrawberryAdapter

    @strawberry.type
    class Query:
        """Query description."""

        @strawberry.field(description="Field description")
        def zebra(self) -> str:
            return "z"

        @strawberry.field
        def alpha(self) -> str:
            return "a"

    result = StrawberryAdapter().to_graphql_schema(strawberry.Schema(query=Query))
    assert canonicalize_schema(result.schema, sdl=result.sdl) == canonicalize_schema(
        result.schema
    )


def test_canonicalize_keeps_framework_directive_arguments() -> None:
    core = build_schema(
        """
        scalar Url @specifiedBy(url: "https://old.example")
        type Query { hello(a: Int @deprecated(reason: "old")): Url @deprecated(reason: "old") }
        """
    )
    printed = """
        scalar Url @specifiedBy(url: "https://new.example")
        type Query { hello(a: Int @deprecated(reason: "new a")): Url @deprecated(reason: "new b") }
    """
    sdl = canonicalize_schema(core, sdl=printed).sdl
    assert '@specifiedBy(url: "https://new.example")' in sdl
    assert 'a: Int @deprecated(reason: "new a")' in sdl
    assert 'Url @deprecated(reason: "new b")' in sdl
    assert "old" not in sdl
    build_schema(sdl)


def test_canonicalize_keeps_repeated_framework_directives() -> None:
    core = build_schema("type Query { hello: String @deprecated }")
    printed = """
        directive @deprecated(reason: String) repeatable on FIELD_DEFINITION
        type Query { hello: String @deprecated @deprecated }
    """
    assert canonicalize_schema(core, sdl=printed).sdl.count("String @deprecated @deprecated") == 1


@pytest.mark.parametrize(
    "printed",
    [
        'type Query { a: Int @deprecated(reason: "No longer supported") b: Int @deprecated(reason: "x") }',
        'type Query { a: Int @deprecated b: Int @deprecated(reason: """x""") }',
        "type Query { a: Int b: Int }",
    ],
)
def test_canonicalize_ignores_directives_that_only_look_different(printed) -> None:
    """Such SDL must stay on the core path, so existing hashes do not change."""
    core = build_schema('"Root" type Query { a: Int @deprecated b: Int @deprecated(reason: "x") }')
    assert canonicalize_schema(core, sdl=printed) == canonicalize_schema(core)


def test_canonicalize_strawberry_deprecations_are_unchanged_by_sdl_path() -> None:
    strawberry = pytest.importorskip("strawberry")

    def field(reason: str):
        return strawberry.field(resolver=lambda: 1, deprecation_reason=reason, graphql_type=int)

    @strawberry.type
    class Query:
        default = field("No longer supported")
        empty = field("")
        special = field('multi\n  line "quoted" \u2603 \\ x ')

    schema = strawberry.Schema(query=Query)
    assert str(schema).count("@deprecated") == 3
    assert canonicalize_schema(schema._schema, sdl=str(schema)) == canonicalize_schema(
        schema._schema
    )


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


def test_strip_descriptions_before_extend_after_scalar_and_directive() -> None:
    core_schema = build_schema(
        """
        directive @tag(name: String!) on OBJECT
        scalar _Any

        type Query {
          item: Item
        }

        \"\"\"External item\"\"\"
        type Item {
          id: ID!
          \"\"\"Field named extend\"\"\"
          extend: String
        }
        """
    )
    framework_sdl = """
        directive @tag(name: String!) on OBJECT
        scalar _Any

        \"\"\"External item\"\"\"
        extend type Item @tag(name: "a") {
          id: ID!
          \"\"\"Field named extend\"\"\"
          extend: String
        }

        \"\"\"Second orphan\"\"\"
        extend type Item @tag(name: "b") {
          extra: String
        }

        type Query {
          item: Item
        }
    """

    result = canonicalize_schema(core_schema, sdl=framework_sdl)
    rebuilt = build_schema(result.sdl)

    assert validate_schema(rebuilt) == []
    assert "directive @tag(name: String!) repeatable on OBJECT" in result.sdl
    assert '"""Field named extend"""' in result.sdl

