# `@sdl-bridge/cli`

Frontend CLI for [`sdl-bridge`](https://github.com/higamigu/sdl-bridge): watch and sync GraphQL SDL sources, validate operations offline, and enforce pre-commit / CI schema parity.

## Installation

```bash
pnpm add -D @sdl-bridge/cli @sdl-bridge/core
```

## Commands

| Command | Description |
|---|---|
| `sdl-bridge watch` | Subscribe to all configured sources (HTTP/SSE, file, command) and watch documents for live codegen updates |
| `sdl-bridge sync [--ci] [--force]` | One-shot pull and artifact generation (short-circuits when SDL + inputs + artifacts are unchanged) |
| `sdl-bridge validate [--format text\|json\|github]` | Offline GraphQL operation validation across `.graphql`, `.gql`, `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.mjs`, and `.vue` |
| `sdl-bridge check [--offline] [--artifacts] [--ci] [--stale-policy MODE] [--format text\|json\|github]` | Full pre-commit & CI guard (validation + tamper check + optional codegen freshness + staleness policy) |

## Pre-Commit & CI Examples

### Offline Pre-Commit (`lefthook.yml`)

```yaml
pre-commit:
  commands:
    sdl-bridge:
      glob: "**/*.{ts,tsx,js,jsx,mts,mjs,vue,graphql,gql,json}"
      run: npx sdl-bridge check --offline --artifacts
```

### Strict CI Drift Guard

```yaml
- name: Verify GraphQL operations & schema parity
  run: npx sdl-bridge check --ci --stale-policy strict --artifacts --format github
```

## Exit Codes (`check`)

| Code | Meaning |
|---|---|
| `0` | All enabled checks passed |
| `1` | Invalid GraphQL operation(s), syntax errors, or duplicate names |
| `2` | Stale schema detected (active source hash differs from `.sdl-bridge.lock.json`) |
| `3` | Local artifact tampering, missing tracked artifact, or stale `--artifacts` codegen output |
| `4` | Source unreachable or unhealthy under `strict` stale policy |
| `5` | Configuration error, missing/invalid local SDL, or runtime error |

## Documentation & Source

https://github.com/higamigu/sdl-bridge

## License

MIT
