"""Autonomous Island Foraging, Tree-Chopping (3-Hit + Orbit Loot), Weeding & Route Tools.

Registered actions:
- `maapetit.island_forage`: Full-island or recorded-route patrol that chops unchopped trees
  (verifying 1st-hit drop, capping strictly at 3 swings, and orbiting the trunk while
  holding `[F]` to vacuum all wood/sap/fruit), pulls weeds, optionally picks wildflowers
  (respecting Flowerbed Geofence Exclusion Zones + rare hybrid flower OCR blacklist),
  and optionally catches bugs along the way — with NO forced duration limit by default
  and automatic `06:00` daily memory rollover.
- `maapetit.record_island_route`: Interactive route recorder (walk your preferred loop once,
  click Stop to save).
- `maapetit.manage_island_memory`: One-click helper to mark the player's current position as
  a Flowerbed No-Pick Protection Zone, clear protection zones, or reset today's cleared
  memory for a fresh full-island re-sweep.
"""
from __future__ import annotations

import math
import random
import time as wall_time
from typing import Any

import numpy as np
from maa.custom_action import CustomAction

from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.daily.clock import server_day_key, server_now
from maapetit.agent.daily.exploration import DialogueDetector, PickupDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_vision import FishingVision, dismiss_fishing_blocking_popup
from maapetit.agent.food_vision import FoodVision, perform_safe_eat
from maapetit.agent.foraging_vision import (
    TreeCandidate,
    contains_rare_flower_keyword,
    detect_swing_drop_activity,
    detect_tree_trunks,
    estimate_target_world_xy,
    has_colorful_flower_at_feet,
)
from maapetit.agent.island_map import (
    CELL_SIZE_MAP_PX,
    IslandMemoryStore,
    IslandNavigator,
    VK_A,
    VK_D,
    VK_S,
    VK_W,
    cell_to_world_center,
    ground_motion_mad,
    record_manual_route_loop,
    select_next_boustrophedon_cell,
    world_to_cell,
)
from maapetit.agent.navigation.controller import ForegroundInput, relative_camera
from maapetit.agent.navigation.map_return import YAW_PX_PER_DEG
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import TaskStopped
from maapetit.agent.tongs_vision import BugNetVision, extract_yellow_catch_candidates
from maapetit.agent.tool_wheel import ToolWheelTracker


def _parse_keywords(raw: Any) -> tuple[str, ...]:
    if not raw:
        return ()
    parts = str(raw).replace("，", ",").replace("、", ",").replace(";", ",").split(",")
    return tuple(p.strip() for p in parts if p.strip())


def _wait_until_0600_if_requested(runtime: Runtime, wait_for_0600: bool) -> None:
    """Optional standby mode: wait cleanly until the next `06:00` daily reset before starting."""
    if not wait_for_0600:
        return
    start_day = server_day_key()
    now_dt = server_now()
    # If already within the first 25 minutes after 06:00, run immediately!
    if now_dt.hour == 6 and now_dt.minute < 25:
        return
    runtime.log("已开启「等待 06:00 换日自动开跑」，正在待机等待早晨 06:00 刷新……")
    while not runtime.stopped:
        if server_day_key() != start_day:
            runtime.log("已到达 06:00 换日刷新时刻，立即开始执行今日全套采集！")
            return
        runtime.sleep(1.0)


def _hold_interact_pickup(runtime: Runtime, adapter: ForegroundInput, *, hold_s: float = 0.68) -> bool:
    """Long-press `[F]` (`interact`) to batch-vacuum multiple nearby drops in one gesture."""
    bind = runtime.game_keys.get("interact")
    if getattr(bind, "kind", "key") == "mouse":
        return adapter.click_mouse(int(bind.code), seconds=min(0.8, max(0.08, hold_s)))
    vk = int(bind.code)
    down_ok = False
    try:
        if adapter.controller.post_key_down(vk).wait().succeeded:
            adapter.held.add(vk)
            down_ok = True
            runtime.sleep(hold_s)
            return True
        return runtime.press_key("interact", post_delay=0.15)
    finally:
        if down_ok:
            adapter.release_key(vk)


