"""Inland-lake auto-fishing state machine for 《星布谷地》(Petit Planet).

The default patrol uses a painted white line. The optional inner-bank route
uses the same fish detector and follows the water mask around a central island.

1. `plan_white_line_contour_2d` (`maapetit.agent.navigation.line_contour`): continuous
   Pure Pursuit along a 耕种土路 + 绿茵场 white line in top-down view — holds `W`
   continuously, smoothly glides diagonally across shoreline staircases and bends,
   automatically engages `Shift` sprint on verified straight stretches (braking ahead
   of corners, fish sightings, and dead ends), and performs a smooth closed-loop 180°
   turnaround at open route ends.
2. `detect_inland_fish_shadows` + `aim_and_cast_reticle(mode="strict")` + `finish_cast_and_reel`:
   continuously scans the top-down frame for fish shadows / gold-rimmed fish while
   patrolling, slows from sprint to walk when approaching distant fish, stops cleanly
   when a fish enters comfortable cast reach, chains nearby school catches before
   resuming patrol, and enforces a mandatory forward cooldown after cancelled aims.
"""
from __future__ import annotations

from collections import Counter, deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
import json
import math
import os
from pathlib import Path
import statistics
import tempfile
from typing import Any, Literal, assert_never
import time as wall_time

import cv2
import numpy as np
import numpy.typing as npt
from maa.custom_action import CustomAction

from maapetit.agent import debug_hud
from maapetit.agent.adaptive_flick import bank_offset, raw_size, scene_sample
from maapetit.agent.claim_assist import (
    CollectionAssistVision,
    HudFootprintsClaimState,
    is_scheduled_footprints_claim_due,
    maybe_claim_hud_footprints,
    warn_if_invalid_scheduled_footprints_time,
)
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.coastal_ai import get_fish_detector
from maapetit.agent.coastal_samples import CoastalSampleCollector, submit_aim_samples
from maapetit.agent.coastal_vision import (
    COAST_RED_LINE_ROI,
    AimResult,
    CoastalAdaptiveTracker,
    CoastalVision,
    FishShadow,
    RouteRecast,
    aim_and_cast_reticle,
    detect_runtime_reticle,
    match_fish_shadow,
    normalize_fish_target_quality,
    reacquire_nearby_fish,
    resolve_coastal_cast_strategy,
)
from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_audio import KNOCK_SILENCE_SECONDS, KnockGate, KnockMonitor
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
    FishingEatMetrics,
    FishingModeConfig,
    StaminaExhausted,
    check_network_guard,
    ensure_stamina,
    fishing_summary_ending,
    finish_cast_and_reel,
    try_fallback_eat,
)
from maapetit.agent.fishing_stats import FishingSessionTracker
from maapetit.agent.fishing_stop import (
    FishingStopController,
    FishingStopPolicy,
    format_stop_reason_tag,
    parse_fishing_stop_policy,
)
from maapetit.agent.fishing_vision import (
    CENTER_TOAST_ROI,
    MULTIPLAYER_VITALITY_EXHAUSTED_KEYWORDS,
    FishingVision,
    detect_incoming_call_popup,
    dismiss_fishing_blocking_popup,
    ensure_fishing_rod_equipped,
    finish_catch_dialogue,
    format_harvest_summary,
    has_fishing_blocking_popup_cue,
    inspect_catch_toast_rarity,
    is_cast_line_active,
    is_idle_hud,
    is_map_overlay_frame,
    make_idle_hud_ready_fn,
    radiant_screenshot_dir,
    recognize_catch_info,
    recover_unknown_fishing_overlay,
    retract_cast_and_wait,
    retract_if_line_still_active,
    run_reel_loop,
)
from maapetit.agent.ui_overlays import dismiss_line_loss_reward
from maapetit.agent.stamina import FoodVision, dismiss_overeat_confirm
from maapetit.agent.game_keys import Binding
from maapetit.agent.game_view import DisplayProfile, hud_roi
from maapetit.agent.img_types import Frame
from maapetit.agent.inland_ai import (
    InlandSegmenterAI,
    InlandSegResult,
    get_inland_segmenter,
    normalize_inland_line_model,
)
from maapetit.agent.inland_fishing_vision import (
    INLAND_AI_CONF_FISH,
    INLAND_AI_ESCAPE_CONF_FISH,
    INLAND_CORNER_TURN_MIN_DEG,
    INLAND_LOWER_READY_MIN_Y,
    INLAND_READY_MAX_DIST_PX,
    SKIP_ZONE_OUT_OF_RANGE_TTL_S,
    SKIP_ZONE_TTL_S,
    SkipZone,
    detect_inland_bobber,
    detect_inland_bobber_ripple,
    detect_inland_fish_shadows,
    filter_castable_inland_fishes,
    infer_cancel_hint,
    inland_cancel_cooldown_s,
    is_fish_separated_by_land_barrier,
    is_ready_to_cast_inland,
    shift_skip_zones,
)
from maapetit.agent.navigation.beacon_nav import SPRINT_GLOW_ROI, VK_LSHIFT, _is_sprinting
from maapetit.agent.navigation.controller import (
    ForegroundInput,
    is_win32_controller_info,
    relative_camera,
)
from maapetit.agent.navigation.inner_bank import InnerBankRoute
from maapetit.agent.navigation.line_contour import (
    LineContour2DPlan,
    plan_white_line_contour_2d,
    should_white_line_sprint,
    smooth_white_line_turnaround,
    white_line_corner_ahead_px,
    white_line_corner_leg_slope,
    white_line_corner_turn_deg,
    white_line_pivot_dx,
    white_line_rejoin_offset_px,
    white_line_steer_step,
)
from maapetit.agent.runtime_paths import data_directory
from maapetit.paths import app_root
from maapetit.agent.navigation.line_route import (
    ensure_walk_mode,
    light_zh,
    pitch_to_top_down,
    release_binding,
)
from maapetit.agent.navigation.water_edge import (
    WATER_EDGE_BAND_HALF_PX,
    WATER_EDGE_LOOKAHEAD_PX,
    WATER_EDGE_MIN_WATER_PX,
    WATER_EDGE_PREVIEW_PX,
    WATER_EDGE_STANDOFF_PX,
    detect_water_side,
    plan_water_edge_contour_2d,
)
from maapetit.agent.navigation.models import NavigationError
from maapetit.agent.network_recovery import (
    NetworkFatal,
    NetworkOk,
    NetworkReconnectGuard,
    NetworkRecovered,
    NetworkStopped,
)
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import TaskStopped, active_clock, task_time
from maapetit.agent.time_budget import TimeBudget, start_budget, stop_budget, timed
from maapetit.agent.tree_chopping_line import (
    GAME_DEFAULT_SUNRISE_H,
    GAME_DEFAULT_SUNSET_H,
    LineLight,
    LineRouteView,
    game_hour_now,
    line_light,
    observe_line_route,
    parse_sun_hours,
    set_line_light,
)
from maapetit.agent.tree_chopping_vision import PLAYER_TILE_CENTER_XY

PATROL_TICK_S: float = 0.12
STEP_UNIT_S: float = 0.24
FISH_CONFIRM_SETTLE_S: float = 0.12
FLICK_CHAIN_INTERVAL_S = 0.075
FLICK_CHAIN_MIN_WAIT_S = 0.036
FISH_CONFIRM_MATCH_PX: float = 95.0
RIPPLE_CHECK_AFTER_S: float = 1.0  # Start observing the float, not yet protecting the cast.
RIPPLE_SPLASH_END_S: float = 1.35  # Only the first burst can be the landing splash.
ESCAPE_CHECK_AFTER_S: float = 2.6
ESCAPE_EMPTY_CHECK_AFTER_S: float = 11.5
ESCAPE_STALE_CHECK_AFTER_S: float = 7.5
ESCAPE_CHECK_INTERVAL_S: float = 0.35
ESCAPE_CHECK_RADIUS_PX: float = 105.0
ESCAPE_STALE_RADIUS_PX: float = 75.0
ESCAPE_APPROACHING_MAX_RADIUS_PX: float = 165.0
ESCAPE_APPROACHING_MIN_STEP_PX: float = 12.0
ESCAPE_MISS_STREAK: int = 3
ESCAPE_EMPTY_MISS_STREAK: int = 5
ESCAPE_MIN_WATER_PX_FOR_EMPTY: int = 10000
ESCAPE_WEAK_RECHECK_CONF_FISH: float = 0.16
RECAST_SEARCH_RADIUS_PX: float = 300.0
MAX_CHAINED_SCHOOL_CATCHES: int = 5
MAX_MISSING_LINE_TICKS: int = 12
MAX_TURNAROUND_STREAK: int = 2
DEAD_END_CONFIRM_TICKS: int = 3
# Near a bend or the end of the line, walk in pulses and let go of `W` before the next capture: holding it
# through 0.1-0.3 s of capture + segmentation + fish detection carried the character ~1 tile past corners
# (onto the pond side, or round the wrong way at the next corner, issue #619).
CAREFUL_PREVIEW_DEG: float = 26.0
CAREFUL_BEARING_DEG: float = 20.0
CAREFUL_REACH_PX: float = 200.0
CAREFUL_PULSE_S: float = 0.22
# Once turning in place, keep turning until the line is this close to straight ahead. Walking off at ~18 deg
# left the last fifth of a 90 deg corner to the walking steer, which turns only a few degrees a step: the
# character set off diagonally and drifted about one path width to the outside of the bend (issue #619).
PIVOT_EXIT_DEG: float = 6.0
PIVOT_SETTLE_S: float = 0.10
# The walking steer's gains are camera `dx` per degree of bearing, so on a less sensitive camera it turns less per
# step: at ~20 px/deg it corrected 1-2 deg a step, and after a corner the character crossed the line and walked on
# ~70 px past it on the outside of the bend for 2-3 s (issue #619). Turning in place measures the camera (the
# character stands still, so the bearing changes only with the camera), and the walking gains are scaled to
# correct as much per step as on the most sensitive camera expected.
STEER_REF_PX_PER_DEG: float = 8.0
STEER_MAX_SCALE: float = 3.0
CAM_CALIBRATION_MIN_SAMPLES: int = 3
CAM_CALIBRATION_MIN_DX: int = 40
CAM_CALIBRATION_MIN_TURN_DEG: float = 2.0
CAM_CALIBRATION_MIN_PX_PER_DEG: float = 1.5
CAM_CALIBRATION_MAX_PX_PER_DEG: float = 60.0
CAM_CALIBRATION_MAX_SYNTH_BEARING_DEG: float = 91.5
CAM_CALIBRATION_MAX_DIST_JUMP_PX: float = 60.0
PIVOT_DAMPED_MIN_DX: int = 12
PIVOT_ESCAPE_FLIP_STREAK: int = 3
PIVOT_ESCAPE_FLIP_MAX_BEARING_DEG: float = 22.0
PIVOT_ESCAPE_MAX_TICKS: int = 10
PIVOT_ESCAPE_MAX_BEARING_DEG: float = 35.0
MISSING_LINE_RESET_STREAK: int = 2
MISSING_LINE_STABLE_BEARING_DEG: float = 45.0
MAX_NON_PROGRESS_SEARCH_TICKS: int = 16
VITALITY_OCR_INTERVAL_S: float = 2.5
_MISSING_SECTOR_SWEEP_STEPS: tuple[int, ...] = (1, 1, -3, -1, -1, 4, 1, 1, -5, -1)
# Once the camera is measured, the second step of a turn in place covers most of the bearing left in one move,
# and measured steps finish it closer to the line ahead: at ~20 px/deg the turn otherwise took 7 steps and ~3 s a
# corner and set off ~5 deg short (issue #619). The first step stays the usual one, so a single frame that misreads
# something as the line turns the camera no farther than before. The move goes out in pieces no larger than the
# steps the camera was measured with.
PIVOT_EXIT_MEASURED_DEG: float = 3.0
PIVOT_ONE_SHOT_FRACTION: float = 0.9
PIVOT_ONE_SHOT_MIN_DEG: float = 15.0
PIVOT_ONE_SHOT_PIECE_DX: int = 300
PIVOT_ONE_SHOT_PIECE_GAP_S: float = 0.018
PIVOT_ONE_SHOT_SETTLE_S: float = 0.15
# Confirmed sharp corners (`at_corner`) turn directly through the measured leg turn angle (e.g. ±90°)
# in one chunked sweep instead of creeping in small 300 px increments.
CORNER_DIRECT_TURN_FRACTION: float = 0.98
CORNER_PROBE_DX: int = 360
FAST_CALIBRATION_MIN_TURN_DEG: float = 8.0
# Decoupled geometric lane-keeping: camera aligns strictly to the white line's own heading (`line_heading_deg`),
# while `A`/`D` lateral trim closes signed cross-track offset (`signed_lateral_px`) during parallel `W` walking.
HEADING_STEER_DEADBAND_DEG: float = 5.0
HEADING_ALIGN_ENTER_DEG: float = 38.0
HEADING_ALIGN_EXIT_DEG: float = 7.0
HEADING_WALK_GAIN_FRACTION: float = 0.55
HEADING_WALK_MAX_DX: int = 240
HEADING_LATERAL_DEADBAND_PX: float = 24.0
STAIRCASE_LATERAL_DEADBAND_PX: float = 28.0
LATERAL_TRIM_GROUND_PX_PER_S: float = 210.0
LATERAL_TRIM_MIN_S: float = 0.05
LATERAL_TRIM_MAX_TICK_S: float = 0.20
# Alternating diagonal staircase (repeated 90-deg white-line steps): turn directly onto the corridor trend
# when entering at an angle, then hold `W` smoothly along the trend instead of stopping on each zig-zag step.
STAIRCASE_ALIGN_ENTER_DEG: float = 20.0
STAIRCASE_ALIGN_EXIT_DEG: float = 8.0
STAIRCASE_STEER_DEADBAND_DEG: float = 6.0
STAIRCASE_DIRECT_TURN_FRACTION: float = 0.92
# Walk straight on to a sharp corner (`white_line_corner_ahead_px`) and turn in place there. Turning as soon as the
# point ahead swung past 58 deg started the turn ~40-70 px (screen) short of the corner, and the character then
# walked the next leg on the grass inside the bend (issue #619). It goes on in standing `W` taps, which move
# ~300 px/s for at least ~0.12 s (tree chopping's `STAND_W_TAP_MIN_PX`), so it stops within about half a tap of the
# corner. Still walking from the frame before, it lets go first: the frame lags the character, which glides on.
# Farther than `CORNER_MAX_AHEAD_PX` the near point may still be on the leg walked, which reads ~209 px wherever
# the corner is.
CORNER_TAP_PX_PER_S: float = 300.0
CORNER_TAP_PX_PER_S_MIN: float = 150.0
CORNER_TAP_PX_PER_S_MAX: float = 450.0
CORNER_TAP_MIN_S: float = 0.12
# One tap goes ~100 px at most and the rest is measured again: in one longer tap, a reading taken just after letting
# go (the character still gliding) or a speed learned low walked 35-55 px past the corner.
CORNER_TAP_MAX_S: float = 0.30
# The shortest tap goes ~40-55 px with its glide: closer than about half that, turn where it stands (from 17-23 px
# one more tap ended 23-33 px past the corner).
CORNER_ARRIVED_PX: float = 25.0
CORNER_SETTLE_S: float = 0.10
CORNER_TAP_FRESH_S: float = 1.5
# Patrol steps this far apart had a pause between them (a cast, a popup). The character often does not take the first
# tap after one, in whole or in part: that tap says nothing about being held up or about how fast it walks.
CORNER_PAUSE_S: float = 1.0
CORNER_MAX_AHEAD_PX: float = 200.0
CORNER_MIN_PROGRESS_PX: float = 8.0
# Taps in a row that get no nearer before it takes itself to be held up and turns where it stands. After a single one
# it turned 27-49 px short of the corner: the frame before had read the next leg tilted, the corner nearer than it was,
# or the character had not taken the tap.
CORNER_STALL_TAPS: int = 2
CORNER_MAX_STEPS: int = 6
# A bend seen this recently decides which arm to take when two are in view, and which way to search.
TURN_HINT_PREVIEW_DEG: float = 26.0
TURN_HINT_BEARING_DEG: float = 20.0
TURN_HINT_TICKS: int = 10
# Losing the line is only walked through on a long straight; elsewhere look for it standing still.
BLIND_WALK_TICKS: int = 2
SEARCH_STEP_DX: int = 260
# The zone around the character hides the last ~2.5 tiles of a line, so creep on toward an end that was
# seen ahead (further when the line ran straight) before turning round or stopping.
DEAD_END_CREEP_TICKS: int = 2
DEAD_END_CREEP_STRAIGHT_TICKS: int = 3
SHORE_APPROACH_MAX_PULSES: int = 5
SHORE_APPROACH_FIRST_PULSE_S: float = 0.34
SHORE_APPROACH_PULSE_S: float = 0.22
SHORE_APPROACH_MIN_PULSE_S: float = 0.12
SHORE_FACE_TURN_PULSE_S: float = 0.10
SHORE_APPROACH_TURN_OVERHEAD_S: float = 0.10
SHORE_APPROACH_STEP_OVERHEAD_S: float = 0.04
SHORE_APPROACH_WALK_PX_PER_S: float = 280.0
SHORE_APPROACH_SETTLE_S: float = 0.04
SHORE_AIRWALL_STALL_PX: float = 9.0
SHORE_AIRWALL_CONFIRM_STREAK: int = 2
SHORE_ALREADY_AT_EDGE_PX: float = 95.0
SHORE_EDGE_TARGET_PX: float = 85.0
SHORE_EDGE_TOUCH_PX: float = 115.0
SHORE_APPROACH_MAX_DISPLACEMENT_PX: float = 220.0
SHORE_APPROACH_MAX_LINE_DIST_PX: float = 290.0
SHORE_APPROACH_CLOSE_FISH_PX: float = 155.0
SHORE_RETURN_FIRST_PULSE_S: float = 0.34
SHORE_RETURN_PULSE_S: float = 0.22
SHORE_RETURN_MAX_FIRST_PULSE_S: float = 0.42
SHORE_RETURN_DONE_LINE_DIST_PX: float = 55.0
# Water-edge patrol starts ~50 px inland of the bank; stepping back only needs to recover that offset.
WATER_BANK_RETURN_DONE_LINE_DIST_PX: float = 24.0
_SHORE_FORESHORTENING_Y: float = 0.75
_OPPOSITE_MOVE_KEY: dict[str, str] = {
    "left": "right",
    "right": "left",
    "forward": "backward",
    "backward": "forward",
}
_LSHIFT_BINDING = Binding("key", VK_LSHIFT)

_INLAND_MODE_CONFIG = FishingModeConfig(
    mode_label="鱼塘自动钓鱼",
    pitch_steps=7,
    pitch_dy=200,
    pitch_settle_s=0.10,
)

_INLAND_CAST_REEL_POLICY = CastReelPolicy(
    unconfirmed_cast_log_fmt="第 {cast_idx} 次抛竿未确认入水，继续沿白线巡逻。",
    escaped_retract_log_fmt="第 {cast_idx} 竿落点附近鱼影已游走，提前收竿重寻。",
    incomplete_reel_log_fmt="第 {cast_idx} 竿收线未完成（{reel_outcome}），继续沿白线巡逻。",
    red_line_bounds=COAST_RED_LINE_ROI,
)


def _safe_is_sprinting(frame: Frame, *, horizontal_scale: float = 1.0) -> bool:
    if frame.ndim != 3 or frame.size == 0:
        return False
    rx, ry, rw, rh = hud_roi(SPRINT_GLOW_ROI, horizontal_scale)
    if frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
        return False
    return bool(_is_sprinting(frame, horizontal_scale=horizontal_scale))


@dataclass(frozen=True)
class InlandLakeFishingResult:
    succeeded: bool
    catches: int
    casts: int
    eats: int
    grid_steps: int
    stop_reason: str


@dataclass
class _PondAimWindow:
    """Only shorten ordinary pond aim attempts after a run of quick hits on this device."""

    recent: deque[float] = field(default_factory=lambda: deque(maxlen=6))

    @staticmethod
    def eligible(target: FishShadow) -> bool:
        return (
            not target.is_gold and target.dist_to_player <= INLAND_READY_MAX_DIST_PX
            and target.cy < INLAND_LOWER_READY_MIN_Y
        )

    def timeout(self, target: FishShadow) -> float:
        if not self.eligible(target) or len(self.recent) < 4:
            return 4.5
        # Leave a full second above the slowest recent hit for a late correction.
        return min(4.5, max(3.0, max(self.recent) + 1.0))

    def observe(self, target: FishShadow, result: AimResult, elapsed: float) -> None:
        if result.cancel_reason == "timeout":
            self.recent.clear()
        elif self.eligible(target) and result.status == "hit_cast" and elapsed > 0:
            self.recent.append(elapsed)


@dataclass
class _SessionCounters:
    casts: int = 0
    catches: int = 0
    eats: int = 0
    gold_catches: int = 0
    new_catches: int = 0
    aim_cancels: int = 0
    cancel_reasons: Counter[str] = field(default_factory=Counter)
    escaped: int = 0
    misses: int = 0
    miss_causes: Counter[str] = field(default_factory=Counter)
    stop_reason: str = ""
    telemetry_stop_reason: str = ""
    eat_metrics: FishingEatMetrics = field(default_factory=FishingEatMetrics)
    range_retry: RouteRecast | None = None
    flick_window: _PondAimWindow = field(default_factory=_PondAimWindow)
    hud_recheck_false_stops: int = 0

    @property
    def bank_failed(self) -> bool:
        return self.telemetry_stop_reason in ("no_start_bank", "bank_lost", "bank_rejoin_failed")


@dataclass
class _PatrolPopupState:
    """Per-session popup and HUD-occlusion guard state aligned with coastal patrol."""

    consecutive_skip_ticks: int = 0
    dialogue_recovery_failures: int = 0
    last_incoming_call_check_at: float = -999.0
    next_social_popup_check_at: float = -999.0
    blurred_rod_occluded_streak: int = 0
    next_blurred_recovery_at: float = -999.0
    hidden_hud_miss_streak: int = 0
    hidden_hud_diag_logged: bool = False
    retract_attempts: int = 0
    next_vitality_check_at: float = -999.0


@dataclass(frozen=True)
class _FishAttemptOutcome:
    status: Literal["caught", "cancelled", "retry_route", "miss", "stop", "stopped", "network_recovered", "network_failed"]
    cancel_reason: str | None = None


@dataclass(frozen=True)
class _ShoreApproachResult:
    target: FishShadow | None
    frame: Frame
    keys: tuple[str, ...]
    moved_pulses: int
    cum_dx: float
    cum_dy: float
    hit_airwall: bool
    water_mask: Frame | None = None


def _measure_ground_shift_px(prev_frame: Frame, cur_frame: Frame) -> tuple[float, float]:
    """Measure signed world shift `(dx, dy)` in 1280×720 px via phase correlation (excluding HUD & player)."""
    if prev_frame.ndim < 2 or cur_frame.ndim < 2 or prev_frame.shape[:2] != cur_frame.shape[:2]:
        return (0.0, 0.0)
    h, w = prev_frame.shape[:2]
    y0, y1 = int(round(h * 120.0 / 720.0)), int(round(h * 600.0 / 720.0))
    x0, x1 = int(round(w * 200.0 / 1280.0)), int(round(w * 1080.0 / 1280.0))
    if y1 <= y0 + 20 or x1 <= x0 + 20:
        return (0.0, 0.0)

    def _prep(img: Frame) -> npt.NDArray[np.float32]:
        crop = img[y0:y1, x0:x1]
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
        small = cv2.resize(gray, (440, 240), interpolation=cv2.INTER_AREA).astype(np.float32)
        # Mask out the center player body so running-in-place leg/hair animation doesn't read as motion.
        med = float(np.median(small))
        small[92:182, 182:258] = med
        return small

    p1 = _prep(prev_frame)
    p2 = _prep(cur_frame)
    win = cv2.createHanningWindow((440, 240), cv2.CV_32F)
    (sx, sy), response = cv2.phaseCorrelate(p1, p2, window=win)
    if not (math.isfinite(sx) and math.isfinite(sy)) or response < 0.05:
        return (0.0, 0.0)
    scale_x = float(x1 - x0) / 440.0 * (1280.0 / max(1, w))
    scale_y = float(y1 - y0) / 240.0 * (720.0 / max(1, h))
    return (float(sx) * scale_x, float(sy) * scale_y)


def _hold_keys_pulse(adapter: ForegroundInput, keys: tuple[str, ...], duration_s: float) -> None:
    """Simultaneously hold 1–2 logical movement bindings for `duration_s`, always releasing cleanly."""
    if not keys or duration_s <= 0.0:
        return
    adapter.check()
    bindings = [adapter.bindings.get(k) for k in keys]
    held: list[Binding] = []
    try:
        for b in bindings:
            adapter._down(b)
            held.append(b)
        adapter.wait(duration_s, restore=False)
    finally:
        for b in reversed(held):
            release_binding(adapter, b)


def _choose_shore_approach_keys(
    target: FishShadow,
    water_mask: Frame | None = None,
) -> tuple[str, ...]:
    """Choose logical W/A/S/D key(s) pointing from player `(640, 450)` toward the nearest water edge of `target`."""
    aim_x, aim_y = float(target.cx), float(target.cy)
    if water_mask is not None and water_mask.ndim >= 2 and water_mask.size > 0:
        h, w = water_mask.shape[:2]
        for i in range(1, 25):
            t = i / 25.0
            rx = 640.0 + (aim_x - 640.0) * t
            ry = 450.0 + (aim_y - 450.0) * t
            ix = max(0, min(w - 1, int(round(rx * w / 1280.0))))
            iy = max(0, min(h - 1, int(round(ry * h / 720.0))))
            if water_mask[iy, ix] > 0:
                aim_x, aim_y = rx, ry
                break

    dx = aim_x - 640.0
    dy = aim_y - 450.0
    keys: list[str] = []
    if dx < -65.0:
        keys.append("left")
    elif dx > 65.0:
        keys.append("right")
    if dy < -125.0:
        # When stepping sideways already reaches the adjacent bank, avoid stepping forward
        # prematurely so lower/beside fish do not scroll off the bottom of the frame.
        if (not keys) or (dy < -165.0 and abs(dy) > abs(dx) * 0.75):
            keys.append("forward")
    elif dy > 105.0:
        keys.append("backward")
    if not keys:
        if abs(dx) >= abs(dy):
            keys.append("left" if dx < 0.0 else "right")
        else:
            keys.append("forward" if dy <= 0.0 else "backward")
    return tuple(keys)


