# Python consumer for `sdl-bridge` — design summary

Date: 2026-12-16 (updated 2026-12-17: `consumer watch`)
Status: implemented

## Purpose

The Python package originally produced schemas only. The consumer feature brings
the JavaScript consumer's guarantees to Python services that call another
backend's GraphQL API:

- Validate operations offline against committed upstream schema snapshots in
  pre-commit and CI.
- Optionally generate typed Python response and variable models so type checkers
  can check call sites.
- Keep production code free of `sdl_bridge` imports and add no runtime
  dependencies.

Exact CLI behavior and lockfile details are documented in
[`docs/DESIGN.md` section 10](DESIGN.md#10-python-consumer) and the root
README. This document records the design rationale and deliberate differences
from the JavaScript implementation.

## Scope

In scope:

- `sdl-bridge consumer sync`, `watch`, `validate`, and `check`, mirroring the
  JS commands, flags, output formats, and exit-code precedence
  (`5 > 3 > 1 > 4 > 2 > 0`).
- Config under `[tool.sdl_bridge]` and `[tool.sdl_bridge.sources.<name>]` in
  `pyproject.toml`, alongside existing producer keys.
- Static discovery in `.graphql`/`.gql` files and string-literal calls in `.py`
  files, without importing or executing project modules.
- Built-in codegen producing one plain-`typing` module per configured source.
- JS lockfile v1 compatibility with cross-process locking.
- A pytest helper and an offline pre-commit integration.

Out of scope for this version: a generated HTTP client, runtime response
validation, Apollo client-only schema features, delegation to third-party code
generators, and bundler-style dev-server integration. The `custom` hook covers
external generators.

## Key decisions

### Configuration and sources

- Python uses snake_case equivalents of JS config keys.
- `http` sources support sdl-bridge base URLs, direct static SDL URLs, optional
  `headers`, `timeout_ms`, and `poll_interval_ms` (watch only); `${VAR}`
  references in headers resolve from the environment at contact time so offline
  validation still works when credentials are absent.
- `file` sources read a local SDL path. `command` sources run a configured
  command and capture stdout as SDL bytes; optional `watch_paths` re-run it
  during `watch`. Both convert CRLF to LF, so the hash does not depend on git
  settings or the operating system.
- Paths resolve relative to the directory containing `pyproject.toml`.
- Configured `command` sources and `custom` output hooks execute through a
  shell, matching JS, and treat command configuration as trusted project code.
  Custom hooks inherit the caller's environment plus `SDL_BRIDGE_SOURCE`,
  absolute `SDL_BRIDGE_SDL_PATH`, and `SDL_BRIDGE_HASH`.
- Command timeouts terminate the process group on POSIX so shell descendants do
  not survive a timed-out run.
- If `outputs.sdl` is omitted, the snapshot is cached under
  `.sdl-bridge/cache/` and excluded from tamper checks.

### Watch

`consumer watch` follows the JS `BridgeCoordinator.start()` behavior. The SSE
connector was ported from an earlier prototype that shipped the consumer as a
separate `sdl-bridge-consumer` distribution; that packaging was not adopted.

- Threads, not asyncio: the rest of the consumer is synchronous and uses the
  standard library HTTP client, so `watch` runs one daemon thread per connector
  and per document watcher and adds no dependencies (`watchfiles` is already a
  producer dependency). A per-source lock serializes each source's pipeline;
  distinct sources run concurrently and fail in isolation.
- `watch` follows each source's `source` endpoint; `ci_source` is never used.
- `http` base URLs: the first fetch is conditional on the lockfile hash, and a
  `304` is trusted only when the snapshot, artifacts and lockfile are intact;
  otherwise the schema is downloaded unconditionally. The connector then
  subscribes to `/v1/events`. `connected` and `schema_updated` events whose hash
  differs from the last processed one trigger an unconditional fetch;
  `schema_error` is logged. On disconnect it reconnects with jittered backoff
  (500 ms × 2ⁿ, capped at 10 s, ±20%) and fetches before every reconnect, so
  changes made while the stream was down are not lost.
- An endpoint answering `/v1/events` with 404/405 or a non-SSE content type, and
  any direct `.graphql`/`.gql` URL, is polled every `poll_interval_ms`
  (default 5000). Polling sends the server's own last `ETag`, since static hosts
  often use opaque ETags.
- `file` sources watch the file's parent directory, so replacing the file by
  rename is detected. `command` sources run once at start and again when a
  `watch_paths` entry changes; entries resolve against the command's `cwd`.
- Sources with `codegen` or `custom` outputs also watch their `documents` and
  regenerate from the local snapshot when one changes. For `custom` this covers
  every file that matches `documents`, not only GraphQL and Python files. A
  document that fails validation is logged and watching continues.
- **Deliberate JS divergences:** documents are watched for `custom` outputs too,
  not only `codegen`, because the Python `inputsHash` covers documents for both: the extracted
  operations for `codegen`, and whole files for `custom`.
  An SSE stream silent for 60 s (four producer heartbeats) is treated as dead and
  reconnected. `watchfiles` can drop a change made shortly after its loop resumes
  from a previous change, so each watcher re-checks once on its next idle tick
  (about 1 s later). For documents and files this re-runs the short-circuiting
  pipeline; for commands it compares a stat fingerprint of `watch_paths`.
- Configuration errors (unknown `--source`, unset header variables, invalid
  lockfile) exit 5 before anything starts. Fetch and pipeline failures at
  runtime are logged and retried on the next event; `watch` exits 0 on
  `SIGINT`/`SIGTERM`.

### Validation and extraction

- `graphql-core` performs validation with the JS rule names and policy defaults
  (`off | warn | error`).
- Python extraction is static via `ast`. A document is a `.graphql`/`.gql` file
  or the first positional string-literal argument of a call named in
  `call_names`.
- **Deliberate JS divergence:** every document must contain the fragments it
  spreads. JS can collect fragments across files because bundler loaders carry
  them into the request; a Python call site sends exactly the string it wraps,
  so cross-document spreads would pass `check` then fail at the upstream server.
  Duplicate fragment names across documents are therefore allowed.

### Codegen

- Built-in codegen was chosen over delegating to `ariadne-codegen` so generated
  modules depend only on `typing`, preserve untyped HTTP helpers, and add no
  production dependencies.
- Each named operation gets `Variables`, `Result`, and `Response` `TypedDict`s.
  Input objects become `TypedDict`s, enums become `Literal` aliases, and unions
  and interfaces become unions of per-member `TypedDict`s.
- Enum and input types named like a Python keyword, or like a builtin that the
  module uses (`str`, `list`), get a trailing underscore: `class` becomes `class_`.
- A key is optional if `@include` or `@skip` can leave it out while its parent
  object is present. This also holds for merged selections of the same field.
- If `unique_operation_names` allows duplicate names, identical operations are
  generated once. Different operations with the same name are an error, because
  the generated types are named after the operation.
- Output is deterministic, uses functional `TypedDict` syntax for keyword and
  `__typename` fields, and adapts optional keys to the project's minimum Python
  version without `typing_extensions`.
- Custom scalar mappings accept only builtins and `typing` names; unsupported
  values are config errors and unmapped scalars default to `Any` with a warning.

### Lockfile and parity limits

- The lockfile is JS lockfile v1 with the same cross-process lock protocol, and
  `artifacts` tracks the snapshot, generated code, and declared custom outputs.
- **Deliberate JS divergence:** `inputsHash` is not byte-compatible across
  languages because Python does not reproduce JS serialization and glob
  internals. A source name should belong to either a JS or a Python consumer;
  the shared format and lock protocol still keep the file safe.

### Integrations

- `sdl_bridge.testing.assert_operations_valid()` runs offline validation and
  raises `AssertionError` with the text report on failure.
- The pre-commit hook invokes `sdl-bridge consumer check --offline` from the
  project's environment, so commits do not require the upstream to be running.
- In containers, `serve` must bind with `--host 0.0.0.0 --allow-remote` (dev
  only) for another container to reach it. CI uses `--offline` checks or a
  configured `ci_source`.