class ForagingCoordinator:
    """Stateful execution engine for autonomous tree chopping, weeding, flower picking & bug catching."""

    def __init__(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        memory: IslandMemoryStore,
        params: dict[str, Any],
    ):
        self.runtime = runtime
        self.adapter = adapter
        self.memory = memory
        self.nav = IslandNavigator(runtime=runtime, adapter=adapter, memory=memory)

        self.patrol_mode = str(params.get("patrol_mode") or "auto_map").strip()
        self.route_name = str(params.get("route_name") or "default").strip() or "default"
        self.enable_chop_trees = bool(params.get("chop_trees", True))
        self.enable_pull_weeds = bool(params.get("pull_weeds", True))
        self.enable_pull_flowers = bool(params.get("pull_wildflowers", False))
        self.enable_catch_bugs = bool(params.get("catch_bugs", False))
        self.protect_flowerbeds = bool(params.get("protect_flowerbeds", True))
        self.ignore_daily_memory = bool(params.get("ignore_daily_memory", False))
        self.auto_eat = bool(params.get("auto_eat", True))
        self.max_trees = max(0, int(params.get("max_trees") or 0))
        self.max_duration_minutes = max(0, int(params.get("max_duration_minutes") or 0))
        self.extra_blacklist = _parse_keywords(params.get("flower_blacklist", ""))

        self.fishing_vision = FishingVision()
        self.tool_wheel = ToolWheelTracker(self.fishing_vision)
        self.food_vision = FoodVision() if self.auto_eat else None
        self.bug_vision = BugNetVision() if self.enable_catch_bugs else None
        self.dialogue_detector = DialogueDetector()
        # Never allow `[F] 采摘` (farm crops) or snowballs during island foraging (`DEFAULT_PICKUP_EXACT_LABELS` = `("拾取",)`).
        self.pickup_detector = PickupDetector(
            blacklist=self.extra_blacklist,
        )

        self.trees_chopped = 0
        self.trees_skipped_empty = 0
        self.ground_pickups = 0
        self.bugs_caught = 0
        self.eats = 0
        self.started_at = wall_time.monotonic()
        self._last_map_sync = 0.0

    def limits_reached(self) -> bool:
        if self.max_trees > 0 and self.trees_chopped >= self.max_trees:
            self.runtime.log(f"已达到设定砍树上限（{self.trees_chopped}/{self.max_trees} 棵），任务完成。")
            return True
        if self.max_duration_minutes > 0:
            elapsed_min = (wall_time.monotonic() - self.started_at) / 60.0
            if elapsed_min >= float(self.max_duration_minutes):
                self.runtime.log(f"已达到设定巡岛时长（{self.max_duration_minutes} 分钟），任务完成。")
                return True
        return False

    def maybe_eat_if_hungry(self, frame: np.ndarray | None) -> bool:
        if self.food_vision is None or frame is None:
            return False
        st = self.food_vision.inspect(frame)
        if not st.should_eat:
            return False
        ate = perform_safe_eat(
            self.runtime,
            self.food_vision,
            frame=frame,
            ready_fn=lambda img: self.fishing_vision.is_tool_visible(img) if self.fishing_vision.tool_tab_ready else True,
        )
        if ate:
            self.eats += 1
            self.runtime.log(f"力气不足，已自动按 Z 补充便携食物（第 {self.eats} 次）。", detail=True)
        return bool(ate)

    def dismiss_unexpected_dialogue_or_popup(self, frame: np.ndarray | None) -> bool:
        """Safely close reward popups or new-encyclopedia lines without entering NPC menus."""
        if frame is None:
            return False
        if self.dialogue_detector.ready:
            hit = self.dialogue_detector.detect(frame, include_waiting=False)
            if hit is not None and hit.kind in ("teardrop", "typing"):
                self.runtime.press_key("skip", post_delay=0.22)
                return True
        if self.fishing_vision.tool_tab_ready and not self.fishing_vision.is_tool_visible(frame):
            cleared, _ = dismiss_fishing_blocking_popup(self.runtime, frame)
            return bool(cleared)
        return False

    def try_ground_pickup_safe(self, frame: np.ndarray | None, *, from_tree_drop: bool = False) -> bool:
        """Check `[F] 拾取` and collect weeds/drops while protecting crops & hybrid flowerbeds."""
        if frame is None:
            return False
        if not from_tree_drop and not self.enable_pull_weeds and not self.enable_pull_flowers:
            return False

        # Layer 1: Geofence protection around player's flowerbeds (still allows picking wood right under a chopped tree).
        if not from_tree_drop and self.protect_flowerbeds and self.memory.is_in_flowerbed_zone(self.nav.pose.x, self.nav.pose.y):
            return False

        hit = self.pickup_detector.detect(frame, runtime=self.runtime)
        if hit is None:
            return False

        # Layer 2: Rare hybrid flower keyword protection.
        if not from_tree_drop and contains_rare_flower_keyword(hit.label, self.extra_blacklist):
            return False

        # Layer 3: If user enabled `除杂草` ONLY (`pull_wildflowers=False`), skip vivid petal patches at feet!
        if not from_tree_drop and not self.enable_pull_flowers and has_colorful_flower_at_feet(frame):
            return False

        acted = _hold_interact_pickup(self.runtime, self.adapter, hold_s=0.58 if from_tree_drop else 0.32)
        if acted:
            self.ground_pickups += 1
        return acted

    def try_catch_nearby_bug(self, frame: np.ndarray | None) -> bool:
        """If a yellow bug-catch prompt appears (or while holding bug net), catch immediately."""
        if not self.enable_catch_bugs or self.bug_vision is None or frame is None:
            return False
        cands = extract_yellow_catch_candidates(frame)
        if not cands:
            return False
        hit = self.bug_vision.detect(frame, candidates=cands)
        if hit is None:
            return False
        self.maybe_eat_if_hungry(frame)
        if self.adapter.click_mouse(0, seconds=0.05):
            self.bugs_caught += 1
            self.runtime.log(f"成功捕捉昆虫（累计 {self.bugs_caught} 只）！")
            self.runtime.sleep(0.55)
            post = self.runtime.capture()
            self.dismiss_unexpected_dialogue_or_popup(post)
            return True
        return False

    def find_unchopped_tree_in_view(self, frame: np.ndarray | None) -> tuple[TreeCandidate, tuple[float, float]] | None:
        if not self.enable_chop_trees or frame is None:
            return None
        for cand in detect_tree_trunks(frame):
            wx, wy = estimate_target_world_xy(
                self.nav.pose,
                cand.cx,
                cand.bottom_y,
                walk_speed_map_px_s=self.memory.walk_speed_map_px_s,
            )
            if not self.ignore_daily_memory and self.memory.is_tree_chopped(wx, wy):
                continue
            return (cand, (wx, wy))
        return None

    def approach_and_chop_tree(self, cand: TreeCandidate, est_world_xy: tuple[float, float]) -> bool:
        """Walk up to `cand`, swing axe up to 3 times (stopping early if already depleted), and vacuum drops."""
        # 1. Center camera horizontally on the trunk.
        err_px = cand.cx - 640.0
        if abs(err_px) > 28.0:
            deg = err_px * 0.052
            self.nav.turn_relative(deg)

        # 2. Walk up until trunk hitbox stops forward motion or trunk base reaches character feet (`y >= 415`).
        if cand.bottom_y < 415.0:
            est_walk_s = min(2.4, max(0.28, (435.0 - cand.bottom_y) / 145.0))
            prev = self.runtime.capture()
            w_held = False
            try:
                if self.adapter.controller.post_key_down(VK_W).wait().succeeded:
                    self.adapter.held.add(VK_W)
                    w_held = True
                t0 = wall_time.monotonic()
                stall = 0
                while not self.runtime.stopped and (wall_time.monotonic() - t0) < est_walk_s:
                    self.runtime.sleep(0.16)
                    cur = self.runtime.capture()
                    if cur is None:
                        break
                    # Re-center gently if trunk drifted slightly off-axis
                    trunks = detect_tree_trunks(cur)
                    if trunks:
                        nearest = trunks[0]
                        if abs(nearest.cx - 640.0) > 36.0:
                            dx_cam = int(round((nearest.cx - 640.0) * 0.35))
                            relative_camera(self.runtime.controller, max(-120, min(120, dx_cam)), 0)
                            self.nav.pose.heading_deg = (self.nav.pose.heading_deg + dx_cam / YAW_PX_PER_DEG) % 360.0
                        if nearest.bottom_y >= 425.0:
                            break
                    if ground_motion_mad(prev, cur) < 1.25:
                        stall += 1
                        if stall >= 2:
                            break
                    else:
                        stall = 0
                        rad = math.radians(self.nav.pose.heading_deg)
                        step_d = self.memory.walk_speed_map_px_s * 0.16
                        self.nav.pose.x += step_d * math.sin(rad)
                        self.nav.pose.y -= step_d * math.cos(rad)
                    prev = cur
            finally:
                if w_held:
                    self.adapter.release_key(VK_W)

        # Refine final tree world coordinate right in front of the character (+9 map px ahead).
        rad = math.radians(self.nav.pose.heading_deg)
        tree_wx = round(self.nav.pose.x + 9.0 * math.sin(rad), 1)
        tree_wy = round(self.nav.pose.y - 9.0 * math.cos(rad), 1)
        if not self.ignore_daily_memory and self.memory.is_tree_chopped(tree_wx, tree_wy, radius=11.0):
            return False

        # 3. Equip `axe` (`镐斧`) and check stamina.
        cur_frame = self.runtime.capture()
        self.maybe_eat_if_hungry(cur_frame)
        if not self.tool_wheel.ensure_equipped(self.runtime, self.adapter, "axe", frame=cur_frame):
            return False

        # 4. Strictly bounded 3-hit chop loop (NEVER swings > 3 times; aborts after Swing #1 if tree is depleted!).
        got_any_drop = False
        for swing_idx in range(1, 4):
            if self.runtime.stopped:
                raise TaskStopped("任务已停止。")
            pre = self.runtime.capture()
            if self.maybe_eat_if_hungry(pre):
                self.runtime.sleep(0.35)
                pre = self.runtime.capture()

            self.adapter.click_mouse(0, seconds=0.055)
            # Humanized axe swing cadence (~0.62s ± 0.05s)
            self.runtime.sleep(0.58 + random.uniform(0.0, 0.09))
            post = self.runtime.capture()

            drop_motion = detect_swing_drop_activity(pre, post)
            has_f_pill = self.pickup_detector.detect(post, runtime=self.runtime) is not None if post is not None else False
            if drop_motion >= 0.012 or has_f_pill:
                got_any_drop = True
            elif swing_idx == 1:
                # 1st swing yielded zero shake/drop -> already chopped 3 times earlier today!
                self.trees_skipped_empty += 1
                self.memory.mark_tree_chopped(tree_wx, tree_wy)
                self.memory.save()
                self.runtime.log("当前树木今日已砍满 3 次无掉落，已记入地图记忆并换下一棵树。", detail=True)
                return False

        # 5. Mark tree chopped in daily 06:00 memory & execute U-arc micro-orbit batch pickup!
        self.memory.mark_tree_chopped(tree_wx, tree_wy)
        self.memory.mark_tree_chopped(est_world_xy[0], est_world_xy[1])
        self.trees_chopped += 1

        self.runtime.sleep(0.32)  # Let 3rd-swing wood/fruit finish landing on ground
        self._orbit_vacuum_tree_drops()
        self.memory.save()
        self.runtime.log(
            f"已完成第 {self.trees_chopped} 棵树砍伐（3 刀停手）并绕树收集掉落物（累计拾取 {self.ground_pickups} 次）。"
        )
        return got_any_drop or True

    def _orbit_vacuum_tree_drops(self) -> None:
        """Hold `[F]` at center, left-front, right-front, and center-back around the trunk base."""
        _hold_interact_pickup(self.runtime, self.adapter, hold_s=0.65)
        self.ground_pickups += 1
        sweep_steps = (
            (VK_A, 0.30),
            (VK_W, 0.22),
            (VK_D, 0.56),
            (VK_S, 0.22),
            (VK_A, 0.26),
        )
        for vk, dur in sweep_steps:
            if self.runtime.stopped:
                break
            held = False
            try:
                if self.adapter.controller.post_key_down(vk).wait().succeeded:
                    self.adapter.held.add(vk)
                    held = True
                self.runtime.sleep(dur)
            finally:
                if held:
                    self.adapter.release_key(vk)
            frame = self.runtime.capture()
            if frame is not None and self.pickup_detector.detect(frame, runtime=self.runtime) is not None:
                _hold_interact_pickup(self.runtime, self.adapter, hold_s=0.62)
                self.ground_pickups += 1

    def _prepare_patrol_tool(self) -> None:
        """Hold bug net while patrolling if `catch_bugs` is on; otherwise axe (if chopping) or bare hands."""
        if self.enable_catch_bugs:
            self.tool_wheel.ensure_equipped(self.runtime, self.adapter, "bug_net")
        elif self.enable_chop_trees:
            self.tool_wheel.ensure_equipped(self.runtime, self.adapter, "axe")

    def on_patrol_step_frame(self, frame: np.ndarray) -> str | None:
        """Real-time per-frame hook invoked every ~0.22s while walking between waypoints."""
        if self.dismiss_unexpected_dialogue_or_popup(frame):
            return None
        if self.try_catch_nearby_bug(frame):
            return None
        if self.try_ground_pickup_safe(frame, from_tree_drop=False):
            return None
        if self.enable_chop_trees and self.find_unchopped_tree_in_view(frame) is not None:
            return "interrupt"
        return None

    def clear_Immediate_surroundings(self) -> None:
        """Process all visible unchopped trees, weeds/flowers, and bugs in the current view."""
        for _ in range(4):
            if self.runtime.stopped or self.limits_reached():
                return
            frame = self.runtime.capture()
            if frame is None:
                return
            self.dismiss_unexpected_dialogue_or_popup(frame)
            self.try_catch_nearby_bug(frame)
            self.try_ground_pickup_safe(frame, from_tree_drop=False)
            tree_hit = self.find_unchopped_tree_in_view(frame)
            if tree_hit is None:
                break
            cand, est_xy = tree_hit
            self.approach_and_chop_tree(cand, est_xy)
            if self.enable_catch_bugs:
                self.tool_wheel.ensure_equipped(self.runtime, self.adapter, "bug_net")

    def run(self) -> bool:
        self.memory.ensure_current_day()
        if self.ignore_daily_memory:
            self.runtime.log("已启用「忽略今日已清理记忆」，将对全路线/全岛重新巡扫。")

        self.nav.push_top_down_pitch()
        localized = self.nav.refresh_from_map(force_open=True)
        self._last_map_sync = wall_time.monotonic()
        self._prepare_patrol_tool()

        if self.patrol_mode == "recorded_route":
            return self._run_recorded_route(localized)
        return self._run_auto_map_exploration(localized)

    def _run_recorded_route(self, localized: bool) -> bool:
        route = self.memory.get_route(self.route_name)
        if not route:
            self.runtime.log(
                f"尚未找到已保存的录制路线「{self.route_name}」，自动切换为 M 大地图记忆拓荒模式！"
            )
            return self._run_auto_map_exploration(localized)

        self.runtime.log(f"开始按已录制路线「{self.route_name}」（共 {len(route)} 个航点）执行自主采集……")
        for idx, wp in enumerate(route, 1):
            if self.runtime.stopped or self.limits_reached():
                break
            self.memory.ensure_current_day()
            if localized and (wall_time.monotonic() - self._last_map_sync) >= 26.0:
                self.nav.refresh_from_map(force_open=False)
                self._last_map_sync = wall_time.monotonic()

            for _sub in range(6):
                if self.runtime.stopped or self.limits_reached():
                    break
                self.clear_Immediate_surroundings()
                status = self.nav.step_toward(
                    (wp.x, wp.y),
                    max_walk_s=max(1.5, wp.walk_sec),
                    sprint=not self.enable_catch_bugs,
                    on_frame=self.on_patrol_step_frame,
                )
                if status == "interrupted":
                    self.clear_Immediate_surroundings()
                    continue
                if status in ("arrived", "cliff_blocked"):
                    break
            self.runtime.log(f"已完成路线航点 {idx}/{len(route)}（已砍树 {self.trees_chopped} 棵，拾取 {self.ground_pickups} 次）。", detail=True)

        self.memory.save()
        self.runtime.log(
            f"录制路线巡扫完成：共砍树 {self.trees_chopped} 棵、除草/拾取 {self.ground_pickups} 次、捕虫 {self.bugs_caught} 只。"
        )
        return True

    def _run_auto_map_exploration(self, localized: bool) -> bool:
        visited_local: set[tuple[int, int]] = set() if self.ignore_daily_memory else set(self.memory.visited_cells)
        self.runtime.log(
            f"启动 M 大地图记忆巡岛（可通行区块 {len(self.nav.walkable_cells)} 格，今日已记录 {len(visited_local)} 格，"
            f"花圃保护禁区 {len(self.memory.flowerbed_zones)} 处）……"
        )

        idle_rotations = 0
        steps_run = 0
        while not self.runtime.stopped and not self.limits_reached():
            steps_run += 1
            if self.memory.ensure_current_day() and not self.ignore_daily_memory:
                visited_local.clear()
                self.runtime.log("检测到 06:00 换日刷新，已自动重置全岛区块与树木记忆！")

            # Periodic M-map relocalization (~25s) to eliminate dead-reckoning drift & expand map frontier.
            if localized and (wall_time.monotonic() - self._last_map_sync) >= 25.0:
                if self.nav.refresh_from_map(force_open=False):
                    self._last_map_sync = wall_time.monotonic()

            self.clear_Immediate_surroundings()
            if self.limits_reached():
                break

            curr_cell = world_to_cell(self.nav.pose.x, self.nav.pose.y)
            visited_local.add(curr_cell)
            if not self.ignore_daily_memory:
                self.memory.mark_visited(self.nav.pose.x, self.nav.pose.y)

            plan = (
                select_next_boustrophedon_cell(
                    curr_cell,
                    self.nav.walkable_cells,
                    visited_local,
                    self.memory.cliff_edges,
                )
                if self.nav.walkable_cells
                else None
            )

            if plan is None:
                # Re-open map once to verify if adjacent panned area has remaining unvisited land cells;
                # if truly 100% covered (or on a mapless Star-Sea island), perform local 360° scan or finish!
                if localized and idle_rotations == 0:
                    self.nav.refresh_from_map(force_open=True)
                    self._last_map_sync = wall_time.monotonic()
                    idle_rotations += 1
                    continue
                if not localized and idle_rotations < 24:
                    # Star-Sea island / mapless local expanding lawnmower fallback
                    angle = (self.nav.pose.heading_deg + (90.0 if idle_rotations % 3 == 0 else 35.0)) % 360.0
                    rad = math.radians(angle)
                    tx = self.nav.pose.x + CELL_SIZE_MAP_PX * 1.4 * math.sin(rad)
                    ty = self.nav.pose.y - CELL_SIZE_MAP_PX * 1.4 * math.cos(rad)
                    self.nav.step_toward((tx, ty), max_walk_s=2.6, sprint=not self.enable_catch_bugs, on_frame=self.on_patrol_step_frame)
                    idle_rotations += 1
                    continue
                self.runtime.log(
                    f"全岛可达陆地区块已全部巡扫完毕！本次砍树 {self.trees_chopped} 棵、除草/拾取 {self.ground_pickups} 次、捕虫 {self.bugs_caught} 只。"
                )
                break

            idle_rotations = 0
            target_cell, cell_path = plan
            # Step along the first 1..3 cells of the A* path before re-evaluating visible trees/items.
            for hop_cell in cell_path[1:4]:
                if self.runtime.stopped or self.limits_reached():
                    break
                hop_xy = cell_to_world_center(hop_cell[0], hop_cell[1])
                status = self.nav.step_toward(
                    hop_xy,
                    max_walk_s=2.8,
                    sprint=not self.enable_catch_bugs,
                    on_frame=self.on_patrol_step_frame,
                )
                now_cell = world_to_cell(self.nav.pose.x, self.nav.pose.y)
                visited_local.add(now_cell)
                if status == "interrupted":
                    self.clear_Immediate_surroundings()
                    break
                if status == "cliff_blocked":
                    # Turn 75° to clear the cliff lip and replan via updated `cliff_edges`!
                    self.nav.turn_relative(75.0)
                    break

            if steps_run % 6 == 0:
                self.memory.save()

        self.memory.save()
        return True


