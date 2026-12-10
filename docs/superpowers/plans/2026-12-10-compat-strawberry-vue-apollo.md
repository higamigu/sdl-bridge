# Strawberry + Vue/Apollo Compatibility Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve findings F1–F6 from `docs/compat-strawberry-vue-apollo.md` so Strawberry exports preserve `@oneOf` and federation applications, hashes are printer-stable, Apollo client schemas flow through codegen, and contributors get clear preconditions.

**Architecture:** The Python adapter contract gains an optional framework-printed SDL string. Core still owns normalization, sorting, and hashing, but when a Strawberry printer exposes applied directives that `graphql-core` drops, the core merges those applications and any missing directive/type definitions into a deterministic AST before printing. On the JS side, `validation.clientSchema` is resolved once, passed to codegen as an extra schema pointer, and folded into `inputsHash`.

**Tech Stack:** Python 3.10+, graphql-core 3.3.x, Strawberry 0.328+, pytest; TypeScript, graphql-js 16, `@graphql-codegen/cli` 8, Vitest, pnpm.

**Spec:** `docs/compat-strawberry-vue-apollo.md`

## Global Constraints

- Python dependencies become `graphql-core>=3.3.0,<4` and `strawberry-graphql>=0.328.0` (extra and dev).
- Canonical SDL stays UTF-8 without BOM, LF-normalized, with exactly one trailing newline and a lowercase SHA-256.
- Existing hashes for Strawberry schemas with no applied Strawberry/federation directives must not change.
- Adapter-provided SDL is an input to core canonicalization, not a replacement for it.
- `validation.clientSchema` continues to accept inline SDL or a config-relative `.graphql` path.
- A client schema change must invalidate codegen freshness even when the server SDL hash is unchanged.
- `requires-python >= 3.10` and Node 20+ remain unchanged.

## Review Focus

- **Plain Strawberry hash churn:** a schema with no applied directives must produce the same bytes with and without the new SDL path.
- **Federation validity:** exported federation SDL must include both applications (`@key`, `@link`) and the definitions needed to parse it.
- **Client schema drift:** editing `clientSchema` must make `check --artifacts` fail until `sync` regenerates.
- **Inline client schema:** codegen must accept inline SDL, not mistakenly treat it as a file path.
- **Oldest supported versions:** the floor install (Strawberry 0.328.0 / graphql-core 3.3.0) must pass the same compatibility tests as latest.

---

### Task 1: Preserve Strawberry applied directives in canonical SDL

**Files:**
- Modify: `packages/python/src/sdl_bridge/adapters/base.py`
- Modify: `packages/python/src/sdl_bridge/adapters/strawberry.py`
- Modify: `packages/python/src/sdl_bridge/canonical.py`
- Modify: `packages/python/src/sdl_bridge/worker.py`
- Test: `packages/python/tests/test_canonical.py`
- Test: `packages/python/tests/test_adapters.py`

**Interfaces:**
- Consumes: `GraphQLSchema`, `graphql.print_schema`, `graphql.parse`, `graphql.print_ast`.
- Produces:
  - `AdapterResult(schema: GraphQLSchema, adapter_name: str, adapter_version: str | None = None, sdl: str | None = None)`
  - `canonicalize_schema(schema: GraphQLSchema, sort_schema: bool = True, *, sdl: str | None = None) -> CanonicalResult`

- [ ] **Step 1: Write failing tests for `@oneOf`, federation, and plain-schema stability**

Add to `packages/python/tests/test_canonical.py`:

```python
def test_canonicalize_preserves_strawberry_one_of() -> None:
    strawberry = pytest.importorskip("strawberry")
    from typing import Annotated

    from sdl_bridge.adapters.strawberry import StrawberryAdapter

    @strawberry.input(one_of=True)
    class ProductBy:
        id: strawberry.ID | None
        slug: str | None

    @strawberry.input
    class PlainInput:
        old: Annotated[str | None, strawberry.field(deprecation_reason="gone")] = None

    @strawberry.type
    class Query:
        @strawberry.field
        def product(self, by: ProductBy, plain: PlainInput) -> str:
            return "x"

    result = StrawberryAdapter().to_graphql_schema(strawberry.Schema(query=Query))
    canonical = canonicalize_schema(result.schema, sdl=result.sdl)

    assert "input ProductBy @oneOf" in canonical.sdl
    assert "directive @oneOf on INPUT_OBJECT" in canonical.sdl
    assert 'old: String = null @deprecated(reason: "gone")' in canonical.sdl
    # The merged SDL must remain buildable, not just printable.
    build_schema(canonical.sdl)

    @strawberry.input
    class NotOneOf:
        id: strawberry.ID | None
        slug: str | None

    @strawberry.type
    class PlainQuery:
        @strawberry.field
        def product(self, by: NotOneOf) -> str:
            return "x"

    plain = StrawberryAdapter().to_graphql_schema(strawberry.Schema(query=PlainQuery))
    plain_canonical = canonicalize_schema(plain.schema, sdl=plain.sdl)
    assert plain_canonical.hash != canonical.hash


def test_canonicalize_preserves_strawberry_federation_directives() -> None:
    strawberry = pytest.importorskip("strawberry")
    from sdl_bridge.adapters.strawberry import StrawberryAdapter

    @strawberry.federation.type(keys=["id"])
    class FedProduct:
        id: strawberry.ID
        name: str

    @strawberry.type
    class Query:
        @strawberry.field
        def product(self) -> FedProduct:
            return FedProduct(id="1", name="x")

    result = StrawberryAdapter().to_graphql_schema(
        strawberry.federation.Schema(query=Query)
    )
    canonical = canonicalize_schema(result.schema, sdl=result.sdl)

    assert 'type FedProduct @key(fields: "id")' in canonical.sdl
    assert "@link(" in canonical.sdl
    build_schema(canonical.sdl)


def test_canonicalize_plain_strawberry_is_unchanged_by_sdl_path() -> None:
    strawberry = pytest.importorskip("strawberry")
    from sdl_bridge.adapters.strawberry import StrawberryAdapter

    @strawberry.type
    class Query:
        """Query description."""

        @strawberry.field(description="Field description")
        def zebra(self) -> str:
            return "z"

        @strawberry.field
        def alpha(self) -> str:
            return "a"

    result = StrawberryAdapter().to_graphql_schema(strawberry.Schema(query=Query))
    assert canonicalize_schema(result.schema, sdl=result.sdl) == canonicalize_schema(
        result.schema
    )
```

Add to `packages/python/tests/test_adapters.py`:

```python
def test_strawberry_fallback_returns_printed_sdl(monkeypatch) -> None:
    pytest.importorskip("strawberry")
    adapter = StrawberryAdapter()
    monkeypatch.setattr(StrawberryAdapter, "can_handle", lambda self, obj: True)

    class FakeSchema:
        def __str__(self) -> str:
            return "type Query { fallback: String }"

    result = adapter.to_graphql_schema(FakeSchema())
    assert result.sdl == "type Query { fallback: String }"


def test_strawberry_fallback_federation_failure_is_actionable(monkeypatch) -> None:
    pytest.importorskip("strawberry")
    adapter = StrawberryAdapter()
    monkeypatch.setattr(StrawberryAdapter, "can_handle", lambda self, obj: True)

    class FakeFederationSchema:
        def __str__(self) -> str:
            return 'type Query @key(fields: "id") { id: ID! }'

    with pytest.raises(UnsupportedSchemaError, match="_schema|printed SDL"):
        adapter.to_graphql_schema(FakeFederationSchema())
```

- [ ] **Step 2: Run the new tests and confirm they fail**

Run:

```bash
cd packages/python
.venv/bin/pytest tests/test_canonical.py tests/test_adapters.py -q
```

Expected: FAIL because `AdapterResult` has no `sdl` field and `canonicalize_schema` has no `sdl` keyword.

- [ ] **Step 3: Implement adapter SDL plumbing**

In `adapters/base.py`, add the optional field:

```python
@dataclass(frozen=True)
class AdapterResult:
    schema: GraphQLSchema
    adapter_name: str
    adapter_version: str | None = None
    # Framework-printed SDL may carry applied directives that graphql-core
    # does not retain on the schema object. Core still sorts/normalizes/hashes.
    sdl: str | None = None
```

In `adapters/strawberry.py`, print once and use it in both paths:

