# Compatibility review: Strawberry backend and Vue + Apollo frontend

Reviewed at `e41cad2` (v0.2.0). This is a review only and changes no code. Every finding below was reproduced with a scratch probe outside the repo.

Environment used for the probes:

- strawberry-graphql 0.345.3, with graphql-core 3.3.2 and 3.2.6
- graphql-js 16.15.0, `@graphql-codegen/cli` 8 (the workspace devDependency)
- Node 26, pnpm 12

## Summary

| Area | Status |
|---|---|
| Strawberry schema / zero-arg factory extraction | ✅ Works (auto-detected via `strawberry` adapter) |
| Strawberry Query / Mutation / Subscription, camelCase, defaults, `@specifiedBy`, `@deprecated` | ✅ Preserved |
| Strawberry `@oneOf` inputs | ❌ Directive dropped from exported SDL (F1) |
| Strawberry Federation (`@key`, `@link`, `_FieldSet` …) | ❌ Applied directives dropped; output is not a valid subgraph SDL (F2) |
| Canonical hash stable across supported graphql-core range | ❌ 3.2 vs 3.3 hash differs for the same schema (F3) |
| Vue SFC `<script>` + `<script setup lang="ts">`, Options API `apollo:` blocks | ✅ Plucked with correct line/column |
| `gql` from `graphql-tag` / `@apollo/client`, aliased import (`gql as g`), `/* GraphQL */` comments, client-preset `graphql()` | ✅ Plucked |
| `.graphql` with `#import`, cross-module `${FRAGMENT}` interpolation | ✅ Resolved |
| Apollo `@client` fields and fragments | ✅ Skipped with warning, or validated via `clientSchema` |
| Apollo client directives `@connection`, `@nonreactive`, `@defer`, `@export`, `@unmask` | ⚠️ Rejected as "Unknown directive" unless declared in `clientSchema`. This is undocumented (F4). |
| `clientSchema` + codegen | ❌ `validate` passes but `sync` fails (F5) |
| Generated codegen files containing `gql` (e.g. `typescript-vue-apollo`) | ✅ Excluded from plucking |

## Findings

### F1 (high): `@oneOf` input semantics are lost on export

`StrawberryAdapter.to_graphql_schema` returns `strawberry.Schema._schema`. Strawberry does not put the `@oneOf` applications into the graphql-core schema. It adds them only in its own printer (`str(schema)`). The graphql-core type has `is_one_of == False`, `ast_node is None`, and no `oneOf` marker, so `print_schema` emits a plain input:

```graphql
# str(strawberry.Schema)          # sdl-bridge canonical
input ProductBy @oneOf {          input ProductBy {
  id: ID                            id: ID
  slug: String                      slug: String
}                                 }
```

Consequences:

- The frontend validator accepts `product(by: { id: "1", slug: "x" })`. graphql-js 16 enforces `@oneOf` when the SDL carries it (`OneOf Input Object "B" must specify exactly one key.`), so this would otherwise be caught.
- Codegen emits a regular input type with optional fields instead of a oneOf union shape.
- Adding or removing `one_of=True` does not change the canonical hash, so the change cannot be detected as drift.

This extends item 7 of [design-review.md](design-review.md) (directive applications). `@oneOf` is semantic and part of the GraphQL spec, so dropping it is a correctness gap, not just lost metadata.

**Suggested direction:** for Strawberry, derive the schema from Strawberry's printer (`graphql.build_schema(str(schema))`), or post-process `_schema` with Strawberry's directive metadata before canonicalizing. Either way, check that `lexicographic_sort_schema` and `print_schema` keep the result on both graphql-core lines.

**Acceptance:** two schemas that differ only by `one_of=True` produce distinct hashes, and an operation passing two oneOf keys fails `sdl-bridge validate`.

### F2 (medium): Strawberry Federation schemas export a non-subgraph SDL

For `strawberry.federation.Schema`, the canonical output keeps the federation *definitions* (`directive @key`, `directive @link`, `scalar _FieldSet`, `link__Import`, `link__Purpose`). It drops every *application* (`schema @link(url: ".../federation/v2.x", import: ["@key"])`, `type FedProduct @key(fields: "id")`).

The result is internally consistent for operation validation. It is not usable as subgraph SDL (for rover or composition), and `@key` changes are invisible to the hash.

**Suggested direction:** document federation as "client-operation validation only", or fix it together with F1, since the same printer path would recover the applications.

### F3 (high): canonical hash depends on the installed graphql-core minor

`pyproject.toml` allows `graphql-core>=3.2.0,<4`, and Strawberry works with both 3.2.x and 3.3.x. The same Strawberry schema produced different SDL and hashes:

```
3.3.2 273807f1…  q: String = null @deprecated(reason: "gone")
3.2.6 095a6114…  q: String = null
```

graphql-core 3.2's printer omits `@deprecated` on input fields and arguments. Two backend developers, or a developer and CI, on different minors therefore publish different hashes for an unchanged schema. Under `strict`, that causes churn in `.sdl-bridge.lock.json` and false `exit 2` failures. Acceptance #6 (Python/JS byte parity) does not cover this, because it compares a single Python run with JS.

