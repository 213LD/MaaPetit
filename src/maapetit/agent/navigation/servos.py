"""纯单步闭环视觉伺服状态机集合（零抓帧、零键鼠 I/O、零 `action/*` 反向依赖）。

收纳两个可复用连续伺服控制器（均由 `navigation.avoidance` 薄 re-export 保持向后兼容）：
- `PierGlideServo`：连续斜向看桥滑行绕过木栈桥（吸收上游 `8867455 -> b4743d0`）。
- `SmoothTurnServo`：海岸两端岩石/尽头提前识别后的 S-curve 平滑连续转镜 180° 掉头伺服，
  避免生硬 `210 dx` 大步猛甩过转或撞墙卡死。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal


# --- 木栈桥连续斜向滑行伺服 ---


@dataclass(frozen=True)
class PierGlideConfig:
    """连续斜向看桥滑行（`PierGlideServo`）参数配置（基准 `1280×720`，运行时等比缩放）。"""

    ref_w: int = 1280
    ref_h: int = 720
    player_x: float = 640.0
    player_feet_y: float = 420.0
    hug_min_x: float = 50.0
    clear_margin_x: float = 75.0
    close_pause_y: float = 265.0
    beside_y: float = 310.0
    trailing_pass_offset_y: float = 20.0
    near_feet_backup_px: int = 2500
    backup_s: float = 0.30
    min_pier_total_px: int = 3500
    trailing_min_fwd_s: float = 0.45
    exit_beside_min_fwd_s: float = 0.65
    exit_blind_min_fwd_s: float = 1.75
    pass_timeout_s: float = 6.0
    return_timeout_s: float = 3.0
    stall_motion_thresh: float = 1.3
    stall_grace_s: float = 0.25
    max_stall_ticks: int = 6
    return_ocean_ratio: float = 0.14
    return_lane_err_px: float = 65.0
    return_front_ocean_ratio: float = 0.28
    final_min_ocean_ratio: float = 0.05


@dataclass(frozen=True)
class PierGlideStep:
    """`PierGlideServo` 单步输出：逻辑按键集合由外层映射到 `adapter.bindings` 增量下发。"""

    stage: Literal["backup", "pass", "return", "done", "failed"]
    keys: frozenset[str] = frozenset()
    reason: str = ""
    backup_s: float = 0.0
    reacquired: bool = False


class PierGlideServo:
    """连续斜向看桥滑行单步闭环伺服状态机（吸收上游 `8867455 -> b4743d0`，零镜头旋转）。

    三阶段严格无阻塞：
    - `backup`（Stage 0）：脚边贴靠（`near_feet_px >= 2500`，按面积缩放）先斜退 `backward + inland` `0.30s`；
    - `pass`（Stage 1）：紧贴木栈桥内陆侧边缘滑行（`50..75px` 滞回防抖），满足尾缘过脚
      （`pier_top_y >= feet_y + 20` 且 `forward_s >= 0.45s`）或桥出视野前移兜底即切 `return`；
    - `return`（Stage 2）：`forward + seaward` 平滑斜向返海（若桥仍挡先纯 `forward`），
      回线（`ocean_ratio >= 0.14` 且 `on_lane`）或 `front_ocean_ratio >= 0.28` 即完成。
    """

    def __init__(
        self,
        ocean_side: str,
        config: PierGlideConfig | None = None,
        *,
        near_feet_px: int = 0,
        frame_shape: tuple[int, int] = (720, 1280),
    ) -> None:
        if ocean_side not in ("left", "right"):
            raise ValueError(f"ocean_side must be 'left' or 'right', got {ocean_side!r}")
        self.ocean_side: str = ocean_side
        self.config: PierGlideConfig = PierGlideConfig() if config is None else config
        self.stage: Literal["backup", "pass", "return", "done", "failed"] = "pass"
        self.forward_s: float = 0.0
        self.seen_pier_beside: bool = False
        self.stall_ticks: int = 0
        self.reacquired: bool = False
        self._last_keys: frozenset[str] = frozenset()
        self._pass_start_at: float | None = None
        self._pass_last_at: float | None = None
        self._return_start_at: float | None = None
        self.reset(near_feet_px=near_feet_px, frame_shape=frame_shape)

    def _scales(self, frame_shape: tuple[int, int]) -> tuple[float, float, float]:
        fh = max(1, int(frame_shape[0]))
        fw = max(1, int(frame_shape[1]))
        sx = float(fw) / float(max(1, self.config.ref_w))
        sy = float(fh) / float(max(1, self.config.ref_h))
        return (sx, sy, sx * sy)

    def needs_initial_backup(
        self,
        near_feet_px: int,
        *,
        frame_shape: tuple[int, int] = (720, 1280),
    ) -> bool:
        """判断初始帧脚边木桥像素是否达到斜退门槛（相对 `1280×720` 按面积缩放）。"""
        _, _, area_scale = self._scales(frame_shape)
        thr = max(1, int(round(float(self.config.near_feet_backup_px) * area_scale)))
        return int(near_feet_px) >= thr

    def reset(
        self,
        *,
        near_feet_px: int = 0,
        frame_shape: tuple[int, int] = (720, 1280),
    ) -> None:
        """重置伺服状态；若 `near_feet_px` 超门槛则从 `backup` 阶段起步。"""
        self.stage = "backup" if self.needs_initial_backup(near_feet_px, frame_shape=frame_shape) else "pass"
        self.forward_s = 0.0
        self.seen_pier_beside = False
        self.stall_ticks = 0
        self.reacquired = False
        self._last_keys = frozenset()
        self._pass_start_at = None
        self._pass_last_at = None
        self._return_start_at = None

    def begin_backup(self) -> PierGlideStep:
        """产出 Stage 0 斜退指令并推进状态至 `pass`（不把斜退键带入 Stage 1 滞回）。"""
        self.stage = "pass"
        self._last_keys = frozenset()
        return PierGlideStep(
            stage="backup",
            keys=frozenset({"backward", "inland"}),
            reason="near_feet_backup",
            backup_s=float(self.config.backup_s),
        )

    def _inland_clearance(self, pier_state: Any, player_x: float) -> float | None:
        if self.ocean_side == "left":
            rx = getattr(pier_state, "pier_right_x", None)
            return (player_x - float(rx)) if rx is not None else None
        lx = getattr(pier_state, "pier_left_x", None)
        return (float(lx) - player_x) if lx is not None else None

    def step_pass(
        self,
        pier_state: Any,
        *,
        now: float,
        motion: float,
        frame_shape: tuple[int, int] = (720, 1280),
    ) -> PierGlideStep:
        """Stage 1 单步：连续斜向看桥滑行并检测双保险通过条件。"""
        if self.stage in ("done", "failed"):
            return PierGlideStep(stage=self.stage, keys=frozenset(), reacquired=self.reacquired)
        if self.stage == "backup":
            return self.begin_backup()
        cfg = self.config
        now_f = float(now)
        if self._pass_start_at is None:
            self._pass_start_at = now_f
            self._pass_last_at = now_f
            dt = 0.0
        else:
            prev_t = now_f if self._pass_last_at is None else self._pass_last_at
            dt = max(0.0, now_f - prev_t)
            self._pass_last_at = now_f
        if "forward" in self._last_keys:
            self.forward_s += dt

        sx, sy, area_scale = self._scales(frame_shape)
        player_x = cfg.player_x * sx
        feet_y = cfg.player_feet_y * sy
        hug_min_x = cfg.hug_min_x * sx
        clear_margin_x = cfg.clear_margin_x * sx
        close_pause_y = cfg.close_pause_y * sy
        beside_y = cfg.beside_y * sy
        trail_off_y = cfg.trailing_pass_offset_y * sy
        min_total = max(1, int(round(float(cfg.min_pier_total_px) * area_scale)))

        total_px = int(getattr(pier_state, "total_px", 0) or 0)
        top_y = getattr(pier_state, "pier_top_y", None)
        bot_y = getattr(pier_state, "pier_bottom_y", None)
        blocking = bool(getattr(pier_state, "blocking_center", False))

        has_pier = total_px >= min_total
        if has_pier and bot_y is not None and float(bot_y) >= beside_y:
            self.seen_pier_beside = True

        trailing_passed = (
            has_pier
            and top_y is not None
            and float(top_y) >= (feet_y + trail_off_y)
            and self.forward_s >= cfg.trailing_min_fwd_s
        )
        exited_after_pass = (not has_pier) and (
            (self.seen_pier_beside and self.forward_s >= cfg.exit_beside_min_fwd_s)
            or self.forward_s >= cfg.exit_blind_min_fwd_s
        )
        if trailing_passed or exited_after_pass:
            self.stage = "return"
            self.stall_ticks = 0
            self._return_start_at = None
            keep_fwd = frozenset({"forward"})
            self._last_keys = keep_fwd
            return PierGlideStep(
                stage="return",
                keys=keep_fwd,
                reason="trailing_passed" if trailing_passed else "exited_after_pass",
            )

        clr = self._inland_clearance(pier_state, player_x)
        if not has_pier:
            # 坡道暂出画面侧边时保持纯前进越过桥身，防止过早向海回拐撞回桥腰（上游 eaa3086）。
            want = frozenset({"forward"})
            reason = "pier_out_of_view_forward"
        else:
            pier_close = blocking or (bot_y is not None and float(bot_y) >= close_pause_y)
            if clr is not None and clr < hug_min_x:
                want = frozenset({"inland"}) if pier_close else frozenset({"forward", "inland"})
                reason = "sidestep_close" if pier_close else "glide_diagonal"
            elif clr is not None and clr < clear_margin_x and "inland" in self._last_keys:
                # 50..75px 滞回带：继续斜向微调直至拿满安全边距，消除单帧抖动。
                want = frozenset({"forward", "inland"})
                reason = "glide_hysteresis"
            else:
                want = frozenset({"forward"})
                reason = "pass_clear_forward"

        elapsed = now_f - self._pass_start_at
        if float(motion) < cfg.stall_motion_thresh and elapsed >= cfg.stall_grace_s:
            self.stall_ticks += 1
        else:
            self.stall_ticks = 0
        if self.stall_ticks >= int(cfg.max_stall_ticks):
            self.stage = "failed"
            self._last_keys = frozenset()
            return PierGlideStep(stage="failed", keys=frozenset(), reason="pass_stalled")
        if elapsed >= cfg.pass_timeout_s:
            self.stage = "failed"
            self._last_keys = frozenset()
            return PierGlideStep(stage="failed", keys=frozenset(), reason="pass_timeout")

        self._last_keys = want
        return PierGlideStep(stage="pass", keys=want, reason=reason)

    def step_return(
        self,
        pier_state: Any,
        *,
        now: float,
        motion: float,
        ocean_ratio: float,
        steer_err_x: float | None,
        front_ocean_ratio: float = 0.0,
        frame_shape: tuple[int, int] = (720, 1280),
    ) -> PierGlideStep:
        """Stage 2 单步：平滑斜向返海（`forward + seaward`）直至安全回到海岸线车道。"""
        if self.stage in ("done", "failed"):
            return PierGlideStep(stage=self.stage, keys=frozenset(), reacquired=self.reacquired)
        cfg = self.config
        now_f = float(now)
        if self._return_start_at is None:
            self._return_start_at = now_f

        sx, sy, area_scale = self._scales(frame_shape)
        feet_y = cfg.player_feet_y * sy
        lane_err = cfg.return_lane_err_px * sx
        min_total = max(1, int(round(float(cfg.min_pier_total_px) * area_scale)))

        total_px = int(getattr(pier_state, "total_px", 0) or 0)
        top_y = getattr(pier_state, "pier_top_y", None)
        blocking = bool(getattr(pier_state, "blocking_center", False))

        on_lane = steer_err_x is not None and (
            (self.ocean_side == "left" and float(steer_err_x) >= -lane_err)
            or (self.ocean_side == "right" and float(steer_err_x) <= lane_err)
        )
        if (
            (float(ocean_ratio) >= cfg.return_ocean_ratio and on_lane)
            or float(front_ocean_ratio) >= cfg.return_front_ocean_ratio
        ) and not blocking:
            self.stage = "done"
            self.reacquired = True
            self._last_keys = frozenset()
            return PierGlideStep(
                stage="done", keys=frozenset(), reason="shoreline_reacquired", reacquired=True
            )

        pier_still_blocking = (
            total_px >= min_total
            and top_y is not None
            and float(top_y) < feet_y
            and blocking
        )
        want = frozenset({"forward"}) if pier_still_blocking else frozenset({"forward", "seaward"})
        reason = "return_clear_pier_forward" if pier_still_blocking else "return_diagonal_seaward"

        elapsed = now_f - self._return_start_at
        if float(motion) < cfg.stall_motion_thresh and elapsed >= cfg.stall_grace_s:
            self.stall_ticks += 1
        else:
            self.stall_ticks = 0
        if self.stall_ticks >= int(cfg.max_stall_ticks):
            self.stage = "done"
            self.reacquired = False
            self._last_keys = frozenset()
            return PierGlideStep(stage="done", keys=frozenset(), reason="return_stalled", reacquired=False)
        if elapsed >= cfg.return_timeout_s:
            self.stage = "done"
            self.reacquired = False
            self._last_keys = frozenset()
            return PierGlideStep(stage="done", keys=frozenset(), reason="return_timeout", reacquired=False)

        self._last_keys = want
        return PierGlideStep(stage="return", keys=want, reason=reason)

    def step(
        self,
        pier_state: Any,
        *,
        now: float,
        motion: float,
        ocean_ratio: float = 0.0,
        steer_err_x: float | None = None,
        front_ocean_ratio: float = 0.0,
        frame_shape: tuple[int, int] = (720, 1280),
    ) -> PierGlideStep:
        """统一单步调度入口，按当前 `stage` 自动分派 `backup` / `pass` / `return`。"""
        if self.stage == "backup":
            return self.begin_backup()
        if self.stage == "pass":
            return self.step_pass(pier_state, now=now, motion=motion, frame_shape=frame_shape)
        if self.stage == "return":
            return self.step_return(
                pier_state,
                now=now,
                motion=motion,
                ocean_ratio=ocean_ratio,
                steer_err_x=steer_err_x,
                front_ocean_ratio=front_ocean_ratio,
                frame_shape=frame_shape,
            )
        return PierGlideStep(stage=self.stage, keys=frozenset(), reacquired=self.reacquired)


# --- 海岸尽头岩石平滑连续转镜掉头伺服 ---


@dataclass(frozen=True)
class SmoothTurnConfig:
    """S-curve 平滑连续 180° 转镜掉头参数配置（实机 `180° ≈ 1350~1650 dx`）。"""

    backoff_s: float = 0.18
    ramp_end_dx: int = 180
    ramp_min_dx: int = 75
    ramp_max_dx: int = 95
    cruise_end_dx: int = 620
    cruise_dx: int = 130
    post_cruise_dx: int = 110
    converge_start_dx: int = 560
    fine_min_dx: int = 35
    fine_max_dx: int = 85
    fine_kp: float = 0.30
    reverse_min_dx: int = 35
    reverse_max_dx: int = 55
    max_reverse_adjusts: int = 3
    min_turn_dx: int = 580
    max_total_dx: int = 2100
    max_duration_s: float = 4.8
    min_ocean_px: int = 20_000
    tight_err_px: float = 95.0
    edge_err_px: float = 125.0
    edge_confirm_frames: int = 2
    max_ahead_water: float = 0.28
    max_inland_ocean_ratio: float = 0.14
    rollback_max_step_dx: int = 105


@dataclass(frozen=True)
class SmoothTurnStep:
    """`SmoothTurnServo` 单步输出（由外层执行 `relative_camera(ctrl, yaw_dx, 0)` 或轻退）。"""

    action: Literal["backoff", "yaw", "rollback", "locked", "fallback"]
    yaw_dx: int = 0
    backoff_s: float = 0.0
    target_side: str = ""
    total_yaw_dx: int = 0
    reason: str = ""


def _score_turn_candidate(
    oc_px: int,
    ahead_w: float,
    has_ahead_coast: bool,
    steer_err_x: float | None,
) -> float:
    """评估候选掉头朝向质量：封顶海面像素收益，重奖前岸切向并惩罚偏角与前方深海。"""
    base = min(float(max(0, int(oc_px))), 180_000.0)
    ahead_bonus = 60_000.0 if has_ahead_coast else 0.0
    err_pen = abs(float(steer_err_x)) * 60.0 if steer_err_x is not None else 20_000.0
    aw = max(0.0, float(ahead_w))
    ahead_pen = 60_000.0 * min(1.0, aw) + 80_000.0 * max(0.0, aw - 0.28)
    return base + ahead_bonus - err_pen - ahead_pen


class SmoothTurnServo:
    """海岸两端岩石提前识别后的平滑连续 180° 转镜掉头伺服（纯状态机，零 I/O）。

    方向严格对齐 `CoastalFishingAction._turn_around` 与 `analyze_coastline`：
    - `old_ocean_side == "left"` → `new_side = "right"`, `turn_sign = -1`（向旧海侧左转，扫过开阔海面）；
    - `old_ocean_side == "right"` → `new_side = "left"`, `turn_sign = +1`（向旧海侧右转，扫过开阔海面）；
    - `steer_err_x > 0` 恒表示需右转（`dx > 0`），`steer_err_x < 0` 恒表示需左转（`dx < 0`），
      故 `steer_err_x * turn_sign < 0` 时即为轻微过头，触发限次小幅反向微修。
    """

    def __init__(
        self,
        old_ocean_side: str,
        config: SmoothTurnConfig | None = None,
        *,
        close_to_rock: bool = False,
        prefer_side_override: str | None = None,
    ) -> None:
        if old_ocean_side not in ("left", "right"):
            raise ValueError(f"old_ocean_side must be 'left' or 'right', got {old_ocean_side!r}")
        if prefer_side_override is not None and prefer_side_override not in ("left", "right"):
            raise ValueError(f"prefer_side_override must be 'left', 'right', or None, got {prefer_side_override!r}")
        self.old_ocean_side: str = old_ocean_side
        self.new_side: str = (
            prefer_side_override
            if prefer_side_override in ("left", "right")
            else ("right" if old_ocean_side == "left" else "left")
        )
        # 始终向旧海侧扫过开阔海面掉头（即使指定了目标侧，也以 old_ocean_side 决定旋转侧向）。
        self.turn_sign: int = -1 if old_ocean_side == "left" else 1
        self.config: SmoothTurnConfig = SmoothTurnConfig() if config is None else config

        self.stage: Literal["backoff", "turn", "rollback", "locked", "fallback"] = "turn"
        self.net_yaw_dx: int = 0
        self.max_progress_yaw_dx: int = 0
        self.total_abs_dx: int = 0
        self.step_count: int = 0
        self.reverse_adjusts: int = 0
        self.edge_confirm_streak: int = 0
        self.best_target: tuple[float, int, str] | None = None  # (score, net_yaw_dx, side)
        self.best_any: tuple[float, int, str] | None = None
        self.locked_side: str = self.new_side
        self._start_at: float | None = None
        self._rollback_goal: tuple[int, str, str] | None = None  # (target_yaw, side, reason)
        self._fallback_reason: str = "no_ocean_seen"
        self.reset(close_to_rock=close_to_rock)

    @property
    def progress_yaw_dx(self) -> int:
        """沿 `turn_sign` 目标掉头方向的净转动进度（`px`）。"""
        return int(self.net_yaw_dx * self.turn_sign)

    def reset(self, *, close_to_rock: bool = False) -> None:
        self.stage = "backoff" if close_to_rock else "turn"
        self.net_yaw_dx = 0
        self.max_progress_yaw_dx = 0
        self.total_abs_dx = 0
        self.step_count = 0
        self.reverse_adjusts = 0
        self.edge_confirm_streak = 0
        self.best_target = None
        self.best_any = None
        self.locked_side = self.new_side
        self._start_at = None
        self._rollback_goal = None
        self._fallback_reason = "no_ocean_seen"

    def _enter_rollback(self) -> SmoothTurnStep:
        # 仅允许回拉到已翻面的目标侧 best_target；严禁回拉 best_any 到 old_ocean_side，
        # 防止真机转镜尚未翻面时倒转回原侧却误报 locked 导致反复撞同一块巨石。
        if self.best_target is not None and self.best_target[2] != self.old_ocean_side:
            _, gy, gs = self.best_target
            self._rollback_goal = (gy, gs, "rollback_best_target")
            self.stage = "rollback"
            return self._step_rollback()
        self.stage = "fallback"
        self._fallback_reason = "target_side_not_seen" if self.best_any is not None else "no_ocean_seen"
        return SmoothTurnStep(
            action="fallback",
            target_side=self.old_ocean_side,
            total_yaw_dx=self.net_yaw_dx,
            reason=self._fallback_reason,
        )

    def _step_rollback(self) -> SmoothTurnStep:
        assert self._rollback_goal is not None
        target_yaw, cand_side, reason = self._rollback_goal
        delta = target_yaw - self.net_yaw_dx
        if delta == 0:
            self.stage = "locked"
            self.locked_side = cand_side
            return SmoothTurnStep(
                action="locked",
                yaw_dx=0,
                target_side=cand_side,
                total_yaw_dx=self.net_yaw_dx,
                reason=reason,
            )
        max_step = max(1, int(self.config.rollback_max_step_dx))
        mag = min(abs(delta), max_step)
        dx = mag if delta > 0 else -mag
        self.net_yaw_dx += dx
        self.total_abs_dx += mag
        self.step_count += 1
        return SmoothTurnStep(
            action="rollback",
            yaw_dx=dx,
            target_side=cand_side,
            total_yaw_dx=self.net_yaw_dx,
            reason=reason,
        )

    def _compute_s_curve_dx(
        self,
        *,
        obs_side: str | None,
        has_ahead_coast: bool,
        steer_err_x: float | None,
        inland_ocean_ratio: float = 0.0,
    ) -> tuple[int, str] | None:
        """计算 Stage 1 平滑单步 yaw；返回 `None` 表示反向微修超限应转入 `rollback`。"""
        cfg = self.config
        prog = max(0, self.progress_yaw_dx)
        in_converge = prog >= cfg.converge_start_dx or self.reverse_adjusts > 0

        # 收敛区（|yaw| >= 560 且见目标侧或前岸）：按 steer_err_x 比例减速微调 / 限次反向微修。
        # 若内陆侧仍有明显海面（inland_ocean_ratio >= 0.14），说明尚未彻底转离旧海岸，禁止反向倒退。
        if (
            in_converge
            and (obs_side == self.new_side or has_ahead_coast)
            and steer_err_x is not None
            and float(inland_ocean_ratio) < cfg.max_inland_ocean_ratio
        ):
            err = float(steer_err_x)
            signed_err = err * self.turn_sign
            if signed_err < 0.0:
                # 轻微过头：限制反向微修次数防在阈值附近来回震荡。
                if self.reverse_adjusts >= int(cfg.max_reverse_adjusts):
                    return None
                self.reverse_adjusts += 1
                mag = int(round(abs(err) * cfg.fine_kp))
                mag = max(int(cfg.reverse_min_dx), min(int(cfg.reverse_max_dx), mag))
                return (-self.turn_sign * mag, "fine_reverse_adjust")
            mag = int(round(abs(err) * cfg.fine_kp))
            mag = max(int(cfg.fine_min_dx), min(int(cfg.fine_max_dx), mag))
            rem = cfg.max_total_dx - prog
            if rem > 0:
                mag = min(mag, max(1, rem))
            return (self.turn_sign * mag, "fine_converge")

        if prog < cfg.ramp_end_dx:
            ratio = float(prog) / float(max(1, cfg.ramp_end_dx))
            mag = int(round(cfg.ramp_min_dx + (cfg.ramp_max_dx - cfg.ramp_min_dx) * ratio))
            tag = "ramp_up"
        elif prog < cfg.cruise_end_dx:
            mag = int(cfg.cruise_dx)
            tag = "cruise"
        else:
            mag = int(cfg.post_cruise_dx)
            tag = "search_slow"

        rem = cfg.max_total_dx - prog
        if rem > 0:
            mag = min(mag, rem)
        return (self.turn_sign * max(1, mag), tag)

    def step(
        self,
        *,
        now: float,
        obs_side: str | None = None,
        oc_px: int = 0,
        has_ahead_coast: bool = False,
        steer_err_x: float | None = None,
        ahead_w: float = 0.0,
        inland_ocean_ratio: float = 0.0,
        any_has_ahead_coast: bool | None = None,
        any_steer_err_x: float | None = None,
    ) -> SmoothTurnStep:
        """单步评估当前视角并输出 `backoff` / `yaw` / `rollback` / `locked` / `fallback`。"""
        if self.stage == "locked":
            return SmoothTurnStep(
                action="locked", target_side=self.locked_side, total_yaw_dx=self.net_yaw_dx, reason="already_locked"
            )
        if self.stage == "fallback":
            return SmoothTurnStep(
                action="fallback",
                target_side=self.old_ocean_side,
                total_yaw_dx=self.net_yaw_dx,
                reason=self._fallback_reason,
            )
        if self.stage == "backoff":
            self.stage = "turn"
            return SmoothTurnStep(
                action="backoff",
                backoff_s=float(self.config.backoff_s),
                target_side=self.new_side,
                total_yaw_dx=0,
                reason="close_to_rock_backoff",
            )
        if self.stage == "rollback":
            return self._step_rollback()

        cfg = self.config
        now_f = float(now)
        if self._start_at is None:
            self._start_at = now_f
        elapsed = now_f - self._start_at
        prog = self.progress_yaw_dx
        if prog > self.max_progress_yaw_dx:
            self.max_progress_yaw_dx = prog

        # 超过 min_turn_dx 后才记录候选与判定锁定，防止在旧海岸切向附近提前误锁；
        # 一旦跨过 min_turn_dx 后若因合法过头小幅反向微修，允许在微修滞回内继续锁定。
        if prog >= cfg.min_turn_dx or (self.max_progress_yaw_dx >= cfg.min_turn_dx and self.reverse_adjusts > 0):
            if int(oc_px) >= cfg.min_ocean_px and obs_side in ("left", "right"):
                if obs_side == self.new_side:
                    sc_t = _score_turn_candidate(oc_px, ahead_w, has_ahead_coast, steer_err_x)
                    if self.best_target is None or sc_t > self.best_target[0]:
                        self.best_target = (sc_t, self.net_yaw_dx, obs_side)
                    if self.best_any is None or sc_t > self.best_any[0]:
                        self.best_any = (sc_t, self.net_yaw_dx, obs_side)
                else:
                    a_ahead = has_ahead_coast if any_has_ahead_coast is None else bool(any_has_ahead_coast)
                    a_err = steer_err_x if any_steer_err_x is None else any_steer_err_x
                    sc_a = _score_turn_candidate(oc_px, ahead_w, a_ahead, a_err)
                    if self.best_any is None or sc_a > self.best_any[0]:
                        self.best_any = (sc_a, self.net_yaw_dx, obs_side)

            basic_ok = (
                obs_side == self.new_side
                and bool(has_ahead_coast)
                and steer_err_x is not None
                and float(ahead_w) <= cfg.max_ahead_water
                and float(inland_ocean_ratio) < cfg.max_inland_ocean_ratio
            )
            if basic_ok:
                abs_err = abs(float(steer_err_x))
                if abs_err <= cfg.tight_err_px:
                    self.stage = "locked"
                    self.locked_side = self.new_side
                    return SmoothTurnStep(
                        action="locked",
                        target_side=self.new_side,
                        total_yaw_dx=self.net_yaw_dx,
                        reason="tight_lock",
                    )
                if abs_err <= cfg.edge_err_px:
                    self.edge_confirm_streak += 1
                    if self.edge_confirm_streak >= max(1, int(cfg.edge_confirm_frames)):
                        self.stage = "locked"
                        self.locked_side = self.new_side
                        return SmoothTurnStep(
                            action="locked",
                            target_side=self.new_side,
                            total_yaw_dx=self.net_yaw_dx,
                            reason="edge_confirmed_lock",
                        )
                    # 边缘区首帧先稳镜复核 1 帧，避免继续推镜越过安全切向窗。
                    return SmoothTurnStep(
                        action="yaw",
                        yaw_dx=0,
                        target_side=self.new_side,
                        total_yaw_dx=self.net_yaw_dx,
                        reason="edge_confirm_wait",
                    )
            self.edge_confirm_streak = 0

        max_abs_budget = int(round(cfg.max_total_dx * 1.35))
        if prog >= cfg.max_total_dx or elapsed >= cfg.max_duration_s or self.total_abs_dx >= max_abs_budget:
            return self._enter_rollback()

        cmd = self._compute_s_curve_dx(
            obs_side=obs_side,
            has_ahead_coast=bool(has_ahead_coast),
            steer_err_x=steer_err_x,
            inland_ocean_ratio=float(inland_ocean_ratio),
        )
        if cmd is None:
            return self._enter_rollback()
        dx, reason = cmd
        self.net_yaw_dx += dx
        self.total_abs_dx += abs(dx)
        self.step_count += 1
        return SmoothTurnStep(
            action="yaw",
            yaw_dx=dx,
            target_side=self.new_side,
            total_yaw_dx=self.net_yaw_dx,
            reason=reason,
        )


__all__ = [
    "PierGlideConfig",
    "PierGlideServo",
    "PierGlideStep",
    "SmoothTurnConfig",
    "SmoothTurnServo",
    "SmoothTurnStep",
]
