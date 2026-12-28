# `sdl-bridge` — Technical Design & Implementation Specification

**Version:** 1.0.0  
**Python Package (PyPI):** `sdl-bridge` (optional extra: `sdl-bridge[strawberry]`)  
**JavaScript Packages (npm):** `@sdl-bridge/core`, `@sdl-bridge/cli`, `@sdl-bridge/unplugin`  
**Audience:** Coding agent / engineering implementation blueprint  

---

## 1. Executive Summary & Architectural Frame

`sdl-bridge` is a general-purpose, dev-only GraphQL SDL synchronization and validation tool that eliminates backend-to-frontend schema drift caused by manual schema copying.

During development, the Python backend runs an isolated dev watcher that exports a canonicalized GraphQL SDL over a local HTTP/SSE contract. One or more JS/TS frontend consumers subscribe to one or more schema sources, atomically update configurable artifacts (raw `.graphql` SDL files, `@graphql-codegen/cli` TypeScript outputs, or custom commands), and enforce always-on offline GraphQL operation validation plus optional staleness/tamper guards in pre-commit hooks and CI.

### Locked Architectural Decisions

| Pillar | Decision |
|---|---|
| **Repo Topology** | Supports both **polyrepo** (committed frontend SDL/codegen snapshots by default for offline builds, Docker builds, and `git bisect`) and **monorepo** (local file/command sources, optional gitignored outputs). |
| **Python Side** | Strict dev-dependency core package `sdl-bridge` with pluggable framework adapters via optional extras (`sdl-bridge[strawberry]`) and Python `entry_points` (`sdl_bridge.adapters`). Zero imports in production runtime code. Framework-agnostic (Flask, FastAPI, Django, Starlette, etc.). |
| **JS/TS Side** | Multi-source watcher CLI (`@sdl-bridge/cli`) + bundler plugin (`@sdl-bridge/unplugin` targeting Vite, Webpack, Rspack, Rollup) backed by shared engine `@sdl-bridge/core`. |
| **Artifacts** | Per-source configurable outputs: canonical `.graphql` snapshot, TypeScript types/operations via `@graphql-codegen/cli` programmatic API (optional peer dependency), and custom command escape hatch. |
| **Pre-Commit & CI** | **Always-on:** offline validation of frontend GraphQL operations in standalone `.graphql`/`.gql` files and tagged templates inside `.ts`/`.tsx`/`.js`/`.jsx`/`.mts`/`.mjs`/`.vue`. **Optional:** staleness check (`off`, `warn`, `if-reachable`, `strict`) with optional `ciSource` fallback per target. |

### Non-Negotiable Engineering Invariants

1. **Zero Production Footprint:** `sdl-bridge` must never be imported by production application code. The CLI inspects and extracts the backend schema externally.
2. **Core Owns Canonicalization:** Framework adapters only convert a framework object into a `graphql.GraphQLSchema`. Core `sdl-bridge` owns lexicographic sorting, LF normalization, UTF-8 encoding, and SHA-256 hashing so wire behavior is identical across Strawberry and all future plugins.
3. **Subprocess-Isolated Extraction:** Python reloads must run inside a fresh short-lived worker subprocess on every change. Never use `importlib.reload()`, which silently corrupts transitive imports and Strawberry type registries.
4. **Byte-Exact Hash Parity:** The JS consumer hashes the exact UTF-8 SDL bytes received over the wire without re-printing via `graphql-js`. For `file` and `command` sources it only converts CRLF to LF first, so the hash does not depend on the operating system or git settings. This prevents false drift caused by minor printer formatting differences between `graphql-core` and `graphql-js`.
5. **Atomic Disk Writes:** All generated `.graphql`, `.ts`, and `.sdl-bridge.lock.json` writes must write to a sibling temporary file in the same directory and swap via atomic `rename`, ensuring IDEs, `tsc`, and bundlers never read partial files.
6. **Offline-Safe Polyrepo Commits:** Default frontend pre-commit validation operates strictly against committed local SDL snapshots so polyrepo developers can commit offline without running the backend server.

---

## 2. System Workflows

### 2.1 Local Development Sync Flow

1. Developer starts `sdl-bridge serve` inside the backend repo (dev environment).
2. Supervisor spawns a worker subprocess, discovers the adapter (`strawberry` via `sdl_bridge.adapters`), extracts `GraphQLSchema`, canonicalizes the SDL, computes SHA-256, and caches the result in memory.
3. Developer runs `sdl-bridge watch` or starts the frontend dev server with `@sdl-bridge/unplugin`.
4. Each configured frontend source runs `GET /v1/schema.graphql` with `If-None-Match` (from `.sdl-bridge.lock.json`) and opens `GET /v1/events` (SSE).
5. On backend Python file save, `watchfiles` debounces (`250ms`), runs a fresh worker subprocess, compares the new hash against the previous hash, and broadcasts `event: schema_updated` over SSE.
6. The frontend connector for that source fetches the new SDL, short-circuits if the disk state and lockfile already match, otherwise executes that source's artifact pipeline (`outputs.sdl` -> `outputs.codegen` -> `outputs.custom`) and atomically updates `.sdl-bridge.lock.json`.

### 2.2 Offline Pre-Commit Flow (Polyrepo Default)

1. Git `pre-commit` invokes `sdl-bridge check`.
2. For each configured source, `@sdl-bridge/core` loads the local SDL snapshot (`outputs.sdl.path` or cache fallback).
3. Always-on validator extracts operations from `.graphql`/`.gql` files and `gql`/`graphql` tagged templates across `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.mjs`, and `.vue` files, merges per-source fragments, and validates against the local SDL.
4. Tamper checker (`tamperCheck: true`) hashes local SDL and tracked generated outputs on disk and verifies exact parity with `.sdl-bridge.lock.json`.
5. Under default `stalePolicy: "if-reachable"`, the CLI probes the dev source with a `1500ms` timeout. If unreachable (backend stopped), it logs an info message and passes. If reachable and the remote hash differs from the lockfile, or the lockfile has no entry for the source, it fails with exit code `2`.

### 2.3 CI Strict Drift Flow (Optional)

1. CI runs `sdl-bridge check --ci --stale-policy strict --format github`.
2. For any source defining `ciSource`, the resolver uses `ciSource` instead of localhost `source`.
3. Operation validation, tamper verification, and remote hash comparison must all pass. Any drift (`2`) or unreachable CI source (`4`) fails the pipeline.

---

## 3. Wire Protocol & Canonicalization Contract (`v1`)

The wire contract is framework-agnostic so future Python plugins (`ariadne`, `graphene`, third-party adapters) interoperate with `@sdl-bridge/*` without client changes.

### 3.1 Canonical SDL Rules (Core Producer Responsibility)

1. Obtain `graphql.GraphQLSchema` from the active adapter.
2. When `sort_schema=True` (default), apply `graphql.lexicographic_sort_schema(schema)` so field, argument, enum, and type ordering is deterministic across Python import orders.
3. Print SDL via `graphql.print_schema(schema)`.
4. Replace `\r\n` and `\r` with `\n`, strip trailing whitespace/newlines at EOF, append exactly one trailing `\n`, and encode as UTF-8 without BOM.
5. Compute `hash = hashlib.sha256(canonical_bytes).hexdigest()` (64-character lowercase hex).

Adapters may supply framework-printed SDL (Strawberry sets `AdapterResult.sdl`
from `str(schema)`). When that SDL carries applied directives the core schema
does not retain, or has with different arguments, core merges them — along with
any missing directive/type definitions — into a deterministic AST before sorting and hashing, so `@oneOf`
and federation `@key` / `@link` applications survive canonicalization. With no
new applications, canonicalization stays on the core path and hashes are
unchanged. The supported printer range starts at graphql-core 3.3
(`graphql-core>=3.3.0`), alongside `strawberry-graphql>=0.328.0`.

### 3.2 Network Safety Defaults

