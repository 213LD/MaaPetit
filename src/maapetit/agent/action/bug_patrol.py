"""Autonomous Stealth Bug-Catching & Flying-Meteor Patrol (`maapetit.bug_patrol`).

Workflow:
1. Equips `捕虫网` (`bug_net`) via `ToolWheelTracker` and patrols grass/flower/riverside
   grid cells (or a recorded route) at calm walk speed (never sprinting, so shy butterflies,
   orchid mantises, and dragonflies are not startled from afar).
2. Continuously monitors `BugNetVision` (`bug_catch_icon.png`) for instant catches on
   nearby ground beetles and flying meteors (`飞流星`).
3. Periodically pauses `0.18s` to detect fluttering/crawling bug motion (`detect_bug_or_meteor_target`):
   when spotted, holds Left Mouse Button (`LMB`) to enter stealth sneak approach, steers
   toward the target with `WASD`, and releases/clicks `LMB` the instant the yellow catch
   icon pops up!
"""
from __future__ import annotations

import math
import time as wall_time
from typing import Any

import numpy as np
from maa.custom_action import CustomAction

from maapetit.agent.action.island_forage import _wait_until_0600_if_requested
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_vision import FishingVision, dismiss_fishing_blocking_popup
from maapetit.agent.food_vision import FoodVision, perform_safe_eat
from maapetit.agent.island_map import (
    CELL_SIZE_MAP_PX,
    IslandMemoryStore,
    IslandNavigator,
    VK_W,
    cell_to_world_center,
    select_next_boustrophedon_cell,
    world_to_cell,
)
from maapetit.agent.navigation.controller import ForegroundInput, relative_camera
from maapetit.agent.navigation.map_return import YAW_PX_PER_DEG
from maapetit.agent.registration import agent_action
from maapetit.agent.river_bug_vision import BugMotionTarget, detect_bug_or_meteor_target
from maapetit.agent.tongs_vision import BugNetVision, extract_yellow_catch_candidates
from maapetit.agent.tool_wheel import ToolWheelTracker


