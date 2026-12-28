from __future__ import annotations

import json

import click
import pytest
from conftest import make_runner

from sdl_bridge.cli import cli

SDL = b"type Query {\n  ping: String\n}\n"


def _setup(project, upstream=None, *, headers: str = "", op: str = "query Ping { ping }"):
    url = upstream.url if upstream is not None else "http://127.0.0.1:1"
    if upstream is not None:
        upstream.sdl = SDL
    project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.up]
        source = {{ type = "http", url = "{url}"{headers} }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.up.outputs]
        sdl = {{ path = "schema/up.graphql" }}
        """
    )
    project.write("app/client.py", f'gql("{op}")\n')


def _snapshot(project) -> None:
    project.write("schema/up.graphql", SDL.decode())


def invoke(*args: str):
    return make_runner().invoke(cli, ["consumer", *args])


def test_help_lists_subcommands():
    result = invoke("--help")
    assert result.exit_code == 0
    for name in ("sync", "validate", "check"):
        assert name in result.output


def test_producer_commands_unchanged():
    result = make_runner().invoke(cli, ["check", "--help"])
    assert result.exit_code == 0 and "--snapshot" in result.output


def test_validate_exit_1_and_json(consumer_project):
    _setup(consumer_project, op="query Bad { nope }")
    _snapshot(consumer_project)
    result = invoke("validate", "--format", "json")
    assert result.exit_code == 1
    assert json.loads(result.stdout)["exitCode"] == 1


def test_validate_offline_without_env(consumer_project, monkeypatch):
    monkeypatch.delenv("UPSTREAM_TOKEN", raising=False)
    _setup(consumer_project, headers=', headers = { Authorization = "Bearer ${UPSTREAM_TOKEN}" }')
    _snapshot(consumer_project)
    assert invoke("validate").exit_code == 0


def test_sync_unset_variable_exits_5(consumer_project, fake_upstream, monkeypatch):
    monkeypatch.delenv("UPSTREAM_TOKEN", raising=False)
    _setup(
        consumer_project,
        fake_upstream,
        headers=', headers = { Authorization = "Bearer ${UPSTREAM_TOKEN}" }',
    )
    result = invoke("sync")
    assert result.exit_code == 5 and "UPSTREAM_TOKEN" in result.stderr


def test_sync_success_prints_status_line(consumer_project, fake_upstream):
    _setup(consumer_project, fake_upstream)
    result = invoke("sync")
    assert result.exit_code == 0
    assert result.stdout.splitlines()[0].startswith("up: updated")
    assert (consumer_project.root / "schema/up.graphql").exists()


def test_sync_failure_exits_1(consumer_project, fake_upstream):
    _setup(consumer_project, fake_upstream)
    fake_upstream.schema_status = 503
    result = invoke("sync")
    assert result.exit_code == 1
    assert "up: failed" in result.stdout
    assert not (consumer_project.root / "schema/up.graphql").exists()


def test_check_github_format(consumer_project, fake_upstream):
    _setup(consumer_project, fake_upstream, op="query Bad { nope }")
    assert invoke("sync").exit_code == 0
    result = invoke("check", "--format", "github", "--offline")
    assert result.exit_code == 1
    assert "::error file=app/client.py,line=" in result.stdout


def test_check_offline_flag(consumer_project):
    _setup(consumer_project)  # nothing listens on the configured URL
    _snapshot(consumer_project)
    result = invoke("check", "--offline", "--no-tamper-check")
    assert result.exit_code == 0


def test_check_offline_conflicts_with_stale_policy(consumer_project):
    _setup(consumer_project)
    _snapshot(consumer_project)
    result = invoke("check", "--offline", "--stale-policy", "strict")
    assert result.exit_code == 5 and "--offline" in result.stdout


def test_unknown_source_exits_5(consumer_project):
    _setup(consumer_project)
    _snapshot(consumer_project)
    result = invoke("validate", "--source", "missing")
    assert result.exit_code == 5 and "missing" in result.stdout


def test_no_config_exits_5(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    result = invoke("validate")
    assert result.exit_code == 5 and "pyproject.toml" in result.stdout


def test_no_sources_exits_5(consumer_project):
    consumer_project.write_pyproject("[project]\nname = 'x'\n")
    result = invoke("validate")
    assert result.exit_code == 5 and "No consumer sources" in result.stdout


def test_sync_prints_codegen_warnings(consumer_project, fake_upstream):
    fake_upstream.sdl = b"scalar Money\ntype Query {\n  price: Money\n}\n"
    consumer_project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.up]
        source = {{ type = "http", url = "{fake_upstream.url}" }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.up.outputs]
        sdl = {{ path = "schema/up.graphql" }}
        codegen = {{ path = "src/gen/up_types.py" }}
        """
    )
    consumer_project.write("app/client.py", 'gql("query Price { price }")\n')
    result = invoke("sync")
    assert result.exit_code == 0
    assert "up: warning: Custom scalars generated as Any: Money" in result.output


