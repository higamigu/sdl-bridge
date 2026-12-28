from __future__ import annotations

import pytest

from sdl_bridge.consumer.config import load_consumer_config
from sdl_bridge.consumer.guard import run_check
from sdl_bridge.consumer.sync import sync_sources

SDL = b"type Query {\n  ping: String\n  other: Int\n}\n"


class Synced:
    def __init__(self, project, upstream, config):
        self.project = project
        self.upstream = upstream
        self.config = config
        self.snapshot = project.root / "schema/up.graphql"
        self.types = project.root / "src/gen/up_types.py"
        self.client = project.root / "app/client.py"


@pytest.fixture
def synced_project(consumer_project, fake_upstream):
    fake_upstream.sdl = SDL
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
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    config = load_consumer_config()
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated"
    return Synced(consumer_project, fake_upstream, config)


def codes(report):
    return [(d.code, d.severity) for d in report.diagnostics]


def test_clean_check_passes_offline(synced_project):
    report = run_check(synced_project.config, stale_policy="off")
    assert report.exit_code == 0 and report.diagnostics == []


def test_crlf_checkout_is_not_tampered(synced_project):
    for path in (synced_project.snapshot, synced_project.types):
        path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))
    report = run_check(synced_project.config, stale_policy="off")
    assert report.exit_code == 0 and report.diagnostics == []


def test_edited_generated_file_is_tampered(synced_project):
    synced_project.types.write_text("# edited\n", encoding="utf-8")
    report = run_check(synced_project.config, stale_policy="off")
    assert report.exit_code == 3
    [diag] = report.diagnostics
    assert diag.code == "TAMPERED_ARTIFACT"
    assert diag.source == "up" and diag.file == "src/gen/up_types.py"


def test_tamper_check_can_be_disabled(synced_project):
    synced_project.types.write_text("# edited\n", encoding="utf-8")
    report = run_check(synced_project.config, stale_policy="off", tamper_check=False)
    assert report.exit_code == 0


def test_deleted_artifact_is_missing(synced_project):
    synced_project.types.unlink()
    report = run_check(synced_project.config, stale_policy="off")
    assert report.exit_code == 3
    assert [d.code for d in report.diagnostics] == ["MISSING_ARTIFACT"]


def test_if_reachable_passes_when_server_down(synced_project):
    synced_project.upstream.stop()
    report = run_check(synced_project.config, stale_policy="if-reachable")
    assert report.exit_code == 0 and report.diagnostics == []


def test_if_reachable_drift_exits_2(synced_project):
    synced_project.upstream.sdl = SDL + b"\n# drift\n"
    report = run_check(synced_project.config, stale_policy="if-reachable")
    assert report.exit_code == 2
    assert codes(report) == [("STALE_SOURCE", "error")]
    assert report.diagnostics[0].hint == "Run: sdl-bridge consumer sync --source up"


def test_warn_drift_is_warning(synced_project):
    synced_project.upstream.sdl = SDL + b"\n# drift\n"
    report = run_check(synced_project.config, stale_policy="warn")
    assert report.exit_code == 0
    assert codes(report) == [("STALE_SOURCE", "warning")]


def test_stale_policy_off_makes_no_network_call(synced_project):
    before = len(synced_project.upstream.requests)
    run_check(synced_project.config, stale_policy="off")
    assert len(synced_project.upstream.requests) == before


def test_strict_unreachable_exits_4(synced_project):
    synced_project.upstream.stop()
    report = run_check(synced_project.config, stale_policy="strict")
    assert report.exit_code == 4
    assert codes(report) == [("SOURCE_UNREACHABLE", "error")]


def test_warn_unreachable_is_warning(synced_project):
    synced_project.upstream.stop()
    report = run_check(synced_project.config, stale_policy="warn")
    assert report.exit_code == 0
    assert codes(report) == [("SOURCE_UNREACHABLE", "warning")]


def test_strict_health_error_exits_4(synced_project):
    synced_project.upstream.health_status = "error"
    report = run_check(synced_project.config, stale_policy="strict")
    assert report.exit_code == 4
    assert ("SOURCE_HEALTH_ERROR", "error") in codes(report)


def test_artifacts_flag_detects_stale_codegen(synced_project):
    assert run_check(synced_project.config, stale_policy="off", artifacts=True).exit_code == 0
    synced_project.client.write_text('gql("query Ping { ping other }")\n', encoding="utf-8")
    report = run_check(synced_project.config, stale_policy="off", artifacts=True)
    assert report.exit_code == 3
    assert {d.code for d in report.diagnostics} == {"STALE_ARTIFACT"}
    assert "src/gen/up_types.py" in {d.file for d in report.diagnostics}
    assert run_check(synced_project.config, stale_policy="off").exit_code == 0


