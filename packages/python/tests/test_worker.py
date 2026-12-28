from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from sdl_bridge.worker import execute_worker, parse_env_file

SRC = Path(__file__).resolve().parents[1] / "src"

BASIC_SCHEMA = """
from graphql import build_schema
schema = build_schema("type Query { hello: String }")
"""


def _run_worker(project, target: str, *extra: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    existing = env.get("PYTHONPATH")
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + existing if existing else "")
    return subprocess.run(
        [sys.executable, "-m", "sdl_bridge.worker", "--target", target, *extra],
        cwd=project.root,
        capture_output=True,
        text=True,
        timeout=30,
        env=env,
        check=False,
    )


def test_execute_worker_success_envelope(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    result = execute_worker(target)

    assert result.ok is True
    assert result.sdl is not None
    assert result.sdl.endswith("\n")
    assert result.hash is not None and len(result.hash) == 64
    assert result.sdl_bytes == len(result.sdl.encode("utf-8"))
    assert result.adapter == "graphql_core"
    assert result.adapter_version
    assert result.error is None


def test_worker_process_writes_exactly_one_json_line_to_stdout(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    completed = _run_worker(project, target)

    assert completed.returncode == 0
    lines = [line for line in completed.stdout.splitlines() if line.strip()]
    assert len(lines) == 1
    envelope = json.loads(lines[0])
    assert envelope["ok"] is True
    assert envelope["adapter"] == "graphql_core"
    assert envelope["sdl"].endswith("\n")


def test_user_print_output_does_not_corrupt_ipc(project) -> None:
    target = project.write_module(
        """
        from graphql import build_schema

        print("NOISE-FROM-USER-IMPORT")
        schema = build_schema("type Query { hello: String }")
        """
    )

    completed = _run_worker(project, target)

    assert completed.returncode == 0
    envelope = json.loads(completed.stdout.strip())
    assert envelope["ok"] is True
    assert "NOISE-FROM-USER-IMPORT" in completed.stderr
    assert "NOISE-FROM-USER-IMPORT" not in completed.stdout


def test_worker_returns_structured_syntax_error(project) -> None:
    target = project.write_module(
        """
        def broken(:
            pass
        """
    )

    result = execute_worker(target)

    assert result.ok is False
    assert result.error is not None
    assert result.error.type == "SyntaxError"
    assert result.error.traceback


def test_worker_returns_structured_import_error(project) -> None:
    result = execute_worker("module_that_does_not_exist_anywhere:schema")

    assert result.ok is False
    assert result.error is not None
    assert result.error.type == "ConfigError"
    assert "module_that_does_not_exist_anywhere" in result.error.message


def test_worker_supports_zero_argument_factory(project) -> None:
    target = project.write_module(
        """
        from graphql import build_schema

        def create_schema():
            return build_schema("type Query { fromFactory: String }")
        """,
        attribute="create_schema",
    )

    result = execute_worker(target)

    assert result.ok is True
    assert "fromFactory: String" in (result.sdl or "")


def test_worker_rejects_invalid_schema(project) -> None:
    target = project.write_module(
        """
        import graphql
        schema = graphql.GraphQLSchema()
        """
    )

    result = execute_worker(target)

    assert result.ok is False
    assert result.error is not None
    assert result.error.type == "UnsupportedSchemaError"
    assert "Query root type" in result.error.message


def test_worker_honors_no_sort(project) -> None:
    target = project.write_module(
        """
        from graphql import build_schema
        schema = build_schema("type Query { zebra: Int alpha: String }")
        """
    )

    sorted_result = execute_worker(target, sort_schema=True)
    original_result = execute_worker(target, sort_schema=False)

    assert sorted_result.ok and original_result.ok
    assert (sorted_result.sdl or "").index("alpha") < (sorted_result.sdl or "").index(
        "zebra"
    )
    assert (original_result.sdl or "").index("zebra") < (
        original_result.sdl or ""
    ).index("alpha")


def test_worker_loads_env_file_without_overriding_parent(
    project, monkeypatch: pytest.MonkeyPatch
) -> None:
    variable = "SDL_BRIDGE_DYNAMIC_FIELD"
    monkeypatch.setenv(variable, "fromParent")
    env_file = project.root / ".env.worker"
    env_file.write_text(f"{variable}=fromFile\n", encoding="utf-8")
    target = project.write_module(
        """
        import os
        from graphql import build_schema
        field_name = os.environ["__VARIABLE__"]
        schema = build_schema(f"type Query {{ {field_name}: String }}")
        """.replace("__VARIABLE__", variable)
    )

    result = execute_worker(target, env_file=env_file)

    assert result.ok is True
    assert "fromParent: String" in (result.sdl or "")


def test_worker_loads_env_file_when_parent_does_not_define_variable(project) -> None:
    variable = "SDL_BRIDGE_ENV_ONLY_FIELD"
    env_file = project.root / ".env.worker"
    env_file.write_text(f"{variable}=fromFile\n", encoding="utf-8")
    target = project.write_module(
        """
        import os
        from graphql import build_schema
        field_name = os.environ["__VARIABLE__"]
        schema = build_schema(f"type Query {{ {field_name}: String }}")
        """.replace("__VARIABLE__", variable)
    )

    result = execute_worker(target, env_file=env_file)

    assert result.ok is True
    assert "fromFile: String" in (result.sdl or "")


def test_parse_env_file_handles_comments_quotes_and_export(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(
        """
        # comment
        PLAIN=value
        export EXPORTED=value2
        QUOTED="quoted value"
        SINGLE='single value'
        IGNORED_LINE
        """,
        encoding="utf-8",
    )

    values = parse_env_file(env_file)

    assert values == {
        "PLAIN": "value",
        "EXPORTED": "value2",
        "QUOTED": "quoted value",
        "SINGLE": "single value",
    }


def test_parse_env_file_missing_file_raises(tmp_path: Path) -> None:
    from sdl_bridge.errors import ConfigError

    with pytest.raises(ConfigError):
        parse_env_file(tmp_path / "missing.env")


def test_worker_timeout(project) -> None:
    target = project.write_module(
        """
        import time
        time.sleep(10)
        """
    )

    result = execute_worker(target, timeout=0.3)

    assert result.ok is False
    assert result.error is not None
    assert result.error.type == "TimeoutError"
    assert "timed out" in result.error.message.lower()


def test_worker_explicit_adapter(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    result = execute_worker(target, adapter="graphql_core")

    assert result.ok is True
    assert result.adapter == "graphql_core"


def test_worker_explicit_missing_adapter_returns_error(project) -> None:
    target = project.write_module(BASIC_SCHEMA)

    result = execute_worker(target, adapter="nope")

    assert result.ok is False
    assert result.error is not None
    assert result.error.type == "AdapterNotFoundError"
    assert "graphql_core" in result.error.message


def test_worker_strawberry_adapter(project) -> None:
    pytest.importorskip("strawberry")
    target = project.write_module(
        """
        import strawberry

        @strawberry.type
        class Query:
            hello: str = "world"

        schema = strawberry.Schema(query=Query)
        """
    )

    result = execute_worker(target, adapter="strawberry")

    assert result.ok is True
    assert result.adapter == "strawberry"
    assert result.adapter_version
    assert "hello: String" in (result.sdl or "")


SHADOWS = ("graphql", "sdl_bridge", "json", "argparse", "watchfiles")


def write_shadows(directory: Path) -> None:
    """Packages of the user that have the names of the worker's own imports."""
    for name in SHADOWS:
        (directory / name).mkdir(parents=True)
        (directory / name / "__init__.py").write_text("SHADOW = True\n", encoding="utf-8")


def test_worker_dependencies_are_not_shadowed_by_the_current_directory(project) -> None:
    target = project.write_module(BASIC_SCHEMA)
    write_shadows(project.root)
    result = execute_worker(target, cwd=project.root)
    assert result.ok, result.error


def test_worker_dependencies_are_not_shadowed_by_pythonpath(project, tmp_path) -> None:
    source = tmp_path / "src"
    write_shadows(source)
    (source / "only_in_src.py").write_text(BASIC_SCHEMA, encoding="utf-8")
    result = execute_worker("only_in_src:schema", pythonpath=[str(source)], cwd=project.root)
    assert result.ok, result.error


def test_worker_import_order_for_user_code(project, tmp_path) -> None:
    """pythonpath comes first, then the current directory, then installed packages."""
    source = tmp_path / "src"
    source.mkdir()
    cwd = tmp_path / "cwd"
    cwd.mkdir()
    (source / "both.py").write_text("WHERE = 'pythonpath'\n", encoding="utf-8")
    (cwd / "both.py").write_text("WHERE = 'cwd'\n", encoding="utf-8")
    (cwd / "strawberry_like.py").write_text("WHERE = 'cwd'\n", encoding="utf-8")
    (cwd / "main.py").write_text(
        "import os, sys\n"
        "import both, strawberry_like\n"
        "from graphql import build_schema\n"
        "assert (both.WHERE, strawberry_like.WHERE) == ('pythonpath', 'cwd')\n"
        "assert sys.path[1] == os.getcwd(), sys.path\n"
        "schema = build_schema('type Query { a: Int }')\n",
        encoding="utf-8",
    )
    result = execute_worker("main:schema", pythonpath=[str(source)], cwd=cwd)
    assert result.ok, result.error


def test_worker_resolves_pythonpath_against_the_callers_directory(project, monkeypatch) -> None:
    target = project.write_module(BASIC_SCHEMA)
    elsewhere = project.root / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.setenv("PYTHONPATH", "")
    result = execute_worker(target, pythonpath=["."], cwd=elsewhere)
    assert result.ok, result.error


def test_worker_that_dies_reports_its_last_words(project) -> None:
    target = project.write_module(
        """
        import os, sys
        print("first", file=sys.stderr)
        print("fatal: no license\\n", file=sys.stderr, flush=True)
        os._exit(7)
        """
    )
    result = execute_worker(target)
    assert result.error is not None
    assert result.error.type == "WorkerProtocolError"
    assert result.error.message == (
        "Worker exited with code 7 without a JSON envelope. "
        "Last line of its error output: fatal: no license"
    )
    assert "first" in result.error.traceback


def test_worker_that_dies_silently_has_a_short_message(project) -> None:
    target = project.write_module("import os\nos._exit(7)\n")
    result = execute_worker(target)
    assert result.error is not None
    assert result.error.message == "Worker exited with code 7 without a JSON envelope."
