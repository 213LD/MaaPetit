"""White-line route loop for auto tree chopping: 耕种土路 with the 绿茵场 white line printed along its middle.

Delegates generic white-line navigation (startup alignment, yaw retrim, off-line recovery,
corner/Z-bend handling, canopy occlusion probing, sliding-window line-loss guard, and
dead-end confirmation) to `maapetit.agent.navigation.line_route.LineRouteNavigator`, while
owning tree-chopping-specific state: side task-tile tracking, chopped-tile memories,
进站挥斧, stamina/vitality guards, and trace snapshots.
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass
from typing import Any, assert_never

from maapetit.agent.coastal_samples import CoastalSampleCollector
from maapetit.agent.daily.exploration import DialogueDetector, PickupDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.ui_overlays import dismiss_blocking_popup as dismiss_fishing_blocking_popup
from maapetit.agent.stamina import FoodVision
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation.controller import ForegroundInput, relative_camera
from maapetit.agent.navigation.line_route import (
    LineRouteNavigator,
    landmark_progress as _landmark_progress,
    light_zh as _light_zh,
    lighting_label_zh,
    track_corner as _track_corner,
    view_log as _view_log,
)
from maapetit.agent.network_recovery import (
    NetworkFatal,
    NetworkOk,
    NetworkReconnectGuard,
    NetworkRecovered,
    NetworkStopped,
)
from maapetit.agent.tree_chopping_line import (
    TASK_MIN_AREA_PX,
    GAME_DEFAULT_SUNRISE_H,
    GAME_DEFAULT_SUNSET_H,
    game_hour_now,
    observe_line_route,
    set_line_segmenter,
    set_tile_segmenter,
)
from maapetit.agent.tree_chopping_vision import (
    PLAYER_TILE_CENTER_XY,
    ForwardChopTile,
    TreeChoppingVision,
    ensure_axe_equipped,
)

from . import tree_chopping as tc
from .tree_chopping import TreeChoppingResult

# Task tiles seen on the way are tracked by the distance walked: at the feet row a tile can vanish under its
# own tree's crown on one side and the sprite on the other (12-12 00:37 run: of two same-row pairs only the
# west tile still read there; the east ones, seen twice on approach, were never chopped).
SEEN_TILE_MIN_HITS: int = 2
SEEN_TILE_MAX_MISSES: int = 3

__all__ = ["run_line_route", "_landmark_progress", "_track_corner"]


@dataclass
class _SeenTile:
    side: str
    pred_dx: float
    pred_dy: float
    hits: int = 1
    misses: int = 0


def _track_seen_tiles(
    seen: list[_SeenTile],
    fresh: list[ForwardChopTile],
    progress_px: float,
    chopped: list[tc._ChopMemory],
) -> None:
    """Move the never-chopped side tiles by the distance walked and re-anchor them on this frame's tiles."""
    match_px = tc.CHOP_MEMORY_MATCH_PX
    used: set[int] = set()
    kept: list[_SeenTile] = []
    for s in seen:
        s.pred_dy += float(progress_px)
        best, best_err = None, match_px
        for idx, t in enumerate(fresh):
            if idx in used or t.side != s.side:
                continue
            err = math.hypot(t.dx - s.pred_dx, t.dy - s.pred_dy)
            if err <= best_err:
                best, best_err = idx, err
        if best is not None:
            used.add(best)
            s.pred_dx, s.pred_dy = fresh[best].dx, fresh[best].dy
            s.hits += 1
            s.misses = 0
        else:
            s.misses += 1
        if s.misses > SEEN_TILE_MAX_MISSES or not -260.0 <= s.pred_dy <= tc.SIDE_READY_BEHIND_DY_PX:
            continue
        if any(math.hypot(m.pred_dx - s.pred_dx, m.pred_dy - s.pred_dy) <= match_px for m in chopped):
            continue
        kept.append(s)
    for idx, t in enumerate(fresh):
        if idx not in used and t.side in ("west", "east") and -260.0 <= t.dy <= tc.SIDE_READY_BEHIND_DY_PX:
            kept.append(_SeenTile(t.side, t.dx, t.dy))
    seen[:] = kept


