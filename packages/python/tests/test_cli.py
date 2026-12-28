from __future__ import annotations

import json
import re
from pathlib import Path

from conftest import make_runner

from sdl_bridge.cli import cli
from sdl_bridge.config import load_project_config

BASIC_SCHEMA = """
from graphql import build_schema
schema = build_schema("type Query { hello: String }")
"""


def test_adapters_lists_builtins_and_json() -> None:
    runner = make_runner()

    text_result = runner.invoke(cli, ["adapters"])
    assert text_result.exit_code == 0
    assert "strawberry" in text_result.stdout
    assert "graphql_core" in text_result.stdout
    assert "priority=100" in text_result.stdout

    json_result = runner.invoke(cli, ["adapters", "--json"])
    assert json_result.exit_code == 0
    inventory = {item["name"]: item for item in json.loads(json_result.stdout)}
    assert inventory["strawberry"]["priority"] == 100
    assert inventory["graphql_core"]["priority"] == 10
    assert inventory["graphql_core"]["available"] is True


def test_serve_rejects_non_loopback_bind_without_allow_remote() -> None:
    runner = make_runner()

    result = runner.invoke(cli, ["serve", "--host", "0.0.0.0"])
    assert result.exit_code == 1
    assert "--allow-remote" in result.stderr

    lan = runner.invoke(cli, ["serve", "--host", "192.168.1.50"])
    assert lan.exit_code == 1
    assert "--allow-remote" in lan.stderr


def test_serve_requires_target_on_loopback() -> None:
    runner = make_runner()

    result = runner.invoke(cli, ["serve"])

    assert result.exit_code == 1
    assert "No target specified" in result.stderr


def test_export_stdout_file_hash_and_snapshot_check(project) -> None:
    runner = make_runner()
    target = project.write_module(BASIC_SCHEMA)

    exported = runner.invoke(cli, ["export", target])
    assert exported.exit_code == 0, exported.stderr
    assert exported.stdout == "type Query {\n  hello: String\n}\n"

    hashed = runner.invoke(cli, ["hash", target])
    assert hashed.exit_code == 0, hashed.stderr
    digest = hashed.stdout.strip()
    assert re.fullmatch(r"[a-f0-9]{64}", digest)

    snapshot = project.root / "snapshot.graphql"
    written = runner.invoke(cli, ["export", target, "-o", str(snapshot)])
    assert written.exit_code == 0, written.stderr
    assert snapshot.read_text(encoding="utf-8") == exported.stdout
    assert "Wrote" in written.stderr

    passing = runner.invoke(cli, ["check", target, "--snapshot", str(snapshot)])
    assert passing.exit_code == 0, passing.stderr

    snapshot.write_text("type Query {\n  goodbye: String\n}\n", encoding="utf-8")
    drift = runner.invoke(cli, ["check", target, "--snapshot", str(snapshot)])
    assert drift.exit_code == 2
    assert "drift" in drift.stderr.lower()
    assert "goodbye" in drift.stdout


def test_check_detects_breaking_changes(project) -> None:
    runner = make_runner()
    target = project.write_module(
        """
        from graphql import build_schema
        schema = build_schema("type Query { hello: Int }")
        """
    )
    baseline = project.root / "baseline.graphql"
    baseline.write_text("type Query { hello: String }\n", encoding="utf-8")

    result = runner.invoke(
        cli, ["check", target, "--no-breaking-against", str(baseline)]
    )

    assert result.exit_code == 3
    assert "breaking" in result.stderr.lower()
    assert "hello" in result.stderr


def test_check_passes_without_breaking_changes(project) -> None:
    runner = make_runner()
    target = project.write_module(BASIC_SCHEMA)
    baseline = project.root / "baseline.graphql"
    baseline.write_text("type Query { hello: String }\n", encoding="utf-8")

    result = runner.invoke(
        cli, ["check", target, "--no-breaking-against", str(baseline)]
    )

    assert result.exit_code == 0, result.stderr


def test_extraction_errors_exit_1(project) -> None:
    runner = make_runner()
    target = project.write_module(
        """
        raise RuntimeError("schema import exploded")
        """
    )

    for command in (["export", target], ["hash", target], ["check", target]):
        result = runner.invoke(cli, command)
        assert result.exit_code == 1
        assert "RuntimeError" in result.stderr

    missing = runner.invoke(cli, ["export", "module_that_does_not_exist:schema"])
    assert missing.exit_code == 1
    assert "error:" in missing.stderr


def test_no_target_exits_1(project) -> None:
    runner = make_runner()

    result = runner.invoke(cli, ["export"])

    assert result.exit_code == 1
    assert "No target specified" in result.stderr


def test_pyproject_config_provides_target_and_snapshot(project) -> None:
    runner = make_runner()
    target = project.write_module(BASIC_SCHEMA)
    snapshot = project.root / "schema.graphql"
    snapshot.write_text("type Query {\n  hello: String\n}\n", encoding="utf-8")
    project.write_pyproject(
        f"""
        [project]
        name = "billing-api"

        [tool.sdl_bridge]
        target = "{target}"
        adapter = "graphql_core"
        source_id = "billing-api"
        snapshot_path = "schema.graphql"
        """
    )

    config = load_project_config()
    assert config.target == target
    assert config.resolved_source_id() == "billing-api"
    assert config.snapshot_path == str(snapshot.resolve())

    result = runner.invoke(cli, ["check"])

    assert result.exit_code == 0, result.stderr


