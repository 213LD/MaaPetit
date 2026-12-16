"""小地图实时定点寻路测试动作（`maapetit.minimap_goto`）。

支持在小地图上任意点击目标坐标（或通过任务参数写入 `cache/runtime/minimap_nav_target.json`）：
1. 加载已对齐 16×16 世界栅格与 3D 高度跳边（`HeightTerrain`）的岛屿缓存；
2. 自动打开 `M` 大地图闭环定位角色当前精确位置与镜头航向；
3. 执行 2.5D 加权 A* 路线规划，实时向任务日志与悬浮小地图输出路线摘要、路点/跳跃点明细与进度；
4. 闭环驱动角色前往目标点（支持途中随时在小地图重新点选新终点即时热重规划，以及到达后待命连续点选）。
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from pathlib import Path
import time
from typing import Any

import numpy as np
from maa.custom_action import CustomAction

from maapetit.agent.img_types import Frame
from maapetit.agent.game_view import horizontal_scale_of
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.jump_vision import has_jump_prompt
from maapetit.agent.navigation._panorama_spherical import clamp_reprobe_grid
from maapetit.agent.navigation.coordinates import IslandCoordinateMapper, IslandElevationProvider
from maapetit.agent.navigation.game_cache import WorldGrid
from maapetit.agent.navigation.island_cache import IslandCacheStore, load_player_name
from maapetit.agent.navigation.map_panorama import ISLAND_2D_CONFIG, IslandPanoramaCache
from maapetit.agent.navigation.map_session import MapViewSession
from maapetit.agent.navigation.metric_field import MetricField
from maapetit.agent.navigation.minimap_bridge import MinimapStatePublisher, read_minimap_nav_target
from maapetit.agent.navigation.models import GameWindowClosed
from maapetit.agent.navigation.motion import JumpThrottler, pitch_to_top_down
from maapetit.agent.navigation.odometry import StallDetector, VisualOdometry2D, scene_motion
from maapetit.agent.navigation.pose_fusion import PoseConfig, PoseEstimator2D, reprobe_player_on_map
from maapetit.agent.navigation.weighted_grid import WeightedPath, WeightedTraversableGrid, weighted_astar_plan
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import TaskStopped

from ._island_flat import attach_terrain_from_meta


@dataclass(frozen=True)
class MinimapGotoResult:
    """小地图定点寻路执行结果。"""

    succeeded: bool
    island_id: str = ""
    reached_targets: int = 0
    final_xy: tuple[float, float] | None = None
    reason: str = ""


def _angle_diff_deg(a: float, b: float) -> float:
    return ((float(b) - float(a) + 180.0) % 360.0) - 180.0


def _bearing_deg(x0: float, y0: float, x1: float, y1: float) -> float:
    return math.degrees(math.atan2(float(x1) - float(x0), -(float(y1) - float(y0)))) % 360.0


def _cell_desc(
    grid: WeightedTraversableGrid, wg: WorldGrid | None, x: float, y: float,
) -> str:
    col, row = grid.world_to_cell(x, y)
    parts = [f"格({col},{row})"]
    if wg is not None:
        gx = wg.gx_min + col
        gz = wg.gz_min + wg.height - 1 - row
        parts.append(f"区块({gx},{gz})")
    if grid.terrain is not None:
        th, tw = grid.terrain.height.shape
        if 0 <= row < th and 0 <= col < tw:
            hv = float(grid.terrain.height[row, col])
            if math.isfinite(hv):
                parts.append(f"h={hv:+.2f}m")
    return " ".join(parts)


def _path_length_meters(path: WeightedPath, px_per_meter: float) -> float:
    wps = path.waypoints
    if len(wps) < 2:
        return 0.0
    px_len = sum(
        math.hypot(wps[i + 1].x - wps[i].x, wps[i + 1].y - wps[i].y)
        for i in range(len(wps) - 1)
    )
    return px_len / max(1e-3, float(px_per_meter))


def _remaining_meters(
    px: float, py: float, wps: tuple[Any, ...], wp_idx: int, px_per_meter: float,
) -> float:
    if not wps or wp_idx >= len(wps):
        return 0.0
    total_px = math.hypot(wps[wp_idx].x - px, wps[wp_idx].y - py)
    for i in range(wp_idx, len(wps) - 1):
        total_px += math.hypot(wps[i + 1].x - wps[i].x, wps[i + 1].y - wps[i].y)
    return total_px / max(1e-3, float(px_per_meter))


def _format_waypoints_detail(
    wps: tuple[Any, ...], grid: WeightedTraversableGrid, wg: WorldGrid | None, max_items: int = 18,
) -> str:
    tokens: list[str] = []
    limit = max(4, int(max_items))
    indices = list(range(len(wps))) if len(wps) <= limit else (
        list(range(limit - 2)) + [-1, len(wps) - 1]
    )
    for idx in indices:
        if idx == -1:
            tokens.append(f"…(省{len(wps) - (limit - 1)}点)…")
            continue
        wp = wps[idx]
        col, row = grid.world_to_cell(wp.x, wp.y)
        coord_tag = f"{wg.gx_min + col},{wg.gz_min + wg.height - 1 - row}" if wg is not None else f"{col},{row}"
        htag = ""
        if grid.terrain is not None and 0 <= row < grid.terrain.height.shape[0] and 0 <= col < grid.terrain.height.shape[1]:
            hv = float(grid.terrain.height[row, col])
            if math.isfinite(hv):
                htag = f"@{hv:+.1f}m"
        jtag = "[跳]" if getattr(wp, "jump", False) else ""
        tokens.append(f"#{idx}({wp.x:.0f},{wp.y:.0f}|g:{coord_tag}{htag}){jtag}")
    return " → ".join(tokens)


def _build_in_memory_pano_cache(
    pano_bgr: Frame, meta: dict[str, Any], tmp_dir: Path, runtime: Any | None = None,
) -> tuple[IslandPanoramaCache, Frame]:
    sc = float(meta.get("scale", 1.0) or 1.0)
    pc = IslandPanoramaCache(cache_dir=tmp_dir, config=ISLAND_2D_CONFIG, scale=sc)
    pc.restore_geometry(meta)
    if runtime is not None:
        # 全景几何来自建图时，裁切/定位必须用当前采集比例。
        pc.bind_runtime_scale(horizontal_scale_of(runtime))
    pc._set_pano_images(pano_bgr)
    md = dict(meta)
    md.setdefault("east_x", float(pano_bgr.shape[1]))
    md.setdefault("west_x", 0.0)
    md.setdefault("south_y", float(pano_bgr.shape[0]))
    md.setdefault("north_y", 0.0)
    pc.meta = md
    raw_h = meta.get("H_rect")
    if bool(meta.get("flat_rectified")) or not isinstance(raw_h, list):
        h_rect = np.eye(3, dtype=np.float64)
    else:
        try:
            arr = np.asarray(raw_h, dtype=np.float64)
            h_rect = arr if arr.shape == (3, 3) else np.eye(3, dtype=np.float64)
        except (TypeError, ValueError):
            h_rect = np.eye(3, dtype=np.float64)
    return pc, h_rect


def _try_build_motion_driver(runtime: Any) -> Any | None:
    try:
        from maapetit.agent.navigation.controller import ForegroundInput
        from maapetit.agent.navigation.motion import ForegroundMotionDriver
        return ForegroundMotionDriver(
            runtime,
            ForegroundInput(runtime.controller, lambda: runtime.stopped, bindings=getattr(runtime, "game_keys", None)),
        )
    except (TaskStopped, GameWindowClosed):
        raise
    except Exception:
        return None


def _build_pose_config(cal: dict[str, Any], res_px: int, cell_m: float) -> PoseConfig:
    px_per_m = float(res_px) / max(0.1, float(cell_m))
    # 默认速度按当前底图每米像素数（32px/0.6m = 53.33 px/m）精确换算：walk=2.924 m/s, sprint=4.148 m/s。
    walk_default = 2.924 * px_per_m
    sprint_default = 4.148 * px_per_m
    slow_default = 0.857 * px_per_m
    cal_flagged = bool(cal.get("calibrated"))
    raw_walk = float(cal.get("v_walk_px_s") or 0.0)
    raw_sprint = float(cal.get("v_sprint_px_s") or 0.0)
    use_cal_speed = cal_flagged and (0.55 * walk_default <= raw_walk <= 1.65 * walk_default)
    v_walk = raw_walk if use_cal_speed else walk_default
    v_sprint = raw_sprint if (use_cal_speed and raw_sprint > raw_walk) else sprint_default
    dpp = float(cal.get("deg_per_mouse_px") or 0.046)
    dpp_src = str(cal.get("dpp_source") or "")
    return PoseConfig(
        v_walk_px_s=v_walk,
        v_sprint_px_s=v_sprint,
        v_sprint_burst_px_s=v_sprint * 1.18,
        v_slow_walk_px_s=slow_default,
        deg_per_mouse_px=dpp,
        dpp_source=dpp_src,
        tile_px=float(res_px),
        sigma_xy_init=max(2.0, res_px * 0.20),
        sigma_xy_floor=max(1.5, res_px * 0.12),
        sigma_reprobe_thresh=max(18.0, res_px * 2.4),
        sigma_yaw_thresh=24.0,
        min_reprobe_cooldown_sec=4.5,
    )


def _locate_player_anchor(
    runtime: Any,
    pano_cache: IslandPanoramaCache,
    h_rect: Frame,
    *,
    session: MapViewSession,
    self_name: str,
    planet_name: str,
    predicted_xy: tuple[float, float] | None = None,
    coord_mapper: IslandCoordinateMapper | None = None,
) -> Any | None:
    meta = pano_cache.meta or {}
    eff_r, eff_c = clamp_reprobe_grid(meta, 4, 4)
    # WASD 平面拉正底图（flat_wasd_rows / flat_rectified）严格按最大倍率尺度构建，回退 min 缩放只会尺度失配空滑 28 步。
    is_flat_max = bool(meta.get("flat_rectified")) or meta.get("stitch_mode") == "flat_wasd_rows"
    zoom_modes = ("max",) if is_flat_max else ("max", "min")
    ctx = getattr(runtime, "context", None) or getattr(runtime, "_context", None)
    for zmode in zoom_modes:
        if runtime.stopped:
            return None
        anc = reprobe_player_on_map(
            runtime,
            pano_cache,
            h_rect,
            predicted_xy=predicted_xy,
            self_name=self_name or None,
            planet_name=planet_name or None,
            grid_rows=eff_r,
            grid_cols=eff_c,
            map_session=session,
            zoom_mode=zmode,
            coord_mapper=coord_mapper,
            context=ctx,
        )
        if anc is not None:
            return anc
    return None


def run_minimap_goto(
    runtime: Any,
    *,
    island_id: str = "",
    target_x: float | None = None,
    target_y: float | None = None,
    standby_sec: float = 25.0,
    max_leg_sec: float = 150.0,
    cache_root: Path | str | None = None,
    motion_driver: Any | None = None,
    map_session: MapViewSession | None = None,
) -> MinimapGotoResult:
    """读取小地图定点目标并执行实时闭环寻路与路线日志输出。"""
    store = IslandCacheStore(cache_root)
    runtime_base = store.root.parent if store.root.name == "islands" else store.root
    nav_cmd = read_minimap_nav_target(runtime_base)
    active_seq = int(nav_cmd["seq"]) if nav_cmd is not None else 0

    if target_x is not None and target_y is not None:
        tx, ty = float(target_x), float(target_y)
        cid = str(island_id or (nav_cmd["island_id"] if nav_cmd else "") or "").strip()
    elif nav_cmd is not None:
        tx, ty = float(nav_cmd["x"]), float(nav_cmd["y"])
        cid = str(island_id or nav_cmd["island_id"] or "").strip()
    else:
        runtime.log("定点寻路中止：尚未在小地图上点击目标点（也未指定 target_x / target_y 参数）。")
        return MinimapGotoResult(False, reason="no_target")

    if not cid:
        cached_ids = store.list_island_ids()
        if not cached_ids:
            runtime.log("定点寻路中止：未找到任何岛屿地图缓存，请先执行「岛屿地图初始化」。")
            return MinimapGotoResult(False, reason="no_island_cache")
        if len(cached_ids) > 1:
            runtime.log("定点寻路中止：找到多个岛屿地图缓存，请指定 island_id。")
            return MinimapGotoResult(False, reason="ambiguous_island_cache")
        cid = cached_ids[0]

    pano = store.load_pano(cid)
    meta = store.load_meta(cid) or {}
    grid = store.load_grid(cid)
    obj = store.load_objects(cid)
    overrides = store.load_overrides(cid)
    cal = store.load_calibration(cid)
    if pano is None or grid is None:
        runtime.log(f"定点寻路中止：岛屿缓存「{cid}」缺少底图或导航栅格文件。")
        return MinimapGotoResult(False, island_id=cid, reason="incomplete_cache")

    if grid.terrain is None:
        attach_terrain_from_meta(runtime, grid, meta)

    planet_name = str(meta.get("planet_name") or cid)
    ph, pw = pano.shape[:2]
    res_px = int(grid.resolution_px)
    wg = WorldGrid.from_meta(meta.get("world_grid"))
    cell_m = float(wg.meters_per_cell) if wg is not None else 0.6
    px_per_m = float(res_px) / max(0.1, cell_m)
    active_trees = [t for t in (obj.trees if obj is not None else ()) if not t.removed]
    ov_rev = int(overrides.get("revision", 0) or 0)
    self_name = str(cal.get("self_player_name") or load_player_name(store.root) or "")

    session = map_session if map_session is not None else MapViewSession()
    driver = _try_build_motion_driver(runtime) if motion_driver is None else motion_driver
    if driver is None:
        runtime.log("定点寻路中止：无法初始化游戏输入控制器。")
        return MinimapGotoResult(False, island_id=cid, reason="no_motion_driver")

    pano_cache, h_rect = _build_in_memory_pano_cache(pano, meta, store.root / "_tmp_nav", runtime)
    eff_wg = wg if wg is not None else WorldGrid(width=max(1, int(grid.shape[1])), height=max(1, int(grid.shape[0])))
    coord_mapper = IslandCoordinateMapper(
        world_grid=eff_wg,
        cell_px=float(res_px),
        elevation_provider=IslandElevationProvider(
            terrain_height=(grid.terrain.height if grid.terrain is not None else None),
            terrain_code=grid.terrain_code,
            world_grid_shape=(eff_wg.height, eff_wg.width),
        ),
        island_id=cid,
        planet_name=planet_name,
        pano_size=(pw, ph),
    )
    pub = MinimapStatePublisher(cache_root=runtime_base)

    try:
        pub.publish(
            active=True, task_name="minimap_goto", phase="locating",
            status_text=f"正在打开 M 图定位起点 → ({tx:.0f}, {ty:.0f})",
            island_id=cid, planet_name=planet_name, pano_w=pw, pano_h=ph, tile_px=float(res_px),
            target_xy=(tx, ty), trees=active_trees, overrides_revision=ov_rev, force=True,
        )
        # 轻触前进 0.16s 让角色 3D 朝向与当前第三人称相机航向瞬间对齐，使 M 图橙箭头直接代表相机航向。
        try:
            pitch_to_top_down(runtime, driver.adapter, steps=4, dy_step=180)
            driver.move(1.0, 0.0)
            runtime.sleep(0.16)
        finally:
            driver.release_all()
        runtime.sleep(0.12)

        anc0 = _locate_player_anchor(
            runtime, pano_cache, h_rect, session=session, self_name=self_name,
            planet_name=planet_name, coord_mapper=coord_mapper,
        )
        if anc0 is None or runtime.stopped:
            runtime.log("定点寻路中止：未能在 M 大地图上定位角色起点。")
            return MinimapGotoResult(False, island_id=cid, reason="locate_failed")

        pose_cfg = _build_pose_config(cal, res_px, cell_m)
        vo = VisualOdometry2D()
        pose = PoseEstimator2D(
            x=anc0.x, y=anc0.y, yaw_deg=anc0.yaw_deg, config=pose_cfg, odometry=vo,
            metric=MetricField.from_meta({**(meta or {}), **(cal or {})}),
            yaw_known=bool(anc0.yaw_known), coord_mapper=coord_mapper,
        )
        pose.apply_map_anchor(anc0.x, anc0.y, anc0.yaw_deg, allow_online_cal=False, yaw_known=bool(anc0.yaw_known))
        runtime.log(
            f"[起点定位] 角色位于 px=({anc0.x:.1f},{anc0.y:.1f}) [{_cell_desc(grid, wg, anc0.x, anc0.y)}]，"
            f"朝向={anc0.yaw_deg:.1f}°（yaw_known={anc0.yaw_known}，置信度={anc0.confidence:.2f}）"
        )

        blocked_edges: set[tuple[tuple[int, int], tuple[int, int]]] = set()
        edge_fail_counts: dict[tuple[tuple[int, int], tuple[int, int]], int] = {}

        def _plan_route(goal_x: float, goal_y: float, tag: str = "路线规划") -> tuple[WeightedPath, tuple[float, float]]:
            gx_clamped = max(0.0, min(float(pw - 1), float(goal_x)))
            gy_clamped = max(0.0, min(float(ph - 1), float(goal_y)))
            path = weighted_astar_plan(
                grid, (pose.x, pose.y), (gx_clamped, gy_clamped),
                blocked_edges=blocked_edges, simplify=True, snap_radius=14,
            )
            snapped = (path.waypoints[-1].x, path.waypoints[-1].y) if path.waypoints else (gx_clamped, gy_clamped)
            if not path.reachable or not path.waypoints:
                runtime.log(
                    f"[{tag}] 无法规划路径：起点 ({pose.x:.0f},{pose.y:.0f}) [{_cell_desc(grid, wg, pose.x, pose.y)}] "
                    f"→ 目标 ({gx_clamped:.0f},{gy_clamped:.0f}) [{_cell_desc(grid, wg, gx_clamped, gy_clamped)}] 不可达（目标在深海/障碍内或高差超限）。"
                )
                pub.publish(
                    active=True, task_name="minimap_goto", phase="unreachable",
                    status_text=f"目标不可达 ({gx_clamped:.0f}, {gy_clamped:.0f})",
                    island_id=cid, planet_name=planet_name, pano_w=pw, pano_h=ph, tile_px=float(res_px),
                    pose=pose.snapshot(), current_path=(), target_xy=(gx_clamped, gy_clamped),
                    trees=active_trees, overrides_revision=ov_rev, force=True,
                )
                return path, snapped

            dist_m = _path_length_meters(path, px_per_m)
            jump_n = sum(1 for w in path.waypoints if w.jump)
            eta_s = dist_m / 3.4 + jump_n * 0.65
            runtime.log(
                f"[{tag}] {planet_name} | 起点 px=({pose.x:.0f},{pose.y:.0f}) [{_cell_desc(grid, wg, pose.x, pose.y)}] "
                f"→ 终点 px=({snapped[0]:.0f},{snapped[1]:.0f}) [{_cell_desc(grid, wg, snapped[0], snapped[1])}]："
                f"共 {len(path.waypoints)} 个路点、全长 {dist_m:.1f} m、A*代价 {path.total_cost:.1f}、跳跃点 {jump_n} 处，预计 {eta_s:.1f}s"
            )
            runtime.log(f"[路线明细] {_format_waypoints_detail(path.waypoints, grid, wg)}")
            pub.publish(
                active=True, task_name="minimap_goto", phase="navigating",
                status_text=f"前往 ({snapped[0]:.0f},{snapped[1]:.0f}) · 剩余 {dist_m:.1f}m ({jump_n}跳)",
                island_id=cid, planet_name=planet_name, pano_w=pw, pano_h=ph, tile_px=float(res_px),
                pose=pose.snapshot(), current_path=path.waypoints, target_xy=snapped,
                trees=active_trees, overrides_revision=ov_rev, force=True,
            )
            return path, snapped

        cur_path, goal_xy = _plan_route(tx, ty, "路线规划")
        wp_idx = 1 if len(cur_path.waypoints) >= 2 else 0
        reached_count = 0
        leg_start_t = time.monotonic()
        last_tick_t = leg_start_t
        last_poll_t = leg_start_t
        last_progress_log_t = leg_start_t
        sprint_since: float | None = None
        jumper = JumpThrottler(cooldown_s=0.55)
        stall_det = StallDetector(min_dt=0.35, threshold=1.45, max_ticks=4)
        prev_frame = runtime.capture()
        stall_det.reset(frame=prev_frame, now=leg_start_t, reset_ticks=True)
        standby_until: float | None = (time.monotonic() + max(2.0, float(standby_sec))) if not cur_path.reachable else None

        while not runtime.stopped:
            now = time.monotonic()
            dt = max(0.01, min(0.25, now - last_tick_t))
            last_tick_t = now

            # 实时轮询小地图新点击目标：支持行走途中随时改点热重规划！
            if (now - last_poll_t) >= 0.14:
                last_poll_t = now
                latest = read_minimap_nav_target(runtime_base)
                if latest is not None and int(latest["seq"]) != active_seq:
                    if not latest["island_id"] or latest["island_id"] == cid:
                        active_seq = int(latest["seq"])
                        tx, ty = float(latest["x"]), float(latest["y"])
                        driver.move(0.0, 0.0)
                        cur_path, goal_xy = _plan_route(tx, ty, "路线重规划")
                        wp_idx = 1 if len(cur_path.waypoints) >= 2 else 0
                        leg_start_t = now
                        standby_until = (now + max(2.0, float(standby_sec))) if not cur_path.reachable else None
                        stall_det.reset(frame=prev_frame, now=now, reset_ticks=True)

            if standby_until is not None:
                driver.release_all()
                rem_wait = standby_until - now
                if rem_wait <= 0.0:
                    break
                pub.publish(
                    active=True, task_name="minimap_goto", phase="standby",
                    status_text=f"已就绪（{rem_wait:.0f}s 内继续点击小地图可立即前往新目标）",
                    island_id=cid, planet_name=planet_name, pano_w=pw, pano_h=ph, tile_px=float(res_px),
                    pose=pose.snapshot(), current_path=(), target_xy=goal_xy,
                    trees=active_trees, overrides_revision=ov_rev,
                )
                runtime.sleep(0.12)
                continue

            if (now - leg_start_t) > float(max_leg_sec):
                driver.release_all()
                runtime.log(f"[定点超时] 单段寻路超过 {max_leg_sec:.0f}s，停止当前目标并进入待命。")
                standby_until = now + min(10.0, max(0.0, float(standby_sec)))
                continue

            wps = cur_path.waypoints
            dist_goal = math.hypot(goal_xy[0] - pose.x, goal_xy[1] - pose.y)
            goal_tol = max(16.0, res_px * 0.78)
            if not wps or wp_idx >= len(wps) or dist_goal <= goal_tol:
                driver.release_all()
                reached_count += 1
                elapsed_leg = now - leg_start_t
                runtime.log(
                    f"[定点到达] 已抵达目标 px=({goal_xy[0]:.0f},{goal_xy[1]:.0f}) [{_cell_desc(grid, wg, goal_xy[0], goal_xy[1])}]，"
                    f"当前估计位姿=({pose.x:.0f},{pose.y:.0f})，误差={dist_goal / px_per_m:.2f} m，耗时={elapsed_leg:.1f}s。"
                )
                if float(standby_sec) <= 0.0:
                    return MinimapGotoResult(True, island_id=cid, reached_targets=reached_count, final_xy=(pose.x, pose.y), reason="arrived")
                standby_until = now + float(standby_sec)
                pub.publish(
                    active=True, task_name="minimap_goto", phase="arrived",
                    status_text=f"已到达 ({goal_xy[0]:.0f},{goal_xy[1]:.0f}) · 点击小地图可继续导航",
                    island_id=cid, planet_name=planet_name, pano_w=pw, pano_h=ph, tile_px=float(res_px),
                    pose=pose.snapshot(), current_path=(), target_xy=goal_xy,
                    trees=active_trees, overrides_revision=ov_rev, force=True,
                )
                continue

            # 推进已跨过的中间路点。
            wp_tol = max(18.0, res_px * 0.92)
            while wp_idx < len(wps) - 1 and math.hypot(wps[wp_idx].x - pose.x, wps[wp_idx].y - pose.y) <= wp_tol:
                wp_idx += 1

            wp = wps[wp_idx]
            prev_wp = wps[max(0, wp_idx - 1)]
            dist_wp = math.hypot(wp.x - pose.x, wp.y - pose.y)
            target_yaw = _bearing_deg(pose.x, pose.y, wp.x, wp.y)
            yaw_err = _angle_diff_deg(pose.yaw_deg, target_yaw)

            dpp = max(0.03, float(pose.config.deg_per_mouse_px))
            turn_dx = 0
            if abs(yaw_err) >= 2.2:
                gain = 0.72 if abs(yaw_err) > 28.0 else 0.50
                turn_dx = int(max(-190, min(190, round((yaw_err / dpp) * gain))))

            pose.unlock_camera()
            if turn_dx != 0:
                driver.turn(turn_dx, 0)
            fwd_cmd = 1.0 if abs(yaw_err) <= 58.0 else 0.0
            need_jump_here = (
                (bool(getattr(prev_wp, "jump", False)) and math.hypot(pose.x - prev_wp.x, pose.y - prev_wp.y) <= res_px * 1.5)
                or (bool(wp.jump) and dist_wp <= res_px * 1.45)
            )
            want_sprint = (
                fwd_cmd > 0.5
                and abs(yaw_err) <= 18.0
                and dist_goal >= res_px * 3.5
                and not need_jump_here
            )

            cur_frame = runtime.capture()
            driver.set_sprint(want_sprint, frame=cur_frame, now=now)
            sprinting_now = driver.sprint_controller.is_active(cur_frame) if cur_frame is not None else False
            if sprinting_now:
                sprint_since = now if sprint_since is None else sprint_since
            else:
                sprint_since = None

            driver.move(fwd_cmd, 0.0)
            if fwd_cmd > 0.5 and (need_jump_here or (cur_frame is not None and has_jump_prompt(
                cur_frame, horizontal_scale=getattr(runtime, "capture_horizontal_scale", 1.0)
            ))):
                jump_b = (getattr(driver.adapter, "bindings", {}) or {}).get("jump")
                jumper.try_jump(driver.adapter, jump_b, now=now)

            pose.predict_motion(
                dt, move_forward=fwd_cmd, move_right=0.0, sprinting=sprinting_now,
                dx_mouse=float(turn_dx), sprint_age_s=(None if sprint_since is None else (now - sprint_since)),
            )
            if turn_dx == 0:
                pose.lock_camera(True)
            pose.observe_visual_frame(
                cur_frame, dt, horizontal_scale=getattr(runtime, "capture_horizontal_scale", 1.0),
            )

            stalled = False
            if fwd_cmd > 0.5 and cur_frame is not None:
                stalled, mot = stall_det.update_frame(cur_frame, now, scene_motion)
                if mot is not None and mot < 1.6 and jumper.can_jump(now):
                    # 碰到小台阶时先尝试一次起跳脱困。
                    jump_b = (getattr(driver.adapter, "bindings", {}) or {}).get("jump")
                    jumper.try_jump(driver.adapter, jump_b, now=now)
            else:
                stall_det.clear_frame()
            prev_frame = cur_frame

            rem_m = _remaining_meters(pose.x, pose.y, wps, wp_idx, px_per_m)
            rem_jumps = sum(1 for w in wps[max(0, wp_idx - 1):] if w.jump)
            pub.publish(
                active=True, task_name="minimap_goto", phase="navigating",
                status_text=f"路点 {wp_idx + 1}/{len(wps)} · 剩余 {rem_m:.1f}m ({rem_jumps}跳)",
                island_id=cid, planet_name=planet_name, pano_w=pw, pano_h=ph, tile_px=float(res_px),
                pose=pose.snapshot(), current_path=wps[max(0, wp_idx - 1):], target_xy=goal_xy,
                trees=active_trees, overrides_revision=ov_rev,
            )
            if (now - last_progress_log_t) >= 2.0:
                last_progress_log_t = now
                runtime.log(
                    f"[寻路进度] 当前 px=({pose.x:.0f},{pose.y:.0f}) [{_cell_desc(grid, wg, pose.x, pose.y)}], "
                    f"航向={pose.yaw_deg:.0f}° → 路点 #{wp_idx}/{len(wps) - 1} ({wp.x:.0f},{wp.y:.0f})，剩余 {rem_m:.1f} m"
                )

            reprobe_dec = pose.should_reprobe_map(now_sec=now, hard_stalled=stalled)
            if reprobe_dec.should_reprobe:
                driver.release_all()
                pose.mark_reprobe_attempt(now_sec=now)
                if stalled:
                    u_cell = grid.world_to_cell(prev_wp.x, prev_wp.y)
                    v_cell = grid.world_to_cell(wp.x, wp.y)
                    if u_cell != v_cell:
                        edge_key = (u_cell, v_cell)
                        edge_fail_counts[edge_key] = edge_fail_counts.get(edge_key, 0) + 1
                        if edge_fail_counts[edge_key] >= 2:
                            blocked_edges.add(edge_key)
                            runtime.log(f"[闭环避障] 边 {u_cell}→{v_cell} 连续受阻，已临时封边绕行。")
                anc = _locate_player_anchor(
                    runtime, pano_cache, h_rect, session=session, self_name=self_name,
                    planet_name=planet_name, predicted_xy=(pose.x, pose.y), coord_mapper=coord_mapper,
                )
                if anc is not None:
                    pose.apply_map_anchor(anc.x, anc.y, anc.yaw_deg, allow_online_cal=True, now_sec=time.monotonic(), yaw_known=bool(anc.yaw_known))
                    if pose.last_online_cal_updated:
                        cal.update(pose.calibration_dict())
                        try:
                            store.save_calibration(cid, cal)
                        except OSError:
                            pass
                    runtime.log(
                        f"[闭环纠偏] 原因={reprobe_dec.reason}，M图重定位至 ({anc.x:.0f},{anc.y:.0f}) "
                        f"[{_cell_desc(grid, wg, anc.x, anc.y)}]，航向={pose.yaw_deg:.1f}°"
                    )
                    cur_path, goal_xy = _plan_route(tx, ty, "纠偏重规划")
                    wp_idx = 1 if len(cur_path.waypoints) >= 2 else 0
                    standby_until = (time.monotonic() + max(2.0, float(standby_sec))) if not cur_path.reachable else None
                stall_det.reset(frame=runtime.capture(), now=time.monotonic(), reset_ticks=True)
                last_tick_t = time.monotonic()
                continue

            runtime.sleep(0.055)

        return MinimapGotoResult(reached_count > 0, island_id=cid, reached_targets=reached_count, final_xy=(pose.x, pose.y), reason="ok" if reached_count > 0 else "standby_done")
    finally:
        driver.release_all()
        pub.close(phase="idle", status_text=f"{planet_name} (定点完成)")


@agent_action("maapetit.minimap_goto")
class MinimapGotoAction(CustomAction):
    """小地图点击定点寻路测试 CustomAction。"""

    def run(self, context, argv):
        params = parse_custom_param(getattr(argv, "custom_action_param", None), "小地图定点寻路参数")
        raw_x, raw_y = params.get("target_x"), params.get("target_y")
        tx = float(raw_x) if raw_x not in (None, "") else None
        ty = float(raw_y) if raw_y not in (None, "") else None
        standby = float(params.get("standby_sec", 25.0) if params.get("standby_sec") not in (None, "") else 25.0)
        runtime = Runtime(context)
        return run_minimap_goto(
            runtime,
            island_id=str(params.get("island_id") or ""),
            target_x=tx,
            target_y=ty,
            standby_sec=standby,
        ).succeeded


__all__ = ["MinimapGotoAction", "MinimapGotoResult", "run_minimap_goto"]
