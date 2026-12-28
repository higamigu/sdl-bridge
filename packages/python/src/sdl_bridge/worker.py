"""Isolated subprocess worker and supervisor-side IPC client.

Every reload runs in a fresh interpreter (see ``_BOOTSTRAP``) so
framework registries and transitive imports can never go stale. Extraction
results cross the process boundary as exactly one JSON object on stdout; all
user ``print()``/logging output is redirected to stderr.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import traceback
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from graphql import validate_schema

from .adapters.registry import load_target, resolve_schema
from .canonical import canonicalize_schema
from .errors import ConfigError, SdlBridgeError, UnsupportedSchemaError


@dataclass(frozen=True)
class WorkerError:
    type: str
    message: str
    traceback: str = ""


@dataclass(frozen=True)
class WorkerResult:
    ok: bool
    sdl: str | None = None
    hash: str | None = None
    sdl_bytes: int | None = None
    adapter: str | None = None
    adapter_version: str | None = None
    error: WorkerError | None = None


_protocol_out = None


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sdl_bridge.worker",
        description="Isolated GraphQL SDL extraction worker (internal).",
    )
    parser.add_argument("--target", required=True, help="module.path:attribute target")
    parser.add_argument("--adapter", default="auto", help="adapter name or 'auto'")
    parser.add_argument(
        "--no-sort", action="store_true", help="disable lexicographic sorting"
    )
    parser.add_argument(
        "--pythonpath",
        action="append",
        default=[],
        metavar="PATH",
        help="prepend PATH to sys.path (repeatable)",
    )
    parser.add_argument("--env-file", default=None, help="simple KEY=VALUE dotenv file")
    return parser


def parse_env_file(path: str | Path) -> dict[str, str]:
    """Parse a minimal ``KEY=VALUE`` dotenv file without touching ``os.environ``."""

    env_path = Path(path).expanduser()
    if not env_path.is_file():
        raise ConfigError(f"Env file not found: {env_path}")

    values: dict[str, str] = {}
    try:
        lines = env_path.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        raise ConfigError(f"Could not read env file {env_path}: {exc}") from exc

    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        key, separator, value = line.partition("=")
        key = key.strip()
        if not separator or not key:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
            value = value[1:-1]
        values[key] = value

    return values


def _load_env_file(path: str | Path) -> None:
    for key, value in parse_env_file(path).items():
        # Existing environment variables win unless explicitly overridden.
        os.environ.setdefault(key, value)


def _write_envelope(stream, envelope: dict) -> None:
    json.dump(envelope, stream, ensure_ascii=False, separators=(",", ":"))
    stream.write("\n")
    stream.flush()


def _success_envelope(target: str, adapter: str, sort_schema: bool) -> dict:
    obj = load_target(target)
    adapter_result = resolve_schema(obj, adapter=adapter)

    schema_errors = validate_schema(adapter_result.schema)
    if schema_errors:
        joined = "; ".join(
            getattr(error, "message", str(error)) for error in schema_errors
        )
        raise UnsupportedSchemaError(f"Invalid GraphQL schema: {joined}")

    canonical = canonicalize_schema(
        adapter_result.schema,
        sort_schema=sort_schema,
        sdl=adapter_result.sdl,
    )
    return {
        "ok": True,
        "sdl": canonical.sdl,
        "hash": canonical.hash,
        "sdlBytes": len(canonical.sdl_bytes),
        "adapter": adapter_result.adapter_name,
        "adapterVersion": adapter_result.adapter_version,
    }


def _error_envelope(exc: BaseException) -> dict:
    return {
        "ok": False,
        "error": {
            "type": type(exc).__name__,
            "message": str(exc),
            "traceback": "".join(
                traceback.format_exception(type(exc), exc, exc.__traceback__)
            ),
        },
    }


def main(argv: Sequence[str] | None = None) -> int:
    global _protocol_out

    args = _build_parser().parse_args(argv)

    # Everything user code prints from here on must go to stderr. Keep the real
    # stdout handle for the single protocol envelope.
    original_stdout = sys.stdout
    _protocol_out = original_stdout
    sys.stdout = sys.stderr

    try:
        for entry in reversed(args.pythonpath):
            sys.path.insert(0, entry)
        if args.env_file:
            _load_env_file(args.env_file)
        envelope = _success_envelope(
            target=args.target,
            adapter=args.adapter,
            sort_schema=not args.no_sort,
        )
    except SystemExit as exc:
        envelope = _error_envelope(
            SdlBridgeError(
                f"Target process exited during extraction with code {exc.code!r}."
            )
        )
    except KeyboardInterrupt:  # pragma: no cover - interactive interrupt
        raise
    except BaseException as exc:  # noqa: BLE001 - convert anything into an envelope
        envelope = _error_envelope(exc)

    try:
        _write_envelope(_protocol_out, envelope)
    finally:
        sys.stdout = original_stdout
    return 0 if envelope.get("ok") else 1


# ``python -m sdl_bridge.worker`` would search the current directory first, so a
# user package named e.g. ``graphql`` would replace the worker's own dependency.
# Import the worker before the current directory is searched, then restore the
# order that user code expects. The package itself is loaded from its known
# location, so that a source checkout works without being installed.
_BOOTSTRAP = """\
import os, sys
user_path = [os.getcwd() if entry == "" else entry for entry in sys.path]
own_path = [entry for entry in sys.path if entry != ""]
sys.path[:] = [{package_src!r}]
import sdl_bridge
sys.path[:] = own_path
from sdl_bridge.worker import main
sys.path[:] = user_path
raise SystemExit(main())
"""


def _parse_envelope(stdout: str) -> dict | None:
    text = stdout.strip()
    if not text:
        return None
    try:
        document = json.loads(text)
    except json.JSONDecodeError:
        # Be forgiving if user output slipped through before redirection.
        for line in reversed(text.splitlines()):
            try:
                candidate = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(candidate, dict) and "ok" in candidate:
                return candidate
        return None
    return document if isinstance(document, dict) else None


def _error_result(error_type: str, message: str, details: str = "") -> WorkerResult:
    return WorkerResult(
        ok=False,
        error=WorkerError(type=error_type, message=message, traceback=details),
    )


def execute_worker(
    target: str,
    *,
    adapter: str = "auto",
    sort_schema: bool = True,
    pythonpath: Sequence[str] | None = None,
    env_file: str | Path | None = None,
    timeout: float = 15.0,
    cwd: str | Path | None = None,
) -> WorkerResult:
    """Run one isolated extraction and return a structured result."""

    command = [
        sys.executable,
        "-c",
        _BOOTSTRAP.format(package_src=str(Path(__file__).resolve().parent.parent)),
        "--target",
        target,
        "--adapter",
        adapter,
    ]
    if not sort_schema:
        command.append("--no-sort")
    for entry in pythonpath or ():
        command.extend(["--pythonpath", str(Path(entry).expanduser().resolve())])
    if env_file is not None:
        command.extend(["--env-file", str(env_file)])

    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            timeout=timeout,
            cwd=str(cwd) if cwd is not None else None,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        stderr = _decode(exc.stderr)
        return _error_result(
            "TimeoutError",
            f"Worker timed out after {timeout:g}s while extracting {target!r}.",
            stderr,
        )
    except OSError as exc:
        return _error_result(
            "WorkerSpawnError",
            f"Could not start worker process: {exc}",
            "",
        )

    stdout = _decode(completed.stdout)
    stderr = _decode(completed.stderr)
    envelope = _parse_envelope(stdout)

    if envelope is None:
        message = f"Worker exited with code {completed.returncode} without a JSON envelope."
        if stderr.strip():
            last_line = stderr.strip().splitlines()[-1].strip()
            message += f" Last line of its error output: {last_line}"
        return _error_result("WorkerProtocolError", message, stderr)

    if not envelope.get("ok"):
        error = envelope.get("error")
        if not isinstance(error, dict):
            return _error_result(
                "WorkerProtocolError",
                "Worker returned an error envelope without an error object.",
                stderr,
            )
        return WorkerResult(
            ok=False,
            error=WorkerError(
                type=str(error.get("type", "Error")),
                message=str(error.get("message", "")),
                traceback=str(error.get("traceback", "")),
            ),
        )

    sdl = envelope.get("sdl")
    digest = envelope.get("hash")
    if not isinstance(sdl, str) or not isinstance(digest, str):
        return _error_result(
            "WorkerProtocolError",
            "Worker success envelope is missing string 'sdl'/'hash' fields.",
            stderr,
        )

    sdl_bytes = envelope.get("sdlBytes")
    if not isinstance(sdl_bytes, int):
        sdl_bytes = len(sdl.encode("utf-8"))

    return WorkerResult(
        ok=True,
        sdl=sdl,
        hash=digest,
        sdl_bytes=sdl_bytes,
        adapter=envelope.get("adapter"),
        adapter_version=envelope.get("adapterVersion"),
    )


def _decode(value: bytes | str | None) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return value


if __name__ == "__main__":  # pragma: no cover - exercised via subprocess
    raise SystemExit(main())
