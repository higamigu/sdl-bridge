# Python Consumer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `sdl-bridge consumer` command group (`sync`, `validate`, `check`) to the Python package that mirrors the JS consumer, with always-on offline validation of operations in `.py`/`.graphql` files and optional built-in `TypedDict` codegen.

**Architecture:** A new `sdl_bridge.consumer` subpackage, one module per responsibility (config, diagnostics, formatters, lockfile, sources, documents, validate, codegen, sync, guard, cli). Pure functions return diagnostics; only `cli.py` turns them into exit codes. The JS implementation in `packages/js/packages/core/src` is the behavioral reference wherever this plan says "as JS".

**Tech Stack:** Python ≥3.10, graphql-core ≥3.3 (`build_schema`, `parse`, `validate`, `specified_rules`), click, stdlib `urllib.request`, `ast`, `subprocess`, `hashlib`, pytest.

**Spec:** `docs/superpowers/specs/2026-12-16-python-consumer-design.md`

## Global Constraints

- Python floor `>=3.10`; tests must pass on the CI floor job (Python 3.10, strawberry 0.328.0, graphql-core 3.3.0) and latest.
- No new runtime dependencies. HTTP uses `urllib.request`.
- Production code never imports `sdl_bridge`; generated modules import only from `typing`.
- Extraction is static (`ast`); never import or execute project modules.
- Hash = SHA-256 hex of exact bytes received/read. Artifact (tamper) hashes replace `\r\n` with `\n` first (JS `hashArtifactBytes`).
- All disk writes use `sdl_bridge.canonical.write_atomic`.
- Exit codes `0` ok, `1` invalid operations, `2` stale, `3` tampered/stale artifact, `4` unreachable, `5` config/SDL/internal; precedence `5 > 3 > 1 > 4 > 2 > 0`; warnings never affect the exit code.
- `consumer sync` exits `0` all ok, `1` any source failed, `5` config error (as JS `runSyncCommand`).
- Lockfile is JS lockfile v1, default `.sdl-bridge.lock.json`, cross-process lock `<lockfile>.lock` created `O_EXCL`, stale after 30 s, wait up to 30 s.
- Existing producer commands, config keys and exit codes are unchanged.
- Configured commands (`command` sources and `custom` outputs) run through a shell, matching the JS implementation; commands are trusted project configuration. Custom hooks receive `SDL_BRIDGE_SOURCE`, absolute `SDL_BRIDGE_SDL_PATH`, and `SDL_BRIDGE_HASH`.
- Repo is public: no names from private projects in code, tests, docs or commit messages.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A selected field named like a Python keyword (`from`, `class`) or `__typename` → generated module still imports and type-checks (functional `TypedDict` syntax avoids keyword errors and `__` name mangling). Test in Task 7.
2. Upstream returns `503` (server in error state) during `sync` → that source fails, exit `1`, snapshot and lockfile unchanged. Test in Task 9.
3. A `.py` file under `documents` has a syntax error → one `DOCUMENT_PARSE_ERROR` at its line, other files still validated, no traceback. Test in Task 5.
4. Snapshot or generated file checked out with CRLF line endings → no `TAMPERED_ARTIFACT`. Test in Task 10.
5. `${VAR}` in `headers` is unset → `validate` and `check --offline` work; `sync` exits `5` naming the variable. Tests in Task 2 and Task 11.

---

## File Structure

All new code under `packages/python/src/sdl_bridge/consumer/`; tests flat under `packages/python/tests/` (matching the existing layout).

| File | Responsibility |
|---|---|
| `consumer/__init__.py` | Empty package marker |
| `consumer/diagnostics.py` | `Diagnostic`, codes, exit-code mapping, `Report`, display paths |
| `consumer/formatters.py` | `text` / `json` / `github` rendering |
| `consumer/config.py` | Load and validate consumer config from `pyproject.toml` |
| `consumer/lockfile.py` | Lockfile read/write, cross-process lock, hash helpers |
| `consumer/sources.py` | Fetch and probe `http` / `file` / `command` sources |
| `consumer/documents.py` | Glob discovery and operation extraction from `.graphql`/`.gql`/`.py` |
| `consumer/validate.py` | Offline validation against the snapshot |
| `consumer/codegen.py` | `TypedDict` module generation |
| `consumer/sync.py` | `sync` pipeline: fetch → snapshot → codegen → custom → lockfile |
| `consumer/guard.py` | `check`: validation + tamper + stale + artifacts |
| `consumer/cli.py` | `consumer` click group |
| `errors.py` (modify) | Add `LockfileError`, `ConnectorError`, `CodegenError` |
| `cli.py` (modify) | Register the `consumer` group |
| `testing.py`, `__init__.py` (modify) | `assert_operations_valid` |
| `tests/conftest.py` (modify) | `consumer_project` and `fake_upstream` fixtures |

---

### Task 1: Diagnostics, report model and formatters

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/__init__.py`, `consumer/diagnostics.py`, `consumer/formatters.py`
- Test: `packages/python/tests/test_consumer_diagnostics.py`

**Interfaces:**
- Produces (`diagnostics.py`):
  - `Severity = Literal["error", "warning"]`
  - `DiagnosticCode = Literal["CONFIG_ERROR", "LOCKFILE_INVALID", "SDL_MISSING", "SDL_INVALID", "DOCUMENT_PARSE_ERROR", "SYNTAX_ERROR", "INVALID_OPERATION", "UNKNOWN_FRAGMENT", "DUPLICATE_OPERATION", "DYNAMIC_DOCUMENT", "UNMAPPED_SCALAR", "CODEGEN_SKIPPED_OPERATION", "TAMPERED_ARTIFACT", "MISSING_ARTIFACT", "STALE_ARTIFACT", "STALE_SOURCE", "SOURCE_UNREACHABLE", "SOURCE_HEALTH_ERROR", "RUNTIME_ERROR"]`
  - `EXIT_OK, EXIT_INVALID_OPERATIONS, EXIT_STALE, EXIT_TAMPERED, EXIT_UNREACHABLE, EXIT_CONFIG = 0, 1, 2, 3, 4, 5`
  - `@dataclass(frozen=True) class Diagnostic: code; severity; message: str; source: str | None = None; file: str | None = None; line: int | None = None; column: int | None = None; hint: str | None = None` with `to_json() -> dict` omitting `None` fields.
  - `compute_exit_code(diagnostics: Iterable[Diagnostic]) -> int`
  - `@dataclass class SourceReport: source: str; ok: bool; document_count: int; diagnostics: list[Diagnostic]; sdl_path: str | None = None` with `to_json()` using keys `source, ok, sdlPath, documentCount, diagnostics`.
  - `@dataclass class Report: ok: bool; exit_code: int; sources: dict[str, SourceReport]; diagnostics: list[Diagnostic]`
  - `build_report(sources: dict[str, SourceReport], extra: Iterable[Diagnostic] = ()) -> Report`: `diagnostics` = `extra` + every source's diagnostics; `exit_code` from all; `ok = exit_code == 0`; each `SourceReport.ok` = no error diagnostics in it.
  - `display_path(config_dir: Path, path: Path) -> str`: POSIX relative when inside `config_dir`, absolute POSIX otherwise (JS `toDisplayPath`).
- Produces (`formatters.py`): `OutputFormat = Literal["text", "json", "github"]`; `format_report(report: Report, fmt: OutputFormat = "text") -> str`.

- [ ] **Step 1: Write the failing tests**

```python
def test_exit_code_precedence_ignores_order_and_warnings():
    d = lambda code, sev="error": Diagnostic(code=code, severity=sev, message="m")
    assert compute_exit_code([]) == 0
    assert compute_exit_code([d("STALE_SOURCE"), d("TAMPERED_ARTIFACT")]) == 3
    assert compute_exit_code([d("SOURCE_UNREACHABLE"), d("INVALID_OPERATION")]) == 1
    assert compute_exit_code([d("UNKNOWN_FRAGMENT"), d("CONFIG_ERROR")]) == 5
    assert compute_exit_code([d("DYNAMIC_DOCUMENT")]) == 1
    assert compute_exit_code([d("INVALID_OPERATION", "warning")]) == 0

