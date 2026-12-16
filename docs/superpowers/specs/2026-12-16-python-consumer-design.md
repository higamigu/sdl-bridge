# Python consumer for `sdl-bridge` — design

Date: 2026-12-16
Status: draft for approval (builder check done)

## Intent and why

Today the Python package only produces a schema: `serve`, `export`, `hash` and
`check` all describe the project's *own* GraphQL schema. Everything a schema
*consumer* needs (fetch another service's schema, keep a committed snapshot,
validate operations offline, detect drift) exists only in the JS packages.

Some Python services call another backend's GraphQL API. A typical setup is a
caller service that sends queries to an upstream service through a plain
`requests.post` helper (`post_graphql(payload: dict) -> dict`), with query
strings written inline in dicts. Nothing checks those queries against the
upstream schema, so an upstream rename surfaces as a runtime failure in
production.

The Python consumer brings the JS consumer's guarantees to Python callers:

- Operations are validated against a committed snapshot of the upstream
  schema in pre-commit and CI, always.
- When codegen is configured, typed Python (`TypedDict`s) is generated for each
  named operation's variables and response, so the project's type checker
  (for example `ty` or mypy) checks call sites.

Behavior must match the JS consumer: same concepts, same policies, same exit
codes, same lockfile format. Where Python differs, it is because the language
or ecosystem forces it, and this document says so.

## Goals

1. A `sdl-bridge consumer` command group with `sync`, `validate` and `check`,
   mirroring `@sdl-bridge/cli` `sync`, `validate` and `check`.
2. Consumer config in `pyproject.toml` under `[tool.sdl_bridge.sources.<name>]`,
   coexisting with the existing producer keys in the same `[tool.sdl_bridge]`
   table (a service may be both producer and consumer).
3. Always-on offline validation of operations found in `.graphql`/`.gql` files
   and in string literals passed to configured call names in `.py` files.
4. Optional built-in codegen producing a plain-Python types module per source.
5. Optional `custom` command hook, mirroring JS `outputs.custom`.
6. `.sdl-bridge.lock.json` in the JS lockfile v1 format, with tamper checks and
   staleness checks of generated artifacts (regenerated output compared with
   disk and lockfile hashes, as in JS; `inputsHash` only drives sync's
   short-circuit).
7. A pytest helper for validating operations from a test.

## Non-goals (first version)

- `consumer watch` (live SSE subscription). `sync` is one-shot. Watch can be
  added later; nothing in this design should prevent it.
- A generated client. Call sites keep their own HTTP code (`requests`,
  `httpx`, anything); sdl-bridge only provides checks and types.
- Runtime validation of responses or variables.
- Apollo-specific features (`clientSchema`, `clientDirectives`). Those exist
  in JS for browser clients; backend callers do not need them.
- Delegating codegen to ariadne-codegen or other third-party generators
  (reachable through the `custom` hook instead).

## Anti-goals (would be failure even if it works)

- **Production footprint.** Production code must never import `sdl_bridge`.
  Generated modules import only from the standard library (`typing`), never
  from `sdl_bridge`, and add no dependency to the consuming project.
- **Importing user code to find queries.** Extraction is static (`ast`); it
  never imports or executes the project's modules.
- **Behavior drift from JS.** A `check` that passes in JS for an equivalent
  setup must not fail in Python, and vice versa, except where documented.
- **Breaking producers.** Existing `[tool.sdl_bridge]` keys, existing commands
  (`serve`, `export`, `hash`, `check`, `adapters`) and their exit codes are
  unchanged.

## Constraints

- Python `>=3.10`, matching the package's floor. CI already runs a 3.10 floor
  job.
- Runtime dependencies stay as they are where possible: `graphql-core`
  (validation, schema building), `click`. Fetching uses the standard library
  (`urllib.request`); no new HTTP dependency.
- Hashing follows the JS invariant: SHA-256 of the exact UTF-8 bytes received
  or read, never re-printed. Tamper hashing of text artifacts normalizes
  `\r\n` to `\n` (JS v0.2 behavior).
- All disk writes are atomic (reuse `canonical.write_atomic`).
- The lockfile is shared-format with JS and uses the same cross-process
  advisory lock protocol (`<lockfile>.lock`, stale after 30s, wait up to 30s),
  so a JS and a Python consumer in one directory cannot corrupt it.

## Approaches considered

**Codegen engine** (the main build decision):

| | A. Built-in TypedDict generator | B. Delegate to ariadne-codegen |
|---|---|---|
| Output | One plain module of `TypedDict`s / `Literal`s per source | Full client: pydantic models + httpx client |
| Production deps | None (stdlib `typing` only) | pydantic, httpx |
| Call sites | Unchanged; annotate with generated types | Rewritten to the generated client |
| Query location | `.py` strings or `.graphql` files | `.graphql` files only |
| Cost | We own the generator | Thin passthrough; mature tool |

