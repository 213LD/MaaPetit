"""Learned apparent-speed bands for casting at moving fish.

The measured value is the fish shadow's apparent speed in screen pixels, not
its real swimming speed, water depth or a game stat.  Two ceilings are learned
from cast outcomes:

* ``direct_max_speed_px_s`` (<=): the reticle may be released directly without
  any screen-space lead;
* ``predict_max_speed_px_s`` (<=, and only when the separate lead switch is on):
  the reticle may lead the target by a bounded amount derived from the range;
* faster than both (or the switch is off): keep aiming/following the shadow at
  its current position and wait until a fresh measurement slows down.

Failures tighten the ceiling of the band that was actually used.  Clean catches
can raise it again by a small step.  The optional multi-frame lead is therefore
bounded by the learned range instead of being applied to every moving shadow.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import asdict, dataclass
import json
import math
from pathlib import Path
from typing import Literal, cast

from maapetit.agent.cast_aim_defaults import DEFAULT_SPEED_CEILINGS, default_speed_ceilings

# _TrackedFish discards single-frame velocity samples above 220 px/s.
INITIAL_DIRECT_SPEED_MAX_PX_S, INITIAL_SPEED_MAX_PX_S = DEFAULT_SPEED_CEILINGS
SPEED_HARD_MAX_PX_S = 220.0
MIN_SPEED_RANGE_PX_S = 18.0
SPEED_TIGHTEN_STEP_PX_S = 6.0
SPEED_RELAX_STEP_PX_S = 4.0
# Do not promote a band from far below its current ceiling: a slow fish cannot
# prove that a much faster shadow can be released safely.
SPEED_RELAX_MARGIN_PX_S = 10.0
MAX_LEAD_S = 0.36
MAX_LEAD_PX = 46.0
_EPS = 1e-6
SPEED_CACHE_VERSION = 1
SpeedBand = Literal["unknown", "direct", "predict", "follow"]


@dataclass
class MovingSpeedRange:
    """Per-view learned speed tiers and accumulated evidence."""

    direct_max_speed_px_s: float = INITIAL_DIRECT_SPEED_MAX_PX_S
    predict_max_speed_px_s: float = INITIAL_SPEED_MAX_PX_S
    direct_accepted: int = 0
    predict_accepted: int = 0
    direct_escapes: int = 0
    predict_escapes: int = 0
    direct_near_successes: int = 0
    predict_near_successes: int = 0
    last_direct_speed_px_s: float | None = None
    last_predict_speed_px_s: float | None = None
    last_rejected_speed_px_s: float | None = None

    def __post_init__(self) -> None:
        self.direct_max_speed_px_s = max(
            MIN_SPEED_RANGE_PX_S, float(self.direct_max_speed_px_s)
        )
        self.predict_max_speed_px_s = min(
            SPEED_HARD_MAX_PX_S,
            max(self.direct_max_speed_px_s, float(self.predict_max_speed_px_s)),
        )

    @staticmethod
    def _speed(vx: float, vy: float) -> float | None:
        speed = math.hypot(vx, vy)
        return speed if math.isfinite(speed) else None

    @property
    def max_speed_px_s(self) -> float:
        """Compatibility alias: the absolute ceiling when lead is enabled."""
        return self.predict_max_speed_px_s

    def band(self, vx: float, vy: float, *, lead_enabled: bool) -> SpeedBand:
        """Classify a fresh measurement into direct / predict / follow."""
        speed = self._speed(vx, vy)
        if speed is None:
            return "unknown"
        if speed <= self.direct_max_speed_px_s + _EPS:
            return "direct"
        if lead_enabled and speed <= self.predict_max_speed_px_s + _EPS:
            return "predict"
        return "follow"

    def within_range(self, vx: float, vy: float, *, lead_enabled: bool = True) -> bool:
        """Whether this speed may be released rather than only followed."""
        return self.band(vx, vy, lead_enabled=lead_enabled) in ("direct", "predict")

    def record_solid(self, vx: float, vy: float, *, lead_enabled: bool = True) -> SpeedBand:
        """Count a verified solid release and remember which learned tier it used."""
        band = self.band(vx, vy, lead_enabled=lead_enabled)
        speed = self._speed(vx, vy)
        if speed is None or band not in ("direct", "predict"):
            return band
        if band == "direct":
            self.direct_accepted += 1
            self.last_direct_speed_px_s = speed
        else:
            self.predict_accepted += 1
            self.last_predict_speed_px_s = speed
        return band

    def record_caught(self, vx: float, vy: float, *, lead_enabled: bool = True) -> float | None:
        """Promote the used band after an actual catch; returns the new ceiling."""
        band = self.band(vx, vy, lead_enabled=lead_enabled)
        speed = self._speed(vx, vy)
        if speed is None or band not in ("direct", "predict"):
            return None
        if band == "direct":
            if speed < self.direct_max_speed_px_s - SPEED_RELAX_MARGIN_PX_S:
                self.direct_near_successes = 0
                return self.direct_max_speed_px_s
            self.direct_near_successes += 1
            self.predict_near_successes = 0
            if self.direct_near_successes < 2:
                return self.direct_max_speed_px_s
            self.direct_near_successes = 0
            old = self.direct_max_speed_px_s
            self.direct_max_speed_px_s = round(
                min(
                    self.predict_max_speed_px_s,
                    old + SPEED_RELAX_STEP_PX_S,
                ),
                4,
            )
            return None if self.direct_max_speed_px_s == old else self.direct_max_speed_px_s
        self.direct_near_successes = 0
        if speed < self.predict_max_speed_px_s - SPEED_RELAX_MARGIN_PX_S:
            self.predict_near_successes = 0
            return self.predict_max_speed_px_s
        self.predict_near_successes += 1
        if self.predict_near_successes < 2:
            return self.predict_max_speed_px_s
        self.predict_near_successes = 0
        old = self.predict_max_speed_px_s
        # A caught prediction may be promoted above the initial 100 px/s ceiling,
        # but never beyond the tracker's hard sample ceiling (220 px/s).
        self.predict_max_speed_px_s = round(
            min(220.0, old + SPEED_RELAX_STEP_PX_S), 4
        )
        return None if self.predict_max_speed_px_s == old else self.predict_max_speed_px_s

    def tighten(
        self,
        vx: float,
        vy: float,
        *,
        band: SpeedBand | None = None,
        lead_enabled: bool = True,
    ) -> bool:
        """Tighten the failed band, dropping its ceiling below the failed speed."""
        speed = self._speed(vx, vy)
        if speed is None:
            return False
        used = band or self.band(vx, vy, lead_enabled=lead_enabled)
        if used == "direct":
            self.direct_escapes += 1
            self.direct_near_successes = 0
            old = self.direct_max_speed_px_s
            candidate = min(old - SPEED_TIGHTEN_STEP_PX_S, speed - SPEED_TIGHTEN_STEP_PX_S)
            tightened = max(MIN_SPEED_RANGE_PX_S, candidate)
            tightened = min(old, round(tightened, 4))
            self.direct_max_speed_px_s = tightened
            self.predict_max_speed_px_s = max(tightened, self.predict_max_speed_px_s)
            self.last_rejected_speed_px_s = speed
            return tightened < old - _EPS
        if used == "predict":
            self.predict_escapes += 1
            self.predict_near_successes = 0
            old = self.predict_max_speed_px_s
            candidate = min(old - SPEED_TIGHTEN_STEP_PX_S, speed - SPEED_TIGHTEN_STEP_PX_S)
            tightened = max(self.direct_max_speed_px_s, candidate)
            tightened = min(old, round(tightened, 4))
            self.predict_max_speed_px_s = tightened
            self.last_rejected_speed_px_s = speed
            return tightened < old - _EPS
        return False

    @property
    def lead_s(self) -> float:
        """Lead duration derived from the learned prediction ceiling."""
        usable = self.predict_max_speed_px_s - self.direct_max_speed_px_s
        span = SPEED_HARD_MAX_PX_S - self.direct_max_speed_px_s
        ratio = max(0.0, min(1.0, usable / max(span, _EPS)))
        if self.predict_max_speed_px_s <= self.direct_max_speed_px_s:
            return 0.0
        return MAX_LEAD_S * ratio

    def offset(
        self, vx: float, vy: float, *, lead_enabled: bool = True
    ) -> tuple[float, float]:
        """Optional screen lead only in the learned prediction band."""
        speed = self._speed(vx, vy)
        if self.band(vx, vy, lead_enabled=lead_enabled) != "predict" or speed is None:
            return 0.0, 0.0
        distance = min(MAX_LEAD_PX, speed * self.lead_s)
        return vx / speed * distance, vy / speed * distance

    def lead_px(self, vx: float, vy: float, *, lead_enabled: bool = True) -> float:
        dx, dy = self.offset(vx, vy, lead_enabled=lead_enabled)
        return math.hypot(dx, dy)

    def to_dict(self) -> dict[str, object]:
        data = asdict(self)
        data["version"] = SPEED_CACHE_VERSION
        return cast(dict[str, object], data)

    @classmethod
    def from_dict(cls, raw: Mapping[str, object]) -> MovingSpeedRange | None:
        if raw.get("version") != SPEED_CACHE_VERSION:
            return None
        try:
            direct = float(str(raw["direct_max_speed_px_s"]))
            predict = float(str(raw["predict_max_speed_px_s"]))
        except (KeyError, TypeError, ValueError):
            return None
        if not (math.isfinite(direct) and math.isfinite(predict)):
            return None
        if not (MIN_SPEED_RANGE_PX_S <= direct <= predict <= 220.0):
            return None
        def integer(name: str) -> int:
            value = raw.get(name, 0)
            return int(value) if isinstance(value, (int, float)) and math.isfinite(value) else 0
        def optional(name: str) -> float | None:
            value = raw.get(name)
            return float(value) if isinstance(value, (int, float)) and math.isfinite(value) else None
        return cls(
            direct_max_speed_px_s=direct,
            predict_max_speed_px_s=predict,
            direct_accepted=max(0, integer("direct_accepted")),
            predict_accepted=max(0, integer("predict_accepted")),
            direct_escapes=max(0, integer("direct_escapes")),
            predict_escapes=max(0, integer("predict_escapes")),
            direct_near_successes=max(0, integer("direct_near_successes")),
            predict_near_successes=max(0, integer("predict_near_successes")),
            last_direct_speed_px_s=optional("last_direct_speed_px_s"),
            last_predict_speed_px_s=optional("last_predict_speed_px_s"),
            last_rejected_speed_px_s=optional("last_rejected_speed_px_s"),
        )


class MovingSpeedStore:
    """Per-view atomic persistence under ``config/cast_aim_v2``."""

    def __init__(
        self,
        mode: str,
        content_size: tuple[int, int],
        *,
        sector: str | None = None,
        path: Path | None = None,
    ) -> None:
        if mode not in ("coastal", "pond"):
            raise ValueError(f"Unsupported cast-aim mode: {mode}")
        width, height = content_size
        if width <= 0 or height <= 0:
            raise ValueError("cast-aim content size must be positive")
        self.mode = mode
        self.content_size = (int(width), int(height))
        self.sector = sector
        if path is None:
            from maapetit.agent.runtime_paths import data_directory
            from maapetit.paths import app_root

            suffix = f"-{sector}" if sector else ""
            path = (
                data_directory(app_root())
                / "config"
                / "cast_aim_v2"
                / f"speed-{mode}-{width}x{height}{suffix}.json"
            )
        self.path = Path(path)
        self._saved: MovingSpeedRange | None = None

    def load(self) -> MovingSpeedRange | None:
        self._saved = None
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(raw, Mapping):
            return None
        state = MovingSpeedRange.from_dict(raw)
        if state is not None:
            self._saved = MovingSpeedRange.from_dict(state.to_dict())
        return state

    def default_state(self) -> MovingSpeedRange:
        """Start from the shipped per-view speed bounds for this setup."""
        direct, predicted = default_speed_ceilings(self.mode, self.content_size, self.sector)
        return MovingSpeedRange(
            direct_max_speed_px_s=direct,
            predict_max_speed_px_s=predicted,
        )

    def load_or_default(self) -> MovingSpeedRange:
        """Load learned bounds, or seed them from the shipped snapshot."""
        state = self.load()
        return state if state is not None else self.default_state()

    def save(self, state: MovingSpeedRange) -> bool:
        import os
        import tempfile

        if self._saved is not None and self._saved.to_dict() == state.to_dict():
            return True
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            payload = json.dumps(state.to_dict(), ensure_ascii=False, indent=2)
            fd, temporary = tempfile.mkstemp(
                prefix=self.path.name + ".", suffix=".tmp", dir=str(self.path.parent)
            )
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(payload)
                os.replace(temporary, self.path)
            finally:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass
            self._saved = MovingSpeedRange.from_dict(state.to_dict())
            return True
        except OSError:
            return False