def _measure_shore_distance_px(
    target_xy: tuple[float, float],
    water_mask: Frame | None,
    *,
    player_xy: tuple[float, float] = (640.0, 450.0),
) -> float | None:
    """Measure 1280×720 pixel distance from `player_xy` to the first water pixel along the ray to `target_xy`."""
    if water_mask is None or water_mask.ndim < 2 or water_mask.size == 0:
        return None
    h, w = water_mask.shape[:2]
    px, py = float(player_xy[0]), float(player_xy[1])
    tx, ty = float(target_xy[0]), float(target_xy[1])
    total = math.hypot(tx - px, (ty - py) / _SHORE_FORESHORTENING_Y)
    if total < 1.0:
        return 0.0
    for i in range(1, 33):
        t = i / 32.0
        rx = px + (tx - px) * t
        ry = py + (ty - py) * t
        ix = max(0, min(w - 1, int(round(rx * w / 1280.0))))
        iy = max(0, min(h - 1, int(round(ry * h / 720.0))))
        if water_mask[iy, ix] > 0:
            return total * t
    return None


def _shore_move_dir_unit(keys: tuple[str, ...]) -> tuple[float, float]:
    """Unit ground-plane movement vector `(vx, vy)` for logical movement `keys` (e.g. `left -> (-1, 0)`)."""
    vx = 0.0
    vy = 0.0
    for k in keys:
        if k == "left":
            vx -= 1.0
        elif k == "right":
            vx += 1.0
        elif k == "forward":
            vy -= 1.0
        elif k == "backward":
            vy += 1.0
    norm = math.hypot(vx, vy)
    return (vx / norm, vy / norm) if norm > 1e-6 else (0.0, 0.0)


def _measure_shore_distance_along_keys(
    keys: tuple[str, ...],
    water_mask: Frame | None,
    *,
    player_xy: tuple[float, float] = (640.0, 450.0),
    max_ray_px: float = 320.0,
) -> float | None:
    """Measure ground-plane distance (1280×720 px) from `player_xy` to first water along the walking direction."""
    if water_mask is None or water_mask.ndim < 2 or water_mask.size == 0:
        return None
    vx, vy = _shore_move_dir_unit(keys)
    if vx == 0.0 and vy == 0.0:
        return None
    h, w = water_mask.shape[:2]
    px, py = float(player_xy[0]), float(player_xy[1])
    for i in range(1, 33):
        dist = max_ray_px * (i / 32.0)
        dx = vx * dist
        dy = vy * dist * _SHORE_FORESHORTENING_Y
        rx = px + dx
        ry = py + dy
        if rx < 0.0 or rx >= 1280.0 or ry < 0.0 or ry >= 720.0:
            break
        ix = max(0, min(w - 1, int(round(rx * w / 1280.0))))
        iy = max(0, min(h - 1, int(round(ry * h / 720.0))))
        if water_mask[iy, ix] > 0:
            return dist
    return None


def _effective_shore_distance_px(
    target_xy: tuple[float, float],
    keys: tuple[str, ...],
    water_mask: Frame | None,
) -> float | None:
    """Closest water distance considering both the actual walking direction and the ray toward the fish."""
    ray_dist = _measure_shore_distance_px(target_xy, water_mask)
    dir_dist = _measure_shore_distance_along_keys(keys, water_mask)
    if ray_dist is None:
        return dir_dist
    if dir_dist is None:
        return ray_dist
    return min(ray_dist, dir_dist)


def _estimate_shore_pulse_s(shore_dist_px: float | None, *, pulse_idx: int) -> float:
    """Estimate hold duration from measured distance to water edge to avoid long air-wall grinding."""
    cap = SHORE_APPROACH_FIRST_PULSE_S if pulse_idx == 0 else SHORE_APPROACH_PULSE_S
    if shore_dist_px is None:
        return cap
    gap_px = max(0.0, float(shore_dist_px) - SHORE_EDGE_TARGET_PX)
    overhead = SHORE_APPROACH_TURN_OVERHEAD_S if pulse_idx == 0 else SHORE_APPROACH_STEP_OVERHEAD_S
    return max(SHORE_APPROACH_MIN_PULSE_S, min(cap, overhead + gap_px / SHORE_APPROACH_WALK_PX_PER_S))


def _approach_water_bank_side(
    runtime: Runtime,
    adapter: ForegroundInput,
    target: FishShadow,
    frame: Frame,
    *,
    water_side: int,
    detect_fish: FishDetectorFn,
    target_quality: str,
    skip_zones: list[SkipZone],
    water_mask: Frame | None = None,
    segment_frame: Callable[[Frame], InlandSegResult | None] | None = None,
    detect_fish_with_water: Callable[[Frame, Frame | None], list[FishShadow]] | None = None,
) -> _ShoreApproachResult:
    """Water-edge patrol: after choosing a fish, strafe D/A toward the pond side until the bank air-wall.

    The water-edge route keeps the character ~50 px inland of the bank. Strafing sideways toward
    the water (``right`` when water is on the right, ``left`` when on the left) moves the character
    up to the shoreline air-wall before aiming, so the cast reticle lands in the water instead of
    appearing over the bank grass.
    """
    side = int(water_side)
    if side == 0:
        side = 1 if float(target.cx) >= 640.0 else -1
    keys = ("right",) if side > 0 else ("left",)
    side_zh = "右" if side > 0 else "左"
    key_zh = "D" if side > 0 else "A"

    prev_frame = frame
    exp_x, exp_y = float(target.cx), float(target.cy)
    cum_dx = 0.0
    cum_dy = 0.0
    moved_pulses = 0
    stall_streak = 0
    hit_airwall = False
    cur_water_mask = water_mask

    for pulse_idx in range(SHORE_APPROACH_MAX_PULSES):
        if runtime.stopped:
            return _ShoreApproachResult(
                None, prev_frame, keys, moved_pulses, cum_dx, cum_dy, hit_airwall, water_mask=cur_water_mask
            )
        dur = SHORE_APPROACH_FIRST_PULSE_S if pulse_idx == 0 else SHORE_APPROACH_PULSE_S
        _hold_keys_pulse(adapter, keys, dur)
        runtime.sleep(SHORE_APPROACH_SETTLE_S)
        cur_frame = runtime.capture()
        if cur_frame is None:
            break
        sdx, sdy = _measure_ground_shift_px(prev_frame, cur_frame)
        step_dist = math.hypot(sdx, sdy)
        prev_frame = cur_frame
        cum_dx += sdx
        cum_dy += sdy
        exp_x += sdx
        exp_y += sdy
        if step_dist < SHORE_AIRWALL_STALL_PX:
            stall_streak += 1
            if stall_streak >= SHORE_AIRWALL_CONFIRM_STREAK:
                hit_airwall = True
                break
            continue
        stall_streak = 0
        moved_pulses += 1
        if math.hypot(cum_dx, cum_dy) >= SHORE_APPROACH_MAX_DISPLACEMENT_PX:
            break

    if moved_pulses > 0 or hit_airwall:
        runtime.sleep(0.08)
        settled = runtime.capture()
        if settled is not None:
            prev_frame = settled
        if cum_dx != 0.0 or cum_dy != 0.0:
            skip_zones[:] = shift_skip_zones(
                skip_zones, shift_dx=cum_dx, shift_dy=cum_dy, now=task_time.monotonic()
            )
        if segment_frame is not None:
            seg_now = segment_frame(prev_frame)
            if seg_now is not None and seg_now.water_px >= 2000:
                cur_water_mask = seg_now.water_mask
        wall_note = "已贴近水边空气墙" if hit_airwall else f"已向河岸靠近 {moved_pulses} 步"
        runtime.log(
            f"【水岸靠岸】选鱼后按 {key_zh}（河岸在人物{side_zh}侧）横向靠近河岸：{wall_note}"
            f"（累计位移 {int(round(math.hypot(cum_dx, cum_dy)))}px），准备瞄准抛竿。",
            detail=True,
        )

    detected_fishes = (
        detect_fish_with_water(prev_frame, cur_water_mask)
        if (detect_fish_with_water is not None and cur_water_mask is not None)
        else detect_fish(prev_frame)
    )
    fishes = filter_castable_inland_fishes(
        detected_fishes,
        target_quality=target_quality,
        skip_zones=skip_zones,
        now=task_time.monotonic(),
    )
    matched = match_fish_shadow(fishes, (exp_x, exp_y), max_distance=185.0, is_gold=target.is_gold)
    if matched is None and fishes:
        ready = [f for f in fishes if is_ready_to_cast_inland(f)]
        matched = ready[0] if ready else fishes[0]
    return _ShoreApproachResult(
        matched, prev_frame, keys, moved_pulses, cum_dx, cum_dy, hit_airwall, water_mask=cur_water_mask
    )


def _approach_shore_airwall(
    runtime: Runtime,
    adapter: ForegroundInput,
    target: FishShadow,
    frame: Frame,
    *,
    detect_fish: FishDetectorFn,
    plan_line_fn: PlanLineFn,
    target_quality: str,
    skip_zones: list[SkipZone],
    water_mask: Frame | None = None,
    segment_frame: Callable[[Frame], InlandSegResult | None] | None = None,
    detect_fish_with_water: Callable[[Frame, Frame | None], list[FishShadow]] | None = None,
    plan_line_with_seg: Callable[[Frame, InlandSegResult | None], LineContour2DPlan] | None = None,
) -> _ShoreApproachResult:
    """Walk toward the fish/water until reaching the shoreline edge, avoiding unnecessary air-wall grinding."""
    keys = _choose_shore_approach_keys(target, water_mask=water_mask)
    init_shore_dist = _effective_shore_distance_px((target.cx, target.cy), keys, water_mask)
    already_at_edge = init_shore_dist is not None and init_shore_dist <= SHORE_ALREADY_AT_EDGE_PX
    already_close_no_mask = init_shore_dist is None and target.dist_to_player <= SHORE_APPROACH_CLOSE_FISH_PX
    if already_at_edge or already_close_no_mask:
        if any(k in ("left", "right", "backward") for k in keys):
            _hold_keys_pulse(adapter, keys, SHORE_FACE_TURN_PULSE_S)
            runtime.sleep(SHORE_APPROACH_SETTLE_S)
            turned_frame = runtime.capture()
            if turned_frame is not None:
                dx, dy = _measure_ground_shift_px(frame, turned_frame)
                if dx != 0.0 or dy != 0.0:
                    skip_zones[:] = shift_skip_zones(
                        skip_zones, shift_dx=dx, shift_dy=dy, now=task_time.monotonic()
                    )
                frame = turned_frame
                if segment_frame is not None:
                    seg_turned = segment_frame(frame)
                    water_mask = (
                        seg_turned.water_mask
                        if (seg_turned is not None and seg_turned.water_px >= 2000)
                        else None
                    )
                runtime.log("已贴近水边，轻点朝水面转身后再抛竿。", detail=True)
                detected = (
                    detect_fish_with_water(frame, water_mask)
                    if (detect_fish_with_water is not None and water_mask is not None)
                    else detect_fish(frame)
                )
                fishes = filter_castable_inland_fishes(
                    detected,
                    target_quality=target_quality,
                    skip_zones=skip_zones,
                    now=task_time.monotonic(),
                )
                matched = match_fish_shadow(
                    fishes,
                    (float(target.cx) + dx, float(target.cy) + dy),
                    max_distance=185.0,
                    is_gold=target.is_gold,
                )
                if matched is not None:
                    target = matched
                return _ShoreApproachResult(
                    target, frame, keys, 0, dx, dy, already_at_edge, water_mask=water_mask
                )
        return _ShoreApproachResult(target, frame, (), 0, 0.0, 0.0, already_at_edge, water_mask=water_mask)

    dir_vx, dir_vy = _shore_move_dir_unit(keys)
    # Screen ground shift is opposite to the character's walking direction.
    exp_ux, exp_uy = -dir_vx, -dir_vy
    prev_frame = frame
    exp_x, exp_y = float(target.cx), float(target.cy)
    cum_dx = 0.0
    cum_dy = 0.0
    moved_pulses = 0
    stall_streak = 0
    hit_airwall = False
    last_step_dist = 0.0
    cur_shore_dist = init_shore_dist
    cur_water_mask = water_mask

    for pulse_idx in range(SHORE_APPROACH_MAX_PULSES):
        if runtime.stopped:
            return _ShoreApproachResult(
                None, prev_frame, keys, moved_pulses, cum_dx, cum_dy, hit_airwall, water_mask=cur_water_mask
            )
        dur = _estimate_shore_pulse_s(cur_shore_dist, pulse_idx=pulse_idx)
        _hold_keys_pulse(adapter, keys, dur)
        runtime.sleep(SHORE_APPROACH_SETTLE_S)
        cur_frame = runtime.capture()
        if cur_frame is None:
            break
        sdx, sdy = _measure_ground_shift_px(prev_frame, cur_frame)
        step_dist = math.hypot(sdx, sdy)
        forward_shift = sdx * exp_ux + sdy * exp_uy / _SHORE_FORESHORTENING_Y
        prev_frame = cur_frame
        cum_dx += sdx
        cum_dy += sdy
        exp_x += sdx
        exp_y += sdy
        last_step_dist = step_dist

        seg_now: InlandSegResult | None = None
        cur_water_mask = None
        cur_shore_dist = None
        if segment_frame is not None:
            seg_now = segment_frame(cur_frame)
            if seg_now is not None and seg_now.water_px >= 2000:
                cur_water_mask = seg_now.water_mask
                cur_shore_dist = _effective_shore_distance_px((exp_x, exp_y), keys, cur_water_mask)

        stalled = step_dist < SHORE_AIRWALL_STALL_PX or forward_shift < SHORE_AIRWALL_STALL_PX
        if stalled:
            stall_streak += 1
            near_edge_stall = cur_shore_dist is not None and cur_shore_dist <= SHORE_EDGE_TOUCH_PX
            # Once the character has already taken a step (or is already verified right beside water),
            # a single stalled pulse confirms the air-wall — no need to grind into it a second time.
            # On pulse 0 away from water (or without segmentation), keep a confirming pulse because
            # pulse 0 can spend its duration turning the character 90° toward the pond.
            if moved_pulses >= 1 or stall_streak >= SHORE_AIRWALL_CONFIRM_STREAK or near_edge_stall:
                hit_airwall = True
                break
            continue

        stall_streak = 0
        moved_pulses += 1
        if cur_shore_dist is not None and cur_shore_dist <= SHORE_ALREADY_AT_EDGE_PX:
            hit_airwall = True
            break
        plan = plan_line_with_seg(cur_frame, seg_now) if plan_line_with_seg is not None else plan_line_fn(cur_frame)
        if not plan.found or plan.dist_to_line_px > SHORE_APPROACH_MAX_LINE_DIST_PX:
            break
        if math.hypot(cum_dx, cum_dy) >= SHORE_APPROACH_MAX_DISPLACEMENT_PX:
            break
        if cur_water_mask is None and math.hypot(exp_x - 640.0, exp_y - 450.0) <= SHORE_APPROACH_CLOSE_FISH_PX:
            break

    if moved_pulses > 0 or hit_airwall or cum_dx != 0.0 or cum_dy != 0.0:
        if last_step_dist >= SHORE_AIRWALL_STALL_PX:
            runtime.sleep(0.06)
            settled = runtime.capture()
            if settled is not None:
                dx, dy = _measure_ground_shift_px(prev_frame, settled)
                cum_dx += dx
                cum_dy += dy
                exp_x += dx
                exp_y += dy
                prev_frame = settled
                if segment_frame is not None:
                    settled_seg = segment_frame(prev_frame)
                    cur_water_mask = (
                        settled_seg.water_mask
                        if (settled_seg is not None and settled_seg.water_px >= 2000)
                        else None
                    )
                else:
                    cur_water_mask = None
        if cum_dx != 0.0 or cum_dy != 0.0:
            skip_zones[:] = shift_skip_zones(
                skip_zones, shift_dx=cum_dx, shift_dy=cum_dy, now=task_time.monotonic()
            )
        wall_note = "已贴近水边空气墙" if hit_airwall else f"已向水边靠拢 {moved_pulses} 步"
        runtime.log(f"{wall_note}（累计位移 {int(round(math.hypot(cum_dx, cum_dy)))}px），准备瞄准抛竿。", detail=True)

    detected_fishes = (
        detect_fish_with_water(prev_frame, cur_water_mask)
        if (detect_fish_with_water is not None and cur_water_mask is not None)
        else detect_fish(prev_frame)
    )
    fishes = filter_castable_inland_fishes(
        detected_fishes,
        target_quality=target_quality,
        skip_zones=skip_zones,
        now=task_time.monotonic(),
    )
    matched = match_fish_shadow(fishes, (exp_x, exp_y), max_distance=185.0, is_gold=target.is_gold)
    if matched is None and fishes:
        ready = [f for f in fishes if is_ready_to_cast_inland(f)]
        matched = ready[0] if ready else fishes[0]
    return _ShoreApproachResult(
        matched, prev_frame, keys, moved_pulses, cum_dx, cum_dy, hit_airwall, water_mask=cur_water_mask
    )


def _return_to_white_line(
    runtime: Runtime,
    adapter: ForegroundInput,
    approach: _ShoreApproachResult,
    *,
    plan_line_fn: PlanLineFn,
    skip_zones: list[SkipZone],
    observation: tuple[Frame, LineContour2DPlan] | None = None,
    done_line_dist_px: float = SHORE_RETURN_DONE_LINE_DIST_PX,
) -> None:
    """Step cleanly back toward the white line after leaving it to fish from the shoreline air-wall."""
    if (
        runtime.stopped
        or not approach.keys
        or (approach.moved_pulses <= 0 and math.hypot(approach.cum_dx, approach.cum_dy) < 15.0)
    ):
        return
    if observation is None:
        frame = runtime.capture()
        if frame is None:
            return
        plan = plan_line_fn(frame)
    else:
        frame, plan = observation
    if plan.found and plan.dist_to_line_px <= float(done_line_dist_px):
        return

    back_keys = tuple(_OPPOSITE_MOVE_KEY[k] for k in approach.keys if k in _OPPOSITE_MOVE_KEY)
    if not back_keys:
        return
    back_vx, back_vy = _shore_move_dir_unit(back_keys)
    # Tangential sliding along a bank does not have to be undone by walking inland.
    away_px = approach.cum_dx * back_vx + approach.cum_dy * back_vy / _SHORE_FORESHORTENING_Y
    first_dur = (
        max(
            SHORE_APPROACH_MIN_PULSE_S,
            min(SHORE_RETURN_MAX_FIRST_PULSE_S, SHORE_APPROACH_TURN_OVERHEAD_S + away_px / SHORE_APPROACH_WALK_PX_PER_S),
        )
        if away_px >= 15.0
        else SHORE_RETURN_FIRST_PULSE_S
    )
    exp_ux, exp_uy = -back_vx, -back_vy
    return_budget_px = max(
        35.0,
        (away_px if away_px >= 15.0 else math.hypot(approach.cum_dx, approach.cum_dy)) + 20.0,
    )
    max_pulses = (
        1
        if 0.0 < away_px <= 45.0
        else min(SHORE_APPROACH_MAX_PULSES + 1, max(2, approach.moved_pulses + 2))
    )
    prev_frame = frame
    cum_dx = 0.0
    cum_dy = 0.0
    returned_px = 0.0
    moved_back = 0
    stall_streak = 0
    for pulse_idx in range(max_pulses):
        if runtime.stopped:
            break
        dur = first_dur if pulse_idx == 0 else SHORE_RETURN_PULSE_S
        _hold_keys_pulse(adapter, back_keys, dur)
        runtime.sleep(SHORE_APPROACH_SETTLE_S)
        nxt = runtime.capture()
        if nxt is None:
            break
        sdx, sdy = _measure_ground_shift_px(prev_frame, nxt)
        prev_frame = nxt
        cum_dx += sdx
        cum_dy += sdy
        nxt_plan = plan_line_fn(nxt)
        if nxt_plan.found and nxt_plan.dist_to_line_px <= float(done_line_dist_px):
            break
        step_dist = math.hypot(sdx, sdy)
        fwd_shift = sdx * exp_ux + sdy * exp_uy / _SHORE_FORESHORTENING_Y
        returned_px += max(0.0, fwd_shift)
        if returned_px >= return_budget_px:
            break
        if step_dist < SHORE_AIRWALL_STALL_PX or fwd_shift < SHORE_AIRWALL_STALL_PX:
            stall_streak += 1
            if moved_back >= 1 or stall_streak >= SHORE_AIRWALL_CONFIRM_STREAK:
                break
        else:
            stall_streak = 0
            moved_back += 1
    if cum_dx != 0.0 or cum_dy != 0.0:
        skip_zones[:] = shift_skip_zones(
            skip_zones, shift_dx=cum_dx, shift_dy=cum_dy, now=task_time.monotonic()
        )


FishDetectorFn = Callable[[Frame], list[FishShadow]]
PlanLineFn = Callable[[Frame], LineContour2DPlan]
RouteEndMode = Literal["turnaround", "stop"]


def _plan_upcoming_turn_deg(plan: LineContour2DPlan) -> float:
    """Signed turn angle of an upcoming corner/staircase ahead (`>0` right, `<0` left), or `0.0`."""
    if not plan.found or plan.at_dead_end:
        return 0.0
    corner_turn = white_line_corner_turn_deg(plan)
    if corner_turn is not None and abs(corner_turn) >= INLAND_CORNER_TURN_MIN_DEG:
        return float(corner_turn)
    if plan.staircase_like and plan.line_heading_deg is not None and abs(plan.line_heading_deg) >= INLAND_CORNER_TURN_MIN_DEG:
        return float(plan.line_heading_deg)
    if plan.line_heading_deg is not None and abs(plan.line_heading_deg) >= INLAND_CORNER_TURN_MIN_DEG:
        return float(plan.line_heading_deg)
    if abs(plan.preview_bearing_deg) >= INLAND_CORNER_TURN_MIN_DEG:
        return float(plan.preview_bearing_deg)
    return 0.0


def _select_ready_inland_fishes(
    castable: list[FishShadow],
    *,
    frame: Frame,
    seg_res: InlandSegResult | None,
    water_mask: Frame | None,
    approach_shore: bool,
    bank_aware: bool = False,
    allow_corner_rescue: bool = True,
    plan_frame: Callable[[Frame, InlandSegResult | None], LineContour2DPlan],
) -> tuple[list[FishShadow], LineContour2DPlan | None]:
    """Select cast-ready fish, rescuing adjacent-pond fish before an outside corner turns away."""
    ready = [f for f in castable if is_ready_to_cast_inland(f, water_mask=water_mask, bank_aware=bank_aware)]
    if ready or not allow_corner_rescue or not approach_shore or water_mask is None:
        return (ready, None)
    plan = plan_frame(frame, seg_res)
    upcoming_turn_deg = _plan_upcoming_turn_deg(plan)
    if abs(upcoming_turn_deg) < INLAND_CORNER_TURN_MIN_DEG:
        return ([], plan)
    rescued = [
        f
        for f in castable
        if is_ready_to_cast_inland(
            f,
            water_mask=water_mask,
            bank_aware=bank_aware,
            corner_turn_deg=upcoming_turn_deg,
            approach_shore=True,
        )
    ]
    return (rescued, plan)


def _normalize_route_end_mode(raw: object) -> RouteEndMode:
    val = str(raw or "turnaround").strip().lower()
    return "stop" if val == "stop" else "turnaround"


PatrolStrategy = Literal["white_line", "white_line_legacy", "water_edge", "inner_bank"]


def _normalize_patrol_strategy(raw: object) -> PatrolStrategy:
    # Legacy configs/params may still carry "official"; it maps to the default white_line case.
    val = str(raw or "white_line").strip().lower().replace("-", "_")
    if val == "white_line_legacy":
        return "white_line_legacy"
    if val == "water_edge":
        return "water_edge"
    if val == "inner_bank":
        return "inner_bank"
    return "white_line"


def _timed_stop_label(stop_ctrl: FishingStopController) -> str:
    if stop_ctrl.timed_stop() == "no_catch_reached":
        return stop_ctrl.no_catch_reason_label()
    return stop_ctrl.duration_reason_label()