def test_artifacts_without_lock_entry_is_stale_artifact(synced_project):
    synced_project.config.lockfile.unlink()
    report = run_check(synced_project.config, stale_policy="off", artifacts=True)
    assert report.exit_code == 3
    assert codes(report) == [("STALE_ARTIFACT", "error")]


def test_invalid_operation_exit_1_beats_stale(synced_project):
    synced_project.client.write_text('gql("query Bad { nope }")\n', encoding="utf-8")
    synced_project.upstream.sdl = SDL + b"\n# drift\n"
    report = run_check(synced_project.config, stale_policy="if-reachable")
    assert report.exit_code == 1
    assert {d.code for d in report.diagnostics} == {"INVALID_OPERATION", "STALE_SOURCE"}


def test_invalid_lockfile_is_one_global_diagnostic(synced_project):
    synced_project.config.lockfile.write_text("{not json", encoding="utf-8")
    report = run_check(synced_project.config, stale_policy="strict")
    assert report.exit_code == 5
    [diag] = report.diagnostics
    assert diag.code == "LOCKFILE_INVALID" and diag.source is None


def test_no_lock_entry_stale_check(synced_project):
    synced_project.config.lockfile.unlink()
    report = run_check(synced_project.config, stale_policy="strict")
    assert report.exit_code == 2
    assert codes(report) == [("STALE_SOURCE", "error")]


@pytest.mark.parametrize(
    ("policy", "severity", "exit_code"),
    [("strict", "error", 2), ("if-reachable", "error", 2), ("warn", "warning", 0)],
)
def test_missing_lock_entry_is_reported_like_drift(synced_project, policy, severity, exit_code):
    synced_project.config.lockfile.unlink()
    report = run_check(synced_project.config, stale_policy=policy)
    assert codes(report) == [("STALE_SOURCE", severity)]
    assert report.exit_code == exit_code


def test_missing_lock_entry_only_warns_while_the_source_serves_no_sdl(synced_project):
    # `sync` could not create the entry now, so do not block under if-reachable.
    synced_project.config.lockfile.unlink()
    synced_project.upstream.health_status = "error"
    synced_project.upstream.schema_status = 503
    report = run_check(synced_project.config, stale_policy="if-reachable")
    assert ("STALE_SOURCE", "warning") in codes(report)
    assert report.exit_code == 0


def test_unset_header_variable_is_config_error(consumer_project, fake_upstream):
    fake_upstream.sdl = SDL
    consumer_project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.up]
        source = {{ type = "http", url = "{fake_upstream.url}", headers = {{ Authorization = "Bearer ${{TOKEN}}" }} }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.up.outputs]
        sdl = {{ path = "schema/up.graphql" }}
        """
    )
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    consumer_project.write("schema/up.graphql", SDL.decode())
    config = load_consumer_config()
    report = run_check(config, stale_policy="strict", environ={})
    assert report.exit_code == 5
    assert ("CONFIG_ERROR", "error") in codes(report)
    assert "TOKEN" in [d for d in report.diagnostics if d.code == "CONFIG_ERROR"][0].message


def test_unrelated_python_edit_keeps_artifacts_check_green(synced_project):
    synced_project.client.write_text(
        '# an unrelated comment\ngql("query Ping { ping }")\n', encoding="utf-8"
    )
    report = run_check(synced_project.config, stale_policy="off", artifacts=True)
    assert report.exit_code == 0 and report.diagnostics == []


@pytest.fixture
def sdl_only_project(consumer_project, fake_upstream):
    fake_upstream.sdl = SDL
    consumer_project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.up]
        source = {{ type = "http", url = "{fake_upstream.url}" }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.up.outputs]
        sdl = {{ path = "schema/up.graphql" }}
        """
    )
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    return consumer_project


def test_sdl_only_source_with_lock_entry_has_no_stale_artifact(sdl_only_project):
    config = load_consumer_config()
    sync_sources(config, environ={})
    report = run_check(config, stale_policy="off", artifacts=True)
    assert report.exit_code == 0 and report.diagnostics == []


def test_sdl_only_source_without_lock_entry_has_no_stale_artifact(sdl_only_project):
    config = load_consumer_config()
    sync_sources(config, environ={})
    config.lockfile.unlink()
    report = run_check(config, stale_policy="off", artifacts=True)
    assert "STALE_ARTIFACT" not in {d.code for d in report.diagnostics}


