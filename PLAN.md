# `sdl-bridge` Implementation Plan

**Spec:** `DESIGN.md` (binding authority)

## Global Constraints

1. **Zero Production Footprint:** `sdl-bridge` must never be imported by production application code.
2. **Core Owns Canonicalization:** Adapters only convert a framework object into a `graphql.GraphQLSchema`. Core `sdl-bridge` owns `lexicographic_sort_schema`, `print_schema`, LF normalization (`\r\n`/`\r` -> `\n`, strip trailing whitespace/newlines, append exactly one `\n`), UTF-8 without BOM, and 64-char lowercase hex SHA-256.
3. **Subprocess-Isolated Extraction:** Python reloads must run in a fresh short-lived worker subprocess (`sys.executable -m sdl_bridge.worker`); never use `importlib.reload()`. Preserve original `sys.stdout` for JSON IPC and redirect `sys.stdout = sys.stderr` before importing user code.
4. **Byte-Exact Hash Parity:** JS consumer hashes the exact UTF-8 SDL bytes received over the wire or from disk without re-printing via `graphql-js`.
5. **Atomic Disk Writes:** All generated `.graphql`, `.ts`, and `.sdl-bridge.lock.json` writes must write to a sibling temp file in the same directory and swap via atomic `rename`/`os.replace` (with a small retry loop on `EPERM`/`EBUSY` for Windows safety).
6. **Lockfile Path Normalization (Ruling):** All paths stored in `.sdl-bridge.lock.json` (`sdlPath` and `artifacts` keys) MUST be POSIX-normalized paths relative to the config file directory.
7. **Cache Fallback vs Tamper Check (Ruling):** When `outputs.sdl` is omitted and the cache fallback (`node_modules/.cache/sdl-bridge/<source>.schema.graphql`) is used, do NOT include the cache path in `lockfile.artifacts` tamper verification; offline `validate`/`check` fails with exit `5` if no local SDL exists.
8. **Per-Source Fragment Validation (Ruling):** Validate per-source operations with cross-file fragments without false `NoUnusedFragmentsRule` errors (validate a single combined `DocumentNode` per source while preserving per-definition `Source` coordinates, or attach only transitively referenced fragments).
9. **Static URL Detection (Ruling):** Detect static `.graphql`/`.gql` HTTP URLs via `new URL(url).pathname` (handling signed query strings).
10. **Startup Readiness (Ruling):** `sdl-bridge serve` runs initial extraction during lifespan startup before serving, and `/v1/schema.graphql` returns `503` whenever `status` is `"initializing"` or `"error"` with no last-known-good SDL.
11. **Protocol Schema Completeness (Ruling):** `protocol/v1-schema.json` includes `$defs` for `healthResponse`, `metaResponse`, `lockfileV1`, AND the 4 SSE event payloads (`connectedEvent`, `schemaUpdatedEvent`, `schemaErrorEvent`, `heartbeatEvent`).
12. **Network Safety:** `sdl-bridge serve` defaults to `127.0.0.1:4099` and MUST exit `1` immediately if bound to any non-loopback host without `--allow-remote`.

---

## Task 1: Shared Protocol & Python Core + `[strawberry]` Plugin

**Spec reference:** `DESIGN.md` Sections 3, 4, 7, and 8 (Phase 1).

**Deliverables:**
- `protocol/v1-schema.json`: Complete JSON Schema (draft 2020-12) with `$defs` for `sha256`, `status`, `errorInfo`, `healthResponse`, `metaResponse`, `lockfileV1`, `connectedEvent`, `schemaUpdatedEvent`, `schemaErrorEvent`, `heartbeatEvent`.
- `packages/python/pyproject.toml`: `hatchling` build backend, `sdl-bridge` core dependencies (`graphql-core`, `watchfiles`, `click`, `starlette`, `uvicorn`, `tomli` for <3.11), optional extra `strawberry = ["strawberry-graphql>=0.200.0"]`, `dev` extra (`pytest`, `pytest-asyncio`, `httpx`, `strawberry-graphql`), script `sdl-bridge = "sdl_bridge.cli:main"`, and entry points `sdl_bridge.adapters` (`strawberry`, `graphql_core`).
- `packages/python/.pre-commit-hooks.yaml` per Section 4.8.
- `packages/python/src/sdl_bridge/`:
  - `__init__.py` (`__version__`, re-export testing helpers)
  - `errors.py` (structured exception hierarchy: `SdlBridgeError`, `AdapterNotFoundError`, `AdapterUnavailableError`, `UnsupportedSchemaError`, `ExtractionError`, `ConfigError`)
  - `canonical.py` (`canonicalize_schema(schema, sort_schema=True) -> CanonicalResult(sdl, hash, sdl_bytes)`, atomic file writer with Windows retry)
  - `adapters/base.py` (`AdapterResult`, `SchemaAdapter` Protocol)
  - `adapters/graphql_core.py` (`GraphQLCoreAdapter`, priority 10)
  - `adapters/strawberry.py` (`StrawberryAdapter`, priority 100, `install_hint='pip install "sdl-bridge[strawberry]"'`, `_schema` extraction with `build_schema(str(obj))` fallback)
  - `adapters/registry.py` (`entry_points(group="sdl_bridge.adapters")` discovery, explicit `--adapter`, `--adapter auto` with actionable missing-extra detection for `strawberry.`)
  - `config.py` (`[tool.sdl_bridge]` loader from `pyproject.toml` + CLI override merge)
  - `worker.py` (isolated subprocess `python -m sdl_bridge.worker`, stdout/stderr redirection, `--pythonpath`, `--env-file`, callable zero-arg factory support, `validate_schema`, JSON envelope output)
  - `watcher.py` (`watchfiles.awatch` single-flight reload coordinator, debounce, error retention with `last_known_good`, no-op suppression, recovery from error, bounded per-client SSE fan-out queues)
  - `server.py` (Starlette + Uvicorn `/v1/health`, `/v1/meta`, `/v1/schema.graphql` with `ETag`/`If-None-Match`/`304`/`503`, `/v1/events` SSE with `connected`, `schema_updated`, `schema_error`, `heartbeat` every 15s, loopback-only safety lockout unless `--allow-remote`, localhost CORS regex)
  - `cli.py` (`serve`, `export`, `hash`, `check` with `--snapshot` & `--no-breaking-against`, `adapters` with `--json`, exact exit codes)
  - `testing.py` (`ExtractedSchema`, `extract_schema`, `assert_schema_valid`, `assert_schema_matches_snapshot`, `assert_no_breaking_changes`)