class BugPatrolRunner:
    def __init__(self, runtime: Runtime, adapter: ForegroundInput, memory: IslandMemoryStore, params: dict[str, Any]):
        self.runtime = runtime
        self.adapter = adapter
        self.memory = memory
        self.nav = IslandNavigator(runtime=runtime, adapter=adapter, memory=memory)

        self.patrol_mode = str(params.get("patrol_mode") or "auto_map").strip()
        self.route_name = str(params.get("route_name") or "default").strip() or "default"
        self.auto_eat = bool(params.get("auto_eat", True))
        self.max_catches = max(0, int(params.get("max_catches") or 0))
        self.max_duration_minutes = max(0, int(params.get("max_duration_minutes") or 0))

        self.fishing_vision = FishingVision()
        self.tool_wheel = ToolWheelTracker(self.fishing_vision)
        self.bug_vision = BugNetVision()
        self.food_vision = FoodVision() if self.auto_eat else None
        self.dialogue = DialogueDetector()

        self.catches = 0
        self.started_at = wall_time.monotonic()
        self._last_map_sync = 0.0

    def limits_reached(self) -> bool:
        if self.max_catches > 0 and self.catches >= self.max_catches:
            self.runtime.log(f"已抓满设定捕虫数量（{self.catches}/{self.max_catches}），捕虫巡逻完成！")
            return True
        if self.max_duration_minutes > 0 and (wall_time.monotonic() - self.started_at) / 60.0 >= self.max_duration_minutes:
            self.runtime.log(f"已达到设定捕虫时长（{self.max_duration_minutes} 分钟），捕虫巡逻完成！")
            return True
        return False

    def maybe_eat(self, frame: np.ndarray | None) -> None:
        if self.food_vision is None or frame is None:
            return
        if self.food_vision.inspect(frame).should_eat:
            perform_safe_eat(self.runtime, self.food_vision, frame=frame)

    def clear_catch_popups(self, frame: np.ndarray | None) -> None:
        if frame is None:
            return
        for _ in range(4):
            if self.runtime.stopped:
                return
            if self.dialogue.ready:
                hit = self.dialogue.detect(frame, include_waiting=False)
                if hit is not None and hit.kind in ("teardrop", "typing"):
                    self.runtime.press_key("skip", post_delay=0.28)
                    frame = self.runtime.capture()
                    continue
            if self.fishing_vision.tool_tab_ready and not self.fishing_vision.is_tool_visible(frame):
                cleared, frame = dismiss_fishing_blocking_popup(self.runtime, frame)
                if cleared:
                    continue
            break

    def try_instant_yellow_catch(self, frame: np.ndarray | None) -> bool:
        if frame is None:
            return False
        cands = extract_yellow_catch_candidates(frame)
        if not cands or self.bug_vision.detect(frame, candidates=cands) is None:
            return False
        self.maybe_eat(frame)
        if self.adapter.click_mouse(0, seconds=0.055):
            self.catches += 1
            self.runtime.log(f"挥网命中目标（累计捕获 {self.catches} 次）！")
            self.runtime.sleep(0.60)
            self.clear_catch_popups(self.runtime.capture())
            return True
        return False

    def sneak_and_catch(self, target: BugMotionTarget) -> bool:
        """Hold `LMB` to stealth-walk toward `target` and release/swing as soon as yellow prompt appears."""
        err_x = target.cx - 640.0
        if abs(err_x) > 30.0:
            self.nav.turn_relative(err_x * 0.05)

        if target.is_meteor:
            # Flying meteors do not startle; walk right underneath and swing!
            self.runtime.log("发现低空闪亮飞流星，正在靠近捕捉……", detail=True)
            w_held = False
            try:
                if self.adapter.controller.post_key_down(VK_W).wait().succeeded:
                    self.adapter.held.add(VK_W)
                    w_held = True
                t0 = wall_time.monotonic()
                while not self.runtime.stopped and (wall_time.monotonic() - t0) < 2.2:
                    self.runtime.sleep(0.12)
                    cur = self.runtime.capture()
                    if self.try_instant_yellow_catch(cur):
                        return True
            finally:
                if w_held:
                    self.adapter.release_key(VK_W)
            return self.try_instant_yellow_catch(self.runtime.capture())

        # Shy insect stealth approach: hold LMB + tap W gently until yellow bug-catch teardrop lights up!
        self.maybe_eat(self.runtime.capture())
        lmb_held = False
        w_held = False
        caught = False
        try:
            self.adapter.mouse_down(0)
            lmb_held = True
            self.runtime.sleep(0.10)
            if self.adapter.controller.post_key_down(VK_W).wait().succeeded:
                self.adapter.held.add(VK_W)
                w_held = True

            t0 = wall_time.monotonic()
            while not self.runtime.stopped and (wall_time.monotonic() - t0) < 2.6:
                self.runtime.sleep(0.10)
                cur = self.runtime.capture()
                if cur is None:
                    break
                cands = extract_yellow_catch_candidates(cur)
                if cands and self.bug_vision.detect(cur, candidates=cands) is not None:
                    if w_held:
                        self.adapter.release_key(VK_W)
                        w_held = False
                    self.adapter.release_mouse(0)
                    lmb_held = False
                    caught = True
                    self.catches += 1
                    self.runtime.log(f"潜行成功网住昆虫（累计捕获 {self.catches} 次）！")
                    self.runtime.sleep(0.60)
                    self.clear_catch_popups(self.runtime.capture())
                    break
        finally:
            if w_held:
                self.adapter.release_key(VK_W)
            if lmb_held:
                self.adapter.release_mouse(0)
        return caught

    def scan_stationary_for_bugs(self) -> bool:
        """Pause `0.16s` to sample two motionless frames for fluttering insects or flying meteors."""
        f1 = self.runtime.capture()
        if self.try_instant_yellow_catch(f1):
            return True
        self.runtime.sleep(0.16)
        f2 = self.runtime.capture()
        if self.try_instant_yellow_catch(f2):
            return True
        target = detect_bug_or_meteor_target(f1, f2)
        if target is not None:
            return self.sneak_and_catch(target)
        return False

    def on_walk_frame(self, frame: np.ndarray) -> str | None:
        self.clear_catch_popups(frame)
        if self.try_instant_yellow_catch(frame):
            return "interrupt"
        return None

    def run(self) -> bool:
        self.nav.push_top_down_pitch()
        localized = self.nav.refresh_from_map(force_open=True)
        self._last_map_sync = wall_time.monotonic()
        self.tool_wheel.ensure_equipped(self.runtime, self.adapter, "bug_net")

        if self.patrol_mode == "recorded_route" and (route := self.memory.get_route(self.route_name)):
            self.runtime.log(f"开始按录制路线「{self.route_name}」慢步潜行巡逻捕虫……")
            while not self.runtime.stopped and not self.limits_reached():
                for wp in route:
                    if self.runtime.stopped or self.limits_reached():
                        break
                    self.tool_wheel.ensure_equipped(self.runtime, self.adapter, "bug_net")
                    self.scan_stationary_for_bugs()
                    self.nav.step_toward((wp.x, wp.y), max_walk_s=2.4, sprint=False, on_frame=self.on_walk_frame)
                    self.scan_stationary_for_bugs()
            return True

        visited_sweep: set[tuple[int, int]] = set()
        self.runtime.log("开始全岛慢步潜行巡逻捕虫（含飞流星检测，不开启冲刺防惊虫）……")
        idle_turns = 0
        while not self.runtime.stopped and not self.limits_reached():
            if localized and (wall_time.monotonic() - self._last_map_sync) >= 28.0:
                self.nav.refresh_from_map(force_open=False)
                self._last_map_sync = wall_time.monotonic()

            self.tool_wheel.ensure_equipped(self.runtime, self.adapter, "bug_net")
            self.scan_stationary_for_bugs()

            curr_cell = world_to_cell(self.nav.pose.x, self.nav.pose.y)
            visited_sweep.add(curr_cell)
            plan = select_next_boustrophedon_cell(
                curr_cell, self.nav.walkable_cells, visited_sweep, self.memory.cliff_edges
            )
            if plan is None:
                # Bugs respawn continuously (~60s)! Clear sweep history for seamless continuous patrol!
                if visited_sweep and len(self.nav.walkable_cells) > 2:
                    visited_sweep.clear()
                    self.runtime.log("已完成一轮全岛捕虫巡逻，昆虫已刷新，开始下一轮循环巡逻……", detail=True)
                    continue
                angle = (self.nav.pose.heading_deg + 60.0) % 360.0
                rad = math.radians(angle)
                tx = self.nav.pose.x + CELL_SIZE_MAP_PX * 1.3 * math.sin(rad)
                ty = self.nav.pose.y - CELL_SIZE_MAP_PX * 1.3 * math.cos(rad)
                self.nav.step_toward((tx, ty), max_walk_s=2.2, sprint=False, on_frame=self.on_walk_frame)
                idle_turns += 1
                continue

            _, path = plan
            for hop in path[1:3]:
                if self.runtime.stopped or self.limits_reached():
                    break
                st = self.nav.step_toward(
                    cell_to_world_center(hop[0], hop[1]),
                    max_walk_s=2.2,
                    sprint=False,
                    on_frame=self.on_walk_frame,
                )
                self.scan_stationary_for_bugs()
                if st == "cliff_blocked":
                    self.nav.turn_relative(75.0)
                    break
        return True


@agent_action("maapetit.bug_patrol")
class BugPatrolAction(CustomAction):
    def run(self, context, argv) -> bool:
        runtime = Runtime(context)
        params = parse_custom_param(argv.custom_action_param)
        _wait_until_0600_if_requested(runtime, bool(params.get("wait_for_0600", False)))
        memory = IslandMemoryStore()
        adapter = ForegroundInput(runtime.controller, lambda: runtime.stopped, bindings=runtime.game_keys)
        try:
            return BugPatrolRunner(runtime, adapter, memory, params).run()
        finally:
            adapter.release()