class _ContinuousLinePatrol:
    """Continuous `W` + Pure Pursuit + smart `Shift` sprint controller for white-line routes."""

    def __init__(
        self,
        *,
        plan_fn: PlanLineFn = plan_white_line_contour_2d,
        camera_move_fn: Callable[..., object] | None = None,
        sunrise_h: float = GAME_DEFAULT_SUNRISE_H,
        sunset_h: float = GAME_DEFAULT_SUNSET_H,
        dead_end_confirm_ticks: int = DEAD_END_CONFIRM_TICKS,
    ) -> None:
        self.inner_bank: InnerBankRoute | None = None
        self._plan_fn = plan_fn
        self._cam = (lambda *a, **kw: relative_camera(*a, **kw)) if camera_move_fn is None else camera_move_fn
        self._sunrise_h: float = float(sunrise_h)
        self._sunset_h: float = float(sunset_h)
        self._dead_end_confirm_ticks: int = max(1, int(dead_end_confirm_ticks))
        self.walking: bool = False
        self.walk_seconds: float = 0.0
        self.last_bearing_deg: float = 0.0
        self.straight_ticks: int = 0
        self.missing_ticks: int = 0
        self.dead_end_ticks: int = 0
        self.turnaround_streak: int = 0
        self.last_sprint_toggle_at: float = -999.0
        self.last_sprint_stop_at: float = -999.0
        self.last_sprint_frame: Frame | None = None
        self.currently_sprinting: bool = False
        self.pivot_lock_sign: int = 0
        self._pivot_lock_ticks: int = 0
        self._pivot_cum_dx: int = 0
        self.pivoting: bool = False
        # Last turn-in-place step: (dx, bearing before it, dist_to_line before it, made standing still since the step
        # before and not just after a pause).
        self._last_pivot: tuple[int, float, float, bool] | None = None
        self._last_pivot_corridor: bool = False
        self._last_pivot_mode: Literal["bearing", "heading", "staircase"] = "bearing"
        self._cam_px_per_deg_samples: list[float] = []
        self._fast_px_per_deg: float | None = None
        self._one_shot_done: bool = False
        self._pivot_ticks: int = 0
        self._pivot_flip_streak: int = 0
        self._pivot_last_sign: int = 0
        self._missing_recovery_streak: int = 0
        self._missing_search_step: int = 0
        self._non_progress_search_ticks: int = 0
        # Walking on to a corner: standing `W` speed, steps taken, the last tap (px ahead before it, seconds held,
        # when, made first after a pause), taps in a row that got no nearer, the next leg's slope in each frame since
        # the camera last moved, whether to leave this corner to the usual steering, and whether the character
        # stands at it.
        self._corner_tap_px_per_s: float = CORNER_TAP_PX_PER_S
        self._corner_steps: int = 0
        self._corner_last_tap: tuple[float, float, float, bool] | None = None
        self._corner_stalls: int = 0
        self._corner_slopes: list[float] = []
        self._corner_skip: bool = False
        self.at_corner: bool = False
        self._corner_turn_deg: float | None = None
        # When the last step began, and whether this one follows a pause (`CORNER_PAUSE_S`).
        self._last_step_at: float | None = None
        self._after_pause: bool = False
        self.turn_hint_sign: int = 0
        self._turn_hint_ticks: int = 0
        self._last_seen_straight: bool = False
        self._dead_end_creep_ticks: int = 0
        # Optional water-edge patrol: the planner follows the bank shoreline instead of the
        # painted white line (and falls back to the white line when the bank cannot be locked).
        self.water_edge_mode: bool = False
        self.using_white_fallback: bool = False
        # Classic pre-#896 white-line patrol: pure bearing pursuit without corridor heading/strafe
        # or calibrated one-shot corner turns.
        self.legacy_white_line: bool = False

    @property
    def grid_steps(self) -> int:
        return int(round(self.walk_seconds / STEP_UNIT_S))

    @property
    def preferred_side_sign(self) -> int:
        """Side the planner favors between two arms: the turn in progress, else the bend just seen."""
        if self.pivot_lock_sign != 0:
            return self.pivot_lock_sign
        return self.turn_hint_sign if self._turn_hint_ticks > 0 else 0

    @property
    def cam_px_per_deg(self) -> float | None:
        """Camera `dx` per degree of turn, measured while turning in place; `None` until a few turns are seen."""
        if len(self._cam_px_per_deg_samples) < CAM_CALIBRATION_MIN_SAMPLES:
            return None
        return float(statistics.median(self._cam_px_per_deg_samples))

    def _calibrate_camera(
        self,
        last_pivot: tuple[int, float, float, bool] | None,
        bearing_deg: float,
        dist_to_line_px: float = 0.0,
    ) -> None:
        """Learn `cam_px_per_deg` from the bearing change after a turn in place (the character stood still).

        The first step after walking is left out: the character is still sliding on, which also moves the bearing. So
        are a step from before a pause (fishing, a popup), synthetic ±92°/±95° reacquire bearings, and U-bend target
        jumps where `dist_to_line_px` shifts abruptly.
        """
        if last_pivot is None:
            return
        dx, before, dist_before, standing = last_pivot
        if not standing:
            return
        after = float(bearing_deg)
        if abs(before) >= CAM_CALIBRATION_MAX_SYNTH_BEARING_DEG or abs(after) >= CAM_CALIBRATION_MAX_SYNTH_BEARING_DEG:
            return
        if abs(float(dist_to_line_px) - dist_before) > CAM_CALIBRATION_MAX_DIST_JUMP_PX:
            return
        turned = after - before
        min_turn = max(CAM_CALIBRATION_MIN_TURN_DEG, 3.0 if abs(dx) < 80 else CAM_CALIBRATION_MIN_TURN_DEG)
        if abs(dx) < CAM_CALIBRATION_MIN_DX or abs(turned) < min_turn or dx * turned >= 0.0:
            return
        sample = -dx / turned
        if CAM_CALIBRATION_MIN_PX_PER_DEG <= sample <= CAM_CALIBRATION_MAX_PX_PER_DEG:
            self._cam_px_per_deg_samples = (self._cam_px_per_deg_samples + [sample])[-15:]
            if abs(turned) >= FAST_CALIBRATION_MIN_TURN_DEG:
                self._fast_px_per_deg = sample

    @property
    def _direct_turn_px_per_deg(self) -> float | None:
        return self.cam_px_per_deg if self.cam_px_per_deg is not None else self._fast_px_per_deg

    def _steer_scale(self) -> float:
        ppd = self.cam_px_per_deg
        if ppd is None:
            return 1.0
        return max(1.0, min(STEER_MAX_SCALE, ppd / STEER_REF_PX_PER_DEG))

    def _finish_turn_dx(self, bearing_deg: float) -> int:
        """Camera `dx` for a step that finishes a turn in place: measured once the camera is, else the usual step."""
        ppd = self.cam_px_per_deg
        if ppd is None:
            return white_line_pivot_dx(bearing_deg)
        dx = int(round(float(bearing_deg) * PIVOT_ONE_SHOT_FRACTION * ppd))
        return max(-PIVOT_ONE_SHOT_PIECE_DX, min(PIVOT_ONE_SHOT_PIECE_DX, dx))

    def _one_shot_dx(
        self,
        bearing_deg: float,
        yaw_dx: int,
        last_pivot: tuple[int, float, float, bool] | None,
    ) -> int | None:
        """Camera `dx` that turns most of `bearing_deg` at once, or `None` to take the usual step."""
        b = float(bearing_deg)
        ppd = self.cam_px_per_deg
        if (
            ppd is None
            or self._one_shot_done
            or last_pivot is None
            or last_pivot[0] * b <= 0.0
            or yaw_dx * b <= 0.0
            or abs(b) < PIVOT_ONE_SHOT_MIN_DEG
        ):
            return None
        dx = int(round(abs(b) * PIVOT_ONE_SHOT_FRACTION * ppd))
        if dx <= abs(yaw_dx):
            return None
        return dx if b > 0.0 else -dx

    def _turn_in_pieces(self, runtime: Runtime, dx: int) -> None:
        """Turn the camera by `dx` in moves of at most `PIVOT_ONE_SHOT_PIECE_DX`."""
        sign = 1 if dx > 0 else -1
        left = abs(int(dx))
        while left > 0 and not runtime.stopped:
            piece = min(PIVOT_ONE_SHOT_PIECE_DX, left)
            self._cam(runtime.controller, sign * piece, 0)
            left -= piece
            if left > 0:
                runtime.sleep(PIVOT_ONE_SHOT_PIECE_GAP_S)

    def reset_line_search(self) -> None:
        """Discard the exhausted search budget after an interruption, not after a single noisy frame."""
        self.missing_ticks = 0
        self._missing_recovery_streak = 0
        self._missing_search_step = 0
        self._non_progress_search_ticks = 0

    def _reset_pivot_lock(self) -> None:
        self.pivot_lock_sign = 0
        self._pivot_lock_ticks = 0
        self._pivot_cum_dx = 0

    def _approach_corner(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        frame: Frame,
        plan: LineContour2DPlan,
        *,
        now: float,
        align_camera: bool,
    ) -> tuple[Literal["moved"], float] | None:
        """Walk straight on toward a sharp corner ahead; `None` to steer and turn as usual (see `at_corner`)."""
        last_tap, self._corner_last_tap = self._corner_last_tap, None
        self.at_corner = False
        self._corner_turn_deg = None
        slope = white_line_corner_leg_slope(plan) if (align_camera and not self.pivoting) else None
        # Pale ground beside the line (sand, flowers) pulls a look-ahead point 10-15 px off it in some frames: the next
        # leg then reads tilted, which ~185 px out to the side put the corner 20-50 px off, and one more tap walked past
        # it. The camera stays still through a walk-on (not across a pause), so the leg keeps its slope: take the
        # median of its frames, counting level (a right angle) once.
        slopes = ([] if self._after_pause else self._corner_slopes) + ([] if slope is None else [slope])
        self._corner_slopes = []
        med_slope = statistics.median([*slopes, 0.0])
        ahead = None if slope is None else white_line_corner_ahead_px(plan, leg_slope=med_slope)
        if ahead is None:
            self._corner_steps = 0
            self._corner_stalls = 0
            self._corner_skip = False
            return None
        # A tap from before a pause (fishing, a popup) says nothing about this frame, nor the first one after a pause
        # about being held up or the speed (`CORNER_PAUSE_S`).
        if last_tap is not None and now - last_tap[2] <= CORNER_TAP_FRESH_S and not last_tap[3]:
            before, held_s, _, _ = last_tap
            moved = before - ahead
            if moved < CORNER_MIN_PROGRESS_PX:
                # Held up: turn from here as before. A single such tap is tapped on from this frame's reading.
                self._corner_stalls += 1
                if self._corner_stalls >= CORNER_STALL_TAPS:
                    self._corner_skip = True
            else:
                self._corner_stalls = 0
                sample = max(CORNER_TAP_PX_PER_S_MIN, min(CORNER_TAP_PX_PER_S_MAX, moved / held_s))
                self._corner_tap_px_per_s = 0.5 * (self._corner_tap_px_per_s + sample)
        if self._corner_skip or ahead > CORNER_MAX_AHEAD_PX:
            return None
        # Close enough: one more tap would end farther past the corner than this is short of it.
        if ahead <= CORNER_ARRIVED_PX:
            self.at_corner = True
            self._corner_turn_deg = white_line_corner_turn_deg(plan, leg_slope=med_slope)
            return None
        self._corner_steps += 1
        if self._corner_steps > CORNER_MAX_STEPS:
            self._corner_skip = True
            return None
        self._corner_slopes = slopes
        if self._corner_steps == 1:
            runtime.log("前方白线拐弯，先走到拐点再原地转向。", detail=True)
        self.last_bearing_deg = plan.bearing_deg
        self._reset_pivot_lock()
        self.straight_ticks = 0
        self.sync_sprint(runtime, adapter, frame, now, want=False)
        if self.walking:
            # Still walking since the frame was taken: stop and look again standing still.
            self.stop_walk(adapter)
            runtime.sleep(CORNER_SETTLE_S)
            return ("moved", 30.0)
        held_s = max(CORNER_TAP_MIN_S, min(CORNER_TAP_MAX_S, ahead / self._corner_tap_px_per_s))
        self.start_walk(adapter)
        adapter.wait(held_s, restore=False)
        self.stop_walk(adapter)
        self.walk_seconds += held_s
        self._corner_last_tap = (ahead, held_s, float(now), self._after_pause)
        runtime.sleep(CORNER_SETTLE_S)  # Let the glide end before the next frame measures it.
        return ("moved", held_s * self._corner_tap_px_per_s)

    def _walk_with_lateral_trim(
        self,
        adapter: ForegroundInput,
        dur: float,
        trim_key: str | None,
        trim_s: float,
    ) -> None:
        """Keep `W` held for `dur`, overlaying `A`/`D` for `trim_s` to slide parallel onto the white line."""
        if trim_key is None or trim_s < LATERAL_TRIM_MIN_S * 0.5:
            adapter.wait(dur, restore=False)
            return
        hold_side = min(float(dur), max(LATERAL_TRIM_MIN_S, float(trim_s)))
        side_b = adapter.bindings.get(trim_key)
        adapter._down(side_b)
        try:
            adapter.wait(hold_side, restore=False)
        finally:
            release_binding(adapter, side_b)
        rem = float(dur) - hold_side
        if rem > 0.005:
            adapter.wait(rem, restore=False)

    def _compute_lateral_trim(
        self,
        signed_lateral_px: float,
        *,
        on_staircase: bool,
        tick_s: float,
        careful: bool,
        from_rest: bool,
    ) -> tuple[str | None, float, float]:
        """Return `(trim_key, trim_s, step_dur)` to slide onto the white line without twisting camera yaw."""
        base_dur = max(float(tick_s), CAREFUL_PULSE_S) if (careful and from_rest) else float(tick_s)
        deadband = STAIRCASE_LATERAL_DEADBAND_PX if on_staircase else HEADING_LATERAL_DEADBAND_PX
        lat = float(signed_lateral_px)
        if abs(lat) <= deadband:
            return (None, 0.0, base_dur)
        trim_key = "left" if lat < 0.0 else "right"
        need_s = max(LATERAL_TRIM_MIN_S, (abs(lat) - 10.0) / LATERAL_TRIM_GROUND_PX_PER_S)
        dur = min(LATERAL_TRIM_MAX_TICK_S, max(base_dur, need_s)) if (not careful and abs(lat) > 45.0) else base_dur
        return (trim_key, min(dur, need_s), dur)

    def _note_plan(self, plan: LineContour2DPlan) -> None:
        """Remember the latest bend direction and whether the line ran on ahead (for losses and ends)."""
        stair_head = plan.line_heading_deg if plan.line_heading_deg is not None else plan.corridor_bearing_deg
        if plan.staircase_like and stair_head is not None:
            b = pb = float(stair_head)
        elif plan.line_heading_deg is not None:
            b = float(plan.line_heading_deg)
            pb = float(plan.preview_bearing_deg)
        else:
            b = float(plan.bearing_deg)
            pb = float(plan.preview_bearing_deg)
        if abs(pb) >= TURN_HINT_PREVIEW_DEG or abs(b) >= TURN_HINT_BEARING_DEG:
            bend = pb if abs(pb) >= abs(b) else b
            self.turn_hint_sign = 1 if bend > 0.0 else -1
            self._turn_hint_ticks = TURN_HINT_TICKS
        elif abs(b) <= 15.0 and abs(pb) <= 22.0:
            self.turn_hint_sign = 0
            self._turn_hint_ticks = 0
        elif self._turn_hint_ticks > 0:
            self._turn_hint_ticks -= 1
        self._last_seen_straight = abs(b) <= 12.0 and abs(pb) <= 18.0 and float(plan.reach_px) >= 235.0
        if abs(b) <= 12.0 and abs(pb) <= 18.0:
            self._dead_end_creep_ticks = DEAD_END_CREEP_STRAIGHT_TICKS
        elif abs(b) <= 35.0 and abs(pb) <= 45.0:
            self._dead_end_creep_ticks = DEAD_END_CREEP_TICKS
        else:
            self._dead_end_creep_ticks = 0

    def _pulse_forward(self, adapter: ForegroundInput, tick_s: float) -> float:
        """Walk one pulse and let go, so the next capture and inference happen standing still."""
        from_rest = not self.walking
        self.start_walk(adapter)
        dur = max(float(tick_s), CAREFUL_PULSE_S) if from_rest else float(tick_s)
        adapter.wait(dur, restore=False)
        self.stop_walk(adapter)
        self.walk_seconds += dur
        return dur

    def light_description(self, light: LineLight) -> str:
        return light_zh(light, self._sunrise_h, self._sunset_h)

    def refresh_lighting(self) -> LineLight:
        light = line_light(game_hour_now(), self._sunrise_h, self._sunset_h)
        set_line_light(light)
        return light

    def resume_from_shore(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        approach: _ShoreApproachResult,
        plan_line_fn: PlanLineFn,
        skip_zones: list[SkipZone],
    ) -> None:
        """Start the next walking leg with a short lateral trim, leaving forward held for patrol."""
        if runtime.stopped or not approach.keys:
            return
        if approach.moved_pulses == 0 and math.hypot(approach.cum_dx, approach.cum_dy) < 15.0:
            return
        frame = runtime.capture()
        if frame is None:
            return
        plan = plan_line_fn(frame)
        back_keys = tuple(_OPPOSITE_MOVE_KEY[k] for k in approach.keys if k in _OPPOSITE_MOVE_KEY)
        back_vx, back_vy = _shore_move_dir_unit(back_keys)
        away_px = approach.cum_dx * back_vx + approach.cum_dy * back_vy / _SHORE_FORESHORTENING_Y
        # Barely stepped off the white line (e.g. <= 28 px) and the route ahead is clear: skip
        # blind reverse pulses so an upcoming bend/staircase does not push the character off-line.
        if (
            away_px <= 28.0
            and math.hypot(approach.cum_dx, approach.cum_dy) <= 32.0
            and plan.found
            and not plan.at_dead_end
            and not (self.pivoting or self.at_corner or self._corner_last_tap is not None)
        ):
            return
        offset = white_line_rejoin_offset_px(plan)
        # Only peel away from the bank. A line across the water or a turn already in
        # progress needs the original recovery before the normal corner controller runs.
        side = "left" if offset is not None and offset < 0 else "right"
        if (
            offset is None or _OPPOSITE_MOVE_KEY[side] not in approach.keys
            or self.pivoting or self.at_corner or self._corner_last_tap is not None
        ):
            _return_to_white_line(
                runtime, adapter, approach, plan_line_fn=plan_line_fn, skip_zones=skip_zones,
                observation=(frame, plan),
            )
            return
        if abs(offset) <= SHORE_RETURN_DONE_LINE_DIST_PX:
            return
        # Aim inside the usual return tolerance, accounting for diagonal speed normalization.
        trim = abs(offset) - SHORE_RETURN_DONE_LINE_DIST_PX / 2
        duration = min(
            SHORE_RETURN_MAX_FIRST_PULSE_S,
            math.sqrt(2) * trim / SHORE_APPROACH_WALK_PX_PER_S,
        )
        self.straight_ticks = 0
        self.last_bearing_deg = 0.0
        self._last_pivot = None
        self.start_walk(adapter)
        _hold_keys_pulse(adapter, (side,), duration)
        self.walk_seconds += duration
        if skip_zones and not runtime.stopped:
            after = runtime.capture()
            if after is not None:
                dx, dy = _measure_ground_shift_px(frame, after)
                skip_zones[:] = shift_skip_zones(skip_zones, shift_dx=dx, shift_dy=dy, now=task_time.monotonic())

    def start_walk(self, adapter: ForegroundInput) -> None:
        if self.walking:
            return
        adapter.check()
        adapter._down(adapter.bindings.get("forward"))
        self.walking = True

    def stop_walk(self, adapter: ForegroundInput) -> None:
        if not self.walking:
            return
        release_binding(adapter, adapter.bindings.get("forward"))
        self.walking = False

    def sync_sprint(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        frame: Frame,
        now: float,
        *,
        want: bool,
    ) -> bool:
        if runtime.stopped or frame is self.last_sprint_frame:
            return False
        sprinting_now = _safe_is_sprinting(
            frame, horizontal_scale=getattr(runtime, "capture_horizontal_scale", 1.0)
        )
        self.currently_sprinting = sprinting_now
        if sprinting_now == want:
            return False
        if want and (now - self.last_sprint_toggle_at) < 1.8:
            return False
        if (not want) and (now - self.last_sprint_stop_at) < 0.40:
            return False
        if not adapter.foreground():
            return False

        sprint_b = adapter.bindings.get("sprint")
        bind = sprint_b if sprint_b.kind == "key" else _LSHIFT_BINDING
        adapter._down(bind)
        try:
            wall_time.sleep(0.04)
        finally:
            release_binding(adapter, bind)
        self.last_sprint_frame = frame
        self.last_sprint_toggle_at = now
        if not want:
            self.last_sprint_stop_at = now
        self.currently_sprinting = want
        runtime.log(f"鱼塘沿线巡逻自动{'开启' if want else '退出'}奔跑。", detail=True)
        return True

    def restore_pitch_quick(self, runtime: Runtime, adapter: ForegroundInput) -> None:
        pitch_to_top_down(runtime, adapter, steps=3, dy_step=180, camera_move_fn=self._cam)

    def startup(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        *,
        align_camera: bool,
    ) -> tuple[bool, str, Frame | None, LineLight]:
        light = self.refresh_lighting()
        pitch_to_top_down(runtime, adapter, camera_move_fn=self._cam)
        if runtime.stopped:
            return (False, "stopped", None, light)
        frame = runtime.capture()
        if frame is None:
            return (False, "empty_frame", None, light)
        ensure_walk_mode(runtime, adapter, frame)

        plan = self._plan_fn(frame)
        if self.inner_bank is not None:
            if not plan.found and not self.inner_bank.rejoin_dx:
                runtime.log("未找到环塘内岸。请站在中央陆地靠水的一侧，将镜头朝向沿岸前进的方向。")
                return (False, "no_start_bank", frame, light)
            self.last_bearing_deg = plan.bearing_deg
            return (True, "", frame, light)
        # If starting sideways or at a dead end, smoothly rotate up to 360° to lock onto a forward ribbon.
        if (not plan.found or plan.at_dead_end or abs(plan.bearing_deg) > 40.0) and align_camera:
            scanned = 0
            self.pivot_lock_sign = (
                (1 if plan.bearing_deg >= 0.0 else -1)
                if (plan.found and not plan.at_dead_end and abs(plan.bearing_deg) > 40.0)
                else 1
            )
            self._pivot_lock_ticks = 0
            prev_startup_bearing: float | None = None
            startup_flips = 0
            while scanned < 24 and not runtime.stopped:
                if plan.found and not plan.at_dead_end and abs(plan.bearing_deg) <= 22.0 and plan.reach_px >= 90.0:
                    break
                if plan.found and not plan.at_dead_end:
                    if prev_startup_bearing is not None and prev_startup_bearing * plan.bearing_deg < 0.0:
                        startup_flips += 1
                    else:
                        startup_flips = 0
                    prev_startup_bearing = float(plan.bearing_deg)
                    gain = self.cam_px_per_deg * 0.85 if self.cam_px_per_deg is not None else 5.0
                    damp = 0.5 ** startup_flips
                    dx = int(max(-240, min(240, round(plan.bearing_deg * gain * damp))))
                    if (
                        startup_flips == 0
                        and self.pivot_lock_sign != 0
                        and abs(plan.bearing_deg) > 40.0
                        and dx * self.pivot_lock_sign < 0
                    ):
                        dx = self.pivot_lock_sign * max(160, abs(dx))
                    min_step = PIVOT_DAMPED_MIN_DX if startup_flips > 0 else 24
                    if abs(dx) < min_step:
                        dx = min_step if plan.bearing_deg >= 0.0 else -min_step
                else:
                    prev_startup_bearing = None
                    startup_flips = 0
                    dx = 210 * (self.pivot_lock_sign if self.pivot_lock_sign != 0 else 1)
                prev_plan = plan
                self._cam(runtime.controller, dx, 0)
                runtime.sleep(0.07)
                scanned += 1
                nxt = runtime.capture()
                if nxt is None:
                    return (False, "empty_frame", None, light)
                frame = nxt
                plan = self._plan_fn(frame)
                if (
                    prev_plan.found and not prev_plan.at_dead_end and plan.found and not plan.at_dead_end
                    and not prev_plan.staircase_like and not plan.staircase_like
                ):
                    self._calibrate_camera(
                        (int(dx), float(prev_plan.bearing_deg), float(prev_plan.dist_to_line_px), True),
                        plan.bearing_deg,
                        plan.dist_to_line_px,
                    )
            self.pivot_lock_sign = 0
            self._pivot_lock_ticks = 0
            pitch_to_top_down(runtime, adapter, steps=2, dy_step=160, camera_move_fn=self._cam)

        if not plan.found or plan.at_dead_end:
            if self.water_edge_mode and not self.using_white_fallback:
                runtime.log(
                    "未在角色前方识别到可跟随的水域岸线（也未能回退到白线）。水岸寻路依靠识别"
                    "水面后向岸内偏移约 "
                    f"{WATER_EDGE_STANDOFF_PX:.0f}px 作为行走线；请站在鱼塘岸边的巡逻路上、"
                    "确认镜头能看到水面与岸线后重试。"
                )
            else:
                runtime.log(
                    "未在角色脚下找到白线。鱼塘自动钓鱼需要在鱼塘岸边铺设「耕种土路」并在路中间印上"
                    "「印花 → 绿茵场」白线（可铺成环湖闭环，也可沿湖岸铺成往返折返线）；"
                    "请站在白线上并确认前方一段不被树冠挡住后重试。"
                )
            return (False, "no_start_line", frame, light)
        if not align_camera and abs(plan.bearing_deg) > 45.0:
            if self.water_edge_mode:
                runtime.log("水岸线没有朝屏幕上方延伸，且未开启自动转镜头：请把镜头转到岸线朝前的方向再启动。")
            else:
                runtime.log("白线没有朝屏幕上方延伸，且未开启自动转镜头：请把镜头转到白线朝前的方向再启动。")
            return (False, "no_camera", frame, light)

        self.last_bearing_deg = plan.bearing_deg
        return (True, "", frame, light)

    def step(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        frame: Frame,
        plan: LineContour2DPlan,
        *,
        now: float,
        align_camera: bool,
        loop_at_end: bool,
        has_fish_candidate: bool,
        enable_sprint: bool,
        tick_s: float = PATROL_TICK_S,
    ) -> tuple[Literal["moved", "pivoted", "turned_around", "route_end", "corner_needs_camera", "line_lost"], float]:
        """Execute one continuous Pure Pursuit step; returns `(status, approx_forward_px)`."""
        last_pivot, self._last_pivot = self._last_pivot, None
        last_pivot_mode, self._last_pivot_mode = self._last_pivot_mode, "bearing"
        self._last_pivot_corridor = False
        self._after_pause = self._last_step_at is not None and float(now) - self._last_step_at > CORNER_PAUSE_S
        self._last_step_at = float(now)
        if self._after_pause:
            # Fishing or a popup since the last step may have moved the camera or the character: the bearing now is
            # not that step's doing. A turn under way still ends standing, but starts again with the usual step.
            last_pivot = None
            self._one_shot_done = False
            self._reset_pivot_lock()
        if not self.pivoting:
            self._one_shot_done = False
            self._pivot_ticks = 0
            self._pivot_flip_streak = 0
            self._pivot_last_sign = 0
        if plan.at_dead_end:
            self._corner_last_tap = None
            self._corner_slopes = []
            self._reset_pivot_lock()
            self.pivoting = False
            self._pivot_ticks = 0
            self._pivot_flip_streak = 0
            self._pivot_last_sign = 0
            self.dead_end_ticks += 1
            self.straight_ticks = 0
            self.sync_sprint(runtime, adapter, frame, now, want=False)
            if self.dead_end_ticks <= self._dead_end_creep_ticks:
                self._pulse_forward(adapter, tick_s)
                return ("moved", 30.0)
            if self.dead_end_ticks < max(self._dead_end_confirm_ticks, self._dead_end_creep_ticks + 1):
                self.stop_walk(adapter)
                runtime.sleep(0.06)
                return ("pivoted", 0.0)
            self.stop_walk(adapter)
            if loop_at_end:
                if not align_camera:
                    return ("corner_needs_camera", 0.0)
                if self.turnaround_streak >= MAX_TURNAROUND_STREAK:
                    return ("route_end", 0.0)
                self.turnaround_streak += 1
                self.dead_end_ticks = 0
                self.reset_line_search()
                self.last_bearing_deg = 0.0
                runtime.log("已到达白线终点，平滑旋转 180° 掉头沿白线往返巡逻。", detail=True)
                # Past a corner the leg ahead is on the side of the bend; a plain end turns either way.
                smooth_white_line_turnaround(
                    runtime,
                    adapter,
                    plan_fn=self._plan_fn,
                    camera_move_fn=self._cam,
                    turn_sign=self.preferred_side_sign or 1,
                    px_per_deg=self.cam_px_per_deg,
                )
                # Facing back now: the bend and the straight seen before are behind the character.
                self.turn_hint_sign = 0
                self._turn_hint_ticks = 0
                self._last_seen_straight = False
                self._dead_end_creep_ticks = 0
                return ("turned_around", 0.0)
            return ("route_end", 0.0)

        self.dead_end_ticks = 0
        if not plan.found:
            self._corner_last_tap = None
            self._corner_slopes = []
            self._reset_pivot_lock()
            self.pivoting = False
            self._pivot_ticks = 0
            self._pivot_flip_streak = 0
            self._pivot_last_sign = 0
            self.missing_ticks += 1
            if self.missing_ticks == 1 and self.water_edge_mode:
                runtime.log("【水岸巡逻】前方水域岸线暂未锁定（水域分割缺口或遮挡），先停步观察再小幅摆头找岸线。", detail=True)
            self.straight_ticks = 0
            self.sync_sprint(runtime, adapter, frame, now, want=False)
            if self.water_edge_mode:
                # Never walk blind toward unknown ground (the pond lies right beside the bank):
                # hold position, wait for the next frame, then peek left/right.
                self.stop_walk(adapter)
                if self.missing_ticks <= 6:
                    runtime.sleep(0.07)
                    return ("pivoted", 0.0)
                if align_camera and self.missing_ticks <= 10:
                    peek_dx = 110 if (self.missing_ticks % 2 == 1) else -140
                    self._cam(runtime.controller, peek_dx, 0)
                    runtime.sleep(0.07)
                    return ("pivoted", 0.0)
                if self.missing_ticks > MAX_MISSING_LINE_TICKS:
                    return ("line_lost", 0.0)
                runtime.sleep(0.06)
                return ("pivoted", 0.0)
            self._missing_recovery_streak = 0
            self._non_progress_search_ticks += 1
            if self.inner_bank is None and self._last_seen_straight and self.missing_ticks <= BLIND_WALK_TICKS:
                # A brief dropout on a long straight: the line is still under the character.
                self._pulse_forward(adapter, tick_s)
                return ("moved", 26.0)
            self.stop_walk(adapter)
            if self.missing_ticks > MAX_MISSING_LINE_TICKS or self._non_progress_search_ticks > MAX_NON_PROGRESS_SEARCH_TICKS:
                return ("line_lost", 0.0)
            if align_camera and self.missing_ticks <= 10:
                # Lost on a bend (overshot it): look round toward the bend. Lost on a straight: progressive sector
                # sweep instead of alternating left-right head shaking.
                hint = self.preferred_side_sign
                if hint != 0:
                    peek_dx = hint * SEARCH_STEP_DX
                else:
                    base_step = (
                        max(90, min(240, int(round(18.0 * self.cam_px_per_deg))))
                        if self.cam_px_per_deg is not None
                        else 140
                    )
                    idx = min(self._missing_search_step, len(_MISSING_SECTOR_SWEEP_STEPS) - 1)
                    peek_dx = _MISSING_SECTOR_SWEEP_STEPS[idx] * base_step
                    self._missing_search_step += 1
                self._cam(runtime.controller, peek_dx, 0)
                runtime.sleep(0.07)
                return ("pivoted", 0.0)
            runtime.sleep(0.06)
            return ("pivoted", 0.0)

        if self.missing_ticks > 0 or self._non_progress_search_ticks > 0:
            if abs(plan.bearing_deg) <= MISSING_LINE_STABLE_BEARING_DEG:
                self._missing_recovery_streak += 1
                if self._missing_recovery_streak >= MISSING_LINE_RESET_STREAK:
                    self.missing_ticks = 0
                    self._missing_search_step = 0
                else:
                    self.missing_ticks = max(0, self.missing_ticks - 1)
            else:
                self._missing_recovery_streak = 0
                self.missing_ticks = max(0, self.missing_ticks - 1)
                self._non_progress_search_ticks += 1
                if self._non_progress_search_ticks > MAX_NON_PROGRESS_SEARCH_TICKS:
                    self.stop_walk(adapter)
                    return ("line_lost", 0.0)
        if plan.reach_px >= 120.0:
            self.turnaround_streak = 0
        self._note_plan(plan)
        if self.inner_bank is None:
            approach = self._approach_corner(runtime, adapter, frame, plan, now=now, align_camera=align_camera)
            if approach is not None:
                self.reset_line_search()
                return approach

        stair_heading = plan.line_heading_deg if plan.line_heading_deg is not None else plan.corridor_bearing_deg
        on_staircase = (not self.legacy_white_line) and bool(plan.staircase_like and stair_heading is not None)
        on_heading = (
            (not self.legacy_white_line)
            and (not on_staircase)
            and (plan.line_heading_deg is not None)
            and (not self.at_corner)
            and (white_line_corner_leg_slope(plan) is None)
        )
        ctrl_mode: Literal["bearing", "heading", "staircase"] = (
            "staircase" if on_staircase else ("heading" if on_heading else "bearing")
        )
        if on_staircase and stair_heading is not None:
            ctrl_bearing = float(stair_heading)
        elif on_heading and plan.line_heading_deg is not None:
            ctrl_bearing = float(plan.line_heading_deg)
        else:
            ctrl_bearing = float(plan.bearing_deg)

        if last_pivot_mode != ctrl_mode:
            last_pivot = None
        else:
            self._calibrate_camera(last_pivot, ctrl_bearing, plan.dist_to_line_px)

        direct_turn_dx: int | None = None
        can_direct_after_pause = self.cam_px_per_deg is not None and abs(ctrl_bearing) >= 25.0
        if on_staircase:
            if abs(ctrl_bearing) >= STAIRCASE_ALIGN_ENTER_DEG:
                need_pivot = True
                yaw_dx = white_line_pivot_dx(ctrl_bearing)
                eff_ppd = self._direct_turn_px_per_deg
                if (
                    eff_ppd is not None
                    and not self._one_shot_done
                    and (not self._after_pause or can_direct_after_pause)
                    and self._pivot_flip_streak == 0
                ):
                    cand_dx = int(round(abs(ctrl_bearing) * STAIRCASE_DIRECT_TURN_FRACTION * eff_ppd))
                    if cand_dx > abs(yaw_dx):
                        direct_turn_dx = cand_dx if ctrl_bearing > 0.0 else -cand_dx
            elif self.pivoting and abs(ctrl_bearing) > STAIRCASE_ALIGN_EXIT_DEG:
                need_pivot, yaw_dx = True, self._finish_turn_dx(ctrl_bearing)
            else:
                need_pivot = False
                if abs(ctrl_bearing) <= STAIRCASE_STEER_DEADBAND_DEG:
                    yaw_dx = 0
                elif self.cam_px_per_deg is not None:
                    raw = int(round(ctrl_bearing * HEADING_WALK_GAIN_FRACTION * self.cam_px_per_deg))
                    raw = max(-HEADING_WALK_MAX_DX, min(HEADING_WALK_MAX_DX, raw))
                    yaw_dx = raw if abs(raw) >= 12 else 0
                else:
                    _, yaw_dx = white_line_steer_step(ctrl_bearing, self.last_bearing_deg, scale=self._steer_scale())
        elif on_heading:
            exit_deg = HEADING_ALIGN_EXIT_DEG
            if abs(ctrl_bearing) >= HEADING_ALIGN_ENTER_DEG:
                need_pivot = True
                yaw_dx = white_line_pivot_dx(ctrl_bearing)
                eff_ppd = self._direct_turn_px_per_deg
                if (
                    eff_ppd is not None
                    and not self._one_shot_done
                    and (not self._after_pause or can_direct_after_pause)
                    and self._pivot_flip_streak == 0
                ):
                    cand_dx = int(round(abs(ctrl_bearing) * PIVOT_ONE_SHOT_FRACTION * eff_ppd))
                    if cand_dx > abs(yaw_dx):
                        direct_turn_dx = cand_dx if ctrl_bearing > 0.0 else -cand_dx
            elif self.pivoting and abs(ctrl_bearing) > exit_deg:
                need_pivot, yaw_dx = True, self._finish_turn_dx(ctrl_bearing)
            else:
                need_pivot = False
                if abs(ctrl_bearing) <= HEADING_STEER_DEADBAND_DEG:
                    yaw_dx = 0
                elif self.cam_px_per_deg is not None:
                    raw = int(round(ctrl_bearing * HEADING_WALK_GAIN_FRACTION * self.cam_px_per_deg))
                    raw = max(-HEADING_WALK_MAX_DX, min(HEADING_WALK_MAX_DX, raw))
                    yaw_dx = raw if abs(raw) >= 12 else 0
                else:
                    _, yaw_dx = white_line_steer_step(ctrl_bearing, self.last_bearing_deg, scale=self._steer_scale())
        else:
            need_pivot, yaw_dx = white_line_steer_step(plan.bearing_deg, self.last_bearing_deg, scale=self._steer_scale())
            exit_deg = PIVOT_EXIT_DEG if self.cam_px_per_deg is None else PIVOT_EXIT_MEASURED_DEG
            if self.inner_bank is not None and abs(plan.bearing_deg) > 34.0:
                # Finish a sharp bend at rest instead of walking out onto the divider.
                need_pivot, yaw_dx = True, self._finish_turn_dx(plan.bearing_deg)
            if not need_pivot and (self.pivoting or self.at_corner) and abs(plan.bearing_deg) > exit_deg:
                # Finish the turn standing still instead of walking off diagonally at up to 58 deg; at a corner walked on
                # to, turn there even when it is not quite that sharp.
                need_pivot, yaw_dx = True, self._finish_turn_dx(plan.bearing_deg)
            if not self.legacy_white_line and need_pivot and self.at_corner and self._corner_turn_deg is not None:
                corner_deg = float(self._corner_turn_deg)
                eff_ppd = self._direct_turn_px_per_deg
                if (
                    eff_ppd is not None
                    and not self._one_shot_done
                    and not self._after_pause
                    and self._pivot_flip_streak == 0
                ):
                    cand_dx = int(round(abs(corner_deg) * CORNER_DIRECT_TURN_FRACTION * eff_ppd))
                    if cand_dx > abs(yaw_dx):
                        direct_turn_dx = cand_dx if corner_deg > 0.0 else -cand_dx
                elif eff_ppd is None and abs(corner_deg) >= 55.0:
                    yaw_dx = CORNER_PROBE_DX if corner_deg > 0.0 else -CORNER_PROBE_DX
        self.last_bearing_deg = ctrl_bearing
        if need_pivot:
            if not align_camera:
                self._reset_pivot_lock()
                self.pivoting = False
                self._pivot_ticks = 0
                self._pivot_flip_streak = 0
                self._pivot_last_sign = 0
                self.stop_walk(adapter)
                return ("corner_needs_camera", 0.0)
            cur_sign = 1 if ctrl_bearing >= 0.0 else -1
            if self.pivoting and self._pivot_last_sign != 0 and cur_sign != self._pivot_last_sign:
                self._pivot_flip_streak += 1
            elif not self.pivoting:
                self._pivot_ticks = 0
                self._pivot_flip_streak = 0
            self._pivot_ticks += 1
            # Escape breaker: prevent infinite in-place oscillation if mouse sensitivity / lag causes a limit cycle.
            if self.pivoting and (
                (
                    self._pivot_flip_streak >= 1
                    and abs(ctrl_bearing) <= 12.0
                )
                or (
                    self._pivot_flip_streak >= PIVOT_ESCAPE_FLIP_STREAK
                    and abs(ctrl_bearing) <= PIVOT_ESCAPE_FLIP_MAX_BEARING_DEG
                )
                or (
                    self._pivot_ticks >= PIVOT_ESCAPE_MAX_TICKS
                    and abs(ctrl_bearing) <= PIVOT_ESCAPE_MAX_BEARING_DEG
                )
            ):
                need_pivot = False
                yaw_dx = 0
        if need_pivot:
            if abs(ctrl_bearing) <= 20.0:
                self._reset_pivot_lock()
            elif self.pivot_lock_sign == 0:
                self.pivot_lock_sign = 1 if ctrl_bearing >= 0.0 else -1
                self._pivot_lock_ticks = 0
                self._pivot_cum_dx = 0
            if self.pivot_lock_sign != 0:
                self._pivot_lock_ticks += 1
            if self.pivot_lock_sign != 0 and yaw_dx * self.pivot_lock_sign < 0:
                # Only hold monotonic direction during genuine ~80-90° symmetric horizontal-line
                # flip-flops within a single corner budget (~700 dx / <= 5 ticks). Beyond that,
                # unlock immediately so Z-bends (L->R) or slight 90° overshoots NEVER spin 180°!
                if abs(ctrl_bearing) >= 75.0 and self._pivot_cum_dx < 700 and self._pivot_lock_ticks <= 5:
                    yaw_dx = self.pivot_lock_sign * max(160, abs(yaw_dx))
                else:
                    self.pivot_lock_sign = 1 if ctrl_bearing >= 0.0 else -1
                    self._pivot_lock_ticks = 1
                    self._pivot_cum_dx = 0
            if self._pivot_flip_streak > 0:
                damp = 0.5 ** self._pivot_flip_streak
                damped = int(round(yaw_dx * damp))
                if abs(damped) < PIVOT_DAMPED_MIN_DX:
                    damped = PIVOT_DAMPED_MIN_DX if yaw_dx >= 0 else -PIVOT_DAMPED_MIN_DX
                yaw_dx = damped
                one_shot_dx = None
            elif direct_turn_dx is not None:
                one_shot_dx = direct_turn_dx
            else:
                one_shot_dx = self._one_shot_dx(ctrl_bearing, yaw_dx, last_pivot)
            if one_shot_dx is not None:
                yaw_dx = one_shot_dx
            self._pivot_cum_dx += abs(yaw_dx)
            if self._pivot_lock_ticks >= 6 or self._pivot_cum_dx >= 900:
                self._reset_pivot_lock()
            # Left out of the camera measure like the first step after walking: just after a pause the character
            # may still be settling where fishing left it.
            standing = (self.pivoting or self.at_corner) and not self._after_pause
            self.pivoting = True
            self._pivot_last_sign = 1 if ctrl_bearing >= 0.0 else -1
            self.stop_walk(adapter)
            self.straight_ticks = 0
            self.sync_sprint(runtime, adapter, frame, now, want=False)
            if one_shot_dx is not None:
                self._one_shot_done = True
                self._turn_in_pieces(runtime, yaw_dx)
            else:
                self._cam(runtime.controller, yaw_dx, 0)
            self._last_pivot = (int(yaw_dx), float(ctrl_bearing), float(plan.dist_to_line_px), standing)
            self._last_pivot_mode = ctrl_mode
            self._last_pivot_corridor = on_staircase
            runtime.sleep(PIVOT_ONE_SHOT_SETTLE_S if one_shot_dx is not None else PIVOT_SETTLE_S)
            return ("pivoted", 0.0)

        self.pivoting = False
        self._pivot_ticks = 0
        self._pivot_flip_streak = 0
        self._pivot_last_sign = 0
        self.missing_ticks = 0
        self._missing_recovery_streak = 0
        self._missing_search_step = 0
        self._non_progress_search_ticks = 0
        if abs(ctrl_bearing) <= 38.0:
            self._reset_pivot_lock()

        if on_staircase:
            careful = plan.reach_px < CAREFUL_REACH_PX or abs(ctrl_bearing) >= STAIRCASE_ALIGN_ENTER_DEG
        elif on_heading:
            far_bend = abs(float(plan.preview_bearing_deg) - float(plan.bearing_deg)) >= 22.0
            careful = (
                abs(ctrl_bearing) >= CAREFUL_BEARING_DEG
                or far_bend
                or plan.reach_px < CAREFUL_REACH_PX
            )
        else:
            careful = (
                abs(plan.preview_bearing_deg) >= CAREFUL_PREVIEW_DEG
                or abs(plan.bearing_deg) >= CAREFUL_BEARING_DEG
                or plan.reach_px < CAREFUL_REACH_PX
            )
        from_rest = not self.walking
        self.start_walk(adapter)
        if on_staircase:
            if (
                abs(ctrl_bearing) <= 9.0
                and abs(plan.signed_lateral_px) <= 65.0
                and plan.dist_to_line_px <= 65.0
                and plan.reach_px >= 285.0
            ):
                self.straight_ticks += 1
            else:
                self.straight_ticks = 0
        elif on_heading:
            if (
                abs(ctrl_bearing) <= 10.0
                and abs(plan.signed_lateral_px) <= 55.0
                and abs(float(plan.preview_bearing_deg) - float(plan.bearing_deg)) <= 16.0
                and plan.dist_to_line_px <= 75.0
                and plan.reach_px >= 235.0
            ):
                self.straight_ticks += 1
            else:
                self.straight_ticks = 0
        elif (
            abs(plan.bearing_deg) <= 10.0
            and abs(plan.preview_bearing_deg) <= 16.0
            and plan.dist_to_line_px <= 75.0
            and plan.reach_px >= 235.0
        ):
            self.straight_ticks += 1
        else:
            self.straight_ticks = 0

        want_sprint = enable_sprint and should_white_line_sprint(
            walking=self.walking,
            plan=plan,
            has_fish_candidate=has_fish_candidate,
            turn_in_place=False,
            stall_ticks=0,
            currently_sprinting=self.currently_sprinting,
            straight_ticks=self.straight_ticks,
        )
        self.sync_sprint(runtime, adapter, frame, now, want=want_sprint)
        if yaw_dx != 0 and align_camera:
            self._cam(runtime.controller, yaw_dx, 0)
        if on_staircase or on_heading:
            trim_key, trim_s, dur = self._compute_lateral_trim(
                plan.signed_lateral_px,
                on_staircase=on_staircase,
                tick_s=tick_s,
                careful=careful,
                from_rest=from_rest,
            )
            self._walk_with_lateral_trim(adapter, dur, trim_key, trim_s)
        else:
            dur = max(float(tick_s), CAREFUL_PULSE_S) if (careful and from_rest) else float(tick_s)
            adapter.wait(dur, restore=False)
        if careful:
            self.stop_walk(adapter)
        self.walk_seconds += dur
        approx_px = 52.0 if self.currently_sprinting else 30.0
        return ("moved", approx_px)

    def rejoin_bank(self, runtime: Runtime, adapter: ForegroundInput, frame: Frame, now: float) -> bool:
        """Take one bounded step toward the island, with the next frame deciding again."""
        bank = self.inner_bank
        if bank is None or not bank.rejoin_dx or runtime.stopped:
            return False
        self.stop_walk(adapter)
        self.sync_sprint(runtime, adapter, frame, now, want=False)
        self.straight_ticks = 0
        if bank.attempts >= 4:
            return False
        bank.attempts += 1
        self.last_bearing_deg = 0.0
        duration = min(0.48, abs(bank.rejoin_dx) / 310.0)
        key = "right" if bank.rejoin_dx > 0 else "left"
        _hold_keys_pulse(adapter, (key,), duration)
        self.walk_seconds += duration
        return True

    def close(self, adapter: ForegroundInput) -> None:
        self.stop_walk(adapter)
        set_line_light(LineLight())


