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


@pytest.mark.parametrize(
    ("specifier", "expected"),
    [
        (">=3.11", (3, 11)),
        (">= 3.12.4", (3, 12)),
        ("~=3.12", (3, 12)),
        ("~=3.12.1", (3, 12)),
        ("==3.12.*", (3, 12)),
        ("===3.12.1", (3, 12)),
        (">=4.0", (4, 0)),
        (">3.12", (3, 12)),  # 3.12.1 is allowed
        ("<4,>=3.11", (3, 11)),
        (">=3.10,==3.12.*", (3, 12)),
        ("!=3.12.*,<=3.13,<3.14", (3, 10)),
        ("", (3, 10)),
    ],
)
def test_min_python_is_the_lowest_version_allowed(consumer_project, specifier, expected):
    consumer_project.write_pyproject(MINIMAL.replace(">=3.11", specifier))
    assert load_consumer_config().min_python == expected


def test_documents_may_be_empty(consumer_project):
    consumer_project.write_pyproject(MINIMAL.replace('["app/**/*.py"]', "[]"))
    assert load_consumer_config().sources["upstream"].documents == ()


@pytest.mark.parametrize(
    "url",
    [
        "http://",
        "http:///schema",
        "http://:8080",
        "https://not a url",
        "http://host/a\\tb",
        "http://host:port",
        "http://host:99999",
        "http://[::1",
        "ftp://host",
        "host:4099",
    ],
)
def test_invalid_http_urls_are_rejected(consumer_project, url):
    consumer_project.write_pyproject(MINIMAL.replace("http://127.0.0.1:4099", url))
    with pytest.raises(ConfigError, match=r"source\.url must be"):
        load_consumer_config()


@pytest.mark.parametrize(
    "url", ["HTTPS://example.com", "http://[::1]:4099/v1", "http://user:pw@host/a?b=c"]
)
def test_valid_http_urls_are_accepted(consumer_project, url):
    consumer_project.write_pyproject(MINIMAL.replace("http://127.0.0.1:4099", url))
    assert load_consumer_config().sources["upstream"].source.url == url


def test_unknown_key_in_source_is_error(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL.replace('documents = ["app/**/*.py"]', 'documnets = ["app/**/*.py"]')
    )
    with pytest.raises(ConfigError, match="documnets"):
        load_consumer_config()