@agent_action("maapetit.island_forage")
class IslandForageAction(CustomAction):
    """Autonomous full-island / recorded-route tree chopping, drop collection, weeding & flower foraging."""

    def run(self, context, argv) -> bool:
        runtime = Runtime(context)
        params = parse_custom_param(argv.custom_action_param)
        _wait_until_0600_if_requested(runtime, bool(params.get("wait_for_0600", False)))

        memory = IslandMemoryStore()
        adapter = ForegroundInput(runtime.controller, lambda: runtime.stopped, bindings=runtime.game_keys)
        try:
            coordinator = ForagingCoordinator(runtime, adapter, memory, params)
            return coordinator.run()
        finally:
            adapter.release()


@agent_action("maapetit.record_island_route")
class RecordIslandRouteAction(CustomAction):
    """Record a reusable named island patrol route while the player walks manually."""

    def run(self, context, argv) -> bool:
        runtime = Runtime(context)
        params = parse_custom_param(argv.custom_action_param)
        route_name = str(params.get("route_name") or "default").strip() or "default"
        interval_s = float(params.get("sample_interval_s", 4.5) or 4.5)
        memory = IslandMemoryStore()
        count = record_manual_route_loop(runtime, memory, route_name=route_name, sample_interval_s=interval_s)
        runtime.log(f"路线「{route_name}」录制结束，共保存 {count} 个航点。")
        return count > 0


