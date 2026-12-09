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


schema = strawberry.Schema(query=Query)


def create_schema() -> strawberry.Schema:
    """Zero-argument factory alternative for ``[tool.sdl_bridge] target``."""

    return schema
