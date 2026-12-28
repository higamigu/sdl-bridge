"""``sdl-bridge`` command line interface (serve/export/hash/check/adapters)."""

from __future__ import annotations

import difflib
import json
import os
from collections.abc import Sequence
from pathlib import Path
from typing import Any, NoReturn

import click
from graphql import build_schema, find_breaking_changes

from ._version import __version__
from .adapters.registry import list_adapters
from .canonical import write_atomic
from .config import ProjectConfig, load_project_config, resolve_target
from .consumer.cli import consumer
from .errors import ConfigError, SdlBridgeError
from .server import create_app, enforce_bind_safety, is_loopback_host, run_server
from .watcher import SchemaWatcher
from .worker import execute_worker


def _fail(message: str, code: int = 1) -> NoReturn:
    click.echo(f"error: {message}", err=True)
    raise SystemExit(code)


def _config_or_fail(overrides: dict[str, Any] | None = None) -> ProjectConfig:
    try:
        return load_project_config(overrides=overrides)
    except ConfigError as exc:
        _fail(str(exc), 1)


def _target_or_fail(config: ProjectConfig, target: str | None) -> str:
    try:
        return resolve_target(config, target)
    except ConfigError as exc:
        _fail(str(exc), 1)


def _extract_or_fail(
    config: ProjectConfig,
    target: str,
    *,
    adapter: str | None = None,
    no_sort: bool = False,
    env_file: str | None = None,
):
    try:
        result = execute_worker(
            target,
            adapter=adapter or config.adapter,
            sort_schema=False if no_sort else config.sort_schema,
            pythonpath=config.pythonpath,
            env_file=env_file or config.env_file,
            timeout=config.worker_timeout_s,
        )
    except SdlBridgeError as exc:
        _fail(str(exc), exc.exit_code)

    if not result.ok:
        error = result.error
        label = (
            f"{error.type}: {error.message}" if error else "unknown extraction error"
        )
        _fail(label, 1)
    return result


def _normalize_snapshot_text(text: str) -> str:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    return f"{normalized.rstrip()}\n"


def _display_path(path: str) -> str:
    """*path* relative to the current directory if it is inside."""

    relative = os.path.relpath(path) if Path(path).is_relative_to(Path.cwd()) else path
    return Path(relative).as_posix()


def _breaking_description(change: Any) -> str:
    return str(
        getattr(change, "description", None)
        or getattr(change, "message", None)
        or change
    )


@click.group(context_settings={"help_option_names": ["-h", "--help"]})
@click.version_option(__version__, prog_name="sdl-bridge")
def cli() -> None:
    """Dev-only GraphQL SDL server, exporter, and schema guard."""


@cli.command()
@click.argument("target", required=False)
@click.option("--adapter", default=None, help="Adapter name or 'auto' (default: auto).")
@click.option("--source-id", default=None, help="Stable id advertised over the wire.")
@click.option("--host", default=None, help="Bind host (default: 127.0.0.1).")
@click.option("--port", type=int, default=None, help="Bind port (default: 4099).")
@click.option(
    "--allow-remote",
    is_flag=True,
    help="Allow binding to a non-loopback interface (dangerous).",
)
@click.option(
    "--watch",
    "watch_paths",
    multiple=True,
    metavar="PATH",
    help="Path to watch (repeatable; default: '.').",
)
@click.option("--env-file", default=None, help="Dotenv file loaded inside the worker.")
@click.option("--no-sort", is_flag=True, help="Disable lexicographic schema sorting.")
@click.option(
    "--cors-origin",
    "cors_origins",
    multiple=True,
    metavar="ORIGIN",
    help="Additional allowed CORS origin (repeatable).",
)
def serve(
    target: str | None,
    adapter: str | None,
    source_id: str | None,
    host: str | None,
    port: int | None,
    allow_remote: bool,
    watch_paths: Sequence[str],
    env_file: str | None,
    no_sort: bool,
    cors_origins: Sequence[str],
) -> None:
    """Start the watcher and HTTP/SSE protocol server."""

    config = _config_or_fail(
        {
            "target": target,
            "adapter": adapter,
            "source_id": source_id,
            "host": host,
            "port": port,
            "watch_paths": list(watch_paths) if watch_paths else None,
            "env_file": env_file,
            "sort_schema": False if no_sort else None,
            "cors_origins": list(cors_origins) if cors_origins else None,
        }
    )
    try:
        enforce_bind_safety(config.host, allow_remote)
    except ConfigError as exc:
        _fail(str(exc), 1)

    resolved_target = _target_or_fail(config, target)

    if allow_remote and not is_loopback_host(config.host):
        click.echo(
            "WARNING: sdl-bridge is bound to a non-loopback interface "
            f"({config.host}:{config.port}). The schema and source code details "
            "are exposed to the network and must never be enabled in production.",
            err=True,
        )

    watcher = SchemaWatcher(config, target=resolved_target)
    app = create_app(watcher, cors_origins=config.cors_origins)
    click.echo(
        f"sdl-bridge serving source {watcher.source_id!r} on "
        f"http://{config.host}:{config.port}",
        err=True,
    )
    try:
        run_server(app, config.host, config.port, allow_remote=allow_remote)
    except KeyboardInterrupt:  # pragma: no cover - interactive shutdown
        pass


