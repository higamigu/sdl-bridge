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
