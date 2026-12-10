from __future__ import annotations

from pathlib import Path

import graphql
import pytest
from graphql import GraphQLSchema, build_schema

from sdl_bridge.adapters import registry
from sdl_bridge.adapters.base import AdapterResult
from sdl_bridge.adapters.graphql_core import GraphQLCoreAdapter
from sdl_bridge.adapters.strawberry import StrawberryAdapter
from sdl_bridge.errors import (
    AdapterNotFoundError,
    AdapterUnavailableError,
    UnsupportedSchemaError,
)
from sdl_bridge.worker import execute_worker

EXAMPLE_BACKEND = (
    Path(__file__).resolve().parents[3] / "examples" / "polyrepo-backend-strawberry"
)


def _schema() -> GraphQLSchema:
    return build_schema("type Query { hello: String }")


def test_graphql_core_adapter_roundtrip() -> None:
    adapter = GraphQLCoreAdapter()
    schema = _schema()

    assert adapter.name == "graphql_core"
    assert adapter.priority == 10
    assert adapter.install_hint is None
    assert adapter.is_available() is True
    assert adapter.can_handle(schema) is True
    assert adapter.can_handle(object()) is False

    result = adapter.to_graphql_schema(schema)
    assert result.schema is schema
    assert result.adapter_name == "graphql_core"
    assert result.adapter_version == graphql.__version__

    with pytest.raises(UnsupportedSchemaError):
        adapter.to_graphql_schema(object())


def test_strawberry_adapter_extracts_underlying_schema() -> None:
    strawberry = pytest.importorskip("strawberry")

    @strawberry.type
    class Query:
        hello: str = "world"

    strawberry_schema = strawberry.Schema(query=Query)
    adapter = StrawberryAdapter()

    assert adapter.name == "strawberry"
    assert adapter.priority == 100
    assert adapter.install_hint == 'pip install "sdl-bridge[strawberry]"'
    assert adapter.is_available() is True
    assert adapter.can_handle(strawberry_schema) is True
    assert adapter.can_handle(_schema()) is False

    result = adapter.to_graphql_schema(strawberry_schema)
    assert isinstance(result.schema, GraphQLSchema)
    assert result.adapter_name == "strawberry"
    assert result.adapter_version
    assert "hello: String" in graphql.print_schema(result.schema)


