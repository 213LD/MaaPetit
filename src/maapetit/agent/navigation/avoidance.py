"""纯局部避障决策模块（无状态水域走廊评估 + 2 阶升级状态机）。

仅依赖 `navigation.models` 与 `numpy`，严禁反向导入 `action/*` 或 `coastal_patrol`。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np

from .models import NavDecision, TerrainMask
from .servos import (
    PierGlideConfig,
    PierGlideServo,
    PierGlideStep,
    SmoothTurnConfig,
    SmoothTurnServo,
    SmoothTurnStep,
)


def _clamp(val: float, lo: float, hi: float) -> float:
    return float(max(lo, min(hi, val)))


def _roi_ratio(mask: Any, roi_norm: tuple[float, float, float, float]) -> float:
    """计算二值/布尔掩膜在归一化 ROI `(x0, y0, x1, y1)` 内的命中占比。"""
    if mask is None or not isinstance(mask, np.ndarray) or mask.size == 0 or mask.ndim < 2:
        return 0.0
    h, w = mask.shape[:2]
    if h <= 0 or w <= 0:
        return 0.0
    x0 = max(0, min(w - 1, int(round(roi_norm[0] * w))))
    y0 = max(0, min(h - 1, int(round(roi_norm[1] * h))))
    x1 = max(x0 + 1, min(w, int(round(roi_norm[2] * w))))
    y1 = max(y0 + 1, min(h, int(round(roi_norm[3] * h))))
    patch = mask[y0:y1, x0:x1]
    if patch.ndim > 2:
        patch = patch[:, :, 0]
    if patch.size == 0:
        return 0.0
    return float(np.mean(patch > 0)) if patch.dtype != np.bool_ else float(np.mean(patch))


@dataclass(frozen=True)
class LocalAvoidanceConfig:
    """局部避障走廊与 2 阶绕障升级阈值配置（归一化 0..1 屏幕坐标）。"""

    # 前方/左右采样走廊严格落在下半屏及中下屏，避开天空蓝与顶部/底部 HUD。
    ahead_roi: tuple[float, float, float, float] = (0.36, 0.34, 0.64, 0.60)
    left_roi: tuple[float, float, float, float] = (0.04, 0.42, 0.42, 0.88)
    right_roi: tuple[float, float, float, float] = (0.58, 0.42, 0.96, 0.88)
    ahead_water_thresh: float = 0.28
    ahead_water_bypass_thresh: float = 0.52
    side_water_diff_thresh: float = 0.04
    side_flooded_thresh: float = 0.55
    strafe_gain: float = 1.0
    yaw_step_dx: int = 85
    obstacle_thresh: float = 0.45
    max_escalation_stage: int = 2
    escalation_cooldown_s: float = 1.0
    jump_on_stage1: bool = True


def evaluate_water_avoidance(
    water_mask: Any,
    *,
    config: LocalAvoidanceConfig | None = None,
) -> tuple[float, float, float]:
    """返回 `(ahead_ratio, left_ratio, right_ratio)` 三走廊涉水占比，空掩膜安全返回全 0。"""
    cfg = LocalAvoidanceConfig() if config is None else config
    if water_mask is None or not isinstance(water_mask, np.ndarray) or water_mask.size == 0:
        return (0.0, 0.0, 0.0)
    return (
        _roi_ratio(water_mask, cfg.ahead_roi),
        _roi_ratio(water_mask, cfg.left_roi),
        _roi_ratio(water_mask, cfg.right_roi),
    )


class LocalAvoidance:
    """单步局部避障与 2 阶升级状态机（不独占 `while` 循环）。

    决策优先级：
    1. `hard_stalled` → 立即 `turn_around`；
    2. `near_coast_end` 且 `boulder_wall` → `turn_around("boulder_wall_near_end")`；
    3. `pier_hit`（木栈桥豁免巨石掉头）→ 向内陆 `bypass("wooden_pier")`，连卡超阶后才掉头；
    4. `boulder_wall` 或 `obstacle` 走廊超阈 → 阶梯 `bypass`，超阶后 `turn_around`；
    5. 前方高涉水 → 向低水侧 `move` / `bypass`（三面淹没时 `turn_around`）；
    6. 普通 `stalled` → 升级 `bypass`（第 1 阶默认带 `want_jump=True`），超阶后 `turn_around`；
    7. 通畅 → 重置升级阶数并返回 `None` 交回上层巡线/追踪策略。
    """

    def __init__(self, config: LocalAvoidanceConfig | None = None) -> None:
        self.config = LocalAvoidanceConfig() if config is None else config
        self.stage: int = 0
        self._last_escalate_at: float | None = None

    def reset(self) -> None:
        """清空连续绕障升级阶数与冷却时间戳。"""
        self.stage = 0
        self._last_escalate_at = None

    def _bump_stage(self, now: float | None) -> int:
        """按冷却间隔递增升级阶数；`now is None` 时保持每次调用即递增以兼容无时钟单测。"""
        if now is None:
            self.stage += 1
            return self.stage
        now_f = float(now)
        cooldown = max(0.0, float(self.config.escalation_cooldown_s))
        if self.stage == 0 or self._last_escalate_at is None or (now_f - self._last_escalate_at) >= cooldown:
            self.stage += 1
            self._last_escalate_at = now_f
        return self.stage

    def _enter_or_escalate(self, *, stalled: bool, now: float | None) -> int:
        """首次遭遇障碍进入第 1 阶 `bypass`；仅在 `stalled=True` 且冷却就绪时升级。"""
        if self.stage == 0:
            self.stage = 1
            if now is not None:
                self._last_escalate_at = float(now)
            return self.stage
        if stalled:
            return self._bump_stage(now)
        return self.stage

    def _inland_sign(
        self,
        ocean_side: str | None,
        left_ratio: float,
        right_ratio: float,
    ) -> float:
        """返回背离海面（向内陆）的横移符号：左负 `-1.0`、右正 `+1.0`（纯确定性，零随机抖动）。"""
        if ocean_side == "left":
            return 1.0
        if ocean_side == "right":
            return -1.0
        diff = left_ratio - right_ratio
        if diff >= self.config.side_water_diff_thresh:
            return 1.0
        if -diff >= self.config.side_water_diff_thresh:
            return -1.0
        return 1.0

    def _low_water_sign(
        self,
        ocean_side: str | None,
        left_ratio: float,
        right_ratio: float,
    ) -> float:
        """优先偏向涉水更低的一侧，两侧接近时回退向内陆方向。"""
        diff = left_ratio - right_ratio
        if diff >= self.config.side_water_diff_thresh:
            return 1.0
        if -diff >= self.config.side_water_diff_thresh:
            return -1.0
        return self._inland_sign(ocean_side, left_ratio, right_ratio)

    def decide(
        self,
        terrain: TerrainMask,
        *,
        ocean_side: str | None = None,
        stalled: bool = False,
        hard_stalled: bool = False,
        near_coast_end: bool = False,
        now: float | None = None,
    ) -> NavDecision | None:
        """基于单帧 `TerrainMask` 与卡死信号给出局部避障指令，无障碍返回 `None`。"""
        cfg = self.config
        max_stage = max(1, int(cfg.max_escalation_stage))
        ahead_r, left_r, right_r = evaluate_water_avoidance(terrain.water, config=cfg)
        obs_ahead = _roi_ratio(terrain.obstacle, cfg.ahead_roi) if terrain.obstacle is not None else 0.0
        inland = self._inland_sign(ocean_side, left_r, right_r)

        if hard_stalled:
            self.reset()
            return NavDecision(kind="turn_around", reason="hard_stalled")

        if near_coast_end and terrain.boulder_wall:
            self.reset()
            return NavDecision(kind="turn_around", reason="boulder_wall_near_end")

        if terrain.pier_hit:
            # 艾莎莎尼木栈桥按 2 阶向内陆绕行，避免把桥头坡道误当海岸尽头提前折返。
            if self._enter_or_escalate(stalled=stalled, now=now) > max_stage:
                self.reset()
                return NavDecision(kind="turn_around", reason="pier_bypass_exhausted")
            yaw_scale = 0.65 if self.stage == 1 else 1.0
            strafe_val = _clamp(inland * cfg.strafe_gain * (0.85 if self.stage == 1 else 1.0), -1.0, 1.0)
            return NavDecision(
                kind="bypass",
                fwd=0.35 if self.stage == 1 else 0.25,
                strafe=strafe_val,
                yaw_dx=int(round(inland * cfg.yaw_step_dx * yaw_scale)),
                want_sprint=False,
                want_jump=False,
                reason="wooden_pier",
            )

        if terrain.boulder_wall or obs_ahead >= cfg.obstacle_thresh:
            # 与 pier_hit 对齐：首次进入执行第 1 阶 bypass，仅在真正 stalled 且过冷却后才升级掉头。
            if self._enter_or_escalate(stalled=stalled, now=now) > max_stage:
                self.reset()
                return NavDecision(
                    kind="turn_around",
                    reason="boulder_wall_blocked" if terrain.boulder_wall else "obstacle_blocked",
                )
            return NavDecision(
                kind="bypass",
                fwd=0.30,
                strafe=_clamp(inland * cfg.strafe_gain, -1.0, 1.0),
                yaw_dx=int(round(inland * cfg.yaw_step_dx)),
                want_sprint=False,
                want_jump=bool(cfg.jump_on_stage1 and self.stage == 1 and not terrain.boulder_wall),
                reason="boulder_wall" if terrain.boulder_wall else "obstacle_ahead",
            )

        if ahead_r >= cfg.ahead_water_thresh:
            if (
                ahead_r >= cfg.ahead_water_bypass_thresh
                and left_r >= cfg.side_flooded_thresh
                and right_r >= cfg.side_flooded_thresh
            ):
                self.reset()
                return NavDecision(kind="turn_around", reason="water_surrounded")
            side = self._low_water_sign(ocean_side, left_r, right_r)
            if ahead_r >= cfg.ahead_water_bypass_thresh:
                if self._enter_or_escalate(stalled=stalled, now=now) > max_stage:
                    self.reset()
                    return NavDecision(kind="turn_around", reason="ahead_water_stalled")
                return NavDecision(
                    kind="bypass",
                    fwd=0.35,
                    strafe=_clamp(side * cfg.strafe_gain, -1.0, 1.0),
                    yaw_dx=int(round(side * cfg.yaw_step_dx)),
                    want_sprint=False,
                    want_jump=False,
                    reason="ahead_water_deep",
                )
            if stalled and self._bump_stage(now) > max_stage:
                self.reset()
                return NavDecision(kind="turn_around", reason="ahead_water_stalled")
            return NavDecision(
                kind="move",
                fwd=0.75,
                strafe=_clamp(side * cfg.strafe_gain * 0.70, -1.0, 1.0),
                yaw_dx=int(round(side * cfg.yaw_step_dx * 0.65)),
                want_sprint=False,
                want_jump=False,
                reason="ahead_water_avoid",
            )

        if stalled:
            if self._bump_stage(now) > max_stage:
                self.reset()
                return NavDecision(kind="turn_around", reason="stall_escalated")
            return NavDecision(
                kind="bypass",
                fwd=0.40,
                strafe=_clamp(inland * cfg.strafe_gain, -1.0, 1.0),
                yaw_dx=int(round(inland * cfg.yaw_step_dx)),
                want_sprint=False,
                want_jump=bool(cfg.jump_on_stage1 and self.stage == 1),
                reason=f"stall_bypass_stage_{self.stage}",
            )

        self.reset()
        return None


__all__ = [
    "LocalAvoidance",
    "LocalAvoidanceConfig",
    "PierGlideConfig",
    "PierGlideServo",
    "PierGlideStep",
    "SmoothTurnConfig",
    "SmoothTurnServo",
    "SmoothTurnStep",
    "evaluate_water_avoidance",
]