```python
printed = str(target_obj)
schema = getattr(target_obj, "_schema", None)
if not isinstance(schema, GraphQLSchema):
    try:
        schema = graphql.build_schema(printed)
    except Exception as exc:
        raise UnsupportedSchemaError(
            "Strawberry schema has no usable graphql-core `_schema` and its "
            f"printed SDL could not be built: {exc}"
        ) from exc

return AdapterResult(
    schema=schema,
    adapter_name=self.name,
    adapter_version=_strawberry_version(),
    sdl=printed,
)
```

Keep the existing `can_handle` check before this block.

In `worker.py`, pass it through:

```python
canonical = canonicalize_schema(
    adapter_result.schema,
    sort_schema=sort_schema,
    sdl=adapter_result.sdl,
)
```

- [ ] **Step 4: Implement deterministic SDL canonicalization in `canonical.py`**

Add internal helpers. The entry point keeps the old path for XML-free schemas:

```python
def canonicalize_schema(
    schema: GraphQLSchema,
    sort_schema: bool = True,
    *,
    sdl: str | None = None,
) -> CanonicalResult:
    canonical_sdl = None
    if sdl is not None:
        canonical_sdl = _merge_applied_directives(schema, sdl, sort_schema)
    if canonical_sdl is None:
        printable = lexicographic_sort_schema(schema) if sort_schema else schema
        canonical_sdl = print_schema(printable)
    # existing LF/trailing-newline/hash normalization follows
```

`_merge_applied_directives` must:

1. Parse `sdl` and `print_schema(schema)`.
2. Collect applied-directive keys as `(definition kind, type name, field name, directive name)` across schema definitions, type definitions, field definitions, field arguments, input fields, and enum values; ignore directive arguments only for this presence comparison.
3. Return `None` when the printed SDL has no applications absent from the core schema. This is what keeps plain Strawberry hashes byte-identical.
4. Otherwise start from the printed-SDL definitions and append every core definition whose name is not already present, skipping `SchemaDefinitionNode` / `SchemaExtensionNode`. This adds `directive @key`, `directive @link`, `scalar _FieldSet`, `enum link__Purpose`, etc. while keeping `@oneOf`'s own definition.
5. If `sort_schema`, sort the merged document deterministically: schema definition first, directives by name, types by name; fields/arguments/input fields/enum values/union members/interfaces/directive locations by name; directive applications by name.
6. Print with `graphql.print_ast` and return the string.

Implement node rebuilding with `node.__class__(**{key: getattr(node, key) for key in node.keys})` plus overrides so descriptions and all other fields survive. Handle definition, extension, field, input-value, and enum-value nodes.

- [ ] **Step 5: Run the focused tests**

Run:

```bash
cd packages/python
.venv/bin/pytest tests/test_canonical.py tests/test_adapters.py -q
```

Expected: PASS, including the unchanged plain-Strawberry assertion.

- [ ] **Step 6: Run the full Python suite**

Run:

```bash
cd packages/python
.venv/bin/pytest -q
```

Expected: PASS except the known environmental `test_watchfiles_triggers_a_reload` failure.

- [ ] **Step 7: Commit**

```bash
git add packages/python/src/sdl_bridge/adapters/base.py \
  packages/python/src/sdl_bridge/adapters/strawberry.py \
  packages/python/src/sdl_bridge/canonical.py \
  packages/python/src/sdl_bridge/worker.py \
  packages/python/tests/test_canonical.py \
  packages/python/tests/test_adapters.py
git commit -m "fix(python): preserve Strawberry applied directives in canonical SDL"
```

---

### Task 2: Pin the printer-stable Python dependency range and add a compat matrix

**Files:**
- Modify: `packages/python/pyproject.toml`
- Modify: `.github/workflows/ci.yml`
- Test: `packages/python/tests/test_canonical.py`

**Interfaces:**
- Consumes: canonicalization from Task 1.
- Produces: supported floor `graphql-core==3.3.0` and `strawberry-graphql==0.328.0`.

- [ ] **Step 1: Add the deprecation regression test**

Add to `packages/python/tests/test_canonical.py`:

```python
def test_canonicalize_keeps_input_and_argument_deprecation() -> None:
    schema = build_schema(
        '''
        type Query {
          q(old: String = null @deprecated(reason: "gone")): String
        }
        input In {
          old: String = null @deprecated(reason: "gone")
        }
        '''
    )

    result = canonicalize_schema(schema)

    assert 'q(old: String = null @deprecated(reason: "gone")): String' in result.sdl
    assert 'old: String = null @deprecated(reason: "gone")' in result.sdl
```