- **Default bind:** `127.0.0.1:4099`.
- **Remote bind lockout:** Binding to any non-loopback address (`0.0.0.0`, LAN IP, `::`, etc.) MUST fail immediately with exit code `1` unless `--allow-remote` is explicitly passed, in which case a high-visibility security warning is logged.
- **CORS:** Default allowed origins match `^http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$`. Additional origins require explicit config/flag.

### 3.3 HTTP & SSE Endpoints

| Method & Path | Content-Type | Headers & Behavior |
|---|---|---|
| `GET /v1/health` | `application/json` | Liveness probe returning `protocolVersion`, `sourceId`, `status` (`"initializing" \| "ready" \| "error"`), and `hash` (`string \| null`). |
| `GET /v1/meta` | `application/json` | Full metadata snapshot including `adapter`, `adapterVersion`, `coreVersion`, `updatedAt` (ISO-8601 UTC), `sdlBytes`, and structured `error` object if last reload failed. |
| `GET /v1/schema.graphql` | `text/plain; charset=utf-8` | Canonical SDL bytes. Response headers: `ETag: "sha256-<hash>"`, `X-SDL-Hash: <hash>`, `X-SDL-Protocol: 1`, `X-SDL-Source-Id: <sourceId>`, `Cache-Control: no-store`. If `If-None-Match` matches current `ETag`, respond `304 Not Modified` with empty body and same `ETag`/`X-SDL-Hash`. Respond `503 Service Unavailable` with JSON error body only when initial extraction failed and no last-known-good SDL exists. |
| `GET /v1/events` | `text/event-stream` | Long-lived SSE stream (`Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`). Immediately sends `event: connected`, then pushes `schema_updated`, `schema_error`, and `heartbeat` every `15s`. |

### 3.4 SSE Event Wire Format

```text
event: connected
data: {"protocolVersion":1,"sourceId":"billing-api","adapter":"strawberry","status":"ready","hash":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","updatedAt":"2026-12-09T09:15:00Z"}

event: schema_updated
data: {"sourceId":"billing-api","hash":"4a7d1ed414474e4033ac29ccb8653d9b4a7d1ed414474e4033ac29ccb8653d9b","previousHash":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08","updatedAt":"2026-12-09T09:16:12Z"}

event: schema_error
data: {"sourceId":"billing-api","message":"SyntaxError: invalid syntax (app/graphql/types.py, line 42)","traceback":"Traceback (most recent call last):\n...","servingLastKnownGood":true,"hash":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"}

event: heartbeat
data: {"ts":"2026-12-09T09:16:27Z"}
```

### 3.5 Shared Protocol JSON Schema (`protocol/v1-schema.json`)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://sdl-bridge.dev/protocol/v1-schema.json",
  "title": "sdl-bridge Protocol v1 Schemas",
  "$defs": {
    "sha256": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "status": {
      "type": "string",
      "enum": ["initializing", "ready", "error"]
    },
    "errorInfo": {
      "type": "object",
      "additionalProperties": false,
      "required": ["type", "message", "traceback", "occurredAt"],
      "properties": {
        "type": { "type": "string" },
        "message": { "type": "string" },
        "traceback": { "type": "string" },
        "occurredAt": { "type": "string", "format": "date-time" }
      }
    },
    "healthResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": ["protocolVersion", "sourceId", "status", "hash"],
      "properties": {
        "protocolVersion": { "const": 1 },
        "sourceId": { "type": "string", "minLength": 1 },
        "status": { "$ref": "#/$defs/status" },
        "hash": { "oneOf": [{ "$ref": "#/$defs/sha256" }, { "type": "null" }] }
      }
    },
    "metaResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "protocolVersion",
        "sourceId",
        "adapter",
        "adapterVersion",
        "coreVersion",
        "status",
        "hash",
        "updatedAt",
        "sdlBytes",
        "error"
      ],
      "properties": {
        "protocolVersion": { "const": 1 },
        "sourceId": { "type": "string", "minLength": 1 },
        "adapter": { "type": ["string", "null"] },
        "adapterVersion": { "type": ["string", "null"] },
        "coreVersion": { "type": "string" },
        "status": { "$ref": "#/$defs/status" },
        "hash": { "oneOf": [{ "$ref": "#/$defs/sha256" }, { "type": "null" }] },
        "updatedAt": { "type": ["string", "null"], "format": "date-time" },
        "sdlBytes": { "type": ["integer", "null"], "minimum": 0 },
        "error": { "oneOf": [{ "$ref": "#/$defs/errorInfo" }, { "type": "null" }] }
      }
    },
    "lockfileV1": {
      "type": "object",
      "additionalProperties": false,
      "required": ["lockfileVersion", "sources"],
      "properties": {
        "lockfileVersion": { "const": 1 },
        "sources": {
          "type": "object",
          "additionalProperties": {
            "type": "object",
            "additionalProperties": false,
            "required": ["sdlHash", "sdlPath", "updatedAt", "artifacts"],
            "properties": {
              "sdlHash": { "$ref": "#/$defs/sha256" },
              "sdlPath": { "type": "string", "minLength": 1 },
              "updatedAt": { "type": "string", "format": "date-time" },
              "artifacts": {
                "type": "object",
                "additionalProperties": { "$ref": "#/$defs/sha256" }
              }
            }
          }
        }
      }
    }
  }
}
```

---

## 4. Python Package Specification (`sdl-bridge` + `sdl-bridge[strawberry]`)

### 4.1 Packaging, Extras & Entry Points (`packages/python/pyproject.toml`)

```toml
[build-system]
requires = ["hatchling>=1.25.0"]
build-backend = "hatchling.build"

[project]
name = "sdl-bridge"
version = "0.1.0"
description = "Dev-only automatic GraphQL SDL server, exporter, and schema guard with pluggable framework adapters"
requires-python = ">=3.10"
dependencies = [
  "graphql-core>=3.3.0,<4",
  "watchfiles>=0.24.0",
  "click>=8.1.0",
  "starlette>=0.38.0",
  "uvicorn>=0.30.0",
  "tomli>=2.0.1; python_version < '3.11'",
]

[project.optional-dependencies]
strawberry = ["strawberry-graphql>=0.328.0"]
dev = [
  "pytest>=8.0.0",
  "pytest-asyncio>=0.24.0",
  "httpx>=0.27.0",
  "strawberry-graphql>=0.328.0",
]

[project.scripts]
sdl-bridge = "sdl_bridge.cli:main"

[project.entry-points."sdl_bridge.adapters"]
strawberry = "sdl_bridge.adapters.strawberry:StrawberryAdapter"
graphql_core = "sdl_bridge.adapters.graphql_core:GraphQLCoreAdapter"
```

### 4.2 Plugin Adapter Contract (`sdl_bridge.adapters.base`)

```python
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol
from graphql import GraphQLSchema


@dataclass(frozen=True)
class AdapterResult:
    schema: GraphQLSchema
    adapter_name: str
    adapter_version: str | None = None
    sdl: str | None = None  # Framework-printed SDL, when available


class SchemaAdapter(Protocol):
    name: str
    priority: int  # Higher runs earlier during auto-detection (strawberry=100, graphql_core=10)
    install_hint: str | None

    def is_available(self) -> bool:
        """Return True if the adapter's optional framework library is importable."""
        ...

    def can_handle(self, target_obj: Any) -> bool:
        """Return True if target_obj belongs to this adapter."""
        ...

    def to_graphql_schema(self, target_obj: Any) -> AdapterResult:
        """Convert target_obj into a standard graphql-core GraphQLSchema."""
        ...
