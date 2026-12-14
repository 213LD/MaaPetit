"""Structured events sent from the Python agent to the desktop host."""

from __future__ import annotations

from datetime import datetime
import json
import sys
from typing import Any
from uuid import uuid4


CLIENT_EVENT_PREFIX = "__MAAPETIT_EVENT_V1__"


def _write_event_line(line: str) -> None:
    try:
        print(line, file=sys.stdout, flush=True)
    except (BrokenPipeError, OSError, UnicodeError):
        # The host may be shutting down while a task is finishing.
        pass


def emit_client_event(kind: str, data: dict[str, Any]) -> None:
    envelope = {
        "v": 1,
        "event_id": uuid4().hex,
        "kind": kind,
        "occurred_at": datetime.now().astimezone().isoformat(timespec="milliseconds"),
        "data": data,
    }
    encoded = json.dumps(envelope, ensure_ascii=False, separators=(",", ":"))
    _write_event_line(CLIENT_EVENT_PREFIX + encoded)


def emit_radiant_catch(*, fish_name: str | None, cast_index: int | None) -> None:
    """Notify the client that coastal fishing caught a confirmed radiant fish."""
    normalized_name = " ".join(str(fish_name or "").split())[:40] or None
    normalized_cast = max(0, int(cast_index)) if cast_index is not None else None
    emit_client_event(
        "fishing.radiant_catch",
        {
            "mode": "coastal",
            "fish_name": normalized_name,
            "cast_index": normalized_cast,
        },
    )