def _confirm_inland_fish(
    runtime: Runtime,
    candidate: FishShadow,
    detect_fish: FishDetectorFn,
    *,
    target_quality: str,
    skip_zones: list[SkipZone],
    chain_frame_at: float | None = None,
) -> tuple[FishShadow, Frame] | None:
    """Confirm a candidate fish shadow on a second settled frame without turning the camera."""
    delay = FISH_CONFIRM_SETTLE_S
    if chain_frame_at is not None:
        # Already stationary after a catch. Count inference towards the frame interval,
        # but still yield before capturing the confirmation frame on slow devices.
        elapsed = max(0.0, task_time.monotonic() - chain_frame_at)
        delay = max(FLICK_CHAIN_MIN_WAIT_S, FLICK_CHAIN_INTERVAL_S - elapsed)
    runtime.sleep(delay)
    if runtime.stopped:
        return None
    frame2 = runtime.capture()
    if frame2 is None:
        return None
    fishes2 = filter_castable_inland_fishes(
        detect_fish(frame2),
        target_quality=target_quality,
        skip_zones=skip_zones,
        now=task_time.monotonic(),
    )
    matched = match_fish_shadow(
        fishes2,
        (candidate.cx, candidate.cy),
        max_distance=FISH_CONFIRM_MATCH_PX,
        is_gold=candidate.is_gold,
    )
    if matched is None:
        return None
    return (matched, frame2)


def _make_pond_aim_scan(
    segment: Callable[[Frame], InlandSegResult | None],
    detect: Callable[[Frame, Frame | None], list[FishShadow]],
    *, motion_lead: bool = False,
) -> FishDetectorFn:
    """Reuse only the water mask within one cast. Always run fish detection on the current frame."""
    mask: Frame | None = None
    reference: Frame | None = None
    uses = 0

    def scan(img: Frame) -> list[FishShadow]:
        nonlocal reference, mask, uses
        view = img[80:640:8, 96:1184:8]
        if (mask is None or reference is None or uses >= 3
                or np.count_nonzero(cv2.absdiff(view, reference) > 16) > view.size * 0.08):
            result = segment(img)
            mask = result.water_mask.copy() if result is not None and result.water_px >= 2500 else None
            reference = view.copy()
            uses = 0
        uses += 1
        found = detect(img, mask)
        if not found or mask is None:
            return found
        # A pan of a few pixels can change which side of a sloping bank is safe.
        # Refresh only when a detection is near a bank, not in open water.
        if uses > 1 and any(bank_offset(mask, f.cx, f.cy) is not None for f in found):
            result = segment(img)
            mask = result.water_mask.copy() if result is not None and result.water_px >= 2500 else None
            reference = view.copy()
            uses = 1
        return [replace(f, bank_offset=bank_offset(mask, f.cx, f.cy),
                        lead_water=mask if motion_lead else None) for f in found]

    return scan