def test_text_format_matches_js_layout():
    report = build_report({"up": SourceReport("up", False, 1, [Diagnostic("INVALID_OPERATION", "error", "Cannot query field \"x\" on type \"Query\".", source="up", file="app/a.py", line=3, column=9)])})
    assert format_report(report, "text") == (
        "[up]\n"
        "  app/a.py:3:9  error  INVALID_OPERATION  Cannot query field \"x\" on type \"Query\".\n"
        "    hint: Fix the reported operation against the local SDL.\n"
        "\n"
        "sdl-bridge: 1 error, 0 warnings (exit code 1)\n"
    )

def test_text_format_all_passed():
    assert format_report(build_report({"up": SourceReport("up", True, 2, [])}), "text") == "sdl-bridge: all checks passed (1 source)\n"

def test_json_format_keys():
    payload = json.loads(format_report(build_report({"up": SourceReport("up", True, 2, [], sdl_path="s.graphql")}), "json"))
    assert payload == {"ok": True, "exitCode": 0, "sources": {"up": {"source": "up", "ok": True, "sdlPath": "s.graphql", "documentCount": 2, "diagnostics": []}}, "diagnostics": []}

def test_github_format_escapes():
    report = build_report({}, [Diagnostic("SYNTAX_ERROR", "error", "a\nb", file="x,y.py", line=1, column=2)])
    assert format_report(report, "github") == "::error file=x%2Cy.py,line=1,col=2::a%0Ab\n"
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_diagnostics.py -q`
Expected: FAIL (`ModuleNotFoundError: sdl_bridge.consumer`)

- [ ] **Step 3: Implement `diagnostics.py` and `formatters.py`**

Exit mapping: config/lockfile/SDL/runtime/codegen codes → 5; `DOCUMENT_PARSE_ERROR`, `SYNTAX_ERROR`, `INVALID_OPERATION`, `UNKNOWN_FRAGMENT`, `DUPLICATE_OPERATION`, `DYNAMIC_DOCUMENT` → 1; `TAMPERED_ARTIFACT`, `MISSING_ARTIFACT`, `STALE_ARTIFACT` → 3; `STALE_SOURCE` → 2; `SOURCE_UNREACHABLE`, `SOURCE_HEALTH_ERROR` → 4. Formatters port `packages/js/packages/cli/src/formatters.ts` (sort order, grouping, escaping, summary wording). Default hints: copy JS `DEFAULT_HINTS` for shared codes; add `UNKNOWN_FRAGMENT`: "Define the fragment in the same document; Python call sites send only the string they wrap.", `DYNAMIC_DOCUMENT`: "Use a string literal, or add `# sdl-bridge-ignore` if the document is intentionally dynamic."

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_diagnostics.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer packages/python/tests/test_consumer_diagnostics.py
git commit -m "feat(python): consumer diagnostics and report formatters"
```

---

### Task 2: Consumer configuration

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/config.py`
- Modify: `packages/python/tests/conftest.py` (add `consumer_project` fixture)
- Test: `packages/python/tests/test_consumer_config.py`

**Interfaces:**
- Consumes: `sdl_bridge.config.find_pyproject`, `sdl_bridge.errors.ConfigError`.
- Produces:
  - `StalePolicy = Literal["off", "warn", "if-reachable", "strict"]`, `RulePolicy = Literal["off", "warn", "error"]`
  - `@dataclass(frozen=True)`: `HttpEndpoint(url: str, headers: dict[str, str], timeout_ms: int | None)`, `FileEndpoint(path: str)`, `CommandEndpoint(cmd: str, cwd: str | None)`; `Endpoint = HttpEndpoint | FileEndpoint | CommandEndpoint`
  - `SdlOutput(path: str)`, `CodegenOutput(path: str, scalars: dict[str, str])`, `CustomOutput(command: str, cwd: str | None, outputs: tuple[str, ...])`
  - `SourceConfig(name, source: Endpoint, ci_source: Endpoint | None, documents: tuple[str, ...], sdl: SdlOutput | None, codegen: CodegenOutput | None, custom: CustomOutput | None, stale_policy: StalePolicy | None)` with `snapshot_path(config_dir: Path) -> Path` (`sdl.path`, else `config_dir/.sdl-bridge/cache/<name>.schema.graphql`) and `select_endpoint(ci: bool) -> Endpoint` (`ci_source` only when `ci` and defined).
  - `ValidationConfig(call_names: tuple[str, ...] = ("gql", "graphql"), fail_on_warnings=False, require_named_operations=False, no_unused_fragments: RulePolicy = "warn", lone_anonymous_operation: RulePolicy = "error", unique_operation_names: RulePolicy = "error")`
  - `ConsumerConfig(config_dir: Path, lockfile: Path, stale_policy: StalePolicy, tamper_check: bool, validation: ValidationConfig, sources: dict[str, SourceConfig], min_python: tuple[int, int])` with `selected(names: Sequence[str] | None) -> list[SourceConfig]` (unknown name → `ConfigError`).
  - `load_consumer_config(start: str | Path | None = None) -> ConsumerConfig`
  - `resolve_headers(endpoint: HttpEndpoint, environ: Mapping[str, str]) -> dict[str, str]`
- Fixture `consumer_project(tmp_path, monkeypatch)`: chdirs to `tmp_path`, returns an object with `write_pyproject(text) -> Path`, `write(relpath, text) -> Path`, `root: Path`.

- [ ] **Step 1: Write the failing tests**

```python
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
    assert source.snapshot_path(config.config_dir) == consumer_project.root / "app/clients/upstream/schema.graphql"
    assert load_project_config().target == "app.schema:schema"  # producer loader unaffected

def test_min_python_defaults_to_floor(consumer_project): ...  # no requires-python → (3, 10)

def test_unknown_key_in_source_is_error(consumer_project):  # "documnets" typo
    with pytest.raises(ConfigError, match="documnets"): load_consumer_config()

@pytest.mark.parametrize("bad", ["missing documents", "empty documents", "no outputs", "stale_policy = 'sometimes'", "source type 'ftp'", "rules value 'loud'"])
def test_invalid_configs_rejected(consumer_project, bad): ...

def test_duplicate_output_paths_across_sources_rejected(consumer_project): ...

@pytest.mark.parametrize("value", ["str", "int | None", "dict[str, Any]", "list[Any]", "Any"])
def test_scalar_values_allowed(consumer_project, value): ...

@pytest.mark.parametrize("value", ["datetime.datetime", "Decimal", "app.types.Money", "__import__('os')"])
def test_scalar_values_rejected(consumer_project, value): ...

def test_resolve_headers_substitutes_and_names_missing_variable():
    endpoint = HttpEndpoint(url="http://x", headers={"Authorization": "Bearer ${UPSTREAM_TOKEN}"}, timeout_ms=None)
    assert resolve_headers(endpoint, {"UPSTREAM_TOKEN": "t"}) == {"Authorization": "Bearer t"}
    with pytest.raises(ConfigError, match="UPSTREAM_TOKEN"): resolve_headers(endpoint, {})

def test_loading_does_not_require_header_variables(consumer_project, monkeypatch):
    monkeypatch.delenv("UPSTREAM_TOKEN", raising=False)
    consumer_project.write_pyproject(MINIMAL)
    load_consumer_config()  # Review Focus 5: no error at load time

def test_no_sources_is_error(consumer_project): ...  # match="No consumer sources"
```

