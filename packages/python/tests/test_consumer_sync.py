from __future__ import annotations

import json
import sys

import pytest

from sdl_bridge.consumer.config import load_consumer_config
from sdl_bridge.consumer.guard import run_check
from sdl_bridge.consumer.lockfile import hash_artifact, hash_bytes, read_lockfile
from sdl_bridge.consumer.sync import render_artifacts, sync_sources
from sdl_bridge.errors import ConfigError

SDL = b"type Query {\n  ping: String\n  other: Int\n}\n"


def pyproject(upstream_url, *, outputs=None, extra="", headers=""):
    outputs = outputs or (
        'sdl = { path = "schema/up.graphql" }\n'
        'codegen = { path = "src/gen/up_types.py" }\n'
    )
    return f"""
        [tool.sdl_bridge.sources.up]
        source = {{ type = "http", url = "{upstream_url}"{headers} }}
        documents = ["app/**/*.py"]
        {extra}
        [tool.sdl_bridge.sources.up.outputs]
        {outputs}
    """


def setup(project, upstream, **kwargs):
    upstream.sdl = SDL
    project.write_pyproject(pyproject(upstream.url, **kwargs))
    project.write("app/client.py", 'gql("query Ping { ping }")\n')
    return load_consumer_config()


def test_custom_hook_uses_shell_and_receives_context_environment(
    consumer_project, fake_upstream, monkeypatch
):
    import json

    config = setup(
        consumer_project,
        fake_upstream,
        outputs=(
            'sdl = { path = "schema/up schema.graphql" }\n'
            "custom = { command = "
            + json.dumps(
                'printf "%s\\n" "$SDL_BRIDGE_SOURCE" "$SDL_BRIDGE_SDL_PATH" '
                '"$SDL_BRIDGE_HASH" "$SDL_BRIDGE_TEST_INHERITED" > hook.txt'
            )
            + ', outputs = ["hook.txt"] }\n'
        ),
    )
    monkeypatch.setenv("SDL_BRIDGE_TEST_INHERITED", "preserved")

    [outcome] = sync_sources(config, environ={})

    assert outcome.status == "updated", outcome.message
    assert (consumer_project.root / "hook.txt").read_text().splitlines() == [
        "up",
        str(consumer_project.root / "schema/up schema.graphql"),
        hash_bytes(SDL),
        "preserved",
    ]