def _make_inland_escape_checker(
    detect_fish: FishDetectorFn,
    drop_xy: tuple[int, int] | None,
    *,
    segment_frame: Callable[[Frame], InlandSegResult | None] | None = None,
    detect_fish_with_water: Callable[[Frame, Frame | None], list[FishShadow]] | None = None,
    detect_weak_fish: Callable[[Frame, Frame], list[FishShadow]] | None = None,
    runtime: Runtime | None = None,
    flick: bool = False,
    gold_target: bool = False,
    on_landing: Callable[[Frame, tuple[int, int]], None] | None = None,
    on_detected_escape: (
        Callable[[tuple[float, float], tuple[int, int], float, float, float], None]
        | None
    ) = None,
) -> tuple[Callable[[Frame, float, float], bool], Callable[[], None]]:
    """Build `(check_escape, reset_escape)` for `finish_cast_and_reel` on an inland lake.

    Anchors distance measurements on the *actual* floating red-and-white bobber detected in
    `water_mask` whenever available (falling back to `drop_xy`), so even a false-positive reticle
    hit with a drifted `drop_xy` retracts quickly (~3.4–3.8 s) instead of waiting out the full
    bite timeout. Tightens the required proximity radius after `ESCAPE_STALE_CHECK_AFTER_S` so
    unalerted fish lingering ~80–105 px away also retract cleanly. Once a ripple is seen at
    the confirmed bobber, leave this cast to the normal bite detector and timeout.
    """
    no_fish_streak = 0
    last_check_at: float | None = None
    prev_nearest_dist: float | None = None
    anchored_bobber_xy: tuple[int, int] | None = None
    pending_bobber_xy: tuple[int, int] | None = None
    ripple_seen = False
    landing_ring = False
    splash_seen = remote_logged = False
    recent_water: Frame | None = None
    water_at = -1.0
    next_ripple_at = RIPPLE_CHECK_AFTER_S
    previous_water_view: Frame | None = None
    pending_escape = False
    empty_streak = 0
    pending_escape_fish_xy: tuple[float, float] | None = None
    pending_escape_ref_xy: tuple[int, int] | None = None
    pending_escape_limit_px: float | None = None
    pending_escape_distance_px: float | None = None
    pending_escape_elapsed_s: float | None = None

    def _reset() -> None:
        nonlocal no_fish_streak, prev_nearest_dist, previous_water_view, pending_escape, empty_streak
        nonlocal pending_bobber_xy, recent_water
        nonlocal pending_escape_fish_xy, pending_escape_ref_xy
        nonlocal pending_escape_limit_px, pending_escape_distance_px, pending_escape_elapsed_s
        recent_water = None
        no_fish_streak = empty_streak = 0
        prev_nearest_dist = previous_water_view = pending_bobber_xy = None
        pending_escape = False
        pending_escape_fish_xy = None
        pending_escape_ref_xy = None
        pending_escape_limit_px = None
        pending_escape_distance_px = None
        pending_escape_elapsed_s = None

    def _decision(
        ready: bool,
        *,
        fish_xy: tuple[float, float] | None = None,
        ref_xy: tuple[int, int] | None = None,
        limit_px: float | None = None,
        distance_px: float | None = None,
        elapsed_s: float | None = None,
    ) -> bool:
        nonlocal pending_escape
        nonlocal pending_escape_fish_xy, pending_escape_ref_xy
        nonlocal pending_escape_limit_px, pending_escape_distance_px, pending_escape_elapsed_s
        # Defer to the normal bite loop instead of running a second capture loop.
        # Its next frame checks the hook, dialogue, stop and popup before this callback.
        pending_escape = ready
        pending_escape_fish_xy = fish_xy if ready else None
        pending_escape_ref_xy = ref_xy if ready else None
        pending_escape_limit_px = limit_px if ready else None
        pending_escape_distance_px = distance_px if ready else None
        pending_escape_elapsed_s = elapsed_s if ready else None
        return False

    def _contact(frame: Frame, water: Frame, elapsed: float) -> bool:
        nonlocal ripple_seen, landing_ring, splash_seen
        center = anchored_bobber_xy or drop_xy
        if center is None:
            return False
        ring = detect_inland_bobber_ripple(frame, water, center)
        if not ring and drop_xy is not None and math.dist(center, drop_xy) > 45:
            # The estimated drop may veto a retraction even after locking a distant float.
            ring = detect_inland_bobber_ripple(frame, water, drop_xy)
        if ring and not splash_seen:
            splash_seen = True
            landing_ring = elapsed < RIPPLE_SPLASH_END_S
            if landing_ring and runtime is not None:
                runtime.log(f"记录浮漂首圈落水波纹（{elapsed:.1f}s），继续观察后续波纹。", detail=True)
        if not ring:
            landing_ring = False
        elif not landing_ring:
            ripple_seen = True
            if runtime is not None:
                runtime.log(f"浮漂周围检测到水波纹（{elapsed:.1f}s），本竿不再按鱼影游走提前收竿，继续等咬钩。", detail=True)
        return ripple_seen

    def _check(frame: Frame, now_b: float, bite_start: float) -> bool:
        nonlocal no_fish_streak, last_check_at, prev_nearest_dist, anchored_bobber_xy, pending_bobber_xy
        nonlocal ripple_seen, next_ripple_at, recent_water, water_at, remote_logged
        nonlocal previous_water_view, pending_escape, empty_streak
        nonlocal pending_escape_fish_xy, pending_escape_ref_xy
        nonlocal pending_escape_limit_px, pending_escape_distance_px, pending_escape_elapsed_s
        if ripple_seen or (drop_xy is None and segment_frame is None):
            return False
        elapsed = now_b - bite_start
        # Sample before the first fish check, then reuse each fish check's segmentation.
        # Do not delay a scheduled escape check or skip its final frame.
        if elapsed < ESCAPE_CHECK_AFTER_S:
            due = segment_frame is not None and elapsed >= next_ripple_at
        else:
            due = pending_escape or last_check_at is None or now_b - last_check_at >= ESCAPE_CHECK_INTERVAL_S
        if not due:
            # Contact can be shorter than the AI sampling interval. Inspect each
            # bite frame with the last mask, never a cached image or extra inference.
            if recent_water is not None and now_b - water_at <= ESCAPE_CHECK_INTERVAL_S:
                _contact(frame, recent_water, elapsed)
            return False

        # Exclude the HUD and the clock. Compare the image itself, not capture timestamps.
        h, w = frame.shape[:2]
        view = frame[h // 6:7 * h // 8:3, w // 8:7 * w // 8:3]
        if previous_water_view is not None and np.array_equal(view, previous_water_view):
            return False
        previous_water_view = view.copy()
        confirming = pending_escape
        pending_escape = False
        if elapsed >= ESCAPE_CHECK_AFTER_S:
            last_check_at = now_b

        water_mask: Frame | None = None
        water_px = 0
        if segment_frame is not None:
            seg = segment_frame(frame)
            if seg is not None and seg.water_px >= 2000:
                water_mask = seg.water_mask
                water_px = int(seg.water_px)
                if anchored_bobber_xy is None:
                    cand = detect_inland_bobber(frame, water_mask)
                    if cand is not None and drop_xy is not None and math.dist(cand, drop_xy) > ESCAPE_CHECK_RADIUS_PX:
                        # A distant red object cannot prove the original fish left.
                        if not remote_logged and runtime is not None:
                            runtime.log(f"浮漂候选 {cand} 超出落点 {drop_xy} 保护范围，继续按原落点复核。", detail=True)
                            remote_logged = True
                        cand = None
                    if cand is not None:
                        near_drop = drop_xy is not None and math.hypot(cand[0] - drop_xy[0], cand[1] - drop_xy[1]) <= 90.0
                        confirmed_static = (
                            pending_bobber_xy is not None
                            and math.hypot(cand[0] - pending_bobber_xy[0], cand[1] - pending_bobber_xy[1]) <= 30.0
                        )
                        if confirmed_static:
                            anchored_bobber_xy = cand
                            if on_landing is not None and near_drop:
                                on_landing(frame, cand)
                            no_fish_streak = empty_streak = 0
                            confirming = False
                            prev_nearest_dist = None
                            if runtime is not None and drop_xy is not None and not near_drop:
                                runtime.log(
                                    f"实测浮标位置 ({cand[0]},{cand[1]}) 与瞄准落点 ({drop_xy[0]},{drop_xy[1]}) 偏差较大，已改用真实浮标监控脱钩。",
                                    detail=True,
                                )
                        else:
                            pending_bobber_xy = cand
                    else:
                        pending_bobber_xy = None

                recent_water, water_at = water_mask, now_b
                if _contact(frame, water_mask, elapsed):
                    return False

        if elapsed < ESCAPE_CHECK_AFTER_S:
            next_ripple_at = elapsed + (0.12 if landing_ring else 0.25)
        if segment_frame is not None and water_mask is None:
            _reset()
            return False
        if elapsed < ESCAPE_CHECK_AFTER_S:
            return False
        ref_xy = anchored_bobber_xy if anchored_bobber_xy is not None else drop_xy
        if ref_xy is None:
            return False
        dx0, dy0 = ref_xy
        if confirming and water_mask is not None and detect_weak_fish is not None:
            # Replace (not repeat) this frame's normal model pass. Weak detections
            # may veto an escape locally, but must never supply distant evidence.
            candidates = detect_weak_fish(frame, water_mask)
            detected = []
            for fish in candidates:
                if fish.is_gold or fish.peak_contrast >= 100 * INLAND_AI_ESCAPE_CONF_FISH:
                    detected.append(fish)
                elif math.hypot(fish.cx - dx0, fish.cy - dy0) <= ESCAPE_STALE_RADIUS_PX:
                    if runtime is not None:
                        runtime.log("收竿前在浮漂附近复核到较弱鱼影，继续等咬钩。", detail=True)
                    no_fish_streak = empty_streak = 0
                    prev_nearest_dist = None
                    return False
        else:
            detected = (
                detect_fish_with_water(frame, water_mask)
                if detect_fish_with_water is not None and water_mask is not None
                else detect_fish(frame)
            )
        if not detected:
            no_fish_streak = 0
            prev_nearest_dist = None
            # Empty detection lacks positive proof of escape (sunset/night or bobber ripples can briefly hide
            # a biting fish); never retract early when water segmentation collapsed, and wait much longer otherwise.
            if segment_frame is not None and water_px < ESCAPE_MIN_WATER_PX_FOR_EMPTY:
                no_fish_streak = empty_streak = 0
                return False
            if elapsed < ESCAPE_EMPTY_CHECK_AFTER_S:
                return False
            empty_streak += 1
            if confirming and empty_streak > ESCAPE_EMPTY_MISS_STREAK:
                # The confirmation frame had no fish, but an earlier positive
                # detection already scheduled this retraction.
                if (
                    on_detected_escape is not None
                    and pending_escape_fish_xy is not None
                    and pending_escape_ref_xy is not None
                    and pending_escape_limit_px is not None
                    and pending_escape_distance_px is not None
                    and pending_escape_elapsed_s is not None
                ):
                    on_detected_escape(
                        pending_escape_fish_xy,
                        pending_escape_ref_xy,
                        pending_escape_limit_px,
                        pending_escape_distance_px,
                        pending_escape_elapsed_s,
                    )
                return True
            return _decision(empty_streak >= ESCAPE_EMPTY_MISS_STREAK)

        empty_streak = 0
        nearest_dist = min(math.hypot(f.cx - dx0, f.cy - dy0) for f in detected)
        stale = elapsed >= ESCAPE_STALE_CHECK_AFTER_S and not gold_target
        eff_radius = ESCAPE_STALE_RADIUS_PX if stale else ESCAPE_CHECK_RADIUS_PX
        if nearest_dist <= eff_radius:
            # Splash and contact can overlap without a clean gap. Require actual
            # proximity to the hook before promoting a continuous ring.
            if landing_ring and water_mask is not None and nearest_dist <= ESCAPE_STALE_RADIUS_PX:
                ripple_seen = True
                if runtime is not None:
                    runtime.log(f"连续波纹且浮漂附近已确认鱼影（{elapsed:.1f}s），继续等咬钩。", detail=True)
            no_fish_streak = 0
            prev_nearest_dist = nearest_dist
            return False

        # If a fish just outside the bobber radius is actively swimming closer, give it time to bite.
        approaching = (
            not stale
            and nearest_dist <= ESCAPE_APPROACHING_MAX_RADIUS_PX
            and prev_nearest_dist is not None
            and (prev_nearest_dist - nearest_dist) >= ESCAPE_APPROACHING_MIN_STEP_PX
        )
        prev_nearest_dist = nearest_dist
        if approaching:
            no_fish_streak = 0
            return False
        no_fish_streak += 1
        required = ESCAPE_MISS_STREAK + int(gold_target)
        if confirming and no_fish_streak > required:
            nearest_fish = min(
                detected,
                key=lambda fish: math.hypot(fish.cx - dx0, fish.cy - dy0),
            )
            if on_detected_escape is not None:
                on_detected_escape(
                    (nearest_fish.cx, nearest_fish.cy),
                    (dx0, dy0),
                    eff_radius,
                    nearest_dist,
                    elapsed,
                )
            return True
        ready = no_fish_streak >= required
        nearest_fish = min(
            detected,
            key=lambda fish: math.hypot(fish.cx - dx0, fish.cy - dy0),
        )
        return _decision(
            ready,
            fish_xy=(nearest_fish.cx, nearest_fish.cy) if ready else None,
            ref_xy=(dx0, dy0) if ready else None,
            limit_px=eff_radius if ready else None,
            distance_px=nearest_dist if ready else None,
            elapsed_s=elapsed if ready else None,
        )

    return (_check, _reset)


def _fish_confirmed_target(
    runtime: Runtime,
    adapter: ForegroundInput,
    coastal_vision: CoastalVision,
    fishing_vision: FishingVision,
    detector: DialogueDetector,
    food_vision: FoodVision,
    adaptive_tracker: CoastalAdaptiveTracker,
    stop_ctrl: FishingStopController,
    network_guard: NetworkReconnectGuard,
    stats_tracker: FishingSessionTracker,
    harvest_counts: Counter[str],
    counters: _SessionCounters,
    skip_zones: list[SkipZone],
    *,
    target: FishShadow,
    target_frame: Frame,
    aim_scan_factory: Callable[[], FishDetectorFn] | None = None,
    detect_fish: FishDetectorFn,
    segment_frame: Callable[[Frame], InlandSegResult | None] | None = None,
    detect_fish_with_water: Callable[[Frame, Frame | None], list[FishShadow]] | None = None,
    detect_weak_fish: Callable[[Frame, Frame], list[FishShadow]] | None = None,
    target_quality: str,
    verify_fish_before_release: bool,
    predictive_lead: bool,
    motion_lead: bool = False,
    direct_first_move: bool = False,
    bite_timeout: float,
    reel_timeout: float,
    auto_eat: bool,
    record_harvest: bool,
    screenshot_dir: Path | None = None,
    mask_screenshot_uid: bool = True,
    footprints_vision: CollectionAssistVision | None,
    footprints_state: HudFootprintsClaimState,
    sampler: CoastalSampleCollector | None = None,
    cast_strategy_key: str = "",
    independent_tracker: CoastalAdaptiveTracker | None = None,
    recast_used: bool = False,
    knock_gate: KnockGate | None = None,
    adaptive_predict: bool = False,
) -> _FishAttemptOutcome:
    """Run strict reticle aim -> cast -> bite wait -> reel -> settle for one confirmed inland fish."""
    exhausted_recoveries = 0
    cur_target = target
    cur_frame = target_frame

    def _timed_stop_pending() -> bool:
        return stop_ctrl.timed_stop() is not None

    def _retry_candidates(img: Frame) -> list[FishShadow]:
        return filter_castable_inland_fishes(
            detect_fish(img),
            target_quality=target_quality,
            skip_zones=skip_zones,
            now=task_time.monotonic(),
        )

    gold_tag = "金边高品质" if cur_target.is_gold else ""
    runtime.log(
        f"沿线发现并确认{gold_tag}鱼影（位置 {int(cur_target.cx)},{int(cur_target.cy)}，距 {int(cur_target.dist_to_player)}px），开始闭环瞄准抛竿。",
        detail=True,
    )

    def _note_detected_escape(
        fish_xy: tuple[float, float],
        ref_xy: tuple[int, int],
        limit_px: float,
        distance_px: float,
        elapsed_s: float,
    ) -> None:
        if independent_tracker is None:
            return
        change = independent_tracker.confirm_cast_miss()
        if change is not None and change[2]:
            runtime.log(
                "移动抛竿速度档自学习：确认已检测到的鱼影离开落点范围，"
                f"直接档 {change[0]:.0f}→{independent_tracker.moving_speed_range.direct_max_speed_px_s:.0f}px/s，"
                f"预判档 {change[1]:.0f}→{independent_tracker.moving_speed_range.predict_max_speed_px_s:.0f}px/s。",
                detail=True,
            )

    while True:
        if _timed_stop_pending():
            counters.stop_reason = _timed_stop_label(stop_ctrl)
            return _FishAttemptOutcome("stop")

        aim_engine = resolve_coastal_cast_strategy(cast_strategy_key).aim_engine
        if direct_first_move and aim_engine != "independent" and cast_strategy_key != "adaptive_flick":
            adaptive_tracker.begin_flick(runtime, "pond")
        ocean_side, cancel_dir = infer_cancel_hint(cur_target)
        aim_start = task_time.monotonic()
        with timed("aim"):
            if aim_engine == "independent":
                from maapetit.agent.cast_aim_entry import aim_and_cast_reticle_v2

                aim_res: AimResult = aim_and_cast_reticle_v2(
                    runtime,
                    adapter,
                    coastal_vision,
                    fishing_vision,
                    mode="strict",
                    timeout_s=counters.flick_window.timeout(cur_target),
                    initial_target=cur_target,
                    ocean_side=ocean_side,
                    cancel_direction=cancel_dir,
                    target_quality=target_quality,
                    fish_detector=detect_fish,
                    abort_check=lambda _frame, _ret: stop_ctrl.timed_stop(),
                    verify_fish_before_release=verify_fish_before_release,
                    predictive_lead=predictive_lead,
                    direct_first_move=direct_first_move,
                    unhide_upward_on_miss=True,
                    calibration_mode="pond",
                    session_tracker=independent_tracker,
                    adaptive_predict=adaptive_predict,
                )
            else:
                aim_res = aim_and_cast_reticle(
                    runtime,
                    adapter,
                    coastal_vision,
                    fishing_vision,
                    mode="strict",
                    timeout_s=counters.flick_window.timeout(cur_target),
                    initial_target=cur_target,
                    ocean_side=ocean_side,
                    cancel_direction=cancel_dir,
                    target_quality=target_quality,
                    fish_detector=aim_scan_factory() if aim_scan_factory is not None else detect_fish,
                    tracker=adaptive_tracker,
                    abort_check=lambda _frame, _ret: stop_ctrl.timed_stop(),
                    verify_fish_before_release=verify_fish_before_release,
                    predictive_lead=predictive_lead,
                    motion_lead=motion_lead,
                    adaptive_mode="pond" if cast_strategy_key == "adaptive_flick" else None,
                    direct_first_move=direct_first_move,
                    unhide_upward_on_miss=True,
                )
        # The independent engine has the same dynamic timeout contract as the
        # legacy path; both contribute observations to the shared window.
        counters.flick_window.observe(cur_target, aim_res, task_time.monotonic() - aim_start)
        if direct_first_move and aim_engine != "independent" and cast_strategy_key != "adaptive_flick":
            adaptive_tracker.finish_flick(runtime, aim_res)
        if aim_res.status == "stopped" or runtime.stopped:
            counters.stop_reason = "手动停止"
            return _FishAttemptOutcome("stopped")
        if aim_res.status == "cancelled" and aim_res.cancel_reason in ("duration_reached", "no_catch_reached"):
            counters.stop_reason = _timed_stop_label(stop_ctrl)
            return _FishAttemptOutcome("stop")
        if aim_res.status == "cancelled":
            counters.aim_cancels += 1
            reason = aim_res.cancel_reason or "timeout"
            counters.cancel_reasons[reason] += 1
            if sampler is not None:
                submit_aim_samples(
                    sampler,
                    aim_res,
                    pre_aim_frame=cur_frame,
                    target=cur_target,
                    extra_meta={"cast_strategy": cast_strategy_key or None},
                    miss_event="inland_reticle_miss",
                )
            if reason == "out_of_range" and not recast_used:
                # Defer the skip zone: the same fish must remain detectable on the route.
                return _FishAttemptOutcome("retry_route", cancel_reason=reason)
            runtime.log(
                f"鱼塘鱼影瞄准未锁定实线（{reason}），已跳过该位置并继续巡逻。",
                detail=True,
            )
            skip_ttl = SKIP_ZONE_OUT_OF_RANGE_TTL_S if reason == "out_of_range" else SKIP_ZONE_TTL_S
            skip_zones.append((cur_target.cx, cur_target.cy, task_time.monotonic() + skip_ttl))
            return _FishAttemptOutcome("cancelled", cancel_reason=reason)

        loop_outcome: CastReelOutcome
        if aim_res.status == "stamina":
            loop_outcome = CastStamina(frame=aim_res.frame)
        else:
            on_landing = None
            profile = adaptive_tracker.adaptive_profile if cast_strategy_key == "adaptive_flick" else None
            if (profile is not None and aim_res.status == "hit_cast" and aim_res.drop_xy is not None
                    and aim_res.aim_frame is not None and profile.size == raw_size(runtime)):
                drop = aim_res.drop_xy
                before = scene_sample(aim_res.aim_frame)

                def on_landing(frame: Frame, bobber: tuple[int, int]) -> None:
                    if profile is not None and profile.size == raw_size(runtime):
                        profile.record_landing(before, frame, drop, bobber)

            if knock_gate is not None:
                knock_gate.arm(aim_res.released_at)
            check_escape, reset_escape = _make_inland_escape_checker(
                detect_fish,
                aim_res.drop_xy,
                segment_frame=segment_frame,
                detect_fish_with_water=detect_fish_with_water,
                detect_weak_fish=detect_weak_fish,
                runtime=runtime,
                flick=direct_first_move,
                gold_target=cur_target.is_gold or target_quality == "gold_only",
                on_landing=on_landing,
                on_detected_escape=_note_detected_escape,
            )
            loop_outcome = finish_cast_and_reel(
                runtime,
                adapter,
                fishing_vision,
                detector,
                food_vision,
                policy=_INLAND_CAST_REEL_POLICY,
                bite_timeout=bite_timeout,
                reel_timeout=reel_timeout,
                record_harvest=record_harvest,
                cast_idx=counters.casts + 1,
                screenshot_dir=screenshot_dir,
                mask_screenshot_uid=mask_screenshot_uid,
                detect_reticle=(
                    (lambda img: detect_runtime_reticle(coastal_vision, runtime, img))
                    if coastal_vision.reticle_ready
                    else None
                ),
                duration_expired_fn=_timed_stop_pending,
                network_guard=network_guard,
                check_escape=check_escape,
                reset_escape=reset_escape,
                knock_gate=knock_gate,
            )

        if isinstance(loop_outcome, CastStopped) or (runtime.stopped and not isinstance(loop_outcome, CastCaught)):
            counters.stop_reason = "手动停止"
            return _FishAttemptOutcome("stopped")
        if isinstance(loop_outcome, CastNetworkFailed):
            counters.stop_reason = loop_outcome.message
            return _FishAttemptOutcome("network_failed")
        if isinstance(loop_outcome, CastNetworkRecovered):
            return _FishAttemptOutcome("network_recovered")
        if isinstance(loop_outcome, CastDurationReached):
            counters.stop_reason = _timed_stop_label(stop_ctrl)
            return _FishAttemptOutcome("stop")

        if isinstance(loop_outcome, CastStamina):
            eat_res = try_fallback_eat(
                runtime,
                food_vision,
                loop_outcome.frame if loop_outcome.frame is not None else cur_frame,
                auto_eat=auto_eat,
                exhausted_recoveries=exhausted_recoveries,
                reason="抛竿时检测到角色没有力气",
                mode=_INLAND_MODE_CONFIG,
                cast_strategy_key=cast_strategy_key,
                eat_metrics=counters.eat_metrics,
                fishing_vision=fishing_vision,
                adapter=adapter,
                dialogue_detector=detector,
            )
            exhausted_recoveries = eat_res.next_recoveries
            if isinstance(eat_res, FallbackEatStopped) or runtime.stopped:
                counters.stop_reason = "手动停止"
                return _FishAttemptOutcome("stopped")
            if isinstance(eat_res, (FallbackEatBlocked, FallbackEatUnconfirmed)):
                counters.stop_reason = eat_res.stop_reason
                return _FishAttemptOutcome("stop")
            counters.eats += eat_res.eaten
            runtime.log("体力已恢复，原地重新确认刚才的鱼影。", detail=True)
            refreshed = reacquire_nearby_fish(runtime, cur_target, _retry_candidates)
            if refreshed is None:
                return _FishAttemptOutcome("miss")
            cur_target, cur_frame = refreshed
            continue

        counters.casts += 1
        if isinstance(loop_outcome, CastCaught):
            counters.catches += 1
            stop_ctrl.note_catch()
            if independent_tracker is not None:
                promoted = independent_tracker.confirm_cast_caught()
                if promoted is not None:
                    runtime.log(
                        "移动抛竿速度档自学习：实际钓获，"
                        f"直接档≤{independent_tracker.moving_speed_range.direct_max_speed_px_s:.0f}px/s，"
                        f"预判档≤{independent_tracker.moving_speed_range.predict_max_speed_px_s:.0f}px/s。",
                        detail=True,
                    )
            if sampler is not None:
                submit_aim_samples(
                    sampler,
                    aim_res,
                    pre_aim_frame=cur_frame,
                    target=cur_target,
                    bite_outcome="new_catch" if loop_outcome.is_new else "caught",
                    catch_name=loop_outcome.name,
                    catch_rarity=loop_outcome.rarity,
                    catch_badge_bgr=loop_outcome.badge_bgr,
                    extra_meta={"cast_strategy": cast_strategy_key or None},
                    miss_event="inland_reticle_miss",
                )
            if record_harvest and loop_outcome.name:
                harvest_counts[loop_outcome.name] += 1
            if cur_target.is_gold:
                counters.gold_catches += 1
            if loop_outcome.is_new:
                counters.new_catches += 1
            stats_tracker.try_detect_account(runtime)
            stats_tracker.record_catch(
                loop_outcome.name,
                is_gold=cur_target.is_gold,
                rarity=loop_outcome.rarity,
                is_radiant=loop_outcome.is_radiant,
                is_new=loop_outcome.is_new,
                casts=counters.casts,
                eats=counters.eats,
                timeouts=counters.misses,
            )
            if loop_outcome.stopped or runtime.stopped:
                counters.stop_reason = "手动停止"
                return _FishAttemptOutcome("stopped")
            if footprints_vision is not None and not runtime.stopped:
                cap = runtime.capture()
                if cap is not None:
                    acct: object = getattr(stats_tracker, "account_key", None)
                    fp_account = acct if (isinstance(acct, str) and acct and acct != "default") else None
                    maybe_claim_hud_footprints(
                        runtime,
                        cap,
                        footprints_vision,
                        footprints_state,
                        adapter=adapter,
                        now_fn=task_time.monotonic,
                        account_key=fp_account,
                    )
            return _FishAttemptOutcome("caught")

        if isinstance(loop_outcome, CastEscaped):
            counters.escaped += 1
            bite_out_tag = "escaped"
        else:
            counters.misses += 1
            if isinstance(loop_outcome, CastMiss) and loop_outcome.cause:
                counters.miss_causes[loop_outcome.cause] += 1
            bite_out_tag = "miss"
        # 补抛可能紧接着开始，先保存本竿结果，避免等到下一次钓获才更新。
        stats_tracker.try_detect_account(runtime, frame=cur_frame)
        stats_tracker.sync(
            casts=counters.casts, eats=counters.eats,
            escaped=counters.escaped, timeouts=counters.misses,
        )
        stats_tracker.flush(force=True)
        if sampler is not None:
            submit_aim_samples(
                sampler,
                aim_res,
                pre_aim_frame=cur_frame,
                target=cur_target,
                bite_outcome=bite_out_tag,
                extra_meta={"cast_strategy": cast_strategy_key or None},
                miss_event="inland_reticle_miss",
            )
        if (
            not recast_used
            and not _timed_stop_pending()
            and (isinstance(loop_outcome, CastEscaped) or loop_outcome.frame is not None)
        ):
            refreshed = reacquire_nearby_fish(
                runtime,
                cur_target,
                _retry_candidates,
                first_frame=loop_outcome.frame,
                search_radius_px=RECAST_SEARCH_RADIUS_PX,
            )
            if refreshed is not None:
                recast_used = True
                if isinstance(loop_outcome, CastMiss) and loop_outcome.cause == "no_knock":
                    runtime.log("未听到碰钩声，收竿后原地快速补抛一次。", detail=True)
                else:
                    runtime.log("鱼影游离落点，收竿后原地快速补抛一次。", detail=True)
                cur_target, cur_frame = refreshed
                continue
        skip_zones.append((cur_target.cx, cur_target.cy, task_time.monotonic() + SKIP_ZONE_TTL_S))
        return _FishAttemptOutcome("miss")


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
        if after_m is not None and _is_map_open(runtime, after_m):
            runtime.click(MAP_CLOSE_PT[0], MAP_CLOSE_PT[1], post_delay=0.32)
    return True


def _is_blurred_rod_occluded(f_vision: FishingVision, frame: Frame) -> bool:
    """Detect translucent/blurred modals (e.g. monthly/season card) where Tab stays visible while the rod icon disappears."""
    return (
        bool(getattr(f_vision, "tool_tab_ready", False))
        and bool(getattr(f_vision, "rod_action_ready", False))
        and f_vision.is_tool_visible(frame)
        and not f_vision.is_fishing_rod_equipped(frame)
    )


def _reset_patrol_after_overlay(
    patrol: _ContinuousLinePatrol,
    popup_state: _PatrolPopupState,
) -> None:
    patrol.missing_ticks = 0
    patrol.dead_end_ticks = 0
    popup_state.consecutive_skip_ticks = 0
    popup_state.dialogue_recovery_failures = 0
    popup_state.blurred_rod_occluded_streak = 0
    popup_state.hidden_hud_miss_streak = 0
    popup_state.hidden_hud_diag_logged = False
    popup_state.retract_attempts = 0


def _clear_line_loss_popup(runtime: Runtime, f_vision: FishingVision) -> bool:
    """One fresh check outside the social cooldown, never a blind click on a lost line."""
    if runtime.stopped:
        return False
    fresh = runtime.capture()
    if fresh is None or runtime.stopped:
        return False
    if has_fishing_blocking_popup_cue(fresh):
        cleared, latest = dismiss_fishing_blocking_popup(
            runtime, fresh, defer_monthly_card_with_skip=True, ignore_cooldown=True,
        )
    else:
        cleared, latest = dismiss_line_loss_reward(runtime, fresh)
    if not cleared or runtime.stopped or latest is None or has_fishing_blocking_popup_cue(latest):
        return False
    # Do not reset an exhausted line search while another layer still covers the HUD.
    if f_vision.tool_tab_ready or f_vision.rod_action_ready:
        if not is_idle_hud(f_vision, latest) or _is_blurred_rod_occluded(f_vision, latest):
            runtime.log("弹窗处理后尚未确认钓鱼界面恢复，保留丢线保护。", detail=True)
            return False
    return True


def _recover_stuck_hidden_hud(
    runtime: Runtime,
    adapter: ForegroundInput,
    patrol: _ContinuousLinePatrol,
    frame: Frame,
    *,
    f_vision: FishingVision,
    net_guard: NetworkReconnectGuard,
    counters: _SessionCounters,
    skip_zones: list[SkipZone],
    state: _PatrolPopupState,
    include_blurred_occlusion: bool = False,
) -> tuple[
    Literal["continue", "stopped", "rod_equip_failed", "network_disconnected", "overlay_blocked"],
    Frame,
]:
    """Run force-OCR network check + full-screen unknown-overlay recovery, converging to `overlay_blocked` on failure."""
    state.hidden_hud_diag_logged = True
    fallback_net = net_guard.check_and_recover(
        runtime,
        frame,
        fishing_vision=f_vision,
        adapter=adapter,
        force_ocr=True,
        dismiss_overlay_fn=lambda img: bool(
            dismiss_fishing_blocking_popup(
                runtime, img, defer_monthly_card_with_skip=True
            )[0]
        ),
    )
    match fallback_net:
        case NetworkFatal(message=msg):
            counters.stop_reason = msg
            counters.telemetry_stop_reason = "network_disconnected"
            return ("network_disconnected", frame)
        case NetworkStopped():
            counters.stop_reason = "手动停止"
            return ("stopped", frame)
        case NetworkRecovered() | NetworkOk() if runtime.stopped:
            counters.stop_reason = "手动停止"
            return ("stopped", frame)
        case NetworkRecovered():
            if not ensure_fishing_rod_equipped(runtime, adapter, f_vision):
                return ("rod_equip_failed", frame)
            patrol.restore_pitch_quick(runtime, adapter)
            _reset_patrol_after_overlay(patrol, state)
            skip_zones.clear()
            return ("continue", frame)
        case NetworkOk():
            pass
        case _ as unreachable:
            assert_never(unreachable)
    if callable(getattr(runtime, "diagnostic", None)):
        runtime.diagnostic("inland_hidden_hud_stuck", "主界面工具栏持续被未知界面遮挡")
    recovered = recover_unknown_fishing_overlay(
        runtime,
        frame,
        is_blocked=lambda img: (
            not is_cast_line_active(f_vision, img)
            and (
                not is_idle_hud(f_vision, img)
                or (include_blurred_occlusion and _is_blurred_rod_occluded(f_vision, img))
            )
        ),
    )
    if runtime.stopped:
        counters.stop_reason = "手动停止"
        return ("stopped", frame)
    if not recovered:
        counters.stop_reason = "页面被阻挡,无法继续运行"
        counters.telemetry_stop_reason = "overlay_blocked"
        runtime.log(counters.stop_reason)
        return ("overlay_blocked", frame)
    patrol.restore_pitch_quick(runtime, adapter)
    _reset_patrol_after_overlay(patrol, state)
    runtime.log("界面已恢复，继续鱼塘巡逻。", detail=True)
    after_rec = runtime.capture()
    return ("continue", after_rec if after_rec is not None else frame)


def _clear_startup_blocking_popup(
    runtime: Runtime,
    f_vision: FishingVision,
    *,
    allow_blurred_rod_hint: bool = False,
) -> bool:
    """Clear incoming calls, stuck map, or daily card/guide popups before startup scan or rod-equip retry."""
    if runtime.stopped or not callable(getattr(runtime, "capture", None)):
        return False
    init_frame = runtime.capture()
    if init_frame is None:
        return False
    cleared_any = False

    call_xy = detect_incoming_call_popup(init_frame)
    if call_xy is not None and not runtime.stopped:
        runtime.log("寻线前检测到友邻来电，挂断后重新获取游戏画面。")
        runtime.click(call_xy[0], call_xy[1], post_delay=0.45, hold_alt=True)
        if runtime.stopped:
            return True
        cleared_any = True
        nxt = runtime.capture()
        if nxt is not None:
            init_frame = nxt

    if _dismiss_stuck_map_overlay(runtime, init_frame):
        if runtime.stopped:
            return True
        cleared_any = True
        nxt = runtime.capture()
        if nxt is not None:
            init_frame = nxt

    hud_checkable = bool(getattr(f_vision, "tool_tab_ready", False)) or bool(
        getattr(f_vision, "rod_action_ready", False)
    )
    blurred_hint = allow_blurred_rod_hint and _is_blurred_rod_occluded(f_vision, init_frame)
    if (
        has_fishing_blocking_popup_cue(init_frame)
        or (hud_checkable and not is_idle_hud(f_vision, init_frame))
        or blurred_hint
    ):
        cleared, refreshed = dismiss_fishing_blocking_popup(
            runtime, init_frame, defer_monthly_card_with_skip=True
        )
        latest = refreshed if refreshed is not None else init_frame
        if runtime.stopped:
            return True
        if cleared:
            return True
        still_blocked = hud_checkable and (
            not is_idle_hud(f_vision, latest)
            or (allow_blurred_rod_hint and _is_blurred_rod_occluded(f_vision, latest))
        )
        if still_blocked and not is_cast_line_active(f_vision, latest):
            recovered = recover_unknown_fishing_overlay(
                runtime,
                latest,
                is_blocked=lambda img: (
                    not is_cast_line_active(f_vision, img)
                    and (
                        not is_idle_hud(f_vision, img)
                        or (allow_blurred_rod_hint and _is_blurred_rod_occluded(f_vision, img))
                    )
                ),
            )
            if recovered:
                return True
    return cleared_any


def _guard_patrol_frame(
    runtime: Runtime,
    adapter: ForegroundInput,
    patrol: _ContinuousLinePatrol,
    frame: Frame,
    *,
    f_vision: FishingVision,
    fd_vision: FoodVision,
    detector: DialogueDetector,
    net_guard: NetworkReconnectGuard,
    counters: _SessionCounters,
    skip_zones: list[SkipZone],
    auto_eat: bool,
    popup_state: _PatrolPopupState | None = None,
    cast_strategy_key: str = "",
) -> tuple[
    Literal["ok", "continue", "stop", "stopped", "rod_equip_failed", "network_disconnected", "overlay_blocked"],
    Frame,
]:
    """Handle network reconnect, dialogue/popups, vitality limit, and stamina checks on one patrol frame."""
    state = popup_state if popup_state is not None else _PatrolPopupState()

    net_res = check_network_guard(net_guard, runtime, frame, f_vision, adapter)
    match net_res:
        case NetworkOk():
            pass
        case NetworkRecovered():
            patrol.stop_walk(adapter)
            if not ensure_fishing_rod_equipped(runtime, adapter, f_vision):
                return ("rod_equip_failed", frame)
            patrol.restore_pitch_quick(runtime, adapter)
            _reset_patrol_after_overlay(patrol, state)
            skip_zones.clear()
            return ("continue", frame)
        case NetworkFatal(message=msg):
            counters.stop_reason = msg
            counters.telemetry_stop_reason = "network_disconnected"
            return ("network_disconnected", frame)
        case NetworkStopped():
            counters.stop_reason = "手动停止"
            return ("stopped", frame)
        case _ as unreachable:
            assert_never(unreachable)

    now = task_time.monotonic()
    hud_checkable = f_vision.tool_tab_ready or f_vision.rod_action_ready
    d_hit = detector.detect(frame)
    if d_hit is not None:
        patrol.stop_walk(adapter)
        patrol.sync_sprint(runtime, adapter, frame, now, want=False)
        if d_hit.kind == "choice" and dismiss_overeat_confirm(runtime, frame):
            _reset_patrol_after_overlay(patrol, state)
            refreshed = runtime.capture()
            return ("continue", refreshed if refreshed is not None else frame)
        state.consecutive_skip_ticks += 1
        if state.consecutive_skip_ticks >= 3 and state.consecutive_skip_ticks % 3 == 0:
            # Throttled every 3rd skip tick: if repeated skip keys didn't clear the overlay
            # (e.g. warm-colored monthly/season card modal falsely matching DialogueDetector),
            # attempt full blocking-popup dismissal instead of looping the skip key forever.
            cleared_d, after_d = dismiss_fishing_blocking_popup(
                runtime, frame, defer_monthly_card_with_skip=True
            )
            after_frame = after_d if after_d is not None else frame
            if runtime.stopped:
                counters.stop_reason = "手动停止"
                return ("stopped", after_frame)
            if cleared_d:
                _reset_patrol_after_overlay(patrol, state)
                patrol.restore_pitch_quick(runtime, adapter)
                return ("continue", after_frame)
            if (
                state.consecutive_skip_ticks >= 6
                and state.consecutive_skip_ticks % 6 == 0
                and hud_checkable
                and (
                    not is_idle_hud(f_vision, after_frame)
                    or _is_blurred_rod_occluded(f_vision, after_frame)
                )
                and not is_cast_line_active(f_vision, after_frame)
            ):
                if state.dialogue_recovery_failures >= 1:
                    # 2nd consecutive full-screen recovery failure (12 skip ticks with HUD still
                    # blocked): run force-OCR network check + final recovery and converge to
                    # `overlay_blocked` so unrecoverable risky modals never loop `skip` forever.
                    return _recover_stuck_hidden_hud(
                        runtime,
                        adapter,
                        patrol,
                        after_frame,
                        f_vision=f_vision,
                        net_guard=net_guard,
                        counters=counters,
                        skip_zones=skip_zones,
                        state=state,
                        include_blurred_occlusion=True,
                    )
                recovered_d = recover_unknown_fishing_overlay(
                    runtime,
                    after_frame,
                    is_blocked=lambda img: (
                        not is_cast_line_active(f_vision, img)
                        and (
                            not is_idle_hud(f_vision, img)
                            or _is_blurred_rod_occluded(f_vision, img)
                        )
                    ),
                )
                if runtime.stopped:
                    counters.stop_reason = "手动停止"
                    return ("stopped", after_frame)
                if recovered_d:
                    _reset_patrol_after_overlay(patrol, state)
                    patrol.restore_pitch_quick(runtime, adapter)
                    runtime.log("界面已恢复，继续鱼塘巡逻。", detail=True)
                    refreshed = runtime.capture()
                    return ("continue", refreshed if refreshed is not None else after_frame)
                state.dialogue_recovery_failures += 1
        runtime.press_key("skip", post_delay=0.45)
        refreshed = runtime.capture()
        return ("continue", refreshed if refreshed is not None else frame)
    state.consecutive_skip_ticks = 0
    state.dialogue_recovery_failures = 0

    # Auto-dismiss top-right incoming friend-call capsule (1.5s throttled, <0.1ms OpenCV).
    if (now - state.last_incoming_call_check_at) >= 1.5:
        state.last_incoming_call_check_at = now
        call_xy = detect_incoming_call_popup(frame)
        if call_xy is not None:
            patrol.stop_walk(adapter)
            patrol.sync_sprint(runtime, adapter, frame, now, want=False)
            runtime.log("检测到右上角「友邻来电」弹窗，自动按住 Alt 点击挂断恢复巡逻。")
            runtime.click(call_xy[0], call_xy[1], post_delay=0.45, hold_alt=True)
            if runtime.stopped:
                counters.stop_reason = "手动停止"
                return ("stopped", frame)
            patrol.restore_pitch_quick(runtime, adapter)
            _reset_patrol_after_overlay(patrol, state)
            refreshed = runtime.capture()
            return ("continue", refreshed if refreshed is not None else frame)

    # Guard against blocking popups (06:00 monthly/season card, stacked guide, reward, friend
    # summary, overeat confirm) or lingering cast line BEFORE checking hunger HUD / white line.
    popup_hint = now >= state.next_social_popup_check_at and has_fishing_blocking_popup_cue(frame)
    if _is_blurred_rod_occluded(f_vision, frame):
        state.blurred_rod_occluded_streak += 1
    else:
        state.blurred_rod_occluded_streak = 0
    blurred_modal_hint = state.blurred_rod_occluded_streak >= 4

    if (hud_checkable and not is_idle_hud(f_vision, frame)) or popup_hint or blurred_modal_hint:
        patrol.sync_sprint(runtime, adapter, frame, now, want=False)
        patrol.stop_walk(adapter)
        runtime.sleep(0.22)
        if runtime.stopped:
            counters.stop_reason = "手动停止"
            return ("stopped", frame)
        rechk = runtime.capture()
        if rechk is None:
            return ("continue", frame)
        if _dismiss_stuck_map_overlay(runtime, rechk):
            _reset_patrol_after_overlay(patrol, state)
            return ("continue", rechk)
        if detector.detect(rechk) is not None:
            return ("continue", rechk)
        rechk_popup = now >= state.next_social_popup_check_at and has_fishing_blocking_popup_cue(rechk)
        if (hud_checkable and not is_idle_hud(f_vision, rechk)) or rechk_popup or blurred_modal_hint:
            cleared, refreshed = dismiss_fishing_blocking_popup(
                runtime, rechk, defer_monthly_card_with_skip=True
            )
            if refreshed is not None:
                rechk = refreshed
            if runtime.stopped:
                counters.stop_reason = "手动停止"
                return ("stopped", rechk)
            if cleared:
                patrol.restore_pitch_quick(runtime, adapter)
                _reset_patrol_after_overlay(patrol, state)
                return ("continue", rechk)
            if popup_hint or rechk_popup:
                state.next_social_popup_check_at = task_time.monotonic() + 5.0

            if not hud_checkable or is_idle_hud(f_vision, rechk):
                # Translucent/blurred modal (e.g. stacked Skip guide over monthly/season card)
                # where Tab stays visible while the rod icon disappears: try bounded full-screen
                # recovery without false-aborting if the player simply unequipped the rod.
                if (
                    hud_checkable
                    and blurred_modal_hint
                    and _is_blurred_rod_occluded(f_vision, rechk)
                    and now >= state.next_blurred_recovery_at
                ):
                    recovered_blur = recover_unknown_fishing_overlay(
                        runtime,
                        rechk,
                        is_blocked=lambda img: (
                            not is_cast_line_active(f_vision, img)
                            and (
                                not is_idle_hud(f_vision, img)
                                or _is_blurred_rod_occluded(f_vision, img)
                            )
                        ),
                    )
                    if runtime.stopped:
                        counters.stop_reason = "手动停止"
                        return ("stopped", rechk)
                    if recovered_blur:
                        patrol.restore_pitch_quick(runtime, adapter)
                        _reset_patrol_after_overlay(patrol, state)
                        runtime.log("界面已恢复，继续鱼塘巡逻。", detail=True)
                        after_rec = runtime.capture()
                        return ("continue", after_rec if after_rec is not None else rechk)
                    state.next_blurred_recovery_at = task_time.monotonic() + 8.0
                state.hidden_hud_miss_streak = 0
                state.hidden_hud_diag_logged = False
                state.blurred_rod_occluded_streak = 0
                counters.hud_recheck_false_stops += 1
                frame = rechk
            elif not is_cast_line_active(f_vision, rechk):
                state.hidden_hud_miss_streak += 1
                if state.hidden_hud_miss_streak == 12 and not state.hidden_hud_diag_logged:
                    return _recover_stuck_hidden_hud(
                        runtime,
                        adapter,
                        patrol,
                        rechk,
                        f_vision=f_vision,
                        net_guard=net_guard,
                        counters=counters,
                        skip_zones=skip_zones,
                        state=state,
                    )
                runtime.sleep(0.25)
                return ("continue", rechk)
            else:
                state.hidden_hud_miss_streak = 0
                state.retract_attempts += 1
                runtime.log("检测到鱼线仍处于抛出状态，先自动收竿再继续巡逻。", detail=True)
                retracted = retract_cast_and_wait(
                    runtime, adapter, f_vision, timeout_s=2.6, retries=1
                )
                if retracted:
                    state.retract_attempts = 0
                elif state.retract_attempts >= 2:
                    runtime.sleep(1.2)
                    state.retract_attempts = 0
                return ("continue", rechk)
        else:
            state.retract_attempts = 0
            state.hidden_hud_miss_streak = 0
            state.hidden_hud_diag_logged = False
            state.blurred_rod_occluded_streak = 0
            counters.hud_recheck_false_stops += 1
            frame = rechk
    else:
        state.retract_attempts = 0
        state.hidden_hud_miss_streak = 0
        state.hidden_hud_diag_logged = False

    now_vitality = task_time.monotonic()
    if now_vitality >= state.next_vitality_check_at:
        state.next_vitality_check_at = now_vitality + VITALITY_OCR_INTERVAL_S
        if (
            runtime.find_text(
                MULTIPLAYER_VITALITY_EXHAUSTED_KEYWORDS,
                roi=CENTER_TOAST_ROI,
                frame=frame,
                ignore_case=True,
            )
            is not None
        ):
            counters.stop_reason = "联机生机值已耗尽"
            runtime.log("检测到「联机生机值已耗尽」提示，鱼塘自动钓鱼安全停止。")
            return ("stop", frame)

    stam = ensure_stamina(
        runtime,
        adapter,
        fd_vision,
        frame,
        auto_eat=auto_eat,
        mode=_INLAND_MODE_CONFIG,
        cast_strategy_key=cast_strategy_key,
        eat_metrics=counters.eat_metrics,
        fishing_vision=f_vision,
        dialogue_detector=detector,
    )
    if isinstance(stam, StaminaExhausted):
        patrol.stop_walk(adapter)
        if runtime.stopped:
            counters.stop_reason = "手动停止"
            return ("stopped", stam.frame)
        counters.stop_reason = stam.stop_reason
        return ("stop", frame)
    # 即使未消耗食物（例如取消过饱确认），ensure_stamina 也已释放前进键。
    if stam.released:
        patrol.walking = False
    counters.eats += stam.eats_added
    return ("ok", stam.frame)


def _run_confirmed_school_session(
    runtime: Runtime,
    adapter: ForegroundInput,
    patrol: _ContinuousLinePatrol,
    *,
    initial_target: FishShadow,
    initial_frame: Frame,
    water_mask: Frame | None,
    approach_shore: bool,
    water_bank_side: int = 0,
    segment_frame: Callable[[Frame], InlandSegResult | None],
    plan_frame: Callable[[Frame], LineContour2DPlan],
    aim_scan_factory: Callable[[], FishDetectorFn] | None = None,
    plan_frame_with_seg: Callable[[Frame, InlandSegResult | None], LineContour2DPlan] | None = None,
    detect_fish: FishDetectorFn,
    detect_fish_with_water: Callable[[Frame, Frame | None], list[FishShadow]],
    detect_patrol_fish_with_water: Callable[[Frame, Frame | None], list[FishShadow]] | None = None,
    detect_weak_fish: Callable[[Frame, Frame], list[FishShadow]] | None = None,
    c_vision: CoastalVision,
    f_vision: FishingVision,
    detector: DialogueDetector,
    fd_vision: FoodVision,
    adaptive_tracker: CoastalAdaptiveTracker,
    stop_ctrl: FishingStopController,
    net_guard: NetworkReconnectGuard,
    tracker: FishingSessionTracker,
    harvest_counts: Counter[str],
    counters: _SessionCounters,
    skip_zones: list[SkipZone],
    target_quality: str,
    verify_fish_before_release: bool,
    predictive_lead: bool,
    motion_lead: bool = False,
    direct_first_move: bool = False,
    bite_timeout: float,
    reel_timeout: float,
    auto_eat: bool,
    record_harvest: bool,
    screenshot_dir: Path | None = None,
    mask_screenshot_uid: bool = True,
    footprints_vision: CollectionAssistVision | None,
    footprints_state: HudFootprintsClaimState,
    sampler: CoastalSampleCollector | None = None,
    cast_strategy_key: str = "",
    knock_gate: KnockGate | None = None,
    independent_tracker: CoastalAdaptiveTracker | None = None,
    adaptive_predict: bool = False,
) -> tuple[Literal["continue", "stop", "stopped", "network_disconnected", "rod_equip_failed"], float]:
    """Approach shoreline air-wall, chain catches in the same pond, then resume patrol when the route permits."""
    retrying_range = counters.range_retry is not None
    counters.range_retry = None
    cur_target, cur_frame = initial_target, initial_frame
    approach_res: _ShoreApproachResult | None = None
    next_skip_until = 0.0
    bank_side = int(water_bank_side)
    return_done_dist = WATER_BANK_RETURN_DONE_LINE_DIST_PX if bank_side != 0 else SHORE_RETURN_DONE_LINE_DIST_PX

    bank_aware = cast_strategy_key == "adaptive_flick"
    if (approach_shore and bank_aware and initial_target.dist_to_player <= SHORE_APPROACH_CLOSE_FISH_PX
            and bank_offset(water_mask, initial_target.cx, initial_target.cy) is not None
            and is_ready_to_cast_inland(initial_target, water_mask=water_mask, bank_aware=True)):
        # Stepping right up to this fish can hide it behind the player mask.
        runtime.log("近岸鱼影已在短抛范围，保留当前站位。", detail=True)
        approach_shore = False
    if approach_shore or bank_side != 0:
        with timed("approach"):
            if bank_side != 0:
                approach_res = _approach_water_bank_side(
                    runtime,
                    adapter,
                    cur_target,
                    cur_frame,
                    water_side=bank_side,
                    detect_fish=detect_fish,
                    target_quality=target_quality,
                    skip_zones=skip_zones,
                    water_mask=water_mask,
                    segment_frame=segment_frame,
                    detect_fish_with_water=detect_patrol_fish_with_water,
                )
            else:
                approach_res = _approach_shore_airwall(
                    runtime,
                    adapter,
                    cur_target,
                    cur_frame,
                    detect_fish=detect_fish,
                    plan_line_fn=plan_frame,
                    target_quality=target_quality,
                    skip_zones=skip_zones,
                    water_mask=water_mask,
                    segment_frame=segment_frame,
                    detect_fish_with_water=detect_patrol_fish_with_water,
                    plan_line_with_seg=plan_frame_with_seg,
                )
        if runtime.stopped:
            counters.stop_reason = "手动停止"
            return ("stopped", next_skip_until)
        post_water = approach_res.water_mask
        if approach_res.target is None or is_fish_separated_by_land_barrier(
                approach_res.target, post_water, bank_aware=bank_aware,
        ):
            with timed("approach"):
                _return_to_white_line(
                    runtime,
                    adapter,
                    approach_res,
                    plan_line_fn=plan_frame,
                    skip_zones=skip_zones,
                    done_line_dist_px=return_done_dist,
                )
            return ("continue", task_time.monotonic() + 1.2)
        cur_target, cur_frame = approach_res.target, approach_res.frame

    chained = 0
    cancel_switches = 0
    while chained < MAX_CHAINED_SCHOOL_CATCHES:
        outcome = _fish_confirmed_target(
            runtime,
            adapter,
            c_vision,
            f_vision,
            detector,
            fd_vision,
            adaptive_tracker,
            stop_ctrl,
            net_guard,
            tracker,
            harvest_counts,
            counters,
            skip_zones,
            target=cur_target,
            target_frame=cur_frame,
            motion_lead=motion_lead,
            aim_scan_factory=aim_scan_factory,
            detect_fish=detect_fish,
            segment_frame=segment_frame,
            detect_fish_with_water=detect_fish_with_water,
            detect_weak_fish=detect_weak_fish,
            target_quality=target_quality,
            verify_fish_before_release=verify_fish_before_release,
            predictive_lead=predictive_lead,
            direct_first_move=direct_first_move,
            bite_timeout=bite_timeout,
            reel_timeout=reel_timeout,
            auto_eat=auto_eat,
            record_harvest=record_harvest,
            screenshot_dir=screenshot_dir,
            mask_screenshot_uid=mask_screenshot_uid,
            footprints_vision=footprints_vision,
            footprints_state=footprints_state,
            sampler=sampler,
            cast_strategy_key=cast_strategy_key,
            independent_tracker=independent_tracker,
            adaptive_predict=adaptive_predict,
            recast_used=retrying_range,
            knock_gate=knock_gate,
        )
        retrying_range = False
        if outcome.status == "retry_route":
            patrol.restore_pitch_quick(runtime, adapter)
            # Use the fish's original route coordinates, not its position at the water's edge.
            if approach_res is not None:
                _return_to_white_line(
                    runtime,
                    adapter,
                    approach_res,
                    plan_line_fn=plan_frame,
                    skip_zones=skip_zones,
                    done_line_dist_px=return_done_dist,
                )
            if not runtime.stopped and stop_ctrl.timed_stop() is None:
                origin = initial_target if not chained and not cancel_switches else cur_target
                counters.range_retry = RouteRecast(origin, patrol.walk_seconds, task_time.monotonic())
                runtime.log("鱼塘抛竿越界，继续沿岸巡逻，靠近原鱼影后再试。", detail=True)
            return ("continue", next_skip_until)
        if outcome.status == "stopped":
            return ("stopped", next_skip_until)
        if outcome.status == "network_failed":
            return ("network_disconnected", next_skip_until)
        if outcome.status == "stop":
            return ("stop", next_skip_until)
        if outcome.status == "network_recovered":
            if not ensure_fishing_rod_equipped(runtime, adapter, f_vision):
                return ("rod_equip_failed", next_skip_until)
            skip_zones.clear()
            patrol.restore_pitch_quick(runtime, adapter)
            break
        if outcome.status == "cancelled":
            patrol.restore_pitch_quick(runtime, adapter)
            if cancel_switches < 1 and stop_ctrl.check(counters.catches) is None and stop_ctrl.timed_stop() is None:
                alt_cap = runtime.capture()
                if alt_cap is not None:
                    alt_seg = segment_frame(alt_cap)
                    alt_water = (
                        alt_seg.water_mask
                        if (alt_seg is not None and alt_seg.water_px >= 2000)
                        else None
                    )
                    alt_ready = [
                        f
                        for f in filter_castable_inland_fishes(
                            detect_fish_with_water(alt_cap, alt_water),
                            target_quality=target_quality,
                            skip_zones=skip_zones,
                            now=task_time.monotonic(),
                        )
                        if is_ready_to_cast_inland(f, water_mask=alt_water, bank_aware=bank_aware)
                    ]
                    if alt_ready:
                        alt_confirmed = _confirm_inland_fish(
                            runtime,
                            alt_ready[0],
                            detect_fish,
                            target_quality=target_quality,
                            skip_zones=skip_zones,
                        )
                        if alt_confirmed is not None:
                            cancel_switches += 1
                            cur_target, cur_frame = alt_confirmed
                            continue
            next_skip_until = task_time.monotonic() + inland_cancel_cooldown_s(outcome.cancel_reason)
            break
        if outcome.status == "miss":
            next_skip_until = task_time.monotonic() + 1.0
            patrol.restore_pitch_quick(runtime, adapter)
            break

        chained += 1
        patrol.restore_pitch_quick(runtime, adapter)
        if stop_ctrl.check(counters.catches) is not None or stop_ctrl.timed_stop() is not None:
            break
        if chained >= MAX_CHAINED_SCHOOL_CATCHES:
            break
        after_cap = runtime.capture()
        if after_cap is None:
            break
        chain_frame_at = task_time.monotonic()
        after_seg = segment_frame(after_cap)
        after_water = after_seg.water_mask if (after_seg is not None and after_seg.water_px >= 2000) else None
        at_shore_now = approach_res is not None and approach_res.hit_airwall
        nearby_ready = [
            f
            for f in filter_castable_inland_fishes(
                detect_fish_with_water(after_cap, after_water),
                target_quality=target_quality,
                skip_zones=skip_zones,
                now=task_time.monotonic(),
            )
            if is_ready_to_cast_inland(f, water_mask=after_water, at_shore=at_shore_now, bank_aware=bank_aware)
        ]
        if not nearby_ready:
            break
        next_confirmed = _confirm_inland_fish(
            runtime,
            nearby_ready[0],
            detect_fish,
            target_quality=target_quality,
            skip_zones=skip_zones,
            chain_frame_at=chain_frame_at,
        )
        if next_confirmed is None:
            break
        cur_target, cur_frame = next_confirmed

    if approach_res is not None:
        with timed("approach"):
            if (
                patrol.legacy_white_line
                or bank_side != 0
                or outcome.status == "network_recovered"
                or stop_ctrl.check(counters.catches) is not None
                or stop_ctrl.timed_stop() is not None
            ):
                _return_to_white_line(
                    runtime,
                    adapter,
                    approach_res,
                    plan_line_fn=plan_frame,
                    skip_zones=skip_zones,
                    done_line_dist_px=return_done_dist,
                )
            else:
                patrol.resume_from_shore(runtime, adapter, approach_res, plan_frame, skip_zones)
    return ("continue", next_skip_until)


def _resolve_inland_segmenter(
    req_model: str,
    *,
    inland_segmenter: InlandSegmenterAI | None,
    fish_detector_fn: FishDetectorFn | None,
    runtime: Runtime,
) -> tuple[InlandSegmenterAI | None, str, str]:
    """Resolve the active white-line segmenter, effective model tag, and backend name."""
    if inland_segmenter is not None:
        return (inland_segmenter, req_model, str(inland_segmenter.backend))
    if fish_detector_fn is not None:
        return (None, "cv", "cv")
    if req_model in ("v6", "v4"):
        seg = get_inland_segmenter(req_model)
        if seg is not None:
            return (seg, req_model, str(seg.backend))
        label = "4 类模型（v6）" if req_model == "v6" else "经典轻量白线模型（v4）"
        runtime.log(f"{label}不可用，已自动回退至默认 4 类多光照模型（v7）。")
        fallback = get_inland_segmenter()
        if fallback is not None:
            return (fallback, f"{req_model}_fallback_v7", str(fallback.backend))
        return (None, "cv", "cv")
    seg = get_inland_segmenter()
    if seg is not None:
        return (seg, "v7", str(seg.backend))
    return (None, "cv", "cv")


def _format_inland_seg_label(active_line_model: str, seg: InlandSegmenterAI | None) -> str:
    if seg is None:
        return "纯白线视觉"
    if active_line_model == "v4":
        return f"AI 语义分割 v4 320×192 经典混合({seg.backend})"
    if active_line_model == "v6":
        return f"AI 语义分割 v6 480×288({seg.backend})"
    return f"AI 语义分割 v7 多光照 480×288({seg.backend})"


def _inland_stop_code(counters: _SessionCounters, stopped: bool) -> str:
    if stopped:
        return "stopped"
    if counters.eat_metrics.blocked:
        return counters.eat_metrics.stop_code
    if counters.telemetry_stop_reason:
        return counters.telemetry_stop_reason
    if counters.eat_metrics.failure or counters.stop_reason == "联机生机值已耗尽":
        return "stamina_exhausted"
    return "user_goal" if counters.stop_reason else "completed"


def _emit_inland_telemetry(
    counters: _SessionCounters,
    *,
    runtime: Runtime,
    patrol: _ContinuousLinePatrol,
    budget: TimeBudget | None,
    target_quality: str,
    cast_strategy_key: str,
    patrol_strategy: str = "white_line",
    route_end_mode: str,
    enable_sprint: bool,
    line_model: str,
    seg_backend: str,
    motion_lead: bool = False,
    cast_aim_adaptive_predict: bool = False,
    cast_aim_status: Mapping[str, object] | None = None,
    knock_sound_requested: bool = False,
    knock_sound_active: bool = False,
    water_plan_state: Mapping[str, object] | None = None,
) -> None:
    from maapetit.agent.telemetry import record_task_metrics

    t_stop_reason = _inland_stop_code(counters, runtime.stopped)
    extra: dict[str, object] = {}
    if budget is not None:
        seg_stats = budget.stats("seg")
        if int(seg_stats["count"]) > 0:
            extra["seg_ms_p50"] = round(float(seg_stats["p50_ms"]), 1)
            extra["seg_ms_p95"] = round(float(seg_stats["p95_ms"]), 1)
        patrol_s = round(budget.get("patrol"), 1)
        approach_s = round(budget.get("approach"), 1)
        aim_s = round(budget.get("aim"), 1)
        bite_s = round(budget.get("bite_wait") + budget.get("settle"), 1)
        reel_s = round(budget.get("reel"), 1)
        eat_s = round(budget.get("eat"), 1)
        if patrol_s > 0.0:
            extra["patrol_s"] = patrol_s
        if approach_s > 0.0:
            extra["approach_s"] = approach_s
        if aim_s > 0.0:
            extra["aim_s"] = aim_s
        if bite_s > 0.0:
            extra["bite_s"] = bite_s
        if reel_s > 0.0:
            extra["reel_s"] = reel_s
        if eat_s > 0.0:
            extra["eat_s"] = eat_s
    if counters.hud_recheck_false_stops > 0:
        extra["hud_recheck_false_stops"] = counters.hud_recheck_false_stops
    if counters.miss_causes:
        extra["miss_causes"] = dict(counters.miss_causes)
    if knock_sound_requested:
        extra["knock_sound_active"] = knock_sound_active
    if cast_strategy_key == "adaptive_flick":
        extra["motion_lead"] = motion_lead
    elif cast_strategy_key == "independent_reticle":
        extra["cast_aim_adaptive_predict"] = cast_aim_adaptive_predict
        if cast_aim_status:
            src = cast_aim_status.get("source")
            if isinstance(src, str) and src:
                extra["cast_aim_source"] = src
            raw_cal_s = cast_aim_status.get("cal_s")
            if isinstance(raw_cal_s, (int, float)) and float(raw_cal_s) > 0.0:
                extra["cast_aim_cal_s"] = round(float(raw_cal_s), 1)
    if patrol_strategy == "water_edge" and water_plan_state is not None:
        raw_plan = water_plan_state.get("plan_ticks", 0)
        raw_fb = water_plan_state.get("fallback_ticks", 0)
        plan_ticks = int(raw_plan) if isinstance(raw_plan, (int, float)) else 0
        fallback_ticks = int(raw_fb) if isinstance(raw_fb, (int, float)) else 0
        if plan_ticks > 0:
            extra["water_edge_fallback_ratio"] = round(fallback_ticks / plan_ticks, 3)
            extra["water_edge_fallback_ticks"] = fallback_ticks
    record_task_metrics(
        mode="inland_lake",
        casts=counters.casts,
        catches=counters.catches,
        gold_catches=counters.gold_catches,
        eats=counters.eats,
        grid_steps=patrol.grid_steps,
        aim_cancels=counters.aim_cancels,
        cancel_reasons=dict(counters.cancel_reasons),
        escaped=counters.escaped,
        misses=counters.misses,
        timeouts=counters.misses,
        target_quality=target_quality,
        patrol_strategy=patrol_strategy,
        cast_strategy=cast_strategy_key,
        knock_sound_gate=knock_sound_requested,
        route_end_mode=route_end_mode,
        enable_sprint=enable_sprint,
        line_model=line_model,
        seg_backend=seg_backend,
        stop_reason=t_stop_reason,
        **counters.eat_metrics.summary(),
        **extra,
    )


def _setup_knock_gate(
    runtime: Runtime, knock_silence_seconds: float
) -> tuple[KnockGate | None, KnockMonitor | None]:
    """Create and start the hook-knock audio gate for this task run.

    Falls back to vision-only fishing (with a log line) when the shared audio
    capture cannot be opened.  ``TaskStopped`` is re-raised so a stop request
    during startup is never swallowed.
    """
    monitor: KnockMonitor | None = None
    try:
        process_id: int | None = None
        try:
            info = runtime.controller.info
        except Exception:
            info = None
        if isinstance(info, dict) and is_win32_controller_info(info):
            from maapetit.agent.game_audio import window_process_id

            hwnd = info.get("hwnd")
            if type(hwnd) is int:
                process_id = window_process_id(hwnd)
        monitor = KnockMonitor(process_id)
        monitor.start(stopped=lambda: runtime.stopped)
        if not monitor.running:
            reason = monitor.failure_reason or "音频采集未能启动"
            runtime.log(f"碰钩声检测不可用（{reason}），本局回退为纯视觉钓鱼。", detail=True)
            monitor.stop()
            return None, None
        gate = KnockGate(monitor, silence_seconds=knock_silence_seconds)
        source = monitor.source
        where = "游戏进程音频" if source == "process" else "系统回环音频"
        runtime.log(
            f"碰钩声检测已启用（{where}，落水后连续 "
            f"{knock_silence_seconds:.0f} 秒未听到碰钩声则收竿重抛）。",
            detail=True,
        )
        if source == "system":
            runtime.log(
                "未能只采集游戏音频，已回退为系统回环；游戏外的音乐/语音可能干扰碰钩识别。",
                detail=True,
            )
        return gate, monitor
    except TaskStopped:
        if monitor is not None:
            monitor.stop()
        raise
    except (OSError, ValueError, RuntimeError) as exc:
        runtime.log(f"碰钩声检测初始化失败，本局回退为纯视觉钓鱼：{exc}")
        if monitor is not None:
            monitor.stop()
        return None, None


def run_inland_lake_fishing(
    runtime: Runtime,
    adapter: ForegroundInput,
    params: dict[str, Any],
    *,
    context: Any = None,
    fishing_vision: FishingVision | None = None,
    coastal_vision: CoastalVision | None = None,
    food_vision: FoodVision | None = None,
    dialogue_detector: DialogueDetector | None = None,
    network_guard: NetworkReconnectGuard | None = None,
    observe_route: Callable[[Frame], LineRouteView] = observe_line_route,
    plan_line_fn: PlanLineFn = plan_white_line_contour_2d,
    fish_detector_fn: FishDetectorFn | None = None,
    inland_segmenter: InlandSegmenterAI | None = None,
    stats_tracker: FishingSessionTracker | None = None,
    maa_task_id: int | None = None,
) -> InlandLakeFishingResult:
    """Patrol a painted line or the inner bank of a segmented pond."""
    del observe_route  # retained in signature for backwards compatibility
    f_vision = (
        FishingVision(
            fullscreen=runtime.display_profile == DisplayProfile.FULLSCREEN,
            horizontal_scale_fn=lambda: runtime.capture_horizontal_scale,
        )
        if fishing_vision is None
        else fishing_vision
    )
    c_vision = CoastalVision() if coastal_vision is None else coastal_vision
    fd_vision = (
        FoodVision(horizontal_scale_fn=lambda: runtime.capture_horizontal_scale)
        if food_vision is None else food_vision
    )
    detector = (
        DialogueDetector(
            vertical_scale_fn=lambda: runtime.capture_vertical_scale,
            horizontal_scale_fn=lambda: runtime.capture_horizontal_scale,
        )
        if dialogue_detector is None
        else dialogue_detector
    )
    net_guard = (
        NetworkReconnectGuard.from_context(context, params=params)
        if network_guard is None and context is not None
        else (NetworkReconnectGuard() if network_guard is None else network_guard)
    )
    stop_policy = parse_fishing_stop_policy(params, mode="inland_lake")
    if stop_policy.is_invalid_custom:
        runtime.log("已启用自定义停止条件，但未设置有效的钓获条数或最长执行时长，鱼塘自动钓鱼安全停止。")
        return InlandLakeFishingResult(False, 0, 0, 0, 0, "invalid_custom_stop")
    if not f_vision.bite_ready:
        runtime.log("缺少咬钩图标模板 resource/image/fishing/bite_icon.png，无法启动鱼塘自动钓鱼。")
        return InlandLakeFishingResult(False, 0, 0, 0, 0, "missing_bite_template")
    if not c_vision.reticle_ready:
        runtime.log("缺少抛竿落点指示器模板，无法启动鱼塘自动钓鱼。")
        return InlandLakeFishingResult(False, 0, 0, 0, 0, "missing_reticle_template")

    req_line_model = normalize_inland_line_model(params.get("line_model"))
    inland_seg, active_line_model, seg_backend = _resolve_inland_segmenter(
        req_line_model,
        inland_segmenter=inland_segmenter,
        fish_detector_fn=fish_detector_fn,
        runtime=runtime,
    )
    use_default_plan = plan_line_fn is plan_white_line_contour_2d
    route_end_mode = _normalize_route_end_mode(params.get("route_end_mode", "turnaround"))
    patrol_strategy = _normalize_patrol_strategy(params.get("patrol_strategy"))
    bank = None
    if use_default_plan and patrol_strategy == "inner_bank":
        if route_end_mode == "stop":
            runtime.log("已选择到达白线终点停止，本次沿白线巡逻。")
            patrol_strategy = "white_line"
        elif inland_seg is None:
            runtime.log("内岸巡逻需要鱼塘水面识别模型，请检查模型文件或改用白线路线。")
            return InlandLakeFishingResult(False, 0, 0, 0, 0, "missing_water_model")
        else:
            bank = InnerBankRoute()
    fuse_cv_white_line = active_line_model == "v4"
    water_edge_patrol = use_default_plan and patrol_strategy == "water_edge"
    water_dir_state: dict[str, Any] = {
        "side": 0,
        "armed": False,
        "last_uturn_log_at": -999.0,
    }
    water_plan_state: dict[str, Any] = {
        "miss_streak": 0,
        "in_fallback": False,
        "fallback_logged_at": -999.0,
        "plan_ticks": 0,
        "fallback_ticks": 0,
    }

    def _segment_frame(img: Frame) -> InlandSegResult | None:
        if bank is not None:
            return _segment_water_only(img)
        if inland_seg is None:
            return None
        with timed("seg"):
            return inland_seg.segment(img)

    def _segment_water_only(img: Frame) -> InlandSegResult | None:
        if inland_seg is None:
            return None
        with timed("seg"):
            return inland_seg.segment(img, refine_white_line_cv=False)

    patrol_ref: list[_ContinuousLinePatrol] = []

    def _plan_white_line(img: Frame, seg_res: InlandSegResult | None = None) -> LineContour2DPlan:
        sr = _segment_frame(img) if seg_res is None else seg_res
        if bank is not None:
            return bank.plan(sr.water_mask if sr is not None else None)
        wl_m = sr.white_line_mask if (sr is not None and sr.white_line_px >= 600) else None
        pref = patrol_ref[0].preferred_side_sign if patrol_ref else 0
        return plan_white_line_contour_2d(
            img,
            seg_white_line_mask=wl_m,
            preferred_side_sign=pref,
            fuse_cv_white_line=fuse_cv_white_line,
        )

    def _plan_water_edge(img: Frame, seg_res: InlandSegResult | None = None) -> LineContour2DPlan | None:
        sr = _segment_frame(img) if seg_res is None else seg_res
        if sr is None or sr.water_px < WATER_EDGE_MIN_WATER_PX or sr.water_mask is None:
            return None
        pref = patrol_ref[0].preferred_side_sign if patrol_ref else 0
        locked_side = int(water_dir_state["side"]) if water_dir_state["armed"] else 0
        wp = plan_water_edge_contour_2d(
            img,
            sr.water_mask,
            standoff_px=WATER_EDGE_STANDOFF_PX,
            band_half_px=WATER_EDGE_BAND_HALF_PX,
            lookahead_px=WATER_EDGE_LOOKAHEAD_PX,
            preview_px=WATER_EDGE_PREVIEW_PX,
            preferred_side_sign=pref,
            locked_water_side=locked_side,
        )
        if wp is None or not wp.found:
            return wp
        if water_dir_state["armed"] and locked_side == 0:
            # Startup could not tell the water side; lock it from the first stable plan.
            probe_h = (
                wp.preview_xy[0] - float(PLAYER_TILE_CENTER_XY[0]),
                wp.preview_xy[1] - float(PLAYER_TILE_CENTER_XY[1]),
            )
            side = detect_water_side(
                sr.water_mask,
                (float(PLAYER_TILE_CENTER_XY[0]), float(PLAYER_TILE_CENTER_XY[1])),
                probe_h,
                standoff_px=WATER_EDGE_STANDOFF_PX,
            )
            if side != 0:
                water_dir_state["side"] = side
                runtime.log(
                    f"【水岸方向】河岸在人物{'左侧 → 顺时针（CW）' if side < 0 else '右侧 → 逆时针（CCW）'}巡岸，"
                    "方向已锁定（不随意反向；仅在朝向相反时原地掉头）。",
                    detail=True,
                )
        if locked_side != 0 and wp.found and abs(wp.bearing_deg) >= 170.0:
            now_mono = task_time.monotonic()
            if now_mono - float(water_dir_state["last_uturn_log_at"]) >= 1.5:
                water_dir_state["last_uturn_log_at"] = now_mono
                runtime.log(
                    "【水岸方向】当前朝向与锁定巡岸方向相反（水域在另一侧），"
                    f"停步原地掉头{'向右' if wp.bearing_deg > 0 else '向左'}回到锁定方向。",
                    detail=True,
                )
        return wp

    def _plan_frame(img: Frame, seg_res: InlandSegResult | None = None) -> LineContour2DPlan:
        if not use_default_plan:
            return plan_line_fn(img)
        if not water_edge_patrol:
            return _plan_white_line(img, seg_res)
        water_plan_state["plan_ticks"] = int(water_plan_state["plan_ticks"]) + 1
        wp = _plan_water_edge(img, seg_res)
        if wp is not None and wp.found:
            if water_plan_state["in_fallback"]:
                runtime.log("【水岸巡逻】水域岸线重新锁定，已从白线回退切回水岸寻路。", detail=True)
            water_plan_state["in_fallback"] = False
            water_plan_state["miss_streak"] = 0
            if patrol_ref:
                patrol_ref[0].using_white_fallback = False
            return wp
        miss_streak = int(water_plan_state["miss_streak"]) + 1
        water_plan_state["miss_streak"] = miss_streak
        now_mono = task_time.monotonic()
        if miss_streak < 3:
            # Transient segmentation flicker (1-2 ticks): hold position and retry water-edge next
            # tick instead of trusting a white-line plan that snow may have turned into noise.
            if patrol_ref:
                patrol_ref[0].using_white_fallback = False
            return LineContour2DPlan(found=False, at_dead_end=False)
        water_plan_state["fallback_ticks"] = int(water_plan_state["fallback_ticks"]) + 1
        plan = _plan_white_line(img, seg_res)
        if (not water_plan_state["in_fallback"]) or (
            now_mono - float(water_plan_state["fallback_logged_at"])
        ) >= 20.0:
            water_plan_state["fallback_logged_at"] = now_mono
            runtime.log(
                f"【水岸巡逻】水域岸线连续 {miss_streak} 次未锁定（水域不足或岸线带缺失），"
                f"回退白线寻路（回退结果：{'找到白线' if plan.found else '未找到'}）。",
                detail=True,
            )
        water_plan_state["in_fallback"] = True
        if patrol_ref:
            patrol_ref[0].using_white_fallback = True
        return plan

    detect_fish: FishDetectorFn
    if fish_detector_fn is not None:
        detect_fish = fish_detector_fn
    else:
        if get_fish_detector() is None:
            runtime.log("缺少鱼影识别 ONNX 模型 resource/model/fish/fish_det.onnx，无法启动鱼塘自动钓鱼。")
            return InlandLakeFishingResult(False, 0, 0, 0, 0, "missing_fish_model")

        def _detect_fish_default(img: Frame) -> list[FishShadow]:
            return detect_inland_fish_shadows(
                img,
                use_inland_seg=(inland_seg is not None),
                inland_segmenter=inland_seg,
            )

        detect_fish = _detect_fish_default

    def _detect_fish_with_water(
        img: Frame,
        water_mask: Frame | None = None,
        *,
        for_escape: bool = False,
        conf_fish: float | None = None,
    ) -> list[FishShadow]:
        if fish_detector_fn is not None:
            return detect_fish(img)
        eff_conf = (
            conf_fish
            if conf_fish is not None
            else (INLAND_AI_ESCAPE_CONF_FISH if for_escape else INLAND_AI_CONF_FISH)
        )
        return detect_inland_fish_shadows(
            img,
            conf_fish=eff_conf,
            mask_route_line=not for_escape,
            water_mask=water_mask,
            use_inland_seg=(water_mask is None and inland_seg is not None),
            inland_segmenter=inland_seg,
        )

    detect_weak_fish: Callable[[Frame, Frame], list[FishShadow]] | None = (
        (
            lambda img, wm: _detect_fish_with_water(
                img,
                water_mask=wm,
                for_escape=True,
                conf_fish=ESCAPE_WEAK_RECHECK_CONF_FISH,
            )
        )
        if fish_detector_fn is None
        else None
    )

    sunrise_h, sunset_h, sun_ok = parse_sun_hours(params.get("sunrise"), params.get("sunset"))
    if not sun_ok:
        runtime.log(
            f"游戏日照设置无效（日出 {params.get('sunrise')!s}，日落 {params.get('sunset')!s}），"
            "按游戏默认日出 07:00、日落 16:00 识别。"
        )

    patrol = _ContinuousLinePatrol(
        plan_fn=_plan_frame,
        camera_move_fn=lambda *a, **kw: relative_camera(*a, **kw),
        sunrise_h=sunrise_h,
        sunset_h=sunset_h,
        dead_end_confirm_ticks=2 if active_line_model == "v4" else DEAD_END_CONFIRM_TICKS,
    )
    patrol.water_edge_mode = water_edge_patrol
    patrol.legacy_white_line = (not water_edge_patrol) and bank is None and patrol_strategy == "white_line_legacy"
    patrol.inner_bank = bank
    if fish_detector_fn is None:
        saved_ppd = _load_saved_yaw_px_per_deg()
        if saved_ppd is not None:
            patrol._cam_px_per_deg_samples = [saved_ppd] * CAM_CALIBRATION_MIN_SAMPLES
    patrol_ref.append(patrol)
    try:
        return _run_inland_session(
            runtime, adapter, params, patrol,
            f_vision=f_vision, c_vision=c_vision, fd_vision=fd_vision, detector=detector, net_guard=net_guard,
            stop_policy=stop_policy, stats_tracker=stats_tracker, maa_task_id=maa_task_id,
            route_end_mode=route_end_mode,
            active_line_model=active_line_model, seg_backend=seg_backend,
            seg_label=_format_inland_seg_label(active_line_model, inland_seg),
            segment_frame=_segment_frame, segment_water_only=_segment_water_only, plan_frame=_plan_frame,
            use_pond_aim_scan=fish_detector_fn is None and inland_seg is not None,
            patrol_strategy=patrol_strategy, water_edge_patrol=water_edge_patrol,
            water_dir_state=water_dir_state, water_plan_state=water_plan_state,
            detect_fish=detect_fish, detect_patrol_fish=lambda img, wm: _detect_fish_with_water(img, wm),
            detect_escape_fish=lambda img, wm: _detect_fish_with_water(img, wm, for_escape=True),
            detect_weak_fish=detect_weak_fish,
        )
    finally:
        if fish_detector_fn is None and patrol.cam_px_per_deg is not None:
            _save_yaw_px_per_deg(patrol.cam_px_per_deg)


def _yaw_calibration_path() -> Path:
    return data_directory(app_root()) / "config" / "pond_yaw_calibration.json"


def _load_saved_yaw_px_per_deg() -> float | None:
    try:
        data = json.loads(_yaw_calibration_path().read_text(encoding="utf-8"))
        val = float(data.get("px_per_deg", 0.0))
        if CAM_CALIBRATION_MIN_PX_PER_DEG <= val <= CAM_CALIBRATION_MAX_PX_PER_DEG:
            return val
    except Exception:
        return None
    return None


def _save_yaw_px_per_deg(ppd: float) -> None:
    if not (CAM_CALIBRATION_MIN_PX_PER_DEG <= ppd <= CAM_CALIBRATION_MAX_PX_PER_DEG):
        return
    path = _yaw_calibration_path()
    tmp_path: Path | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({"px_per_deg": round(float(ppd), 3)}, ensure_ascii=False)
        fd, raw_tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
        tmp_path = Path(raw_tmp)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp_path, path)
        tmp_path = None
    except Exception:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except Exception:
                pass