```

`sdl` carries framework-printed SDL so core can recover applied directives that
the `GraphQLSchema` object drops: `StrawberryAdapter` populates it from
`str(schema)` (including the resilient `build_schema` fallback path), while the
`graphql_core` adapter leaves it unset.

#### Adapter Registry & Resolution Rules (`sdl_bridge.adapters.registry`)

1. Discover all adapters via `importlib.metadata.entry_points(group="sdl_bridge.adapters")`, instantiate each class, and sort descending by `priority`.
2. **Explicit adapter (`--adapter <name>`):**
   - Look up adapter by `name`. If missing, raise `AdapterNotFoundError` listing all discovered adapter names.
   - If `not adapter.is_available()`, raise `AdapterUnavailableError` containing `adapter.install_hint` (e.g., `pip install "sdl-bridge[strawberry]"`).
   - Verify `adapter.can_handle(obj)` and invoke `adapter.to_graphql_schema(obj)`.
3. **Auto-detection (`--adapter auto`, default):**
   - Iterate available adapters in priority order; use the first where `can_handle(obj)` returns `True`.
   - If no available adapter matches, inspect `type(obj).__module__` and `type(obj).__qualname__` against known unavailable extras (e.g., module prefix `"strawberry."`) and raise an actionable error: `Detected Strawberry schema, but the strawberry extra is not installed. Run: pip install "sdl-bridge[strawberry]"`.
   - Otherwise raise `UnsupportedSchemaError` listing detected type and available adapters.

#### Built-in Adapters

- **`StrawberryAdapter` (`name="strawberry"`, `priority=100`, `install_hint='pip install "sdl-bridge[strawberry]"'`):**
  - `is_available()`: checks `importlib.util.find_spec("strawberry") is not None`.
  - `can_handle(obj)`: imports `strawberry` lazily and returns `isinstance(obj, strawberry.Schema)`.
  - `to_graphql_schema(obj)`: extracts `obj._schema` if it is a `graphql.GraphQLSchema`, with a resilient fallback to `graphql.build_schema(str(obj))` in case a future Strawberry release renames `_schema`. Reports `getattr(strawberry, "__version__", None)`.
- **`GraphQLCoreAdapter` (`name="graphql_core"`, `priority=10`, `install_hint=None`):**
  - `is_available()`: always `True`.
  - `can_handle(obj)`: returns `isinstance(obj, graphql.GraphQLSchema)`.
  - `to_graphql_schema(obj)`: returns `AdapterResult(schema=obj, adapter_name="graphql_core", adapter_version=graphql.__version__)`.

### 4.3 Target Resolution & Project Config (`[tool.sdl_bridge]`)

```toml
# Consumer backend pyproject.toml
[tool.sdl_bridge]
target = "app.graphql.schema:schema" # or zero-arg factory "app.graphql.schema:create_schema"
adapter = "auto"                     # "auto" | "strawberry" | "graphql_core" | custom entry point
source_id = "core-api"               # default: project directory name or pyproject project.name
host = "127.0.0.1"
port = 4099
watch_paths = ["app"]                # default: ["."]
ignore_globs = ["**/__pycache__/**", "**/.venv/**", "**/.git/**", "**/tests/**"]
sort_schema = true
snapshot_path = "schema.graphql"     # optional backend contract snapshot
env_file = ".env"                    # optional dotenv loaded inside worker subprocess
worker_timeout_s = 15.0
debounce_ms = 250
```

CLI flags always override `[tool.sdl_bridge]` values. Relative `watch_paths`,
`snapshot_path`, `env_file`, `pythonpath` and `ignore_globs` refer to the
directory of `pyproject.toml`; paths in CLI flags refer to the current directory.
`ignore_globs` never match directories above the project. For a watched directory
outside the project, they refer to that directory.

### 4.4 Subprocess Worker IPC Contract (`sdl_bridge.worker`)

1. Supervisor starts the worker in a new `sys.executable` process with `--target <target> --adapter <adapter> [--no-sort] [--pythonpath <path>] [--env-file <path>]` with `timeout=worker_timeout_s`. The worker imports its own dependencies before it adds the current directory and `--pythonpath` to `sys.path`, so user packages with the same name (such as `graphql/`) cannot replace them.
2. Before importing user code, `worker.py`:
   - Preserves the original `sys.stdout` stream handle as `_protocol_out`.
   - Redirects `sys.stdout = sys.stderr` so arbitrary `print()` calls or app logger output during schema import never corrupt JSON IPC.
   - Prepends `--pythonpath` entries to `sys.path` and parses `--env-file` (simple `KEY=VALUE` parser without mutating parent env, skipping already-set env vars unless overridden).
3. Imports `module_path:attr_name`. If `callable(obj)` and not already handled by an adapter, invokes `obj()` with zero arguments.
4. Resolves adapter -> `GraphQLSchema` -> validates via `graphql.validate_schema` -> runs `canonicalize_schema()`.
5. Writes exactly one JSON object to `_protocol_out` and exits `0` on success or `1` on structured extraction error:

```json
// Success envelope
{
  "ok": true,
  "sdl": "type Query {\n  hello: String!\n}\n",
  "hash": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "sdlBytes": 31,
  "adapter": "strawberry",
  "adapterVersion": "0.260.0"
}

// Error envelope
{
  "ok": false,
  "error": {
    "type": "SyntaxError",
    "message": "invalid syntax (app/graphql/types.py, line 42)",
    "traceback": "Traceback (most recent call last):\n..."
  }
}
```

### 4.5 Watcher & Fault-Tolerant State Machine (`watcher.py` & `server.py`)

- **Initial startup:** Runs worker once before opening HTTP listeners (or immediately on lifespan start). If initial load fails, server STILL starts in `status="error"` (`hash=null`, `/v1/schema.graphql` returns `503`) so developers can fix the syntax error and have it recover live without restarting the server.
- **File changes:** `watchfiles.awatch` monitors `watch_paths` (filtering `ignore_globs` and `.py` / configured extensions), debounced by `debounce_ms`.
- **Single-flight reload:** Only one worker executes at a time; if additional file edits arrive while a worker is active, set a `rerun_requested` flag and trigger one trailing extraction immediately after completion.
- **Error retention:** When a reload fails after a previously healthy state, retain `last_known_good_sdl` and `last_known_good_hash`, set `status="error"`, store `error`, and broadcast `event: schema_error` with `"servingLastKnownGood": true`.
- **No-op suppression:** When a reload succeeds with `new_hash == current_hash` and `previous_status == "ready"`, do NOT emit `schema_updated`. If recovering from `status == "error"` to the same hash, transition `status` back to `"ready"` and emit `schema_updated` (or status recovery event) so clients clear error banners.
- **SSE fan-out:** Maintain a set of per-client bounded `asyncio.Queue(maxsize=32)` subscribers; drop/close slow dead consumers cleanly on disconnect.

### 4.6 Python CLI Commands (`sdl-bridge`)

| Command | Flags | Behavior & Exit Codes |
|---|---|---|
| `sdl-bridge serve [TARGET]` | `--adapter`, `--source-id`, `--host`, `--port`, `--allow-remote`, `--watch PATH` (repeatable), `--env-file`, `--no-sort`, `--cors-origin` | Starts watcher + Starlette/Uvicorn HTTP/SSE server. Exit `0` on graceful shutdown, `1` on config/security error. |
| `sdl-bridge export [TARGET]` | `-o/--output PATH` (default `-` stdout), `--adapter`, `--env-file`, `--no-sort` | Headless one-shot extraction via worker. Writes atomically to `PATH`. Exit `0` success, `1` extraction error. |
| `sdl-bridge hash [TARGET]` | `--adapter`, `--env-file`, `--no-sort` | Prints 64-char SHA-256 hash to stdout. Exit `0` success, `1` extraction error. |
| `sdl-bridge check [TARGET]` | `--snapshot PATH`, `--no-breaking-against PATH`, `--adapter`, `--env-file`, `--no-sort` | Compares extracted canonical SDL against `--snapshot` (unified diff on mismatch) and optionally runs `graphql.find_breaking_changes` against baseline SDL. Exit `0` pass, `2` snapshot drift, `3` breaking change, `1` extraction error. |
| `sdl-bridge adapters` | `--json` | Lists all discovered `sdl_bridge.adapters` entry points with name, priority, availability, and install hint. Exit `0`. |

### 4.7 `pytest` Testing Helpers (`sdl_bridge.testing`)

```python
@dataclass(frozen=True)
class ExtractedSchema:
    sdl: str
    hash: str
    adapter: str
    adapter_version: str | None
    graphql_schema: GraphQLSchema | None  # populated when isolated=False or parsed on demand