def test_sync_writes_snapshot_types_and_lockfile(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated" and outcome.source == "up"
    snapshot = consumer_project.root / "schema/up.graphql"
    types = consumer_project.root / "src/gen/up_types.py"
    assert snapshot.read_bytes() == SDL
    assert "PingResult" in types.read_text(encoding="utf-8")
    entry = read_lockfile(config.lockfile)["up"]
    assert entry.sdl_hash == hash_bytes(SDL)
    assert entry.sdl_path == "schema/up.graphql"
    assert entry.artifacts == {
        "schema/up.graphql": hash_artifact(SDL),
        "src/gen/up_types.py": hash_artifact(types.read_bytes()),
    }
    assert entry.inputs_hash is not None
    assert entry.updated_at.endswith("Z") and len(entry.updated_at) == 24


def test_second_sync_is_unchanged_and_sends_if_none_match(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    lock_before = config.lockfile.read_bytes()
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "unchanged"
    assert config.lockfile.read_bytes() == lock_before
    last = [r for r in fake_upstream.requests if r["path"] == "/v1/schema.graphql"][-1]
    assert last["headers"]["if-none-match"] == f'"sha256-{hash_bytes(SDL)}"'


def test_force_rewrites(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    before = read_lockfile(config.lockfile)["up"]
    [outcome] = sync_sources(config, force=True, environ={})
    assert outcome.status == "updated"
    after = read_lockfile(config.lockfile)["up"]
    assert after.inputs_hash == before.inputs_hash
    last = [r for r in fake_upstream.requests if r["path"] == "/v1/schema.graphql"][-1]
    assert "if-none-match" not in last["headers"]


def test_document_change_regenerates_even_on_304(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    consumer_project.write("app/client.py", 'gql("query Other { other }")\n')
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated"
    text = (consumer_project.root / "src/gen/up_types.py").read_text(encoding="utf-8")
    assert "OtherResult" in text and "PingResult" not in text


def test_tampered_artifact_is_rewritten(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    types = consumer_project.root / "src/gen/up_types.py"
    good = types.read_bytes()
    types.write_text("# edited\n", encoding="utf-8")
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated" and types.read_bytes() == good


def test_missing_snapshot_on_304_refetches(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    snapshot = consumer_project.root / "schema/up.graphql"
    snapshot.unlink()
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated" and snapshot.read_bytes() == SDL


def test_503_fails_source_and_leaves_files_untouched(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    files = [
        consumer_project.root / "schema/up.graphql",
        consumer_project.root / "src/gen/up_types.py",
        config.lockfile,
    ]
    before = [f.read_bytes() for f in files]
    fake_upstream.schema_status = 503
    [outcome] = sync_sources(config, force=True, environ={})
    assert outcome.status == "failed" and outcome.message
    assert [f.read_bytes() for f in files] == before


def test_invalid_operation_fails_codegen_and_skips_lockfile(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    consumer_project.write("app/client.py", 'gql("query Bad { nope }")\n')
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "failed"
    assert "app/client.py:1" in outcome.message and "nope" in outcome.message
    assert not config.lockfile.exists()
    assert not (consumer_project.root / "src/gen/up_types.py").exists()


def test_render_artifacts_raises_on_invalid_documents(consumer_project, fake_upstream):
    from sdl_bridge.errors import CodegenError

    config = setup(consumer_project, fake_upstream)
    consumer_project.write("app/client.py", 'gql("query Bad { nope }")\n')
    with pytest.raises(CodegenError) as excinfo:
        render_artifacts(config, config.sources["up"], SDL)
    message = str(excinfo.value)
    assert "Cannot generate types: 1 invalid document(s)" in message
    assert "app/client.py:1" in message and "nope" in message


def test_render_artifacts_empty_without_codegen(consumer_project, fake_upstream):
    config = setup(
        consumer_project, fake_upstream, outputs='sdl = { path = "schema/up.graphql" }'
    )
    assert render_artifacts(config, config.sources["up"], SDL).files == {}


def test_custom_command_runs_and_outputs_tracked(consumer_project, fake_upstream):
    script = (
        "import pathlib; pathlib.Path('out.txt').write_text('done', encoding='utf-8')"
    )
    command = json.dumps(f"{sys.executable} -c \"{script}\"")
    config = setup(
        consumer_project,
        fake_upstream,
        outputs=(
            'sdl = { path = "schema/up.graphql" }\n'
            f'custom = {{ command = {command}, outputs = ["out.txt"] }}'
        ),
    )
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated", outcome.message
    entry = read_lockfile(config.lockfile)["up"]
    assert entry.artifacts["out.txt"] == hash_artifact(b"done")
    [again] = sync_sources(config, environ={})
    assert again.status == "unchanged"


def test_failing_custom_command_is_failed_outcome(consumer_project, fake_upstream):
    command = json.dumps(f'{sys.executable} -c "raise SystemExit(3)"')
    config = setup(
        consumer_project,
        fake_upstream,
        outputs=(
            'sdl = { path = "schema/up.graphql" }\n'
            f'custom = {{ command = {command}, outputs = [] }}'
        ),
    )
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "failed" and "3" in outcome.message
    assert not config.lockfile.exists()


def test_unset_header_variable_raises_config_error(consumer_project, fake_upstream):
    config = setup(
        consumer_project,
        fake_upstream,
        headers=', headers = { Authorization = "Bearer ${UPSTREAM_TOKEN}" }',
    )
    with pytest.raises(ConfigError, match="UPSTREAM_TOKEN"):
        sync_sources(config, environ={})


def test_header_variable_is_sent_when_set(consumer_project, fake_upstream):
    config = setup(
        consumer_project,
        fake_upstream,
        headers=', headers = { Authorization = "Bearer ${UPSTREAM_TOKEN}" }',
    )
    [outcome] = sync_sources(config, environ={"UPSTREAM_TOKEN": "s3"})
    assert outcome.status == "updated"
    assert fake_upstream.requests[-1]["headers"]["authorization"] == "Bearer s3"


def test_ci_flag_uses_ci_source(consumer_project, fake_upstream, tmp_path):
    ci_sdl = tmp_path / "ci.graphql"
    ci_sdl.write_bytes(b"type Query {\n  ping: String\n}\n")
    config = setup(
        consumer_project,
        fake_upstream,
        extra=f'ci_source = {{ type = "file", path = {json.dumps(str(ci_sdl))} }}',
    )
    [outcome] = sync_sources(config, ci=True, environ={})
    assert outcome.status == "updated"
    assert (consumer_project.root / "schema/up.graphql").read_bytes() == ci_sdl.read_bytes()
    assert fake_upstream.requests == []


def test_cache_snapshot_when_no_sdl_output(consumer_project, fake_upstream):
    config = setup(
        consumer_project, fake_upstream, outputs='codegen = { path = "src/gen/up_types.py" }'
    )
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated"
    cache = consumer_project.root / ".sdl-bridge/cache/up.schema.graphql"
    assert cache.read_bytes() == SDL
    entry = read_lockfile(config.lockfile)["up"]
    assert entry.sdl_path == ".sdl-bridge/cache/up.schema.graphql"
    assert list(entry.artifacts) == ["src/gen/up_types.py"]
    [again] = sync_sources(config, environ={})
    assert again.status == "unchanged"


def test_failure_does_not_stop_other_sources(consumer_project, fake_upstream):
    fake_upstream.sdl = SDL
    consumer_project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.bad]
        source = {{ type = "file", path = "missing.graphql" }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.bad.outputs]
        sdl = {{ path = "schema/bad.graphql" }}
        [tool.sdl_bridge.sources.good]
        source = {{ type = "http", url = "{fake_upstream.url}" }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.good.outputs]
        sdl = {{ path = "schema/good.graphql" }}
        """
    )
    config = load_consumer_config()
    outcomes = sync_sources(config, environ={})
    assert [(o.source, o.status) for o in outcomes] == [("bad", "failed"), ("good", "updated")]
    assert [o.source for o in sync_sources(config, names=["good"], environ={})] == ["good"]


def test_crlf_checkout_is_unchanged(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    snapshot = consumer_project.root / "schema/up.graphql"
    crlf = SDL.replace(b"\n", b"\r\n")
    snapshot.write_bytes(crlf)
    lock_before = config.lockfile.read_bytes()
    fake_upstream.requests.clear()
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "unchanged"
    assert snapshot.read_bytes() == crlf
    assert config.lockfile.read_bytes() == lock_before
    # The 304 is trusted: no second, unconditional download.
    assert len(fake_upstream.requests) == 1


@pytest.fixture(params=["file", "command"])
def local_source(request, consumer_project):
    """A source that reads ``up.graphql`` from the repository."""
    source = {
        "file": 'type = "file", path = "up.graphql"',
        "command": 'type = "command", cmd = "cat up.graphql"',
    }[request.param]
    consumer_project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.up]
        source = {{ {source} }}
        documents = ["app/**/*.py"]
        outputs = {{ sdl = {{ path = "schema/up.graphql" }} }}
        """
    )
    return consumer_project.root / "up.graphql"


CRLF_SDL = SDL.replace(b"\n", b"\r\n")


def check_codes(config) -> list[str]:
    return [d.code for d in run_check(config, environ={}).diagnostics]


def test_crlf_checkout_of_a_local_source_is_not_drift(local_source):
    config = load_consumer_config()
    local_source.write_bytes(SDL)
    sync_sources(config, environ={})
    lock_before = config.lockfile.read_bytes()

    local_source.write_bytes(CRLF_SDL)
    (config.config_dir / "schema/up.graphql").write_bytes(CRLF_SDL)
    assert check_codes(config) == []
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "unchanged"
    assert config.lockfile.read_bytes() == lock_before

    local_source.write_bytes(CRLF_SDL + b"# changed\r\n")
    assert check_codes(config) == ["STALE_SOURCE"]


def test_hash_of_a_local_source_does_not_depend_on_the_checkout(local_source):
    config = load_consumer_config()
    local_source.write_bytes(CRLF_SDL)
    sync_sources(config, environ={})
    assert read_lockfile(config.lockfile)["up"].sdl_hash == hash_bytes(SDL)
    assert (config.config_dir / "schema/up.graphql").read_bytes() == SDL


def test_check_accepts_a_lockfile_with_the_hash_of_the_crlf_bytes(local_source):
    config = load_consumer_config()
    local_source.write_bytes(CRLF_SDL)
    sync_sources(config, environ={})
    lock = config.lockfile.read_text(encoding="utf-8")
    config.lockfile.write_text(
        lock.replace(f'"sdlHash": "{hash_bytes(SDL)}"', f'"sdlHash": "{hash_bytes(CRLF_SDL)}"'),
        encoding="utf-8",
    )
    assert read_lockfile(config.lockfile)["up"].sdl_hash == hash_bytes(CRLF_SDL)
    assert check_codes(config) == []


def test_upstream_serving_crlf_is_unchanged_on_second_sync(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    fake_upstream.sdl = SDL.replace(b"\n", b"\r\n")
    sync_sources(config, environ={})
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "unchanged"


def test_modified_snapshot_on_304_is_restored(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    snapshot = consumer_project.root / "schema/up.graphql"
    snapshot.write_bytes(SDL + b"# x\n")
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated"
    assert snapshot.read_bytes() == SDL
    assert read_lockfile(config.lockfile)["up"].sdl_hash == hash_bytes(SDL)
    [again] = sync_sources(config, environ={})
    assert again.status == "unchanged"


def test_sync_snapshot_outside_project_uses_relative_lockfile_path(
    consumer_project, fake_upstream
):
    root = consumer_project.root / "proj"
    root.mkdir()
    import os

    os.chdir(root)
    fake_upstream.sdl = SDL
    (root / "pyproject.toml").write_text(
        pyproject(
            fake_upstream.url, outputs='sdl = { path = "../shared-up.graphql" }\n'
        ),
        encoding="utf-8",
    )
    (root / "app").mkdir()
    (root / "app" / "client.py").write_text('gql("query Ping { ping }")\n', encoding="utf-8")
    config = load_consumer_config()
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated", outcome.message
    assert (consumer_project.root / "shared-up.graphql").read_bytes() == SDL
    entry = read_lockfile(config.lockfile)["up"]
    assert entry.sdl_path == "../shared-up.graphql"
    assert "../shared-up.graphql" in entry.artifacts
    from sdl_bridge.consumer.guard import run_check

    assert run_check(config, stale_policy="off").exit_code == 0
    [again] = sync_sources(config, environ={})
    assert again.status == "unchanged"


def test_unexpected_error_in_one_source_does_not_stop_the_next(
    consumer_project, fake_upstream, monkeypatch
):
    import http.client

    from sdl_bridge.consumer import sync as sync_module

    fake_upstream.sdl = SDL
    consumer_project.write_pyproject(
        f"""
        [tool.sdl_bridge.sources.first]
        source = {{ type = "http", url = "{fake_upstream.url}" }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.first.outputs]
        sdl = {{ path = "schema/first.graphql" }}
        [tool.sdl_bridge.sources.second]
        source = {{ type = "http", url = "{fake_upstream.url}" }}
        documents = ["app/**/*.py"]
        [tool.sdl_bridge.sources.second.outputs]
        sdl = {{ path = "schema/second.graphql" }}
        """
    )
    consumer_project.write("app/client.py", 'gql("query Ping { ping }")\n')
    config = load_consumer_config()
    original = sync_module._fetch

    def flaky(cfg, source, *args, **kwargs):
        if source.name == "first":
            raise http.client.IncompleteRead(b"par", 10)
        return original(cfg, source, *args, **kwargs)

    monkeypatch.setattr(sync_module, "_fetch", flaky)
    outcomes = sync_sources(config, environ={})
    assert [(o.source, o.status) for o in outcomes] == [("first", "failed"), ("second", "updated")]
    assert "IncompleteRead" in outcomes[0].message


def test_non_forced_503_fails_source_and_keeps_files(consumer_project, fake_upstream):
    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    lock_before = config.lockfile.read_bytes()
    fake_upstream.schema_status = 503
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "failed" and "503" in outcome.message
    assert config.lockfile.read_bytes() == lock_before


def test_unconditional_refetch_answering_304_is_a_connector_error(
    consumer_project, fake_upstream, monkeypatch
):
    from sdl_bridge.consumer import sync as sync_module

    config = setup(consumer_project, fake_upstream)
    sync_sources(config, environ={})
    (consumer_project.root / "schema/up.graphql").unlink()  # forces the refetch path
    monkeypatch.setattr(sync_module, "fetch_sdl", lambda *a, **k: None)
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "failed"
    assert "304 Not Modified to an unconditional request" in outcome.message


def test_sync_discovers_documents_once_per_source(
    consumer_project, fake_upstream, monkeypatch
):
    from sdl_bridge.consumer import sync as sync_module

    config = setup(consumer_project, fake_upstream)
    calls: list[str] = []
    real = sync_module.discover_documents
    monkeypatch.setattr(
        sync_module,
        "discover_documents",
        lambda *a, **k: calls.append("d") or real(*a, **k),
    )
    [outcome] = sync_sources(config, environ={})
    assert outcome.status == "updated" and calls == ["d"]


@pytest.fixture
def home(consumer_project, monkeypatch):
    directory = consumer_project.root / "home"
    directory.mkdir()
    monkeypatch.setenv("HOME", str(directory))
    monkeypatch.setenv("USERPROFILE", str(directory))
    return directory


def test_sync_and_check_expand_the_home_directory(consumer_project, home):
    (home / "up.graphql").write_text("type Query {\n  ping: String\n}\n")
    (home / "docs").mkdir()
    (home / "docs/ping.graphql").write_text("query Ping { ping }\n")
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge]
        lockfile = "~/lock.json"

        [tool.sdl_bridge.sources.up]
        source = { type = "file", path = "~/up.graphql" }
        ci_source = { type = "command", cmd = "cat up.graphql", cwd = "~" }
        documents = ["~/docs/*.graphql", "~/gen/*.py"]

        [tool.sdl_bridge.sources.up.outputs]
        sdl = { path = "~/gen/up.graphql" }
        codegen = { path = "~/gen/types.py" }
        custom = { command = "cp up.graphql gen/copy.graphql", cwd = "~", outputs = ["~/gen/copy.graphql"] }
        """
    )
    config = load_consumer_config()

    [outcome] = sync_sources(config)
    assert outcome.status == "updated", outcome.message
    assert "PingResult" in (home / "gen/types.py").read_text()
    assert (home / "gen/copy.graphql").is_file()
    assert not (consumer_project.root / "~").exists()

    [again] = sync_sources(config, ci=True)
    assert again.status == "unchanged", again.message
    assert run_check(config, artifacts=True).exit_code == 0


def test_a_tilde_without_a_known_home_is_a_plain_name(consumer_project):
    consumer_project.write("~nobody-here/up.graphql", "type Query { ping: String }\n")
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.up]
        source = { type = "file", path = "~nobody-here/up.graphql" }
        documents = []
        outputs = { sdl = { path = "~nobody-here/out.graphql" } }
        """
    )
    [outcome] = sync_sources(load_consumer_config())
    assert outcome.status == "updated", outcome.message
    assert (consumer_project.root / "~nobody-here/out.graphql").is_file()


def test_a_custom_only_source_needs_no_documents(consumer_project):
    consumer_project.write("up.graphql", "type Query { ping: String }\n")
    consumer_project.write_pyproject(
        """
        [tool.sdl_bridge.sources.up]
        source = { type = "file", path = "up.graphql" }
        documents = []
        outputs = { custom = { command = "cp up.graphql out.graphql", outputs = ["out.graphql"] } }
        """
    )
    config = load_consumer_config()
    assert [o.status for o in sync_sources(config)] == ["updated"]
    assert [o.status for o in sync_sources(config)] == ["unchanged"]
    assert run_check(config, artifacts=True).exit_code == 0