Fill the parametrized bodies so each writes a variant of `MINIMAL` and asserts `ConfigError` (or success for allowed scalars).

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_config.py -q`
Expected: FAIL (`ModuleNotFoundError`)

- [ ] **Step 3: Implement `config.py`**

Reads `[tool.sdl_bridge]` keys `lockfile`, `stale_policy`, `tamper_check`, table `validation`, table `sources`; ignores other top-level keys (producer). Unknown keys inside `validation`, `validation.rules`, each source, `outputs`, endpoint and output tables are errors naming the key path. `min_python`: regex `>=\s*3\.(\d+)` on `[project] requires-python`, else `(3, 10)`. Scalar values: `ast.parse(value, mode="eval")`; allow only `Name` in `{str, int, float, bool, Any, None, dict, list}`, `Constant(None)`, `Subscript`, `Tuple`, `BinOp(BitOr)`. `${VAR}` pattern `\$\{([A-Za-z_][A-Za-z0-9_]*)\}`. Output-path duplicates compare resolved absolute paths of `sdl.path`, `codegen.path` and `custom.outputs` across all sources.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_config.py tests/test_cli.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/config.py packages/python/tests/conftest.py packages/python/tests/test_consumer_config.py
git commit -m "feat(python): load consumer sources from pyproject.toml"
```

---

### Task 3: Lockfile

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/lockfile.py`
- Modify: `packages/python/src/sdl_bridge/errors.py` (add `LockfileError`, `ConnectorError(status: int | None = None)`, `CodegenError`, all subclassing `SdlBridgeError`)
- Test: `packages/python/tests/test_consumer_lockfile.py`

**Interfaces:**
- Produces:
  - `hash_bytes(data: bytes) -> str`; `hash_artifact(data: bytes) -> str` (replace `b"\r\n"` with `b"\n"`, then SHA-256)
  - `@dataclass(frozen=True) class LockEntry: sdl_hash: str; sdl_path: str; updated_at: str; artifacts: dict[str, str]; inputs_hash: str | None = None`
  - `read_lockfile(path: Path) -> dict[str, LockEntry]` (missing file → `{}`; invalid → `LockfileError`)
  - `update_source(path: Path, name: str, entry: LockEntry) -> None` (holds the lock; other sources preserved byte-for-byte in content)
  - `file_lock(path: Path, *, timeout_s: float = 30.0, stale_s: float = 30.0) -> ContextManager[None]`

- [ ] **Step 1: Write the failing tests**

```python
JS_WRITTEN = """{
  "lockfileVersion": 1,
  "sources": {
    "web": {
      "sdlHash": "%s",
      "sdlPath": "src/graphql/web.schema.graphql",
      "updatedAt": "2026-01-01T00:00:00.000Z",
      "artifacts": {"src/graphql/web.schema.graphql": "%s"},
      "inputsHash": "%s"
    }
  }
}
""" % ("a" * 64, "a" * 64, "b" * 64)

def test_reads_js_written_lockfile(tmp_path): ...  # entry fields parsed

def test_update_preserves_other_sources_and_js_shape(tmp_path):
    path = tmp_path / ".sdl-bridge.lock.json"; path.write_text(JS_WRITTEN)
    update_source(path, "upstream", LockEntry("c" * 64, "app/s.graphql", "2026-12-16T00:00:00.000Z", {"app/s.graphql": "c" * 64}, "d" * 64))
    data = json.loads(path.read_text())
    assert data["lockfileVersion"] == 1
    assert set(data["sources"]) == {"web", "upstream"}
    assert data["sources"]["upstream"] == {"sdlHash": "c" * 64, "sdlPath": "app/s.graphql", "updatedAt": "2026-12-16T00:00:00.000Z", "artifacts": {"app/s.graphql": "c" * 64}, "inputsHash": "d" * 64}
    assert path.read_text().endswith("\n") and not (tmp_path / ".sdl-bridge.lock.json.lock").exists()

@pytest.mark.parametrize("payload", ['{"lockfileVersion": 2, "sources": {}}', '{"lockfileVersion": 1, "sources": {"x": {"sdlHash": "nothex"}}}', "not json", '{"lockfileVersion": 1, "sources": {"x": {"sdlHash": "%s", "sdlPath": "C:\\\\abs", "updatedAt": "t", "artifacts": {}}}}' % ("a" * 64)])
def test_invalid_lockfiles_raise(tmp_path, payload): ...

def test_hash_artifact_normalizes_crlf():
    assert hash_artifact(b"a\r\nb\n") == hash_artifact(b"a\nb\n") == hash_bytes(b"a\nb\n")

def test_stale_lock_is_reclaimed(tmp_path):  # lock file with mtime 60 s ago → acquired
def test_live_lock_times_out(tmp_path):      # fresh lock, timeout_s=0.2 → LockfileError
def test_concurrent_updates_do_not_lose_sources(tmp_path):  # 2 processes (multiprocessing) each update a different source 20 times → both present
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_lockfile.py -q`
Expected: FAIL

- [ ] **Step 3: Implement `lockfile.py` and the new errors**

Port validation rules and the lock protocol from `packages/js/packages/core/src/lockfile.ts` (`assertValidEntry`, `acquireFileLock`, `reclaimStaleLock`, `releaseFileLock`): lock file opened with `os.O_CREAT | os.O_EXCL | os.O_WRONLY`, mode `0o600`, JSON `{pid, token, createdAt}`; backoff 10 ms doubling to 250 ms; release only when the token matches. Write `json.dumps(data, indent=2) + "\n"` via `write_atomic`, keeping JS key order (`lockfileVersion`, `sources`; entry `sdlHash, sdlPath, updatedAt, artifacts, inputsHash`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_lockfile.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/errors.py packages/python/src/sdl_bridge/consumer/lockfile.py packages/python/tests/test_consumer_lockfile.py
git commit -m "feat(python): JS-compatible consumer lockfile with cross-process locking"
```

---