def test_config_error_json_format_writes_failure_report_to_stdout(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for command in ("validate", "check"):
        result = invoke(command, "--format", "json")
        assert result.exit_code == 5
        payload = json.loads(result.stdout)
        assert payload["ok"] is False and payload["exitCode"] == 5
        [diag] = payload["diagnostics"]
        assert diag["code"] == "CONFIG_ERROR" and "pyproject.toml" in diag["message"]


def test_config_error_github_format_writes_annotation(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    result = invoke("check", "--format", "github")
    assert result.exit_code == 5
    assert result.stdout.startswith("::error::")


def test_lockfile_error_json_format(consumer_project):
    _setup(consumer_project)
    _snapshot(consumer_project)
    (consumer_project.root / ".sdl-bridge.lock.json").write_text("{not json", encoding="utf-8")
    result = invoke("check", "--offline", "--format", "json")
    assert result.exit_code == 5
    assert json.loads(result.stdout)["diagnostics"][0]["code"] == "LOCKFILE_INVALID"


def test_offline_conflict_json_is_failure_report(consumer_project):
    _setup(consumer_project)
    _snapshot(consumer_project)
    result = invoke("check", "--offline", "--stale-policy", "strict", "--format", "json")
    assert result.exit_code == 5
    assert json.loads(result.stdout)["diagnostics"][0]["code"] == "CONFIG_ERROR"


def test_usage_errors_exit_5_not_2(consumer_project):
    _setup(consumer_project)
    assert invoke("validate", "--format", "xml").exit_code == 5
    assert invoke("check", "--no-such-flag").exit_code == 5
    assert invoke("nope").exit_code == 5
    assert invoke("--bogus").exit_code == 5


def test_producer_usage_errors_unchanged():
    assert make_runner().invoke(cli, ["check", "--no-such-flag"]).exit_code == 2


def test_text_format_failure_report_goes_to_stdout_not_stderr(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for command in ("validate", "check"):
        result = invoke(command)
        assert result.exit_code == 5
        assert "CONFIG_ERROR" in result.stdout and "pyproject.toml" in result.stdout
        assert result.stderr == ""


def test_sync_config_error_still_goes_to_stderr(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)  # JS sync logs errors through its stderr logger
    result = invoke("sync")
    assert result.exit_code == 5
    assert "pyproject.toml" in result.stderr and result.stdout == ""


@pytest.mark.parametrize("command", ["sync", "validate", "check"])
def test_click_exceptions_are_not_turned_into_runtime_errors(
    consumer_project, monkeypatch, command
):
    from sdl_bridge.consumer import cli as consumer_cli

    def boom():
        raise click.ClickException("boom from click")

    monkeypatch.setattr(consumer_cli, "load_consumer_config", boom)
    result = invoke(command)
    assert result.exit_code == 1
    assert "boom from click" in result.stderr
    assert "RUNTIME_ERROR" not in result.stderr + result.stdout


@pytest.mark.parametrize("command", ["validate", "check"])
def test_unexpected_failure_is_runtime_error_report(consumer_project, monkeypatch, command):
    from sdl_bridge.consumer import cli as consumer_cli

    def boom(*args, **kwargs):
        raise RuntimeError("kaboom")

    _setup(consumer_project)
    monkeypatch.setattr(consumer_cli, "validate_all", boom)
    monkeypatch.setattr(consumer_cli, "run_check", boom)
    result = invoke(command, "--format", "json")
    assert result.exit_code == 5
    [diag] = json.loads(result.stdout)["diagnostics"]
    assert diag["code"] == "RUNTIME_ERROR" and diag["message"] == "kaboom"


def test_sync_runtime_error_goes_to_stderr(consumer_project, monkeypatch):
    from sdl_bridge.consumer import cli as consumer_cli

    def boom(*args, **kwargs):
        raise RuntimeError("kaboom")

    _setup(consumer_project)
    monkeypatch.setattr(consumer_cli, "sync_sources", boom)
    result = invoke("sync")
    assert result.exit_code == 5
    assert "RUNTIME_ERROR: kaboom" in result.stderr


def test_sync_failure_leaves_lockfile_unchanged(consumer_project, fake_upstream):
    _setup(consumer_project, fake_upstream)
    assert invoke("sync").exit_code == 0
    lockfile = consumer_project.root / ".sdl-bridge.lock.json"
    before = lockfile.read_bytes()
    fake_upstream.schema_status = 503
    result = invoke("sync", "--force")
    assert result.exit_code == 1 and "up: failed" in result.stdout
    assert lockfile.read_bytes() == before


def test_check_offline_with_stale_policy_off_is_accepted(consumer_project):
    _setup(consumer_project)
    _snapshot(consumer_project)
    result = invoke("check", "--offline", "--stale-policy", "off", "--no-tamper-check")
    assert result.exit_code == 0


@pytest.mark.parametrize("command", ["sync", "check"])
def test_ci_help_says_that_it_selects_ci_source(command):
    result = invoke(command, "--help")
    assert "Use ci_source when configured." in result.output


def test_bare_consumer_prints_help_and_exits_1_like_js():
    # commander: no subcommand -> help on stderr, exit code 1 (on every click version)
    result = make_runner().invoke(cli, ["consumer"])
    assert result.exit_code == 1
    assert "Usage:" in result.stderr and "sync" in result.stderr
    assert result.stdout == ""


@pytest.mark.parametrize("fmt", ["text", "json", "github"])
@pytest.mark.parametrize("command", ["validate", "check"])
def test_reports_are_utf8_on_a_non_utf8_stdout(consumer_project, command, fmt):
    _setup(consumer_project)
    _snapshot(consumer_project)
    consumer_project.write("app/日本/client.py", 'gql("query Bad { nope }")\n')
    extra = ["--no-tamper-check"] if command == "check" else []
    result = make_runner(charset="cp1252").invoke(
        cli, ["consumer", command, "--format", fmt, *extra]
    )
    assert result.exit_code == 1
    assert "日本" in result.stdout_bytes.decode("utf-8")
    assert "RUNTIME_ERROR" not in result.stdout_bytes.decode("utf-8")


def test_failure_report_is_utf8_on_a_non_utf8_stdout(consumer_project, monkeypatch):
    from sdl_bridge.consumer import cli as consumer_cli
    from sdl_bridge.errors import ConfigError

    def boom():
        raise ConfigError("bad 日本 config")

    monkeypatch.setattr(consumer_cli, "load_consumer_config", boom)
    result = make_runner(charset="cp1252").invoke(
        cli, ["consumer", "validate", "--format", "json"]
    )
    assert result.exit_code == 5
    assert "bad 日本 config" in result.stdout_bytes.decode("utf-8")