def extract_schema(
    target: str,
    *,
    adapter: str = "auto",
    sort_schema: bool = True,
    isolated: bool = True,
    env_file: str | Path | None = None,
) -> ExtractedSchema: ...

def assert_schema_valid(
    target: str,
    *,
    adapter: str = "auto",
    isolated: bool = True,
) -> ExtractedSchema: ...

def assert_schema_matches_snapshot(
    target: str,
    snapshot_path: str | Path,
    *,
    adapter: str = "auto",
    sort_schema: bool = True,
    update: bool = False,
) -> None: ...

def assert_no_breaking_changes(
    target: str,
    baseline_sdl_path: str | Path,
    *,
    adapter: str = "auto",
) -> None: ...
```

### 4.8 Python `.pre-commit-hooks.yaml`

```yaml
- id: sdl-bridge-check-snapshot
  name: Verify GraphQL SDL snapshot matches Python schema
  entry: sdl-bridge check
  language: python
  pass_filenames: false
  types: [python]
```

---

## 5. JS/TS Frontend Specification (`@sdl-bridge/core`, `@sdl-bridge/cli`, `@sdl-bridge/unplugin`)

### 5.1 Package Responsibilities & Dependencies

- **Node.js support:** Node 20+ (native `fetch`, Web Streams, ESM-first with CJS compatibility if needed).
- **`@sdl-bridge/core`:**
  - Core deps: `graphql`, `fast-glob`, `chokidar`, `@graphql-tools/graphql-tag-pluck`, `jiti` (for loading `.ts` config files seamlessly without requiring tsx/ts-node).
  - Optional peer dependency: `@graphql-codegen/cli` (dynamically imported only when a source configures `outputs.codegen`; projects using only `.graphql` snapshots do not install it).
- **`@sdl-bridge/cli`:** Thin CLI built on `commander` (or `citty`) wrapping `@sdl-bridge/core`. Exposes `sdl-bridge` binary.
- **`@sdl-bridge/unplugin`:** Built on `unplugin` wrapping `@sdl-bridge/core` watcher and optional build-time validator. Exports `/vite`, `/webpack`, `/rspack`, `/rollup`.

### 5.2 Configuration Schema (`sdl-bridge.config.ts` / `.mjs` / `.json`)

Config loader searches upward from `cwd` (or uses `--config PATH`) for `sdl-bridge.config.ts`, `sdl-bridge.config.mts`, `sdl-bridge.config.mjs`, `sdl-bridge.config.js`, or `sdl-bridge.config.json`.

```ts
export type StalePolicy = "off" | "warn" | "if-reachable" | "strict";

export type SourceEndpoint =
  | {
      type: "http";
      url: string; // Base server URL (e.g. "http://127.0.0.1:4099") OR direct static SDL URL
      headers?: Record<string, string>;
      pollIntervalMs?: number; // Fallback when endpoint does not expose /v1/events (default: 5000)
      timeoutMs?: number; // Default: 1500 for pre-commit probe, 10000 for full fetch
    }
  | {
      type: "file";
      path: string; // Relative to config file dir or absolute
    }
  | {
      type: "command";
      cmd: string; // Command writing canonical SDL to stdout
      cwd?: string;
      watchPaths?: string[]; // Optional local globs to re-trigger command during watch
    };

export interface SourceConfig {
  /** Primary local development schema source. */
  source: SourceEndpoint;

  /** Optional CI fallback source (used when --ci flag or CI detection override is enabled). */
  ciSource?: SourceEndpoint;

  /** Frontend files containing GraphQL operations validated against THIS source's schema. */
  documents: string[];

  /** Per-source configurable output artifacts (at least one of sdl, codegen, or custom required). */
  outputs: {
    /** Raw canonical .graphql snapshot (recommended committed in polyrepos). */
    sdl?: {
      path: string;
    };

    /** Established codegen integration via @graphql-codegen/cli programmatic API. */
    codegen?: {
      /** Path to existing codegen.ts/yml/json; its `schema` field is overridden automatically. */
      configFile?: string;
      /** Inline @graphql-codegen generates map (alternative to configFile). */
      generates?: Record<string, unknown>;
      /** Optional codegen overrides (e.g., silent, ignoreNoDocuments). */
      options?: Record<string, unknown>;
    };

    /** Custom command hook (e.g., gql.tada, Relay compiler, bespoke scripts). */
    custom?: {
      command: string;
      cwd?: string;
      /** Optional file paths to hash and track in `.sdl-bridge.lock.json` for tamper detection. */
      outputs?: string[];
    };
  };

  /** Optional per-source override of global stalePolicy. */
  stalePolicy?: StalePolicy;
}

export interface SdlBridgeConfig {
  /** Lockfile path relative to config root. Default: ".sdl-bridge.lock.json". */
  lockfile?: string;

  /** GraphQL document validation settings (always enforced in `validate` and `check`). */
  validation?: {
    /** Tagged template identifiers to pluck from JS/TS/Vue files. Default: ["gql", "graphql"]. */
    tagNames?: string[];
    /** Treat unresolvable dynamic template interpolations as errors. Default: false (warning). */
    failOnWarnings?: boolean;
  };

  /** Default stale-schema policy for `check`. Default: "if-reachable". */
  stalePolicy?: StalePolicy;

  /** Verify disk artifacts match lockfile hashes during `check`. Default: true. */
  tamperCheck?: boolean;

  /** Named schema sources (1 to N). */
  sources: Record<string, SourceConfig>;
}

export function defineConfig(config: SdlBridgeConfig): SdlBridgeConfig {
  return config;
}
```

When `validation.clientSchema` is set, its resolved pointer joins the
`@graphql-codegen/cli` `schema` array alongside the server snapshot, and its
contents are part of `inputsHash`. Client-only fields and Apollo client
directives therefore generate types, and editing the client schema triggers
regeneration (surfaced as `STALE_ARTIFACT` by `check --artifacts`).

#### Example Multi-Source Frontend Config (`sdl-bridge.config.ts`)

```ts
import { defineConfig } from "@sdl-bridge/core";

