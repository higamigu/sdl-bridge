"""JS-compatible (v1) consumer lockfile with a cross-process advisory lock."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import secrets
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from sdl_bridge.canonical import write_atomic
from sdl_bridge.errors import LockfileError

LOCKFILE_VERSION = 1
_SHA256 = re.compile(r"[0-9a-f]{64}")
_WINDOWS_ABS = re.compile(r"[A-Za-z]:/")


def hash_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def hash_artifact(data: bytes) -> str:
    """SHA-256 of *data* with CRLF normalized to LF (as JS ``hashArtifactBytes``).

    Binary data, recognized by a NUL byte, is hashed as is.
    """
    if b"\x00" in data:
        return hash_bytes(data)
    return hash_bytes(data.replace(b"\r\n", b"\n"))


def normalize_local_sdl(data: bytes) -> bytes:
    """SDL from a local file or command, with CRLF converted to LF.

    Its hash must not depend on how git or the operating system writes line
    endings. SDL received over HTTP is never converted: its hash has to match the
    one of the server.
    """
    return data.replace(b"\r\n", b"\n")


def match_sdl_snapshot(data: bytes, sdl_hash: str) -> bytes | None:
    """The bytes an on-disk SDL snapshot was written from, or ``None`` if it differs.

    Undoes a git CRLF checkout. Raw bytes are tried first because an upstream may
    itself serve CRLF.
    """
    for candidate in (data, normalize_local_sdl(data)):
        if hash_bytes(candidate) == sdl_hash:
            return candidate
    return None


@dataclass(frozen=True)
class LockEntry:
    sdl_hash: str
    sdl_path: str
    updated_at: str
    artifacts: dict[str, str]
    inputs_hash: str | None = None


def _is_sha256(value: object) -> bool:
    return isinstance(value, str) and _SHA256.fullmatch(value) is not None


def _is_posix_relative(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) > 0
        and not value.startswith("/")
        and _WINDOWS_ABS.match(value) is None
        and "\\" not in value
    )


_FRACTION = re.compile(r"\.(\d+)")
_COMPACT_OFFSET = re.compile(r"([+-])(\d{2})(\d{2})$")


def _normalize_iso(value: str) -> str:
    """Reshape an ISO-8601 timestamp into what 3.10's ``fromisoformat`` accepts.

    3.10 rejects ``Z``, fractions that are not 3 or 6 digits wide and ``+HHMM``
    offsets; 3.11+ accepts them all, so normalizing keeps both in agreement.
    """
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    text = _FRACTION.sub(lambda m: "." + m.group(1)[:6].ljust(6, "0"), text, count=1)
    return _COMPACT_OFFSET.sub(r"\1\2:\3", text) if "T" in text else text


def _is_iso_date(value: object) -> bool:
    if not isinstance(value, str):
        return False
    text = _normalize_iso(value)
    try:
        datetime.fromisoformat(text)
    except ValueError:
        return False
    return True


def _validate_entry(name: str, value: object, where: str) -> LockEntry:
    prefix = f"Invalid lockfile {where}: sources.{name}"
    if not isinstance(value, dict):
        raise LockfileError(f"{prefix} must be an object")
    if not _is_sha256(value.get("sdlHash")):
        raise LockfileError(f"{prefix}.sdlHash must be a lowercase SHA-256")
    if not _is_posix_relative(value.get("sdlPath")):
        raise LockfileError(f"{prefix}.sdlPath must be a POSIX relative path")
    if not _is_iso_date(value.get("updatedAt")):
        raise LockfileError(f"{prefix}.updatedAt must be an ISO-8601 date-time")
    artifacts = value.get("artifacts")
    if not isinstance(artifacts, dict):
        raise LockfileError(f"{prefix}.artifacts must be an object")
    for artifact_path, artifact_hash in artifacts.items():
        if not _is_posix_relative(artifact_path):
            raise LockfileError(
                f"Invalid lockfile {where}: artifact path {artifact_path!r} "
                "must be a POSIX relative path"
            )
        if not _is_sha256(artifact_hash):
            raise LockfileError(
                f"Invalid lockfile {where}: artifact {artifact_path} "
                "must have a lowercase SHA-256 hash"
            )
    inputs_hash = value.get("inputsHash")
    if "inputsHash" in value and not _is_sha256(inputs_hash):
        raise LockfileError(f"{prefix}.inputsHash must be a lowercase SHA-256")
    return LockEntry(
        value["sdlHash"],
        value["sdlPath"],
        value["updatedAt"],
        dict(artifacts),
        inputs_hash,
    )


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not valid JSON")


def read_lockfile(path: Path) -> dict[str, LockEntry]:
    """Read and validate a lockfile. A missing file yields ``{}``."""
    path = Path(path)
    try:
        raw = path.read_bytes().decode("utf-8", errors="replace")
    except FileNotFoundError:
        return {}
    try:
        data: Any = json.loads(raw, parse_constant=_reject_constant)
    except ValueError as exc:
        raise LockfileError(f"Invalid lockfile {path}: not valid JSON") from exc
    if not isinstance(data, dict):
        raise LockfileError(f"Invalid lockfile {path}: expected a JSON object")
    if data.get("lockfileVersion") != LOCKFILE_VERSION or isinstance(
        data.get("lockfileVersion"), bool
    ):
        raise LockfileError(
            f"Invalid lockfile {path}: unsupported lockfileVersion "
            f"{data.get('lockfileVersion')}"
        )
    sources = data.get("sources")
    if not isinstance(sources, dict):
        raise LockfileError(f"Invalid lockfile {path}: sources must be an object")
    result: dict[str, LockEntry] = {}
    for name, entry in sources.items():
        if not name:
            raise LockfileError(f"Invalid lockfile {path}: source names must not be empty")
        result[name] = _validate_entry(name, entry, str(path))
    return result


def _entry_to_json(entry: LockEntry) -> dict[str, Any]:
    out: dict[str, Any] = {
        "sdlHash": entry.sdl_hash,
        "sdlPath": entry.sdl_path,
        "updatedAt": entry.updated_at,
        "artifacts": dict(entry.artifacts),
    }
    if entry.inputs_hash is not None:
        out["inputsHash"] = entry.inputs_hash
    return out


def _lock_path(path: Path) -> Path:
    return path.with_name(path.name + ".lock")


def _reclaim_stale(lock: Path, stale_s: float) -> bool:
    """Remove *lock* if abandoned. True means retry immediately."""
    try:
        age = time.time() - lock.stat().st_mtime
        if age < stale_s:
            return False
        lock.unlink()
        return True
    except FileNotFoundError:
        return True
    except OSError:
        # Could not stat/remove it (e.g. permissions): keep waiting until timeout.
        return False


def _release(lock: Path, token: str) -> None:
    try:
        owned = json.loads(lock.read_text(encoding="utf-8")).get("token") == token
    except FileNotFoundError:
        return
    except (ValueError, AttributeError):
        owned = False
    if owned:
        with contextlib.suppress(FileNotFoundError):
            lock.unlink()


@contextlib.contextmanager
def file_lock(
    path: Path, *, timeout_s: float = 30.0, stale_s: float = 30.0
) -> Iterator[None]:
    """Hold the cross-process advisory lock ``<path>.lock`` (created ``O_EXCL``)."""
    lock = _lock_path(Path(path))
    lock.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_hex(12)
    payload = json.dumps(
        {
            "pid": os.getpid(),
            "token": token,
            "createdAt": datetime.now(timezone.utc).isoformat(),
        }
    )
    deadline = time.monotonic() + timeout_s
    delay = 0.01
    while True:
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            pass
        except OSError as exc:
            raise LockfileError(f"Failed to acquire lockfile lock {lock}: {exc}") from exc
        else:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload + "\n")
            break
        if _reclaim_stale(lock, stale_s):
            continue
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise LockfileError(
                f"Timed out after {timeout_s:g}s waiting for lockfile lock {lock}"
            )
        time.sleep(min(delay, remaining))
        delay = min(delay * 2, 0.25)
    try:
        yield
    finally:
        _release(lock, token)


def update_source(path: Path, name: str, entry: LockEntry) -> None:
    """Read-modify-write one source entry while holding the lock."""
    path = Path(path)
    _validate_entry(name, _entry_to_json(entry), str(path))
    with file_lock(path):
        entries = read_lockfile(path)
        entries[name] = entry
        data = {
            "lockfileVersion": LOCKFILE_VERSION,
            "sources": {n: _entry_to_json(e) for n, e in entries.items()},
        }
        write_atomic(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