- [ ] **Step 2: Run it on the current graphql-core**

Run:

```bash
cd packages/python
.venv/bin/pytest tests/test_canonical.py::test_canonicalize_keeps_input_and_argument_deprecation -q
```

Expected: PASS on 3.3.x; it becomes the guard that the supported floor cannot regress.

- [ ] **Step 3: Raise the dependency floors**

In `packages/python/pyproject.toml`:

```toml
dependencies = [
  "graphql-core>=3.3.0,<4",
  ...
]

[project.optional-dependencies]
strawberry = ["strawberry-graphql>=0.328.0"]
dev = [
  ...
  "strawberry-graphql>=0.328.0",
]
```

- [ ] **Step 4: Add the floor/latest CI matrix**

Append a second job to `.github/workflows/ci.yml`:

```yaml
  python-compat:
    name: Python compat (${{ matrix.label }})
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        include:
          - label: floor
            strawberry: "0.328.0"
            graphql: "3.3.0"
          - label: latest
            strawberry: "latest"
            graphql: "latest"
    steps:
      - uses: actions/checkout@v7
      - uses: astral-sh/setup-uv@v10.4.2
        with:
          python-version: "3.12"
      - name: Install pinned Python dependencies
        working-directory: packages/python
        run: |
          unset VIRTUAL_ENV
          uv venv
          uv pip install -e ".[dev]"
          if [ "${{ matrix.strawberry }}" != "latest" ]; then
            uv pip install "strawberry-graphql==${{ matrix.strawberry }}" "graphql-core==${{ matrix.graphql }}"
          fi
          .venv/bin/pytest -q
```

- [ ] **Step 5: Verify the floor locally**

Run:

```bash
uv venv /tmp/sdl-bridge-floor
uv pip install --python /tmp/sdl-bridge-floor/bin/python -e "packages/python[dev]"
uv pip install --python /tmp/sdl-bridge-floor/bin/python "graphql-core==3.3.0" "strawberry-graphql==0.328.0"
/tmp/sdl-bridge-floor/bin/pytest packages/python/tests -q
```

Expected: the same pass/fail profile as the main environment (the watchfiles sandbox flake is environmental).

- [ ] **Step 6: Commit**

```bash
git add packages/python/pyproject.toml .github/workflows/ci.yml packages/python/tests/test_canonical.py
git commit -m "build(python): pin printer-stable graphql-core and Strawberry range"
```

---

### Task 3: Pass `validation.clientSchema` to codegen

**Files:**
- Create: `packages/js/packages/core/src/validator/client-schema.ts`
- Modify: `packages/js/packages/core/src/validator/validate.ts`
- Modify: `packages/js/packages/core/src/pipeline/codegen.ts`
- Modify: `packages/js/packages/core/src/index.ts`
- Test: `packages/js/packages/core/tests/codegen.test.ts`

**Interfaces:**
- Consumes: `ValidationConfig` from `config.ts`.
- Produces:
  - `isInlineClientSdl(value: string): boolean`
  - `resolveClientSchemaPointer(validation: ValidationConfig | undefined, configDir: string): string | undefined`
  - `CodegenRunOptions.clientSchema?: string`

- [ ] **Step 1: Write failing codegen tests**

Add to `packages/js/packages/core/tests/codegen.test.ts`:

```ts
it("passes an inline clientSchema to codegen as a second schema", async () => {
  const calls: Record<string, unknown>[] = [];
  const cli = createFakeCli({
    generate: async (config) => {
      calls.push(config);
      return [{ filename: "generated/fake.ts", content: "export {};\n" }];
    },
  });
  const clientSchema = "extend type Query { isFav: Boolean! }";

  await runCodegen({
    sourceName: "core",
    configDir: directory,
    config: { generates: { "generated/fake.ts": { plugins: ["typescript"] } } },
    schemaPath: path.join(directory, "schema.graphql"),
    clientSchema,
    dependencies: {
      importCodegen: async () => cli,
      writeFile: async () => undefined,
    },
  });

  expect(calls[0]?.schema).toEqual([
    path.join(directory, "schema.graphql"),
    clientSchema,
  ]);
});

it("generates client fields declared by clientSchema", async () => {
  await linkNodeModules();
  await fs.writeFile(
    path.join(directory, "src/client.graphql"),
    "query ClientHello { hello isFav @client }\n",
  );

  const artifacts = await runCodegen({
    sourceName: "core",
    configDir: directory,
    config: {
      generates: {
        "generated/types.ts": {
          plugins: ["typescript", "typescript-operations"],
        },
      },
    },
    schemaPath: path.join(directory, "schema.graphql"),
    documents: ["src/**/*.graphql"],
    clientSchema: "extend type Query { isFav: Boolean! }",
  });

  const content = await fs.readFile(artifacts[0]!.path, "utf8");
  expect(content).toContain("isFav");
  expect(content).toContain("ClientHelloQuery");
});
```

- [ ] **Step 2: Run them and confirm they fail**

Run:

```bash
cd packages/js
pnpm --filter @sdl-bridge/core test -- --run tests/codegen.test.ts
```

Expected: FAIL because `clientSchema` is not part of `CodegenRunOptions` and `config.schema` stays a single path.

- [ ] **Step 3: Add the shared client-schema resolver**

Create `packages/js/packages/core/src/validator/client-schema.ts`:

```ts
import * as path from "node:path";
import type { ValidationConfig } from "../config.js";

export function isInlineClientSdl(value: string): boolean {
  const trimmed = value.trim();
  if (/\.(graphql|gql)$/i.test(trimmed)) {
    return false;
  }
  return (
    trimmed.includes("\n") ||
    /^(#|extend\s|(type|interface|union|enum|input|scalar|schema|directive)\s)/.test(
      trimmed,
    )
  );
}

export function resolveClientSchemaPointer(
  validation: ValidationConfig | undefined,
  configDir: string,
): string | undefined {
  const configured = validation?.clientSchema;
  if (configured === undefined) {
    return undefined;
  }
  return isInlineClientSdl(configured)
    ? configured
    : path.resolve(configDir, configured);
}
```

In `validate.ts`, delete the private `isInlineClientSdl` and import the shared one.

- [ ] **Step 4: Inject the client schema into codegen**

In `pipeline/codegen.ts`:

```ts
export interface CodegenRunOptions {
  // ...
  /** Inline SDL or absolute client-schema path merged into the codegen schema. */
  clientSchema?: string;
}
```

Replace the forced schema assignment:

```ts
config.schema =
  options.clientSchema === undefined
    ? schemaPath
    : [schemaPath, options.clientSchema];
```

Add `export * from "./validator/client-schema.js";` to `src/index.ts`.

- [ ] **Step 5: Run the focused tests**

Run:

```bash
cd packages/js
pnpm --filter @sdl-bridge/core test -- --run tests/codegen.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/js/packages/core/src/validator/client-schema.ts \
  packages/js/packages/core/src/validator/validate.ts \
  packages/js/packages/core/src/pipeline/codegen.ts \
  packages/js/packages/core/src/index.ts \
  packages/js/packages/core/tests/codegen.test.ts
git commit -m "fix(codegen): include validation.clientSchema in codegen schema"
```

---

### Task 4: Fold `clientSchema` into `inputsHash` and all runner/guard paths

**Files:**
- Modify: `packages/js/packages/core/src/pipeline/inputs.ts`
- Modify: `packages/js/packages/core/src/pipeline/runner.ts`
- Modify: `packages/js/packages/core/src/coordinator.ts`
- Modify: `packages/js/packages/core/src/guard.ts`
- Test: `packages/js/packages/core/tests/freshness.test.ts`

**Interfaces:**
- Consumes: `resolveClientSchemaPointer` from Task 3.
- Produces:
  - `InputsHashOptions.clientSchema?: string`
  - `SourceRunnerOptions.validation?: ValidationConfig`
  - `artifactFreshnessDiagnostics(..., validation)` internal guard plumbing.

- [ ] **Step 1: Write a failing freshness/guard test**

Add to `packages/js/packages/core/tests/freshness.test.ts`:

