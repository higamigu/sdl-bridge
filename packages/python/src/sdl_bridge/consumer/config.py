"""Consumer configuration from ``[tool.sdl_bridge]`` in ``pyproject.toml``.

Producer keys in the same table are ignored here (and consumer keys are
ignored by the producer loader), so one project can be both.
"""

from __future__ import annotations

import ast
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Union
from urllib.parse import urlsplit

from ..config import _read_toml, find_pyproject
from ..errors import ConfigError

StalePolicy = Literal["off", "warn", "if-reachable", "strict"]
RulePolicy = Literal["off", "warn", "error"]

STALE_POLICIES = ("off", "warn", "if-reachable", "strict")
RULE_POLICIES = ("off", "warn", "error")
DEFAULT_LOCKFILE = ".sdl-bridge.lock.json"
DEFAULT_MIN_PYTHON = (3, 10)

_ENV_VAR = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
# The version clauses that set a lower bound: >=, >, ~=, == and ===.
_LOWER_BOUND = re.compile(r"(?:>=?|~=|===?)\s*(\d+)\.(\d+)")
_SCALAR_NAMES = {"str", "int", "float", "bool", "Any", "None", "dict", "list"}


@dataclass(frozen=True)
class HttpEndpoint:
    url: str
    headers: dict[str, str]
    timeout_ms: int | None
    poll_interval_ms: int | None = None


@dataclass(frozen=True)
class FileEndpoint:
    path: str


@dataclass(frozen=True)
class CommandEndpoint:
    cmd: str
    cwd: str | None
    watch_paths: tuple[str, ...] = ()


Endpoint = Union[HttpEndpoint, FileEndpoint, CommandEndpoint]


@dataclass(frozen=True)
class SdlOutput:
    path: str


@dataclass(frozen=True)
class CodegenOutput:
    path: str
    scalars: dict[str, str]


@dataclass(frozen=True)
class CustomOutput:
    command: str
    cwd: str | None
    outputs: tuple[str, ...]


@dataclass(frozen=True)
class SourceConfig:
    name: str
    source: Endpoint
    ci_source: Endpoint | None
    documents: tuple[str, ...]
    sdl: SdlOutput | None
    codegen: CodegenOutput | None
    custom: CustomOutput | None
    stale_policy: StalePolicy | None

    def snapshot_path(self, config_dir: Path) -> Path:
        if self.sdl is not None:
            return resolve_path(config_dir, self.sdl.path)
        return config_dir / ".sdl-bridge" / "cache" / f"{self.name}.schema.graphql"

    def select_endpoint(self, ci: bool) -> Endpoint:
        if ci and self.ci_source is not None:
            return self.ci_source
        return self.source


@dataclass(frozen=True)
class ValidationConfig:
    call_names: tuple[str, ...] = ("gql", "graphql")
    fail_on_warnings: bool = False
    require_named_operations: bool = False
    no_unused_fragments: RulePolicy = "warn"
    lone_anonymous_operation: RulePolicy = "error"
    unique_operation_names: RulePolicy = "error"


@dataclass(frozen=True)
class ConsumerConfig:
    config_dir: Path
    lockfile: Path
    stale_policy: StalePolicy
    tamper_check: bool
    validation: ValidationConfig
    sources: dict[str, SourceConfig] = field(default_factory=dict)
    min_python: tuple[int, int] = DEFAULT_MIN_PYTHON

    def selected(self, names: Sequence[str] | None) -> list[SourceConfig]:
        if not names:
            return list(self.sources.values())
        chosen: list[SourceConfig] = []
        for name in names:
            if name not in self.sources:
                known = ", ".join(self.sources) or "(none)"
                raise ConfigError(f"Unknown source {name!r}. Configured sources: {known}.")
            chosen.append(self.sources[name])
        return chosen


def resolve_path(base: Path, value: str) -> Path:
    """A configured path with ``~`` expanded, relative to ``base``.

    A ``~name`` that is not a known user stays as it is, like in a shell.
    """
    return base / os.path.expanduser(value)


