"""Project configuration from ``[tool.sdl_bridge]`` plus CLI overrides."""

from __future__ import annotations

import os
from dataclasses import dataclass, field, fields
from pathlib import Path
from typing import Any

from .errors import ConfigError

try:  # Python 3.11+
    import tomllib
except ModuleNotFoundError:  # pragma: no cover - Python 3.10
    import tomli as tomllib  # type: ignore[no-redef]

DEFAULT_IGNORE_GLOBS = [
    "**/__pycache__/**",
    "**/.venv/**",
    "**/.git/**",
    "**/tests/**",
]


@dataclass
class ProjectConfig:
    """Resolved configuration for a backend project."""

    target: str | None = None
    adapter: str = "auto"
    source_id: str | None = None
    host: str = "127.0.0.1"
    port: int = 4099
    watch_paths: list[str] = field(default_factory=lambda: ["."])
    ignore_globs: list[str] = field(default_factory=lambda: list(DEFAULT_IGNORE_GLOBS))
    sort_schema: bool = True
    snapshot_path: str | None = None
    env_file: str | None = None
    worker_timeout_s: float = 15.0
    debounce_ms: int = 250
    cors_origins: list[str] = field(default_factory=list)
    pythonpath: list[str] = field(default_factory=list)
    project_name: str | None = None
    config_path: str | None = None
    # What relative ignore globs refer to; None means the current directory.
    base_dir: str | None = None

    def resolved_source_id(self) -> str:
        if self.source_id:
            return self.source_id
        if self.project_name:
            return self.project_name
        return Path(self.base_dir or Path.cwd()).name


_LIST_KEYS = {"watch_paths", "ignore_globs", "cors_origins", "pythonpath"}
_PATH_KEYS = {"snapshot_path", "env_file"}
_PATH_LIST_KEYS = {"watch_paths", "pythonpath"}
_BOOL_KEYS = {"sort_schema"}
_INT_KEYS = {"port", "debounce_ms"}
_FLOAT_KEYS = {"worker_timeout_s"}
_STR_KEYS = {
    "target",
    "adapter",
    "source_id",
    "host",
    "snapshot_path",
    "env_file",
    "project_name",
}


def find_pyproject(start: str | Path | None = None) -> Path | None:
    """Search upward from *start* (or cwd) for a ``pyproject.toml``."""

    current = Path(start or Path.cwd()).expanduser()
    if current.is_file():
        current = current.parent
    current = current.resolve()
    for directory in (current, *current.parents):
        candidate = directory / "pyproject.toml"
        if candidate.is_file():
            return candidate
    return None


def _read_toml(path: Path) -> dict[str, Any]:
    try:
        with path.open("rb") as handle:
            return tomllib.load(handle)
    except tomllib.TOMLDecodeError as exc:
        raise ConfigError(f"Invalid TOML in {path}: {exc}") from exc
    except OSError as exc:
        raise ConfigError(f"Could not read {path}: {exc}") from exc


def _validate_value(key: str, value: Any, path: Path) -> Any:
    if key in _LIST_KEYS:
        if not isinstance(value, list) or not all(
            isinstance(item, str) for item in value
        ):
            raise ConfigError(
                f"{path}: [tool.sdl_bridge] {key!r} must be a list of strings."
            )
        return list(value)
    if key in _BOOL_KEYS:
        if not isinstance(value, bool):
            raise ConfigError(f"{path}: [tool.sdl_bridge] {key!r} must be a boolean.")
        return value
    if key in _INT_KEYS:
        if not isinstance(value, int) or isinstance(value, bool):
            raise ConfigError(f"{path}: [tool.sdl_bridge] {key!r} must be an integer.")
        return value
    if key in _FLOAT_KEYS:
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            raise ConfigError(f"{path}: [tool.sdl_bridge] {key!r} must be a number.")
        return float(value)
    if key in _STR_KEYS:
        if value is not None and not isinstance(value, str):
            raise ConfigError(f"{path}: [tool.sdl_bridge] {key!r} must be a string.")
        return value
    return value


def _resolve_path(base: Path, value: str) -> str:
    """Absolute path of *value*, without resolving symlinks."""

    return os.path.abspath(base / Path(value).expanduser())


def load_project_config(
    start: str | Path | None = None,
    overrides: dict[str, Any] | None = None,
) -> ProjectConfig:
    """Load ``[tool.sdl_bridge]`` and apply non-None CLI override values.

    Relative paths in the file refer to its directory. Overrides are kept as
    given, so they refer to the current directory.
    """

    config = ProjectConfig()
    path = find_pyproject(start)
    if path is not None:
        document = _read_toml(path)
        table = document.get("tool", {}).get("sdl_bridge", {})
        if not isinstance(table, dict):
            raise ConfigError(f"{path}: [tool.sdl_bridge] must be a table.")

        config.config_path = str(path)
        project = document.get("project", {})
        if isinstance(project, dict) and isinstance(project.get("name"), str):
            config.project_name = project["name"]

        known = {item.name for item in fields(ProjectConfig)}
        for key, value in table.items():
            if key not in known:
                continue
            if value is None:
                continue
            setattr(config, key, _validate_value(key, value, path))

        if table:
            base = path.parent
            config.base_dir = str(base)
            for key in _PATH_KEYS:
                if value := getattr(config, key):
                    setattr(config, key, _resolve_path(base, value))
            for key in _PATH_LIST_KEYS:
                values = getattr(config, key)
                setattr(config, key, [_resolve_path(base, value) for value in values])

    if overrides:
        for key, value in overrides.items():
            if value is None:
                continue
            if key in _LIST_KEYS:
                value = list(value)
            if key == "cors_origins":
                config.cors_origins.extend(value)
                continue
            if key not in {item.name for item in fields(ProjectConfig)}:
                continue
            setattr(config, key, value)

    if config.port < 0 or config.port > 65535:
        raise ConfigError(f"Port must be between 0 and 65535, got {config.port}.")
    if config.worker_timeout_s <= 0:
        raise ConfigError("worker_timeout_s must be greater than zero.")
    if config.debounce_ms < 0:
        raise ConfigError("debounce_ms must be zero or greater.")

    return config


def resolve_target(config: ProjectConfig, target: str | None = None) -> str:
    """Return the CLI target or the configured project target."""

    resolved = target or config.target
    if not resolved:
        raise ConfigError(
            "No target specified. Pass TARGET as 'module.path:attribute' or set "
            "[tool.sdl_bridge] target in pyproject.toml."
        )
    return resolved
