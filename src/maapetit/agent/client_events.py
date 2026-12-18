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


class FishingCatchWatch:
    """One alert per five-minute dry spell, independent of patrol stop policy."""

    def __init__(self, task: int | None, started: float) -> None:
        self._task = task
        self._since = started
        self._cycle = 1
        self._alerted = False

    def patrol(self, now: float) -> None:
        if not self._alerted and now - self._since >= 300:
            self._alerted = True
            self._emit(True)

    def caught(self, now: float) -> None:
        self._since = now
        if self._alerted:
            self._emit(False)
            self._cycle += 1
            self._alerted = False

    def _emit(self, active: bool) -> None:
        if type(self._task) is not int or self._task <= 0:
            return
        data = {"task": self._task, "cycle": self._cycle, "active": active}
        _write_event_line("__MAAPETIT_FISHING_NO_CATCH_V2__" + json.dumps(data))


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
