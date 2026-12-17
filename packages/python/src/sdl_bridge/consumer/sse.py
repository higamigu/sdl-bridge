"""Server-sent events parsing and reconnect backoff (mirrors the JS connector)."""

from __future__ import annotations

import random as _random
import re
from collections.abc import Callable
from dataclasses import dataclass

BACKOFF_BASE_MS = 500
BACKOFF_FACTOR = 2.0
BACKOFF_CAP_MS = 10_000
BACKOFF_JITTER_RATIO = 0.2

_FRAME_END = re.compile(r"\r?\n\r?\n")
_LINE = re.compile(r"\r\n|\n|\r")


@dataclass(frozen=True)
class SseMessage:
    event: str
    data: str
    id: str | None = None
    retry: int | None = None


def parse_sse_frame(frame: str) -> SseMessage | None:
    """Parse one frame; ``None`` for a frame with no data and no event name."""
    event = "message"
    message_id: str | None = None
    retry: int | None = None
    data: list[str] = []
    for line in _LINE.split(frame):
        if not line or line.startswith(":"):
            continue
        field, colon, value = line.partition(":")
        if colon and value.startswith(" "):
            value = value[1:]
        if field == "event":
            event = value
        elif field == "data":
            data.append(value)
        elif field == "id":
            message_id = value
        elif field == "retry":
            try:
                retry = int(value)
            except ValueError:
                pass
    if not data and event == "message":
        return None
    return SseMessage(event, "\n".join(data), message_id, retry)


class SseParser:
    """Incremental parser: handles LF/CRLF, comments and frames split across chunks."""

    def __init__(self) -> None:
        self._buffer = ""

    def push(self, chunk: str) -> list[SseMessage]:
        self._buffer += chunk
        messages: list[SseMessage] = []
        while (match := _FRAME_END.search(self._buffer)) is not None:
            frame = self._buffer[: match.start()]
            self._buffer = self._buffer[match.end() :]
            message = parse_sse_frame(frame)
            if message is not None:
                messages.append(message)
        return messages

    def flush(self) -> list[SseMessage]:
        frame, self._buffer = self._buffer, ""
        message = parse_sse_frame(frame) if frame else None
        return [] if message is None else [message]


def compute_backoff_delay(
    attempt: int, random: Callable[[], float] = _random.random
) -> int:
    """Jittered exponential backoff in ms: 500 * 2^attempt, capped at 10s, +/-20%."""
    exponential = min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * BACKOFF_FACTOR ** max(0, attempt))
    jitter = 1 + (random() * 2 - 1) * BACKOFF_JITTER_RATIO
    return max(1, round(exponential * jitter))