def _finish_inland_tracker(
    runtime: Runtime,
    tracker: FishingSessionTracker,
    counters: _SessionCounters,
    harvest_counts: Counter[str],
) -> None:
    finish_status = (
        "stopped"
        if runtime.stopped or counters.bank_failed or counters.stop_reason in ("手动停止", "丢失白线")
        else (
            "interrupted"
            if counters.eat_metrics.blocked or counters.telemetry_stop_reason in ("overlay_blocked", "network_disconnected")
            else "completed"
        )
    )
    tracker.finish(
        status=finish_status,
        stop_reason=counters.stop_reason,
        casts=counters.casts,
        catches=counters.catches,
        gold_catches=counters.gold_catches,
        eats=counters.eats,
        escaped=counters.escaped,
        timeouts=counters.misses,
        fish=harvest_counts,
    )


def _format_inland_startup_log(
    stop_policy: FishingStopPolicy,
    *,
    cast_strategy_label: str,
    target_quality: str,
    route_end_mode: str,
    enable_sprint: bool,
    footprints_vision: CollectionAssistVision | None,
    footprints_state: HudFootprintsClaimState,
    seg_label: str,
    light_desc: str,
    patrol_strategy: str = "white_line",
    inner_bank: InnerBankRoute | None = None,
) -> str:
    end_mode_zh = "终点自动掉头往返" if route_end_mode == "turnaround" else "到达白线终点停止"
    if inner_bank is not None:
        end_mode_zh = "顺时针沿内岸巡逻" if inner_bank.inward > 0 else "逆时针沿内岸巡逻"
    quality_zh = {
        "all": "全部鱼影",
        "gold_priority": "优先金边",
        "gold_only": "仅钓金边",
    }.get(target_quality, target_quality)
    sprint_zh = "直道自动奔跑" if enable_sprint else "全程步行"
    if footprints_vision is not None and footprints_vision.ready:
        fp_zh = (
            f"，每日 {footprints_state.normalized_scheduled_time} 定时领足迹"
            if footprints_state.is_scheduled_mode
            else "，自动领足迹"
        )
    else:
        fp_zh = ""
    if inner_bank is not None:
        route_zh = "分段环塘内岸巡逻"
        strategy_zh = "分段环塘内岸"
    elif patrol_strategy == "water_edge":
        route_zh = (
            f"2D 贴岸水岸线寻路（水域岸线向陆侧偏移 {WATER_EDGE_STANDOFF_PX:.0f}px、"
            f"带宽 ±{WATER_EDGE_BAND_HALF_PX:.0f}px、白线寻路回退保底）"
        )
        strategy_zh = "水岸寻路（白线保底）"
    elif patrol_strategy == "white_line_legacy":
        route_zh = "2D 经典沿线追踪（旧版）"
        strategy_zh = "白线寻路（旧版）"
    else:
        route_zh = "2D 连续沿线追踪"
        strategy_zh = "白线寻路"
    return (
        f"鱼塘自动钓鱼已启动（{stop_policy.startup_target_note()}，寻路策略：{strategy_zh}，"
        f"抛竿策略：{cast_strategy_label}，"
        f"{quality_zh}，{end_mode_zh}，{sprint_zh}{fp_zh}；"
        f"{route_zh} + {seg_label}，{light_desc}）。"
    )