- `packages/python/tests/`:
  - `test_canonical.py`, `test_adapters.py`, `test_worker.py`, `test_server_sse.py`, `test_cli.py`, `test_testing_helpers.py`

**Verification:**
- Install in a local venv (`uv venv` + `uv pip install -e ".[dev]"` in `packages/python`).
- `pytest` passes with pristine output.
- `sdl-bridge adapters` lists `strawberry` and `graphql_core`.
- `sdl-bridge serve --host 0.0.0.0` exits `1` without `--allow-remote`.

---

## Task 2: JS Core, Lockfile & Multi-Source Watcher

**Spec reference:** `DESIGN.md` Sections 5.1, 5.2, 5.3, 5.5 (watch & sync), 7, and 8 (Phase 2).

**Deliverables:**
- `packages/js/` pnpm workspace:
  - `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json` (TypeScript strict mode, ESM, Node 20+, Vitest)
- `packages/js/packages/core` (`@sdl-bridge/core`):
  - `src/index.ts`, `src/config.ts` (`defineConfig`, `jiti` loader searching upward for `sdl-bridge.config.{ts,mts,mjs,js,json}` + validation)
  - `src/hash.ts` (byte-exact SHA-256 over `Buffer`/`Uint8Array`)
  - `src/atomic-fs.ts` (sibling temp file + atomic `rename` with retry on `EPERM`/`EBUSY`)
  - `src/lockfile.ts` (lockfile v1 read/write, POSIX-normalized relative paths, coordinator mutex)
  - `src/connectors/http.ts` (SSE streaming `fetch`, `If-None-Match`/`304`, jittered exponential backoff `500ms` base / `2x` / `10s` cap / `±20%` jitter, catch-up fetch on reconnect, static `.graphql`/`.gql` pathname detection + ETag polling fallback)
  - `src/connectors/file.ts` (`chokidar` watcher with `awaitWriteFinish` / 200ms debounce)
  - `src/connectors/command.ts` (subprocess stdout capture + optional `watchPaths`)
  - `src/pipeline/runner.ts` (per-source serial coalescing queue, hash short-circuit checking lockfile + disk artifact hashes, SDL output or cache fallback)
  - `src/coordinator.ts` (`BridgeCoordinator` managing parallel isolated sources + clean shutdown)
- `packages/js/packages/cli` (`@sdl-bridge/cli`):
  - `src/index.ts` (`watch` and `sync` commands with `--config`, `--source`, `--ci`, `--force`, `--log-level`)
- Comprehensive Vitest unit/integration tests covering SSE reconnect + catch-up, ETag `304`, parallel sources with isolated failure, serial per-source coalescing, atomic writes, POSIX relative lockfile paths, and hash short-circuiting.

**Verification:**
- `pnpm install` and `pnpm test` pass in `packages/js`.

---

## Task 3: Codegen Integration, Custom Hook & Bundler Plugin

**Spec reference:** `DESIGN.md` Sections 5.1, 5.3 step 6, 5.4, 7, and 8 (Phase 3).

**Deliverables:**
- `packages/js/packages/core/src/pipeline/codegen.ts`:
  - Lazy dynamic `import("@graphql-codegen/cli")` with clear install hint (`npm i -D @graphql-codegen/cli`) when absent.
  - Supports both `configFile` (overriding `schema`) and inline `generates` + `options`.
  - Calls `generate(config, false)` to get `{ filename, content }[]` in memory and writes each output via `atomic-fs.ts`.
- `packages/js/packages/core/src/pipeline/custom.ts`:
  - Executes `custom.command` with `SDL_BRIDGE_SOURCE`, `SDL_BRIDGE_SDL_PATH`, `SDL_BRIDGE_HASH` env vars; fails on non-zero exit; hashes `custom.outputs` for lockfile tracking.