@agent_action("maapetit.manage_island_memory")
class ManageIslandMemoryAction(CustomAction):
    """Manage flowerbed exclusion geofences and daily `06:00` island coverage memory."""

    def run(self, context, argv) -> bool:
        runtime = Runtime(context)
        params = parse_custom_param(argv.custom_action_param)
        op = str(params.get("operation") or "mark_flowerbed").strip()
        radius = float(params.get("flowerbed_radius", 48.0) or 48.0)
        memory = IslandMemoryStore()

        if op == "reset_daily":
            memory.reset_daily_progress(clear_cliffs=bool(params.get("clear_cliffs", False)))
            runtime.log("已清空今日已清理区块与已砍树木记忆，下次启动将完整重扫全岛。")
            return True

        if op == "clear_flowerbeds":
            memory.clear_flowerbed_zones()
            runtime.log("已清空所有花圃禁拔保护区记录。")
            return True

        # Default: `mark_flowerbed` — locate player on M map and register a no-pick circle!
        adapter = ForegroundInput(runtime.controller, lambda: runtime.stopped, bindings=runtime.game_keys)
        try:
            nav = IslandNavigator(runtime=runtime, adapter=adapter, memory=memory)
            if not nav.refresh_from_map(force_open=True):
                runtime.log("未能从 M 地图定位当前坐标，请站在主星球户外空旷处再试。")
                return False
            zone = memory.add_flowerbed_zone(nav.pose.x, nav.pose.y, radius=radius)
            runtime.log(
                f"已将当前周边（坐标 {zone['x']:.0f}, {zone['y']:.0f}，半径 {zone['radius']:.0f}）设为「{zone['name']}」，巡岛拔花时将自动避开！"
            )
            return True
        finally:
            adapter.release()
