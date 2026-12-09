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
# 1. Build the local JS workspace once.
pnpm --dir ../../packages/js install
pnpm --dir ../../packages/js build

# 2. Start the backend example in another terminal.
cd ../polyrepo-backend-strawberry
python -m venv .venv
.venv/bin/pip install -e "../../packages/python[strawberry]" -e .
.venv/bin/sdl-bridge serve

# 3. Link the in-repo packages and sync the snapshot.
#    (Use `pnpm install` instead once @sdl-bridge/* is published.)
cd ../polyrepo-frontend-graphql
../scripts/link-local.sh .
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

When `@sdl-bridge/*` packages are published, run `pnpm install` instead of
`../scripts/link-local.sh`; `package.json` already lists the released versions.
