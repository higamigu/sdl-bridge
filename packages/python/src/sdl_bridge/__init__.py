"""sdl-bridge: dev-only GraphQL SDL extraction, serving, and guarding."""

from ._version import __version__

__all__ = [
    "ExtractedSchema",
    "__version__",
    "assert_no_breaking_changes",
    "assert_operations_valid",
    "assert_schema_matches_snapshot",
    "assert_schema_valid",
    "extract_schema",
]

_TESTING_EXPORTS = {
    "ExtractedSchema",
    "assert_no_breaking_changes",
    "assert_operations_valid",
    "assert_schema_matches_snapshot",
    "assert_schema_valid",
    "extract_schema",
}


def __getattr__(name: str):
    """Lazily re-export pytest helpers without importing the worker at startup."""

    if name in _TESTING_EXPORTS:
        from . import testing

        value = getattr(testing, name)
        globals()[name] = value
        return value
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
