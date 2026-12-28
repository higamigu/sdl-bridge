# `sdl-bridge`

Dev-only GraphQL SDL server, exporter, and schema guard for Python backends with pluggable framework adapters.

- **Zero production footprint:** Strict dev dependency—never imported by production application code.
- **Pluggable adapters:** Built-in `graphql_core` and optional `sdl-bridge[strawberry]` (`entry_points` under `sdl_bridge.adapters`).
- **Subprocess-isolated reloads:** Fresh worker subprocess on every file change (`watchfiles`), retaining last-known-good SDL on syntax errors.
- **Core-owned canonicalization:** Lexicographic sorting, LF normalization, UTF-8 without BOM, and deterministic SHA-256 hashing.
- **Strawberry fidelity:** Exports preserve `@oneOf`, federation `@key`/`@link`, `@specifiedBy`, and deprecations.
- **Loopback-only by default:** Binds to `127.0.0.1:4099` and refuses non-loopback hosts unless `--allow-remote` is passed.

---

## Installation

```bash
# With Strawberry GraphQL adapter
pip install "sdl-bridge[strawberry]"

# Core only (raw graphql-core GraphQLSchema or third-party adapters)
pip install sdl-bridge
```

Requires Python 3.10+, graphql-core 3.3+, and (for the Strawberry extra)
Strawberry 0.328+.

## Configuration (`pyproject.toml`)

```toml
[tool.sdl_bridge]
target = "app.graphql.schema:schema"  # or zero-arg factory "app.graphql.schema:create_schema"
adapter = "auto"                      # "auto" | "strawberry" | "graphql_core" | custom
host = "127.0.0.1"
port = 4099
watch_paths = ["app"]
snapshot_path = "schema.graphql"
```

Relative paths (`watch_paths`, `snapshot_path`, `env_file`, `pythonpath`) and `ignore_globs` refer to the directory that contains this `pyproject.toml`. Paths passed on the command line refer to the current directory. To run commands from a subdirectory, also set `pythonpath = ["."]`, because Python imports the target from the current directory by default.

## CLI Commands

| Command | Description |
|---|---|
| `sdl-bridge serve [TARGET]` | Start the local HTTP/SSE dev server (`/v1/health`, `/v1/meta`, `/v1/schema.graphql`, `/v1/events`) |
| `sdl-bridge export [TARGET] [-o PATH]` | One-shot canonical SDL export (stdout or atomic file write) |
| `sdl-bridge hash [TARGET]` | Print the 64-char canonical SHA-256 hash |
| `sdl-bridge check [TARGET]` | Compare against `--snapshot PATH` and/or `--no-breaking-against PATH` |
| `sdl-bridge adapters [--json]` | List discovered `sdl_bridge.adapters` entry points |

### Combining Multiple Strawberry Schemas

If your app exposes separate root schemas (for example `auth_schema` and `public_schema`), combine them in a dev-only target module with `strawberry.tools.merge_types`:

```python
import strawberry
from strawberry.tools import merge_types
from app.graphql.schema import AuthMutation, AuthQuery, PublicMutation

ConsoleMutation = merge_types("ConsoleMutation", (AuthMutation, PublicMutation))
combined_schema = strawberry.Schema(query=AuthQuery, mutation=ConsoleMutation)
```

## `pytest` Helpers

```python
from sdl_bridge.testing import (
    assert_no_breaking_changes,
    assert_operations_valid,
    assert_schema_matches_snapshot,
    assert_schema_valid,
)

def test_schema_contract():
    assert_schema_valid("app.graphql.schema:schema")
    assert_schema_matches_snapshot("app.graphql.schema:schema", "schema.graphql")
    assert_no_breaking_changes("app.graphql.schema:schema", "baseline.graphql")
    assert_operations_valid()  # consumer: operations vs. committed upstream snapshots
```

## Consumer Commands

`sdl-bridge consumer sync | watch | validate | check` validates GraphQL operations in your Python code against another service's schema snapshot and can generate `TypedDict` types. `watch` keeps the snapshot and generated types current while you develop. Run the check in pre-commit as a `repo: local` hook (it uses the `sdl-bridge` installed in your dev environment):

```yaml
repos:
  - repo: local
    hooks:
      - id: sdl-bridge-consumer-check
        name: Validate GraphQL operations against consumed schemas
        entry: sdl-bridge consumer check --offline
        language: system
        pass_filenames: false
        types_or: [python, graphql]
```

Relative paths in `[tool.sdl_bridge]` (documents, outputs, file sources, command `cwd`, lockfile) resolve against the directory containing `pyproject.toml` (the config dir), not the current working directory.

See the "Python Consumer" section of the [repository README](https://github.com/higamigu/sdl-bridge#python-consumer-backend-to-backend).

## Documentation & Source

Full documentation, JS/TS frontend packages (`@sdl-bridge/cli`, `@sdl-bridge/core`, `@sdl-bridge/unplugin`), and examples:
https://github.com/higamigu/sdl-bridge

## License

MIT