def test_validation_errors_skip_artifact_check(synced_project):
    synced_project.client.write_text('gql("query Bad { nope }")\n', encoding="utf-8")
    synced_project.config.lockfile.unlink()
    report = run_check(synced_project.config, stale_policy="off", artifacts=True)
    assert report.exit_code == 1
    assert {d.code for d in report.diagnostics} == {"INVALID_OPERATION"}


def test_edited_generated_file_is_stale_artifact(synced_project):
    synced_project.types.write_text("# edited\n", encoding="utf-8")
    report = run_check(
        synced_project.config, stale_policy="off", artifacts=True, tamper_check=False
    )
    [diag] = report.diagnostics
    assert diag.code == "STALE_ARTIFACT" and diag.file == "src/gen/up_types.py"
    assert diag.message.startswith("Generated artifact is stale: src/gen/up_types.py (")
    assert "does not match generated content" in diag.message


def test_lockfile_artifact_hash_mismatch_is_stale_artifact(synced_project):
    import json

    lock = json.loads(synced_project.config.lockfile.read_text(encoding="utf-8"))
    lock["sources"]["up"]["artifacts"]["src/gen/up_types.py"] = "0" * 64
    synced_project.config.lockfile.write_text(json.dumps(lock), encoding="utf-8")
    report = run_check(
        synced_project.config, stale_policy="off", artifacts=True, tamper_check=False
    )
    [diag] = report.diagnostics
    assert diag.code == "STALE_ARTIFACT"
    assert "lockfile" in diag.message and "does not match generated content" in diag.message


def test_artifact_codegen_failure_is_runtime_error(synced_project, monkeypatch):
    from sdl_bridge.consumer import guard
    from sdl_bridge.errors import CodegenError

    def boom(*args, **kwargs):
        raise CodegenError("boom")

    monkeypatch.setattr(guard, "render_artifacts", boom)
    report = run_check(synced_project.config, stale_policy="off", artifacts=True)
    [diag] = report.diagnostics
    assert diag.code == "RUNTIME_ERROR"
    assert diag.message.startswith('Failed to generate codegen artifacts for source "up"')


def test_unreadable_generated_artifact_is_per_file_runtime_error(synced_project):
    synced_project.types.unlink()
    synced_project.types.mkdir()  # a directory where the file should be -> OSError
    report = run_check(
        synced_project.config, stale_policy="off", artifacts=True, tamper_check=False
    )
    [diag] = report.diagnostics
    assert diag.code == "RUNTIME_ERROR" and diag.severity == "error"
    assert diag.source == "up" and diag.file == "src/gen/up_types.py"
    assert diag.message.startswith(
        "Failed to read generated artifact src/gen/up_types.py: "
    )


def test_unreadable_artifact_does_not_abort_remaining_files(synced_project, monkeypatch):
    from sdl_bridge.consumer import guard
    from sdl_bridge.consumer.sync import RenderResult

    root = synced_project.project.root
    other = root / "src/gen/other_types.py"
    other.parent.mkdir(parents=True, exist_ok=True)
    other.write_text("# edited\n", encoding="utf-8")
    synced_project.types.unlink()
    synced_project.types.mkdir()
    monkeypatch.setattr(
        guard,
        "render_artifacts",
        lambda *a, **k: RenderResult(
            {synced_project.types: b"x", other: b"y"}, []
        ),
    )
    report = run_check(
        synced_project.config, stale_policy="off", artifacts=True, tamper_check=False
    )
    by_file = {d.file: d.code for d in report.diagnostics}
    assert by_file == {
        "src/gen/up_types.py": "RUNTIME_ERROR",
        "src/gen/other_types.py": "STALE_ARTIFACT",
    }


TWO_SOURCES = """
    [tool.sdl_bridge.sources.bad]
    source = {{ type = "http", url = "{url}" }}
    documents = ["app/**/*.py"]
    [tool.sdl_bridge.sources.bad.outputs]
    sdl = {{ path = "schema/bad.graphql" }}
    [tool.sdl_bridge.sources.good]
    source = {{ type = "http", url = "{url}" }}
    documents = ["app/**/*.py"]
    [tool.sdl_bridge.sources.good.outputs]
    sdl = {{ path = "schema/good.graphql" }}
"""


@pytest.fixture
def two_source_config(consumer_project, fake_upstream):
    fake_upstream.sdl = SDL
    consumer_project.write_pyproject(TWO_SOURCES.format(url=fake_upstream.url))
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    config = load_consumer_config()
    assert [o.status for o in sync_sources(config, environ={})] == ["updated", "updated"]
    return config