@pytest.mark.parametrize(
    ("bad", "message"),
    [
        ("missing documents", "missing required key 'documents'"),
        ("blank document", "documents must be a list of non-empty strings"),
        ("no outputs", "must define at least one of sdl, codegen or custom"),
        ("stale_policy = 'sometimes'", "stale_policy must be one of"),
        ("source type 'ftp'", "type must be one of 'http', 'file' or 'command'"),
        ("rules value 'loud'", r"rules\.no_unused_fragments must be one of"),
    ],
)
def test_invalid_configs_rejected(consumer_project, bad, message):
    text = {
        "missing documents": MINIMAL.replace('documents = ["app/**/*.py"]\n', ""),
        "blank document": MINIMAL.replace(
            'documents = ["app/**/*.py"]', 'documents = [""]'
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
    with pytest.raises(ConfigError, match=message):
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


def test_validation_rules_override_defaults(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL
        + "[tool.sdl_bridge.validation]\n"
        'call_names = ["q"]\nfail_on_warnings = true\nrequire_named_operations = true\n'
        'rules = { no_unused_fragments = "error", lone_anonymous_operation = "off", '
        'unique_operation_names = "warn" }\n'
    )
    validation = load_consumer_config().validation
    assert validation.call_names == ("q",)
    assert validation.fail_on_warnings is True and validation.require_named_operations is True
    assert validation.no_unused_fragments == "error"
    assert validation.lone_anonymous_operation == "off"
    assert validation.unique_operation_names == "warn"


def test_partial_rules_keep_other_defaults(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL + '[tool.sdl_bridge.validation]\nrules = { no_unused_fragments = "off" }\n'
    )
    validation = load_consumer_config().validation
    assert validation.no_unused_fragments == "off"
    assert validation.lone_anonymous_operation == "error"


@pytest.mark.parametrize(
    ("old", "new", "key"),
    [
        ("", "[tool.sdl_bridge.validation]\nbogus = 1\n", r"validation\]\.bogus"),
        (
            "",
            "[tool.sdl_bridge.validation.rules]\nbogus = 'off'\n",
            r"validation\]\.rules\.bogus",
        ),
        (
            'sdl = { path = "app/clients/upstream/schema.graphql" }',
            'sdl = { path = "s.graphql", extra = 1 }',
            r"outputs\.sdl\.extra",
        ),
        (
            'sdl = { path = "app/clients/upstream/schema.graphql" }',
            'bogus = {}',
            r"outputs\.bogus",
        ),
    ],
)
def test_unknown_keys_rejected_in_nested_tables(consumer_project, old, new, key):
    text = MINIMAL.replace(old, new) if old else MINIMAL + new
    consumer_project.write_pyproject(text)
    with pytest.raises(ConfigError, match=f"Unknown key .*{key}"):
        load_consumer_config()


def test_unknown_key_in_endpoint_rejected(consumer_project):
    consumer_project.write_pyproject(
        MINIMAL.replace('type = "http",', 'type = "http", bogus = 1,')
    )
    with pytest.raises(ConfigError, match=r"source\.bogus"):
        load_consumer_config()


def test_timeout_ms_accepted(consumer_project):
    consumer_project.write_pyproject(MINIMAL.replace('type = "http",', 'type = "http", timeout_ms = 2500,'))
    endpoint = load_consumer_config().sources["upstream"].source
    assert endpoint.timeout_ms == 2500


@pytest.mark.parametrize("value", ["0", "-5", "1.5", "true", '"100"'])
def test_timeout_ms_must_be_positive_integer(consumer_project, value):
    consumer_project.write_pyproject(
        MINIMAL.replace('type = "http",', f'type = "http", timeout_ms = {value},')
    )
    with pytest.raises(ConfigError, match="timeout_ms must be a positive integer"):
        load_consumer_config()


def test_poll_interval_ms_accepted_and_defaults_to_none(consumer_project):
    consumer_project.write_pyproject(MINIMAL)
    assert load_consumer_config().sources["upstream"].source.poll_interval_ms is None
    consumer_project.write_pyproject(
        MINIMAL.replace('type = "http",', 'type = "http", poll_interval_ms = 750,')
    )
    assert load_consumer_config().sources["upstream"].source.poll_interval_ms == 750


@pytest.mark.parametrize("value", ["0", "-1", "2.5", "false"])
def test_poll_interval_ms_must_be_positive_integer(consumer_project, value):
    consumer_project.write_pyproject(
        MINIMAL.replace('type = "http",', f'type = "http", poll_interval_ms = {value},')
    )
    with pytest.raises(ConfigError, match="poll_interval_ms must be a positive integer"):
        load_consumer_config()


def _command_source(extra: str) -> str:
    http_line = next(line for line in MINIMAL.splitlines() if line.startswith("source ="))
    return MINIMAL.replace(
        http_line, f'source = {{ type = "command", cmd = "cat schema.graphql"{extra} }}'
    )


def test_command_watch_paths(consumer_project):
    consumer_project.write_pyproject(_command_source(""))
    assert load_consumer_config().sources["upstream"].source.watch_paths == ()
    consumer_project.write_pyproject(_command_source(', watch_paths = ["schema.graphql", "src"]'))
    endpoint = load_consumer_config().sources["upstream"].source
    assert endpoint.watch_paths == ("schema.graphql", "src")


@pytest.mark.parametrize("value", ['"src"', "[1]", '[""]'])
def test_command_watch_paths_must_be_string_list(consumer_project, value):
    consumer_project.write_pyproject(_command_source(f", watch_paths = {value}"))
    with pytest.raises(ConfigError, match="watch_paths must be a list of non-empty strings"):
        load_consumer_config()


@pytest.mark.parametrize(
    ("line", "message"),
    [
        ("lockfile = 5", "lockfile must be a non-empty string"),
        ('lockfile = ""', "lockfile must be a non-empty string"),
        ('tamper_check = "yes"', "tamper_check must be a boolean"),
    ],
)
def test_wrongly_typed_top_level_keys(consumer_project, line, message):
    consumer_project.write_pyproject(
        MINIMAL.replace('target = "app.schema:schema"', f'target = "app.schema:schema"\n{line}')
    )
    with pytest.raises(ConfigError, match=message):
        load_consumer_config()


def test_missing_pyproject_is_error(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    with pytest.raises(ConfigError, match="No pyproject.toml found"):
        load_consumer_config(tmp_path)


def test_invalid_toml_is_config_error(consumer_project):
    consumer_project.write_pyproject("[tool.sdl_bridge\n")
    with pytest.raises(ConfigError, match="Invalid TOML"):
        load_consumer_config()


def test_empty_command_cwd_means_config_dir_as_in_js(consumer_project):
    # JS treats an empty cwd as unset rather than rejecting it.
    consumer_project.write_pyproject(
        MINIMAL.replace(
            'source = { type = "http", url = "http://127.0.0.1:4099", headers = { Authorization = "Bearer ${UPSTREAM_TOKEN}" } }',
            'source = { type = "command", cmd = "echo hi", cwd = "" }',
        )
    )
    assert load_consumer_config().sources["upstream"].source.cwd == ""