def _update_inland_patrol_hud(
    plan: LineContour2DPlan,
    patrol: _ContinuousLinePatrol,
    counters: _SessionCounters,
) -> None:
    if not debug_hud.is_active():
        return
    geom_tag = ""
    if plan.staircase_like and plan.line_heading_deg is not None:
        geom_tag = f" stair={plan.line_heading_deg:+.1f}° lat={plan.signed_lateral_px:+.0f}px"
    elif plan.line_heading_deg is not None:
        geom_tag = f" head={plan.line_heading_deg:+.1f}° lat={plan.signed_lateral_px:+.0f}px"
    debug_hud.update_fishing(
        mode="inland_lake",
        phase="patrolling",
        phase_label="鱼塘内岸巡逻" if patrol.inner_bank is not None else "鱼塘 2D 沿线巡逻",
        detail=(
            f"bearing={plan.bearing_deg:+.1f}° preview={plan.preview_bearing_deg:+.1f}°{geom_tag} "
            f"reach={int(plan.reach_px)}px {'RUN' if patrol.currently_sprinting else 'WALK'}"
        ),
        cast_no=counters.casts,
        catches=counters.catches,
    )


def _ensure_inland_rod_ready(
    runtime: Runtime,
    adapter: ForegroundInput,
    f_vision: FishingVision,
    counters: _SessionCounters,
) -> InlandLakeFishingResult | None:
    if ensure_fishing_rod_equipped(runtime, adapter, f_vision):
        return None
    if not runtime.stopped and _clear_startup_blocking_popup(
        runtime, f_vision, allow_blurred_rod_hint=False
    ):
        if runtime.stopped:
            counters.stop_reason = "手动停止"
            counters.telemetry_stop_reason = "stopped"
            return InlandLakeFishingResult(False, 0, 0, 0, 0, "stopped")
        if ensure_fishing_rod_equipped(runtime, adapter, f_vision):
            return None
    counters.telemetry_stop_reason = "rod_equip_failed"
    return InlandLakeFishingResult(False, 0, 0, 0, 0, "rod_equip_failed")