```ts
it("regenerates codegen when only clientSchema changes, and check --artifacts sees it", async () => {
  await linkNodeModules();
  await write("schema.graphql", "type Query { product: Product! }\ntype Product { id: ID! }\n");
  await write("schema/client.graphql", "extend type Product { isFav: Boolean! }\n");
  await write(
    "src/query.ts",
    [
      'import { gql } from "graphql-tag";',
      "",
      "export const Q = gql`",
      "  query Product {",
      "    product { id isFav @client }",
      "  }",
      "`;",
      "",
    ].join("\n"),
  );

  const sourceConfig: SourceConfig = {
    source: { type: "file", path: "schema.graphql" },
    documents: ["src/**/*.ts"],
    outputs: {
      sdl: { path: "generated/schema.graphql" },
      codegen: {
        generates: {
          "generated/types.ts": {
            plugins: ["typescript", "typescript-operations"],
          },
        },
      },
    },
  };
  const config: SdlBridgeConfig = {
    stalePolicy: "off",
    validation: { clientSchema: "schema/client.graphql" },
    sources: { core: sourceConfig },
  };
  const runner = runnerFor(sourceConfig, undefined, config.validation);
  const payload = payloadFor(
    "type Query { product: Product! }\ntype Product { id: ID! }\n",
  );

  expect((await runner.sync(payload)).status).toBe("written");
  const generated = await fs.readFile(
    path.join(directory, "generated/types.ts"),
    "utf8",
  );
  expect(generated).toContain("isFav");

  const fresh = await check({
    config,
    configDir: directory,
    artifacts: true,
    stalePolicy: "off",
  });
  expect(fresh.exitCode).toBe(0);

  await write("schema/client.graphql", "extend type Product { isFav: Boolean! note: String }\n");
  const stale = await check({
    config,
    configDir: directory,
    artifacts: true,
    stalePolicy: "off",
  });
  expect(stale.exitCode).toBe(3);
  expect(
    stale.diagnostics.some((diagnostic) => diagnostic.code === "STALE_ARTIFACT"),
  ).toBe(true);

  expect((await runner.sync(payload)).status).toBe("written");
  expect((await fs.readFile(path.join(directory, "generated/types.ts"), "utf8"))).toContain("note");
  const recovered = await check({
    config,
    configDir: directory,
    artifacts: true,
    stalePolicy: "off",
  });
  expect(recovered.exitCode).toBe(0);
}, 30_000);
```

Update the local `runnerFor` helper signature in the same test file to accept `validation`:

```ts
function runnerFor(
  sourceConfig: SourceConfig,
  dependencies?: ConstructorParameters<typeof SourceRunner>[0]["dependencies"],
  validation?: SdlBridgeConfig["validation"],
): SourceRunner {
  return new SourceRunner({
    sourceName: "core",
    sourceConfig,
    configDir: directory,
    lockfile: new LockfileManager({
      lockfilePath: path.join(directory, ".sdl-bridge.lock.json"),
      configDir: directory,
    }),
    ...(validation === undefined ? {} : { validation }),
    ...(dependencies === undefined ? {} : { dependencies }),
  });
}
```

- [ ] **Step 2: Run it and confirm it fails**

Run:

```bash
cd packages/js
pnpm --filter @sdl-bridge/core test -- --run tests/freshness.test.ts
```

Expected: FAIL because the runner ignores `validation` and codegen never receives `clientSchema`.

- [ ] **Step 3: Add client schema to `inputsHash`**

In `pipeline/inputs.ts`, import `isInlineClientSdl` from `../validator/client-schema.js` and add:

```ts
export interface InputsHashOptions {
  // ...
  /** Inline SDL or absolute client-schema path. */
  clientSchema?: string;
}
```

In `computeInputsHash`, after reading `configFileContents`:

```ts
const clientSchemaContents =
  options.clientSchema === undefined
    ? undefined
    : isInlineClientSdl(options.clientSchema)
      ? options.clientSchema
      : await readConfigFile(configDir, options.clientSchema);
```

Add the key only when defined so sources without a client schema keep their previous `inputsHash`:

```ts
const material = {
  version: 1,
  sdlHash: options.sdlHash,
  documents,
  ...(clientSchemaContents === undefined
    ? {}
    : { clientSchema: clientSchemaContents }),
  codegen: /* ... */,
  custom: /* ... */,
};
```

Also add the absolute client schema path to the `ignorePaths` passed to `collectDocumentInputs` so it cannot be counted twice.

- [ ] **Step 4: Pass it through the runner, coordinator, and guard**

In `pipeline/runner.ts`:

```ts
import type { SourceConfig, ValidationConfig } from "../config.js";
import { resolveClientSchemaPointer } from "../validator/client-schema.js";

