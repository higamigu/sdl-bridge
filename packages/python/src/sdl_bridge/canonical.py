"""Canonical SDL printing, hashing, and atomic file writes.

Canonicalization is owned by the core package so every adapter and every
language binding observes byte-identical SDL and SHA-256 hashes.
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

from graphql import GraphQLSchema, lexicographic_sort_schema, print_schema


@dataclass(frozen=True)
class CanonicalResult:
    """Canonical SDL plus its exact UTF-8 byte representation and SHA-256."""

    sdl: str
    hash: str
    sdl_bytes: bytes


def canonicalize_schema(
    schema: GraphQLSchema, sort_schema: bool = True
) -> CanonicalResult:
    """Return canonical SDL for *schema*.

    Rules (protocol v1, section 3.1): lexicographic sort (default), print with
    ``graphql-core``, normalize CRLF/CR to LF, strip trailing whitespace at EOF,
    append exactly one trailing newline, encode UTF-8 without BOM, then hash the
    exact bytes with SHA-256.
    """

    if sort_schema:
        schema = lexicographic_sort_schema(schema)

    sdl = print_schema(schema)
    sdl = sdl.replace("\r\n", "\n").replace("\r", "\n")
    sdl = f"{sdl.rstrip()}\n"
    sdl_bytes = sdl.encode("utf-8")
    digest = hashlib.sha256(sdl_bytes).hexdigest()
    return CanonicalResult(sdl=sdl, hash=digest, sdl_bytes=sdl_bytes)


def write_atomic(
    path: str | Path,
    data: str | bytes,
    *,
    retries: int = 10,
    retry_delay: float = 0.05,
) -> Path:
    """Atomically write *data* to *path*.

    The temporary file is created as a sibling in the destination directory so
    ``os.replace`` is a same-filesystem atomic rename. On Windows, antivirus
    scanners or editors can briefly hold the destination open, so ``os.replace``
    is retried a small number of times on ``PermissionError``/``OSError``.
    """

    destination = Path(path)
    destination.parent.mkdir(parents=True, exist_ok=True)

    payload = data.encode("utf-8") if isinstance(data, str) else data

    if retries < 1:
        raise ValueError("retries must be at least 1")

    fd, temporary_name = tempfile.mkstemp(
        prefix=f".{destination.name}.",
        suffix=".tmp",
        dir=str(destination.parent),
    )
    temporary = Path(temporary_name)

    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())

        for attempt in range(retries):
            try:
                os.replace(temporary, destination)
                break
            except OSError:  # PermissionError is an OSError subclass.
                if attempt == retries - 1:
                    raise
                time.sleep(retry_delay)
    finally:
        if temporary.exists():
            try:
                temporary.unlink()
            except OSError:  # pragma: no cover - best-effort cleanup
                pass

    return destination


# Backwards-friendly alias for callers that prefer an explicit name.
atomic_write = write_atomic
