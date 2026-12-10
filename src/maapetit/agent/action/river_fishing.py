"""Inland River & Lake Shoreline Patrol Auto-Fishing (`maapetit.river_fishing`).

Extends `MaaPetit`'s coastal & bazaar fishing engines to **inland freshwater rivers,
streams, lowland ponds, and alpine lakes** on the player's home planet:

1. **`M`-Map Inland Water Auto-Approach**:
   - If no inland water is visible at start, opens `M` map (`analyze_map_semantics`),
     extracts interior blue water bodies (`touches_border=False`), and navigates
     automatically to the nearest riverbank point!
2. **Closed-Loop Riverbank Contour Patrol**:
   - Locks top-down camera pitch (`push_top_down_pitch`), equips the fishing rod, and
     walks parallel to the river shoreline (`water_side = "left" | "right"`) while
     auto-vaulting 1-tier steps (`has_jump_prompt`) and executing smooth `180°` S-curve
     turnarounds at waterfalls, cliffs, or bridges.
3. **Fish Spotting, Aim/Cast & Red-Line Tension Reel**:
   - Combines `fish_det.onnx` with freshwater contrast/gold-glint detection inside
     `segment_inland_freshwater`;
   - Hands off to `aim_and_cast_reticle` -> `FishingVision.detect_bite` -> `run_reel_loop`
     (with red-line tension release), `FoodVision` `[Z]` auto-eat, and `FishingSessionTracker`.
"""
from __future__ import annotations

from collections import Counter
import math
import time as wall_time
from typing import Any

import numpy as np
from maa.custom_action import CustomAction

from maapetit.agent.action.island_forage import _wait_until_0600_if_requested
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.coastal_vision import (
    CoastalAdaptiveTracker,
    CoastalVision,
    FishShadow,
    aim_and_cast_reticle,
    detect_runtime_reticle,
    normalize_fish_target_quality,
)
from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_stats import FishingSessionTracker
from maapetit.agent.fishing_vision import (
    FishingVision,
    dismiss_fishing_blocking_popup,
    ensure_fishing_rod_equipped,
    finish_catch_dialogue,
    format_harvest_summary,
    inspect_catch_toast_rarity,
    make_pre_eat_ready_fn,
    retract_if_line_still_active,
    run_reel_loop,
)
from maapetit.agent.food_vision import FoodVision, perform_safe_eat
from maapetit.agent.island_map import (
    IslandMemoryStore,
    IslandNavigator,
    VK_S,
    VK_W,
    ground_motion_mad,
)
from maapetit.agent.jump_vision import has_jump_prompt
from maapetit.agent.navigation.controller import ForegroundInput, relative_camera
from maapetit.agent.navigation.map_return import YAW_PX_PER_DEG
from maapetit.agent.navigation.smooth_turn import SmoothTurnConfig, SmoothTurnServo
from maapetit.agent.registration import agent_action
from maapetit.agent.river_bug_vision import (
    RIVER_RED_LINE_ROI,
    analyze_riverbank_contour,
    detect_river_fish,
    segment_inland_freshwater,
)
from maapetit.agent.task_control import TaskStopped