export interface SourceRunnerOptions {
  // ...
  validation?: ValidationConfig;
}
```

Store `this.validation = options.validation`, compute:

```ts
const clientSchema = resolveClientSchemaPointer(this.validation, this.configDir);
```

Pass `clientSchema` to both `runCodegen(...)` and `computeInputsHash(...)`.

In `coordinator.ts`, pass `validation: this.config.validation` into every `new SourceRunner({...})`.

In `guard.ts`, add `validation` to the `artifactFreshnessDiagnostics` arguments, resolve the pointer, and pass `clientSchema` to `generateCodegen`. In `check`, call it with `options.config.validation`.

- [ ] **Step 5: Run focused and full JS tests**

Run:

```bash
cd packages/js
pnpm typecheck
pnpm --filter @sdl-bridge/core test -- --run tests/codegen.test.ts tests/freshness.test.ts
pnpm test -- --run
```

Expected: unit tests PASS. The two known watch-event E2E flakes may still fail in this sandbox.

- [ ] **Step 6: Commit**

```bash
git add packages/js/packages/core/src/pipeline/inputs.ts \
  packages/js/packages/core/src/pipeline/runner.ts \
  packages/js/packages/core/src/coordinator.ts \
  packages/js/packages/core/src/guard.ts \
  packages/js/packages/core/tests/freshness.test.ts
git commit -m "fix(core): track and generate clientSchema codegen artifacts"
```

---

### Task 5: Document Apollo directives, adapter SDL, and the new version floors

**Files:**
- Modify: `README.md`
- Modify: `packages/js/packages/core/README.md`
- Modify: `packages/python/README.md`
- Modify: `docs/DESIGN.md`
- Modify: `docs/compat-strawberry-vue-apollo.md`

- [ ] **Step 1: Add the Apollo client-schema snippet to `README.md`**

Inside "Validation Configuration (v0.2.0)", after the option table, add:

````markdown
### Apollo Client Directives

Standard Apollo Client documents use directives such as `@connection`,
`@nonreactive`, `@export`, `@unmask`, and `@defer`. Declare them through
`validation.clientSchema` so offline validation accepts them:

```graphql
directive @connection(key: String!, filter: [String!]) on FIELD
directive @nonreactive on FIELD | FRAGMENT_SPREAD
directive @export(as: String!) on FIELD
directive @unmask(mode: String!) on FRAGMENT_SPREAD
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
````

- [ ] **Step 2: Update the core and Python package READMEs**

- Core README: add `clientSchema: "src/graphql/client-schema.graphql"` to the config example and one sentence that it is shared by `validate`, `sync`, and `check`.
- Python README: state that Strawberry exports preserve `@oneOf`, federation `@key`/`@link`, `@specifiedBy`, and deprecations, and that supported versions are graphql-core 3.3+ / Strawberry 0.328+.

- [ ] **Step 3: Update `docs/DESIGN.md`**

- §3.1: note that adapters may supply framework-printed SDL and core merges applied directives before sorting/hashing; the supported printer range starts at graphql-core 3.3.
- §4.2: add `sdl: str | None` to `AdapterResult` and describe when Strawberry populates it.
- §5.2/§9: document that `validation.clientSchema` joins the codegen `schema` array and is part of `inputsHash`.

- [ ] **Step 4: Add a resolution table to the compatibility review**

Append to `docs/compat-strawberry-vue-apollo.md`:

```markdown
## Resolution

| Finding | Resolution |
|---|---|
| F1 | Strawberry printer SDL is canonicalized with applied directives, so `@oneOf` survives and participates in the hash. |
| F2 | Federation applications (`@key`, `@link`) survive; missing definitions are merged so the exported SDL builds. |
| F3 | Supported range pinned to graphql-core 3.3+/Strawberry 0.328+, with a floor/latest CI matrix. |
| F4 | Apollo directives are documented with a ready-made `clientSchema` snippet. |
| F5 | `clientSchema` is passed to codegen and included in `inputsHash`. |
| F6 | Fallback behavior is tested, and the oldest supported Strawberry version runs in CI. |
```

