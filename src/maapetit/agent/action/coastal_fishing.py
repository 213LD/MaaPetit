"""Top-down coastal patrol auto-fishing state machine for 《星布谷地》(Petit Planet).

Workflow:
1. Camera pitch lock (`最俯视视角`): Push camera pitch down to full top-down view and
   detect which side of the screen holds the deep ocean (`"left"` or `"right"`).
2. Coastline visual-servoing patrol (`沿海岸分界线巡逻`): Walk forward along the beach /
   shallow coral shoal while pure-pursuit camera yaw keeps the deep-water drop-off
   boundary aligned at a steady offset from screen center.
3. Fish spotting & closed-loop aiming (`鱼影发现与抛竿点闭环瞄准`):
   - Continuously scan open deep ocean for dark fish silhouettes and fish schools.
   - When a castable fish enters the mid-screen zone, stop walking and hold Left Mouse
     Button to reveal the 2D cast reticle (camera locks while aiming).
   - Steer the reticle onto the fish with self-calibrating proportional mouse deltas
     until the reticle transitions from dashed (`miss`) to solid glowing ring (`hit`),
     then release immediately to cast.
   - If the fish is out of cast range, drag the reticle onto land (`red`) to cancel
     cleanly (or retract immediately if cast), then continue patrolling.
4. Fishing takeover (`自动咬钩与红线防断线收线`): Hand off to shared `FishingVision` +
   `run_reel_loop` (using top-down water-band bounds), auto-dismiss new-catch dialogue,
   record OCR harvest counts, restore top-down pitch, and resume patrolling.
5. Stall turnaround & stamina guard (`卡阻自动掉头往返 + 零饥饿自动吃食物`):
   - Measure static-shore scrolling motion while walking; clear minor beach rocks with a
     short inland sidestep, and execute a clean 180-degree coastline turnaround (flipping
     `ocean_side`) when blocked by piers, cliffs, or beach ends for infinite patrol.
   - Reuse `FoodVision` zero-hunger auto-eat (`[Z]`) and stop safely on bag full or
     exhausted food.
"""
from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
import math
import os
from pathlib import Path
import time as wall_time
from typing import TypedDict, assert_never

import cv2
import numpy as np
from maa.custom_action import CustomAction

from maapetit.agent.action.auto_recovery import recover_position
from maapetit.agent.img_types import Frame
from maapetit.agent.claim_assist import (
    CollectionAssistVision,
    HudFootprintsClaimState,
    is_scheduled_footprints_claim_due,
    maybe_claim_hud_footprints,
    warn_if_invalid_scheduled_footprints_time,
)
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.client_events import emit_radiant_catch
from maapetit.agent.coastal_ai import PierAbsent, PierDetected, PierObstacle, analyze_pier_obstacle
from maapetit.agent.coastal_pier_pose import (
    CoastalPierLocalizer,
    PierPose,
    PierVoAnchor,
    get_coastal_pier_localizer,
    is_pose_on_pier_deck,
    pier_world_delta_to_keys,
    pier_yaw_align_dx,
    plan_pier_bypass_waypoints,
)
from maapetit.agent.coastal_samples import CoastalSampleCollector, submit_aim_samples
from maapetit.agent.coastal_vision import (
    AimResult,
    COASTAL_FISH_MAX_Y,
    COAST_RED_LINE_ROI,
    PLAYER_SCREEN_CENTER,
    CastReticle,
    CoastalAdaptiveTracker,
    CoastalVision,
    CoastlineState,
    Contour2DPlan,
    FishShadow,
    ShoreFeatures,
    aim_and_cast_reticle,
    detect_runtime_reticle,
    RECAST_SEARCH_RADIUS_PX,
    reacquire_nearby_fish,
    analyze_coastline,
    coastal_scene_motion,
    detect_fish_shadows,
    detect_ocean_side,
    extend_ocean_with_surf,
    extract_shore_features,
    match_fish_shadow,
    match_shore_progress,
    normalize_fish_target_quality,
    plan_coastal_contour_2d,
    resolve_coastal_cast_strategy,
    segment_coastal_scene,
    segment_open_ocean,
    select_fish_shadows,
)
from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent import debug_hud
from maapetit.agent.game_view import DisplayProfile
from maapetit.agent.network_recovery import (
    NetworkFatal,
    NetworkOk,
    NetworkReconnectGuard,
    NetworkRecovered,
    NetworkStopped,
)
from maapetit.agent.fishing_shared import (
    CastCaught,
    CastDurationReached,
    CastEscaped,
    CastMiss,
    CastNetworkFailed,
    CastNetworkRecovered,
    CastReelOutcome,
    CastReelPolicy,
    CastStamina,
    CastStopped,
    FallbackEatBlocked,
    FallbackEatStopped,
    FallbackEatUnconfirmed,
    FishingModeConfig,
    StaminaExhausted,
    _never_expired,
    check_network_guard,
    ensure_stamina,
    finish_cast_and_reel,
    pitch_to_top_down,
    try_fallback_eat,
)
from maapetit.agent.fishing_stats import FishingSessionTracker
from maapetit.agent.fishing_stop import (
    FishingStopController,
    format_stop_reason_tag,
    parse_fishing_stop_policy,
)
from maapetit.agent.fishing_vision import (
    MULTIPLAYER_VITALITY_EXHAUSTED_KEYWORDS,
    CENTER_TOAST_ROI,
    FishingVision,
    detect_incoming_call_popup,
    dismiss_fishing_blocking_popup,
    has_fishing_blocking_popup_cue,
    ensure_fishing_rod_equipped,
    format_harvest_summary,
    is_cast_line_active,
    is_idle_hud,
    is_map_overlay_frame,
    radiant_screenshot_dir,
    recover_unknown_fishing_overlay,
    retract_cast_and_wait,
)
from maapetit.agent.food_vision import FoodVision, dismiss_overeat_confirm
from maapetit.agent.game_keys import Binding
from maapetit.agent.navigation import controller as _nav_ctrl
from maapetit.agent.navigation.controller import ForegroundInput
from maapetit.agent.navigation.map_return import return_to_coast_via_map
from maapetit.agent.navigation.smooth_turn import SmoothTurnConfig, SmoothTurnServo
from maapetit.agent.protocols import (
    DialogueDetectorProtocol,
    FishingVisionProtocol,
    FoodVisionProtocol,
    ForegroundInputProtocol,
    RuntimeProtocol,
)
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import active_clock, task_time
from maapetit.agent.time_budget import TimeBudget, start_budget, stop_budget, timed, timed_fn


def _cancel_fish_cooldown_s(cancel_reason: str | None) -> float:
    """Return post-cancel patrol cooldown: fast rescan on transient reticle loss, walk past static misses."""
    if cancel_reason in ("no_reticle", "target_lost"):
        return 0.35
    if cancel_reason == "on_target_miss":
        return 1.5
    return 2.4


_VK_LSHIFT = 160
_LSHIFT_BINDING = Binding("key", _VK_LSHIFT)
_SMOOTH_TURN_BACKOFF_S = 0.48
_DEFAULT_SMOOTH_TURN_CONFIG = SmoothTurnConfig()


def _next_quick_stall_streak(
    walk_time: float,
    last_turnaround_walk: float,
    quick_stall_streak: int,
) -> int:
    """按 9s 纯步行窗口计算连续卡阻阶数（封顶 3），超窗归零。"""
    if (float(walk_time) - float(last_turnaround_walk)) <= 9.0:
        return min(3, int(quick_stall_streak) + 1)
    return 0


class _PxPerDegKwargs(TypedDict, total=False):
    px_per_deg: float


def _tracker_px_per_deg_kwargs(tracker: CoastalAdaptiveTracker) -> _PxPerDegKwargs:
    """仅当 tracker 存在有限正数 `px_per_deg` 时返回透传参数，保持调用签名兼容。"""
    if tracker.px_per_deg is None:
        return {}
    val = float(tracker.px_per_deg)
    if np.isfinite(val) and val > 0.0:
        return {"px_per_deg": val}
    return {}


def _safe_release_binding(adapter: ForegroundInput, bind: Binding) -> None:
    """优先走 `release_key` 无前置 focus/stop 校验松键，避免失焦或停止时跳过松键；非键盘绑定回退 `_up`。"""
    if bind.kind == "key":
        adapter.release_key(bind.code)
        return
    adapter._up(bind)


def _ahead_corridor_water_ratio(ocean_mask: Frame) -> float:
    """计算角色正前方行走走廊（相对 1280×720 的 `x=540..740, y=230..410`）内深海占比。"""
    if ocean_mask.ndim < 2 or ocean_mask.size == 0:
        return 0.0
    h, w = ocean_mask.shape[:2]
    y0, y1 = int(round(h * 230.0 / 720.0)), int(round(h * 410.0 / 720.0))
    x0, x1 = int(round(w * 540.0 / 1280.0)), int(round(w * 740.0 / 1280.0))
    if y1 <= y0 or x1 <= x0:
        return 0.0
    return float(np.mean(ocean_mask[y0:y1, x0:x1] > 0))


def _curved_forward_progress_px(dy_px: float, dx_px: float, angle_deg: float) -> float:
    """按视角旋转半角还原弧线前行的真实前向位移，避免沿弯岸顺畅走弧线被误判为原地停滞。

    - 沿弯岸平滑转弯时，旧地面点会随视角旋转落到斜后方（`dy` 缩短而 `dx` 增大），沿半角投影可
      精确还原弧弦前向位移；
    - 顶着直墙斜滑或原地打转时，`angle_deg ≈ 0`（退化为纯 `dy_px`）或 `(dx, dy) ≈ (0, 0)`，
      保持对卡墙与原地摆动的原有灵敏度。
    """
    half_rad = math.radians(float(angle_deg)) * 0.5
    return float(dy_px) * math.cos(half_rad) - float(dx_px) * math.sin(half_rad)


def _ahead_horizon_ocean_ratio(ocean_mask: Frame) -> float:
    """计算画面顶部远海带（`y=0..30%, x=12%..88%`）内海面占比。

    在宽沙滩上若角色面朝大海站在干沙后方，巡逻中段可能完全看不到深海，但画面顶部仍清晰
    可见一条海面；据此可直接前迈贴回水线，而非先横向大角度乱转把海转出视野。
    """
    if ocean_mask.ndim < 2 or ocean_mask.size == 0:
        return 0.0
    h, w = ocean_mask.shape[:2]
    y1 = int(round(h * 0.30))
    x0, x1 = int(round(w * 0.12)), int(round(w * 0.88))
    if y1 <= 0 or x1 <= x0:
        return 0.0
    return float(np.mean(ocean_mask[:y1, x0:x1] > 0))


def _safe_is_sprinting(frame: Frame, *, horizontal_scale: float = 1.0) -> bool:
    """复用 `beacon_nav._is_sprinting`，补齐空帧/小图尺寸边界保护。"""
    if frame.ndim != 3 or frame.size == 0:
        return False
    from maapetit.agent.navigation.beacon_nav import SPRINT_GLOW_ROI, _is_sprinting

    rx, ry, rw, rh = SPRINT_GLOW_ROI
    if frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
        return False
    return bool(_is_sprinting(frame, horizontal_scale=horizontal_scale))


_VALID_PATROL_PROFILES = ("contour_2d", "contour_2d_walk", "current", "no_sprint", "v0118", "v0117")


def _normalize_patrol_profile(value: object) -> str:
    raw = str(value or "contour_2d").strip().lower()
    return raw if raw in _VALID_PATROL_PROFILES else "contour_2d"


def _should_patrol_sprint(
    *,
    walking: bool,
    err_x: float | None,
    ocean_ratio: float,
    ahead_corridor_ratio: float = 0.0,
    has_fish_candidate: bool = False,
    fish_confirm_streak: int = 0,
    pier_seen_ticks: int = 0,
    turn_in_place: bool = False,
    stall_ticks: int = 0,
    currently_sprinting: bool = False,
    straight_patrol_ticks: int = 3,
) -> bool:
    """判定海钓巡逻当前帧是否应开启无体力奔跑（直道收紧 `95 / 125 px` + 连续直道确认，弯道/正前方脚前深水提前降速）。"""
    if (
        (not walking)
        or has_fish_candidate
        or fish_confirm_streak > 0
        or pier_seen_ticks > 0
        or turn_in_place
        or stall_ticks > 0
    ):
        return False
    min_ocean = 0.14 if currently_sprinting else 0.18
    if float(ocean_ratio) < min_ocean:
        return False
    max_corridor = 0.28 if currently_sprinting else 0.18
    if float(ahead_corridor_ratio) >= max_corridor:
        return False
    if (not currently_sprinting) and int(straight_patrol_ticks) < 3:
        return False
    if err_x is None:
        return True
    err_limit = 125.0 if currently_sprinting else 95.0
    return abs(float(err_x)) <= err_limit


def _patrol_steer_step(
    ocean_side: str,
    err_x: float,
    last_err_x: float,
) -> tuple[bool, bool, int]:
    """计算海岸巡逻转向动作：`(need_pivot, turning_seaward, dx)`。

    - 海岸线向海侧急弯拉远（`seaward_err > 165 px`）时提前停步原地转向海侧，防止继续前冲脱岸；
    - 持续同向过弯（`abs(err_x) >= 95 px` 且无来回摆动）时提高转向增益，显著收小弯道外摆弧度。
    """
    err = float(err_x)
    prev = float(last_err_x)
    seaward_err = -err if ocean_side == "left" else err
    turning_seaward = seaward_err > 165.0
    if turning_seaward or abs(err) > 215.0:
        dx = int(max(-260, min(260, round(err * 0.50))))
        return (True, turning_seaward, dx)
    if abs(err) <= 38.0:
        return (False, False, 0)
    if prev * err < 0.0 and abs(prev) < 180.0:
        gain = 0.20
        cap = 145
    elif abs(err) >= 95.0 and prev * err > 0.0:
        gain = 0.42
        cap = 165
    else:
        gain = 0.28
        cap = 145
    dx = int(max(-cap, min(cap, round(err * gain))))
    return (False, False, dx if abs(dx) >= 12 else 0)


def _contour_2d_steer_step(
    ocean_side: str,
    bearing_deg: float,
    last_bearing_deg: float,
) -> tuple[bool, bool, int]:
    """2D 等高线纯追踪转向律：返回 `(need_pivot, turning_seaward, dx)`。

    - 航向偏角 `|bearing| > 55°`（90° 内凹湾、急转尖峰或刚贴岸大角度回正）时原地平滑转向；
    - 常规及中急弯道（`<= 55°`）保持步行按真实几何夹角比例转向，持续同向过弯自动提升增益收紧贴岸半径。
    """
    b = float(bearing_deg)
    prev = float(last_bearing_deg)
    turning_seaward = (ocean_side == "left" and b < -55.0) or (ocean_side == "right" and b > 55.0)
    if abs(b) > 55.0:
        dx = int(max(-260, min(260, round(b * 4.5))))
        return (True, turning_seaward, dx)
    if abs(b) <= 5.5:
        return (False, False, 0)
    if prev * b < 0.0 and abs(prev) < 35.0:
        gain = 2.0
        cap = 155
    elif abs(b) >= 16.0 and prev * b > 0.0:
        gain = 3.6
        cap = 195
    else:
        gain = 2.6
        cap = 155
    dx = int(max(-cap, min(cap, round(b * gain))))
    return (False, False, dx if abs(dx) >= 12 else 0)


_INLAND_NUDGE_COOLDOWN_S: float = 20.0
_INLAND_NUDGE_MIN_OCEAN_RATIO: float = 0.12
_CONTOUR_2D_NUDGE_MIN_OCEAN_RATIO: float = 0.14
_CONTOUR_2D_LAND_DEADEND_DIST_PX: float = 95.0
_PIER_RETURN_CLEAR_FOOT_MARGIN_PX: float = 40.0


def _is_pier_in_side_front(
    pier_state: PierObstacle,
    *,
    player_feet_y: float = 420.0,
) -> bool:
    """判定木码头是否仍位于角色侧前方区域（尚未完全甩到身后，不可立即向海收拢）。"""
    if isinstance(pier_state, PierAbsent):
        return False
    if pier_state.blocking_center:
        return True
    if pier_state.ahead_px >= 4000:
        return True
    if pier_state.side_front_px < 2000:
        return False
    return pier_state.pier_top_y < float(player_feet_y) + _PIER_RETURN_CLEAR_FOOT_MARGIN_PX


def _ocean_scan_ratio(
    frame: Frame,
    ocean_mask: Frame,
    *,
    exclude_top_frac: float = 0.0,
    filter_sky: bool = False,
) -> float:
    """计算原地扫海时的有效海面占比（微抬头远望时剔除顶部区域与高亮度浅天蓝，防止把天空误判为海面）。"""
    if ocean_mask.size == 0 or ocean_mask.ndim < 2:
        return 0.0
    oh, ow = int(ocean_mask.shape[0]), int(ocean_mask.shape[1])
    frac = max(0.0, min(0.95, float(exclude_top_frac)))
    y0 = int(round(oh * frac)) if frac > 0.0 else 0
    band = ocean_mask[y0:, :] > 0
    if band.size == 0:
        return 0.0
    if filter_sky and frame.ndim == 3 and frame.shape[2] >= 3:
        fy0 = int(round(int(frame.shape[0]) * frac)) if frac > 0.0 else 0
        bgr_band = frame[fy0:, :]
        if bgr_band.size > 0:
            if bgr_band.shape[:2] != band.shape:
                bgr_band = cv2.resize(bgr_band, (ow, band.shape[0]), interpolation=cv2.INTER_NEAREST)
            hsv_band = cv2.cvtColor(bgr_band, cv2.COLOR_BGR2HSV)
            sky_like = (
                (hsv_band[:, :, 0] >= 92)
                & (hsv_band[:, :, 0] <= 122)
                & (hsv_band[:, :, 1] <= 115)
                & (hsv_band[:, :, 2] >= 210)
            )
            band = band & (~sky_like)
    return float(np.mean(band))


def _rewind_scan_steps(best_step: int, total_steps: int) -> int:
    """整圈扫描结束后，返回从末尾回退到 `best_step` 所需的精确反向步数（不依赖 DPI/每度像素数）。"""
    n = max(1, int(total_steps))
    clamped = max(1, min(n, int(best_step)))
    return n - clamped


def _pier_return_shoreline_reacquired(
    coast: CoastlineState,
    ocean_side: str,
    *,
    pier_in_side_front: bool,
    pier_total_px: int,
    lane_tol_px: float = 65.0,
) -> bool:
    """判定绕码头归岸段是否已回到可交回海岸巡逻的岸线位置。

    在晴天浅水透明区，深海分割掩码边界可能位于白浪线外侧 200~300 px，导致角色脚已贴浪时
    `steer_err_x` 仍大于 `lane_tol_px`。当木码头已彻底离开视野（`pier_total_px < 3500`）
    且深海占比已达 `>= 0.18` 时直接交回正常跟岸巡逻，避免继续顶着海边空气墙斜走。
    """
    if pier_in_side_front:
        return False
    if float(coast.front_ocean_ratio) >= 0.28:
        return True
    on_lane = (
        coast.steer_err_x is not None
        and (
            (ocean_side == "left" and float(coast.steer_err_x) >= -float(lane_tol_px))
            or (ocean_side == "right" and float(coast.steer_err_x) <= float(lane_tol_px))
        )
    )
    if float(coast.ocean_ratio) >= 0.14 and on_lane:
        return True
    return int(pier_total_px) < 3500 and float(coast.ocean_ratio) >= 0.18


def _select_inland_nudge_budget(
    *,
    use_contour_2d: bool,
    quick_stall_streak: int,
    ocean_ratio: float,
    walk_time: float,
    last_inland_nudge_walk: float,
    ahead_corridor_ratio: float,
    player_ocean_dist_px: float | None = None,
    cooldown_s: float = _INLAND_NUDGE_COOLDOWN_S,
) -> tuple[int, float]:
    """决定卡阻后是否允许内陆轻绕及其最大阶数与保海下限 `(max_stages, min_ocean_ratio)`。

    返回 `max_stages == 0` 表示直接跳过内陆轻绕、立刻触发平滑掉头：
    - 已有连续卡阻（`quick_stall_streak != 0`）或距上次轻绕不足 `20s` 步行时间时，
      不再原地反复轻绕，直接掉头（根治 2 级星球尽头反复轻绕死循环）；
    - 在 2D 等高线模式下，若前方走廊为陆地障碍（非浅滩尖角，且角色已离水线较远 `>= 95px`），
      直接判定为尽头崖壁/大块陆地障碍并掉头；即便贴水线轻碰也仅允许 1 阶轻绕并收紧保海护栏（`0.14`），
      绝不进入 2/3 阶深层内陆绕行。
    """
    if quick_stall_streak != 0 or (float(walk_time) - float(last_inland_nudge_walk)) < float(cooldown_s):
        return (0, _INLAND_NUDGE_MIN_OCEAN_RATIO)
    if use_contour_2d:
        if float(ocean_ratio) < _CONTOUR_2D_NUDGE_MIN_OCEAN_RATIO:
            return (0, _CONTOUR_2D_NUDGE_MIN_OCEAN_RATIO)
        solid_land_barrier = (
            float(ahead_corridor_ratio) < 0.15
            and player_ocean_dist_px is not None
            and float(player_ocean_dist_px) >= _CONTOUR_2D_LAND_DEADEND_DIST_PX
        )
        if solid_land_barrier:
            return (0, _CONTOUR_2D_NUDGE_MIN_OCEAN_RATIO)
        return (1, _CONTOUR_2D_NUDGE_MIN_OCEAN_RATIO)
    if float(ocean_ratio) < 0.10:
        return (0, _INLAND_NUDGE_MIN_OCEAN_RATIO)
    return (3, _INLAND_NUDGE_MIN_OCEAN_RATIO)


def _should_contour_2d_sprint(
    *,
    walking: bool,
    plan: Contour2DPlan | None,
    ocean_ratio: float,
    ahead_corridor_ratio: float = 0.0,
    has_fish_candidate: bool = False,
    fish_confirm_streak: int = 0,
    turn_in_place: bool = False,
    stall_ticks: int = 0,
    currently_sprinting: bool = False,
    straight_patrol_ticks: int = 5,
) -> bool:
    """2D 等高线模式智能奔跑控速：结合 280px 远处弯道前瞻角提前减速，仅在确认拉直的开阔岸道提速。"""
    if (
        (not walking)
        or plan is None
        or has_fish_candidate
        or fish_confirm_streak > 0
        or turn_in_place
        or stall_ticks > 0
    ):
        return False
    min_ocean = 0.14 if currently_sprinting else 0.18
    max_corridor = 0.28 if currently_sprinting else 0.18
    if float(ocean_ratio) < min_ocean or float(ahead_corridor_ratio) >= max_corridor:
        return False
    max_dist = 150.0 if currently_sprinting else 110.0
    if float(plan.dist_to_lane_px) > max_dist:
        return False
    max_bearing = 18.0 if currently_sprinting else 12.0
    max_preview = 25.0 if currently_sprinting else 18.0
    if abs(float(plan.bearing_deg)) > max_bearing or abs(float(plan.preview_bearing_deg)) > max_preview:
        return False
    if (not currently_sprinting) and int(straight_patrol_ticks) < 5:
        return False
    return True


# 全程奔跑（always_sprint）的鱼影刹车带：
# 候选带 515px 只负责提前标记/显示 HUD；疾跑中先保持奔跑靠近，到 400px
# 进入停车确认/抛竿距离才刹车。已经刹停后保持到鱼影离开 515px 候选带。
_SPRINT_FISH_BRAKE_PX: float = 470.0
_SPRINT_FISH_APPROACH_PX: float = 400.0
_SPRINT_FISH_HOLD_PX: float = 515.0
_SPRINT_FISH_MAX_PERP_PX: float = 480.0
# 第一次进入停车范围后锁存 0.9s：允许过冲，但不在停车后继续走步对齐。
_SPRINT_FISH_STOP_LATCH_S: float = 0.9
# 鱼影已经跑到画面下方（靠近角色脚边）时，即使屏幕欧氏距离还略大于 400，
# 也进入停车确认，避免从脚边漏过去。
_FISH_ENGAGE_BOTTOM_Y: float = 500.0
_FISH_SHORE_INLAND_PX: float = 18.0
# 二帧确认期间允许漏检的帧数；放宽到 4 帧，配合 0.5s 锁存。
_FISH_CONFIRM_MISS_GRACE: int = 4
# 刹车后的保持时间：盖住检测抖动/漏帧，防止刚按 Shift 又立刻刹车。
_SPRINT_FISH_HOLD_S: float = 0.9
_SPRINT_PIER_HOLD_S: float = 1.2
_SPRINT_STALL_HOLD_S: float = 1.0
# 码头“提前大拐弯”：看到码头就立即把路线往内陆推，并加长前瞻；
# 目标是在离码头还很远时就开始拐，而不是贴到码头前才 90° 急转。
_PIER_ARC_PAD_PX: float = 130.0
_PIER_ARC_LOOKAHEAD_PX: float = 300.0
_PIER_ARC_OFFSET_PX: float = 100.0
_PIER_ARC_PREVIEW_PX: float = 380.0
# 全程疾跑不再为码头刹车，进码头速度比步行快，提前量要相应放大，
# 否则 2D 绿线还没把角色推离码头就已经冲到桥边、丢失海面。
_PIER_SPRINT_ARC_SCALE: float = 1.45
# 普通弯道提前拐：用 340px 前瞻角给当前转向加一个提前量（最多 25°），
# 让镜头在弯前就开始转，减少“到了弯道才 need_pivot 停车”的情况。
_CORNER_PREVIEW_PX: float = 340.0
_CORNER_PREVIEW_LEAD_MAX_DEG: float = 25.0
_CORNER_PREVIEW_LEAD_GAIN: float = 0.45
# 用远处切线插值预测 2 帧后的航向，避免到拐角才开始转弯。
_TWO_FRAME_TANGENT_MIX: float = 0.15
# 全程疾跑时航向略微向海偏，顶着海岸线/空气墙滑行，海面固定在单侧，只扫海侧半屏鱼影。
_PATROL_SEAWARD_BIAS_DEG: float = 7.0
# 离巡逻轨道越来越远时，额外向海加角，尽快收敛回海岸线。
_LANE_RETURN_DIST_PX: float = 60.0
_LANE_RETURN_GAIN: float = 0.20
_LANE_RETURN_MAX_BIAS_DEG: float = 18.0
# 凸起/尖峰保护：preview 看到的是远处“凸起后的弯”，直接吃满 25° 会提前拐过头，
# 所以 preview 太大时不给提前量；小 bearing 时也把提前量压小，避免来回摆。
_CORNER_PREVIEW_LEAD_PREVIEW_MAX_DEG: float = 50.0
_CORNER_PREVIEW_LEAD_BASE_DEG: float = 10.0
_CORNER_PREVIEW_LEAD_BEARING_GAIN: float = 0.35
# 偏离巡逻轨较远时（被凸起顶出去）提前量再减半，优先回轨，避免越拐越偏。
_CORNER_PREVIEW_LEAD_OFFLANE_PX: float = 120.0
_CORNER_PREVIEW_LEAD_OFFLANE_FADE: float = 0.5
# 凸起（向海弯）策略：缩短前瞻，先把目标放在“近处的凸起根部”，延迟转弯；
# 绕过凸起后 preview 变回内陆弯，恢复正常长前瞻 + 提前量，自然给出回弯角度。
_CONVEX_LOOKAHEAD_PX: float = 100.0
_CONVEX_LOOKAHEAD_MIN_PX: float = 65.0
_CONVEX_LOOKAHEAD_DROP_PER_DEG: float = 0.9
_CONVEX_LOOKAHEAD_START_DEG: float = 18.0
_CONVEX_DEADBAND_DEG: float = 8.0
_CONVEX_DEADBAND_MAX_DEG: float = 18.0
_CONVEX_DEADBAND_GAIN: float = 0.2
# 大弧线仍然太急（航向/前瞻角过大）时才临时退出疾跑。
_PIER_SPRINT_SHARP_BEARING_DEG: float = 32.0
_PIER_SPRINT_SHARP_PREVIEW_DEG: float = 42.0
# 连续拐弯/横移最多保持的 tick 数：45° 斜移本身在前进，
# 给到 30 tick≈3s，足够滑过大多数死角；再滑不过去就调大前进角度。
_CORNER_CONTINUOUS_MAX_TICKS: int = 30


def _nearest_fish_dist_px(fishes: list[FishShadow]) -> float | None:
    """返回候选鱼影中距角色最近的距离（px）；没有候选时返回 `None`。"""
    if not fishes:
        return None
    return min(float(fish.dist_to_player) for fish in fishes)


def _fish_shore_target(
    ocean_mask: Frame,
    fish: FishShadow,
    *,
    pier_mask: Frame | None = None,
    search_radius_px: int = 340,
) -> tuple[float, float, float] | None:
    """计算鱼到海岸线的垂直距离和岸边垂足（画面坐标）。

    在 1/4 尺度上裁鱼周围的海面掩码，找离鱼最近的陆地像素（排除码头），
    再沿“鱼→岸”方向往内陆退 18px 作为可站立目标点。
    返回 `(垂直距离px, 目标x, 目标y)`；鱼不在水里或搜索半径内没有岸时返回 `None`。
    """
    if ocean_mask is None or ocean_mask.size == 0:
        return None
    h, w = ocean_mask.shape[:2]
    fx = int(round(float(fish.cx)))
    fy = int(round(float(fish.cy)))
    if not (0 <= fx < w and 0 <= fy < h):
        return None
    if int(ocean_mask[fy, fx]) <= 0:
        return None

    scale = 0.25
    sw = max(32, int(round(w * scale)))
    sh = max(24, int(round(h * scale)))
    ocean_s = cv2.resize(
        (ocean_mask > 0).astype(np.uint8) * 255, (sw, sh), interpolation=cv2.INTER_NEAREST
    )
    land = ocean_s <= 0
    if pier_mask is not None and pier_mask.ndim >= 2 and pier_mask.size > 0:
        pier_s = cv2.resize(
            (pier_mask > 0).astype(np.uint8) * 255, (sw, sh), interpolation=cv2.INTER_NEAREST
        )
        land &= pier_s <= 0
    sx = int(round(fx * scale))
    sy = int(round(fy * scale))
    if not (0 <= sx < sw and 0 <= sy < sh) or int(ocean_s[sy, sx]) <= 0:
        return None
    r = max(8, int(round(search_radius_px * scale)))
    x0 = max(0, sx - r)
    x1 = min(sw, sx + r + 1)
    y0 = max(0, sy - r)
    y1 = min(sh, sy + r + 1)
    ys, xs = np.nonzero(land[y0:y1, x0:x1])
    if xs.size == 0:
        return None
    dx = xs.astype(np.float32) + float(x0) - float(sx)
    dy = ys.astype(np.float32) + float(y0) - float(sy)
    d2 = dx * dx + dy * dy
    i = int(np.argmin(d2))
    dist_s = float(np.sqrt(float(d2[i])))
    perp_px = dist_s / scale
    shore_x = (float(xs[i] + x0)) / scale
    shore_y = (float(ys[i] + y0)) / scale
    # 从岸边再往内陆退 18px，避免目标点正好落在水线/碰撞边缘。
    if dist_s > 1e-3:
        ux = float(dx[i]) / dist_s
        uy = float(dy[i]) / dist_s
        shore_x += ux * _FISH_SHORE_INLAND_PX
        shore_y += uy * _FISH_SHORE_INLAND_PX
        if pier_mask is not None and pier_mask.ndim >= 2 and pier_mask.size > 0:
            # 缩略图最近点可能刚好落在码头边缘；沿内陆方向继续退到非码头像素。
            for _ in range(80):
                tx = int(round(shore_x))
                ty = int(round(shore_y))
                if not (0 <= tx < w and 0 <= ty < h):
                    break
                if int(pier_mask[ty, tx]) <= 0:
                    break
                shore_x += ux
                shore_y += uy
    return (perp_px, shore_x, shore_y)


def _sprint_blocked_by_fish(
    nearest_dist_px: float | None,
    *,
    currently_sprinting: bool,
    approach_px: float = _SPRINT_FISH_APPROACH_PX,
) -> bool:
    """鱼影是否应打断/阻止疾跑（带单向迟滞）。

    - 疾跑中：`approach_px`（always 400 / 默认 470）内才刹车；
    - 步行中：`<= _SPRINT_FISH_HOLD_PX`（515px）都先不恢复疾跑，
      等鱼影离开候选带（或完成抛竿）后再恢复，防止刚起步又刹。
    """
    if nearest_dist_px is None:
        return False
    limit = approach_px if currently_sprinting else _SPRINT_FISH_HOLD_PX
    return float(nearest_dist_px) <= limit