class RiverFishingPatrol:
    def __init__(self, runtime: Runtime, adapter: ForegroundInput, memory: IslandMemoryStore, params: dict[str, Any]):
        self.runtime = runtime
        self.adapter = adapter
        self.memory = memory
        self.nav = IslandNavigator(runtime=runtime, adapter=adapter, memory=memory)

        self.max_catches = max(0, int(params.get("max_catches") or 0))
        self.max_duration_minutes = max(0, int(params.get("max_duration_minutes") or 0))
        self.bite_timeout = max(8.0, float(params.get("bite_timeout", 18.0) or 18.0))
        self.reel_timeout = max(20.0, float(params.get("reel_timeout", 45.0) or 45.0))
        self.target_quality = normalize_fish_target_quality(params.get("target_quality", "all"))
        self.auto_eat = bool(params.get("auto_eat", True))
        self.record_harvest = bool(params.get("record_harvest", True))
        self.river_offset_px = float(params.get("river_offset_px", 175.0) or 175.0)

        self.fishing_vision = FishingVision()
        self.coastal_vision = CoastalVision()
        self.adaptive_tracker = CoastalAdaptiveTracker()
        self.food_vision = FoodVision() if self.auto_eat else None
        self.dialogue = DialogueDetector()
        self.stats = FishingSessionTracker("river_patrol", record_harvest=self.record_harvest)

        self.water_side: str | None = None
        self.catches = 0
        self.casts = 0
        self.timeouts = 0
        self.harvest_counts: Counter[str] = Counter()
        self.started_at = wall_time.monotonic()
        self._fish_cooldown_until = 0.0

    def limits_reached(self) -> bool:
        if self.max_catches > 0 and self.catches >= self.max_catches:
            self.runtime.log(f"内陆河湖巡逻已钓满设定条数（{self.catches}/{self.max_catches} 条）！")
            return True
        if self.max_duration_minutes > 0 and (wall_time.monotonic() - self.started_at) / 60.0 >= self.max_duration_minutes:
            self.runtime.log(f"内陆河湖巡逻已达设定时长（{self.max_duration_minutes} 分钟）！")
            return True
        return False

    def maybe_eat(self, frame: np.ndarray | None) -> bool:
        if self.food_vision is None or frame is None:
            return False
        if not self.food_vision.inspect(frame).should_eat:
            return False
        return bool(
            perform_safe_eat(
                self.runtime,
                self.food_vision,
                frame=frame,
                ready_fn=make_pre_eat_ready_fn(self.fishing_vision, self.dialogue),
            )
        )

    def navigate_to_nearest_riverbank_via_map(self) -> bool:
        """Use `M`-map semantic inland-water detection to walk straight to the nearest river/lake."""
        frame = self.runtime.capture()
        wm = segment_inland_freshwater(frame)
        st = analyze_riverbank_contour(wm, preferred_side=self.water_side, desired_offset_px=self.river_offset_px)
        if st.water_visible:
            self.water_side = st.water_side
            return True

        self.runtime.log("当前视野未发现河湖水面，正在打开 M 大地图自动寻找最近的内陆河流/湖泊……")
        if not self.nav.refresh_from_map(force_open=True) or not self.nav.riverbank_world_pts:
            self.runtime.log("M 地图当前视口未检出内陆蓝色河湖（请站在内陆河流/湖泊附近启动，或地图已由外海占据）。")
            return False

        px, py = self.nav.pose.x, self.nav.pose.y
        nearest_bank = min(self.nav.riverbank_world_pts, key=lambda pt: math.hypot(pt[0] - px, pt[1] - py))
        self.runtime.log(f"已在 M 地图定位最近河岸点 ({nearest_bank[0]:.0f}, {nearest_bank[1]:.0f})，正在前往河边……")

        for _ in range(10):
            if self.runtime.stopped:
                return False
            cur = self.runtime.capture()
            st = analyze_riverbank_contour(segment_inland_freshwater(cur), desired_offset_px=self.river_offset_px)
            if st.water_visible and st.water_ratio >= 0.04:
                self.water_side = st.water_side
                self.runtime.log(f"已抵达河湖岸边（水体位于画面{'左侧' if st.water_side == 'left' else '右侧'}），开始巡河钓鱼！")
                return True
            res = self.nav.step_toward(nearest_bank, max_walk_s=2.8, sprint=True)
            if res == "cliff_blocked":
                self.nav.turn_relative(70.0)
            elif res == "arrived":
                break

        # 360° arrival scan to orient camera parallel to the water
        for _ in range(8):
            if self.runtime.stopped:
                return False
            cur = self.runtime.capture()
            st = analyze_riverbank_contour(segment_inland_freshwater(cur), desired_offset_px=self.river_offset_px)
            if st.water_visible:
                self.water_side = st.water_side
                return True
            self.nav.turn_relative(45.0)
        return False

    def smooth_u_turn(self) -> None:
        """Back off slightly from cliff/waterfall/bridge dead-end and turn 180° flipping `water_side`."""
        s_held = False
        try:
            if self.adapter.controller.post_key_down(VK_S).wait().succeeded:
                self.adapter.held.add(VK_S)
                s_held = True
            self.runtime.sleep(0.42)
        finally:
            if s_held:
                self.adapter.release_key(VK_S)

        turn_dir = 1 if self.water_side == "left" else -1  # Turn inland away from water!
        total_dx = int(round(180.0 * YAW_PX_PER_DEG))
        servo = SmoothTurnServo(SmoothTurnConfig(total_dx=total_dx, duration_s=0.68))
        t0 = wall_time.monotonic()
        while not self.runtime.stopped:
            dx, done = servo.step(wall_time.monotonic() - t0)
            if dx != 0:
                relative_camera(self.runtime.controller, turn_dir * int(dx), 0)
            if done:
                break
            self.runtime.sleep(0.016)
        self.nav.pose.heading_deg = (self.nav.pose.heading_deg + turn_dir * 180.0) % 360.0
        self.water_side = "right" if self.water_side == "left" else "left"
        self.nav.push_top_down_pitch()

    def fish_once(self, target: FishShadow, side: str) -> bool:
        """Aim, cast, wait for bite, reel with red-line control, and record catch."""
        frame = self.runtime.capture()
        self.maybe_eat(frame)
        if not ensure_fishing_rod_equipped(self.runtime, self.adapter, self.fishing_vision, frame=frame):
            return False

        # Cancel onto land (opposite of `side`) if target swims out of range.
        cancel_dir = "right" if side == "left" else "left"
        aim_res = aim_and_cast_reticle(
            self.runtime,
            self.adapter,
            self.coastal_vision,
            self.fishing_vision,
            mode="strict",
            initial_target=target,
            ocean_side=side,
            target_quality=self.target_quality,
            fish_detector=lambda img: detect_river_fish(
                img, target_quality=self.target_quality, tracker=self.adaptive_tracker
            ),
            cancel_direction=cancel_dir,
            tracker=self.adaptive_tracker,
        )
        if not aim_res.cast:
            self._fish_cooldown_until = wall_time.monotonic() + 1.4
            return False

        self.casts += 1
        self.runtime.log(
            f"已向河湖鱼影抛竿（第 {self.casts} 竿{' · 金边稀有鱼影' if target.is_gold else ''}），等待咬钩……"
        )

        # Wait for bite icon (`FishingVision.detect_bite`)
        bite_hit = None
        t_cast = wall_time.monotonic()
        while not self.runtime.stopped and (wall_time.monotonic() - t_cast) < self.bite_timeout:
            cur = self.runtime.capture()
            if cur is not None:
                bite_hit = self.fishing_vision.detect_bite(cur)
                if bite_hit is not None:
                    break
            self.runtime.sleep(0.05)

        if bite_hit is None:
            self.timeouts += 1
            retract_if_line_still_active(self.runtime, self.adapter, self.fishing_vision)
            self._fish_cooldown_until = wall_time.monotonic() + 1.5
            return False

        def _detect_dlg(img):
            if not self.dialogue.ready or img is None:
                return None
            return self.dialogue.detect(img, include_waiting=True)

        reel_res = run_reel_loop(
            self.adapter,
            self.fishing_vision,
            capture_frame=self.runtime.capture,
            sleep_fn=self.runtime.sleep,
            is_stopped=lambda: self.runtime.stopped,
            now_fn=wall_time.monotonic,
            detect_dialogue=_detect_dlg,
            detect_reticle=lambda img: detect_runtime_reticle(self.coastal_vision, img),
            reel_timeout=self.reel_timeout,
            allow_background=False,
            red_line_bounds=RIVER_RED_LINE_ROI,
        )

        if reel_res.outcome in ("caught", "new_catch"):
            self.catches += 1
            rarity, _ = inspect_catch_toast_rarity(reel_res.catch_toast_frames)
            ocr_res = finish_catch_dialogue(
                self.runtime,
                self.fishing_vision,
                _detect_dlg,
                dialogue_frame=reel_res.dialogue_frame,
                toast_frames=reel_res.catch_toast_frames,
                harvest_counts=self.harvest_counts if self.record_harvest else None,
            )
            self.stats.record_catch(
                ocr_res.name,
                rarity=rarity,
                is_radiant=ocr_res.is_radiant,
                is_new=(reel_res.outcome == "new_catch"),
                red_pauses=reel_res.red_events,
                casts=self.casts,
                timeouts=self.timeouts,
            )
            rad_tag = "【焕彩】" if ocr_res.is_radiant else ""
            fish_label = f"「{ocr_res.name}」{rad_tag}" if ocr_res.name else f"河鱼{rad_tag}"
            self.runtime.log(
                f"成功钓起 {fish_label}（累计 {self.catches} 条，红线泄力 {reel_res.red_events} 次）！"
            )
            self.nav.push_top_down_pitch()
            return True

        retract_if_line_still_active(self.runtime, self.adapter, self.fishing_vision)
        self.nav.push_top_down_pitch()
        return False

    def run(self) -> bool:
        self.nav.push_top_down_pitch()
        init_frame = self.runtime.capture()
        self.maybe_eat(init_frame)
        ensure_fishing_rod_equipped(self.runtime, self.adapter, self.fishing_vision, frame=init_frame)

        if not self.navigate_to_nearest_riverbank_via_map():
            return False

        jump_bind = self.runtime.game_keys.get("jump")
        jump_vk = int(jump_bind.code) if getattr(jump_bind, "kind", "key") == "key" else 0x20

        prev_frame = self.runtime.capture()
        stall_streak = 0
        lost_water_streak = 0
        w_held = False

        try:
            while not self.runtime.stopped and not self.limits_reached():
                cur = self.runtime.capture()
                if cur is None:
                    break

                if self.fishing_vision.tool_tab_ready and not self.fishing_vision.is_tool_visible(cur):
                    dismiss_fishing_blocking_popup(self.runtime, cur)
                    cur = self.runtime.capture()

                wm = segment_inland_freshwater(cur)
                state = analyze_riverbank_contour(
                    wm, preferred_side=self.water_side, desired_offset_px=self.river_offset_px
                )
                self.water_side = state.water_side

                # Check castable fish shadows inside `wm`!
                if state.water_visible and wall_time.monotonic() >= self._fish_cooldown_until:
                    fishes = detect_river_fish(
                        cur,
                        water_mask=wm,
                        target_quality=self.target_quality,
                        tracker=self.adaptive_tracker,
                    )
                    castable = [f for f in fishes if 125.0 <= f.cy <= 515.0 and f.dist_to_player <= 390.0]
                    if castable:
                        if w_held:
                            self.adapter.release_key(VK_W)
                            w_held = False
                        self.runtime.sleep(0.14)
                        self.fish_once(castable[0], state.water_side)
                        prev_frame = self.runtime.capture()
                        stall_streak = 0
                        continue

                # If water disappeared for several ticks, re-orient toward the river or use M-map recovery!
                if not state.water_visible:
                    lost_water_streak += 1
                    if w_held:
                        self.adapter.release_key(VK_W)
                        w_held = False
                    if lost_water_streak >= 4:
                        if not self.navigate_to_nearest_riverbank_via_map():
                            self.smooth_u_turn()
                        lost_water_streak = 0
                        continue
                    turn_back = -35.0 if self.water_side == "left" else 35.0
                    self.nav.turn_relative(turn_back)
                    continue
                lost_water_streak = 0

                # Proportional camera steering to stay parallel to the riverbank contour!
                cam_dx = int(round(max(-155.0, min(155.0, state.steering_error_px * 0.62))))
                if abs(cam_dx) >= 10:
                    relative_camera(self.runtime.controller, cam_dx, 0)
                    self.nav.pose.heading_deg = (self.nav.pose.heading_deg + cam_dx / YAW_PX_PER_DEG) % 360.0

                if not w_held:
                    if self.adapter.controller.post_key_down(VK_W).wait().succeeded:
                        self.adapter.held.add(VK_W)
                        w_held = True

                self.runtime.sleep(0.18)
                nxt = self.runtime.capture()
                if nxt is None:
                    break
                if has_jump_prompt(nxt, vertical_scale=self.runtime.capture_vertical_scale):
                    self.adapter.controller.post_click_key(jump_vk).wait()
                    stall_streak = 0

                if ground_motion_mad(prev_frame, nxt) < 1.30:
                    stall_streak += 1
                    if stall_streak >= 4:
                        if w_held:
                            self.adapter.release_key(VK_W)
                            w_held = False
                        self.runtime.log("到达瀑布/高崖/桥头尽头，执行平滑掉头继续沿河巡逻……", detail=True)
                        self.smooth_u_turn()
                        stall_streak = 0
                else:
                    stall_streak = 0
                prev_frame = nxt
        except TaskStopped:
            raise
        finally:
            if w_held:
                self.adapter.release_key(VK_W)
            summary = format_harvest_summary(self.harvest_counts) if self.harvest_counts else f"共 {self.catches} 条"
            self.stats.finish(status="completed", casts=self.casts, timeouts=self.timeouts)
            self.runtime.log(f"内陆河湖巡逻钓鱼结束：{summary}（共抛竿 {self.casts} 次）。", after_stop=True)
        return True


@agent_action("maapetit.river_fishing")
class RiverFishingAction(CustomAction):
    def run(self, context, argv) -> bool:
        runtime = Runtime(context)
        params = parse_custom_param(argv.custom_action_param)
        _wait_until_0600_if_requested(runtime, bool(params.get("wait_for_0600", False)))
        memory = IslandMemoryStore()
        adapter = ForegroundInput(runtime.controller, lambda: runtime.stopped, bindings=runtime.game_keys)
        try:
            return RiverFishingPatrol(runtime, adapter, memory, params).run()
        finally:
            adapter.release()
