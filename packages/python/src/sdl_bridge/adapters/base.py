"""Plugin adapter contract shared by all framework integrations."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol

from graphql import GraphQLSchema


@dataclass(frozen=True)
class AdapterResult:
    """A framework-neutral GraphQL schema plus adapter provenance."""

    schema: GraphQLSchema
    adapter_name: str
    adapter_version: str | None = None
    # Framework-printed SDL may carry applied directives that graphql-core
    # does not retain on the schema object. Core still sorts/normalizes/hashes.
    sdl: str | None = None


class SchemaAdapter(Protocol):
    """Protocol implemented by built-in and third-party adapters."""

    name: str
    priority: int  # Higher runs earlier during auto-detection.
    install_hint: str | None

    def is_available(self) -> bool:
        """Return True if the adapter's optional framework library is importable."""
        ...

    def can_handle(self, target_obj: Any) -> bool:
        """Return True if target_obj belongs to this adapter."""
        ...

    def to_graphql_schema(self, target_obj: Any) -> AdapterResult:
        """Convert target_obj into a standard graphql-core GraphQLSchema."""
        ...
