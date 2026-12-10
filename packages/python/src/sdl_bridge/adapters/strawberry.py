"""Optional Strawberry adapter (``pip install "sdl-bridge[strawberry]"``)."""

from __future__ import annotations

import importlib.metadata
import importlib.util
from typing import Any

import graphql
from graphql import GraphQLSchema

from ..errors import AdapterUnavailableError, UnsupportedSchemaError
from .base import AdapterResult


def _strawberry_version() -> str | None:
    try:
        import strawberry

        version = getattr(strawberry, "__version__", None)
        if version:
            return str(version)
    except Exception:  # noqa: BLE001 - best-effort version metadata
        return None
    try:
        return importlib.metadata.version("strawberry-graphql")
    except importlib.metadata.PackageNotFoundError:  # pragma: no cover - defensive
        return None


class StrawberryAdapter:
    """Extract the underlying ``graphql-core`` schema from ``strawberry.Schema``."""

    name = "strawberry"
    priority = 100
    install_hint = 'pip install "sdl-bridge[strawberry]"'

    def is_available(self) -> bool:
        return importlib.util.find_spec("strawberry") is not None

    def can_handle(self, target_obj: Any) -> bool:
        if not self.is_available():
            return False
        import strawberry

        return isinstance(target_obj, strawberry.Schema)

    def to_graphql_schema(self, target_obj: Any) -> AdapterResult:
        if not self.is_available():
            raise AdapterUnavailableError(
                "Detected Strawberry schema, but the strawberry extra is not installed. "
                f"Run: {self.install_hint}",
                install_hint=self.install_hint,
            )
        if not self.can_handle(target_obj):
            raise UnsupportedSchemaError(
                f"strawberry adapter cannot handle {type(target_obj).__module__}."
                f"{type(target_obj).__qualname__}; expected strawberry.Schema."
            )

        printed = str(target_obj)
        schema = getattr(target_obj, "_schema", None)
        if not isinstance(schema, GraphQLSchema):
            # Resilient fallback if a future Strawberry release renames _schema.
            try:
                schema = graphql.build_schema(printed)
            except Exception as exc:
                raise UnsupportedSchemaError(
                    "Strawberry schema has no usable graphql-core `_schema` and its "
                    f"printed SDL could not be built: {exc}"
                ) from exc

        return AdapterResult(
            schema=schema,
            adapter_name=self.name,
            adapter_version=_strawberry_version(),
            sdl=printed,
        )
