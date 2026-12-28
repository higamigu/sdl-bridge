# Polyrepo frontend (TypeScript + codegen) example

This frontend treats the backend as a dev-time HTTP source and commits the
canonical SDL snapshot plus generated TypeScript. Production builds, Docker
images, and `git bisect` therefore never need the backend running.

## What is configured

- `source`: the local `sdl-bridge serve` URL (`http://127.0.0.1:4099`).
- `ciSource`: an artifact URL used by `sdl-bridge check --ci`.
- `outputs.sdl`: `src/graphql/core.schema.graphql` (committed).
- `outputs.codegen`: `src/graphql/core.generated.ts`, generated in memory and
  written atomically through `@graphql-codegen/cli`.
- Operations live in `.ts`, `.mts`, and `.vue` (`<script setup>`) files.
- `lefthook.yml` validates every supported extension, including `.mts`/`.mjs`.

## Run it from this repository

```bash
# 1. Start the backend example in another terminal.
cd ../polyrepo-backend-strawberry
python -m venv .venv
.venv/bin/pip install -e "../../packages/python[strawberry]" -e .
.venv/bin/sdl-bridge serve

# 2. Install the released packages and sync artifacts.
cd ../polyrepo-frontend-ts
pnpm install
./node_modules/.bin/sdl-bridge sync
```

## Offline pre-commit / CI

```bash
./node_modules/.bin/sdl-bridge check
./node_modules/.bin/sdl-bridge check --ci --stale-policy strict
```

`check` always validates operations against the committed SDL, verifies that
the snapshot and generated TypeScript still match `.sdl-bridge.lock.json`, and
only then probes the configured stale policy. The backend being offline is
expected for ordinary polyrepo commits.

## Use the packages from this repository

To try local changes to `packages/js`, build them and link them instead of
running `pnpm install`:

```bash
pnpm --dir ../../packages/js install
pnpm --dir ../../packages/js build
../scripts/link-local.sh .
```