def resolve_headers(
    endpoint: HttpEndpoint, environ: Mapping[str, str]
) -> dict[str, str]:
    """Substitute ``${VAR}`` in header values; unset variables are errors."""

    def substitute(match: re.Match[str]) -> str:
        name = match.group(1)
        if name not in environ:
            raise ConfigError(
                f"Environment variable {name} (used in headers for {endpoint.url}) is not set."
            )
        return environ[name]

    return {
        key: _ENV_VAR.sub(substitute, value) for key, value in endpoint.headers.items()
    }


# --- validation helpers ----------------------------------------------------


def _table(value: Any, location: str, allowed: set[str]) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ConfigError(f"{location} must be a table.")
    for key in value:
        if key not in allowed:
            raise ConfigError(
                f"Unknown key {location}.{key} (allowed: {', '.join(sorted(allowed))})."
            )
    return value


def _string(value: Any, location: str) -> str:
    if not isinstance(value, str) or not value:
        raise ConfigError(f"{location} must be a non-empty string.")
    return value


def _optional_string(table: dict[str, Any], key: str, location: str) -> str | None:
    if key not in table:
        return None
    value = table[key]
    if not isinstance(value, str):
        raise ConfigError(f"{location}.{key} must be a string.")
    return value


def _bool(value: Any, location: str) -> bool:
    if not isinstance(value, bool):
        raise ConfigError(f"{location} must be a boolean.")
    return value


def _string_list(value: Any, location: str, *, allow_empty: bool) -> tuple[str, ...]:
    if (
        not isinstance(value, list)
        or not all(isinstance(item, str) and item for item in value)
        or (not value and not allow_empty)
    ):
        suffix = "" if allow_empty else " (non-empty)"
        raise ConfigError(f"{location} must be a list of non-empty strings{suffix}.")
    return tuple(value)


def _optional_positive_int(table: dict[str, Any], key: str, location: str) -> int | None:
    value = table.get(key)
    if value is not None and (
        not isinstance(value, int) or isinstance(value, bool) or value <= 0
    ):
        raise ConfigError(f"{location}.{key} must be a positive integer.")
    return value


def _choice(value: Any, location: str, choices: tuple[str, ...]) -> Any:
    if value not in choices:
        raise ConfigError(
            f"{location} must be one of {', '.join(repr(c) for c in choices)}, got {value!r}."
        )
    return value


def _http_url(value: Any, location: str) -> str:
    url = _string(value, location)
    try:
        parts = urlsplit(url)
        parts.port  # noqa: B018 - raises for a port that is not a number in range
        valid = parts.scheme in ("http", "https") and bool(parts.hostname)
    except ValueError:
        valid = False
    # urlsplit accepts whitespace, or drops it, but no request can be sent with it.
    if not valid or any(char.isspace() for char in url):
        raise ConfigError(f"{location} must be a valid http or https URL.")
    return url


def _endpoint(value: Any, location: str) -> Endpoint:
    if not isinstance(value, dict):
        raise ConfigError(f"{location} must be a table.")
    kind = value.get("type")
    if kind == "http":
        table = _table(
            value, location, {"type", "url", "headers", "timeout_ms", "poll_interval_ms"}
        )
        url = _http_url(table.get("url"), f"{location}.url")
        headers = table.get("headers", {})
        if not isinstance(headers, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in headers.items()
        ):
            raise ConfigError(f"{location}.headers must be a table of strings.")
        return HttpEndpoint(
            url=url,
            headers=dict(headers),
            timeout_ms=_optional_positive_int(table, "timeout_ms", location),
            poll_interval_ms=_optional_positive_int(table, "poll_interval_ms", location),
        )
    if kind == "file":
        table = _table(value, location, {"type", "path"})
        return FileEndpoint(path=_string(table.get("path"), f"{location}.path"))
    if kind == "command":
        table = _table(value, location, {"type", "cmd", "cwd", "watch_paths"})
        return CommandEndpoint(
            cmd=_string(table.get("cmd"), f"{location}.cmd"),
            cwd=_optional_string(table, "cwd", location),
            watch_paths=_string_list(
                table.get("watch_paths", []), f"{location}.watch_paths", allow_empty=True
            ),
        )
    raise ConfigError(f"{location}.type must be one of 'http', 'file' or 'command'.")


