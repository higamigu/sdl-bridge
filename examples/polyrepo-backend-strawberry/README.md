# Polyrepo backend — Strawberry example

A minimal Strawberry application whose schema is exposed to frontend repositories
by the `sdl-bridge` dev server. The backend never imports any frontend package.

## Run it from this repository

```bash
cd examples/polyrepo-backend-strawberry
python -m venv .venv
.venv/bin/pip install -e "../../packages/python[strawberry]" -e ".[dev]"
.venv/bin/sdl-bridge serve
```

The server advertises the canonical schema at `http://127.0.0.1:4099`:

- `GET /v1/health`
- `GET /v1/meta`
- `GET /v1/schema.graphql`
- `GET /v1/events` (SSE)

The target is the Strawberry schema **instance** in `app/graphql/schema.py`.
`app.graphql.schema:create_schema` is an equivalent zero-argument factory and is
auto-detected the same way:

```bash
.venv/bin/sdl-bridge export app.graphql.schema:create_schema
```

## Offline snapshot check

`pyproject.toml` sets `snapshot_path = "schema.graphql"`, so the committed backend
contract can be verified without starting a server:

```bash
.venv/bin/sdl-bridge check
```

In a real project this command belongs in a local pre-commit hook that runs in the
application environment, where Strawberry and the application's own dependencies
are installed.

## Combined auth + public schema (`merge_types`)

Applications often expose separate auth and public roots. A frontend codegen
target needs a single SDL document: pointing it at two SDL files does not work
because both declare their own `schema { ... }` block, so the last root wins.
`app/graphql/combined.py` merges the auth and public mutation roots with
`strawberry.tools.merge_types`:

```python
import strawberry
from strawberry.tools import merge_types

from app.graphql.schema import AuthMutation, AuthQuery, PublicMutation

CombinedMutation = merge_types("CombinedMutation", (AuthMutation, PublicMutation))
combined_schema = strawberry.Schema(query=AuthQuery, mutation=CombinedMutation)
```

Export it as a separate target:

```bash
.venv/bin/sdl-bridge export app.graphql.combined:combined_schema -o console.graphql
```

The default `app.graphql.schema:schema` target and the committed
`schema.graphql` snapshot are unchanged; the combined target adds `login` and
`registerUser` for clients that need both roots. `packages/python/tests/test_adapters.py`
asserts that both mutation fields survive canonical export. Public query fields
are already on the auth query root in this example; a future public-only query
field must also be merged into the combined query root or it will be silently
omitted.
