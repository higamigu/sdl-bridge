# Polyrepo frontend (raw GraphQL) example

This example needs only committed `.graphql`/`.gql` documents and the canonical
SDL snapshot — no codegen peer dependency is installed or invoked.

## What is configured

- `source`: the local `sdl-bridge serve` URL (`http://127.0.0.1:4099`).
- `ciSource`: an artifact URL used by `sdl-bridge check --ci`.
- `outputs.sdl`: `src/graphql/core.schema.graphql` (committed).
- Documents: `src/**/*.graphql` and `src/**/*.gql`.
- `lefthook.yml` runs the offline guard on every commit.

## Run it from this repository

```bash
# 1. Start the backend example in another terminal.
cd ../polyrepo-backend-strawberry
python -m venv .venv
.venv/bin/pip install -e "../../packages/python[strawberry]" -e .
.venv/bin/sdl-bridge serve

# 2. Install the released packages and sync the snapshot.
cd ../polyrepo-frontend-graphql
pnpm install
./node_modules/.bin/sdl-bridge sync
```

## Offline pre-commit / CI

```bash
./node_modules/.bin/sdl-bridge check
./node_modules/.bin/sdl-bridge check --ci --stale-policy strict
```

Ordinary commits work with the backend stopped: operations are validated against
the committed snapshot, and `stalePolicy: "if-reachable"` skips the remote probe
when no dev server is listening.

## Use the packages from this repository

To try local changes to `packages/js`, build them and link them instead of
running `pnpm install`:

```bash
pnpm --dir ../../packages/js install
pnpm --dir ../../packages/js build
../scripts/link-local.sh .
```