export default defineConfig({
  stalePolicy: "if-reachable",
  tamperCheck: true,
  sources: {
    // Source 1: TypeScript codegen + committed SDL snapshot (polyrepo)
    core: {
      source: { type: "http", url: "http://127.0.0.1:4099" },
      ciSource: {
        type: "http",
        url: process.env.CORE_SDL_URL ?? "https://artifacts.internal/core/schema.graphql",
        headers: process.env.CI_TOKEN ? { Authorization: `Bearer ${process.env.CI_TOKEN}` } : undefined,
      },
      documents: ["src/modules/core/**/*.{ts,tsx,vue,graphql,gql}"],
      outputs: {
        sdl: { path: "src/graphql/core.schema.graphql" },
        codegen: {
          generates: {
            "src/graphql/core.generated.ts": {
              plugins: ["typescript", "typescript-operations"],
            },
          },
        },
      },
    },

    // Source 2: Raw .graphql file only (no codegen dependency required)
    analytics: {
      source: { type: "http", url: "http://127.0.0.1:4100" },
      documents: ["src/modules/analytics/**/*.{ts,vue,graphql}"],
      outputs: {
        sdl: { path: "src/graphql/analytics.schema.graphql" },
      },
    },
  },
});
```

### 5.3 Multi-Source Watcher Runtime Engine

Each source in `config.sources` runs as an isolated worker managed by a central `BridgeCoordinator`:

1. **HTTP Connector (`type: "http"`):**
   - **URL normalization:** If `url` ends with `.graphql` / `.gql` or returns `404` on `/v1/events`, treat as a static SDL URL using ETag polling (`pollIntervalMs`, default `5000ms`). Otherwise treat `url` as an `sdl-bridge` server base URL (`${url}/v1/schema.graphql`, `${url}/v1/events`, `${url}/v1/meta`).
   - **Initial fetch:** Sends `GET /v1/schema.graphql` with `If-None-Match: "sha256-<lockfileHash>"`. On `304`, verifies local artifacts exist and match lockfile; if intact, does nothing.
   - **Timeouts & redirects:** `timeoutMs` covers the whole schema request including the body; for `/v1/events` it covers only opening the stream. When a redirect leaves the origin, `Authorization`, `Cookie`, `Proxy-Authorization` and all configured `headers` are dropped.
   - **SSE subscription:** Opens `GET /v1/events` via streaming `fetch`. Parses SSE frames (`event:`, `data:`).
     - On `schema_updated`: enqueues a sync if `data.hash !== lastProcessedHash`.
     - On `schema_error`: emits structured warning event to logger/bundler without halting other sources or crashing the process.
     - On stream disconnect or network error: retries with jittered exponential backoff (`500ms` base, `2x` multiplier, `10s` cap, `±20%` jitter). Upon reconnect, performs a catch-up `GET /v1/schema.graphql` so events missed while disconnected are never lost.
2. **File Connector (`type: "file"`):**
   - Watches `path` via `chokidar` (`awaitWriteFinish` / `200ms` debounce). Reads UTF-8 bytes, converts CRLF to LF, and computes SHA-256.
3. **Command Connector (`type: "command"`):**
   - Runs `cmd` in `cwd`, captures stdout as UTF-8 bytes, converts CRLF to LF, and hashes them. During `watch`, re-runs when `watchPaths` change (if configured).
   - On POSIX the command (and any `outputs.custom` hook) runs in its own process group, which is killed as a whole on timeout or abort. `SIGINT`, `SIGTERM` and `SIGHUP` are forwarded to it.
4. **Concurrency & Coalescing Queue:**
   - Distinct sources execute concurrently; an outage or slow codegen in source A never blocks source B.
   - Within a single source, artifact generation is strictly serialized. If multiple `schema_updated` events arrive mid-run, intermediate updates coalesce into a single trailing run after the current job completes.
5. **Hash Short-Circuit (HMR Loop Prevention):**
   - Before writing anything, compare `incomingHash === lockEntry?.sdlHash` AND confirm every file listed in `lockEntry.artifacts` still exists on disk with matching SHA-256.
   - If all match, skip all disk writes and skip `@graphql-codegen/cli`, guaranteeing zero file-watcher/HMR loops.
6. **Artifact Execution Order:**
   1. Resolve SDL staging path: `outputs.sdl.path` if configured, else `node_modules/.cache/sdl-bridge/<sourceName>.schema.graphql`. Write canonical SDL bytes atomically (ensuring parent directories exist).
   2. If `outputs.codegen` is configured: dynamically `import("@graphql-codegen/cli")`. If missing, throw a clear install error (`npm i -D @graphql-codegen/cli`). Load `configFile` (if set) or inline `generates`, inject resolved SDL path as `schema`, invoke `generate(config, false)` to obtain `{ filename, content }[]` in memory, and write each output file atomically via `@sdl-bridge/core`'s atomic writer (avoiding non-atomic partial writes).
   3. If `outputs.custom` is configured: execute `custom.command` via shell with environment variables `SDL_BRIDGE_SOURCE`, `SDL_BRIDGE_SDL_PATH`, and `SDL_BRIDGE_HASH`. Fail pipeline on non-zero exit code.
   4. Compute SHA-256 of every tracked output (`outputs.sdl.path`, emitted codegen filenames, `outputs.custom.outputs`) and atomically write `.sdl-bridge.lock.json` (serialized via a single coordinator lockfile mutex so parallel sources never clobber each other's lockfile updates).

### 5.4 Bundler Plugin (`@sdl-bridge/unplugin`)

```ts
export interface SdlBridgePluginOptions {
  configPath?: string;
  /** Automatically run multi-source watcher during dev server sessions. Default: true. */
  watchInDev?: boolean;
  /** Run offline GraphQL operation validation during production builds. Default: false. */
  validateOnBuild?: boolean;
  /** Log verbosity. Default: "info". */
  logLevel?: "silent" | "error" | "warn" | "info";
}
```

- **Dev mode (`vite.configureServer`, `webpack` watch hook):** Boots `BridgeCoordinator.start()` once; registers shutdown hooks on server close / `SIGINT` / `SIGTERM` to abort all SSE connections and close `chokidar` watchers cleanly.
- **Production build (`buildStart`):** Completely inactive when `validateOnBuild` is `false` (zero localhost network requests, zero startup overhead). When `validateOnBuild: true`, runs offline `validate()` only (never contacts dev servers) and fails the build on invalid GraphQL operations.

### 5.5 Frontend CLI Commands (`@sdl-bridge/cli`)

| Command | Flags | Behavior |
|---|---|---|
| `sdl-bridge watch` | `--config PATH`, `--source NAME` (repeatable), `--log-level` | Starts multi-source watcher until interrupted (`SIGINT`/`SIGTERM`). |
| `sdl-bridge sync` | `--config PATH`, `--source NAME` (repeatable), `--ci`, `--force` | One-shot pull and artifact generation. `--force` bypasses hash short-circuit. |
| `sdl-bridge validate` | `--config PATH`, `--source NAME` (repeatable), `--format text\|json\|github` | Always-on offline GraphQL operation validation against local SDL snapshots. |
| `sdl-bridge check` | `--config PATH`, `--source NAME` (repeatable), `--ci`, `--stale-policy MODE`, `--no-tamper-check`, `--format text\|json\|github` | Full guard entrypoint for pre-commit and CI: runs `validate` + `tamperCheck` + `stalePolicy`. |

---

## 6. Pre-Commit, Offline Validation & CI Guardrails

### 6.1 Always-On Offline Operation Validation

Runs without network access for every configured source:

1. **Resolve Local SDL:** Read `outputs.sdl.path` (or cache fallback `node_modules/.cache/sdl-bridge/<source>.schema.graphql`). Parse via `graphql.buildSchema()`. Missing or malformed SDL exits with code `5`.
2. **Discover Documents:** Expand `source.documents` globs using `fast-glob` (ignoring `node_modules`, `.git`, `dist`, and the generated outputs of all configured sources to avoid double-parsing generated files).
3. **Extract GraphQL Documents with Exact Source Coordinates:**
   - **`.graphql` / `.gql`:** Read raw UTF-8 text; line offset = `1`, column offset = `1`.
   - **`.ts` / `.tsx` / `.js` / `.jsx` / `.mts` / `.mjs` / `.vue`:** Use `@graphql-tools/graphql-tag-pluck` configured with `modules` + `globalGqlIdentifierName: config.validation.tagNames` (default `["gql", "graphql"]`). Preserve exact original `file:line:col` offsets from the host source file (including `<script>` and `<script setup>` blocks inside `.vue` SFCs). SFC blocks are delimited as the Vue compiler does it: `<script>` tags in comments, templates and custom blocks are ignored, and a literal `</script>` in a string or comment ends the script, so it must be written as `<\/script>`.
   - **Dynamic `${...}` interpolations:** If a tagged template contains an unresolvable JS interpolation expression (not a statically pluckable fragment literal) and is not annotated with `# sdl-bridge-ignore` on the preceding or same line, emit a structured warning (or error if `validation.failOnWarnings: true`).
4. **Validate Per Source:**
   - Parse each extracted block with `graphql.parse()` (syntax errors map back to original `file:line:col`).
   - Collect all `FragmentDefinition` nodes across all files belonging to the same source so cross-file fragment spreads validate cleanly without false `UnknownFragment` errors.
   - Check for duplicate named operations or duplicate fragment names across files within the same source.
   - Run `graphql.validate(schema, mergedDocument)` for each document (attaching referenced fragments) and map every `GraphQLError` location back to the original file path, line, and column.

### 6.2 Guard Policy Matrix