**Suggested direction:** either pin a printer-stable range, or make canonicalization independent of the printer version (for example, own the printer, or normalize deprecated input values). Then add a matrix test over 3.2.x and 3.3.x that asserts identical bytes for a schema using input/argument deprecation.

### F4 (medium): Apollo client directives fail validation by default

With default config, standard Apollo Client documents fail with `INVALID_OPERATION Unknown directive`. Probed: `@connection` on a field and an operation, `@nonreactive`, and `@defer`. `@client` alone is handled, because `clientDirectives` defaults to `["client"]`.

The workaround works: declare the directives in `validation.clientSchema`, for example:

```graphql
directive @connection(key: String!, filter: [String!]) on FIELD
directive @nonreactive on FIELD | FRAGMENT_SPREAD | INLINE_FRAGMENT
directive @defer(if: Boolean, label: String) on FRAGMENT_SPREAD | INLINE_FRAGMENT
```

However, the README describes `clientSchema` only for client fields, so this use isn't documented.

**Suggested direction:** document a ready-made Apollo `clientSchema` snippet, or add an opt-in preset (`validation.preset: "apollo"`). Note that `@defer` is a *server* capability. Strawberry supports it behind an experimental flag. If enabled, it should come from the backend SDL, not be masked client-side.

### F5 (high): `clientSchema` is not passed to codegen

`pipeline/codegen.ts` forces `config.schema = schemaPath`, the server snapshot only. Any document that relies on `validation.clientSchema` (`@client` fields, Apollo directives from F4) therefore passes `validate` and `check`, then breaks `sync`:

```
== validate
sdl-bridge: all checks passed (1 source)
== sync
[core] codegen failed: GraphQL Document Validation failed with 1 errors;
  Error 0: Cannot query field "isFav" on type "Product".
```

The pre-commit and CI story then contradicts the dev loop. The offline check is green, while the watcher or bundler plugin fails to regenerate types.

**Suggested direction:** pass `[schemaPath, clientSchema]` as codegen `schema` when `clientSchema` is set, and include it in `inputsHash`. Alternatively, document that users must add it through a codegen config file. Field-level `@client` without `clientSchema` also needs a defined behavior for codegen (today: hard failure).

**Acceptance:** an operation with an `@client` field declared in `clientSchema` passes `validate`, `sync`, and `check --artifacts`.

### F6 (low): Strawberry adapter fallback path is untested and brittle

If `_schema` is missing, the adapter falls back to `graphql.build_schema(str(target_obj))`. For federation schemas, `str()` emits `@link`/`@key` applications without their definitions, so `build_schema` would raise. That fallback also changes output semantics relative to the main path (it would keep `@oneOf`), so hashes would jump on a Strawberry upgrade.

The `strawberry-graphql>=0.200.0` floor is not exercised in tests. Only the latest version is installed.

**Suggested direction:** test the fallback explicitly, and add a CI matrix over the oldest supported Strawberry version and the latest.

## Test-suite observations (environmental, not product bugs)

- `pnpm test`: 12 e2e failures, all `spawn packages/python/.venv/bin/python ENOENT`. The e2e harness hard-codes a repo-local venv that the README's dev steps create but a fresh checkout lacks. A clearer precondition error or `SDL_BRIDGE_PYTHON` override would help contributors.
- `pytest`: 72/73 pass on both graphql-core 3.2.6 and 3.3.2. `test_watchfiles_triggers_a_reload` failed here because plain `watchfiles.awatch` received no events in this sandbox at all, so the cause is the environment, not sdl-bridge.

## Verified as compatible (no action)

- Vue SFC: `<script>` and `<script setup lang="ts">` in the same file, with Options API `apollo: { x: gql\`…\` }` blocks. Diagnostics map to the correct SFC line and column.
- `@vue/apollo-composable` `useQuery(gql\`…\`)`, `gql` from `graphql-tag` or `@apollo/client/core`, aliased import, `/* GraphQL */` comment literals, client-preset `graphql(\`…\`)`.
- Fragments via `.graphql` `#import`, and via `${FRAGMENT}` imported from another module.
- Codegen outputs listed under `outputs.codegen.generates` are excluded from document discovery, so generated `gql` documents do not cause duplicate-name errors.
- Strawberry subscriptions, mutations, default argument values, `auto_camel_case`, custom scalars with `@specifiedBy`, and output-field `@deprecated` all survive canonicalization.

## Resolution

| Finding | Resolution |
|---|---|
| F1 | Strawberry printer SDL is canonicalized with applied directives, so `@oneOf` survives and participates in the hash. |
| F2 | Federation applications (`@key`, `@link`) survive; missing definitions are merged so the exported SDL builds. |
| F3 | Supported range pinned to graphql-core 3.3+/Strawberry 0.328+, with a floor/latest CI matrix. |
| F4 | Apollo directives are documented with a ready-made `clientSchema` snippet. |
| F5 | `clientSchema` is passed to codegen and included in `inputsHash`. |
| F6 | Fallback behavior is tested, and the oldest supported Strawberry version runs in CI. |