def _build_inland_tracker_meta(
    *,
    target_quality: str,
    cast_strategy_key: str,
    route_end_mode: str,
    patrol_strategy: str,
    active_line_model: str,
    patrol_profile: str,
    maa_task_id: int | None,
    knock_sound_gate: bool,
    motion_lead: bool,
    adaptive_predict: bool,
) -> dict[str, Any]:
    meta: dict[str, Any] = {
        "target_quality": target_quality,
        "cast_strategy": cast_strategy_key,
        "route_end_mode": route_end_mode,
        "patrol_strategy": patrol_strategy,
        "knock_sound_gate": knock_sound_gate,
        "line_model": active_line_model,
        "patrol_profile": patrol_profile,
        "maa_task_id": maa_task_id,
    }
    if cast_strategy_key == "adaptive_flick":
        meta["motion_lead"] = motion_lead
    elif cast_strategy_key == "independent_reticle":
        meta["cast_aim_adaptive_predict"] = adaptive_predict
    return meta


def _init_water_edge_direction(
    runtime: Runtime,
    start_frame: Frame | None,
    segment_frame: Callable[[Frame], InlandSegResult | None],
    water_dir: dict[str, Any],
) -> None:
    water_dir["armed"] = True
    start_seg = segment_frame(start_frame) if start_frame is not None else None
    start_wm = (
        start_seg.water_mask
        if (start_seg is not None and start_seg.water_px >= WATER_EDGE_MIN_WATER_PX)
        else None
    )
    start_side = (
        detect_water_side(
            start_wm,
            (float(PLAYER_TILE_CENTER_XY[0]), float(PLAYER_TILE_CENTER_XY[1])),
            (0.0, -1.0),
            standoff_px=WATER_EDGE_STANDOFF_PX,
        )
        if start_wm is not None
        else 0
    )
    water_dir["side"] = start_side
    if start_side != 0:
        runtime.log(
            f"【水岸方向】启动时河岸在人物{'左侧 → 顺时针（CW）' if start_side < 0 else '右侧 → 逆时针（CCW）'}，"
            "巡岸方向已锁定（不随意反向；仅在朝向相反时原地掉头）。"
        )
    else:
        runtime.log("【水岸方向】启动时水域左右侧别暂不明确，将在首次稳定锁定岸线后确定巡岸方向。", detail=True)


def _run_inland_session(
    runtime: Runtime,
    adapter: ForegroundInput,
    params: dict[str, Any],
    patrol: _ContinuousLinePatrol,
    *,
    f_vision: FishingVision,
    c_vision: CoastalVision,
    fd_vision: FoodVision,
    detector: DialogueDetector,
    net_guard: NetworkReconnectGuard,
    stop_policy: FishingStopPolicy,
    stats_tracker: FishingSessionTracker | None,
    maa_task_id: int | None,
    route_end_mode: RouteEndMode,
    active_line_model: str,
    seg_backend: str,
    seg_label: str,
    segment_frame: Callable[[Frame], InlandSegResult | None],
    segment_water_only: Callable[[Frame], InlandSegResult | None],
    plan_frame: Callable[[Frame, InlandSegResult | None], LineContour2DPlan],
    patrol_strategy: str = "white_line",
    water_edge_patrol: bool = False,
    water_dir_state: dict[str, Any] | None = None,
    water_plan_state: Mapping[str, object] | None = None,
    detect_fish: FishDetectorFn,
    detect_patrol_fish: Callable[[Frame, Frame | None], list[FishShadow]],
    detect_escape_fish: Callable[[Frame, Frame | None], list[FishShadow]],
    detect_weak_fish: Callable[[Frame, Frame], list[FishShadow]] | None,
    use_pond_aim_scan: bool = False,
) -> InlandLakeFishingResult:
    """Run the patrol and fishing lifecycle with the selected vision backends."""
    water_dir = water_dir_state if water_dir_state is not None else {"side": 0, "armed": False, "last_uturn_log_at": -999.0}
    adaptive_tracker = CoastalAdaptiveTracker()
    bite_timeout = max(8.0, min(40.0, float(params.get("bite_timeout", 20.0))))
    reel_timeout = max(15.0, min(60.0, float(params.get("reel_timeout", 45.0))))
    # Hook-knock silence window: users may tune it (4-20 s) for slow fish schools.
    try:
        knock_silence_seconds = max(
            4.0, min(20.0, float(params.get("knock_silence_seconds", KNOCK_SILENCE_SECONDS)))
        )
    except (TypeError, ValueError):
        knock_silence_seconds = KNOCK_SILENCE_SECONDS
    auto_eat = bool(params.get("auto_eat", True))
    record_harvest = bool(params.get("record_harvest", True))
    screenshot_dir: Path | None = None
    mask_screenshot_uid = params.get("radiant_screenshot_mask_uid") is not False
    if params.get("auto_radiant_screenshot") is True:
        try:
            screenshot_dir = radiant_screenshot_dir(params.get("radiant_screenshot_dir"))
        except (ValueError, RuntimeError) as exc:
            runtime.log(f"焕彩截图目录无效，本次不保存截图：{exc}")
    align_camera = bool(params.get("align_camera", True))
    enable_sprint = bool(params.get("enable_sprint", True))
    bank = patrol.inner_bank
    effective_patrol_strategy = (
        "inner_bank"
        if bank is not None
        else (
            "water_edge"
            if water_edge_patrol
            else ("white_line_legacy" if patrol.legacy_white_line else "white_line")
        )
    )
    route_label = "内岸" if bank is not None else "白线"
    approach_shore = bank is None and bool(params.get("approach_shore", True))
    target_quality = normalize_fish_target_quality(params.get("target_quality", "all"))
    cast_strategy = resolve_coastal_cast_strategy(params.get("cast_strategy"))
    motion_lead = cast_strategy.key == "adaptive_flick" and params.get("motion_lead") is True
    independent_tracker = (
        CoastalAdaptiveTracker() if cast_strategy.aim_engine == "independent" else None
    )
    adaptive_predict = bool(params.get("cast_aim_adaptive_predict", False))
    knock_sound_requested = bool(params.get("knock_sound_gate", False))
    cast_aim_status: dict[str, object] = {}
    max_grid_steps = max(0, int(params.get("max_grid_steps", 0)))
    footprints_vision = CollectionAssistVision() if bool(params.get("auto_claim_footprints", False)) else None
    footprints_state = HudFootprintsClaimState.from_params(params)
    if footprints_vision is not None:
        warn_if_invalid_scheduled_footprints_time(runtime, footprints_state)
    counters = _SessionCounters()
    harvest_counts: Counter[str] = Counter()
    skip_zones: list[SkipZone] = []
    skip_fish_until: float = 0.0
    tracker = (
        FishingSessionTracker(
            "inland_lake",
            record_harvest=record_harvest,
            meta=_build_inland_tracker_meta(
                target_quality=target_quality,
                cast_strategy_key=cast_strategy.key,
                route_end_mode=route_end_mode,
                patrol_strategy=effective_patrol_strategy,
                active_line_model=active_line_model,
                patrol_profile="inner_bank" if bank is not None else "line_contour_2d",
                maa_task_id=maa_task_id,
                knock_sound_gate=knock_sound_requested,
                motion_lead=motion_lead,
                adaptive_predict=adaptive_predict,
            ),
            clock=active_clock(),
        )
        if stats_tracker is None
        else stats_tracker
    )
    stop_ctrl = FishingStopController(stop_policy)
    sampler = CoastalSampleCollector(mode="inland_lake", controller=runtime.controller)

    def _summary(ending: str) -> str:
        ending = fishing_summary_ending(ending, counters.stop_reason)
        reason_tag = "" if ending == "已停止" else format_stop_reason_tag(counters.stop_reason)
        eat_note = f"，自动进食 {counters.eats} 次" if counters.eats > 0 else ""
        fp_note = f"，顺手领足迹 {footprints_state.total_claimed} 项" if footprints_state.total_claimed > 0 else ""
        harvest_summary = format_harvest_summary(
            harvest_counts, counters.catches, fish_rarity=tracker.fish_rarity
        )
        harvest_note = f"；渔获统计：{harvest_summary}" if harvest_summary else ""
        return (
            f"鱼塘自动钓鱼{ending}{reason_tag}：沿{route_label}走 {patrol.grid_steps} 步，"
            f"共抛竿 {counters.casts} 次，完成收竿 {counters.catches} 条{eat_note}{fp_note}{harvest_note}。"
        )

    def _footprints_account_key() -> str | None:
        acct: object = getattr(tracker, "account_key", None)
        if isinstance(acct, str) and acct and acct != "default":
            return acct
        return None

    popup_state = _PatrolPopupState()
    retried_line_loss = False
    budget: TimeBudget | None = None
    knock_gate: KnockGate | None = None
    knock_monitor: KnockMonitor | None = None

    try:
        budget = start_budget()
        if knock_sound_requested:
            knock_gate, knock_monitor = _setup_knock_gate(runtime, knock_silence_seconds)
        rod_err = _ensure_inland_rod_ready(runtime, adapter, f_vision, counters)
        if rod_err is not None:
            return rod_err

        if footprints_vision is not None and not runtime.stopped:
            init_cap = runtime.capture()
            if init_cap is not None:
                tracker.try_detect_account(runtime, frame=init_cap)
                maybe_claim_hud_footprints(
                    runtime,
                    init_cap,
                    footprints_vision,
                    footprints_state,
                    adapter=adapter,
                    now_fn=task_time.monotonic,
                    account_key=_footprints_account_key(),
                )

        if not runtime.stopped:
            _clear_startup_blocking_popup(runtime, f_vision, allow_blurred_rod_hint=True)
        if runtime.stopped:
            counters.stop_reason = "手动停止"
            counters.telemetry_stop_reason = "stopped"
            return InlandLakeFishingResult(False, 0, 0, 0, 0, "stopped")

        ok, start_reason, start_frame, light = patrol.startup(
            runtime, adapter, align_camera=align_camera
        )
        if not ok:
            if start_reason == "empty_frame":
                runtime.log("未获取到游戏画面，鱼塘自动钓鱼停止。")
            if start_reason == "no_start_bank":
                counters.stop_reason = "未找到内岸"
            counters.telemetry_stop_reason = start_reason or "no_start_line"
            return InlandLakeFishingResult(False, 0, 0, 0, 0, counters.telemetry_stop_reason)

        sampler.submit(
            start_frame,
            "inland_startup",
            meta={
                "frame_kind": "startup",
                "line_model": active_line_model,
                "seg_backend": seg_backend,
                "route_end_mode": route_end_mode,
                "patrol_strategy": effective_patrol_strategy,
            },
        )

        if independent_tracker is not None:
            from maapetit.agent.action.cast_aim_mapping import ensure_cast_aim_ready

            ensure_cast_aim_ready(
                runtime,
                adapter,
                f_vision,
                c_vision,
                mode="pond",
                tracker=independent_tracker,
                auto_calibrate=bool(params.get("cast_aim_auto_calibrate", True)),
                status_out=cast_aim_status,
            )

        if water_edge_patrol:
            _init_water_edge_direction(runtime, start_frame, segment_frame, water_dir)

        stop_ctrl.start(maa_task_id)
        tracker.try_detect_account(runtime, frame=start_frame)
        runtime.log(
            _format_inland_startup_log(
                stop_policy,
                cast_strategy_label=cast_strategy.label_zh,
                target_quality=target_quality,
                route_end_mode=route_end_mode,
                enable_sprint=enable_sprint,
                footprints_vision=footprints_vision,
                footprints_state=footprints_state,
                seg_label=seg_label,
                light_desc=patrol.light_description(light),
                patrol_strategy=patrol_strategy,
                inner_bank=bank,
            )
        )

        while not runtime.stopped:
            if max_grid_steps > 0 and patrol.grid_steps >= max_grid_steps:
                counters.stop_reason = "达到最大步数上限"
                runtime.log(f"已达到最大步数保护上限（{max_grid_steps} 步），鱼塘自动钓鱼完成。")
                return InlandLakeFishingResult(
                    True, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "max_steps_reached"
                )

            reached_reason = stop_ctrl.check(counters.catches)
            if reached_reason is None and stop_ctrl.timed_stop() is not None:
                reached_reason = _timed_stop_label(stop_ctrl)
            if reached_reason is not None:
                counters.stop_reason = reached_reason
                runtime.log(f"已满足停止条件（{reached_reason}），鱼塘自动钓鱼安全收尾。")
                break

            patrol.refresh_lighting()
            frame = runtime.capture()
            if frame is None:
                return InlandLakeFishingResult(
                    False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "empty_frame"
                )

            guard_status, frame = _guard_patrol_frame(
                runtime,
                adapter,
                patrol,
                frame,
                f_vision=f_vision,
                fd_vision=fd_vision,
                detector=detector,
                net_guard=net_guard,
                counters=counters,
                skip_zones=skip_zones,
                auto_eat=auto_eat,
                popup_state=popup_state,
                cast_strategy_key=cast_strategy.key,
            )
            if guard_status == "continue":
                continue
            if guard_status == "stop":
                break
            if guard_status in ("stopped", "rod_equip_failed", "network_disconnected", "overlay_blocked"):
                return InlandLakeFishingResult(
                    False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, guard_status
                )

            now_t = task_time.monotonic()
            if (
                footprints_vision is not None
                and footprints_vision.ready
                and is_scheduled_footprints_claim_due(
                    footprints_state,
                    now_fn=lambda: now_t,
                    account_key=_footprints_account_key(),
                )
            ):
                patrol.stop_walk(adapter)
                patrol.sync_sprint(runtime, adapter, frame, now_t, want=False)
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
                    counters.stop_reason = "手动停止"
                    return InlandLakeFishingResult(
                        False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "stopped"
                    )
                if fp_res.triggered:
                    patrol.restore_pitch_quick(runtime, adapter)
                    continue

            if not runtime.stopped:
                stop_ctrl.patrol()
            seg_res = segment_frame(frame)
            water_mask = seg_res.water_mask if (seg_res is not None and seg_res.water_px >= 2000) else None
            # Resolve a side path before choosing a fish. The detector always
            # receives the original water mask, never the bridged steering mask.
            bank_plan = bank.plan(water_mask) if bank is not None else None
            if bank is not None and bank.rejoin_dx:
                if not patrol.rejoin_bank(runtime, adapter, frame, now_t):
                    if runtime.stopped:
                        break
                    counters.stop_reason = "未能返回内岸"
                    counters.telemetry_stop_reason = "bank_rejoin_failed"
                    runtime.log("多次尝试后仍在塘间小路上，请检查返回内岸的路线是否被挡住。")
                    return InlandLakeFishingResult(False, counters.catches, counters.casts, counters.eats,
                                                   patrol.grid_steps, "bank_rejoin_failed")
                skip_zones.clear()
                continue
            can_scan_fish = now_t >= skip_fish_until and (bank_plan is None or bank_plan.found)
            castable = (
                filter_castable_inland_fishes(
                    detect_patrol_fish(frame, water_mask),
                    target_quality=target_quality,
                    skip_zones=skip_zones,
                    now=now_t,
                )
                if can_scan_fish
                else []
            )

            retry = counters.range_retry
            if retry is not None:
                if retry.expired(patrol.walk_seconds, now_t):
                    runtime.log(f"沿{route_label}未能靠近原鱼影，结束本次越界追踪。", detail=True)
                    skip_zones.append((retry.target.cx, retry.target.cy, now_t + SKIP_ZONE_OUT_OF_RANGE_TTL_S))
                    counters.range_retry = None
                    castable = []
                else:
                    closer = retry.observe(castable, patrol.walk_seconds)
                    castable = [closer] if closer is not None else []
            approaching_fish = counters.range_retry is not None
            plan: LineContour2DPlan | None = None
            if castable:
                ready_fishes, plan = _select_ready_inland_fishes(
                    castable,
                    frame=frame,
                    seg_res=seg_res,
                    water_mask=water_mask,
                    approach_shore=approach_shore,
                    bank_aware=cast_strategy.key == "adaptive_flick",
                    allow_corner_rescue=not patrol.legacy_white_line,
                    plan_frame=plan_frame,
                )
                if ready_fishes:
                    best_fish = ready_fishes[0]
                    patrol.stop_walk(adapter)
                    patrol.sync_sprint(runtime, adapter, frame, now_t, want=False)
                    # The patrol frame was captured while still moving. Measure the bank
                    # on the settled confirmation frame and share that mask with detection.
                    confirmed_water: Frame | None = None

                    def detect_confirmed(img: Frame) -> list[FishShadow]:
                        nonlocal confirmed_water
                        seg = segment_water_only(img)
                        confirmed_water = seg.water_mask if seg is not None and seg.water_px >= 2000 else None
                        return detect_patrol_fish(img, confirmed_water)

                    confirmed = _confirm_inland_fish(
                        runtime,
                        best_fish,
                        detect_confirmed if approach_shore or bank is not None else detect_fish,
                        target_quality=target_quality,
                        skip_zones=skip_zones,
                    )
                    if runtime.stopped:
                        counters.stop_reason = "手动停止"
                        return InlandLakeFishingResult(
                            False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "stopped"
                        )
                    if confirmed is not None:
                        if counters.range_retry is not None:
                            runtime.log(f"沿{route_label}已靠近原鱼影，复核通过，补抛一次。", detail=True)
                        school_status, new_skip_until = _run_confirmed_school_session(
                            runtime,
                            adapter,
                            patrol,
                            initial_target=confirmed[0],
                            initial_frame=confirmed[1],
                            water_mask=confirmed_water,
                            approach_shore=(approach_shore and not water_edge_patrol),
                            water_bank_side=(int(water_dir.get("side", 0)) if water_edge_patrol else 0),
                            segment_frame=segment_water_only,
                            plan_frame=lambda img: plan_frame(img, None),
                            plan_frame_with_seg=plan_frame,
                            aim_scan_factory=(
                                (lambda: _make_pond_aim_scan(segment_water_only, detect_patrol_fish, motion_lead=motion_lead))
                                if cast_strategy.key == "adaptive_flick" and use_pond_aim_scan else None
                            ),
                            detect_fish=detect_fish,
                            detect_fish_with_water=detect_escape_fish,
                            detect_patrol_fish_with_water=detect_patrol_fish,
                            detect_weak_fish=detect_weak_fish,
                            c_vision=c_vision,
                            f_vision=f_vision,
                            detector=detector,
                            fd_vision=fd_vision,
                            adaptive_tracker=adaptive_tracker,
                            stop_ctrl=stop_ctrl,
                            net_guard=net_guard,
                            tracker=tracker,
                            harvest_counts=harvest_counts,
                            counters=counters,
                            skip_zones=skip_zones,
                            target_quality=target_quality,
                            verify_fish_before_release=cast_strategy.verify_fish_before_release,
                            predictive_lead=cast_strategy.predictive_lead,
                            motion_lead=motion_lead,
                            direct_first_move=cast_strategy.direct_first_move,
                            bite_timeout=bite_timeout,
                            reel_timeout=reel_timeout,
                            auto_eat=auto_eat,
                            record_harvest=record_harvest,
                            screenshot_dir=screenshot_dir,
                            mask_screenshot_uid=mask_screenshot_uid,
                            footprints_vision=footprints_vision,
                            footprints_state=footprints_state,
                            sampler=sampler,
                            cast_strategy_key=cast_strategy.key,
                            knock_gate=knock_gate,
                            independent_tracker=independent_tracker,
                            adaptive_predict=adaptive_predict,
                        )
                        if new_skip_until > skip_fish_until:
                            skip_fish_until = new_skip_until
                        if school_status == "stop":
                            break
                        if school_status in ("stopped", "network_disconnected", "rod_equip_failed"):
                            counters.telemetry_stop_reason = school_status
                            return InlandLakeFishingResult(
                                False,
                                counters.catches,
                                counters.casts,
                                counters.eats,
                                patrol.grid_steps,
                                school_status,
                            )
                        continue
                else:
                    approaching_fish = True

            if plan is None:
                plan = bank_plan if bank_plan is not None else plan_frame(frame, seg_res)
            _update_inland_patrol_hud(plan, patrol, counters)

            with timed("patrol"):
                step_status, fwd_px = patrol.step(
                    runtime,
                    adapter,
                    frame,
                    plan,
                    now=now_t,
                    align_camera=align_camera,
                    loop_at_end=(route_end_mode == "turnaround"),
                    has_fish_candidate=approaching_fish or bool(castable),
                    enable_sprint=enable_sprint and counters.range_retry is None,
                )
            if step_status == "moved":
                if plan.found:
                    retried_line_loss = False
                skip_zones = shift_skip_zones(skip_zones, shift_dy=fwd_px, now=task_time.monotonic())
            elif step_status == "turned_around":
                skip_zones.clear()
                skip_fish_until = 0.0
            elif step_status == "corner_needs_camera":
                counters.stop_reason = "需要自动转镜头"
                counters.telemetry_stop_reason = "corner_needs_camera"
                runtime.log(f"{route_label}在此转弯或到达终点，但未开启自动转镜头，鱼塘自动钓鱼停止。")
                return InlandLakeFishingResult(
                    False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "corner_needs_camera"
                )
            elif step_status == "line_lost":
                if not retried_line_loss and _clear_line_loss_popup(runtime, f_vision):
                    retried_line_loss = True
                    _reset_patrol_after_overlay(patrol, popup_state)
                    patrol.reset_line_search()
                    patrol.restore_pitch_quick(runtime, adapter)
                    runtime.log(f"{route_label}丢失前检测到弹窗，已关闭并重新寻找{route_label}。", detail=True)
                    continue
                if runtime.stopped:
                    break
                if bank is not None:
                    counters.stop_reason = "丢失内岸"
                    counters.telemetry_stop_reason = "bank_lost"
                    runtime.log("无法确认内岸位置，鱼塘自动钓鱼停止。请检查脚边的水面是否被遮挡。")
                    return InlandLakeFishingResult(False, counters.catches, counters.casts, counters.eats,
                                                   patrol.grid_steps, "bank_lost")
                counters.stop_reason = "丢失白线"
                counters.telemetry_stop_reason = "line_lost"
                sampler.submit(
                    frame,
                    "inland_line_lost",
                    meta={
                        "frame_kind": "patrol",
                        "grid_steps": patrol.grid_steps,
                        "line_model": active_line_model,
                        "seg_backend": seg_backend,
                    },
                    priority=True,
                )
                runtime.log(
                    f"看不到脚下的白线，鱼塘自动钓鱼停止（共钓获 {counters.catches} 条）。"
                    "请检查白线是否连续、有没有被物件挡住。"
                )
                return InlandLakeFishingResult(
                    False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "line_lost"
                )
            elif step_status == "route_end":
                counters.stop_reason = "到达路线终点"
                counters.telemetry_stop_reason = "route_end"
                break

        if runtime.stopped:
            counters.stop_reason = "手动停止"
            counters.telemetry_stop_reason = "stopped"
            return InlandLakeFishingResult(
                False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "stopped"
            )
        if counters.eat_metrics.blocked:
            counters.telemetry_stop_reason = counters.eat_metrics.stop_code
            return InlandLakeFishingResult(
                False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, counters.telemetry_stop_reason
            )
        if not counters.telemetry_stop_reason:
            counters.telemetry_stop_reason = _inland_stop_code(counters, runtime.stopped)
        return InlandLakeFishingResult(
            True,
            counters.catches,
            counters.casts,
            counters.eats,
            patrol.grid_steps,
            counters.stop_reason or "completed",
        )
    except NavigationError as exc:
        if runtime.stopped:
            counters.stop_reason = "手动停止"
            counters.telemetry_stop_reason = "stopped"
            return InlandLakeFishingResult(
                False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "stopped"
            )
        counters.telemetry_stop_reason = "navigation_error"
        runtime.log(f"鱼塘自动钓鱼因操作异常安全停止：{exc}")
        return InlandLakeFishingResult(
            False, counters.catches, counters.casts, counters.eats, patrol.grid_steps, "navigation_error"
        )
    finally:
        if knock_monitor is not None:
            knock_monitor.stop()
        if budget is not None:
            stop_budget()
        patrol.close(adapter)
        adapter.release()
        _finish_inland_tracker(runtime, tracker, counters, harvest_counts)
        _emit_inland_telemetry(
            counters,
            runtime=runtime,
            patrol=patrol,
            budget=budget,
            target_quality=target_quality,
            cast_strategy_key=cast_strategy.key,
            patrol_strategy=effective_patrol_strategy,
            route_end_mode=route_end_mode,
            enable_sprint=enable_sprint,
            line_model=active_line_model,
            seg_backend=seg_backend,
            motion_lead=motion_lead,
            cast_aim_adaptive_predict=adaptive_predict,
            cast_aim_status=cast_aim_status,
            knock_sound_requested=knock_sound_requested,
            knock_sound_active=knock_gate is not None,
            water_plan_state=water_plan_state,
        )
        if runtime.stopped or counters.bank_failed:
            runtime.log(_summary("已停止"), after_stop=True)
        else:
            runtime.log(_summary("已完成"))


@agent_action("maapetit.inland_lake_fishing")
class InlandLakeFishingAction(CustomAction):
    """CustomAction entry for inland-lake patrol auto-fishing."""

    def run(self, context, argv) -> bool:
        runtime = Runtime(context)
        adapter = runtime._foreground_input()
        params = parse_custom_param(argv.custom_action_param)
        result = run_inland_lake_fishing(
            runtime, adapter, params, context=context,
            maa_task_id=getattr(getattr(argv, "task_detail", None), "task_id", None),
        )
        return bool(result.succeeded)