- [ ] **Step 5: Commit**

```bash
git add README.md packages/js/packages/core/README.md packages/python/README.md \
  docs/DESIGN.md docs/compat-strawberry-vue-apollo.md
git commit -m "docs: document Apollo client schemas and canonicalization fixes"
```

---

### Task 6: Fail fast when the E2E Python interpreter is missing

**Files:**
- Modify: `packages/js/tests/e2e-helpers.ts`
- Modify: `packages/js/tests/e2e.test.ts`

**Interfaces:**
- Produces: `assertPythonAvailable(): Promise<void>`.

- [ ] **Step 1: Add the precondition helper**

In `e2e-helpers.ts`, add `existsSync` to the existing `node:fs` import, then add:

```ts
export async function assertPythonAvailable(): Promise<void> {
  if (!existsSync(PYTHON_BIN)) {
    throw new Error(
      `E2E Python interpreter not found at ${PYTHON_BIN}.\n` +
        `Create it with:\n` +
        `  cd packages/python && uv venv && uv pip install -e ".[dev]"\n` +
        `Or set SDL_BRIDGE_PYTHON to an interpreter that has sdl-bridge installed.`,
    );
  }
  const result = await runProcess(PYTHON_BIN, ["-c", "import sdl_bridge"], {
    timeoutMs: 15_000,
  });
  if (result.code !== 0) {
    throw new Error(
      `E2E Python interpreter ${PYTHON_BIN} cannot import sdl_bridge.\n` +
        `Install it with:\n` +
        `  cd packages/python && uv pip install -e ".[dev]"\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}
```

- [ ] **Step 2: Call it before the suite builds the CLI**

In `e2e.test.ts`, import `assertPythonAvailable` and change the `beforeAll`:

```ts
beforeAll(async () => {
  await assertPythonAvailable();
  await ensureCliBuilt();
}, 120_000);
```

- [ ] **Step 3: Verify the clear failure and the normal path**

Run once with a guaranteed-missing interpreter:

```bash
cd packages/js
SDL_BRIDGE_PYTHON=/tmp/does-not-exist/pytest pnpm test -- --run tests/e2e.test.ts
```

Expected: a single clear "E2E Python interpreter not found" error, not twelve `spawn ... ENOENT` failures.

Then run normally:

```bash
cd packages/js
pnpm test -- --run tests/e2e.test.ts
```

Expected: same pass profile as before (the two sandbox watch-event flakes may remain).

- [ ] **Step 4: Commit**

```bash
git add packages/js/tests/e2e-helpers.ts packages/js/tests/e2e.test.ts
git commit -m "test(e2e): fail fast with setup instructions when Python is missing"
```

---

### Task 7: Final verification

- [ ] **Step 1: Run the complete Python suite on the installed environment**

```bash
cd packages/python
.venv/bin/pytest -q
```

Expected: PASS except the known `test_watchfiles_triggers_a_reload` sandbox failure.

- [ ] **Step 2: Run the floor dependency suite**

```bash
uv venv /tmp/sdl-bridge-final-floor
uv pip install --python /tmp/sdl-bridge-final-floor/bin/python -e "packages/python[dev]"
uv pip install --python /tmp/sdl-bridge-final-floor/bin/python "graphql-core==3.3.0" "strawberry-graphql==0.328.0"
/tmp/sdl-bridge-final-floor/bin/pytest packages/python/tests -q
```

Expected: same pass profile as Step 1.

- [ ] **Step 3: Run JS typecheck, build, and tests**

```bash
cd packages/js
pnpm typecheck
pnpm build
pnpm test -- --run
```

Expected: PASS except the known sandbox watch-event E2E flakes.

- [ ] **Step 4: Verify the compatibility acceptance checks manually**

```bash
cd packages/python
.venv/bin/python -c "..."  # oneOf/federation probe from Task 1
```

Confirm:
- two schemas differing only by `one_of=True` have different hashes;
- federation canonical SDL contains `@key`/`@link` and builds with `graphql.build_schema`;
- a plain Strawberry schema hash is byte-identical with and without the SDL path.

- [ ] **Step 5: Commit any final adjustments**

```bash
git status --short
git add -A
git commit -m "test: complete compatibility regression coverage"
```