def test_config_paths_resolve_against_the_pyproject_directory(
    project, monkeypatch, tmp_path
) -> None:
    project.write_pyproject(
        f"""
        [tool.sdl_bridge]
        target = "app:schema"
        snapshot_path = "schema.graphql"
        env_file = ".env.dev"
        watch_paths = ["app", "{tmp_path.as_posix()}/abs"]
        pythonpath = [".", "~/lib"]
        """
    )
    monkeypatch.setenv("HOME", "/home/someone")
    monkeypatch.setenv("USERPROFILE", "/home/someone")
    nested = project.root / "nested"
    nested.mkdir()
    monkeypatch.chdir(nested)
    root = project.root.resolve()

    config = load_project_config()
    assert config.snapshot_path == str(root / "schema.graphql")
    assert config.env_file == str(root / ".env.dev")
    assert config.watch_paths == [str(root / "app"), str(Path(f"{tmp_path}/abs"))]
    assert config.pythonpath == [str(root), str(Path("/home/someone/lib"))]

    # Command line values stay relative to the current directory.
    config = load_project_config(overrides={"env_file": ".env", "watch_paths": ["src"]})
    assert config.env_file == ".env"
    assert config.watch_paths == ["src"]


def test_defaults_refer_to_the_configured_project(project, monkeypatch) -> None:
    nested = project.root / "nested"
    nested.mkdir()
    monkeypatch.chdir(nested)
    project.write_pyproject("[tool.sdl_bridge]\ntarget = 'app:schema'\n")
    config = load_project_config()
    assert config.watch_paths == [str(project.root.resolve())]
    assert config.resolved_source_id() == project.root.name
    # A pyproject.toml that does not configure sdl-bridge has no say in this.
    project.write_pyproject("[project]\nname = 'monorepo'\n")
    assert load_project_config().watch_paths == ["."]


def test_check_works_from_a_subdirectory(project, monkeypatch) -> None:
    target = project.write_module(BASIC_SCHEMA)
    (project.root / "schema.graphql").write_text(
        "type Query {\n  hello: String\n}\n", encoding="utf-8"
    )
    project.write_pyproject(
        f"""
        [tool.sdl_bridge]
        target = "{target}"
        adapter = "graphql_core"
        snapshot_path = "schema.graphql"
        pythonpath = ["."]
        """
    )
    nested = project.root / "nested"
    nested.mkdir()
    monkeypatch.chdir(nested)
    result = make_runner().invoke(cli, ["check"])
    assert result.exit_code == 0, result.stderr


def test_drift_message_shows_the_configured_snapshot_path(project) -> None:
    target = project.write_module(BASIC_SCHEMA)
    (project.root / "schema.graphql").write_text("type Query { old: Int }\n", encoding="utf-8")
    project.write_pyproject(
        f"""
        [tool.sdl_bridge]
        target = "{target}"
        snapshot_path = "schema.graphql"
        """
    )
    result = make_runner().invoke(cli, ["check"])
    assert result.exit_code == 2
    assert "--- schema.graphql\n" in result.stdout
    assert "drift detected against schema.graphql." in result.stderr


def test_cli_target_and_flags_override_config(project) -> None:
    runner = make_runner()
    target = project.write_module(BASIC_SCHEMA)
    project.write_pyproject(
        """
        [tool.sdl_bridge]
        target = "missing_module:schema"
        sort_schema = true
        """
    )

    result = runner.invoke(cli, ["export", target, "--no-sort"])

    assert result.exit_code == 0, result.stderr
    assert "hello: String" in result.stdout


def test_env_file_flag(project) -> None:
    runner = make_runner()
    variable = "SDL_BRIDGE_CLI_ENV_FIELD"
    target = project.write_module(
        """
        import os
        from graphql import build_schema
        field_name = os.environ["__VARIABLE__"]
        schema = build_schema(f"type Query {{ {field_name}: String }}")
        """.replace("__VARIABLE__", variable)
    )
    env_file = project.root / ".env"
    env_file.write_text(f"{variable}=fromCliEnv\n", encoding="utf-8")

    result = runner.invoke(cli, ["export", target, "--env-file", str(env_file)])

    assert result.exit_code == 0, result.stderr
    assert "fromCliEnv: String" in result.stdout


def test_export_write_failure_exits_1(project, monkeypatch) -> None:
    from sdl_bridge import cli as cli_module

    runner = make_runner()
    target = project.write_module(BASIC_SCHEMA)

    def boom(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(cli_module, "write_atomic", boom)
    result = runner.invoke(
        cli, ["export", target, "-o", str(project.root / "out.graphql")]
    )

    assert result.exit_code == 1
    assert "disk full" in result.stderr