- Wire `codegen` and `custom` into `pipeline/runner.ts` in exact order (`outputs.sdl` -> `outputs.codegen` -> `outputs.custom` -> lockfile).
- `packages/js/packages/unplugin` (`@sdl-bridge/unplugin`):
  - `src/index.ts`, `src/vite.ts`, `src/webpack.ts`, `src/rspack.ts`, `src/rollup.ts`.
  - Dev mode (`watchInDev: true`): boots `BridgeCoordinator.start()` once and closes cleanly on server close / `SIGINT` / `SIGTERM`.
  - Build mode (`validateOnBuild: false` by default): completely inactive when false; hooks into offline `validate()` when true (will call `@sdl-bridge/core`'s validator once Task 4 lands, or clean stub/interface ready for Task 4).
- Tests verifying:
  - `outputs.sdl`-only projects work without `@graphql-codegen/cli` installed.
  - `outputs.codegen` generates valid `.ts` files atomically and records their hashes in `.sdl-bridge.lock.json`.
  - `outputs.custom` runs with expected env vars and tracks output hashes.
  - Vite dev-server lifecycle test confirms watcher starts and closes cleanly.

**Verification:**
- `pnpm test` passes across all workspace packages in `packages/js`.

---

## Task 4: Offline Validator, Pre-Commit Guard & Formatters

**Spec reference:** `DESIGN.md` Sections 5.5 (`validate` & `check`), 6, 7, and 8 (Phase 4).

**Deliverables:**
- `packages/js/packages/core/src/validator/pluck.ts`:
  - Discovers `source.documents` via `fast-glob` (ignoring `node_modules`, `.git`, `dist`, and the source's own generated output paths).
  - Extracts `.graphql`/`.gql` raw text (`1:1`) and `.ts`/`.tsx`/`.js`/`.jsx`/`.mts`/`.mjs`/`.vue` tagged templates (`gql`, `graphql`, or configured `tagNames`) via `@graphql-tools/graphql-tag-pluck` (with reliable `.vue` `<script>` / `<script setup>` line/col offset handling).
  - Detects unresolvable `${...}` dynamic interpolations unless annotated with `# sdl-bridge-ignore` (emits warning, or error when `failOnWarnings: true`).
- `packages/js/packages/core/src/validator/validate.ts`:
  - Loads local SDL (`outputs.sdl.path` or cache fallback; exit `5` if missing/malformed).
  - Parses blocks with exact `file:line:col` mapping, checks duplicate operation/fragment names per source, validates operations with cross-file fragments (without false `NoUnusedFragmentsRule` errors).
- `packages/js/packages/core/src/guard.ts`:
  - `check()` orchestrator: always-on `validate` (exit `1`), `tamperCheck` (exit `3`), `stalePolicy` (`off`, `warn`, `if-reachable`, `strict` with 1500ms probe timeout, exit `2` on drift, exit `4` on unreachable under `strict`), `--ci` + `ciSource` routing, exit `5` on config/runtime error.
- Wire `validateOnBuild: true` in `@sdl-bridge/unplugin` to `@sdl-bridge/core`'s `validate()`.
- `packages/js/packages/cli/src/formatters.ts` (`text`, `json`, `github` workflow annotations) and wire `validate` + `check` commands in `packages/js/packages/cli/src/index.ts`.
- Comprehensive Vitest tests covering `.graphql`, `.gql`, `.ts`, `.tsx`, `.js`, `.vue` (`<script setup>` & `<script>`) line/col accuracy, cross-file fragments, `# sdl-bridge-ignore`, tamper detection, all 4 `stalePolicy` modes, `--ci` + `ciSource`, formatters, and exit codes `0`–`5`.

**Verification:**
- `pnpm test` passes across all workspace packages in `packages/js`.

---

## Task 5: Cross-Language End-to-End Integration & Examples

**Spec reference:** `DESIGN.md` Sections 7 and 8 (Phase 5 & Mandatory Acceptance Test Matrix #1–#13).

**Deliverables:**
- Runnable examples under `examples/`:
  - `examples/polyrepo-backend-strawberry/` (minimal Strawberry schema + `pyproject.toml`)
  - `examples/polyrepo-frontend-ts/` (`sdl-bridge.config.ts` with `@graphql-codegen` + `.ts`/`.vue` operations)
  - `examples/polyrepo-frontend-graphql/` (`sdl-bridge.config.ts` with raw `.graphql` files only)
- Automated cross-language E2E test suite spawning real Python `sdl-bridge serve` (Strawberry) alongside `@sdl-bridge/cli` (`watch`, `sync`, `validate`, `check`), verifying all 13 items in the Mandatory Acceptance Test Matrix (including syntax error mid-edit + recovery, user `print()` isolation, multi-source partial outage, HMR write-loop prevention, offline pre-commit, tampering exit `3`, `.vue`/`.ts` line numbers, non-loopback safety, and `--ci --stale-policy strict` with `ciSource`).

**Verification:**
- Python `pytest`, JS `pnpm test`, and the cross-language E2E test suite all pass with pristine output.