@cli.command()
@click.argument("target", required=False)
@click.option(
    "-o",
    "--output",
    "output_path",
    default="-",
    show_default=True,
    help="Output file path, or '-' for stdout.",
)
@click.option("--adapter", default=None)
@click.option("--env-file", default=None)
@click.option("--no-sort", is_flag=True)
def export(
    target: str | None,
    output_path: str,
    adapter: str | None,
    env_file: str | None,
    no_sort: bool,
) -> None:
    """Extract canonical SDL once (headless)."""

    config = _config_or_fail({"env_file": env_file})
    resolved_target = _target_or_fail(config, target)
    result = _extract_or_fail(
        config,
        resolved_target,
        adapter=adapter,
        no_sort=no_sort,
        env_file=env_file,
    )

    if output_path == "-":
        click.echo(result.sdl, nl=False)
        return

    try:
        write_atomic(output_path, result.sdl or "")
    except OSError as exc:
        _fail(f"Could not write {output_path}: {exc}", 1)
    click.echo(f"Wrote {result.sdl_bytes} bytes to {output_path}", err=True)


@cli.command(name="hash")
@click.argument("target", required=False)
@click.option("--adapter", default=None)
@click.option("--env-file", default=None)
@click.option("--no-sort", is_flag=True)
def hash_command(
    target: str | None,
    adapter: str | None,
    env_file: str | None,
    no_sort: bool,
) -> None:
    """Print the canonical SHA-256 hash of the extracted schema."""

    config = _config_or_fail({"env_file": env_file})
    resolved_target = _target_or_fail(config, target)
    result = _extract_or_fail(
        config,
        resolved_target,
        adapter=adapter,
        no_sort=no_sort,
        env_file=env_file,
    )
    click.echo(result.hash)


@cli.command()
@click.argument("target", required=False)
@click.option(
    "--snapshot",
    "snapshot_path",
    default=None,
    help="Compare extracted SDL against this snapshot file.",
)
@click.option(
    "--no-breaking-against",
    "breaking_baseline",
    default=None,
    help="Fail if extraction introduces breaking changes versus this SDL baseline.",
)
@click.option("--adapter", default=None)
@click.option("--env-file", default=None)
@click.option("--no-sort", is_flag=True)
def check(
    target: str | None,
    snapshot_path: str | None,
    breaking_baseline: str | None,
    adapter: str | None,
    env_file: str | None,
    no_sort: bool,
) -> None:
    """Validate extraction, snapshot parity, and optional breaking changes."""

    config = _config_or_fail({"env_file": env_file})
    resolved_target = _target_or_fail(config, target)
    result = _extract_or_fail(
        config,
        resolved_target,
        adapter=adapter,
        no_sort=no_sort,
        env_file=env_file,
    )
    actual = result.sdl or ""

    snapshot = snapshot_path or (
        _display_path(config.snapshot_path) if config.snapshot_path else None
    )
    if snapshot:
        path = Path(snapshot)
        try:
            expected = _normalize_snapshot_text(path.read_text(encoding="utf-8"))
        except OSError as exc:
            _fail(f"Could not read snapshot {snapshot}: {exc}", 1)

        if expected != actual:
            diff = difflib.unified_diff(
                expected.splitlines(keepends=True),
                actual.splitlines(keepends=True),
                fromfile=str(path),
                tofile="extracted schema",
            )
            click.echo("".join(diff), nl=False)
            _fail(f"Schema snapshot drift detected against {snapshot}.", 2)

    if breaking_baseline:
        path = Path(breaking_baseline)
        try:
            baseline_text = path.read_text(encoding="utf-8")
        except OSError as exc:
            _fail(
                f"Could not read breaking-change baseline {breaking_baseline}: {exc}", 1
            )

        try:
            old_schema = build_schema(baseline_text)
            new_schema = build_schema(actual)
        except Exception as exc:  # noqa: BLE001 - surface all build failures as exit 1
            _fail(f"Could not build schema for breaking-change check: {exc}", 1)

        breaking = find_breaking_changes(old_schema, new_schema)
        if breaking:
            for change in breaking:
                click.echo(f"- {_breaking_description(change)}", err=True)
            _fail(
                f"Detected {len(breaking)} breaking schema change(s) against "
                f"{breaking_baseline}.",
                3,
            )

    click.echo("sdl-bridge check passed.", err=True)


@cli.command()
@click.option("--json", "as_json", is_flag=True, help="Emit machine-readable JSON.")
def adapters(as_json: bool) -> None:
    """List discovered ``sdl_bridge.adapters`` entry points."""

    inventory = list_adapters()
    if as_json:
        click.echo(json.dumps(inventory, indent=2))
        return

    for item in inventory:
        available = "yes" if item["available"] else "no"
        hint = item["installHint"] or "-"
        click.echo(
            f"{item['name']}  priority={item['priority']}  "
            f"available={available}  install={hint}"
        )


cli.add_command(consumer)


def main(argv: Sequence[str] | None = None) -> None:
    """Console-script entry point."""

    args = list(argv) if argv is not None else None
    try:
        cli.main(args=args, prog_name="sdl-bridge", standalone_mode=True)
    except SdlBridgeError as exc:  # pragma: no cover - commands normally catch these
        click.echo(f"error: {exc}", err=True)
        raise SystemExit(exc.exit_code) from exc


if __name__ == "__main__":  # pragma: no cover
    main()
