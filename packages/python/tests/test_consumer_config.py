from __future__ import annotations

import pytest

from sdl_bridge.config import load_project_config
from sdl_bridge.consumer.config import (
    HttpEndpoint,
    load_consumer_config,
    resolve_headers,
)
from sdl_bridge.errors import ConfigError

MINIMAL = """
[project]
name = "caller"
requires-python = ">=3.11"
[tool.sdl_bridge]
target = "app.schema:schema"
[tool.sdl_bridge.sources.upstream]
source = { type = "http", url = "http://127.0.0.1:4099", headers = { Authorization = "Bearer ${UPSTREAM_TOKEN}" } }
documents = ["app/**/*.py"]
[tool.sdl_bridge.sources.upstream.outputs]
sdl = { path = "app/clients/upstream/schema.graphql" }
"""


def test_loads_sources_beside_producer_keys(consumer_project):
    consumer_project.write_pyproject(MINIMAL)
    config = load_consumer_config()
    source = config.sources["upstream"]
    assert config.stale_policy == "if-reachable" and config.tamper_check is True
    assert config.lockfile == consumer_project.root / ".sdl-bridge.lock.json"
    assert config.validation.call_names == ("gql", "graphql")
    assert config.min_python == (3, 11)
    assert source.select_endpoint(ci=True) == source.source
    assert (
        source.snapshot_path(config.config_dir)
        == consumer_project.root / "app/clients/upstream/schema.graphql"
    )
    assert load_project_config().target == "app.schema:schema"


def test_snapshot_defaults_to_cache_path(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL.replace(
            'sdl = { path = "app/clients/upstream/schema.graphql" }',
            'custom = { command = "make types", outputs = ["gen/out.py"] }',
        )
    )
    config = load_consumer_config()
    source = config.sources["upstream"]
    assert source.snapshot_path(config.config_dir) == (
        consumer_project.root / ".sdl-bridge/cache/upstream.schema.graphql"
    )
    assert source.custom.outputs == ("gen/out.py",)


def test_ci_source_selected_only_with_ci(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL.replace(
            "documents =",
            'ci_source = { type = "file", path = "schema.graphql" }\ndocuments =',
        )
    )
    source = load_consumer_config().sources["upstream"]
    assert source.select_endpoint(ci=False) == source.source
    assert source.select_endpoint(ci=True) == source.ci_source
    assert source.ci_source.path == "schema.graphql"


def test_min_python_defaults_to_floor(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL.replace('requires-python = ">=3.11"\n', "")
    )
    assert load_consumer_config().min_python == (3, 10)


def test_unknown_key_in_source_is_error(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL.replace('documents = ["app/**/*.py"]', 'documnets = ["app/**/*.py"]')
    )
    with pytest.raises(ConfigError, match="documnets"):
        load_consumer_config()


@pytest.mark.parametrize(
    "bad",
    [
        "missing documents",
        "empty documents",
        "no outputs",
        "stale_policy = 'sometimes'",
        "source type 'ftp'",
        "rules value 'loud'",
    ],
)
def test_invalid_configs_rejected(consumer_project, bad):
    text = {
        "missing documents": MINIMAL.replace('documents = ["app/**/*.py"]\n', ""),
        "empty documents": MINIMAL.replace(
            'documents = ["app/**/*.py"]', "documents = []"
        ),
        "no outputs": MINIMAL.replace(
            'sdl = { path = "app/clients/upstream/schema.graphql" }', ""
        ),
        "stale_policy = 'sometimes'": MINIMAL.replace(
            "documents =", "stale_policy = 'sometimes'\ndocuments ="
        ),
        "source type 'ftp'": MINIMAL.replace('type = "http"', 'type = "ftp"'),
        "rules value 'loud'": MINIMAL
        + '[tool.sdl_bridge.validation]\nrules = { no_unused_fragments = "loud" }\n',
    }[bad]
    consumer_project.write_pyproject(text)
    with pytest.raises(ConfigError):
        load_consumer_config()


def test_duplicate_output_paths_across_sources_rejected(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL
        + """
[tool.sdl_bridge.sources.other]
source = { type = "file", path = "other.graphql" }
documents = ["app/**/*.py"]
[tool.sdl_bridge.sources.other.outputs]
codegen = { path = "app/clients/../clients/upstream/schema.graphql" }
"""
    )
    with pytest.raises(ConfigError, match="schema.graphql"):
        load_consumer_config()


def _with_scalar(value: str) -> str:
    return MINIMAL + (
        "[tool.sdl_bridge.sources.upstream.outputs.codegen]\n"
        'path = "app/clients/upstream/types.py"\n'
        f"scalars = {{ Thing = {value!r} }}\n"
    )


@pytest.mark.parametrize(
    "value", ["str", "int | None", "dict[str, Any]", "list[Any]", "Any"]
)
def test_scalar_values_allowed(consumer_project, value):
    consumer_project.write_pyproject(_with_scalar(value))
    config = load_consumer_config()
    codegen = config.sources["upstream"].codegen
    assert codegen.scalars == {"Thing": value}


@pytest.mark.parametrize(
    "value", ["datetime.datetime", "Decimal", "app.types.Money", "__import__('os')"]
)
def test_scalar_values_rejected(consumer_project, value):
    consumer_project.write_pyproject(_with_scalar(value))
    with pytest.raises(ConfigError, match="Thing"):
        load_consumer_config()


def test_resolve_headers_substitutes_and_names_missing_variable():
    endpoint = HttpEndpoint(
        url="http://x",
        headers={"Authorization": "Bearer ${UPSTREAM_TOKEN}"},
        timeout_ms=None,
    )
    assert resolve_headers(endpoint, {"UPSTREAM_TOKEN": "t"}) == {
        "Authorization": "Bearer t"
    }
    with pytest.raises(ConfigError, match="UPSTREAM_TOKEN"):
        resolve_headers(endpoint, {})


def test_loading_does_not_require_header_variables(consumer_project, monkeypatch):
    monkeypatch.delenv("UPSTREAM_TOKEN", raising=False)
    consumer_project.write_pyproject(MINIMAL)
    load_consumer_config()


def test_no_sources_is_error(consumer_project):
    consumer_project.write_pyproject(
        '[project]\nname = "x"\n[tool.sdl_bridge]\ntarget = "a:b"\n'
    )
    with pytest.raises(ConfigError, match="No consumer sources"):
        load_consumer_config()


def test_selected_unknown_name_is_error(consumer_project):
    consumer_project.write_pyproject(MINIMAL)
    config = load_consumer_config()
    assert [s.name for s in config.selected(None)] == ["upstream"]
    assert [s.name for s in config.selected(["upstream"])] == ["upstream"]
    with pytest.raises(ConfigError, match="nope"):
        config.selected(["nope"])
