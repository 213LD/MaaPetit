"""Coordinator bridging resident assist (`Exploration.run_assist`) with fishing/harvest ledgers.

Extracted from `daily/exploration.py` so `run_assist` stays concise while sharing a single
UID-truncation-safe `ResidentAccountResolver` across auto-reel fishing (`AssistFishing`)
and passive resident harvest tracking (`AssistHarvestStats`).
"""
from __future__ import annotations

from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any, Protocol

from maapetit.agent.daily.clock import server_day_key
from maapetit.agent.daily.runtime import OCRHit
from maapetit.agent.fishing_stats import (
    FishingSessionTracker,
    ResidentAccountResolver,
    detect_account_key,
    is_multi_account_stats_enabled,
)
from maapetit.agent.harvest_stats import HarvestSessionTracker
from maapetit.agent.harvest_vision import CreatureCatchObservation, ResidentHarvestWatcher
from maapetit.agent.img_types import Frame


class _ResidentHarvestRuntime(Protocol):
    @property
    def capture_vertical_scale(self) -> float: ...

    def capture(self) -> Frame: ...

    def ocr(
        self,
        *,
        roi: Sequence[int] = ...,
        frame: Frame | None = None,
    ) -> Sequence[OCRHit]: ...


class ResidentHarvestCoordinator:
    """Manages resident fishing, shore, and insect session trackers and shared UID resolution."""

    def __init__(
        self,
        *,
        harvest_stats_on: bool,
        log_fn: Callable[[str], None] | None = None,
        root: Path | None = None,
    ) -> None:
        self._log_fn = log_fn
        self._root = root
        self.watcher: ResidentHarvestWatcher | None = (
            ResidentHarvestWatcher() if harvest_stats_on else None
        )
        self.account_resolver = ResidentAccountResolver(root=root)
        self.fishing_tracker: FishingSessionTracker | None = None
        self.shore_tracker: HarvestSessionTracker | None = None
        self.insect_tracker: HarvestSessionTracker | None = None
        self.last_known_account_key: str | None = None
        self.session_reels: int = 0
        self.bg_reels: int = 0
        self.fishing_timeouts: int = 0
        self.shore_catches: int = 0
        self.insect_catches: int = 0

    def _log(self, msg: str) -> None:
        if self._log_fn is not None:
            self._log_fn(msg)

    def resolve_account_key(
        self,
        runtime: _ResidentHarvestRuntime,
        probe_frame: Frame | None,
    ) -> str | None:
        if not is_multi_account_stats_enabled(self._root):
            self.last_known_account_key = None
            self.account_resolver.reset()
            return None
        if probe_frame is None:
            return self.account_resolver.confirmed_key
        raw_key = detect_account_key(runtime, frame=probe_frame, root=self.account_resolver.root)
        detected = self.account_resolver.resolve(raw_key)
        if detected is not None:
            self.last_known_account_key = detected
        return detected

    def _ensure_fishing_tracker(
        self,
        detected_key: str | None,
        *,
        include_current_reel_in_next: bool = False,
        current_used_background: bool = False,
    ) -> FishingSessionTracker:
        multi_enabled = is_multi_account_stats_enabled(self._root)
        if not multi_enabled:
            detected_key = None
            self.last_known_account_key = None
            eff_key = "default"
        else:
            if detected_key is not None:
                self.last_known_account_key = detected_key
            eff_key = detected_key or self.last_known_account_key or "default"
        cur_day = server_day_key()
        if self.fishing_tracker is not None:
            current_key = self.fishing_tracker.account_key or "default"
            if multi_enabled and detected_key is not None and current_key == "default":
                if self.fishing_tracker.bind_account_key(detected_key):
                    current_key = detected_key
            switched_to_default = (not multi_enabled) and current_key != "default"
            account_changed = switched_to_default or (
                multi_enabled and detected_key is not None and current_key != detected_key
            )
            day_changed = self.fishing_tracker.day_key != cur_day
            if account_changed or day_changed:
                prev_casts = (
                    max(0, self.session_reels - 1)
                    if include_current_reel_in_next
                    else self.session_reels
                )
                prev_bg_reels = (
                    max(0, self.bg_reels - (1 if current_used_background else 0))
                    if include_current_reel_in_next
                    else self.bg_reels
                )
                if day_changed and not account_changed:
                    stop_reason = "跨日切换"
                elif switched_to_default:
                    stop_reason = "关闭多账号统计"
                else:
                    stop_reason = "识别到账号" if current_key == "default" else "切换账号"
                self.fishing_tracker.finish(
                    status="completed",
                    stop_reason=stop_reason,
                    casts=prev_casts,
                    timeouts=self.fishing_timeouts,
                    meta={"background_reels": prev_bg_reels},
                )
                if account_changed and current_key != "default" and multi_enabled:
                    self._log("检测到游戏账号切换，已自动拆分常驻渔获统计场次。")
                self.fishing_tracker = None
                self.session_reels = 1 if include_current_reel_in_next else 0
                self.fishing_timeouts = 0
                self.bg_reels = (
                    1 if (include_current_reel_in_next and current_used_background) else 0
                )
        if self.fishing_tracker is None:
            self.fishing_tracker = FishingSessionTracker(
                "assist",
                record_harvest=True,
                root=self._root,
                account_key=eff_key,
            )
        return self.fishing_tracker

    def _ensure_harvest_tracker(
        self,
        kind: str,
        detected_key: str | None,
    ) -> HarvestSessionTracker:
        multi_enabled = is_multi_account_stats_enabled(self._root)
        if not multi_enabled:
            detected_key = None
            self.last_known_account_key = None
            eff_key = "default"
        else:
            if detected_key is not None:
                self.last_known_account_key = detected_key
            eff_key = detected_key or self.last_known_account_key or "default"
        cur_day = server_day_key()
        tracker = self.shore_tracker if kind == "shore" else self.insect_tracker
        if tracker is not None:
            current_key = tracker.account_key or "default"
            if multi_enabled and detected_key is not None and current_key == "default":
                if tracker.bind_account_key(detected_key):
                    current_key = detected_key
            switched_to_default = (not multi_enabled) and current_key != "default"
            account_changed = switched_to_default or (
                multi_enabled and detected_key is not None and current_key != detected_key
            )
            day_changed = tracker.day_key != cur_day
            if account_changed or day_changed:
                if day_changed and not account_changed:
                    stop_reason = "跨日切换"
                elif switched_to_default:
                    stop_reason = "关闭多账号统计"
                else:
                    stop_reason = "识别到账号" if current_key == "default" else "切换账号"
                tracker.finish(status="completed", stop_reason=stop_reason)
                tracker = None
        if tracker is None:
            tracker = HarvestSessionTracker(
                "shore" if kind == "shore" else "insect",
                root=self._root,
                account_key=eff_key,
            )
        if kind == "shore":
            self.shore_tracker = tracker
        else:
            self.insect_tracker = tracker
        return tracker

    def record_assist_fishing_reel(self, *, used_background: bool) -> None:
        self.session_reels += 1
        if used_background:
            self.bg_reels += 1

    def _flush_fishing_progress(self, *, force: bool = False) -> None:
        tracker = self.fishing_tracker
        if tracker is None:
            return
        tracker.sync(
            casts=self.session_reels,
            timeouts=self.fishing_timeouts,
            meta={"background_reels": self.bg_reels},
        )
        tracker.flush(force=force)

    def record_assist_fishing_catch(
        self,
        runtime: _ResidentHarvestRuntime,
        *,
        probe_frame: Frame | None,
        caught_name: str | None,
        rarity: str | None,
        is_radiant: bool,
        is_new: bool,
        red_events: int,
        used_background: bool,
        now: float,
    ) -> None:
        detected_key = self.resolve_account_key(runtime, probe_frame)
        tracker = self._ensure_fishing_tracker(
            detected_key,
            include_current_reel_in_next=True,
            current_used_background=used_background,
        )
        tracker.record_catch(
            caught_name,
            rarity=rarity,
            is_radiant=is_radiant,
            is_new=is_new,
            red_pauses=red_events,
            casts=self.session_reels,
            timeouts=self.fishing_timeouts,
            meta={"background_reels": self.bg_reels},
        )
        if self.watcher is not None:
            self.watcher.suppress_fish(caught_name, now)

    def record_assist_fishing_uncaught_reel(
        self,
        runtime: _ResidentHarvestRuntime,
        *,
        probe_frame: Frame | None,
        used_background: bool,
        timed_out: bool,
    ) -> None:
        detected_key = self.resolve_account_key(runtime, probe_frame)
        self._ensure_fishing_tracker(
            detected_key,
            include_current_reel_in_next=True,
            current_used_background=used_background,
        )
        if timed_out:
            self.fishing_timeouts += 1
        self._flush_fishing_progress(force=True)

    def _apply_observation(
        self,
        runtime: _ResidentHarvestRuntime,
        obs: CreatureCatchObservation,
        probe_frame: Frame | None,
        *,
        mode: str = "record",
    ) -> None:
        detected_key = self.resolve_account_key(runtime, probe_frame)
        if obs.kind == "fish":
            tracker = self._ensure_fishing_tracker(detected_key)
            if mode == "upgrade":
                tracker.upgrade_recent_catch(
                    obs.name,
                    is_radiant=obs.is_radiant,
                    is_new=obs.is_new,
                )
            else:
                tracker.record_catch(
                    obs.name,
                    rarity=obs.rarity,
                    is_radiant=obs.is_radiant,
                    is_new=obs.is_new,
                    casts=self.session_reels,
                    timeouts=self.fishing_timeouts,
                    meta={"background_reels": self.bg_reels},
                )
            tag = "【焕彩】" if obs.is_radiant else ("【新图鉴】" if obs.is_new else "")
            action_label = "补充记录" if mode == "upgrade" else "记录渔获"
            self._log(f"常驻收获统计{action_label}：{obs.name}{tag}。")
            return

        h_tracker = self._ensure_harvest_tracker(obs.kind, detected_key)
        kind_label = "赶海" if obs.kind == "shore" else "捕虫"
        if mode == "upgrade":
            h_tracker.upgrade_recent_catch(
                obs.name,
                is_radiant=obs.is_radiant,
                is_new=obs.is_new,
            )
        else:
            h_tracker.record_catch(
                obs.name,
                rarity=obs.rarity,
                is_radiant=obs.is_radiant,
                is_new=obs.is_new,
            )
            if obs.kind == "shore":
                self.shore_catches += 1
            else:
                self.insect_catches += 1
        tag = "【焕彩】" if obs.is_radiant else ("【新图鉴】" if obs.is_new else "")
        action_label = "补充记录" if mode == "upgrade" else f"记录{kind_label}"
        self._log(f"常驻收获统计{action_label}：{obs.name}{tag}。")

    def observe_toast(
        self,
        runtime: _ResidentHarvestRuntime,
        frame: Frame,
        now: float,
    ) -> bool:
        if self.watcher is None:
            return False
        acted = False
        try:
            for obs in self.watcher.observe_toast(runtime, frame, now):
                self._apply_observation(runtime, obs, frame, mode="record")
                acted = True
        except Exception:
            pass
        return acted

    def observe_dialogue(
        self,
        runtime: _ResidentHarvestRuntime,
        probe_frame: Frame,
        now: float,
        *,
        dialogue_sig: Any = None,
        sig_changed: bool = True,
    ) -> None:
        if self.watcher is None:
            return
        try:
            event = self.watcher.observe_dialogue(
                runtime,
                probe_frame,
                now,
                dialogue_sig=dialogue_sig,
                sig_changed=sig_changed,
            )
            if event is not None:
                self._apply_observation(runtime, event.observation, probe_frame, mode=event.mode)
        except Exception:
            pass

    def reset_dialogue_sig(self) -> None:
        if self.watcher is not None:
            self.watcher.reset_dialogue_sig()

    def finish_all(self) -> None:
        if self.fishing_tracker is not None:
            try:
                self.fishing_tracker.finish(
                    status="completed",
                    casts=self.session_reels,
                    timeouts=self.fishing_timeouts,
                    meta={"background_reels": self.bg_reels},
                )
            except Exception:
                pass
        if self.shore_tracker is not None:
            try:
                self.shore_tracker.finish(status="completed")
            except Exception:
                pass
        if self.insect_tracker is not None:
            try:
                self.insect_tracker.finish(status="completed")
            except Exception:
                pass
