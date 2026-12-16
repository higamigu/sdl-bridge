"""Structured exception hierarchy for sdl-bridge."""

from __future__ import annotations

from typing import Any


class SdlBridgeError(Exception):
    """Base class for all expected sdl-bridge failures.

    ``exit_code`` is the CLI exit code that should be used when this error is
    surfaced to a user. ``hint`` carries an optional actionable remediation
    message (for example an install command).
    """

    exit_code: int = 1

    def __init__(
        self,
        message: str,
        *,
        hint: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.hint = hint
        self.details = details or {}

    def __str__(self) -> str:
        if self.hint:
            return f"{self.message}\nHint: {self.hint}"
        return self.message


class AdapterNotFoundError(SdlBridgeError):
    """The requested adapter name is not registered."""


class AdapterUnavailableError(SdlBridgeError):
    """An adapter was found but its optional framework dependency is missing."""

    def __init__(
        self,
        message: str,
        *,
        install_hint: str | None = None,
        hint: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, hint=hint, details=details)
        self.install_hint = install_hint


class UnsupportedSchemaError(SdlBridgeError):
    """The target object is not a schema any known adapter can handle."""


class ExtractionError(SdlBridgeError):
    """The isolated worker failed to import or extract a schema."""


class ConfigError(SdlBridgeError):
    """Invalid project configuration or CLI options."""


class LockfileError(SdlBridgeError):
    """The consumer lockfile is invalid or could not be locked."""


class ConnectorError(SdlBridgeError):
    """Fetching a schema source failed. ``status`` is the HTTP status, if any."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        hint: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, hint=hint, details=details)
        self.status = status


class CodegenError(SdlBridgeError):
    """Generating or running a code generation step failed."""
