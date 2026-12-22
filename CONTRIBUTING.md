# Contributing to sdl-bridge

Thanks for your interest in contributing! Bug reports, docs fixes, and pull
requests are all welcome.

By participating in this project you agree to follow our
[Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting Bugs and Requesting Features

- Search [existing issues](https://github.com/higamigu/sdl-bridge/issues) first
  to avoid duplicates.
- Use the issue templates for bug reports and feature requests. Include which
  package is affected (`sdl-bridge` Python package, `@sdl-bridge/core`,
  `@sdl-bridge/cli`, `@sdl-bridge/unplugin`, or the protocol) and its version.
- For security vulnerabilities, do not open a public issue; contact the
  maintainer privately at higamigu@gmail.com.

## Development Setup

The repository contains two independent packages plus the shared wire protocol:

```
packages/python/   Python package (src/sdl_bridge, tests/)
packages/js/       pnpm workspace: packages/core, packages/cli, packages/unplugin
protocol/          Shared JSON Schema (v1-schema.json)
docs/              Architecture and design documents
examples/          Example backend and frontend projects
```

Requirements: Python >= 3.10, Node >= 20, pnpm 12.28.0, and `uv`.

### Python

```bash
cd packages/python
uv venv
uv pip install -e ".[dev]"
.venv/bin/pytest
```

The Python test suite is checked against Python 3.10 (dependency floor) and
Python 3.12 (latest dependencies).

### JavaScript / TypeScript

```bash
cd packages/js
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

Some JS tests are end-to-end tests that drive the Python server, so install the
Python package first (see above). CI runs `pnpm install --frozen-lockfile`,
`pnpm typecheck`, `pnpm build`, and `pnpm test`.

## Making Changes

1. Fork the repository and create a branch from `main`.
2. Keep changes focused and update docs or tests when behavior changes.
3. Follow existing code style and conventions:
   - Python: keep code compatible with Python 3.10+ and existing typing style.
   - TypeScript: keep packages ESM-compatible and export types from package
     entry points.
   - Protocol changes: update `protocol/v1-schema.json` and the design docs in
     `docs/` together, and consider compatibility with existing consumers.
4. Run the relevant test suite(s) locally before opening a pull request. If you
   changed Python code, also run the JS suite since E2E tests use the Python
   server. If you changed `protocol/` or `.github/workflows/`, run both suites.
5. Write clear commit messages describing what changed and why.

## Pull Requests

Fill out the pull request template, including a summary, the type of change,
and the checks you ran. Link any related issues. Keep pull requests as small as
practical; large changes are easier to review when split into focused commits.

Maintainers may ask for changes or additional tests before merging. Do not
bump package versions or create release tags unless asked; releases are handled
by maintainers (see the Releasing section of the [README](README.md#releasing)).
