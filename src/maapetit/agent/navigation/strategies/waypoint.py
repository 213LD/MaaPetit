"""单步 2D 全景路点 Pure Pursuit 策略（`NavStrategy` Protocol 实现，不独占 `while` 循环）。

组合 `GridPlanner | None` + `MapLocator`（含 `NullMapLocator`）+ 可选 `VisualOdometry2D`
+ 可选 `LocalAvoidance`：
- 在固定正北 `north_up_pano_px` 坐标系下推进 2D 粗路点（`+x` 向东对应 `+strafe`，`+y` 向南对应 `-fwd`）；
- 偏航超阈值自动重规划，2D 里程计累计漂移或锚点超时后输出 `probe_map` 交由外部安全开图校准；
- 外部通过 `sync_map_pose(pose, now)` 回填真实位姿并清零漂移；
- **星海航行岛无地图安全降级**：当 `planner is None` / `not planner.ready` / `locator` 为
  `NullMapLocator` / `pose.mode == "null"` 时，按 `no_map_behavior` 返回
  `abort(reason="no_map_in_zone")`（或 `pause`/`move`），绝不抛异常。
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any, Literal

from ..avoidance import LocalAvoidance
from ..grid_planner import GridPlanner
from ..map_panorama import NullMapLocator
from ..models import MapLocator, MapPose, MotionState, NavDecision, OdometryTracker, TerrainMask, TerrainProvider


@dataclass(frozen=True)
class WaypointConfig:
    """2D 粗路点跟踪、偏航重规划、漂移校准与无地图降级配置。"""

    lookahead_px: float = 28.0
    waypoint_radius_px: float = 14.0
    arrival_radius_px: float = 18.0
    max_deviation_px: float = 42.0
    max_drift_px: float = 95.0
    max_probe_age_s: float = 45.0
    probe_cooldown_s: float = 5.0
    no_map_behavior: Literal["abort", "pause", "move"] = "abort"
    enable_sprint: bool = True
    sprint_min_dist_px: float = 48.0
    allow_diagonal: bool = True
    snap_radius_cells: int = 4
    clearance_weight: float = 0.35


class WaypointStrategy:
    """单步 2D 路点 Pure Pursuit 策略（满足 `NavStrategy` Protocol）。"""

    def __init__(
        self,
        goal_xy: tuple[float, float] | None = None,
        *,
        planner: GridPlanner | None = None,
        locator: MapLocator | None = None,
        odometry: OdometryTracker | None = None,
        terrain_provider: TerrainProvider | None = None,
        avoidance: LocalAvoidance | None = None,
        config: WaypointConfig | None = None,
    ) -> None:
        self.goal_xy: tuple[float, float] | None = (
            (float(goal_xy[0]), float(goal_xy[1])) if goal_xy is not None else None
        )
        self.planner = planner
        self.locator = locator
        self.odometry = odometry
        self.terrain_provider = terrain_provider
        self.avoidance = avoidance
        self.config: WaypointConfig = WaypointConfig() if config is None else config

        self.pos_xy: tuple[float, float] | None = None
        self.path: list[tuple[float, float]] = []
        self.wp_idx: int = 0
        self.drift_px: float = 0.0
        self.last_pose: MapPose | None = None
        self.replan_count: int = 0
        self._no_map_zone: bool = False
        self._last_now: float | None = None
        self._last_sync_at: float | None = None
        self._last_probe_req_at: float = -1e9
        self._sprinting: bool = False

    def set_goal(self, goal_xy: tuple[float, float] | None) -> None:
        self.goal_xy = (float(goal_xy[0]), float(goal_xy[1])) if goal_xy is not None else None
        self.path = []
        self.wp_idx = 0

    def sync_map_pose(self, pose: MapPose, now: float | None = None) -> None:
        """同步外部 `MapLocator.locate(...)` 产出的 `MapPose`，校准位置并清零累计漂移。"""
        self.last_pose = pose
        if pose.mode == "null" or pose.zone == "star_sea":
            self._no_map_zone = True
            self._sprinting = False
            return
        if pose.x is None or pose.y is None:
            return
        px, py = float(pose.x), float(pose.y)
        if not (math.isfinite(px) and math.isfinite(py)):
            return
        self._no_map_zone = False
        self.pos_xy = (px, py)
        self.drift_px = 0.0
        if now is not None:
            self._last_sync_at = float(now)
        elif self._last_now is not None:
            self._last_sync_at = self._last_now
        if self.odometry is not None:
            set_pose_fn = getattr(self.odometry, "set_pose", None)
            if callable(set_pose_fn):
                set_pose_fn(px, py, clear_drift=True)
        # 锚定校准后若已有目标且尚未规划或明显偏航，立即更新路径缓存。
        if self.goal_xy is not None and self.planner is not None and self.planner.ready:
            # 保留上一个路点 wp_idx - 1 作为当前活动走廊线段起点，避免推进 wp_idx 后误判偏航。
            rem = self.path[max(0, self.wp_idx - 1) :] if self.path else []
            replanned, new_path = self.planner.replan_if_deviated(
                self.pos_xy,
                self.goal_xy,
                rem,
                max_deviation_px=self.config.max_deviation_px,
                allow_diagonal=self.config.allow_diagonal,
                snap_radius_cells=self.config.snap_radius_cells,
                clearance_weight=self.config.clearance_weight,
            )
            if replanned:
                self.path = new_path
                self.wp_idx = 0
                self.replan_count += 1

    def reset(self) -> None:
        self.pos_xy = None
        self.path = []
        self.wp_idx = 0
        self.drift_px = 0.0
        self.last_pose = None
        self.replan_count = 0
        self._no_map_zone = False
        self._last_now = None
        self._last_sync_at = None
        self._last_probe_req_at = -1e9
        self._sprinting = False
        if self.odometry is not None:
            self.odometry.reset()
        if self.avoidance is not None:
            self.avoidance.reset()

    def _no_map_decision(self) -> NavDecision:
        self._sprinting = False
        beh = self.config.no_map_behavior
        if beh == "pause":
            return NavDecision(kind="pause", reason="no_map_in_zone")
        if beh == "move":
            return NavDecision(kind="move", fwd=0.5, reason="no_map_in_zone")
        return NavDecision(kind="abort", reason="no_map_in_zone")

    def _select_lookahead_point(self, pos: tuple[float, float]) -> tuple[float, float]:
        la = max(1.0, float(self.config.lookahead_px))
        for i in range(self.wp_idx, len(self.path)):
            pt = self.path[i]
            if math.hypot(pt[0] - pos[0], pt[1] - pos[1]) >= la:
                return pt
        return self.path[-1]

    def step(self, frame: Any, now: float) -> NavDecision:
        """单步推进 2D 里程计、检查漂移/偏航并输出 Pure Pursuit 移动指令。"""
        now_f = float(now)
        dt = 0.0 if self._last_now is None else max(0.0, now_f - self._last_now)
        self._last_now = now_f

        # 星海航行岛或无栅格区域：安全降级，绝不崩溃也不反复请求打开无效地图。
        if (
            self._no_map_zone
            or isinstance(self.locator, NullMapLocator)
            or self.planner is None
            or not self.planner.ready
        ):
            return self._no_map_decision()

        if self.goal_xy is None:
            self._sprinting = False
            return NavDecision(kind="pause", reason="no_goal")

        motion = (
            self.odometry.step(frame, dt, sprinting=self._sprinting)
            if (self.odometry is not None and frame is not None)
            else MotionState()
        )
        if self.pos_xy is not None and (motion.dx != 0.0 or motion.dy != 0.0):
            self.pos_xy = (self.pos_xy[0] + float(motion.dx), self.pos_xy[1] + float(motion.dy))
            self.drift_px += float(math.hypot(motion.dx, motion.dy))

        if self.pos_xy is None:
            self._sprinting = False
            self._last_probe_req_at = now_f
            return NavDecision(kind="probe_map", reason="pose_uninitialized")

        if (now_f - self._last_probe_req_at) >= self.config.probe_cooldown_s:
            if self.drift_px >= self.config.max_drift_px:
                self._sprinting = False
                self._last_probe_req_at = now_f
                return NavDecision(kind="probe_map", reason="drift_exceeded")
            if self._last_sync_at is not None and (now_f - self._last_sync_at) >= self.config.max_probe_age_s:
                self._sprinting = False
                self._last_probe_req_at = now_f
                return NavDecision(kind="probe_map", reason="pose_stale")

        if self.terrain_provider is not None and self.avoidance is not None and frame is not None:
            terrain = self.terrain_provider.analyze(frame, near_coast_end=False)
            avoid_dec = self.avoidance.decide(
                terrain,
                stalled=motion.stalled,
                hard_stalled=motion.hard_stalled,
                near_coast_end=False,
                now=now_f,
            )
            if avoid_dec is not None:
                self._sprinting = False
                return avoid_dec
        elif self.avoidance is not None and (motion.stalled or motion.hard_stalled):
            avoid_dec = self.avoidance.decide(
                TerrainMask(),
                stalled=motion.stalled,
                hard_stalled=motion.hard_stalled,
                near_coast_end=False,
                now=now_f,
            )
            if avoid_dec is not None:
                self._sprinting = False
                return avoid_dec
        elif motion.hard_stalled:
            self._sprinting = False
            return NavDecision(kind="turn_around", reason="hard_stalled")

        dist_goal = float(math.hypot(self.goal_xy[0] - self.pos_xy[0], self.goal_xy[1] - self.pos_xy[1]))
        if dist_goal <= self.config.arrival_radius_px:
            self._sprinting = False
            return NavDecision(kind="arrived", reason="goal_reached")

        # 保留上一个路点 wp_idx - 1 作为当前活动走廊线段起点，防止正常直行/过拐点后每帧无限重规划。
        rem = self.path[max(0, self.wp_idx - 1) :] if self.path else []
        replanned, new_path = self.planner.replan_if_deviated(
            self.pos_xy,
            self.goal_xy,
            rem,
            max_deviation_px=self.config.max_deviation_px,
            allow_diagonal=self.config.allow_diagonal,
            snap_radius_cells=self.config.snap_radius_cells,
            clearance_weight=self.config.clearance_weight,
        )
        if replanned:
            self.path = new_path
            self.wp_idx = 0
            self.replan_count += 1

        if not self.path:
            self._sprinting = False
            return NavDecision(kind="abort", reason="path_unreachable")

        grid = self.planner.grid
        goal_walkable = bool(grid is not None and grid.is_walkable_px(self.goal_xy[0], self.goal_xy[1]))
        if not goal_walkable and grid is not None:
            snap_tol = max(
                float(self.config.max_deviation_px),
                float(max(0, int(self.config.snap_radius_cells)) + 1) * float(grid.resolution_px),
            )
            end_pt = self.path[-1]
            if (
                math.hypot(self.pos_xy[0] - end_pt[0], self.pos_xy[1] - end_pt[1]) <= self.config.arrival_radius_px
                and math.hypot(end_pt[0] - self.goal_xy[0], end_pt[1] - self.goal_xy[1]) <= snap_tol
            ):
                # 原始 goal_xy 位于障碍/膨胀边距内且已抵达最近吸附可行走格，直接判定到达，严禁朝死墙硬冲。
                self._sprinting = False
                return NavDecision(kind="arrived", reason="snapped_goal_reached")

        while (
            self.wp_idx < len(self.path) - 1
            and math.hypot(
                self.path[self.wp_idx][0] - self.pos_xy[0],
                self.path[self.wp_idx][1] - self.pos_xy[1],
            )
            <= self.config.waypoint_radius_px
        ):
            self.wp_idx += 1

        target = self._select_lookahead_point(self.pos_xy)
        dx = target[0] - self.pos_xy[0]
        dy = target[1] - self.pos_xy[1]
        dist_t = float(math.hypot(dx, dy))
        if dist_t <= 1e-4:
            if not goal_walkable:
                self._sprinting = False
                return NavDecision(kind="arrived", reason="snapped_goal_reached")
            # 仅当原始 goal_xy 本身可行走时，末端半格误差才直指精确 goal_xy。
            dx = self.goal_xy[0] - self.pos_xy[0]
            dy = self.goal_xy[1] - self.pos_xy[1]
            dist_t = max(1e-4, float(math.hypot(dx, dy)))

        # 正北朝上全景系：+x 向东（右 +strafe），+y 向南（下 -fwd）。
        strafe = float(max(-1.0, min(1.0, dx / dist_t)))
        fwd = float(max(-1.0, min(1.0, -dy / dist_t)))
        want_sprint = bool(
            self.config.enable_sprint
            and dist_goal >= self.config.sprint_min_dist_px
            and not motion.stalled
        )
        self._sprinting = want_sprint
        return NavDecision(
            kind="move",
            fwd=fwd,
            strafe=strafe,
            want_sprint=want_sprint,
            reason="follow_waypoint",
        )


__all__ = ["WaypointConfig", "WaypointStrategy"]