def _apply_concave_bay_steering(
    ocean_side: str,
    err_x: float,
    *,
    front_ocean_ratio: float,
    ahead_x: float | None = None,
    side_x: float | None = None,
    ahead_corridor_ratio: float,
) -> float:
    """仅当脚前直行走廊真正被 90° 内凹深水挡死时原地向内陆过弯；常规斜对海面贴边保持流畅步行蹭边。"""
    inland_sign = 1.0 if ocean_side == "left" else -1.0
    inward_bend = 0.0
    if ahead_x is not None and side_x is not None:
        inward_bend = (float(ahead_x) - float(side_x)) * inland_sign
    fr = float(front_ocean_ratio)
    cor = float(ahead_corridor_ratio)
    if (cor >= 0.45 and fr >= 0.58) or (cor >= 0.35 and fr >= 0.58 and inward_bend >= 240.0):
        if err_x * inland_sign < 230.0:
            return inland_sign * max(abs(err_x), 230.0)
    if fr >= 0.68 and err_x * inland_sign < 145.0:
        # 与 v0.1.17 一致：远海铺满视野顶端时仅柔和向内陆轻偏（165px < 215px，保持步行不中断），
        # 允许角色维持约 15-18° 斜角紧贴水线蹭边过弯。
        return inland_sign * max(abs(err_x), 165.0)
    return err_x


def _ensure_patrol_sprint(
    runtime: Runtime,
    adapter: ForegroundInput,
    frame: Frame,
    *,
    now: float,
    last_toggle_at: float,
    want_sprint: bool,
    min_interval_s: float = 1.8,
    stop_debounce_s: float = 0.40,
    last_stop_at: float = -999.0,
    hold_s: float = 0.04,
    is_sprinting_fn: Callable[[Frame], bool] = _safe_is_sprinting,
    sleep_fn: Callable[[float], object] = wall_time.sleep,
) -> float:
    """按右下角金色冲刺光晕切换奔跑/步行。

    为什么 `min_interval_s`（1.8s）仅限制 `want_sprint=True`：
    若刹车（`want_sprint=False`）也受 1.8s 冷却阻塞，刚加速后紧接着遇鱼、码头、急弯、卡阻或丢海时
    停跑命令会被静默跳过；刹车仅保留独立 `stop_debounce_s`（0.40s）防抖，避免光晕渐隐期间二次按 Shift 反相开跑。
    """
    if runtime.stopped:
        return last_toggle_at
    if want_sprint:
        if (now - last_toggle_at) < min_interval_s:
            return last_toggle_at
    else:
        if (now - last_stop_at) < stop_debounce_s:
            return last_toggle_at

    if not adapter.foreground():
        return last_toggle_at
    if bool(is_sprinting_fn(frame)) == bool(want_sprint):
        return last_toggle_at

    sprint_b = adapter.bindings.get("sprint")
    bind = sprint_b if sprint_b.kind == "key" else _LSHIFT_BINDING
    vk = bind.code

    action_cn = "开启" if want_sprint else "退出"
    adapter._down(bind)
    try:
        sleep_fn(hold_s)
    finally:
        _safe_release_binding(adapter, bind)
    runtime.log(f"海岸巡逻自动{action_cn}奔跑（vk={vk}，前台）。", detail=True)
    return now


class _PatrolSprintSync:
    """带「同帧对象引用去重」的巡逻奔跑/刹车同步器，防止静态旧图跨耗时操作二次按 Shift 反相开跑。"""

    def __init__(self, runtime: Runtime, adapter: ForegroundInput) -> None:
        self._runtime = runtime
        self._adapter = adapter
        self._scale_aware_is_sprinting = lambda frame: _safe_is_sprinting(
            frame, horizontal_scale=getattr(self._runtime, "capture_horizontal_scale", 1.0)
        )
        self.last_toggle_at: float = -999.0
        self.last_stop_at: float = -999.0
        # 记住“上一次命令后的目标状态”，不要每个 frame 都拿光晕重判。
        # 光晕短时误判/渐隐时，重复按同方向 Shift 会真的把奔跑反相关掉；
        # 只有 want 跟 commanded 不同，或游戏已经把状态改成 want，才允许再按。
        self.commanded_sprinting: bool | None = None
        self._desync_frames: int = 0
        # 直接持有上次触发按键的帧对象引用并用 `is` 比较（绝不用 id()，防止 numpy 释放后地址复用）。
        self.last_toggled_frame: Frame | None = None

    def reset_command(self) -> None:
        """在掉头/丢海/钓鱼/寻岸恢复等明确中断点清掉命令态，允许下一次重新观察。"""
        self.commanded_sprinting = None
        self._desync_frames = 0

    def sync(
        self,
        cur_frame: Frame,
        cur_now: float,
        *,
        want: bool,
        min_interval_s: float = 1.8,
        is_sprinting_fn: Callable[[Frame], bool] = _safe_is_sprinting,
        sleep_fn: Callable[[float], object] = wall_time.sleep,
    ) -> bool:
        if cur_frame is self.last_toggled_frame:
            return False
        if is_sprinting_fn is _safe_is_sprinting:
            is_sprinting_fn = self._scale_aware_is_sprinting
        observed = bool(is_sprinting_fn(cur_frame))
        if self.commanded_sprinting is None:
            self.commanded_sprinting = observed
        if self.commanded_sprinting == want:
            # 已命令为奔跑时绝不重复按 ON；但“刹车”必须允许游戏自己又跑起来时补救。
            if not want:
                if not observed:
                    self._desync_frames = 0
                    return False
            elif not observed:
                # 游戏侧自动取消疾跑（掉头/丢海/停步钓鱼等）时 commanded 会卡在 True。
                # 连续 3 帧观察到不一致就强制重同步一次，避免永久开不起来。
                self._desync_frames += 1
                if self._desync_frames < 3:
                    return False
                self._desync_frames = 0
                self.commanded_sprinting = None
            else:
                self._desync_frames = 0
                return False
        if observed == want:
            # 游戏自己已经切到目标状态（例如收竿自动取消奔跑），只记录，不再按 Shift。
            self.commanded_sprinting = want
            self._desync_frames = 0
            return False
        if self.commanded_sprinting is None:
            self.commanded_sprinting = observed
        nxt = _ensure_patrol_sprint(
            self._runtime,
            self._adapter,
            cur_frame,
            now=cur_now,
            last_toggle_at=self.last_toggle_at,
            last_stop_at=self.last_stop_at,
            want_sprint=want,
            min_interval_s=min_interval_s,
            is_sprinting_fn=is_sprinting_fn,
            sleep_fn=sleep_fn,
        )
        if nxt != self.last_toggle_at:
            self.last_toggle_at = nxt
            self.last_toggled_frame = cur_frame
            self.commanded_sprinting = want
            if not want:
                self.last_stop_at = nxt
            return True
        return False

    def brake_live(
        self,
        cur_now: float,
        *,
        is_sprinting_fn: Callable[[Frame], bool] = _safe_is_sprinting,
        sleep_fn: Callable[[float], object] = wall_time.sleep,
    ) -> bool:
        """重新抓取实时画面并按需刹车，避免复用绕行/钓鱼前的过期旧截图。"""
        if self._runtime.stopped:
            return False
        if is_sprinting_fn is _safe_is_sprinting:
            is_sprinting_fn = self._scale_aware_is_sprinting
        fresh = self._runtime.capture()
        return self.sync(fresh, cur_now, want=False, is_sprinting_fn=is_sprinting_fn, sleep_fn=sleep_fn)


class _NoopSampleCollector(CoastalSampleCollector):
    """Disabled sample collector used during pier shuttle tests to suppress telemetry uploads."""

    def __init__(self) -> None:
        self.enabled = False

    def submit(
        self,
        frame: Frame | None,
        event: str,
        *,
        meta: Mapping[str, object] | None = None,
        priority: bool | None = None,
    ) -> bool:
        return False

    def maybe_capture_lighting_shift(self, frame: Frame) -> bool:
        return False


@dataclass
class _WalkClock:
    elapsed: float = 0.0

    def advance(self, dt: float) -> None:
        self.elapsed += dt


_COASTAL_CAST_REEL_POLICY = CastReelPolicy(
    unconfirmed_cast_log_fmt="第 {cast_idx} 次抛竿未确认入水，恢复巡逻。",
    escaped_retract_log_fmt="第 {cast_idx} 竿落点附近鱼影已游走，提前收竿重寻。",
    incomplete_reel_log_fmt="第 {cast_idx} 竿收线未完成（{reel_outcome}），恢复巡逻。",
    red_line_bounds=COAST_RED_LINE_ROI,
)


@dataclass(frozen=True)
class _AimCancelled:
    pass


@dataclass(frozen=True)
class _CastLoopStop:
    pass


@dataclass(frozen=True)
class _CastTargetLost:
    pass


_COASTAL_MODE_CONFIG = FishingModeConfig(mode_label="海岸巡逻钓鱼")