| Check | Default | Behavior |
|---|---|---|
| **Operation Validation** | Always On | Validates all extracted queries/mutations/subscriptions/fragments against local SDL. Any violation exits `1`. |
| **Tamper Check** | On (`tamperCheck: true`) | Hashes every file recorded in `.sdl-bridge.lock.json` (`artifacts` map) on disk. Fails with exit `3` if any file is missing, edited by hand, or out of sync with the lockfile. |
| **Stale Policy: `off`** | — | Skips remote/source hash check completely. |
| **Stale Policy: `warn`** | — | Probes active endpoint (`1500ms` timeout). On mismatch, logs warning and continues (exit `0`). |
| **Stale Policy: `if-reachable`** | Default (local) | Probes active endpoint (`1500ms` timeout). If unreachable, logs info (`source offline; skipped staleness check`) and exits `0`. If reachable and the hash differs from the lockfile, or the lockfile has no entry for the source, exits `2` with actionable hint (`Run: npx sdl-bridge sync --source <name>`). |
| **Stale Policy: `strict`** | Recommended (CI / monorepo) | Active endpoint MUST be reachable (exit `4` if unreachable) and its hash MUST match the lockfile (exit `2` on drift). |

**Endpoint selection for `check` / `sync`:**
- When `--ci` is passed AND `sourceConfig.ciSource` is defined -> use `ciSource`.
- Otherwise -> use `sourceConfig.source`.
- Never auto-force `strict` solely because `process.env.CI=true` unless `--ci` or `--stale-policy strict` is explicitly requested, keeping CI adoption opt-in and non-breaking.

### 6.3 Deterministic Exit Codes

| Exit Code | Meaning |
|---|---|
| `0` | All enabled checks passed. |
| `1` | Invalid GraphQL operation(s), syntax errors, or duplicate operation names detected in frontend documents. |
| `2` | Stale schema detected (active source hash differs from `.sdl-bridge.lock.json`). |
| `3` | Local artifact tampering or out-of-sync generated outputs (disk hash differs from lockfile, or missing tracked artifact). |
| `4` | Source unreachable under `strict` stale policy. |
| `5` | Configuration error, missing/invalid local SDL, missing peer dependency, or internal runtime error. |

### 6.4 Output Formatters (`--format`)

- **`text` (default):** Human-readable grouped diagnostics by source with `file:line:col`, error code, and remediation hint.
- **`json`:** Machine-readable single JSON object `{ "ok": boolean, "exitCode": number, "sources": { ... }, "diagnostics": [...] }`.
- **`github`:** Emits GitHub Actions / Gitea Actions workflow annotations (`::error file=...,line=...,col=...::...`).

### 6.5 Ready-to-Use Hook & CI Wiring

#### Frontend Pre-Commit (`lefthook.yml`)

```yaml
pre-commit:
  commands:
    sdl-bridge:
      glob: "**/*.{ts,tsx,js,jsx,vue,graphql,gql,json}"
      run: npx sdl-bridge check
```

#### Frontend CI Strict Check (Optional)

```yaml
- name: Verify GraphQL operations & schema parity
  run: npx sdl-bridge check --ci --stale-policy strict --format github
```

---

## 7. Repository Directory Layout

```text
sdl-bridge/
├── DESIGN.md
├── protocol/
│   └── v1-schema.json
├── packages/
│   ├── python/                                  # PyPI: sdl-bridge (extra: sdl-bridge[strawberry])
│   │   ├── pyproject.toml
│   │   ├── .pre-commit-hooks.yaml
│   │   ├── src/sdl_bridge/
│   │   │   ├── __init__.py                      # __version__, public testing re-exports
│   │   │   ├── canonical.py                     # lexicographic sort, LF normalize, SHA-256
│   │   │   ├── config.py                        # [tool.sdl_bridge] + CLI merge
│   │   │   ├── errors.py                        # structured exception hierarchy
│   │   │   ├── worker.py                        # isolated subprocess extractor & IPC protocol
│   │   │   ├── watcher.py                       # watchfiles single-flight reload coordinator
│   │   │   ├── server.py                        # Starlette + Uvicorn /v1/* HTTP & SSE server
│   │   │   ├── cli.py                           # serve, export, hash, check, adapters
│   │   │   ├── testing.py                       # pytest helpers & breaking-change assertions
│   │   │   └── adapters/
│   │   │       ├── __init__.py
│   │   │       ├── base.py                      # SchemaAdapter Protocol & AdapterResult
│   │   │       ├── registry.py                  # entry_points("sdl_bridge.adapters") discovery
│   │   │       ├── graphql_core.py              # built-in raw GraphQLSchema adapter
│   │   │       └── strawberry.py                # [strawberry] optional extra adapter
│   │   └── tests/
│   │       ├── test_canonical.py
│   │       ├── test_adapters.py
│   │       ├── test_worker.py
│   │       ├── test_server_sse.py
│   │       ├── test_cli.py
│   │       └── test_testing_helpers.py
│   └── js/                                      # pnpm workspace
│       ├── package.json
│       ├── pnpm-workspace.yaml
│       ├── tsconfig.base.json
│       └── packages/
│           ├── core/                            # @sdl-bridge/core
│           │   ├── package.json
│           │   └── src/
│           │       ├── index.ts
│           │       ├── config.ts                # jiti config loader & schema validation
│           │       ├── hash.ts                  # byte-exact SHA-256 helpers
│           │       ├── atomic-fs.ts             # temp file + atomic rename
│           │       ├── lockfile.ts              # lockfile v1 read/write + mutex
│           │       ├── connectors/
│           │       │   ├── http.ts              # SSE + backoff + catch-up + ETag polling
│           │       │   ├── file.ts              # chokidar file watcher
│           │       │   └── command.ts           # subprocess command runner
│           │       ├── pipeline/
│           │       │   ├── runner.ts            # per-source serial coalescing queue
│           │       │   ├── codegen.ts           # lazy @graphql-codegen/cli adapter
│           │       │   └── custom.ts            # custom command runner
│           │       ├── validator/
│           │       │   ├── pluck.ts             # .graphql + graphql-tag-pluck (.ts/.vue)
│           │       │   └── validate.ts          # graphql-js validation + fragment merging
│           │       ├── guard.ts                 # check() orchestrator + exit code mapping
│           │       └── coordinator.ts           # multi-source watcher lifecycle
│           ├── cli/                             # @sdl-bridge/cli
│           │   ├── package.json
│           │   └── src/
│           │       ├── index.ts                 # watch, sync, validate, check commands
│           │       └── formatters.ts            # text, json, github output formatters
│           └── unplugin/                        # @sdl-bridge/unplugin
│               ├── package.json
│               └── src/
│                   ├── index.ts                 # core unplugin factory
│                   ├── vite.ts
│                   ├── webpack.ts
│                   ├── rspack.ts
│                   └── rollup.ts
└── examples/
    ├── polyrepo-backend-strawberry/
    ├── polyrepo-frontend-ts/                    # @graphql-codegen + .ts/.vue operations
    └── polyrepo-frontend-graphql/               # raw .graphql files only
```

---

## 8. Coding-Agent Implementation Plan & Acceptance Test Matrix

Execute phases strictly in order. Do not start the next phase until all unit/integration tests for the current phase pass.

### Phase 1 — Shared Protocol & Python Core + `[strawberry]` Plugin

**Deliverables:**
- Create `protocol/v1-schema.json`.
- Scaffold `packages/python` with `pyproject.toml` defining `sdl-bridge` core, `strawberry` extra, and `sdl_bridge.adapters` entry points.
- Implement `canonical.py`, `adapters/{base,registry,graphql_core,strawberry}.py`, `config.py`, `worker.py`, `watcher.py`, `server.py`, `cli.py`, `testing.py`, and `.pre-commit-hooks.yaml`.
- Write unit and async HTTP/SSE tests under `packages/python/tests/`.

**Verification:**
- `pytest` passes in `packages/python`.
- `sdl-bridge adapters` lists `strawberry` and `graphql_core`.
- `sdl-bridge serve --host 0.0.0.0` exits `1` without `--allow-remote`.

### Phase 2 — JS Core, Lockfile & Multi-Source Watcher

**Deliverables:**
- Scaffold pnpm workspace under `packages/js` with TypeScript strict mode and Vitest.
- Implement `@sdl-bridge/core` modules: `config.ts`, `hash.ts`, `atomic-fs.ts`, `lockfile.ts`, `connectors/{http,file,command}.ts`, `pipeline/runner.ts`, and `coordinator.ts`.
- Implement `@sdl-bridge/cli` commands `watch` and `sync` (SDL output path + cache fallback).