### Task 4: Schema sources

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/sources.py`
- Modify: `packages/python/tests/conftest.py` (add `fake_upstream` fixture)
- Test: `packages/python/tests/test_consumer_sources.py`

**Interfaces:**
- Consumes: `HttpEndpoint`, `FileEndpoint`, `CommandEndpoint`, `resolve_headers` (Task 2); `hash_bytes` (Task 3); `ConnectorError` (Task 3).
- Produces:
  - `@dataclass(frozen=True) class SdlPayload: data: bytes; hash: str; source_id: str | None = None` with property `text -> str`
  - `@dataclass(frozen=True) class Health: status: str; hash: str | None`
  - `@dataclass(frozen=True) class Probe: reachable: bool; hash: str | None = None; health: Health | None = None; error: str | None = None`
  - `is_static_sdl_url(url: str) -> bool` (path ends `.graphql`/`.gql`, case-insensitive)
  - `fetch_sdl(endpoint: Endpoint, config_dir: Path, *, environ: Mapping[str, str], timeout_s: float = 10.0, if_none_match_hash: str | None = None) -> SdlPayload | None` (`None` only on HTTP 304)
  - `probe_source(endpoint: Endpoint, config_dir: Path, expected_hash: str | None, *, environ: Mapping[str, str], timeout_s: float = 1.5) -> Probe`
- Fixture `fake_upstream`: threaded `http.server` on `127.0.0.1:0` with mutable attributes `sdl: bytes`, `health_status: str`, `schema_status: int` (default 200), `static_path: str` (serves `sdl` at `/schema.graphql`), `requests: list[dict]` (method, path, headers); `.url` property. Serves `/v1/schema.graphql` with `ETag` built like `server._etag_for`, `X-SDL-Hash`, `X-SDL-Source-Id: upstream`, honours `If-None-Match` (304), and `/v1/health` → `{"protocolVersion": 1, "sourceId": "upstream", "status": ..., "hash": ...}`.

- [ ] **Step 1: Write the failing tests**

```python
SDL = "type Query {\n  \"\"\"Grüße\"\"\"\n  hello: String\n}\n".encode()

def test_http_v1_fetch_hashes_exact_bytes(fake_upstream, tmp_path):
    fake_upstream.sdl = SDL
    payload = fetch_sdl(HttpEndpoint(fake_upstream.url, {}, None), tmp_path, environ={})
    assert payload.data == SDL and payload.hash == hashlib.sha256(SDL).hexdigest()
    assert payload.source_id == "upstream"
    assert fake_upstream.requests[-1]["path"] == "/v1/schema.graphql"

def test_http_304_returns_none(fake_upstream, tmp_path): ...  # if_none_match_hash=sha256(SDL) → None
def test_http_static_url_fetched_directly(fake_upstream, tmp_path): ...  # url + "/schema.graphql", no /v1 request
def test_http_sends_resolved_headers(fake_upstream, tmp_path): ...  # headers {"Authorization": "Bearer ${T}"}, environ {"T": "x"} → request header "Bearer x"
def test_http_503_raises_connector_error(fake_upstream, tmp_path):
    fake_upstream.schema_status = 503
    with pytest.raises(ConnectorError) as info: fetch_sdl(HttpEndpoint(fake_upstream.url, {}, None), tmp_path, environ={})
    assert info.value.status == 503