def test_strawberry_adapter_falls_back_to_build_schema(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pytest.importorskip("strawberry")
    adapter = StrawberryAdapter()

    class FakeStrawberrySchema:
        def __str__(self) -> str:
            return "type Query { fallback: String }"

    monkeypatch.setattr(StrawberryAdapter, "can_handle", lambda self, obj: True)

    result = adapter.to_graphql_schema(FakeStrawberrySchema())
    assert "fallback: String" in graphql.print_schema(result.schema)


def test_strawberry_fallback_returns_printed_sdl(monkeypatch) -> None:
    pytest.importorskip("strawberry")
    adapter = StrawberryAdapter()
    monkeypatch.setattr(StrawberryAdapter, "can_handle", lambda self, obj: True)

    class FakeSchema:
        def __str__(self) -> str:
            return "type Query { fallback: String }"

    result = adapter.to_graphql_schema(FakeSchema())
    assert result.sdl == "type Query { fallback: String }"


def test_strawberry_fallback_federation_failure_is_actionable(monkeypatch) -> None:
    pytest.importorskip("strawberry")
    adapter = StrawberryAdapter()
    monkeypatch.setattr(StrawberryAdapter, "can_handle", lambda self, obj: True)

    class FakeFederationSchema:
        def __str__(self) -> str:
            return 'type Query @key(fields: "id") { id: ID! }'

    with pytest.raises(UnsupportedSchemaError, match="_schema|printed SDL"):
        adapter.to_graphql_schema(FakeFederationSchema())


def test_strawberry_merge_types_example_exports_every_mutation() -> None:
    pytest.importorskip("strawberry")

    result = execute_worker(
        "app.graphql.combined:combined_schema",
        pythonpath=[str(EXAMPLE_BACKEND)],
    )

    assert result.ok is True, result.error
    assert result.adapter == "strawberry"
    assert result.sdl is not None
    assert "login(email: String!, password: String!): String!" in result.sdl
    assert "registerUser(email: String!): Boolean!" in result.sdl
    assert result.sdl.count("type CombinedMutation") == 1


def test_registry_load_target_supports_modules_and_zero_arg_factories(project) -> None:
    target = project.write_module(
        """
        from graphql import build_schema
        schema = build_schema("type Query { direct: String }")

        def create_schema():
            return build_schema("type Query { factory: String }")
        """
    )
    factory_target = target.replace(":schema", ":create_schema")

    direct = registry.load_target(target)
    factory = registry.load_target(factory_target)

    assert isinstance(direct, GraphQLSchema)
    assert isinstance(factory, GraphQLSchema)
    assert "direct: String" in graphql.print_schema(direct)
    assert "factory: String" in graphql.print_schema(factory)


def test_registry_explicit_and_auto_resolution() -> None:
    schema = _schema()

    explicit = registry.resolve_schema(schema, adapter="graphql_core")
    auto = registry.resolve_schema(schema, adapter="auto")

    assert explicit.adapter_name == "graphql_core"
    assert auto.adapter_name == "graphql_core"


def test_registry_prefers_strawberry_for_strawberry_schemas() -> None:
    strawberry = pytest.importorskip("strawberry")

    @strawberry.type
    class Query:
        hello: str = "world"

    result = registry.resolve_schema(strawberry.Schema(query=Query), adapter="auto")
    assert result.adapter_name == "strawberry"
    assert result.adapter_version


def test_registry_missing_adapter_lists_discovered_names() -> None:
    with pytest.raises(AdapterNotFoundError) as excinfo:
        registry.resolve_schema(_schema(), adapter="does_not_exist")

    message = str(excinfo.value)
    assert "does_not_exist" in message
    assert "strawberry" in message
    assert "graphql_core" in message


def test_registry_explicit_unavailable_adapter_contains_install_hint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(StrawberryAdapter, "is_available", lambda self: False)

    with pytest.raises(AdapterUnavailableError) as excinfo:
        registry.resolve_schema(_schema(), adapter="strawberry")

    error = excinfo.value
    assert error.install_hint == 'pip install "sdl-bridge[strawberry]"'
    assert 'pip install "sdl-bridge[strawberry]"' in str(error)


def test_registry_auto_detects_missing_strawberry_extra(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(StrawberryAdapter, "is_available", lambda self: False)

    fake_type = type("Schema", (), {"__module__": "strawberry.schema.schema"})
    fake_schema = fake_type()

    with pytest.raises(AdapterUnavailableError) as excinfo:
        registry.resolve_schema(fake_schema, adapter="auto")

    message = str(excinfo.value)
    assert "Detected Strawberry schema" in message
    assert 'pip install "sdl-bridge[strawberry]"' in message


def test_registry_unsupported_object_lists_available_adapters() -> None:
    with pytest.raises(UnsupportedSchemaError) as excinfo:
        registry.resolve_schema(object(), adapter="auto")

    message = str(excinfo.value)
    assert "builtins.object" in message
    assert "graphql_core" in message


class _DictAdapter:
    name = "dict_adapter"
    priority = 50
    install_hint = None

    def is_available(self) -> bool:
        return True

    def can_handle(self, target_obj) -> bool:
        return isinstance(target_obj, dict)

    def to_graphql_schema(self, target_obj) -> AdapterResult:
        return AdapterResult(
            schema=build_schema("type Query { fromDict: String }"),
            adapter_name=self.name,
            adapter_version="1.0.0",
        )


class _FakeEntryPoint:
    name = "dict_adapter"

    def load(self):
        return _DictAdapter


def test_third_party_entry_point_discovery_and_resolution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(registry, "_iter_entry_points", lambda: [_FakeEntryPoint()])

    adapters = registry.discover_adapters()
    names = [adapter.name for adapter in adapters]
    assert "dict_adapter" in names
    assert "strawberry" in names
    assert "graphql_core" in names

    priorities = [adapter.priority for adapter in adapters]
    assert priorities == sorted(priorities, reverse=True)

    result = registry.resolve_schema({"anything": True}, adapter="auto")
    assert result.adapter_name == "dict_adapter"

    inventory = {item["name"]: item for item in registry.list_adapters()}
    assert inventory["dict_adapter"]["priority"] == 50
    assert inventory["dict_adapter"]["available"] is True


def test_list_adapters_includes_builtins_with_metadata() -> None:
    inventory = {item["name"]: item for item in registry.list_adapters()}

    assert inventory["strawberry"]["priority"] == 100
    assert (
        inventory["strawberry"]["installHint"] == 'pip install "sdl-bridge[strawberry]"'
    )
    assert inventory["graphql_core"]["priority"] == 10
    assert inventory["graphql_core"]["installHint"] is None