def _trusted_tiles(fresh: list[ForwardChopTile], seen: list[_SeenTile]) -> list[ForwardChopTile]:
    """Whole tiles, and pieces of one (a crown over it) only once seen on at least two frames.

    `_track_seen_tiles` has just re-anchored each track on the tile it matched, so a match is the same position.
    """
    out: list[ForwardChopTile] = []
    for t in fresh:
        if t.area_px >= TASK_MIN_AREA_PX or any(
            s.side == t.side
            and s.misses == 0
            and s.hits >= SEEN_TILE_MIN_HITS
            and abs(s.pred_dx - t.dx) < 1.0
            and abs(s.pred_dy - t.dy) < 1.0
            for s in seen
        ):
            out.append(t)
    return out


def _hidden_ready_tile(seen: list[_SeenTile]) -> ForwardChopTile | None:
    """A tile seen on the way, hidden now, expected on the feet row: chop it where it should be."""
    ox, oy = PLAYER_TILE_CENTER_XY
    here = [
        s
        for s in seen
        if s.misses > 0
        and s.hits >= SEEN_TILE_MIN_HITS
        and -tc.SIDE_READY_DY_PX <= s.pred_dy <= tc.SIDE_READY_BEHIND_DY_PX
    ]
    if not here:
        return None
    s = min(here, key=lambda t: abs(t.pred_dy))
    cx, cy = float(ox) + s.pred_dx, float(oy) + s.pred_dy
    return ForwardChopTile((cx, cy), s.pred_dx, s.pred_dy, s.side, 0, int(cx) - 50, int(cx) + 50)