**Verification:**
- Unit tests cover SSE reconnect + catch-up, ETag `304`, parallel sources with isolated failure, serial per-source coalescing, atomic writes, and hash short-circuiting.

### Phase 3 — Codegen Integration, Custom Hook & Bundler Plugin

**Deliverables:**
- Implement `pipeline/codegen.ts` (lazy dynamic import of `@graphql-codegen/cli`, atomic writes of generated files, graceful install hint if peer dep absent) and `pipeline/custom.ts`.
- Implement `@sdl-bridge/unplugin` with Vite, Webpack, Rspack, and Rollup exports.

**Verification:**
- Tests verify projects using only `outputs.sdl` run cleanly without `@graphql-codegen/cli` installed.
- Tests verify projects with `outputs.codegen` generate valid `.ts` files atomically and record their hashes in `.sdl-bridge.lock.json`.
- Vite dev-server test confirms watcher starts on server boot and closes cleanly on shutdown.

### Phase 4 — Offline Validator, Pre-Commit Guard & Formatters

**Deliverables:**
- Implement `validator/pluck.ts`, `validator/validate.ts`, `guard.ts`, and CLI commands `validate` and `check` with `text`, `json`, and `github` formatters.

**Verification:**
- Unit tests verify `.graphql`, `.gql`, `.ts`, `.tsx`, `.js`, and `.vue` (`<script setup>` and `<script>`) extraction with accurate line/column offsets, cross-file fragment spreads, `# sdl-bridge-ignore`, tamper detection, all four `stalePolicy` modes, `--ci` + `ciSource` routing, and exact exit codes `0`–`5`.

### Phase 5 — Cross-Language End-to-End Integration & Examples

**Deliverables:**
- Create working runnable examples under `examples/`.
- Add an automated cross-language E2E test suite spawning real `sdl-bridge serve` (Python + Strawberry) alongside `@sdl-bridge/cli` (`watch`, `sync`, `validate`, `check`).

### Mandatory Acceptance Test Matrix

| # | Test Case | Expected Pass Criteria |
|---|---|---|
| 1 | **Strawberry auto-detection** | With `sdl-bridge[strawberry]` installed, both a `strawberry.Schema` instance and a zero-arg factory function auto-detect without passing `--adapter`. |
| 2 | **Missing optional extra UX** | Invoking `--adapter strawberry` or pointing at a Strawberry object when `strawberry-graphql` is absent fails cleanly with `pip install "sdl-bridge[strawberry]"`. |
| 3 | **Third-party plugin discovery** | A test package registering an entry point under `sdl_bridge.adapters` appears in `sdl-bridge adapters` and works via both `--adapter <name>` and `--adapter auto`. |
| 4 | **Backend syntax error mid-edit** | Saving a broken `.py` file keeps `sdl-bridge serve` alive, emits `schema_error` over SSE, continues serving last-known-good SDL on `/v1/schema.graphql`, and auto-recovers on next valid save. |
| 5 | **User `print()` IPC isolation** | Backend schema module printing debug text to stdout during import never corrupts worker JSON output or canonical SDL. |
| 6 | **Cross-OS hash consistency** | Identical Strawberry schema produces identical SHA-256 on Linux and Windows (LF normalization enforced before hashing; JS hashes exact received bytes). |
| 7 | **Multi-source partial outage** | Source A offline while Source B updates: Source B syncs normally; Source A retries with exponential backoff without blocking Source B. |
| 8 | **HMR / write-loop prevention** | Receiving an unchanged schema hash performs zero disk writes (file `mtime` unchanged) and zero `@graphql-codegen/cli` invocations. |
| 9 | **Offline polyrepo pre-commit** | Backend stopped, `stalePolicy: "if-reachable"`: valid frontend operations exit `0`; operation referencing a deleted field exits `1` with exact `file:line:col`. |
| 10 | **Manual artifact tampering** | Manually editing a committed `.graphql` snapshot or generated `.ts` file without running `sync` causes `sdl-bridge check` to exit `3`. |
| 11 | **Vue SFC & TS extraction** | Invalid GraphQL fields inside `gql` tagged templates in both a `.vue` `<script setup>` block and a `.ts` file are reported with exact source file line numbers. |
| 12 | **Non-loopback safety** | Running `sdl-bridge serve --host 0.0.0.0` without `--allow-remote` refuses to start and exits `1`. |
| 13 | **CI fallback source** | Running `sdl-bridge check --ci --stale-policy strict` resolves `ciSource`, ignores localhost dev URL, exits `2` on drift, and exits `4` if `ciSource` is unreachable. |


---

## 9. v0.2.0 Refinements & Implemented Rulings

The following refinements were incorporated across `v0.1.x` and `v0.2.0` based on implementation review and real-world polyrepo evaluation (Vue 3 + Apollo + GraphQL Codegen + Strawberry):

1. **Lockfile Path Normalization & Concurrency:**
   - All `sdlPath` and `artifacts` keys in `.sdl-bridge.lock.json` are POSIX-normalized paths relative to the config directory.
   - Cache fallback paths (`node_modules/.cache/sdl-bridge/<source>.schema.graphql`) are excluded from `tamperCheck` when `outputs.sdl` is omitted.
   - Lockfile read-modify-write operations use both an in-process mutex and a cross-process `.lock` advisory file lock.
   - Config loading rejects duplicate resolved output destinations across sources.
2. **Codegen Freshness (`inputsHash`) & Document Watching:**
   - Each lockfile source entry records an optional `inputsHash` covering `sdlHash`, document inputs, serialized `outputs.codegen`/`outputs.custom` config, and `configFile` contents.
   - Document inputs depend on the outputs. For `codegen` they are the GraphQL operations extracted from the documents that codegen reads (including `documents` set in `options`, `configFile` or a `generates` target), so other edits to those files do not regenerate anything. For `custom` they are the whole matched files, because a hook may read them in any way. A source with only `outputs.sdl` has none.
   - Files generated by any configured source are never inputs: SDL snapshots, `generates` targets (also from `configFile`), and custom outputs. A `near-operation-file` target excludes only files with its `extension`; if that is a plain extension such as `.ts`, the artifacts recorded in the lockfile are excluded instead.
   - Inline `outputs.codegen` inherits `source.documents` when unset. `watch` watches `source.documents` for codegen sources so operation edits regenerate types even when the backend returns `304`.
   - `sdl-bridge check --artifacts` runs codegen in memory against the local SDL and fails with exit `3` (`STALE_ARTIFACT`) if disk outputs are stale, or if the lockfile records artifacts that the current config no longer generates.
   - Text artifact tamper hashing normalizes `\r\n` to `\n` so Windows `core.autocrlf=true` checkouts do not trigger false `TAMPERED_ARTIFACT` errors. `sync` and `watch` accept the same CRLF conversion when comparing the local SDL snapshot with `sdlHash`, so those checkouts stay `unchanged`. `file` and `command` sources are converted to LF when they are read. `check` also accepts a lockfile that has the hash of their unconverted bytes.
3. **Static Fragment Resolution & Per-Document Validation:**
   - `pluck.ts` resolves `Identifier` (`const FRAG = gql\`...\``) and `MemberExpression` (`const frags = { basic: gql\`...\` }`) fragment interpolations across same-file and relative-imported modules, with `validation.fragmentAliases` as an explicit fallback.
   - Raw template bodies (including dynamic/skipped templates) are scanned for fragment spreads (`...FragmentName`) and top-level operation/fragment headers (brace-depth aware) so skipped templates never cause false `NoUnusedFragmentsRule` errors or missed duplicate operation names. A fragment counts as used when an operation reaches it, directly or through other fragments; every spread in a dynamic template counts as reached.
   - Each operation template is validated as its own `DocumentNode` with its transitively referenced fragments (allowing one anonymous operation per template by default, with `validation.requireNamedOperations` for strict named-operation enforcement).