def test_runtime_error_in_one_source_does_not_stop_others(two_source_config, monkeypatch):
    from sdl_bridge.consumer import guard

    real = guard.validate_source

    def flaky(config, source):
        if source.name == "bad":
            raise RuntimeError("kaboom")
        return real(config, source)

    monkeypatch.setattr(guard, "validate_source", flaky)
    good = two_source_config.config_dir / "schema/good.graphql"
    good.write_bytes(good.read_bytes() + b"# edited\n")
    report = run_check(two_source_config, stale_policy="off")
    by_source = {(d.source, d.code) for d in report.diagnostics}
    assert by_source == {("bad", "RUNTIME_ERROR"), ("good", "TAMPERED_ARTIFACT")}
    [runtime] = [d for d in report.diagnostics if d.code == "RUNTIME_ERROR"]
    assert runtime.message == "RuntimeError: kaboom"


def test_names_selects_only_named_sources(two_source_config):
    for name in ("bad", "good"):
        path = two_source_config.config_dir / f"schema/{name}.graphql"
        path.write_bytes(path.read_bytes() + b"# x\n")
    report = run_check(two_source_config, names=["good"], stale_policy="off")
    assert {d.source for d in report.diagnostics} == {"good"}
    assert set(report.sources) == {"good"}


def test_health_initializing_is_source_health_error(synced_project):
    synced_project.upstream.health_status = "initializing"
    strict = run_check(synced_project.config, stale_policy="strict")
    [diag] = [d for d in strict.diagnostics if d.code == "SOURCE_HEALTH_ERROR"]
    assert diag.severity == "error" and "initializing" in diag.message
    assert strict.exit_code == 4
    warn = run_check(synced_project.config, stale_policy="warn")
    assert codes(warn) == [("SOURCE_HEALTH_ERROR", "warning")]
    assert warn.exit_code == 0


def test_health_hash_drift_reports_a_single_stale_source(synced_project):
    synced_project.upstream.sdl = SDL + b"\n# drift\n"
    report = run_check(synced_project.config, stale_policy="strict")
    stale = [d for d in report.diagnostics if d.code == "STALE_SOURCE"]
    assert len(stale) == 1 and "health hash" in stale[0].message


def test_ci_flag_probes_the_ci_source(consumer_project, fake_upstream, tmp_path):
    import json

    fake_upstream.sdl = SDL
    ci_sdl = tmp_path / "ci.graphql"
    ci_sdl.write_bytes(SDL + b"\n# ci drift\n")
    consumer_project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.up]
        source = {{ type = "http", url = "{fake_upstream.url}" }}
        ci_source = {{ type = "file", path = {json.dumps(str(ci_sdl))} }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.up.outputs]
        sdl = {{ path = "schema/up.graphql" }}
        """
    )
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    config = load_consumer_config()
    sync_sources(config, environ={})
    assert run_check(config, stale_policy="strict").diagnostics == []
    report = run_check(config, stale_policy="strict", ci=True)
    assert codes(report) == [("STALE_SOURCE", "error")]


def test_recorded_artifacts_that_are_no_longer_generated_are_stale(consumer_project):
    consumer_project.write("up.graphql", SDL.decode())
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')

    def configure(*outputs: str):
        consumer_project.write_pyproject(
            "[tool.sdl_bridge.sources.up]\n"
            'source = { type = "file", path = "up.graphql" }\n'
            'documents = ["app/**/*.py"]\n'
            "[tool.sdl_bridge.sources.up.outputs]\n"
            'sdl = { path = "schema/up.graphql" }\n' + "\n".join(outputs)
        )
        return load_consumer_config()

    def orphans(config):
        report = run_check(config, stale_policy="off", artifacts=True)
        assert {(d.code, d.severity) for d in report.diagnostics} <= {("STALE_ARTIFACT", "error")}
        return [d.file for d in report.diagnostics], report.exit_code

    custom = 'custom = { command = "echo x > hook.txt", outputs = ["./hook.txt"] }'
    full = configure('codegen = { path = "gen/old.py" }', custom)
    sync_sources(full, environ={})
    assert orphans(full) == ([], 0)

    assert orphans(configure(custom)) == (["gen/old.py"], 3)
    assert orphans(configure()) == (["gen/old.py", "hook.txt"], 3)
    moved = configure('codegen = { path = "gen/new.py" }', custom)
    assert orphans(moved) == (["gen/new.py", "gen/old.py"], 3)

    # The hint works: sync drops the old entry.
    sync_sources(moved, environ={})
    assert orphans(moved) == ([], 0)
