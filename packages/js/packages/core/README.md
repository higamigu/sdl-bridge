# `@sdl-bridge/core`

Core engine for [`sdl-bridge`](https://github.com/higamigu/sdl-bridge): config loading (`defineConfig`), multi-source HTTP/SSE/file/command connectors, atomic artifact pipeline (`sdl`, optional `@graphql-codegen/cli`, `custom`), cross-process lockfile v1, offline GraphQL operation validator, and pre-commit/CI guard.

## Installation

```bash
pnpm add -D @sdl-bridge/core
# Optional peer dependency for TypeScript codegen:
pnpm add -D @graphql-codegen/cli @graphql-codegen/typescript @graphql-codegen/typescript-operations
```

## Configuration (`sdl-bridge.config.ts`)

```ts
import { defineConfig } from "@sdl-bridge/core";

export default defineConfig({
  stalePolicy: "if-reachable",
  tamperCheck: true,
  validation: {
    requireNamedOperations: false,
    clientDirectives: ["client"],
    clientSchema: "src/graphql/client-schema.graphql",
    rules: {
      noUnusedFragments: "warn",
      loneAnonymousOperation: "error",
      uniqueOperationNames: "error",
    },
  },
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

`validation.clientSchema` is shared by `validate`, `sync`, and `check`, so client-only fields and Apollo client directives resolve consistently across offline validation, codegen, and guard runs.

## Programmatic API

```ts
import { BridgeCoordinator, check, loadConfig, validate } from "@sdl-bridge/core";
```

- `loadConfig()` — discovers and loads `sdl-bridge.config.{ts,mts,mjs,js,json}` via `jiti`.
- `BridgeCoordinator` — runs multi-source HTTP/SSE, file, command, and document watchers with serial per-source coalescing and atomic writes.
- `validate()` — offline GraphQL operation validation across `.graphql`, `.gql`, `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.mjs`, and `.vue` files with exact `file:line:col` coordinates.
- `check()` — full guard combining `validate()`, artifact tamper check, optional in-memory codegen freshness (`artifacts: true`), and staleness policy (`off`, `warn`, `if-reachable`, `strict`).

## Documentation & Source

https://github.com/higamigu/sdl-bridge

## License

MIT
