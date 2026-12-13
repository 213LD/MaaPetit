"""Shared custom stop-condition policy and active-time controller for fishing actions.

Used by fixed-spot fishing (`agent/action/fishing.py`) and coastal patrol fishing
(`agent/action/coastal_fishing.py`) so both modes parse, track, and report
custom catch-count and active-duration limits identically.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Literal

from maapetit.agent.task_control import task_time


def _parse_non_negative_int(raw: object, default: int = 0) -> int:
    """Parse a non-negative integer from custom_action_param without treating bool as int."""
    if raw is None or isinstance(raw, bool):
        return default
    if isinstance(raw, int):
        return max(0, raw)
    if isinstance(raw, float):
        return max(0, int(raw))
    text = str(raw).strip()
    if not text:
        return default
    try:
        return max(0, int(text))
    except ValueError:
        return default


@dataclass(frozen=True)
class FishingStopPolicy:
    """Resolved stop limits for a single fishing run."""

    mode: Literal["spot", "coastal", "inland_lake"]
    custom_enabled: bool = False
    target_catches: int = 0
    max_duration_minutes: int = 0
    legacy_max_casts: int | None = None
    legacy_max_catches: int | None = None
    no_catch_stop_minutes: int = 0

    @property
    def is_invalid_custom(self) -> bool:
        return self.custom_enabled and self.target_catches <= 0 and self.max_duration_minutes <= 0

    @property
    def effective_target_catches(self) -> int:
        if self.custom_enabled:
            return self.target_catches
        if self.mode in ("coastal", "inland_lake") and self.legacy_max_catches:
            return self.legacy_max_catches
        return 0

    @property
    def max_duration_seconds(self) -> float:
        if not self.custom_enabled or self.max_duration_minutes <= 0:
            return 0.0
        return float(self.max_duration_minutes) * 60.0

    @property
    def uses_legacy_cast_cap(self) -> bool:
        return self.mode == "spot" and not self.custom_enabled

    def startup_target_note(self) -> str:
        if self.custom_enabled:
            parts: list[str] = []
            if self.target_catches > 0:
                parts.append(f"目标 {self.target_catches} 条")
            if self.max_duration_minutes > 0:
                parts.append(f"最长 {self.max_duration_minutes} 分钟")
            if len(parts) == 2:
                return f"自定义停止：{' / '.join(parts)}（任一达标即结束）"
            if parts:
                return f"自定义停止：{parts[0]}"
            return "自定义停止（未配置有效条件）"
        if self.mode == "spot":
            return f"计划 {self.legacy_max_casts or 20} 竿"
        if self.legacy_max_catches:
            return f"目标 {self.legacy_max_catches} 条"
        return "无限巡逻"


def parse_fishing_stop_policy(
    params: dict[str, object],
    *,
    mode: Literal["spot", "coastal", "inland_lake"],
    patrol_only: bool = False,
) -> FishingStopPolicy:
    """Parse stop conditions from `custom_action_param` with full legacy compatibility."""
    if patrol_only:
        return FishingStopPolicy(mode=mode, custom_enabled=False, legacy_max_catches=0)

    custom_enabled = bool(params.get("custom_stop", False))
    target_catches = _parse_non_negative_int(params.get("custom_target_catches"), 0)
    max_duration_minutes = _parse_non_negative_int(params.get("custom_max_duration_minutes"), 0)

    if mode == "spot":
        legacy_max_casts = max(1, min(200, _parse_non_negative_int(params.get("max_casts"), 20)))
        return FishingStopPolicy(
            mode="spot",
            custom_enabled=custom_enabled,
            target_catches=target_catches if custom_enabled else 0,
            max_duration_minutes=max_duration_minutes if custom_enabled else 0,
            legacy_max_casts=legacy_max_casts,
        )

    legacy_max_catches = max(0, min(500, _parse_non_negative_int(params.get("max_catches"), 0)))
    return FishingStopPolicy(
        mode=mode,
        custom_enabled=custom_enabled,
        target_catches=target_catches if custom_enabled else 0,
        max_duration_minutes=max_duration_minutes if custom_enabled else 0,
        legacy_max_catches=legacy_max_catches,
        no_catch_stop_minutes=min(999, _parse_non_negative_int(params.get("no_catch_stop_minutes"), 5)),
    )


class FishingStopController:
    """Tracks active execution time and evaluates catch/duration stop conditions."""

    def __init__(
        self,
        policy: FishingStopPolicy,
        *,
        now_fn: Callable[[], float] | None = None,
    ) -> None:
        self.policy = policy
        self._now_fn = now_fn or task_time.monotonic
        self._started_at: float | None = None
        self._no_catch_since: float | None = None

    def start(self) -> float:
        """Anchor active execution start time. Call only after param/template validation."""
        self._started_at = self._no_catch_since = float(self._now_fn())
        return self._started_at

    def elapsed_seconds(self) -> float:
        """Return active elapsed seconds (excluding focus-lost pause time)."""
        if self._started_at is None:
            return 0.0
        return max(0.0, float(self._now_fn()) - self._started_at)

    def note_catch(self) -> None:
        self.restart_no_catch_timer()

    def restart_no_catch_timer(self) -> None:
        """Start a new window after a confirmed catch or successful timeout recovery."""
        if self.policy.no_catch_stop_minutes > 0:
            self._no_catch_since = float(self._now_fn())

    def no_catch_reason_label(self) -> str:
        return f"连续 {self.policy.no_catch_stop_minutes} 分钟未有鱼获"

    def timed_stop(self) -> Literal["duration_reached", "no_catch_reached"] | None:
        if self._started_at is None:
            return None
        duration_s = self.policy.max_duration_seconds
        no_catch_s = self.policy.no_catch_stop_minutes * 60
        duration_deadline = self._started_at + duration_s if duration_s else float("inf")
        no_catch_deadline = self._no_catch_since + no_catch_s if self._no_catch_since is not None and no_catch_s else float("inf")
        deadline = min(duration_deadline, no_catch_deadline)
        if deadline == float("inf") or self._now_fn() < deadline:
            return None
        return "duration_reached" if duration_deadline <= no_catch_deadline else "no_catch_reached"

    def catch_reason(self, catches: int) -> str | None:
        target = self.policy.effective_target_catches
        if target > 0 and catches >= target:
            return f"已钓够 {target} 条"
        return None

    def duration_reason(self) -> str | None:
        limit_s = self.policy.max_duration_seconds
        if limit_s > 0.0 and self.elapsed_seconds() >= limit_s:
            return f"已达到 {self.policy.max_duration_minutes} 分钟"
        return None

    def duration_reason_label(self) -> str:
        return self.duration_reason() or f"已达到 {self.policy.max_duration_minutes} 分钟"

    def is_duration_reached(self) -> bool:
        return self.duration_reason() is not None

    def make_duration_abort_check(self):
        if self.policy.max_duration_seconds <= 0.0:
            return None
        return lambda _f, _r: "duration_reached" if self.is_duration_reached() else None

    def check(self, catches: int) -> str | None:
        """Return a human-readable stop reason if any configured limit is reached."""
        return self.catch_reason(catches) or self.duration_reason()

    def stats_meta(self) -> dict[str, object]:
        meta: dict[str, object] = {}
        if self.policy.no_catch_stop_minutes > 0:
            meta["no_catch_stop_minutes"] = self.policy.no_catch_stop_minutes
        if self.policy.custom_enabled:
            meta["custom_stop"] = True
            if self.policy.target_catches > 0:
                meta["custom_target_catches"] = self.policy.target_catches
            if self.policy.max_duration_minutes > 0:
                meta["custom_max_duration_minutes"] = self.policy.max_duration_minutes
        return meta


def format_stop_reason_tag(stop_reason: str) -> str:
    """Format an optional parenthetical stop-reason tag for summary logs."""
    reason = str(stop_reason or "").strip()
    return f"（{reason}）" if reason else ""
