# Python consumer for `sdl-bridge` — design summary

Date: 2026-12-16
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

- `sdl-bridge consumer sync`, `validate`, and `check`, mirroring the JS
  commands, flags, output formats, and exit-code precedence (`5 > 3 > 1 > 4 > 2 > 0`).
- Config under `[tool.sdl_bridge]` and `[tool.sdl_bridge.sources.<name>]` in
  `pyproject.toml`, alongside existing producer keys.
- Static discovery in `.graphql`/`.gql` files and string-literal calls in `.py`
  files, without importing or executing project modules.
- Built-in codegen producing one plain-`typing` module per configured source.
- JS lockfile v1 compatibility with cross-process locking.
- A pytest helper and an offline pre-commit integration.

Out of scope for this version: `consumer watch`, a generated HTTP client,
runtime response validation, Apollo client-only schema features, and delegation
to third-party code generators. The `custom` hook covers external generators.

## Key decisions

### Configuration and sources

- Python uses snake_case equivalents of JS config keys.
- `http` sources support sdl-bridge base URLs, direct static SDL URLs, optional
  `headers`, and `timeout_ms`; `${VAR}` references in headers resolve from the
  environment at contact time so offline validation still works when credentials
  are absent.
- `file` sources read a local SDL path. `command` sources run a configured
  command and capture stdout as SDL bytes.
- Paths resolve relative to the directory containing `pyproject.toml`.
- Configured `command` sources and `custom` output hooks execute through a
  shell, matching JS, and treat command configuration as trusted project code.
  Custom hooks inherit the caller's environment plus `SDL_BRIDGE_SOURCE`,
  absolute `SDL_BRIDGE_SDL_PATH`, and `SDL_BRIDGE_HASH`.
- Command timeouts terminate the process group on POSIX so shell descendants do
  not survive a timed-out run.
- If `outputs.sdl` is omitted, the snapshot is cached under
  `.sdl-bridge/cache/` and excluded from tamper checks.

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
