"""Minimal Strawberry schema exported by the polyrepo backend example."""

from __future__ import annotations

import strawberry


@strawberry.type
class Product:
    id: strawberry.ID
    name: str
    price_cents: int


@strawberry.type
class Query:
    @strawberry.field
    def greeting(self) -> str:
        return "hello from sdl-bridge"

    @strawberry.field
    def product(self, id: strawberry.ID) -> Product:
        return Product(id=id, name="Example product", price_cents=1999)


# The auth query root. ``Query`` remains the original public name so existing
# targets such as ``app.graphql.schema:schema`` keep working.
AuthQuery = Query


@strawberry.type
class AuthMutation:
    """Authenticated mutation root, merged into ``combined.py``."""

    @strawberry.mutation
    def login(self, email: str, password: str) -> str:
        return f"token-for-{email}:{len(password)}"


@strawberry.type
class PublicMutation:
    """Unauthenticated mutation root, merged into ``combined.py``."""

    @strawberry.mutation
    def register_user(self, email: str) -> bool:
        return bool(email)


schema = strawberry.Schema(query=Query)


def create_schema() -> strawberry.Schema:
    """Zero-argument factory alternative for ``[tool.sdl_bridge] target``."""

    return schema
