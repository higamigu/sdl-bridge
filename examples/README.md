# sdl-bridge examples

Three small repositories that demonstrate the polyrepo workflow:

1. `polyrepo-backend-strawberry` — Strawberry schema exposed by `sdl-bridge serve`.
2. `polyrepo-frontend-ts` — codegen plus typed `.ts`/`.mts`/`.vue` operations.
3. `polyrepo-frontend-graphql` — raw `.graphql`/`.gql` documents only.

Start the backend first, run `../scripts/link-local.sh .` in a frontend
(until `@sdl-bridge/*` is published), then run
`./node_modules/.bin/sdl-bridge sync`. Frontends commit
their canonical `.graphql` snapshot, generated artifacts, and
`.sdl-bridge.lock.json`, so the offline `check` command works afterwards. Each
example has its own README with exact commands.
