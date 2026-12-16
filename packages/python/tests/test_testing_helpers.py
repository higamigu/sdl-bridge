from __future__ import annotations

import pytest
from graphql import GraphQLSchema

from sdl_bridge import (
    ExtractedSchema,
    assert_no_breaking_changes,
    assert_schema_matches_snapshot,
    assert_schema_valid,
    extract_schema,
)
from sdl_bridge.errors import ExtractionError

BASIC_SCHEMA = """
from graphql import build_schema
schema = build_schema(
    \"\"\"
    type Query {
      zebra: Int
      alpha: String
    }
    \"\"\"
)
"""

STRAWBERRY_ONE_OF_SCHEMA = """
import strawberry

@strawberry.input(one_of=True)
class ProductBy:
    id: strawberry.ID | None
    slug: str | None

@strawberry.type
class Query:
    @strawberry.field
    def product(self, by: ProductBy) -> str:
        return "x"

schema = strawberry.Schema(query=Query)
"""


def test_extract_schema_isolated(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    extracted = extract_schema(target)

    assert isinstance(extracted, ExtractedSchema)
    assert extracted.adapter == "graphql_core"
    assert extracted.adapter_version
    assert extracted.graphql_schema is None
    assert len(extracted.hash) == 64
    assert extracted.sdl.endswith("\n")
    assert extracted.sdl.index("alpha") < extracted.sdl.index("zebra")


def test_extract_schema_in_process_populates_graphql_schema(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    extracted = extract_schema(target, isolated=False)

    assert isinstance(extracted.graphql_schema, GraphQLSchema)
    assert extracted.adapter == "graphql_core"
    assert extracted.sdl.index("alpha") < extracted.sdl.index("zebra")


def test_extract_schema_can_disable_sorting(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    extracted = extract_schema(target, sort_schema=False)

    assert extracted.sdl.index("zebra") < extracted.sdl.index("alpha")


def test_extract_schema_in_process_matches_isolated_for_strawberry_one_of(
    project,
) -> None:
    pytest.importorskip("strawberry")
    target = project.write_module(STRAWBERRY_ONE_OF_SCHEMA)

    isolated = extract_schema(target, isolated=True)
    in_process = extract_schema(target, isolated=False)

    assert "@oneOf" in isolated.sdl
    assert in_process.hash == isolated.hash
    assert in_process.sdl == isolated.sdl


def test_assert_schema_valid_returns_extraction(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    extracted = assert_schema_valid(target)
    assert "alpha: String" in extracted.sdl

    in_process = assert_schema_valid(target, isolated=False)
    assert in_process.graphql_schema is not None


def test_assert_schema_valid_raises_for_invalid_schema(project) -> None:
    target = project.write_module(
        """
        import graphql
        schema = graphql.GraphQLSchema()
        """
    )

    with pytest.raises(ExtractionError):
        assert_schema_valid(target)


def test_assert_schema_matches_snapshot_update_and_match(project) -> None:
    target = project.write_module(BASIC_SCHEMA)
    snapshot = project.root / "schema.graphql"

    assert_schema_matches_snapshot(target, snapshot, update=True)
    assert snapshot.is_file()
    assert snapshot.read_text(encoding="utf-8").endswith("\n")

    assert_schema_matches_snapshot(target, snapshot)


def test_assert_schema_matches_snapshot_normalizes_line_endings(project) -> None:
    target = project.write_module(BASIC_SCHEMA)
    snapshot = project.root / "schema.graphql"
    canonical = extract_schema(target).sdl
    snapshot.write_bytes(canonical.replace("\n", "\r\n").encode("utf-8"))

    assert_schema_matches_snapshot(target, snapshot)


def test_assert_schema_matches_snapshot_mismatch_includes_diff(project) -> None:
    target = project.write_module(BASIC_SCHEMA)
    snapshot = project.root / "schema.graphql"
    snapshot.write_text("type Query {\n  legacy: String\n}\n", encoding="utf-8")

    with pytest.raises(AssertionError) as excinfo:
        assert_schema_matches_snapshot(target, snapshot)

    message = str(excinfo.value)
    assert "out of date" in message
    assert "legacy" in message


def test_assert_schema_matches_snapshot_missing_file(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    with pytest.raises(AssertionError) as excinfo:
        assert_schema_matches_snapshot(target, project.root / "missing.graphql")

    assert "Could not read" in str(excinfo.value)


def test_assert_no_breaking_changes_passes(project) -> None:
    target = project.write_module(BASIC_SCHEMA)
    baseline = project.root / "baseline.graphql"
    baseline.write_text(
        """
        type Query {
          alpha: String
        }
        """,
        encoding="utf-8",
    )

    assert_no_breaking_changes(target, baseline)


def test_assert_no_breaking_changes_raises(project) -> None:
    target = project.write_module(BASIC_SCHEMA)
    baseline = project.root / "baseline.graphql"
    baseline.write_text(
        """
        type Query {
          zebra: String
          alpha: String
          legacy: String
        }
        """,
        encoding="utf-8",
    )

    with pytest.raises(AssertionError) as excinfo:
        assert_no_breaking_changes(target, baseline)

    message = str(excinfo.value)
    assert "breaking change" in message
    assert "legacy" in message


def test_assert_no_breaking_changes_missing_baseline(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    with pytest.raises(AssertionError) as excinfo:
        assert_no_breaking_changes(target, project.root / "missing.graphql")

    assert "Could not read baseline" in str(excinfo.value)


CONSUMER_SDL = "type Query {\n  ping: String\n}\n"


def _consumer_setup(consumer_project, op: str) -> None:
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.up]
        source = { type = "file", path = "schema/up.graphql" }
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.up.outputs]
        sdl = { path = "schema/up.graphql" }
        """
    )
    consumer_project.write("schema/up.graphql", CONSUMER_SDL)
    consumer_project.write("app/client.py", f'gql("{op}")\n')


def test_assert_operations_valid_passes(consumer_project) -> None:
    from sdl_bridge.testing import assert_operations_valid

    _consumer_setup(consumer_project, "query Ping { ping }")
    assert_operations_valid()
    assert_operations_valid("up", config_dir=consumer_project.root)


def test_assert_operations_valid_lists_diagnostics(consumer_project) -> None:
    from sdl_bridge.testing import assert_operations_valid

    _consumer_setup(consumer_project, "query Bad { nope }")
    with pytest.raises(AssertionError, match="INVALID_OPERATION"):
        assert_operations_valid()


def test_assert_operations_valid_selects_source(consumer_project) -> None:
    from sdl_bridge.testing import assert_operations_valid

    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.good]
        source = { type = "file", path = "schema/good.graphql" }
        documents = ["app/good.py"]
        [tool.sdl_bridge.sources.good.outputs]
        sdl = { path = "schema/good.graphql" }
        [tool.sdl_bridge.sources.broken]
        source = { type = "file", path = "schema/broken.graphql" }
        documents = ["app/broken.py"]
        [tool.sdl_bridge.sources.broken.outputs]
        sdl = { path = "schema/broken.graphql" }
        """
    )
    consumer_project.write("schema/good.graphql", CONSUMER_SDL)
    consumer_project.write("schema/broken.graphql", CONSUMER_SDL)
    consumer_project.write("app/good.py", 'gql("query Ping { ping }")\n')
    consumer_project.write("app/broken.py", 'gql("query Bad { nope }")\n')

    assert_operations_valid("good", config_dir=consumer_project.root)
    with pytest.raises(AssertionError, match=r"\[broken\]") as excinfo:
        assert_operations_valid("broken", config_dir=consumer_project.root)
    assert "[good]" not in str(excinfo.value)
    with pytest.raises(AssertionError, match=r"\[broken\]"):
        assert_operations_valid()


def test_assert_operations_valid_config_dir(consumer_project, tmp_path_factory, monkeypatch) -> None:
    from sdl_bridge.testing import assert_operations_valid

    _consumer_setup(consumer_project, "query Bad { nope }")
    monkeypatch.chdir(tmp_path_factory.mktemp("elsewhere"))
    with pytest.raises(AssertionError, match="INVALID_OPERATION"):
        assert_operations_valid(config_dir=consumer_project.root)


def test_exported_lazily() -> None:
    from sdl_bridge import assert_operations_valid  # noqa: F401