def _check_scalar(name: str, value: Any, location: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{location}.{name} must be a non-empty type expression.")
    try:
        tree = ast.parse(value.strip(), mode="eval")
    except SyntaxError as exc:
        raise ConfigError(
            f"{location}.{name}: {value!r} is not a valid type expression."
        ) from exc
    for node in ast.walk(tree.body):
        if isinstance(node, ast.Name):
            if node.id not in _SCALAR_NAMES:
                raise ConfigError(
                    f"{location}.{name}: type {node.id!r} is not allowed; generated "
                    "modules import only from typing (use str, int, float, bool, "
                    "Any, None, dict, list)."
                )
        elif isinstance(node, ast.Constant):
            if node.value is not None:
                raise ConfigError(f"{location}.{name}: {value!r} is not an allowed type.")
        elif isinstance(node, ast.BinOp):
            if not isinstance(node.op, ast.BitOr):
                raise ConfigError(f"{location}.{name}: {value!r} is not an allowed type.")
        elif not isinstance(node, (ast.Subscript, ast.Tuple, ast.Load, ast.BitOr)):
            raise ConfigError(f"{location}.{name}: {value!r} is not an allowed type.")
    return value.strip()


def _outputs(
    value: Any, location: str
) -> tuple[SdlOutput | None, CodegenOutput | None, CustomOutput | None]:
    table = _table(value, location, {"sdl", "codegen", "custom"})
    if not table:
        raise ConfigError(f"{location} must define at least one of sdl, codegen or custom.")

    sdl = codegen = custom = None
    if "sdl" in table:
        sub = _table(table["sdl"], f"{location}.sdl", {"path"})
        sdl = SdlOutput(path=_string(sub.get("path"), f"{location}.sdl.path"))
    if "codegen" in table:
        loc = f"{location}.codegen"
        sub = _table(table["codegen"], loc, {"path", "scalars"})
        scalars = sub.get("scalars", {})
        if not isinstance(scalars, dict):
            raise ConfigError(f"{loc}.scalars must be a table.")
        codegen = CodegenOutput(
            path=_string(sub.get("path"), f"{loc}.path"),
            scalars={
                str(k): _check_scalar(str(k), v, f"{loc}.scalars")
                for k, v in scalars.items()
            },
        )
    if "custom" in table:
        loc = f"{location}.custom"
        sub = _table(table["custom"], loc, {"command", "cwd", "outputs"})
        custom = CustomOutput(
            command=_string(sub.get("command"), f"{loc}.command"),
            cwd=_optional_string(sub, "cwd", loc),
            outputs=_string_list(sub.get("outputs", []), f"{loc}.outputs", allow_empty=True),
        )
    return sdl, codegen, custom


def _source(name: str, value: Any) -> SourceConfig:
    location = f"[tool.sdl_bridge.sources.{name}]"
    table = _table(
        value,
        location,
        {"source", "ci_source", "documents", "outputs", "stale_policy"},
    )
    for required in ("source", "documents", "outputs"):
        if required not in table:
            raise ConfigError(f"{location} is missing required key {required!r}.")
    sdl, codegen, custom = _outputs(table["outputs"], f"{location}.outputs")
    stale = table.get("stale_policy")
    if stale is not None:
        _choice(stale, f"{location}.stale_policy", STALE_POLICIES)
    return SourceConfig(
        name=name,
        source=_endpoint(table["source"], f"{location}.source"),
        ci_source=(
            _endpoint(table["ci_source"], f"{location}.ci_source")
            if "ci_source" in table
            else None
        ),
        documents=_string_list(table["documents"], f"{location}.documents", allow_empty=True),
        sdl=sdl,
        codegen=codegen,
        custom=custom,
        stale_policy=stale,
    )


def _validation(value: Any) -> ValidationConfig:
    location = "[tool.sdl_bridge.validation]"
    table = _table(
        value,
        location,
        {"call_names", "fail_on_warnings", "require_named_operations", "rules"},
    )
    defaults = ValidationConfig()
    rules: dict[str, Any] = {}
    if "rules" in table:
        rules = _table(
            table["rules"],
            f"{location}.rules",
            {"no_unused_fragments", "lone_anonymous_operation", "unique_operation_names"},
        )
        for key, policy in rules.items():
            _choice(policy, f"{location}.rules.{key}", RULE_POLICIES)
    return ValidationConfig(
        call_names=(
            _string_list(table["call_names"], f"{location}.call_names", allow_empty=False)
            if "call_names" in table
            else defaults.call_names
        ),
        fail_on_warnings=_bool(
            table.get("fail_on_warnings", False), f"{location}.fail_on_warnings"
        ),
        require_named_operations=_bool(
            table.get("require_named_operations", False),
            f"{location}.require_named_operations",
        ),
        no_unused_fragments=rules.get("no_unused_fragments", defaults.no_unused_fragments),
        lone_anonymous_operation=rules.get(
            "lone_anonymous_operation", defaults.lone_anonymous_operation
        ),
        unique_operation_names=rules.get(
            "unique_operation_names", defaults.unique_operation_names
        ),
    )


def _check_duplicate_outputs(config_dir: Path, sources: Mapping[str, SourceConfig]) -> None:
    seen: dict[Path, str] = {}
    for source in sources.values():
        paths: list[str] = []
        if source.sdl:
            paths.append(source.sdl.path)
        if source.codegen:
            paths.append(source.codegen.path)
        if source.custom:
            paths.extend(source.custom.outputs)
        for raw in paths:
            resolved = resolve_path(config_dir, raw).resolve()
            owner = seen.get(resolved)
            if owner is not None:
                raise ConfigError(
                    f"Output path {raw} is written by both source {owner!r} and "
                    f"source {source.name!r} (resolves to {resolved})."
                )
            seen[resolved] = source.name


def _min_python(requires: Any) -> tuple[int, int]:
    """The lowest Python version that ``project.requires-python`` allows."""
    bounds = _LOWER_BOUND.findall(requires) if isinstance(requires, str) else []
    return max(
        ((int(major), int(minor)) for major, minor in bounds),
        default=DEFAULT_MIN_PYTHON,
    )


def load_consumer_config(start: str | Path | None = None) -> ConsumerConfig:
    """Load and validate the consumer part of ``[tool.sdl_bridge]``."""

    path = find_pyproject(start)
    if path is None:
        raise ConfigError("No pyproject.toml found; consumer sources are configured there.")
    document = _read_toml(path)

    table = document.get("tool", {}).get("sdl_bridge", {})
    if not isinstance(table, dict):
        raise ConfigError(f"{path}: [tool.sdl_bridge] must be a table.")

    config_dir = path.parent
    raw_sources = table.get("sources")
    if not isinstance(raw_sources, dict) or not raw_sources:
        raise ConfigError(
            f"No consumer sources configured in {path}; add "
            "[tool.sdl_bridge.sources.<name>]."
        )
    sources = {name: _source(name, value) for name, value in raw_sources.items()}
    _check_duplicate_outputs(config_dir, sources)

    lockfile = table.get("lockfile", DEFAULT_LOCKFILE)
    if not isinstance(lockfile, str) or not lockfile:
        raise ConfigError("[tool.sdl_bridge] lockfile must be a non-empty string.")
    stale_policy = _choice(
        table.get("stale_policy", "if-reachable"),
        "[tool.sdl_bridge] stale_policy",
        STALE_POLICIES,
    )

    project = document.get("project", {})
    requires = project.get("requires-python") if isinstance(project, dict) else None

    return ConsumerConfig(
        config_dir=config_dir,
        lockfile=resolve_path(config_dir, lockfile),
        stale_policy=stale_policy,
        tamper_check=_bool(table.get("tamper_check", True), "[tool.sdl_bridge] tamper_check"),
        validation=_validation(table.get("validation", {})),
        sources=sources,
        min_python=_min_python(requires),
    )