4. **Apollo `@client` & Configurable Validation Rules:**
   - `validation.clientDirectives` (default `["client"]`) and `validation.clientSchema` (inline SDL or file path, excluded from document plucking) support client-only fields without false `Unknown directive` / `Cannot query field` errors.
   - A field covered by a client directive that neither schema defines is skipped with a `CLIENT_DIRECTIVE_FIELD` warning. On an inline fragment or fragment spread, the directive covers the fields selected directly in the fragment, and an undefined fragment type skips the whole fragment. A named fragment is covered only if all of its spreads in the source are, because any other spread sends its fields to the server.
   - `validation.rules` supports `"off" | "warn" | "error"` policies for `noUnusedFragments` (default `"warn"`), `loneAnonymousOperation` (default `"error"`), and `uniqueOperationNames` (default `"error"`).
5. **Deterministic Exit Codes, Live Health & Multi-Schema Strawberry:**
   - `check` computes its top-level exit code deterministically regardless of source order: `5 > 3 > 1 > 4 > 2 > 0`.
   - Under `stalePolicy: "strict"`, live v1 HTTP endpoints must also report `/v1/health` `status: "ready"` (failing with exit `4` if `"error"` even when a last-known-good SDL is cached).
   - `sdl-bridge check --offline` is provided as an explicit shorthand for `--stale-policy off`.
   - Multi-root Strawberry apps (e.g. auth + public schemas) are supported via a combined dev-only target using `strawberry.tools.merge_types` (see `examples/polyrepo-backend-strawberry/app/graphql/combined.py`).
6. **Client Schema in Codegen & Inputs:**
   - `validation.clientSchema` joins the codegen `schema` array next to the server snapshot so client-only fields and Apollo directives generate types.
   - Its contents are part of `inputsHash`, so `check --artifacts` detects client-schema drift until `sync` regenerates.
   - Strawberry canonicalization preserves applied directives (`@oneOf`, federation `@key` / `@link`) and input/argument deprecations; the printer range is pinned to graphql-core 3.3+ / Strawberry 0.328+ and exercised by a floor/latest CI matrix.

---

## 10. Python Consumer

The `sdl-bridge consumer` group (`sync`, `watch`, `validate`, `check`) brings the JS consumer's guarantees to Python callers of another service's GraphQL API. Design summary: [`docs/python-consumer-design.md`](python-consumer-design.md). Code lives in `packages/python/src/sdl_bridge/consumer/`, one module per responsibility (config, diagnostics, formatters, lockfile, sources, sse, documents, validate, codegen, sync, watch, guard, cli).

1. **Configuration (`pyproject.toml`).**
   - `[tool.sdl_bridge]` consumer-wide keys: `lockfile` (default `.sdl-bridge.lock.json`), `stale_policy` (`off | warn | if-reachable | strict`), `tamper_check`. Producer keys are untouched.
   - `[tool.sdl_bridge.validation]`: `call_names` (default `["gql", "graphql"]`), `fail_on_warnings`, `require_named_operations`, `rules` (`no_unused_fragments`, `lone_anonymous_operation`, `unique_operation_names`, each `off | warn | error`).
   - `[tool.sdl_bridge.sources.<name>]`: `source`, optional `ci_source` (used only with `--ci`), `documents` (globs; may be `[]`), optional `stale_policy`, and `outputs` with at least one of `sdl`, `codegen` (`path`, `scalars`) or `custom` (`command`, `cwd`, `outputs`). Endpoint types: `http` (`url`, `headers` with `${VAR}` substitution, `timeout_ms`, `poll_interval_ms`), `file` (`path`), `command` (`cmd`, `cwd`, `watch_paths`). Unknown keys and duplicate output paths are config errors. Without `outputs.sdl` the snapshot is cached in `.sdl-bridge/cache/` and excluded from tamper checks. Every path accepts a leading `~`.
   - Generated types target the lowest Python version that `project.requires-python` allows (the highest `>=`, `>`, `~=`, `==` or `===` clause), or 3.10 without one: `NotRequired[...]` needs 3.11.
   - Configured source commands and custom output hooks run through a shell, matching the JavaScript implementation. Treat command configuration as trusted project code. Custom hooks receive `SDL_BRIDGE_SOURCE`, absolute `SDL_BRIDGE_SDL_PATH`, and `SDL_BRIDGE_HASH` in their environment.
2. **Commands and exit codes.** Flags and exit codes (`5 > 3 > 1 > 4 > 2 > 0`) are those of `@sdl-bridge/cli` (section 6). `sync` exits `0`, `1` (any source failed) or `5`. `watch [--source NAME] [--log-level silent|error|warn|info|debug]` runs until `SIGINT`/`SIGTERM` and exits `0`, or `5` on a config error (unknown source, unset header variable, invalid lockfile). The lockfile is JS lockfile v1 with the same cross-process lock; a source name should belong to either a JS or a Python consumer, since `inputsHash` is not byte-compatible across languages.
3. **Operation discovery.** Static (`ast`; project modules are never imported). `.graphql`/`.gql` files are one document each; in `.py` files the first positional string-literal argument of a call named in `call_names` is a document. Non-literal arguments are `DYNAMIC_DOCUMENT` warnings unless `# sdl-bridge-ignore` is present.
4. **Fragment divergence from JS (section 9, item 3).** Every document must be self-contained: fragments it spreads, directly or transitively, must be defined in the same document, otherwise `UNKNOWN_FRAGMENT`. A Python call site sends exactly the string it wraps, so cross-document spreads would pass validation but fail at the upstream server. Duplicate fragment names across documents are therefore allowed. `fragmentAliases`, `clientSchema` and `clientDirectives` have no Python equivalent.
5. **Codegen rules.** Optional, built in, one module per source. For each named operation: `<Op>Variables`, `<Op>Result`, `<Op>Response` (`TypedDict`s; functional syntax so keyword and `__typename` fields work); enums are `Literal`s; input objects are `TypedDict`s; unions and interfaces are unions of per-member `TypedDict`s. Scalars: builtin mapping, custom scalars via `scalars` (builtins and `typing` names only) defaulting to `Any` with a warning. Output is deterministic, imports only `typing` (no `typing_extensions`; below Python 3.11 optional keys use a `total=False` split), and its hash is tracked in the lockfile. Because plain `dict` is not assignable to a `TypedDict`, helpers that return raw JSON should be typed `-> Any` or wrapped in `typing.cast`.
6. **Watch runtime.** Mirrors section 5.3 on threads: per-source pipeline lock, document watcher started before the connector, primary `source` only (never `ci_source`). `http` base URLs use a lockfile-conditional first fetch, then `/v1/events` with jittered reconnect backoff (500 ms × 2ⁿ, cap 10 s, ±20%) and a catch-up fetch before every reconnect; 404/405 or a non-SSE content type falls back to ETag polling every `poll_interval_ms` (default 5000), as do direct `.graphql`/`.gql` URLs. A `304` is trusted only when local artifacts are intact. `file` sources re-read on change (parent-directory watch, so renames are seen); `command` sources re-run when `watch_paths` (relative to `cwd`) change. Sources with `codegen` or `custom` outputs regenerate from the local snapshot when `documents` change. Divergences from JS: documents are watched for `custom` too; a 60 s silent SSE stream is reconnected; each path watcher re-checks once on its next idle tick after a change, because `watchfiles` can drop a change made right after a previous one.
7. **Integrations.** `sdl_bridge.testing.assert_operations_valid(source=None, *, config_dir=None)` raises `AssertionError` with the text report when validation fails; the pre-commit integration is a `repo: local` hook (`language: system`, `entry: sdl-bridge consumer check --offline`, `pass_filenames: false`, `types_or: [python, graphql]`) that runs the `sdl-bridge` installed in the project's dev environment (see the root README for the snippet); the hook passes `--offline` so a commit never depends on the upstream being up (a strict `stale_policy` would otherwise fail it with exit 4). In containers, the upstream's `serve` needs `--host 0.0.0.0 --allow-remote` (dev only); CI uses `check --offline` or a `ci_source`.
