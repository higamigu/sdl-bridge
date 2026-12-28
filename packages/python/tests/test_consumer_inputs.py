"""What counts as an input of a source's generated artifacts (``inputsHash``)."""

from __future__ import annotations

from dataclasses import replace

import pytest

from sdl_bridge.consumer.config import load_consumer_config
from sdl_bridge.consumer.guard import run_check
from sdl_bridge.consumer.sync import sync_sources
from sdl_bridge.consumer.validate import validate_all
from sdl_bridge.consumer.watch import ConsumerWatch

SDL = "type Query {\n  ping: String\n  other: Int\n}\n"
CODEGEN = 'sdl = { path = "schema/up.graphql" }\ncodegen = { path = "gen/up_types.py" }'


def configure(project, outputs: str, documents: str = "app/**/*.py"):
    project.write("up.graphql", SDL)
    project.write_pyproject(
        "[tool.sdl_bridge.sources.up]\n"
        'source = { type = "file", path = "up.graphql" }\n'
        f'documents = ["{documents}"]\n'
        "[tool.sdl_bridge.sources.up.outputs]\n"
        f"{outputs}\n"
    )
    return load_consumer_config()


def sync(config) -> list[str]:
    return [outcome.status for outcome in sync_sources(config, environ={})]


def two_sources(project):
    for name, field in (("core", "ping"), ("billing", "invoices")):
        project.write(f"{name}.graphql", f"type Query {{\n  {field}: String\n}}\n")
    project.write("src/core.py", 'gql("query Ping { ping }")\n')
    project.write_pyproject(
        "\n".join(
            f"""
[tool.sdl_bridge.sources.{name}]
source = {{ type = "file", path = "{name}.graphql" }}
documents = [{documents}]
[tool.sdl_bridge.sources.{name}.outputs]
sdl = {{ path = "src/graphql/{name}.schema.graphql" }}
codegen = {{ path = "src/graphql/{name}_types.py" }}
custom = {{ command = "true" }}
"""
            for name, documents in (
                ("core", '"src/**/*.py", "src/**/*.graphql"'),
                ("billing", '"billing/**/*.py"'),
            )
        )
    )
    return load_consumer_config()


def test_sibling_outputs_are_not_inputs(consumer_project):
    config = two_sources(consumer_project)
    assert sync(config) == ["updated", "updated"]
    assert sync(config) == ["unchanged", "unchanged"]
    consumer_project.write("billing.graphql", "type Query {\n  total: Int\n}\n")
    assert sync(config) == ["unchanged", "updated"]
    assert sync(config) == ["unchanged", "unchanged"]


def test_sibling_outputs_are_not_validated(consumer_project):
    config = two_sources(consumer_project)
    sync(config)
    for names in (None, ["core"]):
        report = validate_all(config, names)
        assert report.diagnostics == []
        assert report.sources["core"].document_count == 1


def test_sibling_outputs_are_not_watched(consumer_project):
    config = two_sources(consumer_project)
    [watcher] = ConsumerWatch(config)._document_watchers(config.sources["core"])
    src = consumer_project.root.resolve() / "src"
    assert watcher._accept(src / "core.py")
    assert not watcher._accept(src / "graphql/billing_types.py")
    assert not watcher._accept(src / "graphql/billing.schema.graphql")


def test_documents_do_not_affect_an_sdl_only_source(consumer_project):
    config = configure(consumer_project, 'sdl = { path = "schema/up.graphql" }')
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    assert sync(config) == ["updated"]
    consumer_project.write("app/client.py", 'gql("query Ping { other }")\n')
    assert sync(config) == ["unchanged"]


def test_only_operations_affect_codegen(consumer_project):
    config = configure(consumer_project, CODEGEN)
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    assert sync(config) == ["updated"]

    consumer_project.write("app/client.py", 'import os\n\ngql("query Ping { ping }")\n')
    consumer_project.write("app/util.py", "gql_enabled = 1\n")
    assert sync(config) == ["unchanged"]

    consumer_project.write("app/client.py", 'gql("query Ping { other }")\n')
    assert sync(config) == ["updated"]


def test_unparseable_document_is_not_reported_as_unchanged(consumer_project):
    config = configure(consumer_project, CODEGEN)
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    assert sync(config) == ["updated"]
    consumer_project.write("app/more.py", "gql(\n")
    assert sync(config) == ["failed"]


def test_whole_files_affect_custom_hooks(consumer_project):
    config = configure(consumer_project, 'custom = { command = "true" }', "app/*.json")
    consumer_project.write("app/data.json", "1\n")
    assert sync(config) == ["updated"]
    assert sync(config) == ["unchanged"]
    consumer_project.write("app/data.json", "2\n")
    assert sync(config) == ["updated"]


@pytest.mark.parametrize("change", ["min_python", "call_names"])
def test_settings_that_change_generated_types_are_inputs(consumer_project, change):
    config = configure(consumer_project, CODEGEN)
    consumer_project.write(
        "app/client.py",
        'gql("query Ping($x: Boolean!) { ping @include(if: $x) }")\n'
        'my_gql("query Other { other }")\n',
    )
    assert sync(config) == ["updated"]
    if change == "min_python":
        config = replace(config, min_python=(3, 11))
    else:
        validation = replace(config.validation, call_names=("gql", "my_gql"))
        config = replace(config, validation=validation)
    assert sync(config) == ["updated"]
    assert run_check(config, artifacts=True).diagnostics == []


def test_document_that_vanishes_during_sync_is_skipped(consumer_project, monkeypatch):
    from sdl_bridge.consumer import sync as sync_module

    config = configure(consumer_project, CODEGEN + '\ncustom = { command = "true" }')
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    real = sync_module.discover_documents
    gone = consumer_project.root / "app/gone.py"
    monkeypatch.setattr(
        sync_module, "discover_documents", lambda *a, **k: [*real(*a, **k), gone]
    )
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated", outcome.message
