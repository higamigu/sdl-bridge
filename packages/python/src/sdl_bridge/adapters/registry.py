"""Adapter discovery, target loading, and adapter resolution rules."""

from __future__ import annotations

import importlib
import importlib.metadata
import logging
from typing import Any

from ..errors import (
    AdapterNotFoundError,
    AdapterUnavailableError,
    ConfigError,
    UnsupportedSchemaError,
)
from .base import AdapterResult, SchemaAdapter
from .graphql_core import GraphQLCoreAdapter
from .strawberry import StrawberryAdapter

logger = logging.getLogger("sdl_bridge.adapters")

ENTRY_POINT_GROUP = "sdl_bridge.adapters"

# Built-ins are used as a fallback when running directly from a source checkout
# where the editable install's entry points may not be registered yet.
_BUILTIN_ADAPTER_CLASSES = (StrawberryAdapter, GraphQLCoreAdapter)


def _iter_entry_points() -> Any:
    """Indirection kept small so tests can simulate third-party packages."""

    return importlib.metadata.entry_points(group=ENTRY_POINT_GROUP)


def discover_adapters() -> list[SchemaAdapter]:
    """Discover adapters from entry points, then fill in built-in fallbacks.

    Adapters are returned in descending priority order (higher runs first).
    """

    discovered: dict[str, SchemaAdapter] = {}

    for entry_point in _iter_entry_points():
        try:
            loaded = entry_point.load()
            adapter = loaded() if isinstance(loaded, type) else loaded
        except Exception as exc:  # noqa: BLE001 - third-party entry point may fail
            logger.warning("Failed to load sdl-bridge adapter %r: %s", entry_point, exc)
            continue
        name = getattr(adapter, "name", None) or getattr(entry_point, "name", None)
        if name:
            discovered[str(name)] = adapter

    for adapter_class in _BUILTIN_ADAPTER_CLASSES:
        discovered.setdefault(adapter_class.name, adapter_class())

    return sorted(
        discovered.values(),
        key=lambda adapter: (-int(adapter.priority), adapter.name),
    )


def get_adapter(name: str) -> SchemaAdapter | None:
    for adapter in discover_adapters():
        if adapter.name == name:
            return adapter
    return None


def load_target(target: str) -> Any:
    """Import ``module:attr`` (dotted attrs allowed) and call zero-arg factories."""

    module_path, separator, attribute_path = target.partition(":")
    if not separator or not module_path or not attribute_path:
        raise ConfigError(
            f"Invalid target {target!r}; expected 'module.path:attribute' "
            "(for example 'app.graphql.schema:schema')."
        )

    try:
        module = importlib.import_module(module_path)
    except ModuleNotFoundError as exc:
        if exc.name and (
            module_path == exc.name or module_path.startswith(f"{exc.name}.")
        ):
            raise ConfigError(
                f"Could not import target module {module_path!r}: {exc}"
            ) from exc
        raise

    obj: Any = module
    try:
        for part in attribute_path.split("."):
            obj = getattr(obj, part)
    except AttributeError as exc:
        raise ConfigError(
            f"Target module {module_path!r} has no attribute {attribute_path!r}."
        ) from exc

    if callable(obj):
        obj = obj()

    return obj


def _unavailable_known_extra(
    target_obj: Any,
    adapters: list[SchemaAdapter],
) -> tuple[str, str] | None:
    module = type(target_obj).__module__ or ""
    if module == "strawberry" or module.startswith("strawberry."):
        adapter = next((item for item in adapters if item.name == "strawberry"), None)
        if adapter is not None and not adapter.is_available():
            hint = adapter.install_hint or 'pip install "sdl-bridge[strawberry]"'
            return (
                (
                    "Detected Strawberry schema, but the strawberry extra is not installed. "
                    f"Run: {hint}"
                ),
                hint,
            )
    return None


def resolve_schema(target_obj: Any, adapter: str = "auto") -> AdapterResult:
    """Resolve *target_obj* to a ``GraphQLSchema`` using an explicit or auto adapter."""

    adapters = discover_adapters()

    if adapter and adapter != "auto":
        candidate = next((item for item in adapters if item.name == adapter), None)
        if candidate is None:
            names = ", ".join(sorted(item.name for item in adapters)) or "(none)"
            raise AdapterNotFoundError(
                f"Adapter {adapter!r} is not registered. Discovered adapters: {names}."
            )
        if not candidate.is_available():
            hint = candidate.install_hint
            raise AdapterUnavailableError(
                f"Adapter {adapter!r} is not available because an optional dependency "
                "is missing.",
                install_hint=hint,
                hint=f"Run: {hint}" if hint else None,
            )
        if not candidate.can_handle(target_obj):
            raise UnsupportedSchemaError(
                f"Adapter {adapter!r} cannot handle {type(target_obj).__module__}."
                f"{type(target_obj).__qualname__}."
            )
        return candidate.to_graphql_schema(target_obj)

    for candidate in adapters:
        if not candidate.is_available():
            continue
        if candidate.can_handle(target_obj):
            return candidate.to_graphql_schema(target_obj)

    detected_extra = _unavailable_known_extra(target_obj, adapters)
    if detected_extra is not None:
        message, hint = detected_extra
        raise AdapterUnavailableError(message, install_hint=hint)

    available = (
        ", ".join(item.name for item in adapters if item.is_available()) or "(none)"
    )
    raise UnsupportedSchemaError(
        "No available adapter can handle "
        f"{type(target_obj).__module__}.{type(target_obj).__qualname__}. "
        f"Available adapters: {available}."
    )


def list_adapters() -> list[dict[str, Any]]:
    """Serializable adapter inventory used by ``sdl-bridge adapters``."""

    return [
        {
            "name": adapter.name,
            "priority": int(adapter.priority),
            "available": bool(adapter.is_available()),
            "installHint": adapter.install_hint,
            "className": f"{type(adapter).__module__}.{type(adapter).__qualname__}",
        }
        for adapter in discover_adapters()
    ]
