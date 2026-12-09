"""Adapter for raw ``graphql-core`` schemas (always available)."""

from __future__ import annotations

from typing import Any

import graphql
from graphql import GraphQLSchema

from ..errors import UnsupportedSchemaError
from .base import AdapterResult


class GraphQLCoreAdapter:
    """Pass-through adapter for an already-built ``graphql.GraphQLSchema``."""

    name = "graphql_core"
    priority = 10
    install_hint = None

    def is_available(self) -> bool:
        return True

    def can_handle(self, target_obj: Any) -> bool:
        return isinstance(target_obj, GraphQLSchema)

    def to_graphql_schema(self, target_obj: Any) -> AdapterResult:
        if not isinstance(target_obj, GraphQLSchema):
            raise UnsupportedSchemaError(
                f"graphql_core adapter cannot handle {type(target_obj).__module__}."
                f"{type(target_obj).__qualname__}; expected graphql.GraphQLSchema."
            )
        return AdapterResult(
            schema=target_obj,
            adapter_name=self.name,
            adapter_version=getattr(graphql, "__version__", None),
        )
