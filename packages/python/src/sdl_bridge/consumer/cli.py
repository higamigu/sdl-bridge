"""``sdl-bridge consumer`` command group: sync, watch, validate and check."""

from __future__ import annotations

import functools
import logging
import os
import signal
import sys
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any, NoReturn, TypeVar

import click

from ..errors import ConfigError, LockfileError
from .config import load_consumer_config
from .diagnostics import Diagnostic, build_report
from .formatters import format_report
from .guard import run_check
from .sync import sync_sources
from .validate import validate_all
from .watch import run_watch

F = TypeVar("F", bound=Callable[..., Any])

_FORMATS = click.Choice(["text", "json", "github"])
_POLICIES = click.Choice(["off", "warn", "if-reachable", "strict"])
_LOG_LEVELS = {
    "silent": logging.CRITICAL + 1,
    "error": logging.ERROR,
    "warn": logging.WARNING,
    "info": logging.INFO,
    "debug": logging.DEBUG,
}


def _emit(text: str, *, nl: bool = False) -> None:
    """Write report text to stdout as UTF-8 regardless of the stream encoding (as JS)."""
    click.echo(text.encode("utf-8"), nl=False)
    if nl:
        click.echo()


def _die(message: str) -> NoReturn:
    click.echo(message, err=True)
    raise SystemExit(5)


def _fail(message: str, code: str, kwargs: dict[str, Any]) -> NoReturn:
    """Exit 5; commands with ``--format`` write the failure report to stdout (as JS)."""
    fmt = kwargs.get("fmt")
    if fmt is not None:
        report = build_report({}, [Diagnostic(code, "error", message)])
        _emit(format_report(report, fmt))
        raise SystemExit(report.exit_code)
    _die(f"sdl-bridge: RUNTIME_ERROR: {message}" if code == "RUNTIME_ERROR" else message)


def _guarded(func: F) -> F:
    """Map config/lockfile errors and unexpected failures to exit code 5."""

    @functools.wraps(func)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return func(*args, **kwargs)
        except ConfigError as exc:
            _fail(str(exc), "CONFIG_ERROR", kwargs)
        except LockfileError as exc:
            _fail(str(exc), "LOCKFILE_INVALID", kwargs)
        except (click.ClickException, click.exceptions.Exit, click.Abort, SystemExit):
            raise
        except Exception as exc:  # noqa: BLE001
            _fail(str(exc), "RUNTIME_ERROR", kwargs)

    return wrapper  # type: ignore[return-value]


def _source_option(func: F) -> F:
    return click.option(
        "--source",
        "sources",
        multiple=True,
        help="Limit to this source (repeatable).",
    )(func)


def _usage_to_config_error(exc: click.UsageError) -> click.UsageError:
    # Exit 2 means "stale source" in the consumer's exit-code contract.
    exc.exit_code = 5
    return exc


class _ConsumerGroup(click.Group):
    """Reports usage errors with the config-error exit code (5), not click's 2."""

    def make_context(self, *args: Any, **kwargs: Any) -> click.Context:
        try:
            return super().make_context(*args, **kwargs)
        except click.UsageError as exc:
            raise _usage_to_config_error(exc) from exc

    def invoke(self, ctx: click.Context) -> Any:
        try:
            return super().invoke(ctx)
        except click.UsageError as exc:
            raise _usage_to_config_error(exc) from exc


@click.group(cls=_ConsumerGroup, invoke_without_command=True, no_args_is_help=False)
@click.pass_context
def consumer(ctx: click.Context) -> None:
    """Sync, validate and guard GraphQL operations against upstream schemas."""

    if ctx.invoked_subcommand is None:
        # JS (commander) prints help to stderr and exits 1 when no subcommand is given.
        click.echo(ctx.get_help(), err=True)
        raise SystemExit(1)