def run_line_route(
    runtime: Runtime,
    adapter: ForegroundInput,
    vision: TreeChoppingVision,
    *,
    chop_hits: int = tc.DEFAULT_CHOP_HITS,
    chop_interval_s: float = tc.DEFAULT_CHOP_INTERVAL_S,
    chop_hold_s: float = 0.0,
    pickup_hold_s: float = tc.DEFAULT_PICKUP_HOLD_S,
    walk_step_s: float = tc.DEFAULT_WALK_STEP_S,
    auto_eat: bool = True,
    align_camera: bool = True,
    max_trees: int = tc.DEFAULT_MAX_TREES,
    max_steps_without_tree: int = tc.DEFAULT_MAX_STEPS_WITHOUT_TREE,
    food_vision: FoodVision | None = None,
    pickup_detector: PickupDetector | None = None,
    dialogue_detector: DialogueDetector | None = None,
    reconnect_guard: NetworkReconnectGuard | None = None,
    sunrise_h: float = GAME_DEFAULT_SUNRISE_H,
    sunset_h: float = GAME_DEFAULT_SUNSET_H,
    line_detector: str = "ai",
    line_segmenter: Any | None = None,
    tile_segmenter: Any | None = None,
) -> TreeChoppingResult:
    """Follow the white line from the start tile to the road's end, chopping beside every task tile once.

    `sunrise_h` / `sunset_h`: the player's in-game daylight setting (气象钟 → 日照, server time).
    """
    f_vision = (
        FoodVision(runtime=runtime)
        if food_vision is None
        else food_vision
    )
    scale_fn = lambda: getattr(runtime, "capture_horizontal_scale", 1.0)  # noqa: E731
    p_detector = (
        PickupDetector(horizontal_scale_fn=scale_fn) if pickup_detector is None else pickup_detector
    )
    d_detector = (
        DialogueDetector(
            horizontal_scale_fn=scale_fn,
            vertical_scale_fn=lambda: getattr(runtime, "capture_vertical_scale", 1.0),
        ) if dialogue_detector is None else dialogue_detector
    )
    net_guard = NetworkReconnectGuard() if reconnect_guard is None else reconnect_guard

    req_detector = str(line_detector or "ai").strip().lower()
    if req_detector not in ("cv", "ai"):
        req_detector = "ai"
    active_detector = "cv"
    seg_backend = "cv"
    ai_seg: Any | None = None
    ai_tile_seg: Any | None = None
    if req_detector == "ai":
        if line_segmenter is not None:
            ai_seg = line_segmenter
        else:
            from maapetit.agent.inland_ai import get_inland_segmenter

            ai_seg = get_inland_segmenter()
        if ai_seg is not None:
            active_detector = "ai"
            seg_backend = str(getattr(ai_seg, "backend", "ai"))
        else:
            seg_backend = "ai_fallback_cv"
            runtime.log("AI 语义分割模型不可用，自动砍树白线识别已自动回退至经典视觉方案。")
        if tile_segmenter is not None:
            ai_tile_seg = tile_segmenter
        else:
            from maapetit.agent.chop_tile_ai import get_chop_tile_segmenter

            ai_tile_seg = get_chop_tile_segmenter()
        if ai_tile_seg is None:
            runtime.log("砍树点 AI 语义分割模型不可用，砍树点识别已自动回退至颜色规则方案。")

    observe_ms_samples: list[float] = []

    def _observe(frame: Frame):
        t0 = time.perf_counter()
        view = observe_line_route(frame)
        if len(observe_ms_samples) < 256:
            observe_ms_samples.append((time.perf_counter() - t0) * 1000.0)
        return view

    nav = LineRouteNavigator(
        observe=_observe,
        camera_move_fn=lambda *args, **kwargs: relative_camera(*args, **kwargs),
        clock_hour_fn=lambda: game_hour_now(),
        sunrise_h=sunrise_h,
        sunset_h=sunset_h,
    )

    trees_chopped = 0
    food_eaten = 0
    sampler = CoastalSampleCollector(mode="tree_chopping", controller=runtime.controller)

    set_line_segmenter(ai_seg)
    set_tile_segmenter(ai_tile_seg)
    try:
        if not ensure_axe_equipped(runtime, adapter, vision):
            return TreeChoppingResult(False, 0, 0, 0, "axe_equip_failed")

        start = nav.startup(
            runtime,
            adapter,
            align_camera=align_camera,
            missing_line_msg=(
                "未在角色脚下找到白线。白线路线需要：路面铺耕种土路，路中间印上「印花 → 绿茵场」白线，"
                "砍树点铺原始沙土路；请站在路线起点的白线上，并先把镜头转到白线朝屏幕上方延伸、"
                "前方一段不被树冠挡住，再启动。"
            ),
            no_camera_msg="白线没有朝屏幕上方延伸，且未开启自动转镜头：请把镜头转到路线朝前的方向再启动。",
            on_start_frame=lambda f: tc._save_trace_snapshot("00_start", f),
            on_aligned_frame=lambda f: tc._save_trace_snapshot("01_aligned", f),
        )
        if not start.ok or start.view is None:
            if start.reason == "empty_frame":
                runtime.log("未获取到游戏画面，自动砍树停止。")
            elif start.frame is not None:
                sampler.submit(
                    start.frame,
                    "tree_line_lost",
                    meta={
                        "frame_kind": "startup",
                        "reason": str(start.reason or "no_start_line"),
                        "line_detector": active_detector,
                        "seg_backend": seg_backend,
                    },
                    priority=True,
                )
            return TreeChoppingResult(False, 0, 0, 0, start.reason or "no_start_line")

        if start.frame is not None:
            sampler.submit(
                start.frame,
                "tree_startup",
                meta={
                    "frame_kind": "startup",
                    "lighting_hint": str(start.view.lighting),
                    "line_detector": active_detector,
                    "seg_backend": seg_backend,
                },
            )

        lighting_zh = lighting_label_zh(start.view.lighting)
        detector_zh = f"AI 语义分割({seg_backend})" if active_detector == "ai" else "经典视觉"
        runtime.log(
            f"自动砍树已启动（白线路线：耕种土路 + 绿茵场白线，{detector_zh}，{lighting_zh}，"
            f"{_light_zh(start.light, sunrise_h, sunset_h, now_hour=game_hour_now())}；"
            f"{tc.chop_plan_zh(chop_hits, chop_interval_s, chop_hold_s)}，长按拾取 {float(pickup_hold_s):.1f}s）。"
        )

        memories: list[tc._ChopMemory] = []
        seen_tiles: list[_SeenTile] = []
        loop_idx = 0
        tc._reset_trace_sequence()
        tree_cap = max(0, int(max_trees))
        step_budget = max(1, int(max_steps_without_tree))
        last_tree_step = 0  # `nav.grid_steps` when the last tree came down: the step budget counts from there.

        def _finish_tree(outcome: str) -> TreeChoppingResult | None:
            if outcome == "vitality_exhausted":
                runtime.log(f"检测到「联机生机值已耗尽」提示，自动砍树安全停止（共完成 {trees_chopped} 处砍树点）。")
                return TreeChoppingResult(True, trees_chopped, nav.grid_steps, food_eaten, "vitality_exhausted")
            if tree_cap > 0 and trees_chopped >= tree_cap:
                runtime.log(f"已达到设定砍树上限（{trees_chopped} 处），自动砍树完成。")
                return TreeChoppingResult(True, trees_chopped, nav.grid_steps, food_eaten, "max_trees_reached")
            return None

        while nav.grid_steps - last_tree_step < step_budget and not runtime.stopped:
            t_loop = time.perf_counter()
            probe, chain_before, light = nav.consume_step_context()
            frame = runtime.capture()
            if frame is None:
                return TreeChoppingResult(False, trees_chopped, nav.grid_steps, food_eaten, "empty_frame")

            rec_res = net_guard.check_and_recover(runtime, frame, adapter=adapter, require_visual_hint=True)
            match rec_res:
                case NetworkOk():
                    pass
                case NetworkRecovered():
                    nav.reset_after_activity(runtime, adapter, align_camera=align_camera)
                    continue
                case NetworkFatal() | NetworkStopped():
                    return TreeChoppingResult(False, trees_chopped, nav.grid_steps, food_eaten, "network_disconnected")
                case _ as unreachable:
                    assert_never(unreachable)

            if (
                vision.tool_tab_ready
                and not vision.is_tool_visible(frame, runtime=runtime)
                and callable(getattr(runtime, "ocr", None))
            ):
                cleared, refreshed = dismiss_fishing_blocking_popup(runtime, frame)
                if cleared and refreshed is not None:
                    frame = refreshed

            if tc._has_vitality_exhausted_toast(runtime, frame):
                runtime.log(f"检测到「联机生机值已耗尽」提示，自动砍树安全停止（共完成 {trees_chopped} 处砍树点）。")
                return TreeChoppingResult(True, trees_chopped, nav.grid_steps, food_eaten, "vitality_exhausted")

            ok_stam, eaten_now, frame = tc._ensure_stamina(
                runtime, adapter, vision, f_vision, frame, auto_eat=auto_eat, dialogue_detector=d_detector
            )
            food_eaten += eaten_now
            if not ok_stam:
                return TreeChoppingResult.stamina_stop(f_vision, trees_chopped, nav.grid_steps, food_eaten)
            if frame is None:
                continue

            state = nav.observe_frame(
                runtime,
                adapter,
                frame,
                probe=probe,
                chain_before=chain_before,
                light=light,
                align_camera=align_camera,
            )
            frame = state.frame
            view = state.view

            rail_followed = 0.0
            if state.rail_shift is not None:
                if tc._follow_road_shift(memories, list(view.tiles), state.progress_px, state.rail_shift):
                    rail_followed = state.rail_shift
            fresh_tiles = tc._track_chop_memories(memories, list(view.tiles), state.progress_px)
            _track_seen_tiles(seen_tiles, fresh_tiles, state.progress_px, memories)

            loop_idx += 1
            tc._save_trace_step(loop_idx, frame)
            runtime.log(
                f"#{loop_idx:03d} 步{nav.grid_steps} {_view_log(view)} "
                f"终点dy={'-' if nav.end_dy is None else f'{nav.end_dy:+.0f}'} "
                f"拐角={'-' if nav.corner is None else f'{nav.corner.side[0].upper()}{nav.corner.dy:+.0f}'} "
                f"新砖={[(t.side, round(t.dx), round(t.dy)) for t in fresh_tiles]} 记忆={len(memories)} "
                f"速度={nav.fwd_speed:.0f}{f' 记忆随路平移={rail_followed:+.0f}' if rail_followed else ''} "
                f"感知={(time.perf_counter() - t_loop) * 1000.0:.0f}ms",
                detail=True,
            )

            # 0. Missing leg under feet.
            miss_res = nav.handle_missing_line(runtime, adapter, state, walk_step_s=walk_step_s)
            if miss_res == "lost":
                tc._save_trace_snapshot("03_route_end", frame)
                sampler.submit(
                    frame,
                    "tree_line_lost",
                    meta={
                        "frame_kind": "patrol",
                        "grid_steps": nav.grid_steps,
                        "trees_chopped": trees_chopped,
                        "line_detector": active_detector,
                        "seg_backend": seg_backend,
                    },
                    priority=True,
                )
                runtime.log(
                    f"看不到脚下的白线，自动砍树停止（共完成 {trees_chopped} 处砍树点）。"
                    "请检查白线是否连续、有没有被物件挡住。"
                )
                return TreeChoppingResult(False, trees_chopped, nav.grid_steps, food_eaten, "line_lost")
            if miss_res != "ok":
                continue

            # 1. Off the line: recenter before deciding anything else.
            recentered, shift_dx = nav.handle_off_line(runtime, adapter, state)
            if recentered:
                if shift_dx:
                    tc._shift_chop_memories(memories, shift_dx)
                    tc._shift_chop_memories(seen_tiles, shift_dx)
                continue

            # 2. Never-chopped task tile beside the current row: 进站.
            # A piece of a tile seen once may be a sand-coloured scrap: it only slows the step onto its row.
            ready_tile, _ = tc._select_ready_side_tile(_trusted_tiles(fresh_tiles, seen_tiles))
            _, approach_dy = tc._select_ready_side_tile(fresh_tiles)
            for s in seen_tiles:
                if (
                    s.misses > 0
                    and s.hits >= SEEN_TILE_MIN_HITS
                    and (-tc.SIDE_APPROACH_DY_PX <= s.pred_dy < -tc.SIDE_READY_DY_PX)
                ):
                    approach_dy = s.pred_dy if approach_dy is None else max(approach_dy, s.pred_dy)
            if ready_tile is None:
                ready_tile = _hidden_ready_tile(seen_tiles)
                if ready_tile is not None:
                    runtime.log(
                        f"{'左' if ready_tile.side == 'west' else '右'}侧任务点此刻被树冠或角色挡住，"
                        "按之前看到的位置进站。",
                        detail=True,
                    )
            if ready_tile is not None:
                outcome, eaten_spur, chopped_dx, chopped_dy = tc._execute_side_spur_chop_transaction(
                    runtime,
                    adapter,
                    vision,
                    f_vision,
                    p_detector,
                    d_detector,
                    preset=None,
                    calibration=None,
                    initial_tile=ready_tile,
                    initial_frame=frame,
                    chop_hits=chop_hits,
                    chop_interval_s=chop_interval_s,
                    pickup_hold_s=pickup_hold_s,
                    chop_hold_s=chop_hold_s,
                    auto_eat=auto_eat,
                    walk_speed_px_s=nav.fwd_speed,
                    refresh_first=state.chain_before >= 1,
                    facing_side=None if state.chain_before >= 1 else nav.lateral_facing,
                    observe=_observe,
                )
                food_eaten += eaten_spur
                if outcome == "no_stamina":
                    return TreeChoppingResult.stamina_stop(f_vision, trees_chopped, nav.grid_steps, food_eaten)
                if outcome == "axe_lost":
                    return TreeChoppingResult(False, trees_chopped, nav.grid_steps, food_eaten, "axe_equip_failed")
                if outcome == "stopped":
                    break
                if outcome != "no_tree":
                    trees_chopped += 1
                final_rail, moved_side = tc._recenter_on_rail(
                    runtime,
                    adapter,
                    None,
                    None,
                    first_turn_s=tc.REVERSE_TURN_S,
                    log_tag="砍树后",
                    observe=_observe,
                )
                nav.lateral_facing = moved_side
                rail_shift = final_rail - view.rail_x if final_rail is not None and view.rail_x is not None else 0.0
                live_tile = tc._locate_chopped_tile(
                    runtime, None, None, chopped_dx + rail_shift, chopped_dy, observe=_observe
                )
                if live_tile is not None:
                    shift_dy = live_tile.dy - ready_tile.dy
                    tc._shift_chop_memories(memories, live_tile.dx - ready_tile.dx, shift_dy)
                    tc._shift_chop_memories(seen_tiles, live_tile.dx - ready_tile.dx, shift_dy)
                    memories.append(tc._ChopMemory(pred_dx=live_tile.dx, pred_dy=live_tile.dy))
                else:
                    shift_dy = chopped_dy - ready_tile.dy
                    tc._shift_chop_memories(memories, rail_shift, shift_dy)
                    tc._shift_chop_memories(seen_tiles, rail_shift, shift_dy)
                    memories.append(tc._ChopMemory(pred_dx=chopped_dx + rail_shift, pred_dy=chopped_dy))
                last = memories[-1]
                seen_tiles[:] = [
                    s
                    for s in seen_tiles
                    if math.hypot(s.pred_dx - last.pred_dx, s.pred_dy - last.pred_dy) > tc.CHOP_MEMORY_MATCH_PX
                ]
                if nav.end_dy is not None:
                    nav.end_dy = float(nav.end_dy + shift_dy)
                nav.prev_rail_x = final_rail
                nav.grid_steps += 1
                side_zh = "左侧 A" if ready_tile.side == "west" else "右侧 D"
                if outcome == "no_tree":
                    runtime.log(f"{side_zh[:2]}这块任务点旁没有树（挥第一斧时角色被带离了白线），已跳过并记住此处。")
                    continue
                last_tree_step = nav.grid_steps
                runtime.log(
                    f"已完成第 {trees_chopped} 处砍树点（{side_zh} 进站{tc.chop_done_zh(chop_hits, chop_hold_s)} + 长按拾取）。"
                )
                finished = _finish_tree(outcome)
                if finished is not None:
                    return finished
                continue

            # 3-5. Advance along the white line (corner / walk / end probe).
            extra_targets = (approach_dy,) if approach_dy is not None else ()
            adv = nav.advance(
                runtime,
                adapter,
                state,
                align_camera=align_camera,
                walk_step_s=walk_step_s,
                extra_targets=extra_targets,
                loop_at_end=False,
            )
            if adv.kind == "jog":
                tc._shift_chop_memories(memories, adv.lateral_shift_px)
                tc._shift_chop_memories(seen_tiles, adv.lateral_shift_px)
                continue
            if adv.kind in ("turned_corner", "peek_turned"):
                tc._rotate_chop_memories(memories, adv.quarter_turns)
                seen_tiles.clear()
                continue
            if adv.kind == "corner_needs_camera":
                runtime.log("白线在此转弯，但未开启自动转镜头，自动砍树停止。")
                return TreeChoppingResult(False, trees_chopped, nav.grid_steps, food_eaten, "corner_needs_camera")
            if adv.kind == "route_end":
                tc._save_trace_snapshot("03_route_end", frame)
                runtime.log(f"终点判定：{_view_log(view)}", detail=True)
                runtime.log(f"已沿白线走到路线终点，自动砍树完成（共完成 {trees_chopped} 处砍树点）。")
                return TreeChoppingResult(True, trees_chopped, nav.grid_steps, food_eaten, "route_end")

        if runtime.stopped:
            return TreeChoppingResult(False, trees_chopped, nav.grid_steps, food_eaten, "stopped")
        return tc._steps_without_tree_stop(runtime, step_budget, trees_chopped, nav.grid_steps, food_eaten)
    except tc.NavigationError:
        if runtime.stopped:
            tc._log_stopped_summary(runtime, trees_chopped)
        raise
    finally:
        set_line_segmenter(None)
        set_tile_segmenter(None)
        nav.close()
        adapter.release()
        from maapetit.agent.telemetry import record_task_metrics

        obs_p50: float | None = None
        if observe_ms_samples:
            ordered = sorted(observe_ms_samples)
            obs_p50 = round(ordered[len(ordered) // 2], 1)
        record_task_metrics(
            line_detector=req_detector,
            seg_backend=seg_backend,
            observe_ms_p50=obs_p50,
        )
