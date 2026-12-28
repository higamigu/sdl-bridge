# `sdl-bridge`

[![CI](https://github.com/higamigu/sdl-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/higamigu/sdl-bridge/actions/workflows/ci.yml)
[![PyPI](https://img.shields.io/pypi/v/sdl-bridge)](https://pypi.org/project/sdl-bridge/)
[![npm @sdl-bridge/core](https://img.shields.io/npm/v/%40sdl-bridge%2Fcore?label=%40sdl-bridge%2Fcore)](https://www.npmjs.com/package/@sdl-bridge/core)
[![npm @sdl-bridge/cli](https://img.shields.io/npm/v/%40sdl-bridge%2Fcli?label=%40sdl-bridge%2Fcli)](https://www.npmjs.com/package/@sdl-bridge/cli)
[![npm @sdl-bridge/unplugin](https://img.shields.io/npm/v/%40sdl-bridge%2Funplugin?label=%40sdl-bridge%2Funplugin)](https://www.npmjs.com/package/@sdl-bridge/unplugin)

Dev-only GraphQL SDL synchronization and validation tool that eliminates backend-to-frontend schema drift without touching production runtime code.

- **Zero production footprint:** `sdl-bridge` is a strict dev dependency on the Python backend and is never imported by production application code.
- **Pluggable Python adapters:** Ships with `graphql_core` and optional `sdl-bridge[strawberry]` (`entry_points` under `sdl_bridge.adapters`), with subprocess-isolated extraction and core-owned canonicalization (lexicographic sort, LF normalization, SHA-256).
- **Multi-source JS/TS consumer:** Watch 1 to N HTTP/SSE, local file, or command schema sources via `@sdl-bridge/cli` or `@sdl-bridge/unplugin` (Vite, Webpack, Rspack, Rollup).
- **Configurable artifacts:** Atomic writes for `.graphql` snapshots, optional `@graphql-codegen/cli` TypeScript outputs, and custom command hooks tracked in `.sdl-bridge.lock.json`.
- **Offline-first pre-commit & CI guardrails:** Always-on offline GraphQL operation validation (`.graphql`, `.gql`, `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.mjs`, `.vue`), local artifact tamper checks, explicit `--offline` mode for committed-SDL snapshots, and configurable staleness policies (`off`, `warn`, `if-reachable`, `strict`) with `ciSource` fallback.

---

## Packages

| Package | Registry | Description |
|---|---|---|
| `sdl-bridge` (`sdl-bridge[strawberry]`) | PyPI | Python dev watcher, HTTP/SSE server (`/v1/*`), exporter, snapshot/breaking-change checker, `consumer` commands (sync, watch, offline operation validation, `TypedDict` codegen), and `pytest` helpers |
| `@sdl-bridge/core` | npm | Multi-source watcher engine, lockfile v1, atomic FS, codegen/custom pipeline, offline validator, and guard |
| `@sdl-bridge/cli` | npm | Frontend CLI (`watch`, `sync`, `validate`, `check`) with `text`, `json`, and `github` formatters |
| `@sdl-bridge/unplugin` | npm | Bundler plugins for Vite, Webpack, Rspack, and Rollup |

---

## Quick Start

### 1. Python Backend (Dev Dependency)

Install `sdl-bridge` with the Strawberry extra in your backend dev environment:

```bash
pip install "sdl-bridge[strawberry]"
```

Configure `[tool.sdl_bridge]` in your backend `pyproject.toml`:

```toml
[tool.sdl_bridge]
target = "app.graphql.schema:schema" # or zero-arg factory "app.graphql.schema:create_schema"
adapter = "auto"
watch_paths = ["app"]
host = "127.0.0.1"
port = 4099
```

Start the local dev server (loopback-only by default):

```bash
sdl-bridge serve
```

### 2. JS/TS Frontend

Install the CLI (and optionally `@sdl-bridge/unplugin` or `@graphql-codegen/cli`):

```bash
pnpm add -D @sdl-bridge/cli @sdl-bridge/core
# Optional:
pnpm add -D @sdl-bridge/unplugin
pnpm add -D @graphql-codegen/cli @graphql-codegen/typescript @graphql-codegen/typescript-operations
```

Create `sdl-bridge.config.ts`:

```ts
import { defineConfig } from "@sdl-bridge/core";

export default defineConfig({
  stalePolicy: "if-reachable",
  tamperCheck: true,
  sources: {
    core: {
      source: { type: "http", url: "http://127.0.0.1:4099" },
      ciSource: {
        type: "http",
        url: process.env.CORE_SDL_URL ?? "https://artifacts.internal/core/schema.graphql",
      },
      documents: ["src/**/*.{ts,tsx,js,jsx,mts,mjs,vue,graphql,gql}"],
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
  },
});
```

Run the watcher or wire it into Vite:

```bash
npx sdl-bridge watch
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import sdlBridge from "@sdl-bridge/unplugin/vite";

export default defineConfig({
  plugins: [sdlBridge({ watchInDev: true, validateOnBuild: false })],
});
```

---

## Python Consumer (backend-to-backend)

A Python service that calls another service's GraphQL API can validate its operations against that service's schema, offline, in pre-commit and CI. The command group is `sdl-bridge consumer`; it mirrors the JS consumer (same policies, exit codes and lockfile format). Production code never imports `sdl_bridge`.

```toml
[tool.sdl_bridge.sources.upstream]
source = { type = "http", url = "http://upstream:4099", headers = { Authorization = "Bearer ${UPSTREAM_TOKEN}" } }
ci_source = { type = "http", url = "https://artifacts.example.com/upstream/schema.graphql" }  # optional, used with --ci
documents = ["app/**/*.py", "app/**/*.graphql"]          # [] when there is nothing to validate
stale_policy = "strict"                                  # optional per-source override

[tool.sdl_bridge.sources.upstream.outputs]
sdl = { path = "app/clients/upstream/schema.graphql" }   # committed snapshot
codegen = { path = "app/clients/upstream/types.py", scalars = { DateTime = "str" } }  # optional

[tool.sdl_bridge.validation]                             # optional
call_names = ["gql", "graphql"]
```

**Path resolution.** Every relative path in `[tool.sdl_bridge]` (`documents` globs, `outputs`, `file` sources, `command` `cwd`, `lockfile`) resolves against the directory that contains the `pyproject.toml` (the config dir), not the current working directory. `sdl-bridge` finds that file by walking up from the current directory, so commands behave the same from any subdirectory. A leading `~` is the home directory.

Source types: `http` (an sdl-bridge server base URL or a direct SDL URL; `headers` support `${VAR}`, resolved only when the source is contacted; `poll_interval_ms` sets the `watch` polling interval for URLs without an event stream), `file` (`path`), and `command` (`cmd`, `cwd`, and optional `watch_paths` that re-run it during `watch`). Configured command sources and custom output hooks execute through a shell, matching the JavaScript implementation; use them only with trusted project configuration. Custom hooks receive `SDL_BRIDGE_SOURCE`, `SDL_BRIDGE_SDL_PATH` (absolute snapshot path), and `SDL_BRIDGE_HASH` in their environment.

Operations are found statically (`ast`, nothing is imported) in `.graphql`/`.gql` files and in the first argument of calls named in `call_names`, if it is a string literal. Calls with only keyword arguments use `query`, `request_string`, `source` or `document`, or else the first keyword. Define the marker in your project:

```python
def gql(document: str) -> str:
    return document
```

Dynamic strings (f-strings, variables) produce a `DYNAMIC_DOCUMENT` warning; silence one with `# sdl-bridge-ignore` on the line of the call or of its argument, or on the line above either.

| Command | Purpose |
|---|---|
| `sdl-bridge consumer sync [--source NAME] [--ci] [--force]` | Fetch snapshots, run codegen and `custom`, update `.sdl-bridge.lock.json` |
| `sdl-bridge consumer watch [--source NAME] [--log-level LEVEL]` | Keep snapshots and generated types in sync until interrupted: follows the upstream's SSE stream (or polls), re-reads `file` sources, re-runs `command` sources on `watch_paths` changes, and regenerates when `documents` change |
| `sdl-bridge consumer validate [--source NAME] [--format text\|json\|github]` | Offline validation against the local snapshots |
| `sdl-bridge consumer check [--source NAME] [--ci] [--stale-policy MODE] [--offline] [--no-tamper-check] [--artifacts] [--format ...]` | `validate` + tamper check + stale policy; `--artifacts` also fails on stale generated types |

Exit codes: `0` ok, `1` invalid operations, `2` stale schema, `3` tampered or stale artifact, `4` source unreachable (strict), `5` config/snapshot/internal error; precedence `5 > 3 > 1 > 4 > 2 > 0`, warnings never change the code. `sync` exits `0` when all sources succeed, `1` when any fails, `5` on config errors. `watch` logs runtime failures and keeps going; it exits `0` on Ctrl+C/`SIGTERM` and `5` on config errors.

**Self-contained fragments.** Unlike the JS consumer, every document must define the fragments it spreads: a call site sends exactly the string it wraps, so a spread of a fragment defined elsewhere would pass `check` and be rejected by the upstream server. Otherwise the check reports `UNKNOWN_FRAGMENT`.

**Codegen.** With `outputs.codegen`, each named operation gets `<Op>Variables`, `<Op>Result` and `<Op>Response` `TypedDict`s (enums become `Literal`s). The module imports only from `typing` and is deterministic. `scalars` values are limited to builtins and `typing` names; unmapped custom scalars become `Any` with a warning. Anonymous operations get no types.

Type checkers reject assigning a plain `dict` to a `TypedDict`, so let the HTTP helper return `Any` or use `typing.cast`:

```python
def post_graphql(payload: dict) -> Any: ...

response: ProductByIdResponse = post_graphql({
    "query": gql("query ProductById($id: ID!) { product(id: $id) { id name } }"),
    "variables": variables,
})
# or: response = cast(ProductByIdResponse, post_graphql(...))
```

**Containers and CI.** `serve` binds to loopback; for another container to reach the upstream service, start it with `--host 0.0.0.0 --allow-remote` (dev only) and use its network name in `source.url`. CI usually cannot reach a dev container: run `sdl-bridge consumer check --offline`, or point `ci_source` at a schema the upstream publishes.

Pre-commit hook and pytest helper. The hook is a `repo: local` hook that runs the `sdl-bridge` installed in your project's dev environment; it passes `--offline` so a commit never fails because the upstream is down (even with `stale_policy = "strict"`):

```yaml
repos:
  - repo: local
    hooks:
      - id: sdl-bridge-consumer-check
        name: Validate GraphQL operations against consumed schemas
        entry: sdl-bridge consumer check --offline
        language: system
        pass_filenames: false
        types_or: [python, graphql]
```

```python
from sdl_bridge.testing import assert_operations_valid

def test_operations_valid():
    assert_operations_valid()            # or assert_operations_valid("upstream", config_dir=".")
```

Details: [DESIGN.md section 10](docs/DESIGN.md) and the [design summary](docs/python-consumer-design.md).

---

## Pre-Commit & CI

### Pre-Commit vs CI Decision Table

| Workflow | Command | Backend contact | What it verifies | What it does not catch |
|---|---|---|---|---|
| Offline pre-commit | `npx sdl-bridge check --offline` or `npx sdl-bridge check --offline --artifacts` | None | Operations against the committed SDL, tracked-artifact tamper parity, and (with `--artifacts`) codegen freshness generated in memory | Backend-only schema changes |
| Local dev pre-commit | `npx sdl-bridge check` | Only when the configured source is reachable | Everything offline mode does; under the default `if-reachable` policy, live drift when the local backend is running | Drift when the backend is not running (the check passes offline) |
| Pre-push / CI drift guard | `npx sdl-bridge check --ci --stale-policy strict --artifacts --format github` | Yes: `ciSource`, or the primary source when no `ciSource` is configured | Everything above plus a strict lockfile hash match and source health (`status: "ready"`) | Nothing relevant: drift, unhealthy sources, and stale codegen all fail the job |

`--offline` is an explicit shorthand for `--stale-policy off`. Combining it with
a conflicting `--stale-policy` value (anything other than `off`) is a
configuration error and exits with code `5`.

### Offline Pre-Commit (`lefthook.yml`)

```yaml
pre-commit:
  commands:
    sdl-bridge:
      glob: "**/*.{ts,tsx,js,jsx,mts,mjs,vue,graphql,gql,json}"
      run: npx sdl-bridge check --offline
```

This hook never contacts the backend. It validates operations against committed
`.graphql` snapshots and verifies generated artifacts were not hand-edited, so
it does **not** catch backend-only schema changes. Add `--artifacts` to also
regenerate codegen output in memory and fail when the working tree or lockfile
is stale.

If every developer runs the backend locally, use `npx sdl-bridge check` instead:
the default `if-reachable` policy compares live hashes when the backend is up and
quietly passes when it is down. When the backend is up, a source without a
lockfile entry fails too (exit `2`); run `sync` and commit the lockfile.

### Frontend CI (Strict Parity)

Configure `ciSource` in `sdl-bridge.config.ts` so CI reads a published snapshot
rather than a developer machine:

```ts
ciSource: {
  type: "http",
  url: process.env.CORE_SDL_URL ?? "https://artifacts.internal/core/schema.graphql",
},
```

```yaml
- name: Verify GraphQL operations & schema parity
  run: npx sdl-bridge check --ci --stale-policy strict --artifacts --format github
```

Under `strict`, an unreachable source, a non-`ready` health status, a missing
lockfile entry, or a hash mismatch fails the job (exit `2` or `4`). `--artifacts`
regenerates codegen outputs in memory and reports `STALE_ARTIFACT` (exit `3`)
when they no longer match the working tree or lockfile, or when the lockfile
still records files that the config no longer generates.

### Mixed-OS Checkouts (`.gitattributes`)

`check` hashes committed artifacts, and CRLF conversion can otherwise look like
tampering. Keep line endings stable across operating systems:

```gitattributes
*.graphql text eol=lf
*.ts text eol=lf
```

### Exit Codes (`@sdl-bridge/cli check`)

| Code | Meaning |
|---|---|
| `0` | All enabled checks passed |
| `1` | Invalid GraphQL operation(s), syntax errors, or duplicate operation/fragment names |
| `2` | Stale schema detected (active source hash differs from `.sdl-bridge.lock.json`) |
| `3` | Local artifact tampering, a missing tracked artifact, or stale codegen output |
| `4` | Source unreachable or unhealthy under `strict` stale policy |
| `5` | Configuration error (including `--offline`/`--stale-policy` conflicts), missing/invalid local SDL, or runtime error |

---

## Validation Configuration (v0.2.0)

`validation` is a top-level config block shared by `validate`, `check`, and
`sync`:

```ts
export default defineConfig({
  validation: {
    rules: {
      noUnusedFragments: "warn",
      loneAnonymousOperation: "error",
      uniqueOperationNames: "error",
    },
    requireNamedOperations: false,
    clientDirectives: ["client"],
    clientSchema: "./src/graphql/client-schema.graphql",
    fragmentAliases: {
      "userFragments.basicFields": "userBasicFields",
    },
  },
  sources: {
    // ...
  },
});
```

| Option | Default | Description |
|---|---|---|
| `rules.noUnusedFragments` | `"warn"` | `off`, `warn`, or `error` for fragments no operation reaches, directly or through other fragments. |
| `rules.loneAnonymousOperation` | `"error"` | Rejects an anonymous operation that shares a document with other operations. Each tagged template is still validated as its own document. |
| `rules.uniqueOperationNames` | `"error"` | Rejects duplicate operation names across all inspected documents. |
| `requireNamedOperations` | `false` | When `true`, every operation must have a name. Enable this when codegen requires named operations everywhere. |
| `clientDirectives` | `["client"]` | Field directives whose selections are client-only; those subtrees are skipped during server validation. |
| `clientSchema` | unset | Inline SDL or a config-relative `.graphql` path declaring client-only fields so `@client` selections do not fail validation. |
| `fragmentAliases` | `{}` | Explicit interpolation-expression → fragment-name fallback when static analysis cannot resolve a spread (for example a fragment object imported from another module). Object-property fragment maps are resolved automatically. |

### Apollo Client Directives

Standard Apollo Client documents use directives such as `@connection`,
`@nonreactive`, `@export`, `@unmask`, and `@defer`. Declare them through
`validation.clientSchema` so offline validation accepts them:

```graphql
directive @connection(key: String!, filter: [String!]) on FIELD
directive @nonreactive on FIELD | FRAGMENT_SPREAD | INLINE_FRAGMENT
directive @export(as: String!) on FIELD
directive @unmask(mode: String) on FRAGMENT_SPREAD
directive @defer(if: Boolean, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT

extend type Product {
  isFav: Boolean!
}
```

`clientSchema` is also passed to `@graphql-codegen/cli` and included in
`inputsHash`, so client-only fields and directives generate types and trigger
regeneration when the client schema changes.

`@defer` is a server capability. If your Strawberry backend enables it, keep
`@defer` in the backend SDL instead of masking it client-side.

`sync` also records an `inputsHash` over operations and codegen configuration, so
editing an operation regenerates codegen output even when the backend SDL hash is
unchanged. Edits that do not touch GraphQL do not trigger codegen. Sources with a
`custom` hook run again after any change to a file matched by `documents`. Use `check --artifacts` to verify that freshness without writing files.

---

## Examples

- [`examples/polyrepo-backend-strawberry`](examples/polyrepo-backend-strawberry) — Minimal Strawberry backend serving canonical SDL over `127.0.0.1:4099`
- [`examples/polyrepo-frontend-ts`](examples/polyrepo-frontend-ts) — TypeScript + Vue SFC frontend with `@graphql-codegen/cli` and `lefthook.yml`
- [`examples/polyrepo-frontend-graphql`](examples/polyrepo-frontend-graphql) — Raw `.graphql` snapshot frontend with zero codegen dependencies

---

## Development

### Python

```bash
cd packages/python
uv venv && uv pip install -e ".[dev]"
.venv/bin/pytest
```

### JavaScript / TypeScript & Cross-Language E2E

```bash
cd packages/js
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

### Releasing

The Python package and the npm packages are versioned and released independently. They stay compatible through the wire protocol's `protocolVersion`, not through matching package versions.

| Release | Bump the version in | Tag | Workflow |
| --- | --- | --- | --- |
| PyPI `sdl-bridge` | `packages/python/pyproject.toml`, `packages/python/src/sdl_bridge/_version.py` | `py-v<version>` | `.github/workflows/release-python.yml` |
| npm `@sdl-bridge/*` | `package.json` of `core`, `cli` and `unplugin`, and `VERSION` in `packages/js/packages/cli/src/index.ts` | `js-v<version>` | `.github/workflows/release-js.yml` |

Each release workflow checks that the tag matches those versions, then runs the same reusable test workflows CI uses (`test-python.yml`, `test-js.yml`) before publishing. A Python release also runs the JS E2E suite, which exercises the Python server. A version with a `-` suffix (for example `js-v0.3.0-rc.1`) is published as a GitHub pre-release, and on npm under the `next` dist-tag so `latest` is unchanged.

See [docs/DESIGN.md](docs/DESIGN.md) for the full architecture and wire protocol specification, and [protocol/v1-schema.json](protocol/v1-schema.json) for the shared JSON Schema.

---

## License

[MIT](LICENSE)