**Picked: A.** It keeps the zero-production-footprint rule, works with the
existing HTTP helpers without a client rewrite, and plugs straight into the
project's type checker. B remains reachable through the `custom` hook.

**Query location:** both `.graphql` files and `.py` string literals, matching
JS (which reads `.graphql` files and tagged templates). In `.py` files, the
equivalent of JS `tagNames` is a list of call names (default `["gql",
"graphql"]`). Because production code cannot import sdl-bridge, the project
defines its own identity marker (`def gql(document: str) -> str: return
document`) and wraps query strings with it.

## Design

### Configuration

Consumer settings live beside producer settings. Producer keys are unchanged;
the existing loader already ignores unknown keys, so adding these does not
affect producer commands.

```toml
[tool.sdl_bridge]
# producer keys (unchanged): target, adapter, port, ...

# consumer-wide settings (all optional)
lockfile = ".sdl-bridge.lock.json"    # relative to pyproject.toml directory
stale_policy = "if-reachable"         # off | warn | if-reachable | strict
tamper_check = true

[tool.sdl_bridge.validation]           # all optional
call_names = ["gql", "graphql"]
fail_on_warnings = false
require_named_operations = false
rules = { no_unused_fragments = "warn", lone_anonymous_operation = "error", unique_operation_names = "error" }

[tool.sdl_bridge.sources.upstream]
source = { type = "http", url = "http://127.0.0.1:4099", headers = { Authorization = "Bearer ${UPSTREAM_TOKEN}" } }
ci_source = { type = "http", url = "https://artifacts.example.com/upstream/schema.graphql" }
documents = ["app/**/*.py", "app/**/*.graphql"]
stale_policy = "strict"               # optional per-source override

[tool.sdl_bridge.sources.upstream.outputs]
sdl = { path = "app/clients/upstream/schema.graphql" }
codegen = { path = "app/clients/upstream/types.py", scalars = { DateTime = "str", JSONString = "str" } }
custom = { command = "...", cwd = ".", outputs = ["..."] }
```

Naming: snake_case equivalents of the JS keys (`ciSource` → `ci_source`,
`stalePolicy` → `stale_policy`, `tagNames` → `call_names`, and so on).
Rules mirror JS `validation.rules` names in snake_case with the same defaults.

Source types mirror JS:

- `http`: `url` is either an sdl-bridge server base URL (uses
  `GET /v1/schema.graphql`, `ETag`/`If-None-Match`, `X-SDL-Hash`, and
  `/v1/health` for `strict`) or a direct URL to a static SDL file — decided the
  same way the JS connector decides it. Optional `headers`, `timeout_ms`.
- `file`: `path` to an SDL file, relative to `pyproject.toml`'s directory.
- `command`: `cmd` writing SDL to stdout, optional `cwd`.

Python-specific: TOML cannot read the environment the way a JS config file can,
so string values in `headers` support `${VAR}` substitution from the
environment. An unset variable is a config error (exit 5) when that source is
actually contacted, not at load time, so `validate` works offline without it.

Validation rules at load time mirror JS: `documents` required and non-empty;
at least one of `outputs.sdl`, `outputs.codegen`, `outputs.custom`; no two
sources may resolve to the same output path; unknown keys inside consumer
tables are errors (typos must not silently disable checks).

If `outputs.sdl` is omitted, the snapshot is cached at
`.sdl-bridge/cache/<source>.schema.graphql` (the Python equivalent of JS's
`node_modules/.cache/...`) and excluded from tamper checks, as in JS.

### Commands

`sdl-bridge consumer ...` is a new click group; the existing top-level
producer commands are untouched. Flags mirror `@sdl-bridge/cli`:

| Command | Flags | Behavior |
|---|---|---|
| `consumer sync` | `--source NAME` (repeatable), `--ci`, `--force` | Fetch each source (from `ci_source` under `--ci` when defined), write the snapshot, run codegen then custom, update the lockfile. Short-circuits when the fetched hash and `inputsHash` match the lockfile and artifacts are intact, unless `--force`. |
| `consumer validate` | `--source`, `--format text\|json\|github` | Offline validation of all documents against the local snapshots. |
| `consumer check` | `--source`, `--ci`, `--stale-policy MODE`, `--offline`, `--no-tamper-check`, `--artifacts`, `--format` | `validate` + tamper check + stale policy; `--artifacts` regenerates codegen in memory and fails if disk output is stale. |

Exit codes and their precedence are the JS ones (`5 > 3 > 1 > 4 > 2 > 0`):
`0` pass, `1` invalid operations, `2` stale schema, `3` tampered or stale
artifact, `4` source unreachable under `strict`, `5` config / missing or
invalid snapshot / internal error. Output formats match JS: `text`, `json`
(`{ ok, exitCode, sources, diagnostics }`), `github` annotations.

Stale policies, endpoint selection (`ci_source` only with `--ci`, never forced
by `CI=true`), the 1500 ms probe timeout and `strict` health checking all
behave as in JS (DESIGN.md §6.2).

### Finding operations

- `.graphql` / `.gql`: whole file is one document.
- `.py`: parse with `ast` (no import, no execution). An operation is the first
  positional argument of a call whose callee is a bare name or attribute name
  in `call_names` (`gql(...)`, `helpers.gql(...)`), when that argument is a
  string literal or an implicit concatenation of string literals.
- Anything else in that position (f-string, variable, concatenation with `+`,
  `.format`) is a `DYNAMIC_DOCUMENT` warning (error with `fail_on_warnings`),
  unless the call line or the line above carries `# sdl-bridge-ignore`.
- Diagnostics point at the original `file:line:col`. For multi-line string
  literals, lines map exactly; columns map exactly when the literal contains no
  escape sequences, and otherwise fall back to the literal's start column.
- Discovery excludes `.venv`, `__pycache__`, `.git`, `node_modules`, and each
  source's own generated outputs.

### Validation

Same semantics as JS v0.2 (DESIGN.md §6.1 and §9.3), using graphql-core,
with one deliberate difference about fragments:

- **Every document must be self-contained.** A document is one `gql(...)`
  literal or one `.graphql` file. Each fragment an operation spreads,
  directly or through other fragments, must be defined in the same document;
  otherwise it is an `UNKNOWN_FRAGMENT` error. *Builder's call, differs from
  JS:* JS collects fragments across files because tagged templates and
  bundler loaders carry fragment definitions into the request. A Python call
  site sends exactly the string it wraps, so a cross-document spread would pass
  `check` and then be rejected by the upstream server — the failure this
  feature exists to prevent.
- Consequently the same fragment may be defined in several documents; duplicate
  fragment names across documents are not reported (duplicates within one
  document still are, via graphql-core).
- Each operation is validated with its document's fragments; one anonymous
  operation per document is allowed unless `require_named_operations`.
- Duplicate operation names across a source's documents are reported.
- Rule policies (`off | warn | error`) as configured.

Interpolated fragments (JS `fragmentAliases`, identifier resolution) have no
Python equivalent in this version, since `.py` extraction only accepts literal
strings.

### Codegen

Runs only when `outputs.codegen` is configured. Writes one module per source,
built from the snapshot and that source's documents.

For each **named** operation `OpName`:

- `OpNameVariables`: a `TypedDict` of the operation's variables. Non-null
  variables without a default are required keys; nullable or defaulted ones are
  optional keys.
- `OpNameResult`: a `TypedDict` describing `data` for that operation, following
  the selection set (aliases respected, fragments inlined, `__typename`
  included when selected).
- `OpNameResponse`: `{ data: OpNameResult | None, errors: NotRequired[list[GraphQLError]] }`
  with a module-level `GraphQLError` `TypedDict`, so a helper returning the raw
  JSON can be annotated end to end.

Shared types: input objects become `TypedDict`s; enums become `Literal[...]`
aliases. Nested selections become their own `TypedDict`s with deterministic
names derived from the operation name and field path (`QueryResult_a_b`);
when two paths would yield the same name (`a_b` vs `a { b }`), the later one in
traversal order gets a numeric suffix (`QueryResult_a_b_2`).

Scalars: `ID`/`String` → `str`, `Int` → `int`, `Float` → `float`,
`Boolean` → `bool`; custom scalars use the `scalars` map and default to `Any`
with a warning listing unmapped scalars. Nullable fields become `T | None`.

`scalars` values are limited to builtins and `typing` names (`str`, `int`,
`float`, `bool`, `Any`, `dict[str, Any]`, `list[Any]`, and combinations of
these). Anything else, such as a dotted import path, is a config error.
*Builder's call:* nothing converts values at runtime, so the JSON value is what
the caller receives; `datetime.datetime` for a `DateTime` scalar would be a
type that lies. Restricting values also keeps generated imports to `typing`.

Anonymous operations get no types and produce a warning naming the file and
line (types need a name).

Output rules:

- Deterministic: same snapshot + documents + config → byte-identical file.
- Header comment marks it generated and not to be edited.
- Imports only from `typing`, and only what the project's minimum Python
  (from `[project] requires-python`, defaulting to the package floor) has:
  where `NotRequired` is unavailable (< 3.11), use the `total=False` base-class
  split instead. No `typing_extensions`.
- The generated file's hash is recorded in the lockfile `artifacts` map.

`inputsHash` mirrors JS: the snapshot hash, sorted document hashes, and the
serialized `outputs.codegen` / `outputs.custom` config. `check --artifacts`
regenerates in memory and exits `3` (`STALE_ARTIFACT`) on mismatch.

### Lockfile

JS lockfile v1, unchanged:

```json
{
  "lockfileVersion": 1,
  "sources": {
    "upstream": {
      "sdlHash": "<sha256>",
      "sdlPath": "app/clients/upstream/schema.graphql",
      "updatedAt": "<iso8601>",
      "artifacts": {
        "app/clients/upstream/schema.graphql": "<sha256>",
        "app/clients/upstream/types.py": "<sha256>"
      },
      "inputsHash": "<sha256>"
    }
  }
}
```

As in JS, `artifacts` tracks the snapshot (when `outputs.sdl` is set), the
codegen file and custom outputs. Paths are POSIX, relative to the `pyproject.toml` directory. Read-modify-write
holds the same in-process and cross-process locks as JS.

A source name in a lockfile belongs to one tool. If a JS and a Python consumer
share a lockfile, they must use different source names; Python does not try to
reproduce JS's `inputsHash` inputs byte for byte (JSON serialization,
fast-glob matching). *Builder's call:* sharing one entry would force exact
parity with JS internals for no real use case; the shared format and lock
protocol are what keep a shared file safe.

### pytest helper

In `sdl_bridge.testing`:

```python
def assert_operations_valid(source: str | None = None, *, config_dir: str | Path | None = None) -> None: ...
```

Runs the offline validation for one source (or all) using the project's
config and raises `AssertionError` listing diagnostics.

### Pre-commit hook

Add `sdl-bridge-consumer-check` to `.pre-commit-hooks.yaml`
(`entry: sdl-bridge consumer check`, `pass_filenames: false`).

### Adopting it in a caller service (illustration, not part of this build)

```python
# app/common/graphql.py
def gql(document: str) -> str:
    return document
```

The helper's return type changes from `dict` to `Any`, because type checkers
refuse to assign a plain `dict` to a `TypedDict`:

```python
# app/common/http.py
def post_graphql(payload: dict) -> Any: ...
```

```python
from app.clients.upstream.types import ProductByIdResponse, ProductByIdVariables
from app.common.graphql import gql

variables: ProductByIdVariables = {"id": product_id}
response: ProductByIdResponse = post_graphql({
    "query": gql("""
        query ProductById($id: ID!) {
            product(id: $id) { id name price }
        }
    """),
    "variables": variables,
})
```

*Builder's call:* codegen does not emit a typed request helper or operation
constants in this version; bridging an untyped HTTP helper is the consuming
project's choice (`-> Any` or `typing.cast`), and the README shows both.

Note: fields that return JSON-encoded strings (a `String` or `JSONString`
scalar the caller then `json.loads`) get `str` result types. Validation still
catches wrong fields, arguments and variable types for them.

## Upstream schema source (resolved)

The motivating upstream already runs `sdl-bridge serve` in its dev container,
so the `http` source covers it and no introspection source is needed in this
build. Introspecting a live endpoint that does not run sdl-bridge stays out of
scope; a `command` source wrapping an introspection script is the documented
workaround.

Two setup notes for container-based dev environments (documentation, not
code):

- `serve` binds to loopback by default. For another container to reach it, the
  upstream must start it with `--host 0.0.0.0 --allow-remote` (dev only), and
  the caller's `source.url` must use the container's network name.
- The caller's CI usually cannot reach a dev container. CI either runs
  `consumer check --offline` (validation and tamper checks against the
  committed snapshot) or points `ci_source` at a schema the upstream's CI
  publishes. The default `if-reachable` policy already passes when the server
  is not running.

## Left to the builder

- Module layout inside `sdl_bridge` (suggested: `sdl_bridge/consumer/` with
  `config`, `sources`, `extract`, `validate`, `codegen`, `lockfile`, `guard`,
  `formatters`, `cli`).
- Exact naming scheme for nested generated types, as long as it is
  deterministic and collision-free.
- How unions and interfaces are typed in results (per-member `TypedDict`s
  joined in a union is the expected shape).
- Diagnostic code names, reusing JS codes where an equivalent exists.
- Test strategy, including a cross-language test that a Python and a JS
  consumer produce identical lockfile entries for the same source.
- README and DESIGN.md updates.