def test_header_hash_mismatch_uses_byte_hash(fake_upstream, tmp_path): ...  # server sends wrong X-SDL-Hash → payload.hash is computed hash
def test_unreachable_http_raises(tmp_path): ...  # url "http://127.0.0.1:9" → ConnectorError
def test_file_source(tmp_path): ...  # relative path resolved against config_dir
def test_command_source_stdout_and_failure(tmp_path): ...  # cmd f"{sys.executable} -c \"print('type Query {{ a: Int }}')\"" ; non-zero exit → ConnectorError with stderr text
def test_probe_reports_health_and_hash(fake_upstream, tmp_path): ...  # health_status "error" → Probe(reachable=True, health=Health("error", ...))
def test_probe_unreachable(tmp_path): ...  # Probe(reachable=False, error=...)
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_sources.py -q`
Expected: FAIL

- [ ] **Step 3: Implement `sources.py`**

HTTP via `urllib.request.Request`; `Accept: text/graphql, text/plain, */*`; `If-None-Match` uses the same ETag format as `server._etag_for`; `HTTPError` 304 → `None`, other status → `ConnectorError(status=...)`; `URLError`/timeout → `ConnectorError`. Header-hash mismatch: log a warning via `logging`, keep the computed hash (JS `http.ts` line ~403). Command: execute trusted configured command through a shell in the resolved cwd, capture output, enforce a 30-second timeout, and terminate the shell process group on POSIX timeout. `probe_source` mirrors JS `probeHttpEndpoint`/`probeEndpoint` in `guard.ts`: health fetched only for non-static HTTP URLs; schema fetch with `if_none_match_hash=expected_hash` (304 → hash = expected); health present but schema failed → `reachable=True` with `error`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_sources.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/sources.py packages/python/tests/conftest.py packages/python/tests/test_consumer_sources.py
git commit -m "feat(python): fetch and probe http, file and command schema sources"
```

---

### Task 5: Document discovery and extraction

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/documents.py`
- Test: `packages/python/tests/test_consumer_documents.py`

**Interfaces:**
- Consumes: `Diagnostic`, `display_path` (Task 1).
- Produces:
  - `@dataclass(frozen=True) class ExtractedDocument: file: Path; display_file: str; text: str; line: int; column: int; exact: bool` — `line`/`column` are the 1-based host position of the document's first character; `exact` is whether positions inside map exactly.
  - `@dataclass class ExtractionResult: documents: list[ExtractedDocument]; diagnostics: list[Diagnostic]; files: list[Path]`
  - `ExtractedDocument.map_location(line: int, column: int) -> tuple[int, int]`: if not `exact` → `(self.line, self.column)`; else `(self.line + line - 1, self.column + column - 1 if line == 1 else column)`.
  - `expand_braces(pattern: str) -> list[str]` (supports nesting: `a/{b,c/{d,e}}.py`)
  - `discover_documents(config_dir: Path, patterns: Sequence[str], ignore: Collection[Path]) -> list[Path]` — sorted, de-duplicated, files only, excluding any path segment in `{".venv", "__pycache__", ".git", "node_modules"}` and any path in `ignore`.
  - `extract_documents(config_dir: Path, files: Sequence[Path], *, source_name: str, call_names: Sequence[str], fail_on_warnings: bool) -> ExtractionResult`

- [ ] **Step 1: Write the failing tests**

```python
PY = '''\
from app.common.graphql import gql
from app import helpers

PRODUCT = gql("""
    query ProductById($id: ID!) {
        product(id: $id) { id }
    }
""")
OTHER = helpers.gql("query Ping { ping }")
JOINED = gql("query A { a }" " ")
DYNAMIC = gql(f"query {name} {{ a }}")
IGNORED = gql(build())  # sdl-bridge-ignore
ESCAPED = gql("query E {\\n  e\\n}")
NOT_MARKED = execute("query Nope { x }")
'''

def test_extracts_literal_calls_with_positions(tmp_path):
    f = tmp_path / "app" / "client.py"; f.parent.mkdir(); f.write_text(PY)
    result = extract_documents(tmp_path, [f], source_name="up", call_names=["gql", "graphql"], fail_on_warnings=False)
    texts = [d.text.strip().split()[1] for d in result.documents]
    assert texts == ["ProductById($id:", "Ping", "A", "E"]
    product = result.documents[0]
    assert (product.line, product.column, product.exact) == (4, 18, True)  # first char after opening """
    assert product.map_location(3, 9) == (6, 9)
    assert result.documents[1].exact is True and result.documents[2].exact is False and result.documents[3].exact is False
    [warning] = result.diagnostics
    assert (warning.code, warning.severity, warning.line, warning.file) == ("DYNAMIC_DOCUMENT", "warning", 11, "app/client.py")

def test_dynamic_is_error_with_fail_on_warnings(tmp_path): ...
def test_graphql_files_are_single_documents(tmp_path): ...  # (line, column, exact) == (1, 1, True)
def test_python_syntax_error_reported_and_others_continue(tmp_path):
    bad = tmp_path / "bad.py"; bad.write_text("def broken(:\n")
    good = tmp_path / "good.graphql"; good.write_text("query G { g }")
    result = extract_documents(tmp_path, [bad, good], source_name="up", call_names=["gql"], fail_on_warnings=False)
    [diag] = result.diagnostics
    assert (diag.code, diag.severity, diag.file, diag.line) == ("DOCUMENT_PARSE_ERROR", "error", "bad.py", 1)
    assert [d.display_file for d in result.documents] == ["good.graphql"]   # Review Focus 3
def test_non_utf8_file_is_parse_error(tmp_path): ...
def test_expand_braces_nested(): assert expand_braces("a/{b,c/{d,e}}.py") == ["a/b.py", "a/c/d.py", "a/c/e.py"]
def test_discover_respects_ignores_and_dedupes(tmp_path): ...  # .venv/x.py excluded, ignore={generated types.py} excluded, overlapping patterns once
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_documents.py -q`
Expected: FAIL

- [ ] **Step 3: Implement `documents.py`**

Walk `ast` for `Call` whose `func` is `Name.id` or `Attribute.attr` in `call_names` and has ≥1 positional arg. Arg `Constant(str)` → document; `exact` when the literal's source segment (from `ast.get_source_segment`), with prefix and quotes stripped, equals the value (no escapes) and it has no `r`/`R`-irrelevant differences; raw strings count as exact when equal. Implicit concatenation shows up as a single `Constant` whose segment contains several quoted pieces → `exact=False`, position = start of the first piece. Start position: `node.lineno`, `node.col_offset + 1 + len(prefix) + len(quote)` (col_offset is UTF-8 bytes in CPython; convert using the line text). Any other arg type (`JoinedStr`, `Name`, `BinOp`, `Call`, `bytes`) → `DYNAMIC_DOCUMENT` unless the call's first line or the line above contains `# sdl-bridge-ignore`. Globs via `glob.glob(str(config_dir / p), recursive=True)` per expanded pattern.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_documents.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/documents.py packages/python/tests/test_consumer_documents.py
git commit -m "feat(python): extract GraphQL documents from .py and .graphql files"
```

---

### Task 6: Offline validation

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/validate.py`
- Test: `packages/python/tests/test_consumer_validate.py`

**Interfaces:**
- Consumes: `ExtractedDocument`, `ExtractionResult`, `discover_documents`, `extract_documents` (Task 5); `ConsumerConfig`, `SourceConfig`, `ValidationConfig` (Task 2); `Diagnostic`, `SourceReport`, `Report`, `build_report`, `display_path` (Task 1).
- Produces:
  - `load_snapshot_schema(path: Path, *, source_name: str, config_dir: Path) -> tuple[GraphQLSchema | None, list[Diagnostic]]` (`SDL_MISSING` / `SDL_INVALID` errors)
  - `validate_documents(schema: GraphQLSchema, documents: Sequence[ExtractedDocument], *, source_name: str, validation: ValidationConfig) -> list[Diagnostic]`
  - `generated_paths(config: ConsumerConfig, source: SourceConfig) -> set[Path]` (snapshot, codegen path, custom outputs — excluded from discovery)
  - `validate_source(config: ConsumerConfig, source: SourceConfig) -> SourceReport`
  - `validate_all(config: ConsumerConfig, names: Sequence[str] | None = None) -> Report`

- [ ] **Step 1: Write the failing tests**

Use `SCHEMA = build_schema("type Query { product(id: ID!): Product ping: String } type Product { id: ID! name: String }")` and a helper `doc(text, file="a.py", line=1, column=1, exact=True)`.

```python
def test_valid_operation_has_no_diagnostics(): ...
def test_unknown_field_maps_to_host_position():
    [d] = validate_documents(SCHEMA, [doc("query Q {\n  nope\n}", line=10, column=5)], source_name="up", validation=ValidationConfig())
    assert (d.code, d.severity, d.line, d.column) == ("INVALID_OPERATION", "error", 11, 3)
def test_syntax_error(): ...  # code SYNTAX_ERROR, mapped position
def test_fragment_from_another_document_is_unknown_fragment():
    frag = doc("fragment P on Product { id }", file="f.graphql")
    op = doc("query Q { product(id: 1) { ...P } }", file="q.py")
    diagnostics = validate_documents(SCHEMA, [frag, op], source_name="up", validation=ValidationConfig())
    assert [d.code for d in diagnostics if d.severity == "error"] == ["UNKNOWN_FRAGMENT"]
def test_same_fragment_defined_in_two_documents_is_fine(): ...
def test_fragment_on_unknown_type_reported_even_if_unused(): ...
def test_unused_fragment_policy(): ...  # default warning; "off" → none; "error" → error
def test_lone_anonymous_operation_policy(): ...  # "query { ping } query B { ping }" in one doc → error by default
def test_require_named_operations(): ...
def test_duplicate_operation_names_across_documents(): ...  # DUPLICATE_OPERATION error, policy "warn"/"off" respected
def test_validate_all_reports_missing_snapshot(consumer_project): ...  # SDL_MISSING, exit 5
def test_validate_all_excludes_generated_files(consumer_project): ...  # codegen output under documents glob is not parsed
def test_validate_all_works_without_header_env(consumer_project, monkeypatch): ...  # Review Focus 5
```


- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_validate.py -q`
Expected: FAIL

- [ ] **Step 3: Implement `validate.py`**

Per document: `parse` (`GraphQLSyntaxError` → `SYNTAX_ERROR`). Local fragments by name. For each operation: collect transitive spreads; spreads not defined locally → `UNKNOWN_FRAGMENT` at the spread's location and skip validating that operation; else validate a `DocumentNode` of the operation plus its fragments with `specified_rules` minus `NoUnusedFragmentsRule`, `LoneAnonymousOperationRule`, `UniqueOperationNamesRule`, `KnownFragmentNamesRule`. Fragments unreachable from any operation in the document: validate each with its transitive fragments (same reduced rule set), and emit the unused-fragment diagnostic per `no_unused_fragments`. Lone-anonymous and duplicate-name policies emit `INVALID_OPERATION` / `DUPLICATE_OPERATION`; `off` emits nothing, `warn` → warning. Every `GraphQLError` location goes through `ExtractedDocument.map_location`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_validate.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/validate.py packages/python/tests/test_consumer_validate.py
git commit -m "feat(python): validate consumer operations offline against the snapshot"
```

---

### Task 7: Codegen — scalars, enums, inputs, variables, objects

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/codegen.py`
- Test: `packages/python/tests/test_consumer_codegen.py`

**Interfaces:**
- Consumes: `ExtractedDocument` (Task 5); `Diagnostic` (Task 1); `CodegenError` (Task 3).
- Produces:
  - `@dataclass(frozen=True) class CodegenResult: text: str; diagnostics: list[Diagnostic]`
  - `generate_types(schema: GraphQLSchema, documents: Sequence[ExtractedDocument], *, source_name: str, scalars: Mapping[str, str], min_python: tuple[int, int]) -> CodegenResult` — callers pass only documents that validated cleanly. Name collisions raise `CodegenError`.

Output rules (fixed by the golden test):
- Header two comment lines, blank line, one `from typing import ...` line (only names used, alphabetical), blank line, then definitions separated by one blank line; a `class` definition gets two blank lines before it.
- Order: enums used (by name), input objects reachable from variables (by name), `GraphQLError`, then per named operation (by name): `<Op>Variables` (only if it has variables), `<Op>Result`, nested result types in depth-first selection order, `<Op>Response`.
- Every `TypedDict` uses the functional form `Name = TypedDict("Name", {...})`, one key per line, 4-space indent, trailing comma.
- A type that mentions a generated name is written as one string: `"list[ProductByIdResult_products]"`, `NotRequired["ProductFilter | None"]`.
- Nested result types are named `<Op>Result_<key>` (key = alias or field name), extending per level (`_<key>`).
- Built-in scalars: `ID`, `String` → `str`; `Int` → `int`; `Float` → `float`; `Boolean` → `bool`; custom scalars from `scalars`, else `Any` plus one `UNMAPPED_SCALAR` warning listing all unmapped names.
- Nullable output → `T | None`; list → `list[T]`; `__typename` on an object type → `Literal["TypeName"]`.
- Variables and input fields: non-null without default → required key; nullable → optional key with `| None`; non-null with default → optional key without `None`.
- Optional keys: `NotRequired[...]` when `min_python >= (3, 11)`; otherwise split into `_<Name>_required` / `_<Name>_optional` (`total=False`) and `class <Name>(_<Name>_required, _<Name>_optional):\n    pass` (a type with only one kind uses a single functional definition, `total=False` when all optional).
- Anonymous operations: no types, one `CODEGEN_SKIPPED_OPERATION` warning at its position.

- [ ] **Step 1: Write the golden failing test**

```python
SCHEMA_SDL = """
enum Status { ACTIVE ARCHIVED }
input ProductFilter { ids: [ID!] status: Status }
type Product { from: String id: ID! name: String status: Status! }
type Query { product(id: ID!): Product products(filter: ProductFilter): [Product!]! }
"""
OP = """query ProductById($id: ID!, $filter: ProductFilter) {
  product(id: $id) { __typename id name from }
  products(filter: $filter) { id status }
}"""

EXPECTED_311 = '''\
# Generated by sdl-bridge for source "upstream". Do not edit by hand.
# Regenerate with: sdl-bridge consumer sync --source upstream

from typing import Any, Literal, NotRequired, TypedDict

Status = Literal["ACTIVE", "ARCHIVED"]

ProductFilter = TypedDict("ProductFilter", {
    "ids": NotRequired[list[str] | None],
    "status": NotRequired["Status | None"],
})

GraphQLError = TypedDict("GraphQLError", {
    "message": str,
    "locations": NotRequired[list[dict[str, int]]],
    "path": NotRequired[list[str | int]],
    "extensions": NotRequired[dict[str, Any]],
})

ProductByIdVariables = TypedDict("ProductByIdVariables", {
    "id": str,
    "filter": NotRequired["ProductFilter | None"],
})

ProductByIdResult = TypedDict("ProductByIdResult", {
    "product": "ProductByIdResult_product | None",
    "products": "list[ProductByIdResult_products]",
})

ProductByIdResult_product = TypedDict("ProductByIdResult_product", {
    "__typename": Literal["Product"],
    "id": str,
    "name": str | None,
    "from": str | None,
})

ProductByIdResult_products = TypedDict("ProductByIdResult_products", {
    "id": str,
    "status": "Status",
})

ProductByIdResponse = TypedDict("ProductByIdResponse", {
    "data": "ProductByIdResult | None",
    "errors": NotRequired["list[GraphQLError]"],
})
'''

def test_golden_module_311():
    result = generate_types(build_schema(SCHEMA_SDL), [doc(OP)], source_name="upstream", scalars={}, min_python=(3, 11))
    assert result.text == EXPECTED_311 and result.diagnostics == []

def test_split_form_below_311_and_runtime_importable():
    text = generate_types(build_schema(SCHEMA_SDL), [doc(OP)], source_name="upstream", scalars={}, min_python=(3, 10)).text
    assert "NotRequired" not in text
    assert '_ProductByIdVariables_required = TypedDict("_ProductByIdVariables_required", {\n    "id": str,\n})' in text
    assert '}, total=False)' in text
    assert "\n\n\nclass ProductByIdVariables(_ProductByIdVariables_required, _ProductByIdVariables_optional):\n    pass\n" in text
    namespace = {}; exec(compile(text, "types.py", "exec"), namespace)          # Review Focus 1: keyword + __typename keys
    assert set(namespace["ProductByIdResult_product"].__annotations__) == {"__typename", "id", "name", "from"}

@pytest.mark.skipif(sys.version_info < (3, 11), reason="NotRequired needs 3.11")
def test_golden_module_executes_on_311(): ...  # exec EXPECTED_311 output, check __required_keys__ of ProductByIdVariables == {"id"}

def test_deterministic(): ...  # two runs, shuffled document order → identical text
def test_unmapped_scalar_warning_and_mapping(): ...  # scalar DateTime; {} → Any + UNMAPPED_SCALAR; {"DateTime": "str"} → str, no warning
def test_anonymous_operation_skipped_with_warning(): ...
def test_input_field_with_default_is_optional_not_none(): ...
def test_recursive_input_type_is_quoted(): ...  # input Node { child: Node } generates and exec's
def test_generated_name_collision_raises(): ...  # schema input named "ProductByIdVariables" → CodegenError
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_codegen.py -q`
Expected: FAIL

- [ ] **Step 3: Implement `generate_types` for object types, scalars, enums, inputs and variables**

Walk each operation's selection set with `graphql.utilities.TypeInfo`-free recursion over `GraphQLObjectType.fields` (field type from the parent type), unwrapping `NonNull`/`List`. Abstract types and named fragment spreads raise `NotImplementedError` here; Task 8 adds them.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_codegen.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/codegen.py packages/python/tests/test_consumer_codegen.py
git commit -m "feat(python): generate TypedDicts for consumer operations"
```

---

### Task 8: Codegen — fragments, unions, interfaces, conditional fields

**Files:**
- Modify: `packages/python/src/sdl_bridge/consumer/codegen.py`
- Test: `packages/python/tests/test_consumer_codegen.py`

**Interfaces:**
- Consumes/Produces: `generate_types` from Task 7 (same signature).

Rules:
- Named fragment spreads and inline fragments on the same type are merged into the parent's keys (fields keep first-seen order; duplicates merged).
- A field whose type is a union or interface produces one `TypedDict` per possible type (`schema.get_possible_types`, sorted by name), named `<parent>_<key>_<TypeName>`, each holding the fields selected on the abstract type plus those from fragments matching that member; the field's type is the union of those names (string form).
- A field (or fragment) carrying `@include` or `@skip` becomes an optional key.

- [ ] **Step 1: Write the failing tests**

```python
UNION_SDL = """
union SearchResult = Author | Book
interface Node { id: ID! }
type Author implements Node { id: ID! name: String! }
type Book implements Node { id: ID! title: String! }
type Query { search(q: String!): [SearchResult!]! node(id: ID!): Node }
"""

def test_union_members():
    op = 'query Search($q: String!) { search(q: $q) { __typename ... on Book { title } ... on Author { name } } }'
    text = generate_types(build_schema(UNION_SDL), [doc(op)], source_name="u", scalars={}, min_python=(3, 11)).text
    assert '"search": "list[SearchResult_search_Author | SearchResult_search_Book]",' in text
    assert 'SearchResult_search_Book = TypedDict("SearchResult_search_Book", {\n    "__typename": Literal["Book"],\n    "title": str,\n})' in text

def test_interface_common_fields_in_every_member(): ...  # node { id ... on Book { title } } → Author type has "id" only, Book has "id","title"
def test_named_fragment_inlined(): ...  # fragment B on Book { title } used via ...B
def test_include_skip_make_key_optional(): ...  # name @include(if: $x) → "name": NotRequired[str]
```

Note: nested names follow `<Op>Result_<key>_<Type>`, so for operation `Search` the names are `SearchResult_search_Author` and `SearchResult_search_Book`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_codegen.py -q`
Expected: FAIL on the new tests only

- [ ] **Step 3: Implement fragments, abstract types and conditional fields in `codegen.py`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_codegen.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/codegen.py packages/python/tests/test_consumer_codegen.py
git commit -m "feat(python): codegen for fragments, unions and interfaces"
```

---

### Task 9: Sync pipeline

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/sync.py`
- Test: `packages/python/tests/test_consumer_sync.py`

**Interfaces:**
- Consumes: `ConsumerConfig`, `SourceConfig`, `resolve_headers` (Task 2); `read_lockfile`, `update_source`, `LockEntry`, `hash_bytes`, `hash_artifact` (Task 3); `fetch_sdl` (Task 4); `discover_documents`, `extract_documents` (Task 5); `validate_documents`, `generated_paths` (Task 6); `generate_types` (Tasks 7–8); `write_atomic`.
- Produces:
  - `@dataclass(frozen=True) class SyncOutcome: source: str; status: Literal["updated", "unchanged", "failed"]; message: str`
  - `compute_inputs_hash(config: ConsumerConfig, source: SourceConfig, sdl_hash: str, documents: Sequence[Path]) -> str`
  - `render_artifacts(config: ConsumerConfig, source: SourceConfig, sdl: bytes) -> dict[Path, bytes]` — in-memory codegen output (empty when no codegen); raises `CodegenError` when documents have validation errors.
  - `sync_sources(config: ConsumerConfig, *, names: Sequence[str] | None = None, ci: bool = False, force: bool = False, environ: Mapping[str, str] | None = None) -> list[SyncOutcome]` — raises `ConfigError` for config problems (including an unset header variable); per-source fetch/codegen/custom failures become `failed` outcomes.

Behavior:
- `inputsHash` = SHA-256 of `json.dumps(material, sort_keys=True, separators=(",", ":"), ensure_ascii=False)` with `material = {"version": 1, "sdlHash": ..., "documents": [[display_path, hash_artifact(bytes)], ...sorted], "codegen": {"path", "scalars"} | None, "custom": {"command", "cwd", "outputs"} | None}`.
- Order per source: fetch (with `If-None-Match` = lock entry hash unless `force`; on 304 read the snapshot from disk, and refetch without `If-None-Match` if it is missing or its artifact hash differs) → short-circuit to `unchanged` when not `force`, hashes and `inputsHash` match the lock entry and every tracked artifact on disk matches → write snapshot bytes exactly → codegen → custom command through a shell (`cwd`, 5-minute timeout, inherited environment plus `SDL_BRIDGE_SOURCE`, absolute `SDL_BRIDGE_SDL_PATH`, and `SDL_BRIDGE_HASH`; terminate process group on POSIX timeout) → `update_source`. Any failure stops that source before the lockfile update.
- `artifacts` holds the snapshot (when `outputs.sdl` is set), the codegen file and custom outputs, each `hash_artifact` of disk bytes, keyed by display path (JS `runner.ts`). The cache snapshot (no `outputs.sdl`) is not in `artifacts`.
- `updatedAt` = UTC ISO-8601 with milliseconds and `Z`.

- [ ] **Step 1: Write the failing tests**

```python
def test_sync_writes_snapshot_types_and_lockfile(consumer_project, fake_upstream): ...
    # config with sdl + codegen; fake_upstream.sdl set; app/client.py with gql("query Ping { ping }")
    # → outcome "updated"; snapshot bytes == fake_upstream.sdl; types file contains "PingResult"; lockfile entry hashes match; inputsHash present
def test_second_sync_is_unchanged_and_sends_if_none_match(consumer_project, fake_upstream): ...
def test_force_rewrites(consumer_project, fake_upstream): ...
def test_document_change_regenerates_even_on_304(consumer_project, fake_upstream): ...
def test_503_fails_source_and_leaves_files_untouched(consumer_project, fake_upstream):
    # first sync ok, then fake_upstream.schema_status = 503, sync with force=True
    # → outcome "failed", snapshot and lockfile bytes identical to before   (Review Focus 2)
def test_invalid_operation_fails_codegen_and_skips_lockfile(consumer_project, fake_upstream): ...
def test_custom_command_runs_and_outputs_tracked(consumer_project, fake_upstream): ...  # cmd writes out.txt via sys.executable
def test_unset_header_variable_raises_config_error(consumer_project, fake_upstream): ...  # match="UPSTREAM_TOKEN"
def test_ci_flag_uses_ci_source(consumer_project, fake_upstream, tmp_path): ...  # ci_source file endpoint
def test_cache_snapshot_when_no_sdl_output(consumer_project, fake_upstream): ...  # .sdl-bridge/cache/upstream.schema.graphql, not in artifacts
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_sync.py -q`
Expected: FAIL

- [ ] **Step 3: Implement `sync.py`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_sync.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/sync.py packages/python/tests/test_consumer_sync.py
git commit -m "feat(python): consumer sync pipeline with lockfile short-circuit"
```

---

### Task 10: Check guard

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/guard.py`
- Test: `packages/python/tests/test_consumer_guard.py`

**Interfaces:**
- Consumes: `validate_source` (Task 6); `read_lockfile`, `hash_artifact` (Task 3); `probe_source` (Task 4); `render_artifacts`, `compute_inputs_hash` (Task 9); `Report`, `build_report`, `Diagnostic` (Task 1).
- Produces: `run_check(config: ConsumerConfig, *, names: Sequence[str] | None = None, ci: bool = False, stale_policy: StalePolicy | None = None, tamper_check: bool | None = None, artifacts: bool = False, environ: Mapping[str, str] | None = None) -> Report`

Behavior:
- Validation: `validate_source` per source.
- Tamper (when enabled): every path in the lock entry's `artifacts` → missing → `MISSING_ARTIFACT`; `hash_artifact` differs → `TAMPERED_ARTIFACT`. No lock entry → nothing to tamper-check.
- Stale: policy = CLI override, else source's, else config's. `off` skips. Others call `probe_source(select_endpoint(ci), ...)` and translate exactly as JS `staleDiagnostic` in `packages/js/packages/core/src/guard.ts` (severities per policy, health handling, "no lockfile entry" case), with hint `Run: sdl-bridge consumer sync --source <name>`. An unset header variable while probing → `CONFIG_ERROR` diagnostic for that source.
- `artifacts=True` (JS parity, `artifactFreshnessDiagnostics`): skipped when the source already has an error diagnostic from validation; returns nothing when the source has no `codegen` or the snapshot is missing; no inputs-hash comparison. `render_artifacts` from the local snapshot (failure → one `RUNTIME_ERROR`); per generated file, `STALE_ARTIFACT` listing the reasons: missing on disk, disk hash != generated hash, no lockfile entry for the path, or locked hash != generated hash.

- [ ] **Step 1: Write the failing tests**

```python
def test_clean_check_passes_offline(synced_project): ...      # fixture: consumer_project + one successful sync_sources; stale_policy="off" → exit 0
def test_crlf_checkout_is_not_tampered(synced_project):
    for path in (snapshot, types_file): path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))
    assert run_check(config, stale_policy="off").exit_code == 0          # Review Focus 4
def test_edited_generated_file_is_tampered(synced_project): ...  # exit 3, TAMPERED_ARTIFACT
def test_deleted_artifact_is_missing(synced_project): ...       # exit 3, MISSING_ARTIFACT
def test_if_reachable_passes_when_server_down(synced_project): ...  # fake_upstream stopped → exit 0, no diagnostics
def test_if_reachable_drift_exits_2(synced_project, fake_upstream): ...  # change fake_upstream.sdl → STALE_SOURCE error
def test_warn_drift_is_warning(synced_project, fake_upstream): ...
def test_strict_unreachable_exits_4(synced_project): ...
def test_strict_health_error_exits_4(synced_project, fake_upstream): ...  # health_status "error"
def test_artifacts_flag_detects_stale_codegen(synced_project): ...  # edit an operation in app/client.py → STALE_ARTIFACT exit 3
def test_invalid_operation_exit_1_beats_stale(synced_project, fake_upstream): ...
```

Add the `synced_project` fixture inside this test module (it builds on `consumer_project` and `fake_upstream`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_guard.py -q`
Expected: FAIL

- [ ] **Step 3: Implement `guard.py`**

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_guard.py -q`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/guard.py packages/python/tests/test_consumer_guard.py
git commit -m "feat(python): consumer check with tamper, stale and artifact guards"
```

---

### Task 11: `consumer` CLI group

**Files:**
- Create: `packages/python/src/sdl_bridge/consumer/cli.py`
- Modify: `packages/python/src/sdl_bridge/cli.py` (`cli.add_command(consumer)`)
- Test: `packages/python/tests/test_consumer_cli.py`

**Interfaces:**
- Consumes: `load_consumer_config`, `sync_sources`, `validate_all`, `run_check`, `format_report`.
- Produces: click group `consumer` with:
  - `sync [--source NAME]... [--ci] [--force]` — prints one line per outcome (`upstream: updated`, …); exit per Global Constraints.
  - `validate [--source NAME]... [--format text|json|github]` — exit `report.exit_code`.
  - `check [--source NAME]... [--ci] [--stale-policy off|warn|if-reachable|strict] [--offline] [--no-tamper-check] [--artifacts] [--format ...]` — `--offline` equals `--stale-policy off`; giving both with a different policy is a usage error (exit 5).
  - Any `ConfigError` / `LockfileError` → message on stderr, exit `5`. Unexpected exceptions → `RUNTIME_ERROR`, exit `5`.

- [ ] **Step 1: Write the failing tests**

```python
def test_help_lists_subcommands(): ...  # CliRunner: ["consumer", "--help"] shows sync, validate, check
def test_producer_commands_unchanged(): ...  # ["check", "--help"] still shows --snapshot
def test_validate_exit_1_and_json(consumer_project): ...  # invalid op → exit 1, json exitCode 1
def test_validate_offline_without_env(consumer_project, monkeypatch): ...  # header var unset → exit 0 (Review Focus 5)
def test_sync_unset_variable_exits_5(consumer_project, fake_upstream, monkeypatch):
    result = CliRunner().invoke(cli, ["consumer", "sync"])
    assert result.exit_code == 5 and "UPSTREAM_TOKEN" in result.stderr       # Review Focus 5
def test_sync_failure_exits_1(consumer_project, fake_upstream): ...  # schema_status 503
def test_check_github_format(consumer_project, fake_upstream): ...  # "::error file=app/client.py,line=" in stdout
def test_check_offline_flag(consumer_project): ...  # server never started → exit 0
def test_unknown_source_exits_5(consumer_project): ...
def test_no_config_exits_5(tmp_path, monkeypatch): ...
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_consumer_cli.py -q`
Expected: FAIL

- [ ] **Step 3: Implement `consumer/cli.py` and register it**

- [ ] **Step 4: Run the full Python suite**

Run: `cd packages/python && .venv/bin/pytest -q`
Expected: PASS (all existing tests included)

- [ ] **Step 5: Commit**

```bash
git add packages/python/src/sdl_bridge/consumer/cli.py packages/python/src/sdl_bridge/cli.py packages/python/tests/test_consumer_cli.py
git commit -m "feat(python): sdl-bridge consumer sync, validate and check commands"
```

---

### Task 12: pytest helper, pre-commit hook, docs

**Files:**
- Modify: `packages/python/src/sdl_bridge/testing.py`, `packages/python/src/sdl_bridge/__init__.py`
- Modify: `packages/python/.pre-commit-hooks.yaml`
- Modify: `README.md`, `packages/python/README.md`, `docs/DESIGN.md`
- Test: `packages/python/tests/test_testing_helpers.py`

**Interfaces:**
- Consumes: `load_consumer_config`, `validate_all`, `format_report`.
- Produces: `assert_operations_valid(source: str | None = None, *, config_dir: str | Path | None = None) -> None` — raises `AssertionError` whose message is the text-format report when the exit code is non-zero; lazily exported from `sdl_bridge` like the other helpers.

- [ ] **Step 1: Write the failing tests**

```python
def test_assert_operations_valid_passes(consumer_project): ...
def test_assert_operations_valid_lists_diagnostics(consumer_project):
    with pytest.raises(AssertionError, match="INVALID_OPERATION"): assert_operations_valid()
def test_exported_lazily(): from sdl_bridge import assert_operations_valid  # noqa
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/python && .venv/bin/pytest tests/test_testing_helpers.py -q`
Expected: FAIL

- [ ] **Step 3: Implement the helper and export**

- [ ] **Step 4: Add the hook and docs**

- `.pre-commit-hooks.yaml`: id `sdl-bridge-consumer-check`, name "Validate GraphQL operations against consumed schemas", `entry: sdl-bridge consumer check`, `language: python`, `pass_filenames: false`, `types_or: [python, graphql]`.
- `README.md`: a "Python consumer (backend-to-backend)" section after the JS/TS frontend quick start: config example from the spec (generic names), the `gql` identity marker, commands and exit codes, the self-contained fragment rule, the `-> Any` / `typing.cast` helper note, container notes (`--host 0.0.0.0 --allow-remote`, CI `--offline` or `ci_source`). Update the Packages table row for `sdl-bridge`.
- `packages/python/README.md`: short pointer to the root README section.
- `docs/DESIGN.md`: new section "10. Python Consumer" summarising config keys, commands, the fragment divergence and codegen rules, linking the spec.

- [ ] **Step 5: Run the full suite and the floor job locally**

Run: `cd packages/python && .venv/bin/pytest -q`
Expected: PASS

Run: `cd packages/python && uv venv -q -p 3.10 .venv-floor && VIRTUAL_ENV=.venv-floor uv pip install -q -e ".[dev]" "strawberry-graphql==0.328.0" "graphql-core==3.3.0" && .venv-floor/bin/pytest -q; rm -rf .venv-floor`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add packages/python/src/sdl_bridge/testing.py packages/python/src/sdl_bridge/__init__.py packages/python/.pre-commit-hooks.yaml README.md packages/python/README.md docs/DESIGN.md packages/python/tests/test_testing_helpers.py
git commit -m "feat(python): assert_operations_valid helper, pre-commit hook and consumer docs"
```
