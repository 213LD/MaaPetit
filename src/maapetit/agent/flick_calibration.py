"""Local, per-mode calibration for flick casting. Y is stored before viewport scaling."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
from statistics import median
import tempfile
from typing import Literal

from maapetit.paths import app_root

GainPair = tuple[float | None, float | None]


# V1 could save gains inherited from failed casts. Never seed the new filter with them.
_CACHE_VERSION = 2


@dataclass
class FlickTrial:
    """One cast's adjusted gains are provisional until the final lock."""

    previous_candidates: dict[int, list[float]]
    values: list[float | None] = field(default_factory=lambda: [None, None])
    corrections: int = 0
    rejected: str = ""

    def motion(self, *, direct: bool, probing: bool, retry: bool) -> None:
        if not direct:
            self.corrections += 1
        if retry:
            self.rejected = "限幅重试"
        elif probing:
            self.rejected = "微扫探测"
        elif self.corrections > 3 and not self.rejected:
            self.rejected = "多次纠偏"


class GainHistory:
    """One sample per accepted cast per axis, never one vote per correction."""

    def __init__(self, seed: GainPair = (None, None)) -> None:
        self.samples: list[list[float]] = [[] if value is None else [value] for value in seed]

    def accept(self, axis: int, value: float, current: float) -> float:
        window = self.samples[axis]
        window.append(value)
        del window[:-5]
        if len(window) == 1:
            return value
        # Give established calibration less weight per new observation, and bound
        # even a large consistent shift to 8% of the previous accepted gain.
        weight = 0.25 if len(window) >= 4 else 0.5
        delta = (median(window) - current) * weight
        limit = current * 0.08
        return round(current + max(-limit, min(limit, delta)), 4)


class FlickCalibration:
    def __init__(self, key: tuple[Literal["coastal", "pond"], int, int]):
        from maapetit.agent.runtime_paths import data_directory

        self.key = key
        mode, width, height = key
        self.path = data_directory(app_root()) / "config" / "flick_calibration" / f"{mode}-{width}x{height}.json"
        self._saved: GainPair = (None, None)

    def load(self) -> GainPair | None:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or data.get("version") != _CACHE_VERSION:
                return None
            x, y = data["x"], data["y"]
            for value in (x, y):
                if value is not None and (type(value) not in (float, int) or not 0.5 <= value <= 10.0):
                    return None
            if x is None and y is None:
                return None
            self._saved = (None if x is None else float(x), None if y is None else float(y))
            return self._saved
        except (OSError, ValueError, KeyError, RecursionError):
            return None

    def save(self, gain: tuple[float, float], observed: tuple[bool, bool]) -> bool:
        # Never promote a default or a previous cancelled cast on an unobserved axis.
        x = gain[0] if observed[0] else self._saved[0]
        y = gain[1] if observed[1] else self._saved[1]
        if (x, y) == self._saved:
            return True
        tmp: Path | None = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                dir=self.path.parent, mode="w", encoding="utf-8", delete=False,
            ) as stream:
                tmp = Path(stream.name)
                json.dump({"version": _CACHE_VERSION, "x": x, "y": y}, stream, allow_nan=False)
            os.replace(tmp, self.path)
            tmp = None
            self._saved = (x, y)
            return True
        except (OSError, ValueError):
            return False
        finally:
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass
