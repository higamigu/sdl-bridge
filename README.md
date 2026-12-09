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
- **Offline-first pre-commit & CI guardrails:** Always-on offline GraphQL operation validation (`.graphql`, `.gql`, `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.mjs`, `.vue`), local artifact tamper checks, and configurable staleness policies (`off`, `warn`, `if-reachable`, `strict`) with `ciSource` fallback.

---

## Packages

| Package | Registry | Description |
|---|---|---|
| `sdl-bridge` (`sdl-bridge[strawberry]`) | PyPI | Python dev watcher, HTTP/SSE server (`/v1/*`), exporter, snapshot/breaking-change checker, and `pytest` helpers |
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

## Pre-Commit & CI

### Frontend Pre-Commit (`lefthook.yml`)

Validates all GraphQL operations offline against committed `.graphql` snapshots, verifies no generated artifacts were hand-edited, and checks for drift if the local backend is running:

```yaml
pre-commit:
  commands:
    sdl-bridge:
      glob: "**/*.{ts,tsx,js,jsx,mts,mjs,vue,graphql,gql,json}"
      run: npx sdl-bridge check
```

### Frontend CI (Strict Parity)

```yaml
- name: Verify GraphQL operations & schema parity
  run: npx sdl-bridge check --ci --stale-policy strict --format github
```

### Exit Codes (`@sdl-bridge/cli check`)

| Code | Meaning |
|---|---|
| `0` | All enabled checks passed |
| `1` | Invalid GraphQL operation(s), syntax errors, or duplicate operation/fragment names |
| `2` | Stale schema detected (active source hash differs from `.sdl-bridge.lock.json`) |
| `3` | Local artifact tampering or missing tracked artifact |
| `4` | Source unreachable or unhealthy under `strict` stale policy |
| `5` | Configuration error, missing/invalid local SDL, or runtime error |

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

See [DESIGN.md](DESIGN.md) for the full architecture and wire protocol specification, and [protocol/v1-schema.json](protocol/v1-schema.json) for the shared JSON Schema.

---

## License

[MIT](LICENSE)