@agent_action("maapetit.coastal_fishing")
class CoastalFishingAction(CustomAction):
    """Autonomous top-down coastal patrol fishing loop for 《星布谷地》."""

    def __init__(self) -> None:
        super().__init__()
        self._cached_player_name: str | None = None
        self._last_turnaround_found_coast: bool = True
        self._last_pier_bypass_mode: str = "2d_fallback"
        self._last_smooth_turn_net_yaw_dx: int = 0

    @staticmethod
    def _dismiss_stuck_map_overlay(runtime: Runtime, frame: Frame) -> bool:
        """Close an accidentally lingering `M` world map safely: press `M` first, click close only if OCR re-confirms."""
        if not is_map_overlay_frame(frame):
            return False
        from maapetit.agent.navigation.beacon_nav import MAP_CLOSE_PT, VK_M, _is_map_open

        if not _is_map_open(runtime, frame):
            return False
        runtime.log("检测到 M 地图意外滞留（OCR 二次确认），优先按 M 键关闭恢复巡逻。", detail=True)
        runtime.press_key(VK_M, post_delay=0.38)
        if not runtime.stopped:
            after_m = runtime.capture()
            if _is_map_open(runtime, after_m):
                runtime.click(MAP_CLOSE_PT[0], MAP_CLOSE_PT[1], post_delay=0.32)
        return True


    @staticmethod
    def _is_reachable_fish(fish: FishShadow) -> bool:
        return 115.0 <= fish.cy <= COASTAL_FISH_MAX_Y and fish.dist_to_player <= 535.0

    def _verify_fish_multi_angle(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        candidate: FishShadow,
        *,
        target_quality: str = "all",
        tracker: CoastalAdaptiveTracker,
    ) -> tuple[FishShadow | None, int]:
        """Confirm a fish shadow from a shifted camera angle before committing to cast.

        Briefly yaws slightly toward the ocean (which shifts specular reflections and wave
        shadows differently from a real submerged fish silhouette), checks that a real
        fish shadow persists in open deep ocean, and returns `(verified_fish, yaw_applied)`.
        """
        adapter.check()
        # 1. Confirm after walking momentum settles.
        runtime.sleep(0.15)
        frame1 = runtime.capture()
        raw_f1 = detect_fish_shadows(frame1, max_y=COASTAL_FISH_MAX_Y, tracker=tracker)
        f1 = select_fish_shadows(
            [
                f
                for f in raw_f1
                if 125.0 <= f.cy <= COASTAL_FISH_MAX_Y and f.dist_to_player <= 520.0
            ],
            target_quality=target_quality,
        )
        first = match_fish_shadow(
            f1, (candidate.cx, candidate.cy), max_distance=95.0, is_gold=candidate.is_gold,
        )
        if first is None:
            return (None, 0)

        # 2. Shift viewing angle slightly toward the ocean side to confirm from a second angle.
        # Allow one brief re-capture (0.10s) if breaking surf momentarily hides the fish on frame2.
        yaw_dx = -65 if ocean_side == "left" else 65
        _nav_ctrl.relative_camera(runtime.controller, yaw_dx, 0)
        for attempt in range(2):
            runtime.sleep(0.12 if attempt == 0 else 0.10)
            if runtime.stopped:
                return (None, yaw_dx)
            frame2 = runtime.capture()
            raw_f2 = detect_fish_shadows(frame2, max_y=COASTAL_FISH_MAX_Y, tracker=tracker)
            f2 = select_fish_shadows(
                [
                    f
                    for f in raw_f2
                    if self._is_reachable_fish(f)
                ],
                target_quality=target_quality,
            )
            verified = match_fish_shadow(
                f2, (first.cx, first.cy), max_distance=150.0, is_gold=first.is_gold,
            )
            if verified is not None:
                return (verified, yaw_dx)

        # No fish confirmed at second angle -> restore original coastline yaw and keep patrolling.
        _nav_ctrl.relative_camera(runtime.controller, -yaw_dx, 0)
        runtime.sleep(0.08)
        return (None, 0)

    def _finish_cast_and_reel(
        self,
        runtime: RuntimeProtocol,
        adapter: ForegroundInputProtocol,
        vision: FishingVisionProtocol,
        detector: DialogueDetectorProtocol,
        food_vision: FoodVisionProtocol,
        *,
        bite_timeout: float,
        reel_timeout: float,
        record_harvest: bool,
        cast_idx: int,
        screenshot_dir: Path | None = None,
        mask_screenshot_uid: bool = True,
        drop_xy: tuple[int, int] | None = None,
        tracker: CoastalAdaptiveTracker,
        detect_reticle: Callable[[Frame], CastReticle | None] | None = None,
        duration_expired_fn: Callable[[], bool] = _never_expired,
        network_guard: NetworkReconnectGuard,
    ) -> CastReelOutcome:
        """Confirm cast, wait for golden hook bite, reel in, and settle catch dialogue/OCR."""
        no_nearby_fish_streak = 0
        last_escape_check_at: float | None = None

        def _reset_escape() -> None:
            nonlocal no_nearby_fish_streak
            no_nearby_fish_streak = 0

        def _check_coastal_escape(frame: Frame, now_b: float, bite_start: float) -> bool:
            nonlocal no_nearby_fish_streak, last_escape_check_at
            if drop_xy is None:
                return False
            if last_escape_check_at is None:
                last_escape_check_at = bite_start
            # Real bites on hooked fish arrive in ~4.5-7.5s. If >= 7.5s pass and no fish shadow
            # remains anywhere near the bobber drop point for 3 checks, the fish swam away -> retract early.
            if (now_b - bite_start) < 7.5 or (now_b - last_escape_check_at) < 0.45:
                return False
            last_escape_check_at = now_b
            dx0, dy0 = drop_xy
            ocean_b = segment_open_ocean(frame, tracker=tracker)
            detected_b = detect_fish_shadows(frame, ocean_mask=ocean_b, max_y=COASTAL_FISH_MAX_Y, tracker=tracker)
            nearby = [f for f in detected_b if ((f.cx - dx0) ** 2 + (f.cy - dy0) ** 2) ** 0.5 <= 185.0]
            if not nearby:
                no_nearby_fish_streak += 1
                return no_nearby_fish_streak >= 3
            no_nearby_fish_streak = 0
            return False

        outcome = finish_cast_and_reel(
            runtime,
            adapter,
            vision,
            detector,
            food_vision,
            policy=_COASTAL_CAST_REEL_POLICY,
            bite_timeout=bite_timeout,
            reel_timeout=reel_timeout,
            record_harvest=record_harvest,
            cast_idx=cast_idx,
            detect_radiant=True,
            screenshot_dir=screenshot_dir,
            mask_screenshot_uid=mask_screenshot_uid,
            detect_reticle=detect_reticle,
            duration_expired_fn=duration_expired_fn,
            network_guard=network_guard,
            check_escape=_check_coastal_escape,
            reset_escape=_reset_escape,
        )
        if (
            isinstance(outcome, CastCaught)
            and outcome.is_radiant
            and not outcome.stopped
        ):
            emit_radiant_catch(fish_name=outcome.name, cast_index=cast_idx)
        return outcome

    @staticmethod
    def _hold_keys_timed(
        adapter: ForegroundInput,
        key_names: tuple[str, ...],
        duration_s: float,
    ) -> None:
        """Hold one or more movement bindings simultaneously for `duration_s`, always releasing cleanly."""
        bindings = [adapter.bindings.get(name) for name in key_names]
        if not bindings:
            return
        pressed = []
        try:
            for b in bindings:
                adapter._down(b)
                pressed.append(b)
            adapter.wait(duration_s, restore=False)
        finally:
            for b in reversed(pressed):
                adapter._up(b)

    @staticmethod
    def _unwind_yaw(runtime: Runtime, yaw_dx: int) -> None:
        """Undo an accumulated horizontal camera yaw in safe <=240px chunks."""
        rem = -int(yaw_dx)
        while rem != 0 and not runtime.stopped:
            step = max(-240, min(240, rem))
            _nav_ctrl.relative_camera(runtime.controller, step, 0)
            rem -= step
            runtime.sleep(0.06)

    @staticmethod
    def _walk_guarded(
        runtime: Runtime,
        adapter: ForegroundInput,
        key_names: tuple[str, ...],
        max_duration_s: float,
        *,
        ocean_side: str | None = None,
        tracker: CoastalAdaptiveTracker,
        stop_on_ocean: bool = False,
        stop_on_front_ocean: bool = False,
        stop_on_shore_lane: bool = False,
        stop_on_pier: bool = False,
        desired_offset_px: float = 45.0,
        stop_if_ocean_lost: bool = False,
        min_ocean_ratio: float = 0.06,
        stall_confirm_ticks: int = 4,
        step_s: float = 0.12,
    ) -> str:
        """Hold movement keys up to `max_duration_s`, aborting early on obstacle stall or ocean boundary.

        Returns `"stopped" | "ocean" | "ocean_lost" | "stalled" | "done"`.
        """
        bindings = [adapter.bindings.get(name) for name in key_names]
        if not bindings:
            return "done"
        max_steps = max(1, int(round(max_duration_s / max(0.05, step_s))))
        prev_f = runtime.capture()
        stall_ticks = 0
        pressed = []
        t0 = task_time.monotonic()
        try:
            for b in bindings:
                adapter._down(b)
                pressed.append(b)
            for step_i in range(max_steps):
                if runtime.stopped:
                    return "stopped"
                runtime.sleep(step_s)
                if runtime.stopped:
                    return "stopped"
                cur_f = runtime.capture()
                oc = None
                if stop_on_ocean or stop_on_front_ocean or stop_on_shore_lane or stop_on_pier:
                    oc, pier_m = segment_coastal_scene(cur_f, tracker=tracker)
                    oh, ow = oc.shape[:2]
                    front_corridor = oc[: int(oh * 0.58), int(ow * 0.25) : int(ow * 0.75)]
                    if stop_on_pier and pier_m is not None:
                        p_guard = analyze_pier_obstacle(pier_m)
                        if isinstance(p_guard, PierDetected) and (
                            p_guard.near_feet_px >= 2500 or p_guard.blocking_center
                        ):
                            return "stalled"
                    if stop_on_front_ocean and _ahead_corridor_water_ratio(oc) >= 0.22:
                        return "ocean"
                    if stop_on_shore_lane and ocean_side in ("left", "right"):
                        steer_oc = extend_ocean_with_surf(cur_f, oc, pier_mask=pier_m)
                        coast_g = analyze_coastline(
                            cur_f,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            ocean_mask=steer_oc,
                        )
                        on_lane = (
                            coast_g.steer_err_x is not None
                            and (
                                (ocean_side == "left" and coast_g.steer_err_x >= -85.0)
                                or (ocean_side == "right" and coast_g.steer_err_x <= 85.0)
                            )
                        )
                        if coast_g.ocean_ratio >= 0.14 and on_lane:
                            return "ocean"
                    if stop_on_ocean:
                        if ocean_side in ("left", "right"):
                            side_half = oc[:, : ow // 2] if ocean_side == "left" else oc[:, ow // 2 :]
                            if (
                                float(np.mean(side_half > 0)) >= 0.06
                                or float(np.mean(front_corridor > 0)) >= 0.06
                            ):
                                return "ocean"
                        elif float(np.mean(oc > 0)) >= 0.05:
                            return "ocean"
                if stop_if_ocean_lost:
                    if oc is None:
                        oc = segment_open_ocean(cur_f, tracker=tracker)
                    if float(np.mean(oc > 0)) < min_ocean_ratio:
                        return "ocean_lost"
                mot = coastal_scene_motion(prev_f, cur_f, ocean_side=ocean_side, ocean_mask=oc)
                prev_f = cur_f
                # Ignore the initial ~0.25s character turn-around animation (especially when
                # pressing backward/strafe) so smooth beaches never abort retreats prematurely.
                if step_i >= 2 and mot < 1.25:
                    stall_ticks += 1
                    if stall_ticks >= stall_confirm_ticks:
                        return "stalled"
                else:
                    stall_ticks = 0
                if (task_time.monotonic() - t0) >= max_duration_s:
                    break
        finally:
            for b in reversed(pressed):
                adapter._up(b)
        return "done"

    def _scan_360_in_place(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        *,
        scan_sign: int,
        fallback_side: str,
        raised: bool = False,
        tracker: CoastalAdaptiveTracker,
        segment_fn: Callable[[Frame], tuple[Frame, Frame | None]] | None = None,
    ) -> tuple[str | None, bool, Frame | None]:
        """原地 360° 视觉找海（支持俯视弱海边锁定与多级递增抬头远望扫海，适配不同鼠标 DPI 并过滤顶部天空）。"""
        # 18 × 280 = 5040 px 水平总行程：即使在较低鼠标 DPI（~14 px/deg）下也能完整扫满 360°，
        # 避免低 DPI 电脑只转 2/3 圈留下盲区；高 DPI 电脑见海即早停，未早停时按精确像素步数原路回退。
        total_steps = 18
        step_dx = 280
        immediate_min = 0.08 if raised else 0.05
        sliver_min = 0.015
        total_up_dy = 0
        restored_pitch = False
        best_step = 0
        best_ratio = 0.0
        best_frame = None
        best_oc = None
        locked_early = False

        def _seg(frame: Frame) -> tuple[Frame, Frame | None]:
            if segment_fn is not None:
                return segment_fn(frame)
            return segment_coastal_scene(frame, tracker=tracker)

        def _eff_ocean(frame: Frame, oc: Frame, pr: Frame | None) -> Frame:
            if frame.ndim == 3 and oc.shape == frame.shape[:2]:
                return extend_ocean_with_surf(frame, oc, pier_mask=pr)
            return oc

        def _align_side_on_ocean(frame: Frame, ocean_mask: Frame) -> tuple[str, Frame]:
            side = detect_ocean_side(frame, ocean_mask=ocean_mask)
            if side is not None:
                return (side, frame)
            # Ocean is centered directly ahead/behind: turn ~90 deg so deep water sits cleanly along our flank.
            for _ in range(3):
                if runtime.stopped:
                    return (fallback_side, frame)
                _nav_ctrl.relative_camera(runtime.controller, -scan_sign * step_dx, 0)
                runtime.sleep(0.08)
            chk_f = runtime.capture()
            chk_oc, chk_pr = _seg(chk_f)
            chk_eff = _eff_ocean(chk_f, chk_oc, chk_pr)
            return (detect_ocean_side(chk_f, ocean_mask=chk_eff) or fallback_side, chk_f)

        def _restore_top_down_pitch() -> None:
            nonlocal restored_pitch
            if total_up_dy <= 0 or restored_pitch or runtime.stopped:
                return
            restore_steps = max(8, int(math.ceil((total_up_dy + 600) / 200.0)))
            pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=restore_steps, dy_step=200)
            restored_pitch = True

        try:
            # 俯视模式扫 1 级；抬头远望模式分 3 级递增抬头（-560 -> -1120 -> -1680 dy，并随已标定灵敏度自适应缩放），
            # 兼顾高 DPI（第 1 级即命中早停）与低 DPI（第 2/3 级抬到真正远望海平线视角），逐级提高顶部天空排除比例。
            if raised:
                px_per_deg = float(_tracker_px_per_deg_kwargs(tracker).get("px_per_deg", 8.0))
                pitch_scale = max(0.85, min(1.5, px_per_deg / 8.0))
                stage_up_dy = int(round(560.0 * pitch_scale))
                stage_specs = (
                    (stage_up_dy, 0.32),
                    (stage_up_dy, 0.40),
                    (stage_up_dy, 0.45),
                )
            else:
                stage_specs = ((0, 0.0),)

            found_direction = False
            for up_dy, exclude_top in stage_specs:
                if runtime.stopped:
                    return (None, False, None)
                rem_up = int(up_dy)
                while rem_up > 0:
                    if runtime.stopped:
                        return (None, False, None)
                    chunk = min(280, rem_up)
                    _nav_ctrl.relative_camera(runtime.controller, 0, -chunk)
                    total_up_dy += chunk
                    rem_up -= chunk
                    runtime.sleep(0.05)

                best_step = 0
                best_ratio = 0.0
                best_frame = None
                best_oc = None
                locked_early = False

                for step_idx in range(1, total_steps + 1):
                    if runtime.stopped:
                        return (None, False, None)
                    _nav_ctrl.relative_camera(runtime.controller, scan_sign * step_dx, 0)
                    runtime.sleep(0.07)
                    f = runtime.capture()
                    oc, pr = _seg(f)
                    eff_oc = _eff_ocean(f, oc, pr)
                    oc_r = _ocean_scan_ratio(
                        f,
                        eff_oc,
                        exclude_top_frac=exclude_top,
                        filter_sky=raised,
                    )
                    if oc_r > best_ratio:
                        best_ratio = oc_r
                        best_step = step_idx
                        best_frame = f
                        best_oc = eff_oc
                    if oc_r >= immediate_min:
                        locked_early = True
                        break

                if locked_early or (best_ratio >= sliver_min and best_frame is not None and best_oc is not None):
                    found_direction = True
                    break

            if not found_direction or best_frame is None or best_oc is None:
                return (None, False, None)

            if not locked_early:
                rewind_steps = _rewind_scan_steps(best_step, total_steps)
                for _ in range(rewind_steps):
                    if runtime.stopped:
                        return (None, False, None)
                    _nav_ctrl.relative_camera(runtime.controller, -scan_sign * step_dx, 0)
                    runtime.sleep(0.04)

            if raised:
                if runtime.stopped:
                    return (None, False, None)
                _restore_top_down_pitch()
                if runtime.stopped:
                    return (None, False, None)
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("forward",),
                    4.5,
                    ocean_side=None,
                    tracker=tracker,
                    stop_on_ocean=True,
                    stop_on_front_ocean=True,
                )
                if runtime.stopped:
                    return (None, False, None)
                f2 = runtime.capture()
                oc2, pr2 = _seg(f2)
                eff2 = _eff_ocean(f2, oc2, pr2)
                if _ocean_scan_ratio(f2, eff2) >= 0.05:
                    aligned_side, aligned_f = _align_side_on_ocean(f2, eff2)
                    return (aligned_side, True, aligned_f)
                return (None, False, None)

            if locked_early and best_ratio >= 0.14:
                aligned_side, aligned_f = _align_side_on_ocean(best_frame, best_oc)
                return (aligned_side, True, aligned_f)

            # Distant ocean sliver (or 5%~14% edge strip): walk straight toward it before
            # resuming patrol so we don't resume marooned inland.
            self._walk_guarded(
                runtime,
                adapter,
                ("forward",),
                2.2 if locked_early else 2.8,
                ocean_side=None,
                tracker=tracker,
                stop_on_ocean=not locked_early,
                stop_on_front_ocean=True,
            )
            if runtime.stopped:
                return (None, False, None)
            f2 = runtime.capture()
            oc2, pr2 = _seg(f2)
            eff2 = _eff_ocean(f2, oc2, pr2)
            if _ocean_scan_ratio(f2, eff2) >= 0.05:
                aligned_side, aligned_f = _align_side_on_ocean(f2, eff2)
                return (aligned_side, True, aligned_f)
            if locked_early:
                aligned_side, aligned_f = _align_side_on_ocean(best_frame, best_oc)
                return (aligned_side, True, aligned_f)
            return (None, False, None)
        finally:
            _restore_top_down_pitch()

    def _reacquire_lost_coast(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        last_ocean_side: str,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker,
        allow_map_return: bool = True,
        pier_recovery: Callable[[], str | None] | None = None,
        stop_pending: Callable[[], bool] = _never_expired,
    ) -> tuple[str | None, bool]:
        """Recover when deep ocean completely leaves view (e.g., wide shoal or inland drift).

        1. First scans 360 deg in place (top-down peak-sliver + raised-horizon sweep with sky filter).
        2. If still not found, optionally queries M-map for direct outer-ocean bearing (no NPC tracking).
        3. After a failed map return, fishing can reset via the pier and recheck the coast.
           Without pier recovery, probes up to 4 bounded outward headings with motion-guarded walking and boulder
           sidestepping; returns `(None, False)` if all probes fail so patrol stops safely.
        """
        adapter.release()
        scan_sign = -1 if last_ocean_side == "left" else 1

        def _align_side_on_ocean(frame, ocean_mask) -> str:
            side = detect_ocean_side(frame, ocean_mask=ocean_mask)
            if side is not None:
                return side
            # Ocean is centered directly ahead/behind: turn ~90 deg away from last_ocean_side
            # so the deep water sits cleanly along our flank.
            for _ in range(3):
                if runtime.stopped:
                    return last_ocean_side
                _nav_ctrl.relative_camera(runtime.controller, -scan_sign * 240, 0)
                runtime.sleep(0.08)
            chk_f = runtime.capture()
            chk_oc, _ = segment_coastal_scene(chk_f, tracker=tracker)
            return detect_ocean_side(chk_f, ocean_mask=chk_oc) or last_ocean_side

        # 1. Clean in-place 360-degree top-down camera scan first (with peak-sliver + surf lock).
        found_side, ok, _ = self._scan_360_in_place(
            runtime,
            adapter,
            scan_sign=scan_sign,
            fallback_side=last_ocean_side,
            raised=False,
            tracker=tracker,
        )
        if runtime.stopped or stop_pending():
            return (None, False)
        if ok:
            return (found_side, ok)

        # 1.2. If top-down view sees zero ocean (drifted inland), gently pitch up to a mid-horizon
        #      3rd-person view (filtering out top/sky) and sweep 360 deg to spot distant coastline.
        found_side, ok, _ = self._scan_360_in_place(
            runtime,
            adapter,
            scan_sign=scan_sign,
            fallback_side=last_ocean_side,
            raised=True,
            tracker=tracker,
        )
        if runtime.stopped or stop_pending():
            return (None, False)
        if ok:
            return (found_side, ok)

        # 1.5. 仅在巡逻中途确认过海岸（allow_map_return=True）且原地扫海无果时，复用大地图定位并追踪返海。
        if allow_map_return:
            map_side, map_ok, updated_name = return_to_coast_via_map(
                runtime,
                adapter,
                player_name=self._cached_player_name,
                segment_fn=lambda f: segment_coastal_scene(f, tracker=tracker)[0],
                label="海岸巡逻自动钓鱼",
                **_tracker_px_per_deg_kwargs(tracker),
            )
            if updated_name:
                self._cached_player_name = updated_name
            if runtime.stopped or stop_pending():
                return (None, False)
            if map_ok and map_side is not None:
                return (map_side, True)
            if pier_recovery is not None:
                side = pier_recovery()
                return (side, side is not None)

        # 2. Outward guarded escape probes (start toward last_ocean_side, then +90 deg each leg).
        for probe_idx in range(4):
            if runtime.stopped:
                return (None, False)
            # Rotate ~90 deg toward next candidate direction, watching for ocean on every yaw step.
            for _ in range(3):
                if runtime.stopped:
                    return (None, False)
                _nav_ctrl.relative_camera(runtime.controller, scan_sign * 240, 0)
                runtime.sleep(0.08)
                f_turn = runtime.capture()
                oc_turn, _ = segment_coastal_scene(f_turn, tracker=tracker)
                if float(np.mean(oc_turn > 0)) >= 0.05:
                    pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=6, dy_step=220)
                    return (_align_side_on_ocean(f_turn, oc_turn), True)

            walk_res = self._walk_guarded(
                runtime,
                adapter,
                ("forward",),
                2.2,
                ocean_side=None,
                tracker=tracker,
                stop_on_ocean=True,
            )
            if walk_res == "stopped" or runtime.stopped:
                return (None, False)
            if walk_res == "ocean":
                f_hit = runtime.capture()
                oc_hit, _ = segment_coastal_scene(f_hit, tracker=tracker)
                pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=6, dy_step=220)
                return (_align_side_on_ocean(f_hit, oc_hit), True)
            if walk_res == "stalled":
                # Blocked by a boulder/tree/fence: immediately back off and sidestep around it.
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("backward",),
                    0.55,
                    ocean_side=None,
                    tracker=tracker,
                )
                if runtime.stopped:
                    return (None, False)
                strafe_key = "right" if probe_idx % 2 == 0 else "left"
                strafe_res = self._walk_guarded(
                    runtime,
                    adapter,
                    (strafe_key,),
                    0.85,
                    ocean_side=None,
                    tracker=tracker,
                    stop_on_ocean=True,
                )
                if strafe_res == "stopped" or runtime.stopped:
                    return (None, False)
                if strafe_res == "ocean":
                    f_hit = runtime.capture()
                    oc_hit, _ = segment_coastal_scene(f_hit, tracker=tracker)
                    pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=6, dy_step=220)
                    return (_align_side_on_ocean(f_hit, oc_hit), True)

        return (None, False)

    def _backoff_before_smooth_turn(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        duration_s: float = _SMOOTH_TURN_BACKOFF_S,
        tracker: CoastalAdaptiveTracker,
    ) -> str:
        """平滑掉头前的带运动/停止守护短暂物理后退（长于 ~0.25s 转身动画），异常失焦时兜底安全松键。"""
        if runtime.stopped or duration_s <= 0.0:
            return "stopped" if runtime.stopped else "done"
        back_b = adapter.bindings.get("backward")
        try:
            return self._walk_guarded(
                runtime,
                adapter,
                ("backward",),
                float(duration_s),
                ocean_side=ocean_side,
                tracker=tracker,
            )
        except BaseException:
            # _walk_guarded 内部 _up() 在失焦/停止时可能因 check() 抛错，此处走 release_key 防止卡键。
            _safe_release_binding(adapter, back_b)
            raise

    def _smooth_turn_around(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        old_ocean_side: str,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker,
        close_to_rock: bool = False,
        label: str = "海岸尽头岩石",
        config: SmoothTurnConfig = _DEFAULT_SMOOTH_TURN_CONFIG,
        step_sleep_s: float = 0.035,
    ) -> tuple[str, bool]:
        """基于 `SmoothTurnServo` 的 S-curve 平滑 180° 转镜掉头，返回 `(new_side, ok)`。

        - 观测与压俯角复核均接入 `extend_ocean_with_surf`，适配晴天宽白浪海滩；
        - 压俯角复核严格校验海面像素/占比、`has_ahead_coast`、`inland_ocean_ratio < cfg.max_inland_ocean_ratio`
          与 `ahead_water <= cfg.max_ahead_water`，任一不足时显式清空目标方向并判失败；
        - 任何失败路径在返回 `(old_ocean_side, False)` 前均先调 `_unwind_yaw(runtime, sent_yaw_dx)`
          回正已转出的累计水平视角（`_unwind_yaw` 内部自动取负 `rem = -int(yaw_dx)`），
          避免回退 `_do_turnaround` 时带着歪角继续倒退和再转 180°。
        """
        self._last_smooth_turn_net_yaw_dx = 0
        if old_ocean_side not in ("left", "right") or runtime.stopped:
            return (old_ocean_side, False)
        cfg = config
        servo = SmoothTurnServo(old_ocean_side, config=cfg, close_to_rock=bool(close_to_rock))
        t0 = task_time.monotonic()
        final_reason = ""
        locked = False
        final_side: str | None = None
        sent_yaw_dx = 0
        succeeded = False
        adapter.release()

        def _send_yaw(dx_val: int) -> None:
            nonlocal sent_yaw_dx
            if dx_val != 0:
                # SmoothTurnServo already paces its own S-curve steps against a 4.8s wall-clock
                # deadline (`cfg.max_duration_s`); stacking humanized sub-stepping on top would
                # blow that budget and desync the servo's timing-based convergence logic.
                _nav_ctrl.relative_camera(runtime.controller, int(dx_val), 0, humanize=False)
                sent_yaw_dx += int(dx_val)
                self._last_smooth_turn_net_yaw_dx = sent_yaw_dx

        try:
            for _ in range(64):
                if runtime.stopped:
                    return (old_ocean_side, False)
                if servo.stage == "backoff":
                    b_step = servo.step(now=task_time.monotonic())
                    if b_step.backoff_s > 0.0:
                        back_res = self._backoff_before_smooth_turn(
                            runtime,
                            adapter,
                            old_ocean_side,
                            duration_s=b_step.backoff_s,
                            tracker=tracker,
                        )
                        if back_res == "stopped" or runtime.stopped:
                            return (old_ocean_side, False)
                    continue

                if servo.stage == "rollback":
                    rb = servo.step(now=task_time.monotonic())
                    final_reason = rb.reason
                    if rb.action == "rollback" and rb.yaw_dx != 0:
                        _send_yaw(int(rb.yaw_dx))
                        runtime.sleep(step_sleep_s)
                        continue
                    if rb.action == "locked":
                        locked = True
                        final_side = rb.target_side or servo.new_side
                    break

                obs_side: str | None = None
                oc_px = 0
                ahead_w = 0.0
                inland_r = 0.0
                has_ahead = False
                err_x: float | None = None
                any_ahead: bool | None = None
                any_err: float | None = None

                if servo.progress_yaw_dx >= min(cfg.converge_start_dx, cfg.min_turn_dx):
                    cur_f = runtime.capture()
                    if cur_f.ndim == 3 and cur_f.size > 0:
                        raw_oc, pier_m = segment_coastal_scene(cur_f, tracker=tracker)
                        oc = extend_ocean_with_surf(cur_f, raw_oc, pier_mask=pier_m)
                        oc_px = int(np.count_nonzero(oc))
                        ahead_w = _ahead_corridor_water_ratio(oc)
                        if oc_px >= cfg.min_ocean_px:
                            obs_side = detect_ocean_side(cur_f, ocean_mask=oc)
                        c_tgt = analyze_coastline(
                            cur_f, servo.new_side, desired_offset_px=desired_offset_px, ocean_mask=oc
                        )
                        has_ahead = bool(c_tgt.has_ahead_coast)
                        err_x = c_tgt.steer_err_x
                        inland_r = float(c_tgt.inland_ocean_ratio)
                        if obs_side in ("left", "right") and obs_side != servo.new_side:
                            c_any = analyze_coastline(
                                cur_f, obs_side, desired_offset_px=desired_offset_px, ocean_mask=oc
                            )
                            any_ahead = bool(c_any.has_ahead_coast)
                            any_err = c_any.steer_err_x

                st = servo.step(
                    now=task_time.monotonic(),
                    obs_side=obs_side,
                    oc_px=oc_px,
                    has_ahead_coast=has_ahead,
                    steer_err_x=err_x,
                    ahead_w=ahead_w,
                    inland_ocean_ratio=inland_r,
                    any_has_ahead_coast=any_ahead,
                    any_steer_err_x=any_err,
                )
                final_reason = st.reason
                if st.action in ("yaw", "rollback"):
                    if st.yaw_dx != 0:
                        _send_yaw(int(st.yaw_dx))
                    runtime.sleep(step_sleep_s)
                    continue
                if st.action == "locked":
                    locked = True
                    final_side = st.target_side or servo.new_side
                break

            if runtime.stopped or not locked or final_side != servo.new_side or final_side == old_ocean_side:
                if not runtime.stopped and sent_yaw_dx != 0:
                    runtime.log(
                        f"平滑掉头未锁定目标侧海面（reason={final_reason or 'unfinished'}，净转 {sent_yaw_dx:+d} dx），"
                        "先回正视角再回退常规掉头。",
                        detail=True,
                    )
                return (old_ocean_side, False)

            # 压回最俯视后严格复核海面像素/占比、前向岸线与前向走廊水比，防止面向深海或 90° 湾口误报成功。
            pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=2, dy_step=150)
            if runtime.stopped:
                return (old_ocean_side, False)
            post_side: str | None = None
            obs_chk: str | None = None
            post_ocean_px = 0
            post_ocean_ratio = 0.0
            post_has_ahead = False
            post_inland_ratio = 1.0
            post_ahead_water = 1.0
            inland_trim_sign = 1 if servo.new_side == "left" else -1
            for trim_try in range(4):
                chk_f = runtime.capture()
                if chk_f.ndim != 3 or chk_f.size == 0:
                    break
                chk_raw, chk_pier = segment_coastal_scene(chk_f, tracker=tracker)
                chk_oc = extend_ocean_with_surf(chk_f, chk_raw, pier_mask=chk_pier)
                post_ocean_px = int(np.count_nonzero(chk_oc))
                post_ocean_ratio = float(post_ocean_px) / float(max(1, chk_oc.size))
                post_ahead_water = _ahead_corridor_water_ratio(chk_oc)
                if (
                    post_ocean_px >= cfg.min_ocean_px
                    and post_ocean_ratio >= float(cfg.min_verify_ocean_ratio)
                ):
                    obs_chk = detect_ocean_side(chk_f, ocean_mask=chk_oc)
                    if obs_chk == servo.new_side:
                        c_post = analyze_coastline(
                            chk_f,
                            servo.new_side,
                            desired_offset_px=desired_offset_px,
                            ocean_mask=chk_oc,
                        )
                        post_has_ahead = bool(c_post.has_ahead_coast)
                        post_inland_ratio = float(c_post.inland_ocean_ratio)
                        post_steer_err = c_post.steer_err_x
                        post_patrol_ratio = c_post.ocean_ratio
                        if (
                            post_has_ahead
                            and post_steer_err is not None
                            and abs(float(post_steer_err)) <= 215.0
                            and post_patrol_ratio >= 0.06
                            and post_inland_ratio < float(cfg.max_inland_ocean_ratio)
                            and post_ahead_water <= float(cfg.max_ahead_water)
                        ):
                            post_side = obs_chk
                            break
                        # Curved shoreline after pitch-down: ocean is already on `new_side`, only slightly
                        # angled seaward (`post_ahead_water > max`) or slightly off-lane (`|steer_err| > 215`).
                        # Trim up to 3 small steps in the true corrective direction via `_send_yaw` instead of
                        # aborting into a double turnaround!
                        if (
                            trim_try < 3
                            and (not runtime.stopped)
                            and post_patrol_ratio >= 0.06
                            and (
                                post_ahead_water > float(cfg.max_ahead_water)
                                or post_inland_ratio >= float(cfg.max_inland_ocean_ratio)
                                or (post_steer_err is not None and abs(float(post_steer_err)) > 215.0)
                                or (not post_has_ahead)
                            )
                        ):
                            if (
                                post_ahead_water > float(cfg.max_ahead_water)
                                or post_inland_ratio >= float(cfg.max_inland_ocean_ratio)
                            ):
                                trim_dx = inland_trim_sign * 120
                            elif post_steer_err is not None and abs(float(post_steer_err)) > 215.0:
                                trim_dx = 120 if float(post_steer_err) > 0.0 else -120
                            elif post_steer_err is not None and abs(float(post_steer_err)) > 80.0:
                                trim_dx = 120 if float(post_steer_err) > 0.0 else -120
                            else:
                                trim_dx = inland_trim_sign * 120
                            _send_yaw(trim_dx)
                            runtime.sleep(0.06)
                            continue
                break
            if post_side is None or post_side == old_ocean_side or post_side != servo.new_side:
                servo.invalidate_lock("post_pitch_verify_failed")
                runtime.log(
                    f"平滑掉头压俯角复核未通过（post_side={post_side}，obs={obs_chk}，期望={servo.new_side}，"
                    f"海面 {post_ocean_px}px / {post_ocean_ratio * 100:.1f}%，"
                    f"前岸={post_has_ahead}，内陆海比={post_inland_ratio:.2f}，前廊水比={post_ahead_water:.2f}，"
                    f"净转 {sent_yaw_dx:+d} dx），先回正视角再交由常规掉头兜底。",
                    detail=True,
                )
                return (old_ocean_side, False)
            final_side = post_side
            succeeded = True
        finally:
            if (not succeeded) and (not runtime.stopped) and sent_yaw_dx != 0:
                self._unwind_yaw(runtime, sent_yaw_dx)
            adapter.release()

        elapsed_s = max(0.0, task_time.monotonic() - t0)
        side_cn = "右侧" if final_side == "right" else "左侧"
        mode_cn = "平滑回拉" if final_reason.startswith("rollback") else "闭环锁定"
        runtime.log(
            f"识别{label}，已平滑掉头沿反方向继续巡逻"
            f"（{mode_cn}:{final_reason}，海面位于{side_cn}，净转 {sent_yaw_dx:+d} dx / {servo.step_count} 步，耗时 {elapsed_s:.2f}s）。"
        )
        return (final_side, True)

    def _try_smooth_turn_with_streak(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        desired_offset_px: float,
        walk_time: float,
        last_turnaround_walk: float,
        quick_stall_streak: int,
        tracker: CoastalAdaptiveTracker,
        backoff_s: float = _SMOOTH_TURN_BACKOFF_S,
        label: str = "海岸尽头障碍",
        config: SmoothTurnConfig = _DEFAULT_SMOOTH_TURN_CONFIG,
    ) -> tuple[str, str, int]:
        """按 9s 连续卡阻规则分流平滑掉头与常规升级脱困，返回 `(outcome, new_side, next_streak)`。

        当 `next_streak >= 1` 时直接返回 `"fallback"` 跳过平滑掉头，由调用方以已更新的连击阶数
        交回 `_do_turnaround`（避免二次递增）；首次卡阻（`next_streak == 0`）先执行带运动/停止守护
        的短暂物理后退，再执行平滑掉头（`close_to_rock=False` 防止重复后退）。
        """
        next_streak = _next_quick_stall_streak(walk_time, last_turnaround_walk, quick_stall_streak)
        if next_streak >= 1:
            runtime.log(
                f"9s 内连续卡阻（第 {next_streak} 阶），跳过平滑掉头并直接升级常规脱困。",
                detail=True,
            )
            return ("fallback", ocean_side, next_streak)
        if backoff_s > 0.0:
            back_res = self._backoff_before_smooth_turn(
                runtime,
                adapter,
                ocean_side,
                duration_s=backoff_s,
                tracker=tracker,
            )
            if back_res == "stopped" or runtime.stopped:
                return ("stopped", ocean_side, next_streak)
        new_side, smooth_ok = self._smooth_turn_around(
            runtime,
            adapter,
            ocean_side,
            desired_offset_px=desired_offset_px,
            tracker=tracker,
            close_to_rock=False,
            label=label,
            config=config,
        )
        if runtime.stopped:
            return ("stopped", ocean_side, next_streak)
        if smooth_ok:
            return ("smooth_turned", new_side, next_streak)
        return ("fallback", ocean_side, next_streak)

    def _bypass_pier_with_pose(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        init_pose: PierPose,
        pier_loc: CoastalPierLocalizer,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker,
        init_vo_anchor: PierVoAnchor | None = None,
    ) -> str:
        """Closed-loop 3-DOF Bird's-Eye SIFT waypoint bypass around a recognized wooden pier.

        Navigates fixed pier-world waypoints `(WP1 -> WP2 -> WP3)` projected into camera-relative
        WASD controls via `pier_world_delta_to_keys`, immune to white umbrella occlusion and
        screen bounding-box jumps. Uses hybrid Atlas + same-lighting live BEV visual odometry
        when supported by `pier_loc` so night/overcast/sunset mid-pier corridors stay locked
        without needing static keyframes for every meter and lighting. Once the player passes
        behind the ramp onto the final return leg (`WP3`) and the pier scrolls off the bottom
        of the screen, smoothly holds diagonal `forward + seaward` until the normal shoreline
        lane is re-acquired.

        Returns `"ok" | "blocked" | "lost" | "stopped"`.
        """
        fwd_b = adapter.bindings.get("forward")
        inland_key = "right" if ocean_side == "left" else "left"
        seaward_key = "left" if ocean_side == "left" else "right"
        inland_b = adapter.bindings.get(inland_key)
        seaward_b = adapter.bindings.get(seaward_key)

        wps = plan_pier_bypass_waypoints(ocean_side, init_pose)
        wp_idx = 0
        last_pose = init_pose
        vo_anchor = init_vo_anchor
        vo_hits = 0
        cum_yaw_align_dx = 0
        vo_frozen_ticks = 0
        stall_anchor_xy = (init_pose.x, init_pose.y)
        reached_inland_corridor = (not is_pose_on_pier_deck(init_pose)) and init_pose.x <= -28.0
        pose_miss_ticks = 0
        stall_ticks = 0
        last_mot = 0.0
        reacquired = False
        blocked = False
        lost_early = False
        held_set: set[Binding] = set()
        last_valid_keys: set[Binding] = set()
        prev_f = runtime.capture()
        t_start = task_time.monotonic()
        last_pose_at = t_start
        player_feet_y = 420.0

        def _set_keys(want: set[Binding]) -> None:
            for b in list(held_set - want):
                adapter._up(b)
                held_set.remove(b)
            for b in list(want - held_set):
                adapter._down(b)
                held_set.add(b)

        runtime.log(
            f"码头 3-DOF 位姿锁定（x={init_pose.x:+.0f}, y={init_pose.y:+.0f}, "
            f"朝向={init_pose.yaw_deg:+.0f}°, 内点={init_pose.inliers}），按固定航点闭环绕行。",
            detail=True,
        )

        try:
            # Square skewed camera yaw gently toward shore-parallel (`0°` / `180°`) using the
            # measured 3-DOF pier yaw so `W + seaward` return is never fighting an inland tilt.
            yaw_scale_kw = _tracker_px_per_deg_kwargs(tracker)
            init_eff_yaw = init_pose.yaw_deg
            if init_pose.inliers >= 12:
                init_align_dx = pier_yaw_align_dx(ocean_side, init_pose.yaw_deg, **yaw_scale_kw)
                if init_align_dx != 0:
                    _nav_ctrl.relative_camera(runtime.controller, init_align_dx, 0)
                    init_eff_yaw += init_align_dx / float(yaw_scale_kw.get("px_per_deg", 8.0))
                    # On heavily skewed entries (>= ~30° off shore-parallel, e.g. right after a
                    # curved-coast turnaround), take one brief extra pre-align step before walking
                    # so WASD starts with a near-square camera instead of crab-walking into the pier.
                    if abs(init_align_dx) >= 160 and not runtime.stopped:
                        runtime.sleep(0.06)
                        if not runtime.stopped:
                            second_dx = pier_yaw_align_dx(ocean_side, init_eff_yaw, **yaw_scale_kw)
                            if second_dx != 0:
                                _nav_ctrl.relative_camera(runtime.controller, second_dx, 0)
                                init_eff_yaw += second_dx / float(yaw_scale_kw.get("px_per_deg", 8.0))

            # Start moving immediately on tick 0 using the already-locked initial pose.
            init_keys = pier_world_delta_to_keys(
                wps[0][0] - init_pose.x,
                wps[0][1] - init_pose.y,
                init_eff_yaw,
                keep_forward=not is_pose_on_pier_deck(init_pose),
            )
            init_want = {adapter.bindings.get(k) for k in init_keys}
            if init_want:
                _set_keys(init_want)
                last_valid_keys = set(init_want)

            while not runtime.stopped:
                runtime.sleep(0.09)
                if runtime.stopped:
                    return "stopped"
                now_t = task_time.monotonic()
                if (now_t - t_start) >= 11.0:
                    break

                cur_f = runtime.capture()
                oc_c, pr_c = segment_coastal_scene(cur_f, tracker=tracker)
                p_st = analyze_pier_obstacle(pr_c)
                # Use surf-extended ocean for shoreline-lane reacquisition once the pier has
                # scrolled off screen so wide daytime surf foam never delays return exit.
                coast_oc = (
                    extend_ocean_with_surf(cur_f, oc_c, pier_mask=pr_c)
                    if p_st.total_px < 3500
                    else oc_c
                )
                coast_c = analyze_coastline(
                    cur_f,
                    ocean_side,
                    desired_offset_px=desired_offset_px,
                    ocean_mask=coast_oc,
                )
                mot = coastal_scene_motion(prev_f, cur_f, ocean_side=ocean_side, ocean_mask=oc_c)
                last_mot = mot
                prev_f = cur_f

                pier_in_side_front = _is_pier_in_side_front(p_st, player_feet_y=player_feet_y)
                shore_reacquired = _pier_return_shoreline_reacquired(
                    coast_c,
                    ocean_side,
                    pier_in_side_front=pier_in_side_front,
                    pier_total_px=p_st.total_px,
                )

                if p_st.total_px < 3500:
                    # Pier has scrolled off screen: never run open-loop live_vo on blank sand or
                    # static HUD overlays (e.g. left-side area-building cards) which would freeze
                    # the pose and keep marching inland instead of returning seaward.
                    vo_anchor = None
                    vo_frozen_ticks = 0

                pose, vo_anchor = pier_loc.estimate_pose_tracked(
                    cur_f,
                    ocean_mask=oc_c,
                    hint_xy=(last_pose.x, last_pose.y),
                    ocean_side=ocean_side,
                    vo_anchor=vo_anchor,
                )
                if pose is not None and pose.keyframe == "live_vo":
                    vo_step_px = math.hypot(pose.x - last_pose.x, pose.y - last_pose.y)
                    vo_step_yaw = abs(
                        ((pose.yaw_deg - last_pose.yaw_deg + 180.0) % 360.0) - 180.0
                    )
                    if p_st.total_px < 3500:
                        pose = None
                        vo_anchor = None
                        vo_frozen_ticks = 0
                    elif mot >= 2.5 and vo_step_px < 3.0 and vo_step_yaw < 1.0:
                        vo_frozen_ticks += 1
                        if vo_frozen_ticks >= 3:
                            pose = None
                            vo_anchor = None
                            vo_frozen_ticks = 0
                    else:
                        vo_frozen_ticks = 0
                elif pose is not None:
                    vo_frozen_ticks = 0
                pose_moved = False
                if pose is not None:
                    if pose.keyframe == "live_vo":
                        vo_hits += 1
                    if math.hypot(pose.x - stall_anchor_xy[0], pose.y - stall_anchor_xy[1]) >= 14.0:
                        pose_moved = True
                        stall_anchor_xy = (pose.x, pose.y)
                    last_pose = pose
                    last_pose_at = now_t
                    pose_miss_ticks = 0
                    if (not is_pose_on_pier_deck(pose)) and pose.x <= -28.0:
                        reached_inland_corridor = True
                    eff_yaw = pose.yaw_deg
                    if pose.inliers >= 14 and abs(cum_yaw_align_dx) < 380:
                        align_dx = pier_yaw_align_dx(ocean_side, pose.yaw_deg, **yaw_scale_kw)
                        if align_dx != 0:
                            rem = max(0, 380 - abs(cum_yaw_align_dx))
                            clamped = int(max(-rem, min(rem, align_dx)))
                            if clamped != 0:
                                _nav_ctrl.relative_camera(runtime.controller, clamped, 0)
                                cum_yaw_align_dx += clamped
                                eff_yaw += clamped / float(yaw_scale_kw.get("px_per_deg", 8.0))
                    # Advance through reached waypoints (or waypoints already cleared inland along travel axis).
                    # Never skip an inland-corridor waypoint (`tx <= -30`) while still seaward of `x = -28`,
                    # otherwise approaching near `x = -17` would snap straight `W` into the ramp bevel.
                    while wp_idx < len(wps) - 1:
                        tx, ty = wps[wp_idx]
                        dist = math.hypot(tx - pose.x, ty - pose.y)
                        inland_clear = (tx > -30.0) or (pose.x <= -28.0)
                        past_entire_ramp = (not is_pose_on_pier_deck(pose)) and (
                            (ocean_side == "right" and pose.y >= 135.0)
                            or (ocean_side == "left" and pose.y <= -135.0)
                        )
                        cleared_axis = (
                            pose.x <= -28.0
                            and not is_pose_on_pier_deck(pose)
                            and (
                                (ocean_side == "right" and pose.y >= ty - 12.0)
                                or (ocean_side == "left" and pose.y <= ty + 12.0)
                            )
                        )
                        if (dist <= 55.0 and inland_clear) or cleared_axis or past_entire_ramp:
                            wp_idx += 1
                        else:
                            break
                    # Once we have rounded into the inland sand corridor AND crossed past the ramp
                    # center (`y >= 20` / `<= -20`), if the pier mask is already visibly behind feet
                    # (`total_px >= 3500` and `not pier_in_side_front`), switch straight to the
                    # diagonal return leg instead of holding extra straight `W`.
                    past_ramp_mid = (
                        (ocean_side == "right" and pose.y >= 20.0)
                        or (ocean_side == "left" and pose.y <= -20.0)
                    )
                    if (
                        reached_inland_corridor
                        and past_ramp_mid
                        and p_st.total_px >= 3500
                        and (not pier_in_side_front)
                        and wp_idx < len(wps) - 1
                    ):
                        wp_idx = len(wps) - 1

                    on_return_leg = wp_idx == len(wps) - 1
                    well_past_ramp = (
                        (ocean_side == "left" and pose.y <= -135.0)
                        or (ocean_side == "right" and pose.y >= 145.0)
                    )
                    pier_visibly_behind_pose = (
                        isinstance(p_st, PierDetected)
                        and (not pier_in_side_front)
                        and p_st.pier_top_y >= player_feet_y
                    )
                    return_side_blocked = (
                        pier_in_side_front
                        and (not pier_visibly_behind_pose)
                        and (
                            (isinstance(p_st, PierDetected) and p_st.blocking_center)
                            or not well_past_ramp
                        )
                    )
                    if on_return_leg and not is_pose_on_pier_deck(pose):
                        if shore_reacquired or (
                            (not return_side_blocked)
                            and _pier_return_shoreline_reacquired(
                                coast_c,
                                ocean_side,
                                pier_in_side_front=False,
                                pier_total_px=p_st.total_px,
                            )
                        ):
                            reacquired = True
                            break
                        passed_return_wp = (
                            (ocean_side == "left" and pose.y <= wps[-1][1] + 55.0)
                            or (ocean_side == "right" and pose.y >= wps[-1][1] - 55.0)
                        )
                        if (
                            (
                                math.hypot(wps[-1][0] - pose.x, wps[-1][1] - pose.y) <= 65.0
                                or (passed_return_wp and pose.x >= 165.0)
                            )
                            and coast_c.ocean_ratio >= 0.08
                            and (coast_c.ocean_ratio >= 0.10 or coast_c.has_ahead_coast)
                            and not return_side_blocked
                        ):
                            reacquired = True
                            break

                    tx, ty = wps[wp_idx]
                    if on_return_leg and not is_pose_on_pier_deck(pose):
                        # Final return leg only advances forward/seaward toward the shoreline —
                        # never pull backwards or back inland to orbit `WP3` if already past it.
                        tx = max(tx, pose.x)
                        if ocean_side == "left" and pose.y <= ty + 40.0:
                            ty = pose.y - 180.0
                        elif ocean_side == "right" and pose.y >= ty - 40.0:
                            ty = pose.y + 180.0
                    key_names = pier_world_delta_to_keys(
                        tx - pose.x,
                        ty - pose.y,
                        eff_yaw,
                        keep_forward=not is_pose_on_pier_deck(pose),
                    )
                    want = {adapter.bindings.get(k) for k in key_names}
                    # On the final return leg, never cut seaward while the ramp is still in side-front,
                    # but ignore offshore dock extensions once well past the ramp (`well_past_ramp`).
                    if on_return_leg and return_side_blocked:
                        want = {fwd_b}
                    if want:
                        _set_keys(want)
                        last_valid_keys = set(want)
                else:
                    pose_miss_ticks += 1
                    pier_visibly_behind = (
                        isinstance(p_st, PierDetected)
                        and (not pier_in_side_front)
                        and p_st.pier_top_y >= player_feet_y
                    )
                    passed_ramp = pier_visibly_behind or (
                        reached_inland_corridor
                        and (
                            (not pier_in_side_front)
                            or (
                                (ocean_side == "right" and last_pose.y >= 20.0)
                                or (ocean_side == "left" and last_pose.y <= -20.0)
                            )
                        )
                    )
                    if passed_ramp and wp_idx < len(wps) - 1:
                        wp_idx = len(wps) - 1
                    on_return_leg = wp_idx == len(wps) - 1
                    if on_return_leg:
                        well_past_ramp = (
                            (ocean_side == "left" and last_pose.y <= -135.0)
                            or (ocean_side == "right" and last_pose.y >= 145.0)
                        )
                        return_side_blocked = (
                            pier_in_side_front
                            and (not pier_visibly_behind)
                            and (
                                (isinstance(p_st, PierDetected) and p_st.blocking_center)
                                or not well_past_ramp
                            )
                        )
                        if shore_reacquired or (
                            (not return_side_blocked)
                            and _pier_return_shoreline_reacquired(
                                coast_c,
                                ocean_side,
                                pier_in_side_front=False,
                                pier_total_px=p_st.total_px,
                            )
                        ):
                            reacquired = True
                            break
                        # Pier naturally scrolled off screen after clearing ramp -> hold diagonal return!
                        _set_keys({fwd_b} if return_side_blocked else {fwd_b, seaward_b})
                    else:
                        # Bound blind dead-reckoning by real wall-clock time (`<= 0.65s`) so high
                        # stutter/low FPS never turns 5 miss ticks into 2+ seconds of blind marching.
                        # Never coast pure sideways inland (`inland_b` without `fwd_b`) blindly:
                        # hand off immediately to live 2D `pier_mask` fallback instead.
                        lost_elapsed = max(0.0, now_t - last_pose_at)
                        pure_inland_coast = (
                            inland_b is not None
                            and inland_b in last_valid_keys
                            and fwd_b not in last_valid_keys
                        )
                        if pure_inland_coast:
                            can_coast = pose_miss_ticks <= 1 and lost_elapsed <= 0.25 and bool(last_valid_keys)
                        else:
                            can_coast = pose_miss_ticks <= 5 and lost_elapsed <= 0.65 and bool(last_valid_keys)
                        if can_coast:
                            _set_keys(last_valid_keys)
                        else:
                            lost_early = True
                            break

                if (not pose_moved) and mot < 1.3 and (now_t - t_start) >= 0.30:
                    stall_ticks += 1
                else:
                    stall_ticks = 0
                if stall_ticks >= 6:
                    blocked = True
                    break
        finally:
            held_set.clear()
            adapter.release()

        if runtime.stopped:
            return "stopped"
        if lost_early:
            vo_note = f", vo={vo_hits}" if vo_hits > 0 else ""
            runtime.log(
                f"码头 3-DOF 位姿中途丢失（最后位姿=({last_pose.x:+.0f},{last_pose.y:+.0f}), "
                f"朝向={last_pose.yaw_deg:+.0f}°, wp={wp_idx}/{len(wps)}{vo_note}, 耗时={task_time.monotonic() - t_start:.2f}s）。",
                detail=True,
            )
            return "lost"
        if blocked:
            runtime.log(
                f"码头 3-DOF 绕行受阻退出（pos=({last_pose.x:+.0f},{last_pose.y:+.0f}), "
                f"朝向={last_pose.yaw_deg:+.0f}°, wp={wp_idx}/{len(wps)}, mot={last_mot:.1f}, "
                f"耗时={task_time.monotonic() - t_start:.2f}s）。",
                detail=True,
            )
            return "blocked"
        if reacquired:
            return "ok"
        final_f = runtime.capture()
        final_oc, final_pr = segment_coastal_scene(final_f, tracker=tracker)
        final_p = analyze_pier_obstacle(final_pr)
        final_coast_oc = (
            extend_ocean_with_surf(final_f, final_oc, pier_mask=final_pr)
            if final_p.total_px < 3500
            else final_oc
        )
        final_coast = analyze_coastline(
            final_f,
            ocean_side,
            desired_offset_px=desired_offset_px,
            ocean_mask=final_coast_oc,
        )
        ok_timeout = wp_idx == len(wps) - 1 and final_coast.ocean_ratio >= 0.10
        if not ok_timeout:
            runtime.log(
                f"码头 3-DOF 绕行超时退出（pos=({last_pose.x:+.0f},{last_pose.y:+.0f}), "
                f"朝向={last_pose.yaw_deg:+.0f}°, wp={wp_idx}/{len(wps)}, "
                f"oc={final_coast.ocean_ratio:.2f}, pier={final_p.total_px}, 耗时={task_time.monotonic() - t_start:.2f}s）。",
                detail=True,
            )
        return "ok" if ok_timeout else "blocked"

    def _bypass_pier_obstacle(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker,
        near_feet_px: int = 0,
        init_frame: Frame,
        init_ocean: Frame,
    ) -> bool:
        """Proactively glide around a wooden coastal pier (3-DOF SIFT pose first, mask servo fallback).

        1. First probes `CoastalPierLocalizer` for metric 3-DOF pose `(x, y, yaw_deg)` in the
           unified wooden-pier frame and tracks fixed sand-corridor waypoints around both sides
           of the pier (including umbrella-occluded approaches and on-deck ramp exits).
        2. If the pier is not recognized in the atlas (e.g. unknown island pier or extreme dark),
           falls back seamlessly to closed-loop `pier_mask` diagonal glide (`forward + inland` ->
           `forward` -> `forward + seaward`).

        Returns True when the pier is cleared and the shoreline is re-acquired; returns False
        if physically blocked so the caller falls back to `_turn_around`.
        """
        adapter.release()
        fwd_b = adapter.bindings.get("forward")
        inland_key = "right" if ocean_side == "left" else "left"
        seaward_key = "left" if ocean_side == "left" else "right"
        inland_b = adapter.bindings.get(inland_key)
        seaward_b = adapter.bindings.get(seaward_key)

        # Prefer metric 3-DOF Bird's-Eye SIFT pier pose bypass when available and locked.
        self._last_pier_bypass_mode = "blocked"
        pose_lost_midway = False
        pier_loc = get_coastal_pier_localizer()

        def _probe_pier_pose(frame: Frame, ocean_mask: Frame) -> tuple[PierPose | None, PierVoAnchor | None]:
            if pier_loc is None:
                return (None, None)
            pose, anchor = pier_loc.estimate_pose_tracked(
                frame,
                ocean_mask=ocean_mask,
                ocean_side=ocean_side,
                min_inliers=12,
            )
            if pose is not None and pose.inliers < 12:
                return (None, None)
            return (pose, anchor)

        if pier_loc is not None and not runtime.stopped:
            init_pose, init_vo_anchor = _probe_pier_pose(init_frame, init_ocean)
            if init_pose is not None:
                pose_outcome = self._bypass_pier_with_pose(
                    runtime,
                    adapter,
                    ocean_side,
                    init_pose,
                    pier_loc,
                    desired_offset_px=desired_offset_px,
                    tracker=tracker,
                    init_vo_anchor=init_vo_anchor,
                )
                if pose_outcome == "ok":
                    self._last_pier_bypass_mode = "3dof"
                    return True
                if pose_outcome in ("blocked", "stopped"):
                    self._last_pier_bypass_mode = "blocked"
                    return False
                pose_lost_midway = True
                runtime.log("码头 3-DOF 位姿中途丢失，平滑切回分割轮廓绕行兜底。", detail=True)
                # Refresh live feet-on-pier state after 3-DOF motion so Step 0 never backs up on stale data.
                fresh_f = runtime.capture()
                if fresh_f.size > 0:
                    _, fresh_pr = segment_coastal_scene(fresh_f, tracker=tracker)
                    fresh_p = analyze_pier_obstacle(fresh_pr)
                    near_feet_px = fresh_p.near_feet_px if isinstance(fresh_p, PierDetected) else 0

        player_x = 640.0
        player_feet_y = 420.0
        clear_margin_x = 75.0
        hug_min_x = 50.0

        def _inland_clearance(p_st: PierDetected) -> float:
            if ocean_side == "left":
                return player_x - p_st.pier_right_x
            return p_st.pier_left_x - player_x

        # 0. If already standing ON TOP of the raised pier deck (`near_feet_px >= 12000`),
        #    you cannot step sideways off the pier drop-off onto the beach — back straight down
        #    the entrance ramp first until feet leave the pier mask, then detour inland.
        #    If merely grazing the lower edge on sand (`2500..11999`), step back-inland briefly.
        if near_feet_px >= 12000:
            back_b = adapter.bindings.get("backward")
            prev_b = runtime.capture()
            t_b0 = task_time.monotonic()
            back_stalls = 0
            adapter._down(back_b)
            try:
                while not runtime.stopped and (task_time.monotonic() - t_b0) < 1.4:
                    runtime.sleep(0.14)
                    if runtime.stopped:
                        break
                    cur_b = runtime.capture()
                    oc_b, pr_b = segment_coastal_scene(cur_b, tracker=tracker)
                    p_b = analyze_pier_obstacle(pr_b)
                    if not isinstance(p_b, PierDetected) or p_b.near_feet_px < 4000:
                        break
                    if coastal_scene_motion(prev_b, cur_b, ocean_side=ocean_side, ocean_mask=oc_b) < 1.1:
                        back_stalls += 1
                        if back_stalls >= 3:
                            break
                    else:
                        back_stalls = 0
                    prev_b = cur_b
            finally:
                adapter._up(back_b)
            if runtime.stopped:
                return False
        elif near_feet_px >= 2500:
            self._hold_keys_timed(adapter, ("backward", inland_key), 0.30)
            if runtime.stopped:
                return False

        held_set: set[Binding] = set()

        def _set_keys(want: set[Binding]) -> None:
            for b in list(held_set - want):
                adapter._up(b)
                held_set.remove(b)
            for b in list(want - held_set):
                adapter._down(b)
                held_set.add(b)

        # 1. Continuous pier-watching glide: clear ramp tip and walk right past the pier.
        stalled = False
        seen_pier_beside = pose_lost_midway
        cleared_pier = False
        forward_s = 0.0
        inland_moved_s = 1.0 if pose_lost_midway else 0.0
        prev_f = runtime.capture()
        stall_ticks = 0
        t_last = task_time.monotonic()
        t_start = t_last
        # If frame 0 triggered slightly far away (e.g. 38k-48k px at sunset/night on ocean_side="right")
        # and missed the cold entry threshold, re-probe 3-DOF periodically throughout Phase 1 as the
        # player approaches the high-feature ramp corridor so we lock on, square the skewed camera,
        # and finish with deterministic waypoint guidance.
        reprobe_attempts = 0
        next_reprobe_at = t_start + 0.35

        try:
            while not runtime.stopped:
                cur_f = runtime.capture()
                now_t = task_time.monotonic()
                dt = max(0.0, now_t - t_last)
                t_last = now_t
                if fwd_b in held_set:
                    forward_s += dt

                oc_c, pr_c = segment_coastal_scene(cur_f, tracker=tracker)
                p_st = analyze_pier_obstacle(pr_c)
                mot = coastal_scene_motion(prev_f, cur_f, ocean_side=ocean_side, ocean_mask=oc_c)
                prev_f = cur_f
                if inland_b in held_set and mot >= 1.3:
                    # Diagonal (`forward + inland`) moves ~0.7x sideways per second compared to pure strafe.
                    inland_moved_s += dt * (0.7 if fwd_b in held_set else 1.0)

                has_pier = isinstance(p_st, PierDetected)
                if isinstance(p_st, PierDetected) and p_st.pier_bottom_y >= 310.0:
                    seen_pier_beside = True

                # Done passing pier once its trailing edge visibly slips behind player's feet,
                # OR it scrolled off the bottom after passing beside us, OR fallback forward time met.
                trailing_passed = (
                    isinstance(p_st, PierDetected)
                    and p_st.pier_top_y >= player_feet_y + 20.0
                    and forward_s >= 0.45
                )
                exited_after_pass = (
                    not has_pier
                    and ((seen_pier_beside and forward_s >= 0.65) or forward_s >= 1.75)
                )
                if trailing_passed or exited_after_pass:
                    cleared_pier = True
                    break

                if (
                    (not pose_lost_midway)
                    and pier_loc is not None
                    and reprobe_attempts < 12
                    and isinstance(p_st, PierDetected)
                    and (p_st.ahead_px >= 16000 or p_st.total_px >= 25000)
                    and now_t >= next_reprobe_at
                    and (now_t - t_start) <= 6.50
                ):
                    reprobe_attempts += 1
                    next_reprobe_at = now_t + 0.50
                    re_pose, re_vo_anchor = _probe_pier_pose(cur_f, oc_c)
                    if re_pose is not None:
                        _set_keys(set())
                        pose_outcome = self._bypass_pier_with_pose(
                            runtime,
                            adapter,
                            ocean_side,
                            re_pose,
                            pier_loc,
                            desired_offset_px=desired_offset_px,
                            tracker=tracker,
                            init_vo_anchor=re_vo_anchor,
                        )
                        if pose_outcome == "ok":
                            self._last_pier_bypass_mode = "3dof"
                            return True
                        if pose_outcome in ("blocked", "stopped"):
                            self._last_pier_bypass_mode = "blocked"
                            return False
                        pose_lost_midway = True
                        seen_pier_beside = True
                        inland_moved_s = max(inland_moved_s, 1.0)
                        stall_ticks = 0
                        runtime.log("码头 3-DOF 位姿中途丢失，平滑切回分割轮廓绕行兜底。", detail=True)
                        t_last = task_time.monotonic()
                        t_start = t_last
                        prev_f = runtime.capture()
                        continue

                # Stop early before marching deep into an inland village/forest behind a wide pier.
                # Only trigger while still actively moving inland (never once we already cleared the
                # ramp tip and switched to pure forward), and allow ~6.0s of effective lateral travel
                # while the pier is still visible beside us so wide upgraded ramps finish rounding cleanly.
                inland_abort_s = 6.0 if has_pier else 3.0
                if (
                    inland_b in held_set
                    and inland_moved_s >= inland_abort_s
                    and float(np.mean(oc_c > 0)) < 0.04
                ):
                    runtime.log(
                        f"码头 2D 绕行内陆偏移达上限退出（inland={inland_moved_s:.2f}s, "
                        f"pier={p_st.total_px}, 耗时={now_t - t_start:.2f}s）。",
                        detail=True,
                    )
                    stalled = True
                    break

                clr: float | None = None
                if not isinstance(p_st, PierDetected):
                    # Pier temporarily out of side view while passing -> walk straight forward.
                    want = {fwd_b}
                else:
                    clr = _inland_clearance(p_st)
                    if clr < hug_min_x or (clr < clear_margin_x and inland_b in held_set):
                        # Glide diagonally (`forward + inland`) by default, dropping `forward` into
                        # pure inland sidestep only when a close wide ramp extends far beyond the 45-deg
                        # diagonal clearance cone (or diagonal motion just stalled against the ramp wall).
                        wide_wall_ahead = clr <= -220.0 and p_st.pier_bottom_y >= 240.0
                        stalled_against_pier = stall_ticks >= 2 and clr < hug_min_x
                        want = {inland_b} if (wide_wall_ahead or stalled_against_pier) else {fwd_b, inland_b}
                    else:
                        # Horizontally clear of the ramp tip -> walk straight past the pier!
                        want = {fwd_b}

                _set_keys(want)

                if mot < 1.3 and (now_t - t_start) >= 0.25:
                    stall_ticks += 1
                else:
                    stall_ticks = 0
                if stall_ticks >= 6:
                    runtime.log(
                        f"码头 2D 绕行卡阻退出（mot={mot:.1f}, pier={p_st.total_px}, "
                        f"clr={clr}, 耗时={now_t - t_start:.2f}s）。",
                        detail=True,
                    )
                    stalled = True
                    break
                if (now_t - t_start) >= 9.5:
                    runtime.log(
                        f"码头 2D 绕行超时退出（inland={inland_moved_s:.2f}s, fwd={forward_s:.2f}s, "
                        f"pier={p_st.total_px}, clr={clr}, 耗时={now_t - t_start:.2f}s）。",
                        detail=True,
                    )
                    break
                runtime.sleep(0.10)

            if runtime.stopped or stalled or not cleared_pier:
                held_set.clear()
                adapter.release()
                if (not runtime.stopped) and inland_moved_s >= 0.45:
                    # Retrace diagonally (`backward + seaward`) back onto the approach sand rather than
                    # stepping pure sideways from the ramp tip (which walks straight up onto the pier deck),
                    # and abort immediately if feet approach the pier mask.
                    self._walk_guarded(
                        runtime,
                        adapter,
                        ("backward", seaward_key),
                        min(2.2, inland_moved_s),
                        ocean_side=ocean_side,
                        tracker=tracker,
                        stop_on_front_ocean=True,
                        stop_on_shore_lane=True,
                        stop_on_pier=True,
                        desired_offset_px=desired_offset_px,
                        step_s=0.10,
                        stall_confirm_ticks=3,
                    )
                return False

            # 2. Smooth diagonal return (`forward + seaward`) back onto the normal shoreline lane
            #    right past the pier, guarding against ever clipping the pier or walking into water.
            reacquired = False
            ret_stall = 0
            ret_budget_s = max(3.0, min(4.5, inland_moved_s + 1.2))
            t_ret = task_time.monotonic()
            while not runtime.stopped:
                cur_f = runtime.capture()
                now_t = task_time.monotonic()
                oc_c, pr_c = segment_coastal_scene(cur_f, tracker=tracker)
                p_st = analyze_pier_obstacle(pr_c)
                coast_oc = (
                    extend_ocean_with_surf(cur_f, oc_c, pier_mask=pr_c)
                    if p_st.total_px < 3500
                    else oc_c
                )
                coast_c = analyze_coastline(
                    cur_f,
                    ocean_side,
                    desired_offset_px=desired_offset_px,
                    ocean_mask=coast_oc,
                )
                mot = coastal_scene_motion(prev_f, cur_f, ocean_side=ocean_side, ocean_mask=oc_c)
                prev_f = cur_f

                pier_in_side_front = _is_pier_in_side_front(p_st, player_feet_y=player_feet_y)
                shore_reacquired = _pier_return_shoreline_reacquired(
                    coast_c,
                    ocean_side,
                    pier_in_side_front=pier_in_side_front,
                    pier_total_px=p_st.total_px,
                )
                if shore_reacquired:
                    reacquired = True
                    break

                # Wait until the pier completely clears the player's side-front zone before cutting
                # seaward; once clear, ALWAYS return diagonally (`forward + seaward`) and never drop
                # `forward` into pure sideways strafe when ocean is still small (which drives straight
                # back into the trailing pier corner/railing).
                if pier_in_side_front:
                    _set_keys({fwd_b})
                else:
                    _set_keys({fwd_b, seaward_b})

                if mot < 1.3 and (now_t - t_ret) >= 0.25:
                    ret_stall += 1
                else:
                    ret_stall = 0
                if ret_stall >= 6 or (now_t - t_ret) >= ret_budget_s:
                    break
                runtime.sleep(0.10)
        finally:
            held_set.clear()
            adapter.release()

        if runtime.stopped:
            return False

        final_f = runtime.capture()
        final_oc, _ = segment_coastal_scene(final_f, tracker=tracker)
        final_coast = analyze_coastline(
            final_f,
            ocean_side,
            desired_offset_px=desired_offset_px,
            ocean_mask=final_oc,
        )
        ok = reacquired or final_coast.ocean_ratio >= 0.10
        if ok:
            self._last_pier_bypass_mode = "3dof_lost_fallback" if pose_lost_midway else "2d_fallback"
        return ok

    def _turn_around(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        old_ocean_side: str,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker,
        recovery_level: int = 0,
    ) -> str:
        """Back away from pier/end-of-beach obstacles and rotate ~180 deg onto the opposite coastline.

        Uses three planet-agnostic geometric safeguards:
        1. Escalating inland clearance (`recovery_level` 0 -> 1 -> 2+) to pull cleanly out of
           45-deg diagonal boulder wedges, 90-deg wooden pier L-corners, and concave rock coves.
        2. Sensitivity-invariant reverse-coastline lock requiring both low front-center ocean
           and dry inland half (`inland_ocean_ratio < 0.14`) plus hold-to-verify confirmation,
           preventing premature 65-110 deg stops caused by open ocean visible through transparent
           AirWalls or past pier decks.
        3. Best-heading rewind fallback if a full sweep finishes without strict lock so the
           camera never spins 360 deg back into the same dead end.
        """
        adapter.release()
        new_side = "right" if old_ocean_side == "left" else "left"
        inland_key = "right" if old_ocean_side == "left" else "left"
        # Turn toward the old ocean side (left when old ocean was on left, right when on right):
        # sweeps across open water until the opposite dry-inland / ocean-side orientation aligns.
        turn_sign = -1 if old_ocean_side == "left" else 1
        step_dx = 175

        if recovery_level <= 0:
            # Back straight out along the proven-clear arrival sand path first, then take a brief
            # collision- & sea-guarded inland sidestep so we clear pier/rock edges without ever
            # wedging into an inland cliff/snow-bank boulder crack.
            self._walk_guarded(
                runtime,
                adapter,
                ("backward",),
                0.95,
                ocean_side=old_ocean_side,
                tracker=tracker,
            )
            if not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    (inland_key,),
                    0.30,
                    ocean_side=old_ocean_side,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                    min_ocean_ratio=0.12,
                )
            min_steps = 4
        elif recovery_level == 1:
            # Re-stalled shortly after a turnaround (concave boulder cove / snow-cliff wedge):
            # retreat straight further along open sand first, then apply a guarded diagonal/inland
            # clearance that aborts immediately on rock contact or if the ocean leaves view.
            self._walk_guarded(
                runtime,
                adapter,
                ("backward",),
                1.10,
                ocean_side=old_ocean_side,
                tracker=tracker,
            )
            if not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("backward", inland_key),
                    0.55,
                    ocean_side=old_ocean_side,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                )
            if not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    (inland_key,),
                    0.35,
                    ocean_side=old_ocean_side,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                )
            min_steps = 4
        else:
            # Persistent corner lock / player furniture pocket: guarded diagonal retreat, turn ~80 deg
            # inland, guarded walk out (stopping immediately on rock collision or lost ocean), then
            # rotate back toward the reverse coast.
            back_res = self._walk_guarded(
                runtime,
                adapter,
                ("backward", inland_key),
                0.95,
                ocean_side=old_ocean_side,
                tracker=tracker,
                stop_if_ocean_lost=True,
            )
            if back_res == "stalled" and not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("backward",),
                    0.75,
                    ocean_side=old_ocean_side,
                    tracker=tracker,
                )
            for _ in range(4):
                if runtime.stopped:
                    return new_side
                _nav_ctrl.relative_camera(runtime.controller, -turn_sign * step_dx, 0)
                runtime.sleep(0.075)
            if not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("forward",),
                    1.05,
                    ocean_side=None,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                )
            for _ in range(3):
                if runtime.stopped:
                    return new_side
                _nav_ctrl.relative_camera(runtime.controller, -turn_sign * step_dx, 0)
                runtime.sleep(0.075)
            min_steps = 1

        best_step: int | None = None
        best_score = float("inf")
        total_steps = 0
        locked = False
        max_steps = 18

        for step in range(1, max_steps + 1):
            if runtime.stopped:
                return new_side
            _nav_ctrl.relative_camera(runtime.controller, turn_sign * step_dx, 0)
            total_steps = step
            runtime.sleep(0.085)
            if step >= min_steps:
                frame = runtime.capture()
                ocean = segment_open_ocean(frame, tracker=tracker)
                steer_ocean = extend_ocean_with_surf(frame, ocean)
                coast = analyze_coastline(
                    frame,
                    new_side,
                    desired_offset_px=desired_offset_px,
                    ocean_mask=steer_ocean,
                )
                if coast.has_ahead_coast and coast.steer_err_x is not None:
                    score = (
                        abs(coast.steer_err_x)
                        + 320.0 * max(0.0, coast.inland_ocean_ratio - 0.10)
                        + 260.0 * max(0.0, coast.front_ocean_ratio - 0.50)
                    )
                    if score < best_score:
                        best_score = score
                        best_step = step
                    if (
                        abs(coast.steer_err_x) <= 165.0
                        and coast.front_ocean_ratio < 0.55
                        and coast.inland_ocean_ratio < 0.14
                    ):
                        # Hold-to-verify on a fresh frame without sending another blind turn step.
                        runtime.sleep(0.06)
                        if runtime.stopped:
                            return new_side
                        frame2 = runtime.capture()
                        ocean2 = segment_open_ocean(frame2, tracker=tracker)
                        steer_ocean2 = extend_ocean_with_surf(frame2, ocean2)
                        coast2 = analyze_coastline(
                            frame2,
                            new_side,
                            desired_offset_px=desired_offset_px,
                            ocean_mask=steer_ocean2,
                        )
                        if (
                            coast2.has_ahead_coast
                            and coast2.steer_err_x is not None
                            and abs(coast2.steer_err_x) <= 185.0
                            and coast2.front_ocean_ratio < 0.58
                            and coast2.inland_ocean_ratio < 0.18
                        ):
                            locked = True
                            break

        if not locked and best_step is not None and best_step < total_steps:
            for _ in range(total_steps - best_step):
                if runtime.stopped:
                    return new_side
                _nav_ctrl.relative_camera(runtime.controller, -turn_sign * step_dx, 0)
                runtime.sleep(0.06)

        self._last_turnaround_found_coast = bool(locked or best_step is not None)
        pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=3, dy_step=160)
        side_cn = "右侧" if new_side == "right" else "左侧"
        if not self._last_turnaround_found_coast:
            runtime.log("掉头环顾暂未看到深海，准备启动绕障寻海恢复。", detail=True)
        elif recovery_level > 0:
            runtime.log(f"检测到死角反复受阻，已升级脱困并掉头沿反方向继续巡逻（海面位于{side_cn}）。")
        else:
            runtime.log(f"检测到海岸尽头或障碍，已掉头沿反方向继续巡逻（海面位于{side_cn}）。")
        return new_side

    def _return_seaward_after_bypass(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker,
        max_duration_s: float = 2.8,
    ) -> None:
        """Glide diagonally back toward the shoreline after clearing a deep concave cove or wide obstacle.

        Uses zero camera rotation (like pier bypass phase 2) so the character smoothly rejoins
        the coastline past the cove's far lip instead of snapping back into the cove wall. If
        ocean temporarily left view after a deep inland bypass, steps pure seaward to re-acquire
        the coast instead of aborting inland. If the seaward diagonal grazes the upper lip and
        stalls, releases seaward and glides pure forward briefly to finish clearing it.
        """
        fwd_b = adapter.bindings.get("forward")
        seaward_key = "left" if ocean_side == "left" else "right"
        seaward_b = adapter.bindings.get(seaward_key)

        held: set[Binding] = set()

        def _set_keys(want: set[Binding]) -> None:
            for b in list(held - want):
                adapter._up(b)
                held.remove(b)
            for b in list(want - held):
                adapter._down(b)
                held.add(b)

        prev_f = runtime.capture()
        stall_ticks = 0
        grazed_lip = False
        t0 = task_time.monotonic()
        try:
            _set_keys({fwd_b, seaward_b})
            while not runtime.stopped:
                runtime.sleep(0.10)
                if runtime.stopped:
                    return
                cur_f = runtime.capture()
                oc_c, pr_c = segment_coastal_scene(cur_f, tracker=tracker)
                steer_oc = extend_ocean_with_surf(cur_f, oc_c, pier_mask=pr_c)
                coast_c = analyze_coastline(
                    cur_f,
                    ocean_side,
                    desired_offset_px=desired_offset_px,
                    ocean_mask=steer_oc,
                )
                mot = coastal_scene_motion(prev_f, cur_f, ocean_side=ocean_side, ocean_mask=oc_c)
                prev_f = cur_f

                if _pier_return_shoreline_reacquired(
                    coast_c,
                    ocean_side,
                    pier_in_side_front=False,
                    pier_total_px=int(np.count_nonzero(pr_c)) if pr_c is not None else 0,
                    lane_tol_px=85.0,
                ):
                    break

                _set_keys({seaward_b} if coast_c.ocean_ratio < 0.05 else {fwd_b, seaward_b})

                elapsed = task_time.monotonic() - t0
                if elapsed >= 0.25 and mot < 1.25:
                    stall_ticks += 1
                    if stall_ticks >= 3:
                        grazed_lip = True
                        break
                else:
                    stall_ticks = 0

                if elapsed >= max_duration_s:
                    break
        finally:
            held.clear()
            adapter.release()

        if grazed_lip and not runtime.stopped:
            # Grazed the far lip of the cove while returning seaward -> glide straight past it.
            self._walk_guarded(
                runtime,
                adapter,
                ("forward",),
                0.60,
                ocean_side=ocean_side,
                tracker=tracker,
                stop_on_front_ocean=True,
                stop_if_ocean_lost=True,
                min_ocean_ratio=0.035,
                step_s=0.10,
                stall_confirm_ticks=3,
            )

    def _try_inland_edge_nudge(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        desired_offset_px: float = 45.0,
        tracker: CoastalAdaptiveTracker,
        max_stages: int = 3,
        min_ocean_ratio: float = _INLAND_NUDGE_MIN_OCEAN_RATIO,
    ) -> int:
        """Multi-stage closed-loop inland bypass for minor shore bumps and deep concave coves.

        - Stage 1 (fast path, ~1.7s): brief peel-off + 0.50s inland step + 0.90s forward check.
          Clears minor mid-coast bumps at full speed while immediately aborting (`0`) if an
          inland cliff/boulder dead-end blocks the inland step or ocean leaves view.
        - Stages 2–3 (contour escalation): if inland movement is open but forward still stalls
          against a slanted concave water cove ("尖峰") or wide protruding boulder, escalates
          inland clearance (`+0.65s`, `+0.75s`) and verifies a full unobstructed forward push
          (`1.40s`, `1.70s`) past the apex, followed by a zero-rotation diagonal seaward return
          back onto the shoreline lane.
        - Abort coastline recovery: if escalation fails after moving inland (dead-end AirWall
          or scarce ocean), unwinds any applied inland yaw and steps back seaward so the player
          is never stranded deep inland before `_turn_around` runs.

        Returns the cleared stage number (`1`, `2`, or `3` — truthy) on success, or `0` (falsy)
        if blocked so the caller falls back cleanly to `_turn_around`.
        """
        adapter.release()
        inland_key = "right" if ocean_side == "left" else "left"
        seaward_key = "left" if ocean_side == "left" else "right"
        inland_yaw = 55 if ocean_side == "left" else -55
        min_ocean_ratio = float(min_ocean_ratio)
        applied_yaw = 0
        inland_walked_s = 0.0

        def _abort_and_recover(reason: str) -> int:
            del reason
            if runtime.stopped:
                return 0
            if applied_yaw != 0:
                self._unwind_yaw(runtime, applied_yaw)
            if runtime.stopped:
                return 0
            if inland_walked_s > 0.0:
                ret_dur = min(1.6, max(0.35, inland_walked_s))
                self._walk_guarded(
                    runtime,
                    adapter,
                    (seaward_key,),
                    ret_dur,
                    ocean_side=ocean_side,
                    tracker=tracker,
                    stop_on_front_ocean=True,
                    stop_on_shore_lane=True,
                    desired_offset_px=desired_offset_px,
                    step_s=0.10,
                    stall_confirm_ticks=3,
                )
            return 0

        # Initial unhook from the collider before testing inland clearance.
        t_init0 = task_time.monotonic()
        res = self._walk_guarded(
            runtime,
            adapter,
            ("backward", inland_key),
            0.30,
            ocean_side=ocean_side,
            tracker=tracker,
            stop_if_ocean_lost=True,
            min_ocean_ratio=min_ocean_ratio,
            step_s=0.10,
            stall_confirm_ticks=3,
        )
        if runtime.stopped:
            return 0
        if res == "ocean_lost":
            inland_walked_s += min(0.30, max(0.15, task_time.monotonic() - t_init0))
            return _abort_and_recover("ocean_lost")
        if res != "done":
            return 0
        inland_walked_s += 0.30

        stage_specs = (
            (0.35, 0.90),
            (0.65, 1.40),
            (0.75, 1.70),
        )[: max(1, int(max_stages))]
        for stage_idx, (inland_dur, fwd_dur) in enumerate(stage_specs):
            if stage_idx > 0:
                t_back0 = task_time.monotonic()
                res_back = self._walk_guarded(
                    runtime,
                    adapter,
                    ("backward", inland_key),
                    0.25,
                    ocean_side=ocean_side,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                    min_ocean_ratio=min_ocean_ratio,
                    step_s=0.10,
                    stall_confirm_ticks=3,
                )
                if res_back == "done":
                    inland_walked_s += 0.25
                elif res_back == "ocean_lost":
                    inland_walked_s += min(0.25, max(0.10, task_time.monotonic() - t_back0))
                elif res_back == "stalled":
                    inland_walked_s += min(0.25, max(0.0, task_time.monotonic() - t_back0))
                if runtime.stopped or res_back == "ocean_lost":
                    return _abort_and_recover("ocean_lost")

            t_in0 = task_time.monotonic()
            res_in = self._walk_guarded(
                runtime,
                adapter,
                (inland_key,),
                inland_dur,
                ocean_side=ocean_side,
                tracker=tracker,
                stop_if_ocean_lost=True,
                min_ocean_ratio=min_ocean_ratio,
                step_s=0.10,
                stall_confirm_ticks=3,
            )
            if res_in == "ocean_lost":
                inland_walked_s += min(inland_dur, max(0.35 * inland_dur, task_time.monotonic() - t_in0))
            if runtime.stopped or res_in == "ocean_lost":
                return _abort_and_recover("ocean_lost")
            inland_blocked_deep = False
            if res_in != "done":
                inland_walked_s += min(inland_dur, max(0.0, task_time.monotonic() - t_in0))
                if stage_idx == 0:
                    # Blocked on inland side after initial peel-off -> abort fast and step back seaward.
                    return _abort_and_recover("stalled")
                # Already moved inland on earlier stage(s) and bumped an inland rock/tree beside
                # the cove apex: test whether the forward gap right here is already open before aborting.
                inland_blocked_deep = True
            else:
                inland_walked_s += inland_dur

            if stage_idx <= 1:
                _nav_ctrl.relative_camera(runtime.controller, inland_yaw, 0)
                applied_yaw += inland_yaw
                runtime.sleep(0.06)
                if runtime.stopped:
                    return 0

            res_fwd = self._walk_guarded(
                runtime,
                adapter,
                ("forward",),
                fwd_dur,
                ocean_side=ocean_side,
                tracker=tracker,
                stop_on_front_ocean=True,
                stop_if_ocean_lost=True,
                min_ocean_ratio=min_ocean_ratio,
                step_s=0.10,
                stall_confirm_ticks=3,
            )
            if runtime.stopped or res_fwd == "ocean_lost":
                return _abort_and_recover("ocean_lost")
            if res_fwd == "done":
                # Always restore accumulated inland yaw after clearing the obstacle so normal
                # patrol resumes parallel to the shore instead of drifting diagonally inland.
                if applied_yaw != 0:
                    self._unwind_yaw(runtime, applied_yaw)
                    applied_yaw = 0
                    if runtime.stopped:
                        return 0
                need_seaward_return = stage_idx >= 1
                if not need_seaward_return:
                    chk_f = runtime.capture()
                    if chk_f.ndim == 3 and chk_f.size > 0:
                        oc_chk, pr_chk = segment_coastal_scene(chk_f, tracker=tracker)
                        steer_chk = extend_ocean_with_surf(chk_f, oc_chk, pier_mask=pr_chk)
                        coast_chk = analyze_coastline(
                            chk_f,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            ocean_mask=steer_chk,
                        )
                        off_lane_inland = (
                            coast_chk.ocean_ratio < 0.14
                            or coast_chk.steer_err_x is None
                            or (ocean_side == "left" and coast_chk.steer_err_x < -85.0)
                            or (ocean_side == "right" and coast_chk.steer_err_x > 85.0)
                        )
                        if off_lane_inland:
                            need_seaward_return = True
                if need_seaward_return:
                    if stage_idx >= 1:
                        self._return_seaward_after_bypass(
                            runtime,
                            adapter,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            tracker=tracker,
                        )
                    else:
                        self._return_seaward_after_bypass(
                            runtime,
                            adapter,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            tracker=tracker,
                            max_duration_s=1.2,
                        )
                    if runtime.stopped:
                        return 0
                return stage_idx + 1
            if inland_blocked_deep:
                return _abort_and_recover("stalled")

        return _abort_and_recover("stalled")

    def _try_inland_edge_nudge_v0117(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        tracker: CoastalAdaptiveTracker,
    ) -> bool:
        """v0.1.17 原版单步内陆轻绕：后退半步 → 内陆横移 → 轻转 55px → 沿新线前走 0.85s，任一步丢海/受阻即退回掉头。"""
        adapter.release()
        inland_key = "right" if ocean_side == "left" else "left"
        inland_yaw = 55 if ocean_side == "left" else -55

        res = self._walk_guarded(
            runtime,
            adapter,
            ("backward", inland_key),
            0.30,
            ocean_side=ocean_side,
            tracker=tracker,
            stop_if_ocean_lost=True,
        )
        if runtime.stopped or res != "done":
            return False

        res = self._walk_guarded(
            runtime,
            adapter,
            (inland_key,),
            0.35,
            ocean_side=ocean_side,
            tracker=tracker,
            stop_if_ocean_lost=True,
        )
        if runtime.stopped or res != "done":
            return False

        _nav_ctrl.relative_camera(runtime.controller, inland_yaw, 0)
        runtime.sleep(0.06)
        if runtime.stopped:
            return False

        res = self._walk_guarded(
            runtime,
            adapter,
            ("forward",),
            0.85,
            ocean_side=ocean_side,
            tracker=tracker,
            stop_if_ocean_lost=True,
        )
        return (not runtime.stopped) and res == "done"

    def run(self, context, argv):
        runtime = Runtime(context)
        fishing_vision = FishingVision(
            fullscreen=runtime.display_profile == DisplayProfile.FULLSCREEN,
            horizontal_scale_fn=lambda: runtime.capture_horizontal_scale,
        )
        coastal_vision = CoastalVision()
        adaptive_tracker = CoastalAdaptiveTracker()
        detector = DialogueDetector(
            vertical_scale_fn=lambda: runtime.capture_vertical_scale,
            horizontal_scale_fn=lambda: runtime.capture_horizontal_scale,
        )
        food_vision = FoodVision(
            horizontal_scale_fn=lambda: getattr(runtime, "capture_horizontal_scale", 1.0)
        )
        sampler = CoastalSampleCollector(controller=runtime.controller)
        adapter = runtime._foreground_input()

        params = parse_custom_param(argv.custom_action_param)
        node_name = argv.node_name or ""
        pier_shuttle_test = bool(params.get("pier_shuttle_test", False)) or node_name == "MaaPetit_PierBypassTest"
        pier_bypass_mode = str(params.get("pier_bypass_mode", "contour_2d")).strip().lower()
        if pier_bypass_mode not in ("contour_2d", "3dof", "coast_arc"):
            pier_bypass_mode = "contour_2d"
        always_sprint = bool(params.get("always_sprint", False))
        coast_arc_pier_mode = pier_bypass_mode == "coast_arc"
        patrol_only = pier_shuttle_test or bool(params.get("patrol_only", False)) or node_name == "MaaPetit_CoastalPatrolTest"
        shuttle_post_pass_s = max(0.8, min(12.0, float(params.get("shuttle_post_pass_s", 2.5))))
        if pier_shuttle_test:
            sampler = _NoopSampleCollector()
        patrol_profile = _normalize_patrol_profile(params.get("patrol_profile", "contour_2d"))
        use_contour_2d = patrol_profile in ("contour_2d", "contour_2d_walk")
        unified_pier_contour = use_contour_2d and pier_bypass_mode == "contour_2d"
        legacy_v0117 = patrol_profile == "v0117"
        legacy_steering = patrol_profile in ("v0117", "v0118")
        enable_sprint = always_sprint or (patrol_profile in ("current", "contour_2d"))
        stop_policy = parse_fishing_stop_policy(params, mode="coastal", patrol_only=patrol_only)
        if stop_policy.is_invalid_custom:
            runtime.log("已启用自定义停止条件，但未设置有效的钓获条数或最长执行时长，海岸巡逻自动钓鱼安全停止。")
            return False
        bite_timeout = max(8.0, min(40.0, float(params.get("bite_timeout", 18.0))))
        reel_timeout = max(15.0, min(60.0, float(params.get("reel_timeout", 45.0))))
        auto_eat = False if patrol_only else bool(params.get("auto_eat", True))
        record_harvest = False if patrol_only else bool(params.get("record_harvest", True))
        screenshot_dir = None
        mask_screenshot_uid = params.get("radiant_screenshot_mask_uid") is not False
        if not patrol_only and params.get("auto_radiant_screenshot") is True:
            try:
                screenshot_dir = radiant_screenshot_dir(params.get("radiant_screenshot_dir"))
            except (ValueError, RuntimeError) as exc:
                runtime.log(f"焕彩截图目录无效，本次不保存截图：{exc}")
        footprints_vision = (
            CollectionAssistVision(horizontal_scale_fn=lambda: runtime.capture_horizontal_scale)
            if (not patrol_only and bool(params.get("auto_claim_footprints", False)))
            else None
        )
        footprints_state = HudFootprintsClaimState.from_params(params)
        if footprints_vision is not None:
            warn_if_invalid_scheduled_footprints_time(runtime, footprints_state)
        target_quality = normalize_fish_target_quality(params.get("target_quality", "all"))
        cast_strategy = resolve_coastal_cast_strategy(params.get("cast_strategy"))
        desired_offset_px = max(-40.0, min(260.0, float(params.get("coast_offset_px", 45.0))))
        auto_recover = not patrol_only and params.get("auto_recover") is True
        allow_start_map_return = not auto_recover and not legacy_steering and bool(params.get("allow_start_map_return", False))

        if not patrol_only:
            if not fishing_vision.bite_ready:
                runtime.log("缺少咬钩图标模板 resource/image/fishing/bite_icon.png，无法启动海岸巡逻钓鱼。")
                return False
            if not coastal_vision.reticle_ready:
                runtime.log("缺少抛竿落点模板 resource/image/fishing/cast_bobber_*.png，无法启动海岸巡逻钓鱼。")
                return False

        stop_ctrl = FishingStopController(stop_policy)
        stop_ctrl.start()

        if pier_shuttle_test:
            bypass_label = "2D 绿线贴边绕行" if unified_pier_contour else "经典 3-DOF 内陆绕行"
            runtime.log(
                f"开始木码头往返绕行测试（仅在码头两侧往返绕行、不钓鱼；方案：{bypass_label}；过码头后续行 {shuttle_post_pass_s:.1f}s 自动掉头折返）……"
            )
        elif patrol_only:
            profile_label = {
                "contour_2d": "方案一：2D 距离场等高线纯追踪（智能弯道控速）",
                "contour_2d_walk": "方案一：2D 距离场等高线纯追踪（纯步行）",
                "current": "原一维扫描线（含自动奔跑）",
                "no_sprint": "原一维扫描线（关闭自动奔跑，纯步行）",
                "v0118": "v0.1.18 规则（纯步行 + 原版转向 + 分层内陆绕障）",
                "v0117": "完全 v0.1.17 原版巡逻与绕行规则（纯步行）",
            }[patrol_profile]
            runtime.log(f"开始海岸巡逻跑图测试（仅绕海跑图、不钓鱼；规则：{profile_label}）……")
        else:
            target_note = stop_policy.startup_target_note()
            if stop_policy.no_catch_stop_minutes > 0:
                action_note = "则尝试复位，钓获前最多复位一次" if auto_recover else "则停止"
                target_note += f"；{stop_ctrl.no_catch_reason_label()}{action_note}"
            quality_note = (
                " + 仅钓金边高品质鱼"
                if target_quality == "gold_only"
                else (" + 优先金边高品质鱼" if target_quality == "gold_priority" else "")
            )
            eat_note = " + 零饥饿自动吃食物" if (auto_eat and food_vision.ready) else ""
            if footprints_vision is not None and footprints_vision.ready:
                fp_note = (
                    f" + 每日 {footprints_state.normalized_scheduled_time} 定时领足迹"
                    if footprints_state.is_scheduled_mode
                    else " + 自动领足迹"
                )
            else:
                fp_note = ""
            sprint_note = " + 全程 Shift 加速" if always_sprint else ""
            if coast_arc_pier_mode:
                pier_note = " + 弯道快才是真的快（全程疾跑大弧线）"
            else:
                pier_note = " + 经典 3-DOF 绕码头" if pier_bypass_mode == "3dof" else ""
            runtime.log(
                f"开始海岸巡逻自动钓鱼（{target_note}，最俯视循海岸线 + 抛竿策略：{cast_strategy.label_zh}{quality_note}{sprint_note}{pier_note}{eat_note}{fp_note}；"
                "如未开启 GPU 加速推理，建议开启，CPU 推理会拖慢鱼影识别与转向）……"
            )

        fwd_b = adapter.bindings.get("forward")

        casts = 0
        catches = 0
        gold_catches = 0
        eats = 0
        turnarounds = 0
        pier_bypasses = 0
        pier_shuttle_3dof = 0
        pier_shuttle_fallback = 0
        pier_shuttle_blocked = 0
        shuttle_turn_at_walk: float | None = None
        shuttle_initial_flip_done = False
        pier_seen_ticks = 0
        pier_bypass_cooldown_until = 0.0
        contour_pier_active = False
        contour_pier_started_at = 0.0
        contour_pier_seen_beside = False
        last_pier_mask: Frame | None = None
        pier_mask_hold_ticks = 0
        pier_deck_backoff_streak = 0
        ever_saw_coast = False
        sprint_sync = _PatrolSprintSync(runtime, adapter)
        sprint_toggles = 0
        sprint_off_reasons: Counter[str] = Counter()
        last_patrol_frame = None
        self._cached_player_name: str | None = None
        aim_cancels = 0
        cancel_reasons: Counter[str] = Counter()
        escaped = 0
        misses = 0
        hooked_lost = 0
        empty_casts = 0
        frames_seen = 0
        last_catch_at: float | None = None
        post_catch_wait_total = 0.0
        post_catch_wait_count = 0
        stop_reason = ""
        budget: TimeBudget | None = None
        pier_recovery_failed = False
        coast_search_failed = False
        no_catch_stopped = False
        recovery_used_since_catch = False
        auto_recoveries = 0
        auto_recovery_ok = 0
        harvest_counts: Counter[str] = Counter()
        stats_tracker = (
            None
            if patrol_only
            else FishingSessionTracker(
                "coastal",
                record_harvest=record_harvest,
                meta={
                    "target_quality": target_quality,
                    "cast_strategy": cast_strategy.key,
                    "maa_task_id": getattr(getattr(argv, "task_detail", None), "task_id", None),
                },
                clock=active_clock(),
            )
        )
        if stats_tracker is not None:
            stats_tracker.try_detect_account(runtime)

        def _footprints_account_key() -> str | None:
            acct: object = getattr(stats_tracker, "account_key", None)
            if isinstance(acct, str) and acct and acct != "default":
                return acct
            return None

        walking = False
        walk_clock = _WalkClock()
        last_loop_at = task_time.monotonic()
        stall_ticks = 0
        # 疾跑刹车保持截止时间：鱼影/码头/卡阻消失后仍保持步行一小段，盖住检测抖动/漏帧。
        sprint_hold_until = 0.0
        place_warned = False
        lost_coast_ticks = 0
        turn_in_place_ticks = 0
        turn_in_place_yaw_accum = 0
        corner_continuous_ticks = 0
        last_corner_continuous_at = 0.0
        strafe_stall_ticks = 0
        straight_patrol_ticks = 0
        last_turnaround_walk = -999.0
        last_inland_nudge_walk = -999.0
        quick_stall_streak = 0
        fish_confirm_streak = 0
        fish_miss_grace = 0
        fish_stop_latch_until = 0.0
        fish_seen_streak = 0
        fish_target_x: float | None = None
        fish_shore_perp_px: float | None = None
        skip_fish_until = 0.0
        prev_motion_frame = None
        prev_motion_at = 0.0
        place_history: list[tuple[float, ShoreFeatures]] = []
        last_place_sample_walk = -1.0
        stall_grace_until = 0.0
        last_bag_check_at = 0.0
        last_incoming_call_check_at = 0.0
        last_network_check_at = 0.0
        network_guard = NetworkReconnectGuard.from_context(context, params=params)
        network_error_reason = ""
        overlay_blocked = False
        last_pitch_keep_at = task_time.monotonic()
        last_fish_seen_at = last_pitch_keep_at
        last_no_fish_hint_at = last_pitch_keep_at
        last_err_x = 0.0
        last_lane_dist = 0.0
        last_preview_lead = 0.0
        last_preview_seaward = False
        last_preview_seaward_bearing = 0.0
        contour_bump_boost_until = 0.0
        retract_attempts = 0
        rejected_verify_count = 0
        verify_reject_total = 0

        def _sync_sprint(
            cur_frame: Frame,
            cur_now: float,
            *,
            want: bool,
            reason: str = "other",
        ) -> None:
            nonlocal sprint_toggles
            if not enable_sprint:
                return
            # 用户明确要求：always_sprint 只有“钓鱼”可以退出疾跑；
            # 码头、拐角、卡阻、丢海、绕行都只影响走位，不再关 Shift。
            if always_sprint and not want and reason != "fish":
                return
            if sprint_sync.sync(
                cur_frame,
                cur_now,
                want=want,
                min_interval_s=0.6 if always_sprint else 1.8,
            ):
                sprint_toggles += 1
                if not want:
                    sprint_off_reasons[reason] += 1

        def _brake_live_sprint() -> None:
            nonlocal sprint_toggles
            if not enable_sprint:
                return
            # always_sprint 只有鱼影/钓鱼流程允许刹车，掉头/卡阻等不再抓实时帧去关 Shift。
            if always_sprint:
                return
            if not runtime.stopped:
                try:
                    if sprint_sync.brake_live(task_time.monotonic()):
                        sprint_toggles += 1
                except Exception:
                    pass

        def retry_candidates(frame: Frame) -> Iterator[FishShadow]:
            fishes = detect_fish_shadows(frame, max_y=COASTAL_FISH_MAX_Y, tracker=adaptive_tracker)
            return (fish for fish in fishes if self._is_reachable_fish(fish))

        def _stop_walking() -> None:
            nonlocal walking
            if walking:
                _safe_release_binding(adapter, fwd_b)
                walking = False
            # 停步是游戏最可能自动取消疾跑的时点；清掉命令态，下一次重新观察。
            sprint_sync.reset_command()

        def _coast_arc_pier_bypass(frame: Frame, now: float) -> bool:
            """弯道快才是真的快：W/Shift 全程不松，提前转大弧线绕过码头后连续回正。"""
            nonlocal walking, stall_ticks
            if not walking:
                adapter._down(fwd_b)
                walking = True
            stall_ticks = 0
            inland_dx = 90 if ocean_side == "left" else -90

            def _hold_sprint() -> bool:
                if not always_sprint:
                    return True
                if fish_sprint_block:
                    _sync_sprint(frame, now, want=False, reason="fish")
                    return False
                _sync_sprint(frame, now, want=True)
                return True

            def _fish_appeared() -> bool:
                if (
                    not always_sprint
                    or stats_tracker is None
                    or task_time.monotonic() < skip_fish_until
                ):
                    return False
                cur = runtime.capture()
                cur_ocean, cur_pier = segment_coastal_scene(cur, tracker=adaptive_tracker)
                detected = detect_fish_shadows(
                    cur,
                    ocean_mask=cur_ocean,
                    max_y=COASTAL_FISH_MAX_Y,
                    tracker=adaptive_tracker,
                    pier_mask=cur_pier,
                )
                if not select_fish_shadows(detected, target_quality=target_quality):
                    return False
                _sync_sprint(cur, task_time.monotonic(), want=False, reason="fish")
                return True

            # 第一段：提前向内陆转大弧线，W 一直按着，不调用 _stop_walking。
            for _ in range(8):
                if runtime.stopped:
                    return False
                if _fish_appeared() or not _hold_sprint():
                    return False
                _nav_ctrl.relative_camera(runtime.controller, inland_dx, 0, humanize=False)
                runtime.sleep(0.10)
            # 第二段：紧接第一段按延长线回正，中间不松 W、不停步、不退出疾跑。
            predicted_x: float | None = None
            if coast.ahead_x is not None and coast.side_x is not None:
                ahead_f = float(coast.ahead_x)
                side_f = float(coast.side_x)
                predicted_x = max(60.0, min(1220.0, ahead_f + (ahead_f - side_f) * 1.2))
            if predicted_x is not None:
                # 回正必须以“反打方向”为主，预测点只做少量修正；否则预测点落在屏幕中心时
                # rejoin_dx 会变成 0，角色会保持向内陆的朝向一直跑。
                rejoin_dx = int(
                    max(
                        -180.0,
                        min(
                            180.0,
                            -inland_dx * 0.9
                            + (predicted_x - float(PLAYER_SCREEN_CENTER[0])) * 0.10,
                        ),
                    )
                )
            else:
                rejoin_dx = -inland_dx
            for _ in range(7):
                if runtime.stopped:
                    return False
                if _fish_appeared() or not _hold_sprint():
                    return False
                _nav_ctrl.relative_camera(runtime.controller, rejoin_dx, 0, humanize=False)
                runtime.sleep(0.10)
            runtime.log(
                "弯道快才是真的快：提前大弧线绕码头，W+Shift 全程未松，已连续回正。",
                detail=True,
            )
            return True

        def _reset_contour_pier_state() -> None:
            nonlocal contour_pier_active, contour_pier_seen_beside
            nonlocal last_pier_mask, pier_mask_hold_ticks, pier_deck_backoff_streak
            contour_pier_active = False
            contour_pier_seen_beside = False
            last_pier_mask = None
            pier_mask_hold_ticks = 0
            pier_deck_backoff_streak = 0

        def _check_stop_reached(timed_stop: str | None = None) -> str | None:
            nonlocal stop_reason, no_catch_stopped
            # A cast or visit can span both deadlines. Meeting the session goal
            # takes precedence over the earlier no-catch timeout.
            reason = stop_ctrl.check(catches)
            if reason is None and timed_stop == "no_catch_reached":
                no_catch_stopped = True
                reason = stop_ctrl.no_catch_reason_label()
            if reason is not None:
                _stop_walking()
                stop_reason = reason
                if no_catch_stopped:
                    runtime.log(f"海岸巡逻自动钓鱼异常停止：{reason}。")
                else:
                    runtime.log(f"已满足停止条件（{reason}），海岸巡逻自动钓鱼安全收尾。")
            return reason

        def _abort_coast_search(reason: str) -> None:
            nonlocal coast_search_failed, stop_reason
            coast_search_failed = True
            stop_reason = reason
            runtime.log(reason)

        def _timed_stop_pending() -> bool:
            return stop_ctrl.timed_stop() is not None

        def _prepare_patrol_start(*, after_pier: bool) -> Frame | None:
            nonlocal network_error_reason, stop_reason
            stop_pending = stop_ctrl.is_duration_reached if after_pier else _timed_stop_pending
            # Auto-equip fishing rod via Tab tool wheel if holding another tool at startup.
            if not patrol_only and not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                return None
            if runtime.stopped:
                return None

            if not after_pier and footprints_vision is not None:
                maybe_claim_hud_footprints(
                    runtime,
                    runtime.capture(),
                    footprints_vision,
                    footprints_state,
                    adapter=adapter,
                    now_fn=task_time.monotonic,
                    account_key=_footprints_account_key(),
                )
                if runtime.stopped:
                    return None

            # Lock camera down to full top-down angle (generous stroke for low-DPI mice) and detect initial ocean side.
            pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=12, dy_step=240)
            if runtime.stopped:
                return None

            init_frame = runtime.capture()
            init_net = check_network_guard(
                network_guard, runtime, init_frame, fishing_vision, adapter,
            )
            match init_net:
                case NetworkFatal(message=msg):
                    network_error_reason = msg
                    stop_reason = msg
                    return None
                case NetworkStopped():
                    return None
                case NetworkRecovered() | NetworkOk() if runtime.stopped:
                    return None
                case NetworkRecovered():
                    if not patrol_only and not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                        return None
                    pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=6, dy_step=200)
                    init_frame = runtime.capture()
                case NetworkOk():
                    pass
                case _ as unreachable:
                    assert_never(unreachable)
            call_xy = detect_incoming_call_popup(init_frame)
            if call_xy is not None and not runtime.stopped and not stop_pending():
                runtime.log("寻岸前检测到友邻来电，挂断后重新获取游戏画面。")
                runtime.click(*call_xy, post_delay=0.45, hold_alt=True)
                if runtime.stopped:
                    return None
                init_frame = runtime.capture()
            init_hud_checkable = (
                fishing_vision.tool_tab_ready
                if patrol_only
                else (fishing_vision.tool_tab_ready or fishing_vision.rod_action_ready)
            )
            if has_fishing_blocking_popup_cue(init_frame) or (
                init_hud_checkable and not is_idle_hud(fishing_vision, init_frame)
            ):
                cleared_init, _ = dismiss_fishing_blocking_popup(runtime, init_frame)
                if cleared_init and not runtime.stopped:
                    pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=3, dy_step=180)
                    init_frame = runtime.capture()
            return init_frame

        def _find_coast(frame: Frame, *, after_pier: bool = False) -> tuple[str | None, Frame]:
            stop_pending = stop_ctrl.is_duration_reached if after_pier else _timed_stop_pending
            ocean = segment_open_ocean(frame, tracker=adaptive_tracker)
            side = detect_ocean_side(frame, ocean_mask=ocean)
            if after_pier and side is not None and not runtime.stopped and not stop_pending():
                # The last sidestep can leave the shore visible for one frame only.
                # A miss here must fall through to the complete startup sweep.
                runtime.sleep(0.18)
                if runtime.stopped or stop_pending():
                    return None, frame
                frame = runtime.capture()
                side = detect_ocean_side(frame, ocean_mask=segment_open_ocean(frame, tracker=adaptive_tracker))
            if side is not None:
                return side, frame

            def _segment(f: Frame) -> tuple[Frame, Frame | None]:
                return segment_open_ocean(f, tracker=adaptive_tracker), None

            for raised in (False, True):
                if runtime.stopped or stop_pending():
                    break
                adapter.check()
                side, ok, seen = self._scan_360_in_place(
                    runtime, adapter, scan_sign=1, fallback_side="right",
                    raised=raised, tracker=adaptive_tracker, segment_fn=_segment,
                )
                if ok and side is not None:
                    return side, seen if seen is not None else frame
            if (after_pier or allow_start_map_return) and not runtime.stopped and not stop_pending():
                runtime.log("环视未找到海岸，尝试用 M 地图返岸。")
                map_side, map_ok, updated_name = return_to_coast_via_map(
                    runtime,
                    adapter,
                    player_name=self._cached_player_name,
                    segment_fn=lambda f: segment_coastal_scene(f, tracker=adaptive_tracker)[0],
                    label="海岸巡逻自动钓鱼",
                    **_tracker_px_per_deg_kwargs(adaptive_tracker),
                )
                if updated_name:
                    self._cached_player_name = updated_name
                if map_ok and map_side is not None and not runtime.stopped and not stop_pending():
                    return map_side, runtime.capture()
            return None, frame

        def _recover_from_pier(*, trigger: str = "未能找到海岸") -> str | None:
            nonlocal recovery_used_since_catch, stop_reason, pier_recovery_failed, last_patrol_frame, adaptive_tracker
            nonlocal auto_recoveries, auto_recovery_ok
            nonlocal last_fish_seen_at, last_no_fish_hint_at
            nonlocal pier_seen_ticks, pier_bypass_cooldown_until, last_turnaround_walk, last_inland_nudge_walk
            nonlocal turn_in_place_ticks, turn_in_place_yaw_accum, last_err_x, fish_confirm_streak, fish_miss_grace
            nonlocal fish_stop_latch_until
            sprint_sync.reset_command()
            if runtime.stopped or _check_stop_reached() is not None:
                return None
            # Startup, both lost-coast paths and the no-catch timeout share one visit.
            if recovery_used_since_catch:
                pier_recovery_failed = True
                stop_reason = "未钓获前已复位一次，再次寻岸失败"
                runtime.log(f"{stop_reason}，停止海岸巡逻钓鱼。")
                return None
            recovery_used_since_catch = True
            auto_recoveries += 1
            _brake_live_sprint()
            _stop_walking()
            adapter.release()
            _reset_contour_pier_state()
            # The previous patrol frame belongs to the island we are leaving.
            last_patrol_frame = None
            runtime.log(f"{trigger}，开始码头自动脱离：拜访好友后回家。")
            recovered = recover_position(runtime, expired=stop_ctrl.is_duration_reached, for_fishing=True)
            if runtime.stopped or _check_stop_reached() is not None:
                return None
            if not recovered:
                stop_reason = "码头自动脱离失败"
            else:
                runtime.log("已走出码头，重新进入海岸巡逻，开始环视寻岸。")
                adaptive_tracker = CoastalAdaptiveTracker()
                self._cached_player_name = None
                pier_seen_ticks = 0
                pier_bypass_cooldown_until = 0.0
                turn_in_place_ticks = 0
                turn_in_place_yaw_accum = 0
                last_err_x = 0.0
                last_turnaround_walk = -999.0
                last_inland_nudge_walk = -999.0
                fish_confirm_streak = 0
                fish_miss_grace = 0
                fish_stop_latch_until = 0.0
                fresh = _prepare_patrol_start(after_pier=True)
                if runtime.stopped or _check_stop_reached() is not None:
                    return None
                if fresh is None:
                    stop_reason = network_error_reason or "码头脱离后未能装备钓竿"
                else:
                    side, _ = _find_coast(fresh, after_pier=True)
                    if runtime.stopped or _check_stop_reached() is not None:
                        return None
                    if side is not None:
                        last_fish_seen_at = last_no_fish_hint_at = task_time.monotonic()
                        if stop_ctrl.timed_stop() == "no_catch_reached":
                            stop_ctrl.restart_no_catch_timer()
                            runtime.log("已重新到岸，无鱼获计时已重置。若再次超时仍未钓获，将停止巡逻。")
                        runtime.log("码头脱离后已重新识别海岸，继续海岸巡逻钓鱼。")
                        auto_recovery_ok += 1
                        return side
                    stop_reason = "码头脱离后环视和地图返岸均失败"
            pier_recovery_failed = True
            runtime.log(f"{stop_reason}，停止海岸巡逻钓鱼。")
            return None

        def _diagnostics_note() -> str:
            """本局耗时与性能统计：只写 detail 日志，不推前端。"""
            if budget is None:
                return ""
            total = budget.total()
            if total < 1.0:
                return ""
            parts = []
            for name, label in (
                ("sprint", "跑步"),
                ("walk", "步行"),
                ("turn", "拐弯"),
                ("pier", "码头绕行"),
                ("verify", "鱼影复核"),
                ("cast", "抛竿"),
                ("bite_wait", "等待咬钩"),
                ("reel", "拉扯鱼"),
                ("settle", "收竿结算"),
                ("eat", "进食"),
                ("capture", "截图"),
                ("recognition", "图像识别"),
            ):
                parts.append(f"{label} {budget.get(name):.0f}s（{budget.ratio(name) * 100:.1f}%）")
            capture = budget.stats("capture")
            recognition = budget.stats("recognition")
            try:
                from maapetit.agent.ort_ctypes import current_ort_provider

                provider = current_ort_provider()
            except Exception:
                provider = "unknown"
            post_catch_avg = (
                post_catch_wait_total / post_catch_wait_count
                if post_catch_wait_count > 0
                else 0.0
            )
            return (
                f"；本局统计（总 {total / 60.0:.1f} 分钟）：{' · '.join(parts)}"
                f"；抛竿漏斗 casts={casts} catches={catches} pre_bite_escape={escaped}"
                f" hooked_lost={hooked_lost} empty_casts={empty_casts} misses={misses}"
                f" aim_cancels={aim_cancels} aim_timeout={cancel_reasons.get('timeout', 0)}"
                f" verify_rejects={verify_reject_total}"
                f"；性能 capture={capture['p50_ms']:.0f}/{capture['p95_ms']:.0f}ms"
                f" recognition={recognition['p50_ms']:.0f}/{recognition['p95_ms']:.0f}ms"
                f" capture_fps={budget.count('capture') / total:.2f}"
                f" recognition_fps={budget.count('recognition') / total:.2f}"
                f" loop_fps={frames_seen / total:.2f} ort={provider}"
                f"；收竿到下一竿 avg={post_catch_avg:.1f}s n={post_catch_wait_count}"
            )

        def _save_cast_progress(tracker: FishingSessionTracker) -> None:
            tracker.try_detect_account(runtime, frame=last_patrol_frame)
            tracker.sync(
                casts=casts,
                catches=catches,
                gold_catches=gold_catches,
                eats=eats,
                escaped=escaped,
                timeouts=misses,
                fish=harvest_counts,
                meta={"target_quality": target_quality, "turnarounds": turnarounds},
            )
            tracker.flush(force=True)

        def _summary(ending: str, tracker: FishingSessionTracker) -> str:
            reason_tag = "" if ending == "已停止" else format_stop_reason_tag(stop_reason)
            gold_note_end = f"（含金边 {gold_catches} 次）" if gold_catches > 0 else ""
            eat_note_end = f"，自动进食 {eats} 次" if eats > 0 else ""
            fp_note_end = f"，顺手领足迹 {footprints_state.total_claimed} 项" if footprints_state.total_claimed > 0 else ""
            turn_note_end = f"，折返 {turnarounds} 次" if turnarounds > 0 else ""
            sprint_note_end = f"，疾跑切换 {sprint_toggles} 次" if sprint_toggles > 0 else ""
            off_parts = [
                f"{label} {sprint_off_reasons[key]}"
                for key, label in (
                    ("corner", "拐角"),
                    ("fish", "鱼影"),
                    ("pier", "码头"),
                    ("stall", "卡阻"),
                    ("hold", "保持"),
                    ("other", "其他"),
                )
                if sprint_off_reasons.get(key, 0) > 0
            ]
            if off_parts:
                sprint_note_end += f"（关：{' / '.join(off_parts)}）"
            harvest_summary = format_harvest_summary(harvest_counts, catches, fish_rarity=tracker.fish_rarity)
            harvest_note = f"；渔获统计：{harvest_summary}" if harvest_summary else ""
            return (
                f"海岸巡逻自动钓鱼{ending}{reason_tag}：共抛竿 {casts} 次，完成收竿 {catches} 次"
                f"{gold_note_end}{turn_note_end}{eat_note_end}{fp_note_end}{sprint_note_end}{harvest_note}。"
            )

        try:
            # 本局统计始终开启：终点只写日志，不落前端；TimeBudget 用固定样本计算 p50/p95。
            budget = start_budget()
            init_frame = _prepare_patrol_start(after_pier=False)
            if init_frame is None:
                return False
            detected_side, matched_startup_frame = _find_coast(init_frame)
            if detected_side is None and auto_recover:
                sampler.submit(init_frame, "ocean_not_found", meta={"frame_kind": "startup"}, priority=True)
                detected_side = _recover_from_pier()
                if detected_side is None:
                    return (
                        not runtime.stopped and not pier_recovery_failed and not network_error_reason
                        and not no_catch_stopped and stop_ctrl.is_duration_reached()
                    )
                matched_startup_frame = runtime.capture()
            if detected_side is None:
                sampler.submit(init_frame, "ocean_not_found", meta={"frame_kind": "startup"}, priority=True)
                runtime.log(
                    "附近未检测到海岸，若当前位于城内或淡水钓点请先前往海边后再启动海岸巡逻"
                    "（已铺白线的鱼塘请改用「鱼塘自动钓鱼」，星空街市请使用「星空街市绕桥自动钓鱼」）。"
                )
                return False
            ocean_side: str = detected_side
            ever_saw_coast = True
            sampler.submit(matched_startup_frame, "startup_ocean", meta={"frame_kind": "startup", "ocean_side": ocean_side})
            side_cn = "左侧" if ocean_side == "left" else "右侧"
            runtime.log(f"已锁定最俯视视角，检测到海面位于画面{side_cn}，开始沿海岸线巡逻。", detail=True)
            last_loop_at = task_time.monotonic()
            last_fish_seen_at = last_loop_at
            last_no_fish_hint_at = last_loop_at
            stall_grace_until = last_loop_at + 2.0
            consecutive_skip_ticks = 0
            hidden_hud_miss_streak = 0
            blurred_rod_occluded_streak = 0
            hidden_hud_diag_logged = False
            next_social_popup_check_at = -1e9
            post_eat_hunger_grace_until = -1e9

            while not runtime.stopped:
                frames_seen += 1
                # Handle timeouts only at the loop boundary, after any cast or turn has unwound.
                timed_stop = stop_ctrl.timed_stop()
                if (
                    auto_recover and not recovery_used_since_catch
                    and timed_stop == "no_catch_reached"
                    and stop_ctrl.check(catches) is None
                ):
                    recovered_side = _recover_from_pier(trigger=stop_ctrl.no_catch_reason_label())
                    if runtime.stopped:
                        return False
                    if recovered_side is None:
                        break
                    ocean_side = recovered_side
                    last_loop_at = task_time.monotonic()
                    prev_motion_frame = None
                    place_history.clear()
                    place_warned = False
                    stall_ticks = lost_coast_ticks = quick_stall_streak = 0
                    stall_grace_until = last_loop_at + 2.0
                    continue
                if _check_stop_reached(timed_stop) is not None:
                    break

                adapter.check()
                frame = runtime.capture()
                last_patrol_frame = frame
                now = task_time.monotonic()
                dt_loop = max(0.0, min(0.5, now - last_loop_at))
                last_loop_at = now
                if budget is not None:
                    if _safe_is_sprinting(frame):
                        budget.add("sprint", dt_loop)
                    elif walking:
                        budget.add("walk", dt_loop)
                if walking:
                    walk_clock.advance(dt_loop)

                # 0. Network disconnect / fluctuation auto-reconnect guard (<0.3ms visual check).
                if (now - last_network_check_at) >= 1.0:
                    last_network_check_at = now
                    net_res = check_network_guard(
                        network_guard, runtime, frame, fishing_vision, adapter,
                    )
                    match net_res:
                        case NetworkFatal(message=msg):
                            _sync_sprint(frame, now, want=False)
                            _stop_walking()
                            network_error_reason = msg
                            stop_reason = msg
                            break
                        case NetworkStopped():
                            return False
                        case NetworkRecovered() | NetworkOk() if runtime.stopped:
                            return False
                        case NetworkRecovered():
                            _stop_walking()
                            if not patrol_only and not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                                return False
                            pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=6, dy_step=200)
                            retract_attempts = 0
                            hidden_hud_miss_streak = 0
                            hidden_hud_diag_logged = False
                            consecutive_skip_ticks = 0
                            stall_ticks = 0
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            turn_in_place_yaw_accum = 0
                            fish_confirm_streak = 0
                            prev_motion_frame = None
                            place_history.clear()
                            place_warned = False
                            _reset_contour_pier_state()
                            stall_grace_until = task_time.monotonic() + 2.5
                            continue
                        case NetworkOk():
                            pass
                        case _ as unreachable:
                            assert_never(unreachable)

                # 1. Periodic multiplayer vitality stop guard (scoped to toast ROI to avoid full-screen OCR stalls).
                if (not patrol_only) and now - last_bag_check_at >= 3.0:
                    last_bag_check_at = now
                    if runtime.find_text(MULTIPLAYER_VITALITY_EXHAUSTED_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame, ignore_case=True) is not None:
                        stop_reason = "联机生机值已耗尽"
                        runtime.log("检测到「联机生机值已耗尽」，海岸巡逻钓鱼安全停止。")
                        break

                # 2. Dismiss lingering catch/dialogue bubble or "还不是很饿" overeat confirmation choice.
                d_hit = detector.detect(frame)
                if d_hit is not None:
                    if walking:
                        adapter._up(fwd_b)
                        walking = False
                    if d_hit.kind == "choice" and dismiss_overeat_confirm(runtime, frame):
                        consecutive_skip_ticks = 0
                        prev_motion_frame = None
                        place_history.clear()
                        place_warned = False
                        stall_grace_until = task_time.monotonic() + 2.0
                        continue
                    consecutive_skip_ticks += 1
                    if consecutive_skip_ticks >= 3:
                        # If repeated skip keys didn't clear the overlay (e.g. warm-colored monthly-card modal
                        # falsely matching DialogueDetector), attempt full blocking-popup dismissal instead of looping F.
                        cleared_d, _ = dismiss_fishing_blocking_popup(runtime, frame)
                        if cleared_d:
                            consecutive_skip_ticks = 0
                            hidden_hud_miss_streak = 0
                            hidden_hud_diag_logged = False
                            if not runtime.stopped:
                                pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=2, dy_step=160)
                            prev_motion_frame = None
                            place_history.clear()
                            place_warned = False
                            stall_grace_until = task_time.monotonic() + 2.5
                            continue
                    runtime.press_key("skip", post_delay=0.45)
                    prev_motion_frame = None
                    place_history.clear()
                    place_warned = False
                    continue
                consecutive_skip_ticks = 0

                # 2.1 Auto-dismiss top-right incoming friend-call capsule (1.5s throttled, <0.1ms OpenCV).
                if (now - last_incoming_call_check_at) >= 1.5:
                    last_incoming_call_check_at = now
                    call_xy = detect_incoming_call_popup(frame)
                    if call_xy is not None:
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        runtime.log("检测到右上角「友邻来电」弹窗，自动按住 Alt 点击挂断恢复巡逻。")
                        runtime.click(call_xy[0], call_xy[1], post_delay=0.45, hold_alt=True)
                        if runtime.stopped:
                            return False
                        pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=2, dy_step=160)
                        prev_motion_frame = None
                        turn_in_place_ticks = 0
                        turn_in_place_yaw_accum = 0
                        stall_grace_until = task_time.monotonic() + 2.0
                        continue

                # 3. Guard against blocking popups (06:00 monthly card / friend summary / overeat confirm) or lingering cast line
                #    BEFORE inspecting hunger HUD so a full-screen monthly-card modal can never trigger false zero-hunger stop.
                hud_checkable = (
                    fishing_vision.tool_tab_ready
                    if patrol_only
                    else (fishing_vision.tool_tab_ready or fishing_vision.rod_action_ready)
                )
                popup_hint = now >= next_social_popup_check_at and has_fishing_blocking_popup_cue(frame)
                # Guard against translucent/blurred modals (e.g. monthly card) where the blurred Tab
                # icon still satisfies `is_tool_visible` while the crisp idle rod icon disappears.
                if (
                    not patrol_only
                    and fishing_vision.tool_tab_ready
                    and fishing_vision.rod_action_ready
                    and fishing_vision.is_tool_visible(frame)
                    and not fishing_vision.is_fishing_rod_equipped(frame)
                ):
                    blurred_rod_occluded_streak += 1
                else:
                    blurred_rod_occluded_streak = 0
                blurred_modal_hint = blurred_rod_occluded_streak >= 4
                if (hud_checkable and not is_idle_hud(fishing_vision, frame)) or popup_hint or blurred_modal_hint:
                    _sync_sprint(frame, now, want=False)
                    if walking:
                        adapter._up(fwd_b)
                        walking = False
                    runtime.sleep(0.22)
                    rechk = runtime.capture()
                    if not runtime.stopped and self._dismiss_stuck_map_overlay(runtime, rechk):
                        hidden_hud_miss_streak = 0
                        hidden_hud_diag_logged = False
                        prev_motion_frame = None
                        stall_ticks = 0
                        lost_coast_ticks = 0
                        fish_confirm_streak = 0
                        stall_grace_until = task_time.monotonic() + 2.0
                        continue
                    rechk_popup = now >= next_social_popup_check_at and has_fishing_blocking_popup_cue(rechk)
                    if (
                        not runtime.stopped
                        and detector.detect(rechk) is None
                        and (not is_idle_hud(fishing_vision, rechk) or rechk_popup or blurred_modal_hint)
                    ):
                        cleared, rechk = dismiss_fishing_blocking_popup(
                            runtime, rechk, defer_monthly_card_with_skip=True
                        )
                        if cleared:
                            if not runtime.stopped:
                                pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=2, dy_step=160)
                            retract_attempts = 0
                            hidden_hud_miss_streak = 0
                            blurred_rod_occluded_streak = 0
                            hidden_hud_diag_logged = False
                            stall_ticks = 0
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            turn_in_place_yaw_accum = 0
                            fish_confirm_streak = 0
                            prev_motion_frame = None
                            place_history.clear()
                            place_warned = False
                            stall_grace_until = task_time.monotonic() + 2.5
                            continue
                        if popup_hint or rechk_popup:
                            next_social_popup_check_at = task_time.monotonic() + 5.0
                        if is_idle_hud(fishing_vision, rechk):
                            hidden_hud_miss_streak = 0
                            blurred_rod_occluded_streak = 0
                            frame = rechk
                        elif patrol_only:
                            hidden_hud_miss_streak = 0
                            blurred_rod_occluded_streak = 0
                            continue
                        else:
                            # Only click LMB to retract when the shifted active-cast rod icon confirms
                            # the line is actually in the water; never click during eating/UI fade animations
                            # (which would accidentally cast an idle rod and trigger a cast/retract loop).
                            if not is_cast_line_active(fishing_vision, rechk):
                                hidden_hud_miss_streak += 1
                                if hidden_hud_miss_streak == 12 and not hidden_hud_diag_logged:
                                    hidden_hud_diag_logged = True
                                    fallback_net = network_guard.check_and_recover(
                                        runtime,
                                        rechk,
                                        fishing_vision=fishing_vision,
                                        adapter=adapter,
                                        force_ocr=True,
                                        dismiss_overlay_fn=lambda img: bool(dismiss_fishing_blocking_popup(runtime, img)[0]),
                                    )
                                    match fallback_net:
                                        case NetworkFatal(message=msg):
                                            network_error_reason = msg
                                            stop_reason = msg
                                            break
                                        case NetworkStopped():
                                            return False
                                        case NetworkRecovered() | NetworkOk() if runtime.stopped:
                                            return False
                                        case NetworkRecovered():
                                            if not patrol_only and not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                                                return False
                                            pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=6, dy_step=200)
                                            hidden_hud_miss_streak = 0
                                            hidden_hud_diag_logged = False
                                            prev_motion_frame = None
                                            place_history.clear()
                                            place_warned = False
                                            stall_grace_until = task_time.monotonic() + 2.5
                                            continue
                                        case NetworkOk():
                                            pass
                                        case _ as unreachable:
                                            assert_never(unreachable)
                                    runtime.diagnostic("coastal_hidden_hud_stuck", "主界面工具栏持续被未知界面遮挡")
                                    recovered = recover_unknown_fishing_overlay(
                                        runtime, rechk,
                                        is_blocked=lambda img: not (
                                            is_idle_hud(fishing_vision, img)
                                            or is_cast_line_active(fishing_vision, img)
                                        ),
                                    )
                                    if runtime.stopped:
                                        return False
                                    if not recovered:
                                        overlay_blocked = True
                                        stop_reason = "页面被阻挡,无法继续运行"
                                        runtime.log(stop_reason)
                                        break
                                    hidden_hud_miss_streak = 0
                                    hidden_hud_diag_logged = False
                                    prev_motion_frame = None
                                    stall_grace_until = task_time.monotonic() + 2.5
                                    runtime.log("界面已恢复，继续海岸巡逻。", detail=True)
                                    continue
                                runtime.sleep(0.25)
                                continue
                            hidden_hud_miss_streak = 0
                            retract_attempts += 1
                            runtime.log("检测到鱼线仍处于抛出状态，先自动收竿再继续巡逻。", detail=True)
                            retracted = retract_cast_and_wait(
                                runtime, adapter, fishing_vision, timeout_s=2.6, retries=1
                            )
                            if retracted:
                                retract_attempts = 0
                            elif retract_attempts >= 2:
                                # If clicking still didn't restore the idle HUD (e.g. cast animation
                                # just landed or UI momentarily hid HUD), pause briefly then allow retry
                                # instead of deadlocking forever.
                                runtime.sleep(1.2)
                                retract_attempts = 0
                            prev_motion_frame = None
                            stall_ticks = 0
                            fish_confirm_streak = 0
                            continue
                else:
                    retract_attempts = 0
                    hidden_hud_miss_streak = 0
                    hidden_hud_diag_logged = False

                # 4. Pre-patrol zero-hunger check.
                if not patrol_only and now >= post_eat_hunger_grace_until:
                    stamina = ensure_stamina(
                        runtime,
                        adapter,
                        food_vision,
                        frame,
                        auto_eat=auto_eat,
                        mode=_COASTAL_MODE_CONFIG,
                        fishing_vision=fishing_vision,
                        dialogue_detector=detector,
                    )
                    frame = stamina.frame
                    if isinstance(stamina, StaminaExhausted):
                        walking = False
                        break
                    # `ensure_stamina` 内部一旦调用过 `adapter.release()`（即便取消「还不是很饿」返回 eats_added==0），
                    # 必须同步将 `walking` 置 False，防止外层误以为仍在按住前进键导致状态失步。
                    if stamina.released:
                        walking = False
                        # 刚完成进食或刚由「还不是很饿/似乎还是很饱」确认当前不饿，短暂忽略饥饿条动画残影，避免连按 Z。
                        post_eat_hunger_grace_until = task_time.monotonic() + 5.0
                    eats += stamina.eats_added
                    if stamina.eats_added > 0:
                        walking = False
                        prev_motion_frame = None
                        place_history.clear()
                        place_warned = False
                        stall_ticks = 0
                        # Allow eating animation and hunger number refresh to settle cleanly before
                        # checking for lingering casts or walking stall.
                        stall_grace_until = task_time.monotonic() + 3.2
                        if fishing_vision.tool_tab_ready or fishing_vision.rod_action_ready:
                            eat_settle_until = task_time.monotonic() + 1.8
                            with timed("eat"):
                                while task_time.monotonic() < eat_settle_until and not runtime.stopped:
                                    if is_idle_hud(fishing_vision, frame):
                                        break
                                    runtime.sleep(0.15)
                                    frame = runtime.capture()
                        continue

                # 4.5 Scheduled daily Footprints batch claim at a safe patrol idle boundary
                #     (never interrupts active casting/reeling or pier bypass).
                if (
                    not patrol_only
                    and not contour_pier_active
                    and footprints_vision is not None
                    and footprints_vision.ready
                    and is_scheduled_footprints_claim_due(
                        footprints_state,
                        now_fn=lambda: now,
                        account_key=_footprints_account_key(),
                    )
                ):
                    _sync_sprint(frame, now, want=False)
                    _stop_walking()
                    fp_res = maybe_claim_hud_footprints(
                        runtime,
                        frame,
                        footprints_vision,
                        footprints_state,
                        adapter=adapter,
                        now_fn=task_time.monotonic,
                        account_key=_footprints_account_key(),
                    )
                    if runtime.stopped:
                        return False
                    if fp_res.triggered:
                        pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=3, dy_step=160)
                        prev_motion_frame = None
                        place_history.clear()
                        place_warned = False
                        last_loop_at = task_time.monotonic()
                        last_pitch_keep_at = last_loop_at
                        stall_grace_until = last_loop_at + 2.5
                        continue

                # 5. Non-blocking periodic downward pitch keep-down (never stops walking or loops on bright surf foam).
                if now - last_pitch_keep_at >= 6.0:
                    _nav_ctrl.relative_camera(runtime.controller, 0, 120)
                    last_pitch_keep_at = now

                ocean, pier_mask = segment_coastal_scene(frame, tracker=adaptive_tracker)
                if adaptive_tracker.last_ocean_mode == "ema_tracked" and adaptive_tracker.fallback_streak == 1:
                    runtime.log(
                        f"当前海面处于光照过渡带，已切换跨帧 EMA 连续追踪（V≈{adaptive_tracker.ema_v:.0f}）。",
                        detail=True,
                    )
                sampler.maybe_capture_lighting_shift(frame)

                # 6. Scan open ocean for castable fish shadows (skipped in patrol-only test mode).
                raw_fishes: list[FishShadow] = []
                castable: list[FishShadow] = []
                nearest_fish_px: float | None = None
                fish_sprint_block = False
                fish_target_x = None
                fish_shore_perp_px = None
                if stats_tracker is not None:
                    # 只跳过“海对侧的下半屏”这 1/4；海侧半屏 + 上半屏都要扫。
                    fish_scan_ocean = ocean
                    if always_sprint:
                        fish_scan_ocean = ocean.copy()
                        h, w = fish_scan_ocean.shape[:2]
                        if ocean_side == "left":
                            fish_scan_ocean[h // 2 :, w // 2 :] = 0
                        else:
                            fish_scan_ocean[h // 2 :, : w // 2] = 0
                    raw_fishes = (
                        detect_fish_shadows(
                            frame,
                            ocean_mask=fish_scan_ocean,
                            max_y=COASTAL_FISH_MAX_Y,
                            tracker=adaptive_tracker,
                            pier_mask=pier_mask,
                        )
                        if now >= skip_fish_until
                        else []
                    )
                    fishes = select_fish_shadows(raw_fishes, target_quality=target_quality)
                    castable = [
                        f
                        for f in fishes
                        if 130.0 <= f.cy <= COASTAL_FISH_MAX_Y and f.dist_to_player <= 515.0
                    ]
                    nearest_fish_px = _nearest_fish_dist_px(castable)
                    # 全程奔跑：鱼影先保持疾跑靠近；到 400px 停车确认/抛竿。
                    # 全程奔跑：连续 2 帧检测到鱼影就退出疾跑，W 继续按着走路接近。
                    if always_sprint:
                        fish_seen_streak = fish_seen_streak + 1 if fishes else 0
                        fish_sprint_block = fish_seen_streak >= 2
                    else:
                        fish_seen_streak = 0
                        fish_sprint_block = _sprint_blocked_by_fish(
                            nearest_fish_px,
                            currently_sprinting=_safe_is_sprinting(frame),
                            approach_px=_SPRINT_FISH_BRAKE_PX,
                        )
                    if castable:
                        best_fish = castable[0]
                        if always_sprint:
                            # 鱼到海岸线的垂直距离：最近岸边点作为疾跑目标点。
                            shore_target = _fish_shore_target(
                                ocean, best_fish, pier_mask=pier_mask
                            )
                            if shore_target is not None:
                                fish_shore_perp_px, shore_x, _shore_y = shore_target
                                if fish_shore_perp_px <= _SPRINT_FISH_MAX_PERP_PX:
                                    fish_target_x = shore_x
                            fish_engage = (
                                best_fish.dist_to_player <= _SPRINT_FISH_APPROACH_PX
                                or best_fish.cy >= _FISH_ENGAGE_BOTTOM_Y
                            )
                        else:
                            # 默认模式保持原来的近距离/低位判断，不被疾跑实验参数波及。
                            fish_engage = (
                                best_fish.cy >= 180.0
                                or best_fish.dist_to_player <= 400.0
                            )
                        if fish_engage:
                            fish_target_x = None
                        else:
                            # 远鱼只靠近，不沿用上一次的确认计数。
                            fish_confirm_streak = 0
                            fish_miss_grace = 0
                            fish_stop_latch_until = 0.0
                        if fish_sprint_block:
                            _sync_sprint(frame, now, want=False, reason="fish")
                            sprint_hold_until = max(sprint_hold_until, now + _SPRINT_FISH_HOLD_S)
                        debug_hud.update_fishing(
                            mode="coastal",
                            phase="fish_spotted",
                            phase_label="发现鱼影",
                            detail=f"候选鱼影 ({int(best_fish.cx)},{int(best_fish.cy)}) 距 {int(best_fish.dist_to_player)}px 垂距 {int(fish_shore_perp_px) if fish_shore_perp_px is not None else -1}px · 确认 {fish_confirm_streak + 1}/2",
                            cast_no=casts,
                            catches=catches,
                            clear_timer=True,
                            fish_shadow={
                                "state": "spotted",
                                "x": int(best_fish.cx),
                                "y": int(best_fish.cy),
                                "dist_px": round(float(best_fish.dist_to_player), 1),
                                "area_px": int(best_fish.area_px),
                                "is_gold": bool(best_fish.is_gold),
                                "source": str(best_fish.source),
                                "retreat_reason": None,
                            },
                        )
                        # If fish is still far ahead near top of screen, keep walking closer first.
                        if fish_engage:
                            fish_miss_grace = 0
                            fish_confirm_streak += 1
                            if fish_confirm_streak == 1:
                                # Stop walking on the first close sighting so momentum & steering
                                # don't carry the player past the fish before frame 2 confirms it.
                                if always_sprint:
                                    fish_stop_latch_until = max(
                                        fish_stop_latch_until, now + _SPRINT_FISH_STOP_LATCH_S
                                    )
                                stop_now = (
                                    walking
                                    if always_sprint
                                    else (
                                        walking
                                        and (
                                            best_fish.cy >= 230.0
                                            or best_fish.dist_to_player <= 400.0
                                        )
                                    )
                                )
                                if stop_now:
                                    # 全程疾跑进入停车范围就直接松 W；默认模式保持原有近距离条件。
                                    adapter._up(fwd_b)
                                    walking = False
                                    runtime.sleep(0.08)
                                    continue
                            if fish_confirm_streak >= 2:
                                fish_confirm_streak = 0
                                fish_miss_grace = 0
                                fish_stop_latch_until = 0.0
                                if walking:
                                    adapter._up(fwd_b)
                                    walking = False

                                if _timed_stop_pending():
                                    continue
                                debug_hud.update_fishing(
                                    mode="coastal",
                                    phase="verifying_fish",
                                    phase_label="鱼影多视角复核",
                                    detail=f"复核目标 ({int(best_fish.cx)},{int(best_fish.cy)}) 面积 {best_fish.area_px}",
                                    fish_shadow={"state": "verifying", "retreat_reason": None},
                                    force=True,
                                )
                                with timed("verify"):
                                    verified_fish, verify_yaw = self._verify_fish_multi_angle(
                                        runtime,
                                        adapter,
                                        ocean_side,
                                        best_fish,
                                        target_quality=target_quality,
                                        tracker=adaptive_tracker,
                                    )
                                if runtime.stopped:
                                    return False
                                if _timed_stop_pending():
                                    continue
                                verify_note = adaptive_tracker.record_verify_result(
                                    verified=verified_fish is not None,
                                    candidate=best_fish,
                                    now=task_time.monotonic(),
                                )
                                if verify_note:
                                    runtime.log(verify_note, detail=True)
                                if verified_fish is None:
                                    rejected_verify_count += 1
                                    verify_reject_total += 1
                                    fish_stop_latch_until = 0.0
                                    runtime.log("换视角二次确认未见符合条件的鱼影（疑似水面反光或目标游走），继续沿海岸巡逻。", detail=True)
                                    skip_fish_until = task_time.monotonic() + 0.55
                                    debug_hud.update_fishing(
                                        mode="coastal",
                                        phase="retreating",
                                        phase_label="丢失鱼影回退",
                                        detail=f"多视角复核未命中（累计 {rejected_verify_count} 次），冷却 0.55s 后继续巡逻",
                                        fish_shadow={
                                            "state": "lost",
                                            "retreat_reason": "多视角复核未命中",
                                            "cooldown_s": 0.55,
                                        },
                                        force=True,
                                    )
                                    prev_motion_frame = None
                                    continue
                                best_fish = verified_fish
                                last_fish_seen_at = task_time.monotonic()
                                last_no_fish_hint_at = last_fish_seen_at
                                rejected_verify_count = 0
                                pre_aim_frame = runtime.capture()
                                if best_fish.is_gold:
                                    gold_meta = {
                                        "frame_kind": "pre_aim",
                                        "target_xy": [round(float(best_fish.cx), 1), round(float(best_fish.cy), 1)],
                                        "box": [int(v) for v in best_fish.box],
                                        "source": str(best_fish.source),
                                        "is_gold": True,
                                        "ocean_side": ocean_side,
                                    }
                                    if best_fish.source in ("ai_fish", "ai_gold"):
                                        gold_meta["ai_conf"] = round(float(best_fish.peak_contrast) / 100.0, 3)
                                    sampler.submit(pre_aim_frame, "gold_fish", meta=gold_meta, priority=True)

                                gold_tag = "金边高品质" if best_fish.is_gold else ""
                                runtime.log(
                                    f"多视角确认{gold_tag}鱼影（位置 {int(best_fish.cx)},{int(best_fish.cy)}，面积 {best_fish.area_px}），开始闭环瞄准抛竿。",
                                    detail=True,
                                )
                                debug_hud.update_fishing(
                                    mode="coastal",
                                    phase="aiming",
                                    phase_label="鱼影捕获 · 闭环瞄准",
                                    detail=f"锁定{gold_tag}鱼影 ({int(best_fish.cx)},{int(best_fish.cy)}) 面积 {best_fish.area_px}",
                                    cast_no=casts + 1,
                                    catches=catches,
                                    fish_shadow={
                                        "state": "locked",
                                        "x": int(best_fish.cx),
                                        "y": int(best_fish.cy),
                                        "dist_px": round(float(best_fish.dist_to_player), 1),
                                        "area_px": int(best_fish.area_px),
                                        "is_gold": bool(best_fish.is_gold),
                                        "source": str(best_fish.source),
                                        "retreat_reason": None,
                                        "cooldown_s": 0.0,
                                    },
                                    force=True,
                                )
                                exhausted_recoveries = 0
                                recast_used = False
                                aim_res: AimResult | None = None
                                aim_extra_meta: dict[str, str] = {}
                                loop_outcome: CastReelOutcome | _AimCancelled | _CastLoopStop | _CastTargetLost
                                while True:
                                    if _timed_stop_pending():
                                        loop_outcome = CastDurationReached()
                                        break
                                    if last_catch_at is not None:
                                        post_catch_wait_total += max(
                                            0.0, task_time.monotonic() - last_catch_at
                                        )
                                        post_catch_wait_count += 1
                                        last_catch_at = None
                                    with timed("cast"):
                                        aim_res = aim_and_cast_reticle(
                                            runtime,
                                            adapter,
                                            coastal_vision,
                                            fishing_vision,
                                            mode="strict",
                                            initial_target=best_fish,
                                            ocean_side=ocean_side,
                                            target_quality=target_quality,
                                            tracker=adaptive_tracker,
                                            abort_check=lambda _frame, _ret: stop_ctrl.timed_stop(),
                                            verify_fish_before_release=cast_strategy.verify_fish_before_release,
                                            predictive_lead=cast_strategy.predictive_lead,
                                            direct_first_move=cast_strategy.direct_first_move,
                                        )
                                    if aim_res.status == "stopped" or runtime.stopped:
                                        return False
                                    if aim_res.status == "cancelled" and aim_res.cancel_reason in ("duration_reached", "no_catch_reached"):
                                        loop_outcome = CastDurationReached()
                                        break
                                    if aim_res.status == "cancelled":
                                        loop_outcome = _AimCancelled()
                                    elif aim_res.status == "stamina":
                                        loop_outcome = CastStamina(frame=aim_res.frame)
                                    else:
                                        loop_outcome = self._finish_cast_and_reel(
                                            runtime,
                                            adapter,
                                            fishing_vision,
                                            detector,
                                            food_vision,
                                            bite_timeout=bite_timeout,
                                            reel_timeout=reel_timeout,
                                            record_harvest=record_harvest,
                                            cast_idx=casts + 1,
                                            screenshot_dir=screenshot_dir,
                                            mask_screenshot_uid=mask_screenshot_uid,
                                            drop_xy=aim_res.drop_xy,
                                            tracker=adaptive_tracker,
                                            detect_reticle=(
                                                (lambda img: detect_runtime_reticle(coastal_vision, runtime, img))
                                                if coastal_vision.reticle_ready
                                                else None
                                            ),
                                            duration_expired_fn=_timed_stop_pending,
                                            network_guard=network_guard,
                                        )
                                    if isinstance(loop_outcome, (CastDurationReached, CastNetworkFailed, CastNetworkRecovered)):
                                        break
                                    if isinstance(loop_outcome, CastStamina):
                                        if _timed_stop_pending():
                                            loop_outcome = CastDurationReached()
                                            break
                                        with timed("eat"):
                                            eat_res = try_fallback_eat(
                                                runtime,
                                                food_vision,
                                                loop_outcome.frame if loop_outcome.frame is not None else frame,
                                                auto_eat=auto_eat,
                                                exhausted_recoveries=exhausted_recoveries,
                                                reason="抛竿时检测到角色没有力气",
                                                mode=_COASTAL_MODE_CONFIG,
                                                fishing_vision=fishing_vision,
                                                adapter=adapter,
                                                dialogue_detector=detector,
                                            )
                                        exhausted_recoveries = eat_res.next_recoveries
                                        if isinstance(eat_res, FallbackEatStopped) or runtime.stopped:
                                            return False
                                        if isinstance(eat_res, FallbackEatUnconfirmed):
                                            runtime.log(f"进食后未能确认体力恢复，{_COASTAL_MODE_CONFIG.mode_label}安全停止。")
                                            loop_outcome = _CastLoopStop()
                                            break
                                        if isinstance(eat_res, FallbackEatBlocked):
                                            loop_outcome = _CastLoopStop()
                                            break
                                        if eat_res.eaten > 0:
                                            eats += 1
                                        runtime.log("体力已恢复，原地重新确认刚才的鱼影。", detail=True)
                                        refreshed = reacquire_nearby_fish(runtime, best_fish, retry_candidates)
                                        if refreshed is None:
                                            loop_outcome = _CastTargetLost()
                                            break
                                    else:
                                        if not isinstance(loop_outcome, _AimCancelled):
                                            casts += 1
                                        if isinstance(loop_outcome, CastStopped) or (runtime.stopped and not isinstance(loop_outcome, CastCaught)):
                                            return False
                                        aim_extra_meta = {
                                            "target_quality": target_quality,
                                            "cast_strategy": cast_strategy.key,
                                            "ocean_side": ocean_side,
                                            "ocean_mode": adaptive_tracker.last_ocean_mode,
                                        }
                                        if isinstance(loop_outcome, CastCaught) and (loop_outcome.stopped or runtime.stopped):
                                            break
                                        adapt_note = adaptive_tracker.record_aim_outcome(
                                            aim_res,
                                            candidate=best_fish,
                                            now=task_time.monotonic(),
                                        )
                                        if adapt_note:
                                            runtime.log(adapt_note, detail=True)
                                        if (
                                            recast_used
                                            or not isinstance(loop_outcome, (CastEscaped, CastMiss))
                                            or loop_outcome.frame is None
                                            or _timed_stop_pending()
                                        ):
                                            break
                                        refreshed = reacquire_nearby_fish(
                                            runtime, best_fish, retry_candidates,
                                            first_frame=loop_outcome.frame, search_radius_px=RECAST_SEARCH_RADIUS_PX,
                                        )
                                        if refreshed is None:
                                            break
                                        recast_used = True
                                        bite_tag = "escaped" if isinstance(loop_outcome, CastEscaped) else "miss"
                                        if isinstance(loop_outcome, CastEscaped):
                                            escaped += 1
                                        else:
                                            misses += 1
                                            if isinstance(loop_outcome, CastMiss) and loop_outcome.after_bite:
                                                hooked_lost += 1
                                            else:
                                                empty_casts += 1
                                        _save_cast_progress(stats_tracker)
                                        submit_aim_samples(
                                            sampler,
                                            aim_res,
                                            pre_aim_frame=pre_aim_frame,
                                            target=best_fish,
                                            bite_outcome=bite_tag,
                                            extra_meta=aim_extra_meta,
                                        )
                                        runtime.log(f"第 {casts} 竿收竿后重新找到附近鱼影，原地补抛。", detail=True)
                                    best_fish, pre_aim_frame = refreshed

                                last_bag_check_at = 0.0
                                prev_motion_frame = None
                                place_history.clear()
                                place_warned = False
                                stall_ticks = 0
                                lost_coast_ticks = 0
                                if isinstance(loop_outcome, CastStopped) or (runtime.stopped and not isinstance(loop_outcome, CastCaught)):
                                    return False
                                if isinstance(loop_outcome, CastNetworkFailed):
                                    network_error_reason = loop_outcome.message or "网络断线重连失败"
                                    stop_reason = network_error_reason
                                    break
                                if isinstance(loop_outcome, CastNetworkRecovered):
                                    if not patrol_only and not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                                        return False
                                    pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=6, dy_step=200)
                                    retract_attempts = 0
                                    hidden_hud_miss_streak = 0
                                    hidden_hud_diag_logged = False
                                    _reset_contour_pier_state()
                                    stall_grace_until = task_time.monotonic() + 2.5
                                    continue
                                if isinstance(loop_outcome, CastDurationReached):
                                    # Dispatch either deadline at the top of the patrol loop.
                                    continue
                                if isinstance(loop_outcome, (_CastLoopStop, _CastTargetLost)):
                                    if verify_yaw:
                                        _nav_ctrl.relative_camera(runtime.controller, -verify_yaw, 0)
                                        runtime.sleep(0.08)
                                    if isinstance(loop_outcome, _CastLoopStop):
                                        stop_reason = "体力不足，未能恢复抛竿"
                                        break
                                    runtime.log("进食后附近未找到原鱼影，继续沿岸搜索。", detail=True)
                                    stall_grace_until = task_time.monotonic() + 2.5
                                    continue
                                if aim_res is None:
                                    continue
                                if aim_res.status != "hit_cast":
                                    submit_aim_samples(
                                        sampler,
                                        aim_res,
                                        pre_aim_frame=pre_aim_frame,
                                        target=best_fish,
                                        extra_meta=aim_extra_meta,
                                    )
                                if isinstance(loop_outcome, _AimCancelled):
                                    aim_cancels += 1
                                    cancel_reason_str = str(aim_res.cancel_reason or "timeout")
                                    cancel_reasons[cancel_reason_str] += 1
                                    if verify_yaw:
                                        _nav_ctrl.relative_camera(runtime.controller, -verify_yaw, 0)
                                        runtime.sleep(0.08)
                                    # Resume scanning quickly after transient reticle loss; walk past
                                    # confirmed static misses or unreachable targets before re-attempting.
                                    cd_s = _cancel_fish_cooldown_s(aim_res.cancel_reason)
                                    skip_fish_until = task_time.monotonic() + cd_s
                                    debug_hud.update_fishing(
                                        mode="coastal",
                                        phase="retreating",
                                        phase_label="瞄准取消 · 回退重寻",
                                        detail=f"取消原因: {cancel_reason_str} · 冷却 {cd_s:.1f}s",
                                        clear_timer=True,
                                        fish_shadow={
                                            "state": "retreating",
                                            "retreat_reason": cancel_reason_str,
                                            "cooldown_s": cd_s,
                                        },
                                        force=True,
                                    )
                                    continue

                                if isinstance(loop_outcome, CastCaught):
                                    submit_aim_samples(
                                        sampler,
                                        aim_res,
                                        pre_aim_frame=pre_aim_frame,
                                        target=best_fish,
                                        bite_outcome="caught",
                                        catch_name=loop_outcome.name,
                                        catch_rarity=loop_outcome.rarity,
                                        catch_badge_bgr=loop_outcome.badge_bgr,
                                        extra_meta=aim_extra_meta,
                                    )
                                    catches += 1
                                    last_catch_at = task_time.monotonic()
                                    if record_harvest and loop_outcome.name:
                                        harvest_counts[loop_outcome.name] += 1
                                    stop_ctrl.note_catch()
                                    recovery_used_since_catch = False
                                    if best_fish.is_gold:
                                        gold_catches += 1
                                    stats_tracker.note_catch_rarity(loop_outcome.name, loop_outcome.rarity)
                                    if loop_outcome.is_radiant:
                                        stats_tracker.note_catch_radiant(loop_outcome.name)
                                    if loop_outcome.is_new:
                                        stats_tracker.new_catches += 1
                                    stats_tracker.note_last_catch(
                                        loop_outcome.name,
                                        rarity=loop_outcome.rarity,
                                        is_radiant=loop_outcome.is_radiant,
                                        cast_no=casts,
                                    )
                                elif isinstance(loop_outcome, CastEscaped):
                                    submit_aim_samples(
                                        sampler,
                                        aim_res,
                                        pre_aim_frame=pre_aim_frame,
                                        target=best_fish,
                                        bite_outcome="escaped",
                                        extra_meta=aim_extra_meta,
                                    )
                                    escaped += 1
                                    # Fish swam away: brief cooldown so if it is still nearby we can re-aim quickly.
                                    skip_fish_until = task_time.monotonic() + 0.45
                                else:
                                    submit_aim_samples(
                                        sampler,
                                        aim_res,
                                        pre_aim_frame=pre_aim_frame,
                                        target=best_fish,
                                        bite_outcome="miss",
                                        extra_meta=aim_extra_meta,
                                    )
                                    misses += 1
                                    if isinstance(loop_outcome, CastMiss) and loop_outcome.after_bite:
                                        hooked_lost += 1
                                    else:
                                        empty_casts += 1
                                    skip_fish_until = task_time.monotonic() + 1.8

                                _save_cast_progress(stats_tracker)
                                if isinstance(loop_outcome, CastCaught) and (loop_outcome.stopped or runtime.stopped):
                                    stop_reason = "手动停止"
                                    return False
                                if _timed_stop_pending() or stop_ctrl.catch_reason(catches) is not None:
                                    continue
                                # Restore coastline yaw & top-down pitch after catch animation before resuming patrol.
                                runtime.sleep(0.45)
                                if verify_yaw:
                                    _nav_ctrl.relative_camera(runtime.controller, -verify_yaw, 0)
                                    runtime.sleep(0.08)
                                pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=3, dy_step=160)
                                if (
                                    isinstance(loop_outcome, CastCaught)
                                    and footprints_vision is not None
                                    and not runtime.stopped
                                ):
                                    fp_res = maybe_claim_hud_footprints(
                                        runtime,
                                        runtime.capture(),
                                        footprints_vision,
                                        footprints_state,
                                        adapter=adapter,
                                        now_fn=task_time.monotonic,
                                        account_key=_footprints_account_key(),
                                    )
                                    if fp_res.triggered and not runtime.stopped:
                                        pitch_to_top_down(runtime, adapter, _COASTAL_MODE_CONFIG, steps=3, dy_step=160)
                                        prev_motion_frame = None
                                        last_loop_at = task_time.monotonic()
                                        last_pitch_keep_at = last_loop_at
                                stall_grace_until = task_time.monotonic() + 2.5
                                continue
                    else:
                        grace_limit = _FISH_CONFIRM_MISS_GRACE if always_sprint else 1
                        if always_sprint and now < fish_stop_latch_until:
                            # 0.5s 停止锁存内鱼影漏检也只累计宽限，不恢复 W。
                            fish_miss_grace += 1
                        elif fish_confirm_streak > 0 and fish_miss_grace < grace_limit:
                            fish_miss_grace += 1
                        else:
                            fish_confirm_streak = 0
                            fish_miss_grace = 0
                    if always_sprint and now < fish_stop_latch_until:
                        _stop_walking()
                        prev_motion_frame = None
                        runtime.sleep(0.08)
                        continue

                # 6. Coastline visual-servoing steering (pure pursuit along surf/waterline boundary).
                # Extend deep-ocean mask across attached bright cool-white surf foam for steering
                # only (fish detection still uses the strict deep-water `ocean` mask) so wide sunlit
                # surf bands never steer the player into the invisible water collider.
                steer_ocean = extend_ocean_with_surf(frame, ocean, pier_mask=pier_mask)
                coast = analyze_coastline(
                    frame,
                    ocean_side,
                    desired_offset_px=desired_offset_px,
                    ocean_mask=steer_ocean,
                )
                patrol_adapt_note = adaptive_tracker.record_patrol_tick(
                    now,
                    ocean_ratio=coast.ocean_ratio,
                    had_candidates=bool(raw_fishes) or (now < skip_fish_until),
                )
                if patrol_adapt_note:
                    runtime.log(patrol_adapt_note, detail=True)

                # Periodic actionable diagnostic hint if patrolling for a long stretch without confirming fish.
                if (not patrol_only) and (now - last_fish_seen_at) >= 45.0 and (now - last_no_fish_hint_at) >= 60.0:
                    last_no_fish_hint_at = now
                    quality_label = {
                        "all": "全部鱼影",
                        "gold_priority": "优先金边",
                        "gold_only": "仅钓金边",
                    }.get(target_quality, "全部鱼影")
                    reject_note = (
                        f"，近段二次确认过滤 {rejected_verify_count} 次"
                        if rejected_verify_count > 0
                        else ""
                    )
                    adapt_tag = adaptive_tracker.diagnostic_tag()
                    adapt_suffix = f"，{adapt_tag}" if adapt_tag else ""
                    runtime.log(
                        f"已沿海岸巡逻 {int(now - last_fish_seen_at)}s 暂未确认可抛竿鱼影"
                        f"（当前深海占比 {coast.ocean_ratio * 100:.0f}%，目标策略：{quality_label}{reject_note}{adapt_suffix}）；"
                        "如附近明显有鱼却走过，请确认已关闭 HDR/画面滤镜、将视角滚轮拉远，并确保位于海边沙滩。"
                    )
                    sampler.submit(
                        frame,
                        "lighting_shift",
                        meta={
                            "sub_event": "no_fish_patrol",
                            "frame_kind": "patrol",
                            "no_fish_s": int(now - last_fish_seen_at),
                            "ocean_ratio": round(float(coast.ocean_ratio), 3),
                            "rejected_verify": int(rejected_verify_count),
                            "target_quality": target_quality,
                            "ocean_side": ocean_side,
                        },
                        priority=True,
                    )

                @timed_fn("turn")
                def _do_turnaround(*, _streak_updated: bool = False) -> bool:
                    nonlocal walking, ocean_side, turnarounds, lost_coast_ticks, stall_ticks
                    nonlocal turn_in_place_ticks, turn_in_place_yaw_accum, place_warned, prev_motion_frame, stall_grace_until
                    nonlocal last_turnaround_walk, quick_stall_streak
                    sprint_sync.reset_command()
                    _reset_contour_pier_state()
                    sampler.submit(frame, "turnaround", meta={"frame_kind": "patrol", "ocean_side": ocean_side})
                    # 绕行或平滑掉头失败后可能已耗时数秒，必须抓实时画面检查是否仍在奔跑，绝不复用旧 frame。
                    _brake_live_sprint()
                    walking = False
                    if not _streak_updated:
                        quick_stall_streak = _next_quick_stall_streak(
                            walk_clock.elapsed, last_turnaround_walk, quick_stall_streak
                        )
                        last_turnaround_walk = walk_clock.elapsed
                    debug_hud.update_fishing(
                        mode="coastal",
                        phase="stall_recovery",
                        phase_label="巡逻卡路 · 掉头脱困",
                        detail=f"触发海岸掉头（连续卡路阶数 {quick_stall_streak}，累计掉头 {turnarounds + 1}）",
                        clear_timer=True,
                        patrol={
                            "ocean_side": ocean_side,
                            "sprinting": False,
                            "stall_streak": quick_stall_streak,
                            "stall_ticks": stall_ticks,
                            "recovery": f"硬掉头脱困 (阶数 {quick_stall_streak})",
                        },
                        force=True,
                    )
                    ocean_side = self._turn_around(
                        runtime,
                        adapter,
                        ocean_side,
                        desired_offset_px=desired_offset_px,
                        tracker=adaptive_tracker,
                        recovery_level=quick_stall_streak,
                    )
                    turnarounds += 1
                    lost_coast_ticks = 0
                    stall_ticks = 0
                    turn_in_place_ticks = 0
                    turn_in_place_yaw_accum = 0
                    place_history.clear()
                    place_warned = False
                    prev_motion_frame = None
                    stall_grace_until = task_time.monotonic() + 1.8
                    if not self._last_turnaround_found_coast and not runtime.stopped:
                        debug_hud.update_fishing(
                            mode="coastal",
                            phase="lost_coast",
                            phase_label="丢海重寻海岸",
                            detail="掉头后未见海面，执行 360° 寻海/地图返岸",
                            patrol={"recovery": "360° 寻海/返岸"},
                            force=True,
                        )
                        rec_side, rec_ok = self._reacquire_lost_coast(
                            runtime,
                            adapter,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            tracker=adaptive_tracker,
                            allow_map_return=ever_saw_coast and (auto_recover or not legacy_steering),
                            pier_recovery=_recover_from_pier if auto_recover else None,
                            stop_pending=_timed_stop_pending,
                        )
                        if rec_ok and rec_side is not None:
                            ocean_side = rec_side
                            quick_stall_streak = 0
                            stall_grace_until = task_time.monotonic() + 2.0
                            return True
                        if not stop_reason and _timed_stop_pending():
                            return True  # Let the patrol loop dispatch the timeout.
                        if not runtime.stopped and not stop_reason:
                            sampler.submit(
                                frame,
                                "ocean_not_found",
                                meta={"sub_event": "lost_coast_abort", "frame_kind": "patrol", "ocean_side": ocean_side},
                                priority=True,
                            )
                            _abort_coast_search("掉头后视野内仍未重新发现海面，海岸巡逻安全停止，避免在障碍物处卡住。")
                        return False
                    return True

                @timed_fn("turn")
                def _turn_with_smooth_fallback(
                    *,
                    backoff_s: float = _SMOOTH_TURN_BACKOFF_S,
                    label: str = "海岸尽头障碍",
                ) -> bool:
                    nonlocal walking, ocean_side, turnarounds, lost_coast_ticks, stall_ticks
                    nonlocal turn_in_place_ticks, turn_in_place_yaw_accum, place_warned, prev_motion_frame
                    nonlocal stall_grace_until, last_turnaround_walk, quick_stall_streak
                    _reset_contour_pier_state()
                    if _timed_stop_pending():
                        return True
                    if legacy_steering:
                        return _do_turnaround()
                    _brake_live_sprint()
                    if walking:
                        adapter._up(fwd_b)
                        walking = False
                    turn_in_place_ticks = 0
                    turn_in_place_yaw_accum = 0
                    debug_hud.update_fishing(
                        mode="coastal",
                        phase="stall_recovery",
                        phase_label="巡逻卡路 · 平滑掉头",
                        detail=f"{label} · 倒退并平滑掉头（连续卡路阶数 {quick_stall_streak}）",
                        clear_timer=True,
                        patrol={
                            "ocean_side": ocean_side,
                            "sprinting": False,
                            "stall_streak": quick_stall_streak,
                            "recovery": f"平滑掉头 ({label})",
                        },
                        force=True,
                    )
                    outcome, new_side, next_streak = self._try_smooth_turn_with_streak(
                        runtime,
                        adapter,
                        ocean_side,
                        desired_offset_px=desired_offset_px,
                        walk_time=walk_clock.elapsed,
                        last_turnaround_walk=last_turnaround_walk,
                        quick_stall_streak=quick_stall_streak,
                        tracker=adaptive_tracker,
                        backoff_s=backoff_s,
                        label=label,
                    )
                    if outcome == "stopped" or runtime.stopped:
                        return False
                    quick_stall_streak = next_streak
                    last_turnaround_walk = walk_clock.elapsed
                    if outcome == "smooth_turned":
                        sampler.submit(
                            frame,
                            "turnaround",
                            meta={"sub_event": "smooth_turn", "frame_kind": "patrol", "ocean_side": ocean_side},
                        )
                        ocean_side = new_side
                        turnarounds += 1
                        lost_coast_ticks = 0
                        stall_ticks = 0
                        place_history.clear()
                        place_warned = False
                        prev_motion_frame = None
                        stall_grace_until = task_time.monotonic() + 2.0
                        return True
                    return _do_turnaround(_streak_updated=True)

                # 6.5. Proactive wooden-pier bypass: steer inland around approaching piers before bumping & stalling.
                # Enabled in both legacy and 2D contour modes so raised wooden piers/stairs/posts are bypassed
                # cleanly inland instead of hugging the L-shaped stair corner too tightly.
                pier_state = analyze_pier_obstacle(pier_mask)
                pier_triggers_bypass = isinstance(pier_state, PierDetected) and pier_state.triggers_bypass
                # 弯道快要“提前”拐，不能等 triggers_bypass（16k/32k）到拐角才触发。
                # 逆时针时码头更容易贴到桥面才发现，这里统一用更早的 6k 前瞻。
                coast_arc_early = (
                    isinstance(pier_state, PierDetected)
                    and pier_state.total_px >= 6000
                    and pier_state.ahead_px >= 6000
                )
                if coast_arc_pier_mode:
                    if pier_triggers_bypass or coast_arc_early:
                        pier_seen_ticks += 1
                        if pier_seen_ticks >= 2 and now >= pier_bypass_cooldown_until:
                            pier_seen_ticks = 0
                            runtime.log(
                                f"弯道快才是真的快：提前检测到码头（前方 {pier_state.ahead_px // 1000}k），开始大弧线。",
                                detail=True,
                            )
                            bypass_ok = _coast_arc_pier_bypass(frame, now)
                            if bypass_ok:
                                pier_bypasses += 1
                                pier_bypass_cooldown_until = now + 8.0
                            else:
                                # 遇鱼/停止中断不锁 8s 冷却，下一帧还能重新判断。
                                pier_bypass_cooldown_until = now
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + 1.5
                            continue
                    else:
                        pier_seen_ticks = 0
                if pier_shuttle_test and not pier_triggers_bypass:
                    if shuttle_turn_at_walk is not None and walk_clock.elapsed >= shuttle_turn_at_walk:
                        shuttle_turn_at_walk = None
                        _sync_sprint(frame, now, want=False)
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        # Intentional test shuttle turnaround is not a repeated dead-end stall.
                        last_turnaround_walk = -999.0
                        quick_stall_streak = 0
                        runtime.log("已驶离木码头一段距离，自动平滑掉头折返准备下一轮绕码头测试……")
                        if not _turn_with_smooth_fallback(
                            backoff_s=0.0,
                            label="往返测试折返点",
                        ):
                            break
                        pier_bypass_cooldown_until = 0.0
                        quick_stall_streak = 0
                        continue
                    if (
                        not shuttle_initial_flip_done
                        and not contour_pier_active
                        and (pier_bypasses + pier_shuttle_blocked) == 0
                        and shuttle_turn_at_walk is None
                        and walk_clock.elapsed >= 12.0
                    ):
                        shuttle_initial_flip_done = True
                        _sync_sprint(frame, now, want=False)
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        last_turnaround_walk = -999.0
                        quick_stall_streak = 0
                        runtime.log("开局 12s 内未遇到木码头，自动掉头沿反方向寻找木码头……")
                        if not _turn_with_smooth_fallback(
                            backoff_s=0.0,
                            label="开局寻码头折返",
                        ):
                            break
                        pier_bypass_cooldown_until = 0.0
                        quick_stall_streak = 0
                        continue
                has_visible_pier = isinstance(pier_state, PierDetected)
                effective_pier_mask = pier_mask if has_visible_pier else None
                effective_has_pier = has_visible_pier
                if unified_pier_contour and not coast_arc_pier_mode:
                    # 统一 2D 绿线贴边绕码头：把整体外扩后的木码头直接并入海岸等高线，保持与海岸一致的走线与转视角。
                    # 仅在脚底紧邻区域（±50px）真正大面积踩上木板时才触发退桥，避免用宽幅 near_feet_px（±166px）在安全贴边时误判。
                    feet_on_pier_ratio = (
                        float(np.mean(pier_mask[390:460, 590:690] > 0))
                        if (pier_mask is not None and pier_mask.shape[0] >= 460 and pier_mask.shape[1] >= 690)
                        else 0.0
                    )
                    if feet_on_pier_ratio >= 0.55:
                        _sync_sprint(frame, now, want=False, reason="pier")
                        sprint_hold_until = max(sprint_hold_until, now + _SPRINT_PIER_HOLD_S)
                        _stop_walking()
                        pier_deck_backoff_streak += 1
                        if pier_deck_backoff_streak >= 3:
                            runtime.log(
                                f"连续 {pier_deck_backoff_streak} 次脚底仍位于码头桥面（占比 {feet_on_pier_ratio * 100:.0f}%），"
                                "改由安全掉头脱困。",
                                detail=True,
                            )
                            if not _turn_with_smooth_fallback(label="码头桥面脱困"):
                                break
                            continue
                        runtime.log(
                            f"检测到脚底已踩上码头桥面（脚下木板占比 {feet_on_pier_ratio * 100:.0f}%，"
                            f"第 {pier_deck_backoff_streak}/2 次），先直退下桥再继续沿绿线绕行。",
                            detail=True,
                        )
                        back_b = adapter.bindings.get("backward")
                        t_b0 = task_time.monotonic()
                        adapter._down(back_b)
                        try:
                            while not runtime.stopped and (task_time.monotonic() - t_b0) < 1.2:
                                runtime.sleep(0.12)
                                if runtime.stopped:
                                    break
                                _, pr_b = segment_coastal_scene(runtime.capture(), tracker=adaptive_tracker)
                                if (
                                    pr_b is None
                                    or pr_b.shape[0] < 460
                                    or pr_b.shape[1] < 690
                                    or float(np.mean(pr_b[390:460, 590:690] > 0)) < 0.20
                                ):
                                    break
                        finally:
                            _safe_release_binding(adapter, back_b)
                        if runtime.stopped:
                            return False
                        prev_motion_frame = None
                        stall_grace_until = task_time.monotonic() + 1.2
                        continue
                    pier_deck_backoff_streak = 0
                    if (
                        (not contour_pier_active)
                        and isinstance(pier_state, PierDetected)
                        and pier_state.triggers_bypass
                        and now >= pier_bypass_cooldown_until
                    ):
                        pier_seen_ticks += 1
                        if pier_seen_ticks >= 2:
                            pier_seen_ticks = 0
                            contour_pier_active = True
                            contour_pier_started_at = now
                            contour_pier_seen_beside = False
                            sprint_hold_until = max(sprint_hold_until, now + _SPRINT_PIER_HOLD_S)
                            runtime.log(
                                f"检测到前方木码头（前方像素 {pier_state.ahead_px // 1000}k），沿整体外扩 2D 绿线贴边转视角绕行。",
                                detail=True,
                            )
                    elif not pier_triggers_bypass:
                        pier_seen_ticks = 0
                    if contour_pier_active and isinstance(pier_state, PierDetected) and pier_state.pier_bottom_y >= 260.0:
                        contour_pier_seen_beside = True
                    # 2 帧短时防闪烁保持：仅在主动绕码头期间生效，防止极端光照下偶发漏帧导致丢海误转或切角蹭上台阶。
                    if has_visible_pier and pier_mask is not None:
                        last_pier_mask = pier_mask
                        pier_mask_hold_ticks = 2
                    elif contour_pier_active and pier_mask_hold_ticks > 0 and last_pier_mask is not None:
                        pier_mask_hold_ticks -= 1
                        effective_pier_mask = last_pier_mask
                        effective_has_pier = True
                elif (
                    not coast_arc_pier_mode
                    and isinstance(pier_state, PierDetected)
                    and pier_state.triggers_bypass
                    and now >= pier_bypass_cooldown_until
                ):
                    _sync_sprint(frame, now, want=False, reason="pier")
                    sprint_hold_until = max(sprint_hold_until, now + _SPRINT_PIER_HOLD_S)
                    pier_seen_ticks += 1
                    if pier_seen_ticks >= 2:
                        pier_seen_ticks = 0
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        runtime.log(
                            f"检测到前方木码头（前方像素 {pier_state.ahead_px // 1000}k），主动向内陆绕行避让。",
                            detail=True,
                        )
                        debug_hud.update_fishing(
                            mode="coastal",
                            phase="pier_bypass",
                            phase_label="木码头避让绕行",
                            detail=f"前方木码头 ({pier_state.ahead_px // 1000}k px)，主动向内陆绕行",
                            clear_timer=True,
                            patrol={"ocean_side": ocean_side, "sprinting": False, "recovery": "木码头内陆绕行"},
                            force=True,
                        )
                        with timed("pier"):
                            bypassed = self._bypass_pier_obstacle(
                                runtime,
                                adapter,
                                ocean_side,
                                desired_offset_px=desired_offset_px,
                                tracker=adaptive_tracker,
                                near_feet_px=pier_state.near_feet_px,
                                init_frame=frame,
                                init_ocean=ocean,
                            )
                        if runtime.stopped:
                            return False
                        if not pier_shuttle_test:
                            sampler.submit(
                                frame,
                                "turnaround",
                                meta={
                                    "sub_event": "pier_bypass_ok" if bypassed else "pier_bypass_blocked",
                                    "frame_kind": "patrol",
                                    "ocean_side": ocean_side,
                                    "pier_ahead_px": int(pier_state.ahead_px),
                                    "pier_near_px": int(pier_state.near_feet_px),
                                },
                                priority=True,
                            )
                        pier_bypass_cooldown_until = task_time.monotonic() + (4.0 if pier_shuttle_test else 10.0)
                        if bypassed:
                            pier_bypasses += 1
                            stall_ticks = 0
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            turn_in_place_yaw_accum = 0
                            place_history.clear()
                            place_warned = False
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + 2.2
                            if pier_shuttle_test:
                                mode_tag = self._last_pier_bypass_mode
                                if mode_tag == "3dof":
                                    pier_shuttle_3dof += 1
                                    mode_cn = "3-DOF 闭环"
                                elif mode_tag == "3dof_lost_fallback":
                                    pier_shuttle_fallback += 1
                                    mode_cn = "3-DOF 中途切兜底"
                                else:
                                    pier_shuttle_fallback += 1
                                    mode_cn = "普通兜底"
                                side_cn = "左侧" if ocean_side == "left" else "右侧"
                                round_no = pier_bypasses + pier_shuttle_blocked
                                shuttle_turn_at_walk = walk_clock.elapsed + shuttle_post_pass_s
                                runtime.log(
                                    f"第 {round_no} 轮绕码头成功（{mode_cn}，海面位于{side_cn}），"
                                    f"续行 {shuttle_post_pass_s:.1f}s 后自动掉头折返。"
                                )
                            else:
                                runtime.log("已绕过前方码头并回到海岸线，继续同向巡逻。", detail=True)
                            continue
                        if pier_shuttle_test:
                            pier_shuttle_blocked += 1
                            side_cn = "左侧" if ocean_side == "left" else "右侧"
                            round_no = pier_bypasses + pier_shuttle_blocked
                            shuttle_turn_at_walk = walk_clock.elapsed + shuttle_post_pass_s
                            runtime.log(
                                f"第 {round_no} 轮绕码头受阻（海面位于{side_cn}），先安全掉头并续行 {shuttle_post_pass_s:.1f}s 后再次折返测试。"
                            )
                        else:
                            runtime.log("码头内陆绕行受阻，回退为安全掉头。", detail=True)
                        if not _do_turnaround():
                            break
                        continue
                else:
                    pier_seen_ticks = 0

                contour_offset_px = max(55.0, desired_offset_px) + (
                    65.0 if now < contour_bump_boost_until else 0.0
                )
                # 码头提前大拐弯只用于全程疾跑；默认模式保持原来的 52/135/280 参数。
                pier_arc_active = (
                    always_sprint
                    and unified_pier_contour
                    and not coast_arc_pier_mode
                    and (effective_has_pier or contour_pier_active)
                )
                if pier_arc_active:
                    # 检测到码头就立即把巡逻轨整体往内陆推，不等贴到绿线才开始拐。
                    pier_arc_speed_scale = _PIER_SPRINT_ARC_SCALE
                    contour_offset_px += _PIER_ARC_OFFSET_PX * pier_arc_speed_scale
                else:
                    pier_arc_speed_scale = 1.0
                pier_arc_pad_px = (
                    _PIER_ARC_PAD_PX * pier_arc_speed_scale
                    if pier_arc_active
                    else (52.0 if unified_pier_contour else 16.0)
                )
                # 凸起越大（last seaward preview 越大），前瞻越短、越晚拐。
                if always_sprint and last_preview_seaward:
                    convex_excess = max(
                        0.0,
                        abs(last_preview_seaward_bearing) - _CONVEX_LOOKAHEAD_START_DEG,
                    )
                    convex_lookahead_px = max(
                        _CONVEX_LOOKAHEAD_MIN_PX,
                        _CONVEX_LOOKAHEAD_PX
                        - _CONVEX_LOOKAHEAD_DROP_PER_DEG * convex_excess,
                    )
                else:
                    convex_lookahead_px = 165.0
                pier_arc_lookahead_px = (
                    _PIER_ARC_LOOKAHEAD_PX * pier_arc_speed_scale
                    if pier_arc_active
                    else (
                        135.0
                        if (unified_pier_contour and effective_has_pier)
                        else convex_lookahead_px
                    )
                )
                pier_arc_preview_px = (
                    _PIER_ARC_PREVIEW_PX * pier_arc_speed_scale
                    if pier_arc_active
                    else 280.0
                )
                contour_plan = (
                    plan_coastal_contour_2d(
                        steer_ocean,
                        ocean_side,
                        pier_mask=effective_pier_mask if unified_pier_contour else pier_mask,
                        desired_offset_px=contour_offset_px,
                        pier_extra_pad_px=pier_arc_pad_px,
                        allow_pier_only=unified_pier_contour,
                        lookahead_px=pier_arc_lookahead_px,
                        preview_px=pier_arc_preview_px,
                    )
                    if (
                        use_contour_2d
                        and (coast.ocean_ratio >= 0.03 or (unified_pier_contour and effective_has_pier))
                    )
                    else None
                )
                if unified_pier_contour and contour_pier_active:
                    pier_cleared_now = (not _is_pier_in_side_front(pier_state)) and (
                        (not effective_has_pier)
                        or (isinstance(pier_state, PierDetected) and pier_state.pier_top_y >= 430.0)
                    )
                    back_on_shore_now = (
                        coast.ocean_ratio >= 0.14
                        and contour_plan is not None
                        and abs(contour_plan.bearing_deg) <= 45.0
                    )
                    if (
                        pier_cleared_now
                        and back_on_shore_now
                        and (now - contour_pier_started_at) >= 1.5
                        and (contour_pier_seen_beside or not effective_has_pier)
                    ):
                        dur = now - contour_pier_started_at
                        _reset_contour_pier_state()
                        pier_bypasses += 1
                        pier_bypass_cooldown_until = now + (4.0 if pier_shuttle_test else 10.0)
                        if pier_shuttle_test:
                            pier_shuttle_3dof += 1
                            side_cn = "左侧" if ocean_side == "left" else "右侧"
                            round_no = pier_bypasses + pier_shuttle_blocked
                            shuttle_turn_at_walk = walk_clock.elapsed + shuttle_post_pass_s
                            runtime.log(
                                f"第 {round_no} 轮绕码头成功（贴边绿线转视角，海面位于{side_cn}，耗时 {dur:.1f}s），"
                                f"续行 {shuttle_post_pass_s:.1f}s 后自动掉头折返。"
                            )
                        else:
                            runtime.log(
                                f"已沿贴边绿线绕过木码头并回到海岸线（耗时 {dur:.1f}s），继续同向巡逻。",
                                detail=True,
                            )
                steer_signal: Contour2DPlan | float | None = (
                    contour_plan if use_contour_2d else coast.steer_err_x
                )
                if (
                    coast.ocean_ratio < 0.03 and not (unified_pier_contour and effective_has_pier)
                ) or steer_signal is None:
                    _sync_sprint(frame, now, want=False)
                    if walking:
                        adapter._up(fwd_b)
                        walking = False
                    if turn_in_place_ticks >= 3 and lost_coast_ticks == 0:
                        # Already rotated ~60-80 deg seaward at a sharp corner; take at most one
                        # more gentle seaward turn before probing so we stay near ~85-90 deg.
                        lost_coast_ticks = 4
                        turn_in_place_ticks = 0
                        turn_in_place_yaw_accum = 0
                    else:
                        lost_coast_ticks += 1
                    # Wide-beach horizon return: if patrol-band ocean disappeared while clear ocean
                    # still sits directly ahead at the top of the screen, walk straight toward it
                    # first instead of yawing ~80 deg away and losing sight of the waterline.
                    if (not legacy_steering) and lost_coast_ticks == 1 and _ahead_horizon_ocean_ratio(steer_ocean) >= 0.08:
                        horizon_res = self._walk_guarded(
                            runtime,
                            adapter,
                            ("forward",),
                            2.2,
                            ocean_side=ocean_side,
                            tracker=adaptive_tracker,
                            stop_on_ocean=True,
                            stop_on_front_ocean=True,
                        )
                        if runtime.stopped:
                            return False
                        if horizon_res == "ocean":
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            turn_in_place_yaw_accum = 0
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + 1.4
                            if not use_contour_2d:
                                align_inland_dx = 320 if ocean_side == "left" else -320
                                _nav_ctrl.relative_camera(runtime.controller, align_inland_dx, 0)
                                runtime.sleep(0.08)
                            runtime.log("检测到前方远处海面，已直行贴回海岸线继续巡逻。", detail=True)
                            continue
                    # Rotate up to ~80-85 deg (4 ticks x 165px; 90 deg ~= 720px) toward the
                    # expected ocean side BEFORE walking forward so 90-deg outward corners swing
                    # the coastline right back into view without walking diagonally into shallow
                    # inland shoals, and only probe seaward if open water is still out of sight.
                    if lost_coast_ticks == 5:
                        probe_res = self._walk_guarded(
                            runtime,
                            adapter,
                            ("forward",),
                            2.0,
                            ocean_side=ocean_side,
                            tracker=adaptive_tracker,
                            stop_on_ocean=True,
                        )
                        if runtime.stopped:
                            return False
                        if probe_res == "ocean":
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            turn_in_place_yaw_accum = 0
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + 1.4
                            align_inland_dx = 160 if ocean_side == "left" else -160
                            _nav_ctrl.relative_camera(runtime.controller, align_inland_dx, 0)
                            runtime.sleep(0.08)
                            continue
                        if probe_res == "stalled":
                            # Blocked by an inland boulder/cliff while probing seaward -> recover now.
                            lost_coast_ticks = 7
                    if lost_coast_ticks >= 7:
                        lost_coast_ticks = 0
                        runtime.log("视野内暂未看到深海，正在原地环顾并尝试绕障返回海岸线……", detail=True)
                        debug_hud.update_fishing(
                            mode="coastal",
                            phase="lost_coast",
                            phase_label="丢海重寻海岸",
                            detail="连续 7 帧未见海面，原地 360° 环顾寻岸",
                            patrol={"ocean_ratio": round(float(coast.ocean_ratio), 3), "recovery": "360° 寻海重寻"},
                            force=True,
                        )
                        rec_side, rec_ok = self._reacquire_lost_coast(
                            runtime,
                            adapter,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            tracker=adaptive_tracker,
                            allow_map_return=ever_saw_coast and (auto_recover or not legacy_steering),
                            pier_recovery=_recover_from_pier if auto_recover else None,
                            stop_pending=_timed_stop_pending,
                        )
                        if runtime.stopped:
                            return False
                        if rec_ok and rec_side is not None:
                            ocean_side = rec_side
                            prev_motion_frame = None
                            place_history.clear()
                            place_warned = False
                            stall_ticks = 0
                            quick_stall_streak = 0
                            _reset_contour_pier_state()
                            stall_grace_until = task_time.monotonic() + 2.0
                            runtime.log(
                                f"已重新找到海岸线（海面位于{'左侧' if ocean_side == 'left' else '右侧'}），继续巡逻。",
                                detail=True,
                            )
                            continue
                        if stop_reason:
                            break
                        if _timed_stop_pending():
                            continue
                        sampler.submit(
                            frame,
                            "ocean_not_found",
                            meta={"sub_event": "lost_coast_abort", "frame_kind": "patrol", "ocean_side": ocean_side},
                            priority=True,
                        )
                        _abort_coast_search("已偏离海岸较远且周围未重新发现海面，海岸巡逻安全停止，避免在障碍物处卡住。")
                        break
                    # Gently yaw in place toward the expected ocean side to re-acquire shoreline.
                    debug_hud.update_fishing(
                        mode="coastal",
                        phase="lost_coast",
                        phase_label="偏离海岸 · 转向寻海",
                        detail=f"海面占比 {coast.ocean_ratio * 100:.1f}% · 转向寻海 ({lost_coast_ticks}/7)",
                        patrol={
                            "ocean_side": ocean_side,
                            "ocean_ratio": round(float(coast.ocean_ratio), 3),
                            "sprinting": False,
                            "recovery": f"偏离寻岸 ({lost_coast_ticks}/7)",
                        },
                    )
                    search_dx = -165 if ocean_side == "left" else 165
                    _nav_ctrl.relative_camera(runtime.controller, search_dx, 0, humanize=False)
                    runtime.sleep(0.10)
                    continue
                lost_coast_ticks = 0
                ever_saw_coast = True

                ahead_corridor_ratio = _ahead_corridor_water_ratio(steer_ocean)
                preview_b = 0.0
                preview_lead = 0.0
                preview_seaward = False
                convex_deadband = 0.0
                if isinstance(steer_signal, Contour2DPlan):
                    inland_sign = 1.0 if ocean_side == "left" else -1.0
                    pier_zone = (
                        contour_pier_active
                        or effective_has_pier
                        or pier_seen_ticks > 0
                    )
                    # 码头期间不要叠加向海偏置/离轨收敛，否则会把 2D 绿线往码头里推。
                    patrol_bias = 0.0
                    if always_sprint and not pier_zone:
                        patrol_bias = -inland_sign * _PATROL_SEAWARD_BIAS_DEG
                    err_x = float(steer_signal.bearing_deg) + patrol_bias
                    # 提前拐：preview 是 340px 外的弯道偏角，与当前转向同向时提前给转角。
                    # 凹进去的湾允许提前量；凸起的岬角/向海弯不给提前量，改用短前瞻延迟转弯。
                    preview_b = float(steer_signal.preview_bearing_deg)
                    preview_seaward = (ocean_side == "left" and preview_b < 0.0) or (
                        ocean_side == "right" and preview_b > 0.0
                    )
                    convex_deadband = min(
                        _CONVEX_DEADBAND_MAX_DEG,
                        _CONVEX_DEADBAND_DEG
                        + _CONVEX_DEADBAND_GAIN * max(0.0, abs(preview_b) - 20.0),
                    )
                    if always_sprint and preview_seaward and abs(err_x) <= convex_deadband:
                        # 凸起/向海弯：凸起越大死区越大，小角度先压成 0，延迟进入转向。
                        err_x = 0.0
                    if always_sprint and not pier_zone:
                        lane_dist = float(steer_signal.dist_to_lane_px)
                        if (
                            lane_dist > _LANE_RETURN_DIST_PX
                            and lane_dist > last_lane_dist + 1.0
                        ):
                            # 正在被凸角推离巡逻轨道：额外向海加角，尽快收敛回海岸线。
                            return_bias = min(
                                _LANE_RETURN_MAX_BIAS_DEG,
                                (lane_dist - _LANE_RETURN_DIST_PX) * _LANE_RETURN_GAIN,
                            )
                            err_x += -inland_sign * return_bias
                        last_lane_dist = lane_dist
                    if always_sprint and not pier_zone:
                        # 预测 2 帧后的切线：用远处 preview 偏角向当前航向插值，
                        # 在到拐角前就开始给鼠标转角，而不是贴着拐角才转。
                        err_x += (preview_b - err_x) * _TWO_FRAME_TANGENT_MIX
                    if always_sprint and (
                        preview_b * err_x > 0.0 or abs(err_x) < 0.5
                    ) and abs(preview_b) > abs(err_x):
                        lead = min(
                            _CORNER_PREVIEW_LEAD_MAX_DEG,
                            _CORNER_PREVIEW_LEAD_GAIN * (abs(preview_b) - abs(err_x)),
                        )
                        if preview_seaward:
                            # 凸起/岬角：提前量会把角色提前顶向凸起/空气墙，这里不给。
                            lead = 0.0
                        if abs(preview_b) > _CORNER_PREVIEW_LEAD_PREVIEW_MAX_DEG:
                            # preview 过大 = 凸起/尖峰/急弯，交给常规转向或连续拐弯。
                            lead = 0.0
                        lead = min(
                            lead,
                            _CORNER_PREVIEW_LEAD_BASE_DEG
                            + _CORNER_PREVIEW_LEAD_BEARING_GAIN * abs(err_x),
                        )
                        lane_off = float(steer_signal.dist_to_lane_px)
                        if lane_off > _CORNER_PREVIEW_LEAD_OFFLANE_PX:
                            lead *= max(
                                _CORNER_PREVIEW_LEAD_OFFLANE_FADE,
                                1.0 - (lane_off - _CORNER_PREVIEW_LEAD_OFFLANE_PX) / 200.0,
                            )
                        # 单帧平滑：一次 preview 尖峰只给一半，下一帧再补。
                        preview_lead = 0.5 * lead + 0.5 * last_preview_lead
                        if abs(err_x) <= 55.0:
                            preview_lead = min(preview_lead, max(0.0, 54.0 - abs(err_x)))
                        err_x += math.copysign(preview_lead, preview_b)
                        last_preview_lead = preview_lead
                    else:
                        last_preview_lead = 0.0
                    last_preview_seaward = preview_seaward
                    last_preview_seaward_bearing = preview_b if preview_seaward else 0.0
                    need_pivot, turning_seaward, steer_dx = _contour_2d_steer_step(
                        ocean_side,
                        err_x,
                        last_err_x,
                    )
                elif legacy_steering:
                    last_preview_lead = 0.0
                    last_preview_seaward = False
                    last_preview_seaward_bearing = 0.0
                    err_x = steer_signal
                    if coast.front_ocean_ratio >= 0.68:
                        inland_sign = 1.0 if ocean_side == "left" else -1.0
                        if err_x * inland_sign < 145.0:
                            err_x = inland_sign * max(abs(err_x), 165.0)
                    need_pivot = abs(err_x) > 215.0
                    turning_seaward = (
                        (ocean_side == "left" and err_x < -215.0)
                        or (ocean_side == "right" and err_x > 215.0)
                    )
                    if need_pivot:
                        steer_dx = int(max(-260, min(260, round(err_x * 0.50))))
                    elif abs(err_x) > 38.0:
                        gain = 0.20 if (last_err_x * err_x < 0 and abs(last_err_x) < 180.0) else 0.28
                        dx_cand = int(max(-145, min(145, round(err_x * gain))))
                        steer_dx = dx_cand if abs(dx_cand) >= 12 else 0
                    else:
                        steer_dx = 0
                else:
                    last_preview_lead = 0.0
                    last_preview_seaward = False
                    last_preview_seaward_bearing = 0.0
                    err_x = _apply_concave_bay_steering(
                        ocean_side,
                        steer_signal,
                        front_ocean_ratio=coast.front_ocean_ratio,
                        ahead_x=coast.ahead_x,
                        side_x=coast.side_x,
                        ahead_corridor_ratio=ahead_corridor_ratio,
                    )
                    need_pivot, turning_seaward, steer_dx = _patrol_steer_step(ocean_side, err_x, last_err_x)
                if (
                    always_sprint
                    and fish_target_x is not None
                    and isinstance(steer_signal, Contour2DPlan)
                    and not (pier_seen_ticks > 0 or contour_pier_active)
                ):
                    # 鱼到海岸线垂足优先：把镜头/走位朝垂足方向压，先跑到这个点位。
                    # 只在 2D 等高线分支使用像素偏差，避免把角度量传给旧巡逻转向。
                    fish_dx = float(fish_target_x) - float(PLAYER_SCREEN_CENTER[0])
                    fish_err = max(-55.0, min(55.0, fish_dx * 0.25))
                    if abs(fish_err) >= 12.0:
                        err_x = fish_err
                        need_pivot, turning_seaward, steer_dx = _contour_2d_steer_step(
                            ocean_side, err_x, last_err_x
                        )
                if now - last_corner_continuous_at > 1.0:
                    # 已回到正常直行/巡逻：清掉上一处弯道的连续计数，避免跨弯累计。
                    corner_continuous_ticks = 0
                    strafe_stall_ticks = 0
                if need_pivot:
                    straight_patrol_ticks = 0
                    # 全程奔跑：非向海、前方不是深水/窄走廊的常规拐角，不再“停车原地转”，
                    # 改为 W+转向侧移的连续拐弯；转弯期间保持冲刺，避免每个弯都停一下再重开。
                    # 向海弯只要前方水少，也允许连续拐，减少“贴着水边的小弯”停车。
                    corner_seaward_ok = (not turning_seaward) or (
                        coast.front_ocean_ratio < 0.22 and ahead_corridor_ratio < 0.28
                    )
                    continuous_corner = (
                        always_sprint
                        and corner_seaward_ok
                        and coast.front_ocean_ratio < 0.30
                        and ahead_corridor_ratio < 0.35
                        and stall_ticks < 2
                        and corner_continuous_ticks < _CORNER_CONTINUOUS_MAX_TICKS
                    )
                    if continuous_corner:
                        if not walking:
                            # 上一次急弯可能刚松过 W；这里重新压 W，避免“停了就再也进不了连续拐弯”。
                            adapter._down(fwd_b)
                            walking = True
                            stall_ticks = 0
                        corner_continuous_ticks += 1
                        last_corner_continuous_at = now
                        strafe_stall_ticks = 0
                        # 只按住 W+Shift，转向全部交给鼠标镜头，不再叠加 A/D 键。
                        _nav_ctrl.relative_camera(runtime.controller, steer_dx, 0, humanize=False)
                        last_err_x = err_x
                        runtime.sleep(0.10)
                        turn_in_place_ticks = 0
                        turn_in_place_yaw_accum = 0
                        prev_motion_frame = None
                        continue
                    # 90° 死角：改成 45° 斜移——保留 W，同时按横移键，视角只转一半，
                    # 走出“前进+侧移”的对角线，而不是完全松 W 做 90° 纯侧滑。
                    strafe_corner = (
                        always_sprint
                        and stall_ticks < 2
                        and strafe_stall_ticks < 3
                        and coast.front_ocean_ratio >= 0.05
                        and ahead_corridor_ratio >= 0.02
                        and corner_continuous_ticks < _CORNER_CONTINUOUS_MAX_TICKS
                    )
                    if strafe_corner:
                        if not walking:
                            adapter._down(fwd_b)
                            walking = True
                        corner_continuous_ticks += 1
                        # 不再按 A/D 斜移，W 保持，鼠标镜头直接转向。
                        _nav_ctrl.relative_camera(runtime.controller, steer_dx, 0, humanize=False)
                        last_err_x = err_x
                        runtime.sleep(0.10)
                        turn_in_place_ticks = 0
                        turn_in_place_yaw_accum = 0
                        if prev_motion_frame is not None:
                            mot = coastal_scene_motion(
                                prev_motion_frame, frame, ocean_side=ocean_side, ocean_mask=ocean
                            )
                            if mot < 1.8:
                                strafe_stall_ticks += 1
                            else:
                                strafe_stall_ticks = 0
                        prev_motion_frame = frame
                        last_corner_continuous_at = now
                        continue
                    runtime.log(
                        f"拐角回退停车：向海={turning_seaward} 向海可拐={corner_seaward_ok} "
                        f"front={coast.front_ocean_ratio:.2f} 走廊={ahead_corridor_ratio:.2f} "
                        f"stall={stall_ticks} 连续tick={corner_continuous_ticks} "
                        f"保持中={now < sprint_hold_until} walking={walking} "
                        f"码头={pier_seen_ticks > 0 or contour_pier_active} "
                        f"bearing={err_x:.1f} preview={preview_b:.1f} lead={preview_lead:.1f} "
                        f"preview_seaward={preview_seaward} look={pier_arc_lookahead_px:.0f} "
                        f"deadband={convex_deadband:.1f} "
                        f"dist_lane="
                        f"{float(steer_signal.dist_to_lane_px) if isinstance(steer_signal, Contour2DPlan) else 0.0:.0f}",
                        detail=True,
                    )
                    corner_continuous_ticks = 0
                    strafe_stall_ticks = 0
                    if always_sprint:
                        # 急弯也不松 W/Shift：保持前进，只用鼠标镜头把朝向掰过来。
                        if not walking:
                            adapter._down(fwd_b)
                            walking = True
                    else:
                        # 默认/旧版规则保持原逻辑：急弯退疾跑并停步原地转向。
                        _sync_sprint(frame, now, want=False, reason="corner")
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                    dx = steer_dx
                    _nav_ctrl.relative_camera(runtime.controller, dx, 0, humanize=False)
                    last_err_x = err_x
                    prev_motion_frame = None
                    turn_in_place_ticks += 1
                    turn_in_place_yaw_accum += dx
                    if (
                        turn_in_place_ticks == 5
                        and turning_seaward
                        and coast.ocean_ratio >= 0.03
                        and coast.front_ocean_ratio < 0.25
                        and not (unified_pier_contour and effective_has_pier)
                    ):
                        step_res = self._walk_guarded(
                            runtime,
                            adapter,
                            ("forward",),
                            1.25,
                            ocean_side=ocean_side,
                            tracker=adaptive_tracker,
                            stop_on_front_ocean=True,
                        )
                        # _walk_guarded 的 finally 会松 W；同步 walking，避免主循环误以为仍按着。
                        walking = False
                        if runtime.stopped:
                            return False
                        if step_res == "ocean":
                            turn_in_place_ticks = 0
                            turn_in_place_yaw_accum = 0
                            prev_motion_frame = None
                        elif step_res == "stalled":
                            # Turned seaward into an unwalkable concave water cove or shore rock:
                            # unwind back to the pre-turn coastline heading and try inland contour bypass.
                            nudge_stages, nudge_min_ocean = _select_inland_nudge_budget(
                                use_contour_2d=use_contour_2d,
                                quick_stall_streak=quick_stall_streak,
                                ocean_ratio=coast.ocean_ratio,
                                walk_time=walk_clock.elapsed,
                                last_inland_nudge_walk=last_inland_nudge_walk,
                                ahead_corridor_ratio=ahead_corridor_ratio,
                                player_ocean_dist_px=(
                                    contour_plan.player_ocean_dist_px if contour_plan is not None else None
                                ),
                            )
                            if (not legacy_v0117) and nudge_stages > 0:
                                self._unwind_yaw(runtime, turn_in_place_yaw_accum)
                                turn_in_place_ticks = 0
                                turn_in_place_yaw_accum = 0
                                if runtime.stopped:
                                    return False
                                last_inland_nudge_walk = walk_clock.elapsed
                                bypass_stage = self._try_inland_edge_nudge(
                                    runtime,
                                    adapter,
                                    ocean_side,
                                    desired_offset_px=desired_offset_px,
                                    tracker=adaptive_tracker,
                                    max_stages=nudge_stages,
                                    min_ocean_ratio=nudge_min_ocean,
                                )
                                if runtime.stopped:
                                    return False
                                if bypass_stage:
                                    stall_ticks = 0
                                    lost_coast_ticks = 0
                                    turn_in_place_ticks = 0
                                    turn_in_place_yaw_accum = 0
                                    place_history.clear()
                                    place_warned = False
                                    prev_motion_frame = None
                                    stall_grace_until = task_time.monotonic() + 1.8
                                    runtime.log(
                                        f"向海探路遇内凹浅湾或障碍受阻，已回正并沿内陆分层绕行（第 {bypass_stage} 阶）越过继续巡逻。",
                                        detail=True,
                                    )
                                    continue
                            if not _turn_with_smooth_fallback(label="内凹湾或礁石"):
                                break
                        continue
                    if turn_in_place_ticks >= 10:
                        if not _turn_with_smooth_fallback(label="急弯死角"):
                            break
                        continue
                    runtime.sleep(0.10)
                    continue
                turn_in_place_ticks = 0
                turn_in_place_yaw_accum = 0

                if steer_dx != 0:
                    _nav_ctrl.relative_camera(runtime.controller, steer_dx, 0, humanize=False)
                last_err_x = err_x

                # 7. Hold forward key to patrol along the shoreline & sync no-stamina auto-sprint.
                if not walking:
                    adapter._down(fwd_b)
                    walking = True
                    prev_motion_frame = frame
                    prev_motion_at = now
                    stall_ticks = 0
                    straight_patrol_ticks = 0
                # 疾跑闸门统一在这里做「保持」：鱼影/码头/卡阻消失后仍保持步行一小段，
                # 盖住检测抖动/漏帧，避免巡逻中每 0.5~1s 反复按 Shift。
                pier_sprint_block = pier_seen_ticks > 0 or (
                    unified_pier_contour and (effective_has_pier or contour_pier_active)
                )
                # always_sprint 的「全程」只在实际绕码头转弯段让步：
                # 直线接近段（码头已可见但还没触发绕行）继续疾跑，进入 triggers_bypass/
                # contour_pier_active 后才看弧度决定是否步行。
                pier_turn_block = pier_seen_ticks > 0 or contour_pier_active
                pier_arc_sharp = pier_turn_block
                if pier_arc_active and isinstance(steer_signal, Contour2DPlan):
                    # 提前大拐弯生效后，航向/前瞻角应该明显变小；只有仍然过急时才退出疾跑。
                    pier_arc_sharp = (
                        abs(float(steer_signal.bearing_deg)) > _PIER_SPRINT_SHARP_BEARING_DEG
                        or abs(float(steer_signal.preview_bearing_deg))
                        > _PIER_SPRINT_SHARP_PREVIEW_DEG
                    )
                if fish_sprint_block:
                    sprint_hold_until = max(sprint_hold_until, now + _SPRINT_FISH_HOLD_S)
                if (not always_sprint) and pier_arc_sharp:
                    sprint_hold_until = max(sprint_hold_until, now + _SPRINT_PIER_HOLD_S)
                if (not always_sprint) and stall_ticks >= 2:
                    sprint_hold_until = max(sprint_hold_until, now + _SPRINT_STALL_HOLD_S)
                sprint_hold_active = now < sprint_hold_until
                if isinstance(steer_signal, Contour2DPlan):
                    if (
                        abs(steer_signal.bearing_deg) <= 12.0
                        and abs(steer_signal.preview_bearing_deg) <= 18.0
                        and steer_signal.dist_to_lane_px <= 110.0
                        and coast.ocean_ratio >= 0.18
                        and ahead_corridor_ratio < 0.18
                        and pier_seen_ticks == 0
                        and stall_ticks == 0
                        and not fish_sprint_block
                        and fish_confirm_streak == 0
                    ):
                        straight_patrol_ticks = min(10, straight_patrol_ticks + 1)
                    else:
                        straight_patrol_ticks = 0
                    if not always_sprint:
                        want_sprint = (
                            (not pier_sprint_block)
                            and _should_contour_2d_sprint(
                                walking=walking,
                                plan=steer_signal,
                                ocean_ratio=coast.ocean_ratio,
                                ahead_corridor_ratio=ahead_corridor_ratio,
                                has_fish_candidate=fish_sprint_block,
                                fish_confirm_streak=fish_confirm_streak,
                                turn_in_place=False,
                                stall_ticks=stall_ticks,
                                currently_sprinting=_safe_is_sprinting(
                                    frame,
                                    horizontal_scale=getattr(runtime, "capture_horizontal_scale", 1.0),
                                ),
                                straight_patrol_ticks=straight_patrol_ticks,
                            )
                            and (not sprint_hold_active)
                        )
                else:
                    if (
                        abs(err_x) <= 95.0
                        and coast.ocean_ratio >= 0.18
                        and ahead_corridor_ratio < 0.18
                        and pier_seen_ticks == 0
                        and stall_ticks == 0
                        and not fish_sprint_block
                        and fish_confirm_streak == 0
                    ):
                        straight_patrol_ticks = min(10, straight_patrol_ticks + 1)
                    else:
                        straight_patrol_ticks = 0
                    if not always_sprint:
                        want_sprint = (not sprint_hold_active) and (not pier_sprint_block) and _should_patrol_sprint(
                            walking=walking,
                            err_x=err_x,
                            ocean_ratio=coast.ocean_ratio,
                            ahead_corridor_ratio=ahead_corridor_ratio,
                            has_fish_candidate=fish_sprint_block,
                            fish_confirm_streak=fish_confirm_streak,
                            pier_seen_ticks=pier_seen_ticks,
                            turn_in_place=False,
                            stall_ticks=stall_ticks,
                            currently_sprinting=_safe_is_sprinting(
                                frame,
                                horizontal_scale=getattr(self, "capture_horizontal_scale", 1.0),
                            ),
                            straight_patrol_ticks=straight_patrol_ticks,
                        )
                if always_sprint:
                    # 只有鱼影/钓鱼确认可以刹车；拐角、码头、卡阻、丢海一律继续疾跑。
                    want_sprint = (not fish_sprint_block) and fish_confirm_streak == 0
                sprint_off_reason = (
                    "fish"
                    if (fish_sprint_block or fish_confirm_streak > 0)
                    else "pier"
                    if pier_arc_sharp
                    else "stall"
                    if stall_ticks >= 2
                    else "hold"
                    if sprint_hold_active
                    else "other"
                )
                _sync_sprint(frame, now, want=want_sprint, reason=sprint_off_reason)
                if debug_hud.is_active():
                    cd_remain = max(0.0, skip_fish_until - now)
                    debug_hud.update_fishing(
                        mode="coastal",
                        phase="patrolling",
                        phase_label="海岸巡逻 · 寻找鱼影",
                        detail=(
                            f"鱼影冷却 {cd_remain:.1f}s · 海面 {coast.ocean_ratio * 100:.0f}% ({'左海' if ocean_side == 'left' else '右海'})"
                            if cd_remain > 0.05
                            else f"巡逻寻鱼中 · 海面 {coast.ocean_ratio * 100:.0f}% ({'左海' if ocean_side == 'left' else '右海'})"
                        ),
                        cast_no=casts,
                        catches=catches,
                        clear_timer=True,
                        patrol={
                            "profile": "contour_2d" if use_contour_2d else ("legacy" if legacy_steering else "standard"),
                            "ocean_side": ocean_side,
                            "sprinting": bool(want_sprint),
                            "ocean_ratio": round(float(coast.ocean_ratio), 3),
                            "ahead_water": round(float(ahead_corridor_ratio), 3),
                            "stall_ticks": stall_ticks,
                            "stall_streak": quick_stall_streak,
                            "recovery": f"疑似卡路 ({stall_ticks}/{3 if always_sprint else 5})" if stall_ticks > 0 or place_warned else None,
                        },
                        fish_shadow={
                            "state": "cooldown" if cd_remain > 0.05 else "searching",
                            "cooldown_s": round(cd_remain, 1),
                        },
                    )

                # 8. Dual-layer stall & loop-closure detection with post-action grace period:
                #    - Rolling rotation/slide-invariant ORB visual odometry (`place_history`, indexed
                #      by pure walking time): catches pier stalls, diagonal boulder wall sliding, AND
                #      left-right ping-pong oscillations (even across 15deg yaw + 300px lateral sway)
                #      while tracking normal walking (`+34..55 px/s`) with sub-pixel accuracy.
                #    - Short-term (0.40s x 5 = ~2.0s) strict dry-shore diff as fallback on smooth piers.
                trigger_turnaround = False
                if now < stall_grace_until:
                    prev_motion_frame = frame
                    prev_motion_at = now
                    place_history.clear()
                    last_place_sample_walk = walk_clock.elapsed
                    place_warned = False
                    stall_ticks = 0
                else:
                    if not place_history or walk_clock.elapsed - last_place_sample_walk >= 0.65:
                        curr_feat = extract_shore_features(frame, ocean_mask=steer_ocean)
                        stagnant_match: tuple[float, int, float, float, float] | None = None
                        min_stall_dt = 1.2 if always_sprint else 1.8
                        for old_wt, old_feat in place_history:
                            dt_w = walk_clock.elapsed - old_wt
                            if dt_w < min_stall_dt:
                                continue
                            matched, n_in, dy_px, dx_px, angle_deg = match_shore_progress(old_feat, curr_feat)
                            fwd_px = dy_px if legacy_steering else _curved_forward_progress_px(dy_px, dx_px, angle_deg)
                            if matched and (fwd_px / dt_w) <= 20.0:
                                stagnant_match = (dt_w, n_in, dy_px, dx_px, fwd_px)
                                break
                        if stagnant_match is not None:
                            dt_w, n_in, dy_px, dx_px, fwd_px = stagnant_match
                            hard_pinned = n_in >= 20 and dy_px <= 12.0 and abs(dx_px) <= 18.0
                            # 快速卡阻只用于全程疾跑；默认/旧版仍用原来的 1.8s 窗口。
                            quick_pinned = (
                                always_sprint
                                and dt_w >= 1.2
                                and n_in >= 12
                                and (fwd_px / max(dt_w, 1e-3)) <= 12.0
                            )
                            if place_warned or hard_pinned or quick_pinned:
                                runtime.log(
                                    f"视觉地标持续未前进（{dt_w:.1f}s 内纵向位移 {dy_px:+.0f}px，横向 {dx_px:+.0f}px，匹配 {n_in} 点），触发掉头。",
                                    detail=True,
                                )
                                trigger_turnaround = True
                            else:
                                place_warned = True
                        else:
                            place_warned = False
                        place_history.append((walk_clock.elapsed, curr_feat))
                        place_history[:] = [item for item in place_history if walk_clock.elapsed - item[0] <= 7.5]
                        last_place_sample_walk = walk_clock.elapsed

                    if not trigger_turnaround:
                        if prev_motion_frame is None:
                            prev_motion_frame = frame
                            prev_motion_at = now
                        elif now - prev_motion_at >= 0.40:
                            motion = coastal_scene_motion(
                                prev_motion_frame,
                                frame,
                                ocean_side=ocean_side,
                                ocean_mask=ocean,
                            )
                            prev_motion_frame = frame
                            prev_motion_at = now
                            if motion < 1.8 or (
                                (not coast.has_ahead_coast)
                                and (not (unified_pier_contour and effective_has_pier))
                                and motion < 2.8
                            ):
                                stall_ticks += 1
                            else:
                                stall_ticks = 0
                            if stall_ticks >= (3 if always_sprint else 5):
                                # 全程跑时更早认定卡住：3 tick ≈1.2s，避免在凸起/死角前
                                # 站着等 5 tick 才掉头（长局里会被看成“卡住不动”）。
                                trigger_turnaround = True

                if trigger_turnaround:
                    _sync_sprint(frame, now, want=False, reason="stall")
                    sprint_hold_until = max(sprint_hold_until, now + _SPRINT_STALL_HOLD_S)
                    if unified_pier_contour and (contour_pier_active or pier_triggers_bypass):
                        _reset_contour_pier_state()
                        pier_bypass_cooldown_until = task_time.monotonic() + (4.0 if pier_shuttle_test else 10.0)
                        if pier_shuttle_test:
                            pier_shuttle_blocked += 1
                            side_cn = "左侧" if ocean_side == "left" else "右侧"
                            round_no = pier_bypasses + pier_shuttle_blocked
                            shuttle_turn_at_walk = walk_clock.elapsed + shuttle_post_pass_s
                            runtime.log(
                                f"第 {round_no} 轮绕码头受阻（贴边绿线卡路，海面位于{side_cn}），先安全掉头并续行 {shuttle_post_pass_s:.1f}s 后再次折返测试。"
                            )
                            if not _turn_with_smooth_fallback(label="贴边绕码头卡路"):
                                break
                            continue
                    if (
                        (not unified_pier_contour)
                        and not coast_arc_pier_mode
                        and use_contour_2d
                        and isinstance(pier_state, PierDetected)
                        and pier_state.triggers_bypass
                        and now >= pier_bypass_cooldown_until
                    ):
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        runtime.log(
                            f"2D 贴岸绕行木码头受阻（前方像素 {pier_state.ahead_px // 1000}k），切换内陆绕码头避让。",
                            detail=True,
                        )
                        with timed("pier"):
                            bypassed = self._bypass_pier_obstacle(
                                runtime,
                                adapter,
                                ocean_side,
                                desired_offset_px=desired_offset_px,
                                tracker=adaptive_tracker,
                                near_feet_px=pier_state.near_feet_px,
                                init_frame=frame,
                                init_ocean=ocean,
                            )
                        if runtime.stopped:
                            return False
                        pier_bypass_cooldown_until = task_time.monotonic() + (4.0 if pier_shuttle_test else 10.0)
                        if bypassed:
                            pier_bypasses += 1
                            stall_ticks = 0
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            turn_in_place_yaw_accum = 0
                            place_history.clear()
                            place_warned = False
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + 2.2
                            if pier_shuttle_test:
                                mode_tag = self._last_pier_bypass_mode
                                if mode_tag == "3dof":
                                    pier_shuttle_3dof += 1
                                else:
                                    pier_shuttle_fallback += 1
                                shuttle_turn_at_walk = walk_clock.elapsed + shuttle_post_pass_s
                                runtime.log(
                                    f"第 {pier_bypasses + pier_shuttle_blocked} 轮绕码头成功，续行 {shuttle_post_pass_s:.1f}s 后自动掉头折返。"
                                )
                            else:
                                runtime.log("已绕过前方码头并回到海岸线，继续同向巡逻。", detail=True)
                            continue
                    nudge_stages, nudge_min_ocean = _select_inland_nudge_budget(
                        use_contour_2d=use_contour_2d,
                        quick_stall_streak=quick_stall_streak,
                        ocean_ratio=coast.ocean_ratio,
                        walk_time=walk_clock.elapsed,
                        last_inland_nudge_walk=last_inland_nudge_walk,
                        ahead_corridor_ratio=ahead_corridor_ratio,
                        player_ocean_dist_px=(
                            contour_plan.player_ocean_dist_px if contour_plan is not None else None
                        ),
                    )
                    if nudge_stages > 0:
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        last_inland_nudge_walk = walk_clock.elapsed
                        debug_hud.update_fishing(
                            mode="coastal",
                            phase="stall_recovery",
                            phase_label="巡逻卡路 · 内陆轻绕",
                            detail=f"卡路触发内陆轻绕（最多 {nudge_stages} 阶，连续卡路 {quick_stall_streak}）",
                            clear_timer=True,
                            patrol={
                                "ocean_side": ocean_side,
                                "sprinting": False,
                                "stall_ticks": stall_ticks,
                                "stall_streak": quick_stall_streak,
                                "recovery": f"内陆轻绕 (预算 {nudge_stages} 阶)",
                            },
                            force=True,
                        )
                        if legacy_v0117:
                            bypass_stage = (
                                1
                                if self._try_inland_edge_nudge_v0117(
                                    runtime,
                                    adapter,
                                    ocean_side,
                                    tracker=adaptive_tracker,
                                )
                                else 0
                            )
                        else:
                            bypass_stage = self._try_inland_edge_nudge(
                                runtime,
                                adapter,
                                ocean_side,
                                desired_offset_px=desired_offset_px,
                                tracker=adaptive_tracker,
                                max_stages=nudge_stages,
                                min_ocean_ratio=nudge_min_ocean,
                            )
                        if runtime.stopped:
                            return False
                        if bypass_stage:
                            stall_ticks = 0
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            turn_in_place_yaw_accum = 0
                            place_history.clear()
                            place_warned = False
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + (1.6 if bypass_stage == 1 else 1.8)
                            if use_contour_2d:
                                contour_bump_boost_until = task_time.monotonic() + 3.5
                            if bypass_stage == 1:
                                runtime.log(
                                    "贴海前行轻微受阻，已向内陆轻绕一小步越过障碍并继续同向巡逻。",
                                    detail=True,
                                )
                            else:
                                runtime.log(
                                    f"检测到前方岸线内凹或较宽障碍，已沿内陆分层绕行（第 {bypass_stage} 阶）越过并回到海岸线继续同向巡逻。",
                                    detail=True,
                                )
                            continue
                    if not _turn_with_smooth_fallback(label="海岸尽头障碍"):
                        break
                    continue

                runtime.sleep(0.08)
        finally:
            # 诊断明细只写 detail 日志文件，不进入前端日志面板；异常中断也落盘。
            if budget is not None and budget.total() >= 1.0 and not patrol_only:
                runtime.log(_diagnostics_note(), detail=True)
            # 无论正常结束还是提前返回，都归还账本，避免残留到同一 agent 线程的下一局。
            if budget is not None:
                stop_budget()
            adapter.release()
            if not runtime.stopped and last_patrol_frame is not None:
                _brake_live_sprint()
            sprint_sync.last_toggled_frame = None
            interrupted = bool(network_error_reason) or overlay_blocked or no_catch_stopped or pier_recovery_failed or coast_search_failed
            if stats_tracker is not None:
                stats_tracker.finish(
                    status="stopped" if runtime.stopped else "interrupted" if interrupted else "completed",
                    stop_reason=network_error_reason or stop_reason or ("手动停止" if runtime.stopped else ""),
                    casts=casts,
                    catches=catches,
                    gold_catches=gold_catches,
                    eats=eats,
                    escaped=escaped,
                    timeouts=misses,
                    fish=harvest_counts,
                    meta={
                        "target_quality": target_quality,
                        "turnarounds": turnarounds,
                        "pier_bypasses": pier_bypasses,
                        **stop_ctrl.stats_meta(),
                    },
                )
            if not patrol_only:
                from maapetit.agent.telemetry import record_task_metrics

                if runtime.stopped:
                    t_stop_reason = "manual"
                elif network_error_reason:
                    t_stop_reason = "network_error"
                elif overlay_blocked:
                    t_stop_reason = "overlay_blocked"
                elif no_catch_stopped:
                    t_stop_reason = "no_catch_timeout"
                elif pier_recovery_failed:
                    t_stop_reason = "pier_recovery_failed"
                elif "体力" in stop_reason or "生机" in stop_reason or "没有力气" in stop_reason:
                    t_stop_reason = "stamina_exhausted"
                elif "鱼竿" in stop_reason or "钓竿" in stop_reason:
                    t_stop_reason = "rod_equip_failed"
                elif "海岸" in stop_reason or "海域" in stop_reason:
                    t_stop_reason = "ocean_not_found"
                elif stop_reason:
                    t_stop_reason = "user_goal"
                else:
                    t_stop_reason = "completed"

                record_task_metrics(
                    mode="coastal",
                    casts=casts,
                    catches=catches,
                    gold_catches=gold_catches,
                    eats=eats,
                    turnarounds=turnarounds,
                    pier_bypasses=pier_bypasses,
                    target_quality=target_quality,
                    cast_strategy=cast_strategy.key,
                    always_sprint=always_sprint,
                    auto_recoveries=auto_recoveries,
                    auto_recovery_ok=auto_recovery_ok,
                    walk_s=round(walk_clock.elapsed, 1),
                    aim_cancels=aim_cancels,
                    cancel_reasons=dict(cancel_reasons),
                    escaped=escaped,
                    misses=misses,
                    stop_reason=t_stop_reason,
                )
            adapter.release()
            if runtime.stopped and stats_tracker is not None and casts > 0:
                runtime.log(_summary("已停止", stats_tracker), after_stop=True)

        if interrupted:
            return False

        if pier_shuttle_test:
            total_rounds = pier_bypasses + pier_shuttle_blocked
            mode_summary = (
                f"2D 绿线贴边 {pier_shuttle_3dof} 次"
                if unified_pier_contour
                else f"3-DOF 闭环 {pier_shuttle_3dof} 次 / 兜底 {pier_shuttle_fallback} 次"
            )
            runtime.log(
                f"木码头往返测试结束：共测试 {total_rounds} 轮，成功 {pier_bypasses} 次"
                f"（{mode_summary}），"
                f"受阻 {pier_shuttle_blocked} 次，累计步行 {walk_clock.elapsed:.1f}s。"
            )
            return True

        if stats_tracker is None:
            runtime.log(
                f"海岸巡逻跑图测试结束：累计步行 {walk_clock.elapsed:.1f}s，折返 {turnarounds} 次，绕过码头 {pier_bypasses} 次。"
            )
            return True

        runtime.log(_summary("结束", stats_tracker))
        return True