@consumer.command()
@_source_option
@click.option("--ci", is_flag=True, help="Fail instead of prompting or rewriting.")
@click.option("--force", is_flag=True, help="Refetch even when the lockfile matches.")
@_guarded
def sync(sources: tuple[str, ...], ci: bool, force: bool) -> None:
    """Fetch snapshots and regenerate artifacts."""

    config = load_consumer_config()
    outcomes = sync_sources(
        config, names=list(sources) or None, ci=ci, force=force, environ=os.environ
    )
    failed = False
    for outcome in outcomes:
        line = f"{outcome.source}: {outcome.status}"
        if outcome.message:
            line += f": {outcome.message}"
        _emit(line, nl=True)
        for warning in outcome.warnings:
            where = f" ({warning.file})" if warning.file else ""
            _emit(f"{outcome.source}: warning: {warning.message}{where}", nl=True)
        failed = failed or outcome.status == "failed"
    raise SystemExit(1 if failed else 0)


@contextmanager
def _stderr_logging(level: str) -> Iterator[None]:
    """Route consumer log records to stderr for the duration of a command."""
    log = logging.getLogger("sdl_bridge.consumer")
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(logging.Formatter("sdl-bridge: %(message)s"))
    previous = log.level
    log.setLevel(_LOG_LEVELS[level])
    log.addHandler(handler)
    try:
        yield
    finally:
        log.removeHandler(handler)
        log.setLevel(previous)


@contextmanager
def _stop_on_sigterm(stop: threading.Event) -> Iterator[None]:
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    previous = signal.signal(signal.SIGTERM, lambda *_: stop.set())
    try:
        yield
    finally:
        signal.signal(signal.SIGTERM, previous)


@consumer.command()
@_source_option
@click.option(
    "--log-level",
    type=click.Choice(list(_LOG_LEVELS)),
    default="info",
    show_default=True,
)
@_guarded
def watch(sources: tuple[str, ...], log_level: str) -> None:
    """Watch sources and regenerate artifacts until interrupted."""

    config = load_consumer_config()
    stop = threading.Event()
    with _stderr_logging(log_level), _stop_on_sigterm(stop):
        try:
            run_watch(config, list(sources) or None, stop=stop, environ=os.environ)
        except KeyboardInterrupt:
            pass
    raise SystemExit(0)


@consumer.command()
@_source_option
@click.option("--format", "fmt", type=_FORMATS, default="text", show_default=True)
@_guarded
def validate(sources: tuple[str, ...], fmt: str) -> None:
    """Validate operations offline against the committed snapshots."""

    config = load_consumer_config()
    report = validate_all(config, list(sources) or None)
    _emit(format_report(report, fmt))
    raise SystemExit(report.exit_code)


@consumer.command()
@_source_option
@click.option("--ci", is_flag=True, help="CI mode for stale checks.")
@click.option("--stale-policy", type=_POLICIES, default=None)
@click.option("--offline", is_flag=True, help="Same as --stale-policy off.")
@click.option("--no-tamper-check", is_flag=True, help="Skip artifact hash checks.")
@click.option("--artifacts", is_flag=True, help="Also check generated artifacts are current.")
@click.option("--format", "fmt", type=_FORMATS, default="text", show_default=True)
@_guarded
def check(
    sources: tuple[str, ...],
    ci: bool,
    stale_policy: str | None,
    offline: bool,
    no_tamper_check: bool,
    artifacts: bool,
    fmt: str,
) -> None:
    """Validate, then guard against tampering and stale sources."""

    if offline and stale_policy not in (None, "off"):
        raise ConfigError("--offline cannot be combined with --stale-policy other than off.")
    policy = "off" if offline else stale_policy
    config = load_consumer_config()
    report = run_check(
        config,
        names=list(sources) or None,
        ci=ci,
        stale_policy=policy,  # type: ignore[arg-type]
        tamper_check=False if no_tamper_check else None,
        artifacts=artifacts,
        environ=os.environ,
    )
    _emit(format_report(report, fmt))
    raise SystemExit(report.exit_code)
