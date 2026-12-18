"""Registration-free OpenCV vision helpers for top-down coastal patrol fishing.

Provides four geometry- and optics-based detectors normalized to 1280x720:
1. `segment_open_ocean`: Segments deep fish-bearing ocean (strongly red-absorbed
   high-saturation cyan-blue water) while rejecting shallow green coral flats,
   dry/wet beach sand, rocks, and wooden piers.
2. `analyze_coastline`: Tracks the shoreline drop-off boundary on either side
   (`"left"` or `"right"`) and computes a pure-pursuit lookahead steering error
   so the character walks smoothly along curved coasts and shoals.
3. `detect_fish_shadows`: Finds dark single-fish silhouettes and fish schools
   inside the open ocean via local green-channel background subtraction.
4. `detect_cast_reticle`: Locates the held-LMB cast target indicator using
   high-pass bobber template matching + elliptical ring continuity to classify
   `"hit"` (solid glowing ring locked onto fish), `"miss"` (dashed ring on open
   water), or `"red"` (invalid hollow red ring on land).
"""
from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field, replace
import math
from pathlib import Path
import time as wall_time
from types import MappingProxyType
from typing import TYPE_CHECKING, Literal, Protocol, cast

import cv2
import numpy as np

from maapetit.agent.adaptive_flick import (
    AdaptiveProfile, AxisResponse, CastMode, SwimTrack, camera_shift, raw_size, safe_lead, scene_sample,
)
from maapetit.agent.img_types import Frame, MaskBool
from maapetit.agent.cast_aim_calibration import (
    CAST_AIM_GAIN_MAX,
    AimGainCache,
    AimGainCacheKey,
)
from maapetit.agent.cast_aim_prediction import (
    MovingSpeedRange,
    MovingSpeedStore,
    SpeedBand,
)
from maapetit.agent.flick_calibration import (
    ADAPTIVE_GAIN_MAX, FlickCalibration, FlickModel, FlickObservation, FlickTrial, MotionContext, plan_z,
)
from maapetit.agent.coastal_ai import get_coastal_segmenter, get_fish_detector, get_reticle_classifier
from maapetit.agent import debug_hud, video_annotations
from maapetit.agent.daily.runtime import RESOURCE
from maapetit.agent.time_budget import timed_fn

if TYPE_CHECKING:
    from maapetit.agent.protocols import (
        CoastalVisionProtocol,
        FishingVisionProtocol,
        ForegroundInputProtocol,
        RuntimeProtocol,
    )


COAST_RED_LINE_ROI = (80, 100, 1120, 480)
PLAYER_SCREEN_CENTER = (640.0, 420.0)
# A single cast may refine a stable gain by at most 3% per axis.  This applies
# symmetrically: both suspicious increases and decreases are rejected.
CAST_AIM_GUARDED_GAIN_TOLERANCE = 0.03

_BOBBER_SCALES = (0.80, 0.88, 0.96, 1.0, 1.08, 1.16)
_BOBBER_MATCH_THRESHOLD = 0.56
_ELLIPSE_THETAS = np.linspace(0.0, 2.0 * np.pi, 72, endpoint=False, dtype=np.float32)
_ELLIPSE_COS = np.cos(_ELLIPSE_THETAS)
_ELLIPSE_SIN = np.sin(_ELLIPSE_THETAS)
_RED_THETAS = np.linspace(0.0, 2.0 * np.pi, 36, endpoint=False, dtype=np.float32)
_RED_COS = np.cos(_RED_THETAS)
_RED_SIN = np.sin(_RED_THETAS)
_BEACON_THETAS = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False, dtype=np.float32)
_BEACON_COS = np.cos(_BEACON_THETAS)
_BEACON_SIN = np.sin(_BEACON_THETAS)

_MICRO_SWEEP_OFFSETS: tuple[tuple[int, int], ...] = (
    (42, 0),
    (28, -32),
    (-28, -32),
    (-42, 0),
    (-28, 32),
    (28, 32),
)


@dataclass(frozen=True)
class CoastlineState:
    ocean_ratio: float
    ahead_x: float | None
    side_x: float | None
    steer_err_x: float | None  # >0: steer right, <0: steer left
    has_ahead_coast: bool
    front_ocean_ratio: float = 0.0  # deep-ocean fraction directly ahead (top-center band)
    inland_ocean_ratio: float = 0.0  # deep-ocean fraction on the inland half opposite the active ocean side


@dataclass(frozen=True)
class Contour2DPlan:
    """2D 距离场等高线纯追踪规划结果（以俯视画面角色脚下为原点）。"""

    bearing_deg: float  # [-180, +180]: >0 右转, <0 左转
    preview_bearing_deg: float  # 远处 280px 前瞻弯道偏角（用于提前降速/控奔跑）
    dist_to_lane_px: float  # 角色到等高线巡逻轨的最近欧氏距离（像素）
    player_ocean_dist_px: float  # 角色到最近深海/木码头边界的欧氏距离（像素）


@dataclass(frozen=True)
class FishShadow:
    cx: float
    cy: float
    area_px: int
    peak_contrast: float
    box: tuple[int, int, int, int]
    dist_to_player: float
    is_gold: bool = False
    source: str = "primary"
    # Steering metadata only. Never change the detector center, hit verification,
    # fish velocity or calibration samples to the displaced aiming point.
    bank_offset: tuple[int, int] | None = None
    lead_water: Frame | None = field(default=None, compare=False, repr=False)


ADAPTIVE_FISH_BRANCHES: tuple[str, ...] = (
    "primary",
    "day_neutral",
    "gold",
    "dusk_chroma",
    "night_rim",
    "ai_fish",
    "ai_gold",
)


FISH_TARGET_QUALITIES = ("all", "gold_priority", "gold_only")
RECAST_SEARCH_RADIUS_PX = 260.0
COASTAL_FISH_MAX_Y = 665
_CAST_TARGET_SNAP_RADIUS = 210.0
_CAST_TARGET_CAMERA_SHIFT_REANCHOR_RADIUS = 460.0
_CAST_TARGET_HIT_RADIUS = 135.0
_COASTAL_CAST_VERIFY_RADIUS = 85.0  # Screen pixels at the normalized 1280x720 resolution.
_COASTAL_CAST_RECHECK_DRIFT = 40.0
_COASTAL_CAST_CENTER_MIN_OFFSET = 17.0
_COASTAL_CAST_CENTER_SECOND_MIN_OFFSET = 18.0
_COASTAL_CAST_CENTER_MAX_STEP = 52.0
_COASTAL_CAST_CENTER_STEP_FRACTION = 0.80
_COASTAL_CAST_CENTER_SECOND_STEP_FRACTION = 0.70
_COASTAL_CAST_CENTER_MAX_NUDGES = 2
_COASTAL_CAST_MOVING_SKIP_MAX_OFFSET = 32.0
_COASTAL_CAST_CENTER_RECHECK_HEADROOM_S = 0.18
_CAST_AIM_STEP_SETTLE_S = 0.065
_CAST_DIRECT_SETTLE_S = 0.120
_CAST_DIRECT_SAMPLE_GAP_S = 0.030
_CAST_DIRECT_MAX_TRAVEL_ERROR = 0.25
_CAST_DIRECT_MAX_SAMPLES = 8
_CAST_RESPONSE_TIMEOUT_S = 0.45
_CAST_CHUNK_GAP_S = 0.012
_CAST_MAX_CHUNKS = 16  # At most 180 ms of inter-chunk delays.
_CAST_DIRECT_MIN_DISTANCE = 75.0
_CAST_DIRECT_NEAR_PX = 50.0
_CAST_DIRECT_DRIFT_PX = 8.0
_CAST_MOVING_SPEED = 26.0  # normalized screen pixels per second
_CAST_LEAD_MAX_PX = 28.0


@dataclass(frozen=True)
class CoastalCastStrategySpec:
    """Behavior parameters for a selectable coastal patrol casting strategy."""

    key: str
    label_zh: str
    verify_fish_before_release: bool
    predictive_lead: bool
    direct_first_move: bool = False
    aim_engine: str = "legacy"


DEFAULT_COASTAL_CAST_STRATEGY = "center_recheck"
COASTAL_CAST_STRATEGY_SPECS: dict[str, CoastalCastStrategySpec] = {
    "center_recheck": CoastalCastStrategySpec(
        key="center_recheck",
        label_zh="落点复核微调",
        verify_fish_before_release=True,
        predictive_lead=True,
    ),
    "flick_cast": CoastalCastStrategySpec(
        key="flick_cast",
        label_zh="甩狙",
        verify_fish_before_release=True,
        predictive_lead=True,
        direct_first_move=True,
    ),
    "independent_reticle": CoastalCastStrategySpec(
        key="independent_reticle",
        label_zh="独立标定瞄准（预览）",
        verify_fish_before_release=True,
        predictive_lead=False,
        # Use a capped direct first move (80% in the independent entry) so far
        # targets are reached in far fewer feedback steps without the old
        # full-distance flick that could cross the fish and time out.
        direct_first_move=True,
        aim_engine="independent",
    ),
    "adaptive_flick": CoastalCastStrategySpec(
        key="adaptive_flick",
        label_zh="甩狙2.0",
        verify_fish_before_release=True,
        predictive_lead=False,
        direct_first_move=True,
    ),
}


def normalize_coastal_cast_strategy(raw: object) -> str:
    """Normalize coastal casting strategy to a registered strategy key."""
    val = str(raw or DEFAULT_COASTAL_CAST_STRATEGY).strip().lower()
    return val if val in COASTAL_CAST_STRATEGY_SPECS else DEFAULT_COASTAL_CAST_STRATEGY


def resolve_coastal_cast_strategy(raw: object) -> CoastalCastStrategySpec:
    """Resolve a coastal casting strategy key into its behavior specification."""
    return COASTAL_CAST_STRATEGY_SPECS[normalize_coastal_cast_strategy(raw)]


def normalize_fish_target_quality(raw: object) -> str:
    """Normalize fish quality policy to `"all" | "gold_priority" | "gold_only"`."""
    val = str(raw or "all").strip().lower()
    return val if val in FISH_TARGET_QUALITIES else "all"


def select_fish_shadows(
    fishes: list[FishShadow],
    target_quality: str = "all",
) -> list[FishShadow]:
    """Filter and prioritize detected fish shadows according to `target_quality`.

    - `"all"`: keep original distance/size ranking.
    - `"gold_priority"`: place gold-rimmed high-quality fish shadows ahead of ordinary
      ones while preserving relative ordering within each tier.
    - `"gold_only"`: keep only gold-rimmed high-quality fish shadows.
    """
    policy = normalize_fish_target_quality(target_quality)
    if not fishes or policy == "all":
        return list(fishes)
    if policy == "gold_only":
        return [f for f in fishes if f.is_gold]
    gold = [f for f in fishes if f.is_gold]
    normal = [f for f in fishes if not f.is_gold]
    return gold + normal


def match_fish_shadow(
    fishes: Iterable[FishShadow],
    xy: tuple[float, float],
    *,
    max_distance: float,
    is_gold: bool | None = None,
) -> FishShadow | None:
    """Find the closest compatible shadow within the expected screen displacement."""
    best = None
    best_distance = max_distance
    for fish in fishes:
        if is_gold is not None and fish.is_gold != is_gold:
            continue
        distance = math.hypot(fish.cx - xy[0], fish.cy - xy[1])
        if distance <= max_distance and (best is None or distance < best_distance):
            best, best_distance = fish, distance
    return best


@dataclass
class RouteRecast:
    """Track a cancelled target while normal route steering continues, without issuing input."""

    target: FishShadow
    start_walk: float
    started_at: float
    start_distance: float = field(init=False)
    ready: bool = False

    def __post_init__(self) -> None:
        self.start_distance = self.target.dist_to_player

    def expired(self, walk: float, now: float) -> bool:
        # The wall-clock bound also covers pivots or a blocked patrol with no walking.
        return walk - self.start_walk >= 1.6 or now - self.started_at >= 4.0

    def observe(self, fishes: Iterable[FishShadow], walk: float) -> FishShadow | None:
        # Track across frames including turns. A missed detection does not end the retry.
        fish = match_fish_shadow(
            fishes, (self.target.cx, self.target.cy), max_distance=145.0, is_gold=self.target.is_gold,
        )
        if fish is None:
            return None
        self.target = fish
        # Compare distances in the patrol view, never against coordinates from the cast camera.
        self.ready = walk - self.start_walk >= 0.10 and self.start_distance - fish.dist_to_player >= 15.0
        return fish if self.ready else None


def reacquire_nearby_fish(
    runtime: RuntimeProtocol,
    target: FishShadow,
    detect_candidates: Callable[[Frame], Iterable[FishShadow]],
    *,
    first_frame: Frame | None = None,
    search_radius_px: float = 145.0,
) -> tuple[FishShadow, Frame] | None:
    """Look for the previous fish in fresh frames from the same spot."""
    for attempt in range(3):
        if attempt:
            runtime.sleep(0.15)
        if runtime.stopped:
            return None
        frame = first_frame if attempt == 0 and first_frame is not None else runtime.capture()
        nearest = match_fish_shadow(
            detect_candidates(frame), (target.cx, target.cy),
            max_distance=search_radius_px, is_gold=target.is_gold,
        )
        if nearest is not None:
            return nearest, frame
    return None


@dataclass(frozen=True)
class ShoreFeatures:
    """Rotation- and translation-invariant ORB features on static shore scenery."""

    keypoints: tuple[cv2.KeyPoint, ...]
    descriptors: Frame | None


_SHORE_ORB = cv2.ORB.create(nfeatures=500)
_SHORE_BF = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=False)


@dataclass(frozen=True)
class CastReticle:
    state: str  # "hit" | "miss" | "red"
    cx: int
    cy: int
    score: float
    coverage: float
    transitions: int
    inner_bright: int


@dataclass(frozen=True)
class AimResult:
    status: str  # "hit_cast" | "fallback_cast" | "cancelled" | "stamina" | "stopped"
    frame: Frame | None
    drop_xy: tuple[int, int] | None = None
    cancel_reason: str | None = None  # e.g. "on_target_miss", "out_of_range", "no_reticle", "target_lost"
    target_source: str | None = None
    rejected_sources: tuple[str, ...] = ()
    aim_frame: Frame | None = None
    ring_diag: tuple[float, int, int] | None = None
    miss_frame: Frame | None = None
    miss_xy: tuple[int, int] | None = None
    red_frame: Frame | None = None
    red_xy: tuple[int, int] | None = None
    target_box: tuple[int, int, int, int] | None = None
    target_conf: float | None = None
    target_is_gold: bool = False
    #: perf_counter timestamp at the mouse release that actually cast this line (None for cancels).
    released_at: float | None = None


@dataclass(frozen=True)
class _CalibBaseline:
    """Coupled ocean-lighting baseline `(v, rb)` used to decay stale sensitivity biases."""

    v: float
    rb: float


@dataclass(frozen=True)
class _ReticleGain:
    """Coupled mouse-delta -> 1280x720 reticle-pixel gain persisted across casts."""

    x: float
    y: float


@dataclass(frozen=True)
class _VerifyRejectStreak:
    """Consecutive multi-angle verification rejections attributed to a single branch."""

    source: str
    count: int


@dataclass
class _OceanEmaState:
    """Internal cross-frame ocean appearance EMA and static-confirmed anchor envelope."""

    confirmed_frames: int = 0
    ema_b: float = 0.0
    ema_g: float = 0.0
    ema_r: float = 0.0
    ema_v: float = 0.0
    ema_s: float = 0.0
    ema_bg: float = 0.0
    ema_rb: float = 0.0
    ema_b_std: float = 10.0
    ema_g_std: float = 10.0
    ema_r_std: float = 10.0
    ema_v_std: float = 10.0
    ema_bg_std: float = 8.0
    ema_rb_std: float = 10.0
    anchor_v: float = 0.0
    anchor_bg: float = 0.0
    anchor_rb: float = 0.0
    fallback_streak: int = 0
    lost_frames: int = 0
    ema_rescues: int = 0
    last_ocean_mode: str = "init"


@dataclass
class _IndependentGainTrial:
    """Independent cast-aim provisional gains (kept separate from FlickModel)."""

    previous_candidates: dict[int, list[float]]
    values: list[float | None] = field(default_factory=lambda: [None, None])
    corrections: int = 0
    rejected: str = ""

    def motion(self, *, direct: bool, probing: bool, retry: bool) -> None:
        if not direct:
            self.corrections += 1
        if retry:
            self.rejected = "限幅重试"
        elif probing:
            self.rejected = "微扫探测"
        elif self.corrections > 3 and not self.rejected:
            self.rejected = "多次纠偏"


class _IndependentGainHistory:
    """Bounded per-axis history used only by the independent cast entry."""

    def __init__(self, seed: tuple[float | None, float | None] = (None, None)) -> None:
        self.samples: list[list[float]] = [[] if value is None else [value] for value in seed]

    def accept(self, axis: int, value: float, current: float) -> float:
        window = self.samples[axis]
        window.append(value)
        del window[:-5]
        if len(window) == 1:
            return value
        ordered = sorted(window)
        middle = len(ordered) // 2
        med = ordered[middle] if len(ordered) % 2 else (ordered[middle - 1] + ordered[middle]) / 2.0
        weight = 0.25 if len(window) >= 4 else 0.5
        delta = (med - current) * weight
        limit = current * 0.08
        return round(current + max(-limit, min(limit, delta)), 4)


class CoastalAdaptiveTracker:
    """Session-scoped online adaptation complementing static coastal optical rules.

    Two strictly bounded closed-loop mechanisms:
    1. **Cross-frame EMA ocean appearance tracking**: Learns the calm interior color
       statistics (BGR, V, B-G, R-B and robust MAD spreads) from statically confirmed
       deep-ocean frames. Only activates as a transitional fallback when all static
       tiers collapse (`area < 20000`), while preserving hard physical rejections
       against glowing blue/pink surf foam, saturated red sand, green reefs/grass,
       and beige inland plazas, and staying bounded within an anchor drift envelope.
    2. **Reticle `hit / miss` closed-loop per-branch sensitivity**: Scales contrast
       thresholds per detection branch within tight safety bounds (`[0.78, 1.35]`,
       `[0.85, 1.35]` for `"gold"`) without ever loosening geometric, hue, surf, or
       shore-attachment guards:
       - Confirmed `on_target_miss` (reticle stayed dashed on candidate) tightens ONLY
         the offending branch and reels back any over-relaxed dry-spell probe.
       - Confirmed `hit_cast` (solid reticle on real fish) gently relaxes prior
         penalties and retains a working loosened probe under dim/low-contrast scenes.
       - Prolonged zero-candidate patrol over confirmed deep ocean gently lowers
         contrast thresholds step-by-step to recover faint fish shadows.
       - Significant lighting transitions automatically decay stale branch biases
         halfway back toward neutral `1.0`.
    """

    MIN_CONFIRM_FRAMES = 3
    MIN_SCALE = 0.78
    GOLD_MIN_SCALE = 0.85
    MAX_SCALE = 1.35

    def __init__(self, *, global_scale: float = 1.0) -> None:
        self._ocean = _OceanEmaState()
        self._global_scale: float = float(max(self.MIN_SCALE, min(self.MAX_SCALE, global_scale)))
        self._branch_bias: dict[str, float] = {b: 1.0 for b in ADAPTIVE_FISH_BRANCHES}
        self._hit_count: int = 0
        self._false_positive_count: int = 0
        self.px_per_deg: float | None = None
        self._verify_reject: _VerifyRejectStreak | None = None
        self._last_activity_at: float | None = None
        self._last_relax_at: float | None = None
        self._calib_baseline: _CalibBaseline | None = None
        self._reticle_gain: _ReticleGain | None = None
        self._reticle_samples: tuple[int, int] = (0, 0)
        self.adaptive_profile: AdaptiveProfile | None = None
        self._flick_cache: AimGainCache | FlickCalibration | None = None
        self._flick_trial: FlickTrial | _IndependentGainTrial | None = None
        self._aim_log_label = "甩狙"
        self._independent_gain_history = _IndependentGainHistory()
        # Independent cast-aim only: online samples are held in memory until a
        # second equally clean cast agrees.  A single noisy cast never rewrites
        # the persistent calibration.
        self._guarded_learning = False
        self._guarded_pending: tuple[tuple[float | None, float | None], tuple[bool, bool]] | None = None
        # Retain at most two recent correction candidates per axis across casts.
        self._correction_gain: dict[int, list[float]] = {}
        self._flick_model = FlickModel()
        self._flick_mode: str | None = None
        self._flick_overshoots = 0
        # Per-action screen-speed range and optional range-derived lead.
        self.moving_speed_range = MovingSpeedRange()
        self._speed_store: MovingSpeedStore | None = None
        self._last_release_attempt: tuple[float, float, SpeedBand] | None = None

    def begin_flick(self, runtime: RuntimeProtocol, mode: Literal["coastal", "pond"]) -> None:
        """Load once per capture geometry, after the first real screenshot."""
        viewport = getattr(runtime, "frame_viewport", None)
        key = (mode, *viewport.content_size) if viewport is not None else None
        self._aim_log_label = "甩狙"
        self._guarded_learning = False
        self._guarded_pending = None
        current_flick = isinstance(self._flick_cache, FlickCalibration)
        current_key = self._flick_cache.key if current_flick and self._flick_cache is not None else None
        if (
            mode != self._flick_mode
            or key != current_key
            or (key is not None and not current_flick)
        ):
            self._flick_mode = mode
            self._flick_cache = FlickCalibration(key) if key is not None else None
            saved = self._flick_cache.load() if self._flick_cache else None
            self._flick_model = saved or FlickModel()
            self._flick_overshoots = 0
            self._correction_gain.clear()
            self._independent_gain_history = _IndependentGainHistory((None, None))
        self._flick_trial = self._flick_model.snapshot()

    def finish_flick(
        self,
        runtime: RuntimeProtocol,
        result: AimResult,
        *,
        max_gain: float = 10.0,
    ) -> None:
        trial, self._flick_trial = self._flick_trial, None
        if trial is None or runtime.stopped:
            return
        cache = self._flick_cache
        viewport = getattr(runtime, "frame_viewport", None)
    def finish_flick(
        self,
        runtime: RuntimeProtocol,
        result: AimResult,
        *,
        max_gain: float = 10.0,
    ) -> None:
        trial, self._flick_trial = self._flick_trial, None
        if trial is None:
            return
        if runtime.stopped:
            if self._guarded_learning:
                self._guarded_pending = None
            return
        cache = self._flick_cache
        viewport = getattr(runtime, "frame_viewport", None)
        if isinstance(trial, _IndependentGainTrial):
            gain_cache = cast(AimGainCache | None, cache)
            reason = trial.rejected
            if gain_cache is not None and (
                viewport is None or viewport.content_size != gain_cache.key[1:3]
            ):
                reason = "分辨率改变"
            if result.status != "hit_cast" or reason:
                self._correction_gain = trial.previous_candidates
                if self._guarded_learning:
                    self._guarded_pending = None
                if not runtime.stopped:
                    runtime.log(
                        f"{self._aim_log_label}跳过学习（{result.cancel_reason or reason or result.status}），"
                        f"保留稳定倍率 {self.reticle_gain or (3.2, 3.2)}。", detail=True,
                    )
                return
            x, y = trial.values
            if x is None and y is None:
                return
            before = self.reticle_gain or (3.2, 3.2)
            observed = (x is not None, y is not None)
            if self._guarded_learning:
                self._finish_guarded_learning(
                    runtime, trial, gain_cache, before, (x, y), observed
                )
                return
            stable = (
                self._independent_gain_history.accept(0, x, before[0]) if x is not None else before[0],
                self._independent_gain_history.accept(1, y, before[1]) if y is not None else before[1],
            )
            self.record_reticle_gain(*stable, observed=observed, max_gain=max_gain)
            runtime.log(f"{self._aim_log_label}稳定倍率：{before} → {stable}，本竿纠偏 {trial.corrections} 次。", detail=True)
            if gain_cache is not None and not gain_cache.save(stable, observed):
                runtime.log(
                    f"{self._aim_log_label}倍率缓存写入失败，本次任务继续使用内存校准。",
                    detail=True,
                )
            return
        if not isinstance(trial, FlickTrial):
            return
        flick_cache = cast(FlickCalibration | None, cache)
        if flick_cache is not None and (
            viewport is None or viewport.content_size != flick_cache.key[1:]
        ):
            runtime.log("甩狙跳过学习：分辨率改变。", detail=True)
            return
        success = result.status == "hit_cast"
        reports = self._flick_model.commit(trial, success)
        if reports:
            runtime.log(f"甩狙结算 {result.status}：{' '.join(reports)}", detail=True)
            if success and flick_cache is not None and not flick_cache.save(self._flick_model):
                runtime.log("甩狙倍率缓存写入失败，本次任务继续使用内存校准。", detail=True)

    def _finish_guarded_learning(
        self,
        runtime: RuntimeProtocol,
        trial: _IndependentGainTrial,
        cache: AimGainCache | None,
        before: tuple[float, float],
        samples: tuple[float | None, float | None],
        observed: tuple[bool, bool],
    ) -> None:
        """Stage clean online updates and commit only an agreeing second cast.

        ``trial.values`` can contain provisional gains learned from a clipped
        move, a camera settle frame, or several corrections.  The legacy path
        accepts those on every successful cast.  The independent path keeps
        that in-cast feedback for aiming, but only lets clean, agreeing
        evidence reach disk.  Pending evidence is memory-only, so closing the
        task or losing the process cannot leave a poisoned cache behind.
        """
        label = self._aim_log_label
        pending = self._guarded_pending
        if trial.corrections > 1:
            self._guarded_pending = None
            runtime.log(
                f"{label}自学习未写入：本竿纠偏 {trial.corrections} 次，"
                f"仅保留稳定倍率 {before}。",
                detail=True,
            )
            return

        proposals: list[float | None] = [None, None]
        for axis in (0, 1):
            sample = samples[axis]
            if not observed[axis] or sample is None:
                continue
            # Reject a large one-cast outlier instead of slowly damping it into
            # the trusted baseline.  Real sensitivity changes of this size
            # should be an explicit reset/recalibration, not silent online drift.
            tolerance = before[axis] * CAST_AIM_GUARDED_GAIN_TOLERANCE + 1e-9
            if abs(sample - before[axis]) > tolerance:
                self._guarded_pending = None
                runtime.log(
                    f"{label}自学习未写入：本次样本偏离稳定倍率超过 ±3%，"
                    f"保留 {before}。",
                    detail=True,
                )
                return
            delta = max(
                -before[axis] * 0.08,
                min(before[axis] * 0.08, (sample - before[axis]) * 0.35),
            )
            if abs(delta) < 0.001:
                proposals[axis] = None
                continue
            proposals[axis] = round(before[axis] + delta, 4)
        if proposals[0] is None and proposals[1] is None:
            self._guarded_pending = None
            return

        current_observed = (proposals[0] is not None, proposals[1] is not None)
        if pending is not None:
            prior, prior_observed = pending
            agrees = prior_observed == current_observed
            if agrees:
                for axis in (0, 1):
                    if not current_observed[axis]:
                        continue
                    prior_axis = prior[axis]
                    current_axis = proposals[axis]
                    if prior_axis is None or current_axis is None:
                        agrees = False
                        break
                    tolerance = max(
                        before[axis] * 0.01,
                        abs(prior_axis - before[axis]) * 0.5,
                    )
                    if abs(current_axis - prior_axis) > tolerance:
                        agrees = False
                        break
            if agrees:
                stable = (
                    round((prior[0] + proposals[0]) / 2.0, 4)
                    if proposals[0] is not None and prior[0] is not None
                    else before[0],
                    round((prior[1] + proposals[1]) / 2.0, 4)
                    if proposals[1] is not None and prior[1] is not None
                    else before[1],
                )
                self._guarded_pending = None
                self._independent_gain_history = _IndependentGainHistory(stable)
                self.record_reticle_gain(
                    *stable, observed=current_observed, max_gain=CAST_AIM_GAIN_MAX
                )
                runtime.log(
                    f"{label}自学习确认（连续两竿一致）：{before} → {stable}。",
                    detail=True,
                )
                if cache is not None and not cache.save(stable, current_observed):
                    runtime.log(
                        f"{label}倍率缓存写入失败，本次任务继续使用内存校准。",
                        detail=True,
                    )
                return

        self._guarded_pending = ((proposals[0], proposals[1]), current_observed)
        runtime.log(
            f"{label}自学习待确认（1/2）：{before} → "
            f"{tuple(value if value is not None else before[i] for i, value in enumerate(proposals))}；"
            "下一竿仍稳定才写入缓存。",
            detail=True,
        )

    def start_aim_session(
        self,
        cache: AimGainCache | None = None,
        *,
        guarded_learning: bool = False,
    ) -> None:
        """Start a per-cast session with an optional independent cache adapter.

        This is the public extension point for the independent cast entry.  It
        keeps the trial/history/correction state on the tracker instead of
        letting callers assemble private fields.
        """
        if isinstance(self._flick_trial, _IndependentGainTrial):
            self._correction_gain = self._flick_trial.previous_candidates
        self._aim_log_label = "独立标定"
        self._guarded_learning = bool(guarded_learning)
        old_key = self._flick_cache.key if self._flick_cache is not None else None
        self._flick_cache = cache
        if cache is None or cache.key != old_key:
            self._independent_gain_history = _IndependentGainHistory(self.reticle_gain or (None, None))
            self._guarded_pending = None
        self._flick_trial = _IndependentGainTrial({k: v.copy() for k, v in self._correction_gain.items()})

    def abort_aim_session(self) -> None:
        """Discard an unfinished cast trial without publishing its gains."""
        self._flick_trial = None
        if self._guarded_learning:
            self._guarded_pending = None

    @property
    def has_active_trial(self) -> bool:
        return self._flick_trial is not None

    @property
    def aim_cache_key(self) -> AimGainCacheKey | None:
        return self._flick_cache.key if self._flick_cache is not None else None

    def reset_reticle_gain(self) -> None:
        """Drop gains learned for a previous calibration geometry/mode."""
        self._reticle_gain = None
        self._reticle_samples = (0, 0)
        self._independent_gain_history = _IndependentGainHistory((None, None))
        self._guarded_pending = None
        self._correction_gain.clear()
        self._flick_overshoots = 0
        self.moving_speed_range = MovingSpeedRange()
        self._speed_store = None
        self._last_release_attempt = None

    def attach_moving_speed_store(self, store: MovingSpeedStore) -> bool:
        """Bind a per-view speed store once and load its two learned tiers."""
        if self._speed_store is not None and self._speed_store.path == store.path:
            return False
        self._speed_store = store
        self.moving_speed_range = store.load_or_default()
        return True

    def save_moving_speed(self) -> bool:
        return (
            self._speed_store.save(self.moving_speed_range)
            if self._speed_store is not None
            else False
        )

    def note_release_attempt(self, vx: float, vy: float, band: SpeedBand) -> None:
        if band in ("direct", "predict"):
            self._last_release_attempt = (vx, vy, band)

    def clear_release_attempt(self) -> None:
        self._last_release_attempt = None

    def confirm_cast_caught(self) -> float | None:
        """After a real catch, allow a small upward adjustment of the used tier."""
        attempt = self._last_release_attempt
        self._last_release_attempt = None
        if attempt is None:
            return None
        vx, vy, _band = attempt
        promoted = self.moving_speed_range.record_caught(
            vx, vy, lead_enabled=True
        )
        self.save_moving_speed()
        return promoted

    def confirm_cast_miss(self) -> tuple[float, float, bool] | None:
        """After a positively confirmed escape, tighten the band that was used."""
        attempt = self._last_release_attempt
        self._last_release_attempt = None
        if attempt is None:
            return None
        vx, vy, band = attempt
        before = (
            self.moving_speed_range.direct_max_speed_px_s,
            self.moving_speed_range.predict_max_speed_px_s,
        )
        changed = self.moving_speed_range.tighten(
            vx, vy, band=band, lead_enabled=True
        )
        self.save_moving_speed()
        return before[0], before[1], changed

    def aim_trial_motion(self, *, direct: bool, probing: bool, retry: bool) -> None:
        if isinstance(self._flick_trial, _IndependentGainTrial):
            self._flick_trial.motion(direct=direct, probing=probing, retry=retry)

    def aim_trial_reject(self, reason: str) -> None:
        if isinstance(self._flick_trial, _IndependentGainTrial):
            self._flick_trial.rejected = reason

    def direct_confidence(self, ex: float, ey: float) -> int:
        """An unobserved minor axis must not throttle an otherwise calibrated cast."""
        trial = self._flick_trial
        sx, sy = (
            (trial.confidence(0), trial.confidence(1))
            if isinstance(trial, FlickTrial)
            else self._reticle_samples
        )
        significant = max(6.0, 0.2 * max(abs(ex), abs(ey)))
        return min(sx if abs(ex) >= significant else 2, sy if abs(ey) >= significant else 2)

    def direct_fraction(self, ex: float, ey: float) -> float:
        confidence = self.direct_confidence(ex, ey)
        if confidence == 0:
            return 0.78
        return 0.84 if confidence == 1 else 1.0

    def confirm_correction_gain(self, axis: int, observed: float) -> float | None:
        """Pair similar corrections on the same axis, even across casts."""
        samples = self._correction_gain.setdefault(axis, [])
        for previous in reversed(samples):
            if abs(observed - previous) <= 0.18 * min(observed, previous):
                samples.clear()
                return min(previous, observed)
        samples.append(observed)
        del samples[:-2]
        return None

    def axis_calibrated(self, axis: int) -> bool:
        return self._reticle_samples[axis] > 0

    def clear_correction_gain(self, axis: int) -> None:
        self._correction_gain.pop(axis, None)

    def record_flick_result(self, *, overshot: bool) -> None:
        self._flick_overshoots = self._flick_overshoots + 1 if overshot else 0

    @property
    def flick_overran(self) -> bool:
        return self._flick_overshoots > 0

    def allow_flick(self) -> bool:
        """After two consecutive overshoots, use a segmented approach for one cast."""
        if self._flick_overshoots < 2:
            return True
        self._flick_overshoots = 0
        return False

    @property
    def ocean_ready(self) -> bool:
        return self._ocean.confirmed_frames >= self.MIN_CONFIRM_FRAMES

    @property
    def ema_v(self) -> float:
        return self._ocean.ema_v

    @property
    def fallback_streak(self) -> int:
        return self._ocean.fallback_streak

    @property
    def last_ocean_mode(self) -> str:
        return self._ocean.last_ocean_mode

    @property
    def global_scale(self) -> float:
        return self._global_scale

    @property
    def branch_bias(self) -> Mapping[str, float]:
        return MappingProxyType(self._branch_bias)

    @property
    def hit_count(self) -> int:
        return self._hit_count

    @property
    def false_positive_count(self) -> int:
        return self._false_positive_count

    @property
    def verify_reject_streak(self) -> int:
        return self._verify_reject.count if self._verify_reject is not None else 0

    @property
    def reticle_gain(self) -> tuple[float, float] | None:
        gain = self._reticle_gain
        return (gain.x, gain.y) if gain is not None else None

    def record_reticle_gain(
        self,
        gain_x: float,
        gain_y: float,
        *,
        observed: tuple[bool, bool] = (True, True),
        max_gain: float = 10.0,
    ) -> None:
        """Persist bounded horizontal/vertical reticle gain across casts."""
        ceiling = max(0.5, float(max_gain))
        gain = _ReticleGain(
            x=round(max(0.5, min(ceiling, float(gain_x))), 4),
            y=round(max(0.5, min(ceiling, float(gain_y))), 4),
        )
        if isinstance(self._flick_trial, _IndependentGainTrial):
            if observed[0]:
                self._flick_trial.values[0] = gain.x
            if observed[1]:
                self._flick_trial.values[1] = gain.y
            return
        if isinstance(self._flick_trial, FlickTrial):
            return
        x, y = self._reticle_samples
        self._reticle_samples = (min(2, x + int(observed[0])), min(2, y + int(observed[1])))
        self._reticle_gain = gain

    def observe_ai_ocean(self, *, has_ocean: bool) -> None:
        """Record the active AI segmentation ocean mode."""
        self._ocean.last_ocean_mode = "ai_seg" if has_ocean else "ai_lost"

    @staticmethod
    def _robust_stats(arr: Frame) -> tuple[float, float]:
        med = float(np.median(arr))
        mad = float(np.median(np.abs(arr - med)))
        return med, max(3.0, 1.4826 * mad)

    def _decay_biases_on_lighting_shift(self) -> None:
        ocean = self._ocean
        baseline = self._calib_baseline
        if baseline is None:
            self._calib_baseline = _CalibBaseline(v=ocean.ema_v, rb=ocean.ema_rb)
            return
        if abs(ocean.ema_v - baseline.v) >= 18.0 or abs(ocean.ema_rb - baseline.rb) >= 24.0:
            self._global_scale = round(1.0 + 0.5 * (self._global_scale - 1.0), 4)
            for name in list(self._branch_bias):
                self._branch_bias[name] = round(1.0 + 0.5 * (self._branch_bias[name] - 1.0), 4)
            self._calib_baseline = _CalibBaseline(v=ocean.ema_v, rb=ocean.ema_rb)

    def observe_static_ocean(
        self,
        b: Frame,
        g: Frame,
        r: Frame,
        ss: Frame,
        vv: Frame,
        ocean_mask: Frame,
    ) -> None:
        """Update ocean EMA and reset anchor from a statically confirmed ocean mask."""
        mask_s = ocean_mask[::8, ::8] > 0
        if int(np.count_nonzero(mask_s)) < 300:
            return
        bs = b[::8, ::8][mask_s]
        gs = g[::8, ::8][mask_s]
        rs = r[::8, ::8][mask_s]
        ss_s = ss[::8, ::8][mask_s].astype(np.float32)
        vs = vv[::8, ::8][mask_s].astype(np.float32)
        bgs = bs - gs
        rbs = rs - bs

        med_v, std_v = self._robust_stats(vs)
        if std_v > 32.0:
            return
        med_b, std_b = self._robust_stats(bs)
        med_g, std_g = self._robust_stats(gs)
        med_r, std_r = self._robust_stats(rs)
        med_s = float(np.median(ss_s))
        med_bg, std_bg = self._robust_stats(bgs)
        med_rb, std_rb = self._robust_stats(rbs)

        ocean = self._ocean
        alpha = 1.0 if ocean.confirmed_frames == 0 else max(0.35, 1.0 / float(ocean.confirmed_frames + 1))
        ocean.ema_b = (1.0 - alpha) * ocean.ema_b + alpha * med_b
        ocean.ema_g = (1.0 - alpha) * ocean.ema_g + alpha * med_g
        ocean.ema_r = (1.0 - alpha) * ocean.ema_r + alpha * med_r
        ocean.ema_v = (1.0 - alpha) * ocean.ema_v + alpha * med_v
        ocean.ema_s = (1.0 - alpha) * ocean.ema_s + alpha * med_s
        ocean.ema_bg = (1.0 - alpha) * ocean.ema_bg + alpha * med_bg
        ocean.ema_rb = (1.0 - alpha) * ocean.ema_rb + alpha * med_rb

        ocean.ema_b_std = (1.0 - alpha) * ocean.ema_b_std + alpha * min(24.0, std_b)
        ocean.ema_g_std = (1.0 - alpha) * ocean.ema_g_std + alpha * min(24.0, std_g)
        ocean.ema_r_std = (1.0 - alpha) * ocean.ema_r_std + alpha * min(24.0, std_r)
        ocean.ema_v_std = (1.0 - alpha) * ocean.ema_v_std + alpha * min(24.0, std_v)
        ocean.ema_bg_std = (1.0 - alpha) * ocean.ema_bg_std + alpha * min(18.0, std_bg)
        ocean.ema_rb_std = (1.0 - alpha) * ocean.ema_rb_std + alpha * min(22.0, std_rb)

        ocean.anchor_v = med_v
        ocean.anchor_bg = med_bg
        ocean.anchor_rb = med_rb
        ocean.confirmed_frames += 1
        ocean.fallback_streak = 0
        ocean.lost_frames = 0
        ocean.last_ocean_mode = "static"
        self._decay_biases_on_lighting_shift()

    def observe_ema_ocean(
        self,
        med_b: float,
        med_g: float,
        med_r: float,
        med_v: float,
        med_s: float,
        med_bg: float,
        med_rb: float,
    ) -> None:
        """Gently blend ocean EMA on a validated transitional fallback frame."""
        ocean = self._ocean
        alpha = 0.12
        ocean.ema_b = (1.0 - alpha) * ocean.ema_b + alpha * med_b
        ocean.ema_g = (1.0 - alpha) * ocean.ema_g + alpha * med_g
        ocean.ema_r = (1.0 - alpha) * ocean.ema_r + alpha * med_r
        ocean.ema_v = (1.0 - alpha) * ocean.ema_v + alpha * med_v
        ocean.ema_s = (1.0 - alpha) * ocean.ema_s + alpha * med_s
        ocean.ema_bg = (1.0 - alpha) * ocean.ema_bg + alpha * med_bg
        ocean.ema_rb = (1.0 - alpha) * ocean.ema_rb + alpha * med_rb
        ocean.fallback_streak += 1
        ocean.lost_frames = 0
        ocean.ema_rescues += 1
        ocean.last_ocean_mode = "ema_tracked"
        self._decay_biases_on_lighting_shift()

    def observe_ocean_lost(self) -> None:
        """Record a frame with no valid ocean; reset stale EMA if ocean disappears for long."""
        ocean = self._ocean
        ocean.lost_frames += 1
        ocean.last_ocean_mode = "lost"
        if ocean.lost_frames >= 12:
            ocean.confirmed_frames = 0
            ocean.fallback_streak = 0

    def branch_scale(self, branch: str) -> float:
        """Return effective contrast threshold multiplier for `branch`."""
        raw = self._global_scale * self._branch_bias.get(branch, 1.0)
        lo = self.GOLD_MIN_SCALE if branch == "gold" else self.MIN_SCALE
        return float(max(lo, min(self.MAX_SCALE, raw)))

    def record_patrol_tick(
        self,
        now: float,
        *,
        ocean_ratio: float,
        had_candidates: bool,
    ) -> str | None:
        """Gently relax contrast thresholds after prolonged zero-fish patrol over open ocean."""
        if self._last_activity_at is None:
            self._last_activity_at = now
        if had_candidates or ocean_ratio < 0.06:
            self._last_activity_at = now
            self._last_relax_at = None
            return None
        elapsed = now - self._last_activity_at
        if elapsed < 22.0:
            return None
        if self._last_relax_at is not None and (now - self._last_relax_at) < 14.0:
            return None
        self._last_relax_at = now
        prev = self._global_scale
        changed = False
        if self._global_scale > self.MIN_SCALE + 1e-6:
            self._global_scale = max(self.MIN_SCALE, round(self._global_scale - 0.06, 4))
            changed = True
        for name, bias in list(self._branch_bias.items()):
            if bias > 1.0 + 1e-6:
                self._branch_bias[name] = max(1.0, round(bias - 0.03, 4))
                changed = True
        if changed:
            return (
                f"连续巡逻 {int(elapsed)}s 暂未发现鱼影（海面占比 {ocean_ratio * 100:.0f}%），"
                f"在线自适应微调识鱼灵敏度系数（{prev:.2f} -> {self._global_scale:.2f}）。"
            )
        return None

    def record_verify_result(
        self,
        *,
        verified: bool,
        candidate: FishShadow,
        now: float,
    ) -> str | None:
        """Slightly tighten a branch if multi-angle verification rejects 3 candidates in a row."""
        if verified:
            self._verify_reject = None
            self._last_activity_at = now
            return None
        src = candidate.source
        streak = self._verify_reject
        next_count = streak.count + 1 if streak is not None and streak.source == src else 1
        if next_count < 3:
            self._verify_reject = _VerifyRejectStreak(source=src, count=next_count)
            return None
        self._verify_reject = None
        prev = self.branch_scale(src)
        cur_bias = self._branch_bias.get(src, 1.0)
        self._branch_bias[src] = min(1.30, round(cur_bias + 0.04, 4))
        after = self.branch_scale(src)
        if abs(after - prev) >= 0.01:
            return (
                f"连续 3 次换视角二次确认未命中（疑似水面反光），"
                f"温和收紧 {src} 分支阈值系数（{prev:.2f} -> {after:.2f}）。"
            )
        return None

    def record_aim_outcome(
        self,
        aim_res: AimResult,
        *,
        candidate: FishShadow | None = None,
        now: float,
    ) -> str | None:
        """Update per-branch sensitivity from ground-truth reticle `hit_cast` / `on_target_miss`."""
        notes: list[str] = []
        for r_src in aim_res.rejected_sources:
            self._false_positive_count += 1
            prev_r = self.branch_scale(r_src)
            self._branch_bias[r_src] = min(self.MAX_SCALE, round(self._branch_bias.get(r_src, 1.0) + 0.08, 4))
            after_r = self.branch_scale(r_src)
            if abs(after_r - prev_r) >= 0.01:
                notes.append(f"{r_src}({prev_r:.2f}->{after_r:.2f})")

        src = aim_res.target_source or (candidate.source if candidate is not None else "primary")
        if aim_res.status == "hit_cast":
            self._hit_count += 1
            self._verify_reject = None
            self._last_activity_at = now
            self._last_relax_at = None
            cur_bias = self._branch_bias.get(src, 1.0)
            if cur_bias > 1.0:
                self._branch_bias[src] = max(1.0, round(cur_bias - 0.04, 4))
            if self._global_scale > 1.0:
                self._global_scale = max(1.0, round(self._global_scale - 0.04, 4))
            if notes:
                return f"瞄准过程中剔除误检分支并自动收紧：{', '.join(notes)}。"
            return None

        if aim_res.status == "cancelled" and aim_res.cancel_reason == "on_target_miss":
            self._false_positive_count += 1
            prev = self.branch_scale(src)
            cur_bias = self._branch_bias.get(src, 1.0)
            self._branch_bias[src] = min(self.MAX_SCALE, round(cur_bias + 0.09, 4))
            if self._global_scale < 1.0:
                self._global_scale = min(1.0, round(self._global_scale + 0.05, 4))
            after = self.branch_scale(src)
            if abs(after - prev) >= 0.01:
                return (
                    f"浮标覆盖目标但未亮实心环（确认非真鱼），"
                    f"在线收紧 {src} 分支阈值系数（{prev:.2f} -> {after:.2f}）。"
                )
        return None

    def diagnostic_tag(self) -> str:
        """Compact diagnostic suffix for patrol logs when online adaptation is active."""
        parts: list[str] = []
        if self._ocean.last_ocean_mode == "ema_tracked":
            parts.append(f"EMA海面追踪中(V≈{self._ocean.ema_v:.0f})")
        if abs(self._global_scale - 1.0) >= 0.01:
            parts.append(f"灵敏度系数 {self._global_scale:.2f}")
        if self._hit_count > 0 or self._false_positive_count > 0:
            parts.append(f"闭环命中/误检 {self._hit_count}/{self._false_positive_count}")
        return "，".join(parts)


def build_hud_mask(h: int, w: int) -> Frame:
    """Mask static HUD corners in 1280x720 (Esc/top bar, quest tracker, Q/C/Enter, Z/Tab)."""
    hud = np.zeros((h, w), dtype=np.uint8)
    hud[:90, :] = 255
    # Left-top quest tracker (title + multi-line yellow objectives & counters + 'V 切换追踪' hint).
    hud[:272, :420] = 255
    hud[272:318, :245] = 255
    hud[615:, :215] = 255
    hud[520:, 960:] = 255
    return hud


def _cast_hud_mask(h: int, w: int) -> Frame:
    """Mask the opaque controls without cutting into water beside them."""
    hud = np.zeros((h, w), dtype=np.uint8)
    hud[:90, :] = 255
    hud[633:, :192] = 255  # Q / C / Enter
    hud[515:, 1150:] = 255  # Tab / equipped tool and actions
    return hud


def _fish_hud_mask(bgr: Frame) -> Frame:
    hud = _cast_hud_mask(*bgr.shape[:2])
    quest = bgr[90:318, :420]
    if quest.size:
        # The tracker is drawn over the scene. Mask its warm glyphs and their outlines.
        hsv = cv2.cvtColor(quest, cv2.COLOR_BGR2HSV)
        glyphs = cv2.inRange(hsv, np.array((13, 30, 155), dtype=np.uint8), np.array((45, 255, 255), dtype=np.uint8))
        glyphs[182:, 245:] = 0
        hud[90:318, :420] = cv2.dilate(glyphs, np.ones((5, 7), dtype=np.uint8))
    return hud


def whiteness_highpass(hsv: Frame) -> Frame:
    """Extract sharp white outlines invariant to cyan surf waves and deep-water gradients."""
    v = hsv[:, :, 2].astype(np.float32)
    s = hsv[:, :, 1].astype(np.float32)
    wmap = np.clip(v - 0.45 * s, 0.0, 255.0)
    h, w = wmap.shape[:2]
    # 0.5x downsampled Gaussian blur for sigma=5.0 matches full-res to <1 gray level at ~4x speed.
    small = cv2.resize(wmap, (max(8, w // 2), max(8, h // 2)), interpolation=cv2.INTER_AREA)
    bg_small = cv2.GaussianBlur(small, (0, 0), sigmaX=2.5, sigmaY=2.5)
    bg = cv2.resize(bg_small, (w, h), interpolation=cv2.INTER_LINEAR)
    return np.clip(wmap - bg, 0.0, 255.0).astype(np.uint8)


def _fast_morph_close(mask: Frame, ksize: int) -> Frame:
    """Run large elliptical MORPH_CLOSE at 0.5x resolution (~8x faster than full 720p)."""
    h, w = mask.shape[:2]
    if h < 120 or w < 120 or ksize < 15:
        return cv2.morphologyEx(
            mask,
            cv2.MORPH_CLOSE,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ksize, ksize)),
        )
    hk = max(3, (ksize // 2) | 1)
    small = cv2.resize(mask, (w // 2, h // 2), interpolation=cv2.INTER_NEAREST)
    closed = cv2.morphologyEx(
        small,
        cv2.MORPH_CLOSE,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (hk, hk)),
    )
    return cv2.resize(closed, (w, h), interpolation=cv2.INTER_NEAREST)


def _segment_open_ocean_static(
    b: Frame,
    g: Frame,
    r: Frame,
    hh: Frame,
    ss: Frame,
    vv: Frame,
    r_ratio: Frame,
    fh: int,
    fw: int,
) -> Frame:
    """Static multi-tier coastal ocean segmentation (strict / muted / dusk / bright-dusk / plum)."""
    def _extract_ocean(seed_mask: MaskBool, s_min: int, r_cap: float) -> Frame:
        bg = b - g
        seed_vs = vv[seed_mask]
        seed_bgs = bg[seed_mask]
        if seed_vs.size >= 3000:
            med_v = float(np.median(seed_vs))
            med_bg = float(np.median(seed_bgs))
            v_floor = max(32.0, min(95.0, med_v * 0.65))
            # Reject glowing bioluminescent/electric-blue breaking surf crests that are
            # simultaneously much brighter and far more blue-excessive than calm deep ocean.
            glow_surf = (
                (hh >= 95)
                & (hh <= 118)
                & (ss >= 140)
                & (vv >= med_v + 38.0)
                & (bg >= med_bg + 16.0)
            )
        else:
            v_floor = 48.0
            glow_surf = np.zeros((fh, fw), dtype=bool)

        if int(np.count_nonzero(glow_surf)) >= 400:
            # Strip tiny 2-6px floating fireflies/starlight dots and isolated bright-rim fish
            # highlights before dilating real glowing surf ribbons (large continuous bands).
            surf_clean = cv2.morphologyEx(
                glow_surf.astype(np.uint8) * 255,
                cv2.MORPH_OPEN,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
            )
            n_sf, lbl_sf, st_sf, _ = cv2.connectedComponentsWithStats(surf_clean)
            surf_bands = np.zeros_like(surf_clean)
            for s_lbl in range(1, n_sf):
                if st_sf[s_lbl, cv2.CC_STAT_AREA] >= 250:
                    surf_bands[lbl_sf == s_lbl] = 255
            if np.any(surf_bands):
                surf_u8 = cv2.dilate(
                    surf_bands,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)),
                )
                not_surf = surf_u8 == 0
            else:
                not_surf = np.ones((fh, fw), dtype=bool)
        else:
            not_surf = np.ones((fh, fw), dtype=bool)

        core = (
            (hh >= 92)
            & (hh <= 122)
            & (ss >= s_min)
            & (vv >= v_floor)
            & (r_ratio <= r_cap)
            & (bg >= 10.0)
            & not_surf
        ).astype(np.uint8) * 255

        core = cv2.morphologyEx(
            core, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        )

        num, labels, stats, _ = cv2.connectedComponentsWithStats(core)
        ocean = np.zeros_like(core)
        for lbl in range(1, num):
            if stats[lbl, cv2.CC_STAT_AREA] >= 8000:
                ocean[labels == lbl] = 255

        if not np.any(ocean):
            return ocean

        ocean = _fast_morph_close(ocean, 31)
        # Never let MORPH_CLOSE bridge back across glowing surf foam ribbons.
        ocean[~not_surf] = 0

        # Fill enclosed interior holes (fish shadows, reticles, small wave foam / moon spots),
        # but never swallow dark lacy pockets enclosed by glowing surf bands.
        inv = cv2.bitwise_not(ocean)
        num_h, lbl_h, st_h, _ = cv2.connectedComponentsWithStats(inv)
        for lbl in range(1, num_h):
            if st_h[lbl, cv2.CC_STAT_AREA] <= 28000:
                x, y, bw, bh, _ = st_h[lbl]
                if x > 0 and y > 0 and x + bw < fw and y + bh < fh:
                    if float(np.mean(~not_surf[lbl_h == lbl])) < 0.25:
                        ocean[lbl_h == lbl] = 255

        # Reject moonlit teal-blue inland grass (H ~ 94, B-G ~ 11..18, S ~ 198..223 reflecting
        # ambient moonlight red, textured grass blades) under cool night ambient lighting (no
        # sunlit warm sand or sunlit green grass in the surrounding scene), while keeping
        # daytime sunlit turquoise ocean (surrounded by warm golden sand/green grass), genuine
        # deep-blue night ocean (H >= 98, B-G >= 24), and shallow underwater night seagrass
        # (water absorbs red light so S >= 235, R/B <= 0.08).
        num_c, lbl_c, st_c, _ = cv2.connectedComponentsWithStats(ocean)
        suspicious: list[int] = []
        for c_lbl in range(1, num_c):
            if st_c[c_lbl, cv2.CC_STAT_AREA] < 8000:
                continue
            cm = lbl_c == c_lbl
            if (
                float(np.median(hh[cm])) < 98.0
                and float(np.median(bg[cm])) < 20.0
                and float(np.median(ss[cm])) < 230.0
            ):
                suspicious.append(c_lbl)
        if suspicious:
            hud_m = build_hud_mask(fh, fw)
            non_oc = (ocean == 0) & (hud_m == 0)
            non_oc_n = int(np.count_nonzero(non_oc))
            if non_oc_n >= 120000:
                day_land = non_oc & (
                    ((r > b + 15.0) & (vv >= 70.0)) | ((g > b + 15.0) & (vv >= 70.0))
                )
                if (float(np.count_nonzero(day_land)) / float(non_oc_n)) < 0.25:
                    lap_v = np.abs(cv2.Laplacian(vv, cv2.CV_32F, ksize=3))
                    er_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
                    for c_lbl in suspicious:
                        cm_u8 = (lbl_c == c_lbl).astype(np.uint8) * 255
                        er = cv2.erode(cm_u8, er_k) > 0
                        if int(np.count_nonzero(er)) >= 500 and float(np.median(lap_v[er])) >= 2.5:
                            ocean[lbl_c == c_lbl] = 0
        return ocean

    # Clear/sunlit/night ocean has high blue purity (R/B <= 0.24, S >= 165). Under snow,
    # overcast mist, or deep-navy twilight, atmospheric haze lifts open-ocean R/B to
    # ~0.27..0.38; fall back to the adaptive muted-ocean pass whenever the strict pass fails
    # to produce a full open-ocean component (avoiding the case where a small 3k-7k px strip
    # satisfied strict_seed yet got discarded by the 8k component filter).
    strict_seed = (
        (hh >= 93)
        & (hh <= 122)
        & (ss >= 165)
        & (vv >= 32)
        & (r_ratio <= 0.24)
        & ((b - g) >= 14.0)
    )
    ocean = (
        _extract_ocean(strict_seed, 165, 0.24)
        if int(np.count_nonzero(strict_seed)) >= 3000
        else np.zeros((fh, fw), dtype=np.uint8)
    )
    strict_area = int(np.count_nonzero(ocean))
    # Bright sunlit ocean (median V > 125) has R/B <= 0.24 everywhere in deep water;
    # returning early avoids creeping into bright turquoise shallow reefs (R/B ~ 0.25..0.32).
    # In dark night/overcast ocean (median V <= 125), atmospheric horizon haze often lifts
    # outer deep ocean R/B from ~0.23 nearshore to ~0.26..0.32 offshore while nearshore strict
    # water still exceeds 20k px; allow the muted pass to recover the full deep ocean when it
    # expands the ocean area by >= 2x.
    def _extend_sunlit_teal_shelf(base_ocean: Frame) -> Frame:
        """Geodesically extend bright sunlit open ocean (median V >= 150) into adjacent smooth
        turquoise/cyan-teal nearshore water where daytime coastal fish swim, stopping cleanly
        before surf foam, sand, grass, and darker overcast/night seagrass reefs."""
        if int(np.count_nonzero(base_ocean)) < 12000:
            return base_ocean
        if float(np.median(vv[base_ocean > 0])) < 150.0:
            return base_ocean
        white_foam = ((ss <= 52.0) & (vv >= 168.0)).astype(np.uint8) * 255
        white_foam = cv2.morphologyEx(
            white_foam, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        )
        not_foam = white_foam == 0
        rg_ratio = r / np.maximum(g, 1.0)
        shelf = (
            (hh >= 78.0)
            & (hh <= 97.0)
            & (ss >= 145.0)
            & (vv >= 118.0)
            & (vv <= 235.0)
            & (r_ratio <= 0.42)
            & (rg_ratio <= 0.37)
            & ((b - g) >= -32.0)
            & ((b - g) <= 22.0)
            & not_foam
        ).astype(np.uint8) * 255
        shelf = cv2.morphologyEx(
            shelf, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        )
        if int(np.count_nonzero(shelf)) < 4000:
            return base_ocean
        merged = _fast_morph_close(cv2.bitwise_or(base_ocean, shelf), 21)
        merged[~not_foam] = 0
        merged_anchor = cv2.bitwise_or(base_ocean, merged)
        num_s, lbl_s, _, _ = cv2.connectedComponentsWithStats(merged_anchor)
        ext = np.zeros_like(base_ocean)
        for s_lbl in range(1, num_s):
            cm = lbl_s == s_lbl
            if np.any(base_ocean[cm] > 0):
                ext[cm] = 255
        added = (ext > 0) & (base_ocean == 0)
        if int(np.count_nonzero(added)) < 4000:
            return base_ocean
        vv_f = vv.astype(np.float32)
        vv_hf_s = np.abs(vv_f - cv2.GaussianBlur(vv_f, (0, 0), 2.0))
        if float(np.median(vv_hf_s[added])) > 1.45 or float(np.median(vv_f[added])) < 128.0:
            return base_ocean
        inv_s = cv2.bitwise_not(ext)
        nh_s, lh_s, sh_s, _ = cv2.connectedComponentsWithStats(inv_s)
        for h_lbl in range(1, nh_s):
            if sh_s[h_lbl, cv2.CC_STAT_AREA] <= 28000:
                x, y, bw, bh, _ = sh_s[h_lbl]
                if x > 0 and y > 0 and x + bw < fw and y + bh < fh:
                    if float(np.mean(~not_foam[lh_s == h_lbl])) < 0.30:
                        ext[lh_s == h_lbl] = 255
        return ext

    strict_med_v = float(np.median(vv[strict_seed])) if strict_area >= 20000 else 0.0
    if strict_area >= 20000 and strict_med_v > 125.0:
        return _extend_sunlit_teal_shelf(ocean)

    muted_seed = (
        (hh >= 93)
        & (hh <= 122)
        & (ss >= 140)
        & (vv >= 32)
        & (r_ratio <= 0.42)
        & ((b - g) >= 14.0)
    )
    muted_seed_count = int(np.count_nonzero(muted_seed))
    if muted_seed_count >= max(3000, int(strict_area * 1.6)):
        s_min = max(135, int(np.percentile(ss[muted_seed], 10)) - 10)
        r_cap = min(0.44, float(np.median(r_ratio[muted_seed])) + 0.09)
        muted_ocean = _extract_ocean(muted_seed, s_min, r_cap)
        if int(np.count_nonzero(muted_ocean)) >= max(20000, strict_area * 2):
            return _extend_sunlit_teal_shelf(muted_ocean)
        if strict_area == 0:
            return _extend_sunlit_teal_shelf(muted_ocean)

    # When a dark night/overcast ocean already covers >= 50% of visible water in strict_seed,
    # muted_ocean cannot reach 2x area even if 25-45% of the offshore deep-navy ocean is sliced
    # off by horizon haze (R/B ~ 0.24..0.34). Recover connected dark deep-navy water
    # (V <= strict_med_v + 10) without pulling in brighter nearshore surf/shallow shelves.
    if strict_area >= 20000 and strict_med_v <= 125.0:
        dark_haze_ext = (
            (ocean == 0)
            & (hh >= 100)
            & (hh <= 122)
            & (ss >= 165)
            & (vv >= 32)
            & (vv <= min(105.0, strict_med_v + 10.0))
            & (r_ratio <= 0.34)
            & ((b - g) >= 20.0)
        )
        if int(np.count_nonzero(dark_haze_ext)) >= 25000:
            merged_seed = strict_seed | dark_haze_ext
            r_cap_dh = min(0.36, max(0.30, float(np.median(r_ratio[merged_seed])) + 0.08))
            dh_ocean = _extract_ocean(merged_seed, 165, r_cap_dh)
            if int(np.count_nonzero(dh_ocean)) >= max(strict_area + 25000, int(strict_area * 1.25)):
                return dh_ocean

    # Sunset/dusk fallback: warm magenta/amber sky reflection lifts ocean R/B to 0.60..1.15
    # and drops saturation to 18..110 while deep water remains cool-slate relative to green
    # (B - G >= 4, H >= 95, V in [30, 108]), cleanly separated from red sunset sand (R >> B,
    # B < G), green shallow reef/grass (G >= B), and bright pink/white sunset surf foam.
    if strict_area < 20000:
        dusk_core = (
            (hh >= 95)
            & (ss >= 14)
            & (ss <= 155)
            & (vv >= 30.0)
            & (vv <= 108.0)
            & ((b - g) >= 4.0)
            & ((r - b) <= 18.0)
        ).astype(np.uint8) * 255
        dusk_foam = ((vv >= 106.0) & (ss <= 135) & ((b - g) >= 0.0)).astype(np.uint8) * 255
        # Remove tiny 2-4px floating firefly/petal specks before dilating real surf foam bands.
        dusk_foam = cv2.morphologyEx(
            dusk_foam, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        )
        if int(np.count_nonzero(dusk_foam)) >= 200:
            dusk_foam = cv2.dilate(
                dusk_foam, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
            )
            dusk_core[dusk_foam > 0] = 0
        dusk_core = cv2.morphologyEx(
            dusk_core, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        )
        num_d, lbl_d, st_d, _ = cv2.connectedComponentsWithStats(dusk_core)
        dusk_ocean = np.zeros_like(dusk_core)
        for lbl in range(1, num_d):
            if st_d[lbl, cv2.CC_STAT_AREA] >= 12000:
                cm = lbl_d == lbl
                # True sunset/dusk water stays distinctly cooler than neutral night sand
                # (median B - G >= 7.5 vs ~6.0 on dark moonlit sand beaches).
                if float(np.median((b - g)[cm])) >= 7.5:
                    dusk_ocean[cm] = 255
        if int(np.count_nonzero(dusk_ocean)) >= max(20000, strict_area * 2):
            dusk_ocean = cv2.morphologyEx(
                dusk_ocean, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25))
            )
            dusk_ocean[dusk_foam > 0] = 0
            inv_d = cv2.bitwise_not(dusk_ocean)
            nh_d, lh_d, sh_d, _ = cv2.connectedComponentsWithStats(inv_d)
            for lbl in range(1, nh_d):
                if sh_d[lbl, cv2.CC_STAT_AREA] <= 20000:
                    x, y, bw, bh, _ = sh_d[lbl]
                    if x > 0 and y > 0 and x + bw < fw and y + bh < fh:
                        if float(np.mean(dusk_foam[lh_d == lbl] > 0)) < 0.25:
                            dusk_ocean[lh_d == lbl] = 255
            return dusk_ocean

        # Brighter cool-slate sunset ocean fallback (V up to 128, edge-touching large water body).
        bright_dusk_core = (
            (hh >= 95)
            & (ss >= 14)
            & (ss <= 155)
            & (vv >= 30.0)
            & (vv <= 128.0)
            & ((b - g) >= 4.0)
            & ((r - b) <= 18.0)
        ).astype(np.uint8) * 255
        bright_foam = ((vv >= 132.0) & (ss <= 125) & ((b - g) >= -4.0)).astype(np.uint8) * 255
        bright_foam = cv2.morphologyEx(
            bright_foam, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        )
        if int(np.count_nonzero(bright_foam)) >= 200:
            bright_foam = cv2.dilate(
                bright_foam, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
            )
            bright_dusk_core[bright_foam > 0] = 0
        bright_dusk_core = cv2.morphologyEx(
            bright_dusk_core, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        )
        num_bd, lbl_bd, st_bd, _ = cv2.connectedComponentsWithStats(bright_dusk_core)
        bright_dusk_ocean = np.zeros_like(bright_dusk_core)
        for lbl in range(1, num_bd):
            x, y, bw, bh, area = st_bd[lbl]
            if area >= 20000 and (x <= 4 or y <= 4 or x + bw >= fw - 4 or y + bh >= fh - 4):
                cm = lbl_bd == lbl
                if float(np.median((b - g)[cm])) >= 7.5:
                    bright_dusk_ocean[cm] = 255
        if int(np.count_nonzero(bright_dusk_ocean)) >= max(25000, strict_area * 2):
            bright_dusk_ocean = cv2.morphologyEx(
                bright_dusk_ocean, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25))
            )
            bright_dusk_ocean[bright_foam > 0] = 0
            return bright_dusk_ocean

        # Peak crimson/plum sunset reflection fallback: intense warm sky reflection turns
        # calm deep ocean into muted low-saturation plum/mauve (S in [18, 105], V in [40, 122],
        # |B - G| <= 10, R - B in [-5, 38], R - G in [8, 35], low spatial variance), staying
        # separated from saturated red sunset sand (S >= 120, R - B >= 50), green grass (G > R),
        # and beige inland plazas (G - B >= 15).
        plum_core = (
            (ss >= 18)
            & (ss <= 105)
            & (vv >= 40.0)
            & (vv <= 122.0)
            & ((g - b) <= 10.0)
            & ((b - g) >= -10.0)
            & ((r - b) >= -5.0)
            & ((r - b) <= 38.0)
            & ((r - g) >= 8.0)
            & ((r - g) <= 35.0)
        ).astype(np.uint8) * 255
        plum_foam = ((vv >= 125.0) & (ss <= 120)).astype(np.uint8) * 255
        plum_foam = cv2.morphologyEx(
            plum_foam, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        )
        if int(np.count_nonzero(plum_foam)) >= 200:
            plum_foam = cv2.dilate(
                plum_foam, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
            )
            plum_core[plum_foam > 0] = 0
        plum_core = cv2.morphologyEx(
            plum_core, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        )
        num_p, lbl_p, st_p, _ = cv2.connectedComponentsWithStats(plum_core)
        plum_ocean = np.zeros_like(plum_core)
        for lbl in range(1, num_p):
            x, y, bw, bh, area = st_p[lbl]
            if area >= 25000 and (x <= 4 or y <= 4 or x + bw >= fw - 4 or y + bh >= fh - 4):
                sub_mask = lbl_p == lbl
                if float(np.std(vv[sub_mask])) <= 22.0:
                    plum_ocean[sub_mask] = 255
        if int(np.count_nonzero(plum_ocean)) >= max(30000, strict_area * 2):
            plum_ocean = cv2.morphologyEx(
                plum_ocean, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25))
            )
            plum_ocean[plum_foam > 0] = 0
            inv_p = cv2.bitwise_not(plum_ocean)
            nh_p, lh_p, sh_p, _ = cv2.connectedComponentsWithStats(inv_p)
            for lbl in range(1, nh_p):
                if sh_p[lbl, cv2.CC_STAT_AREA] <= 20000:
                    x, y, bw, bh, _ = sh_p[lbl]
                    if x > 0 and y > 0 and x + bw < fw and y + bh < fh:
                        if float(np.mean(plum_foam[lh_p == lbl] > 0)) < 0.25:
                            plum_ocean[lh_p == lbl] = 255
            return plum_ocean

        # Sunlit morning / shallow tropical-teal coastal ocean fallback: under dawn or
        # tropical coastal lighting, open ocean shifts from deep royal blue (B - G >= 10)
        # into bright turquoise/emerald-teal (H in [78, 96], S >= 140, B - G in [-36, +16])
        # while remaining strongly red-absorbed (R/B <= 0.46, R/G <= 0.43), optically smooth,
        # and bordered by sunlit beach sand and white breaking surf foam — separating true
        # tropical beaches from textured moonlit grass, sunlit lawns, and inland town plazas.
        teal_seed = (
            (hh >= 75.0)
            & (hh <= 96.0)
            & (ss >= 140.0)
            & (vv >= 85.0)
            & (vv <= 235.0)
            & (r_ratio <= 0.48)
            & ((r / np.maximum(g, 1.0)) <= 0.43)
            & ((b - g) >= -38.0)
            & ((b - g) <= 18.0)
        ).astype(np.uint8) * 255
        teal_seed = cv2.morphologyEx(
            teal_seed, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        )
        num_t, lbl_t, st_t, _ = cv2.connectedComponentsWithStats(teal_seed)
        if num_t > 1:
            teal_ocean = np.zeros_like(teal_seed)
            vv_hf: Frame | None = None
            beach_masks: tuple[MaskBool, MaskBool, Frame] | None = None
            for lbl in range(1, num_t):
                if st_t[lbl, cv2.CC_STAT_AREA] < 18000:
                    continue
                cm = lbl_t == lbl
                cm_v = vv[cm]
                med_v = float(np.median(cm_v))
                p90_v = float(np.percentile(cm_v, 90))
                if med_v < 100.0 or p90_v < 110.0:
                    continue
                if vv_hf is None:
                    vv_f_t = vv.astype(np.float32)
                    vv_hf = np.abs(vv_f_t - cv2.GaussianBlur(vv_f_t, (0, 0), 2.0))
                med_hf = float(np.median(vv_hf[cm]))
                if beach_masks is None:
                    beach_masks = (
                        (hh >= 6.0) & (hh <= 35.0) & (vv >= 55.0) & ((r - b) >= 15.0),
                        (ss <= 55.0) & (vv >= 160.0),
                        build_hud_mask(fh, fw),
                    )
                wet_sand_all, white_foam_all, hud_t = beach_masks
                cm_u8 = cm.astype(np.uint8) * 255
                border_raw = (
                    cv2.dilate(cm_u8, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (31, 31))) > 0
                ) & (~cm)
                if not np.any(border_raw):
                    continue
                if med_v < 120.0 or p90_v < 134.0:
                    # Lower-luminance warm-morning teal beach requires genuine non-HUD beach sand
                    # and breaking surf foam directly along its border so shaded inland meadows
                    # near corner HUD buttons can never pass.
                    border_clean = border_raw & (hud_t == 0)
                    if int(np.count_nonzero(border_clean)) < 400:
                        continue
                    sand_r = float(np.mean(wet_sand_all[border_clean]))
                    foam_r = float(np.mean(white_foam_all[border_clean]))
                    if sand_r < 0.09 or foam_r < 0.08 or med_hf > 0.70:
                        continue
                else:
                    sand_r = float(np.mean(wet_sand_all[border_raw]))
                    foam_r = float(np.mean(white_foam_all[border_raw]))
                    if sand_r < 0.06 or foam_r < 0.04:
                        continue
                    hf_cap = 1.05 if (sand_r >= 0.12 and foam_r >= 0.08) else 0.78
                    if med_hf > hf_cap:
                        continue
                teal_ocean[cm] = 255
            if int(np.count_nonzero(teal_ocean)) >= 18000:
                teal_ocean = _fast_morph_close(teal_ocean, 31)
                inv_t = cv2.bitwise_not(teal_ocean)
                nh_t, lh_t, sh_t, _ = cv2.connectedComponentsWithStats(inv_t)
                for lbl in range(1, nh_t):
                    if sh_t[lbl, cv2.CC_STAT_AREA] <= 28000:
                        x, y, bw, bh, _ = sh_t[lbl]
                        if x > 0 and y > 0 and x + bw < fw and y + bh < fh:
                            teal_ocean[lh_t == lbl] = 255
                return teal_ocean
    return _extend_sunlit_teal_shelf(ocean)


def _extract_ema_tracked_ocean(
    b: Frame,
    g: Frame,
    r: Frame,
    hh: Frame,
    ss: Frame,
    vv: Frame,
    tracker: CoastalAdaptiveTracker,
    *,
    min_area: int = 22000,
) -> Frame | None:
    """Continuity fallback using the session's confirmed ocean EMA during lighting transitions.

    Never overrides successful static tiers; enforces hard anti-surf/anti-sand/anti-grass/
    anti-plaza guardrails, edge-touching large-body calm uniformity, and a bounded anchor
    drift envelope so EMA tracking can bridge dusk/midnight gaps without drifting onto land.
    """
    if not tracker.ocean_ready:
        return None
    ocean = tracker._ocean
    fh, fw = b.shape[:2]
    vf = vv.astype(np.float32)
    bg = b - g
    rb = r - b

    # Hard anti-surf & anti-land physical guardrails (never relaxed by EMA).
    glow_surf = (
        (hh >= 95)
        & (hh <= 118)
        & (ss >= 140)
        & (vf >= ocean.ema_v + 38.0)
        & (bg >= ocean.ema_bg + 16.0)
    )
    bright_foam = (vf >= max(ocean.ema_v + 34.0, 118.0)) & (ss <= 135)
    foam_u8 = (glow_surf | bright_foam).astype(np.uint8) * 255
    foam_u8 = cv2.morphologyEx(
        foam_u8, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    )
    if int(np.count_nonzero(foam_u8)) >= 200:
        foam_u8 = cv2.dilate(
            foam_u8, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
        )
        not_foam = foam_u8 == 0
    else:
        not_foam = np.ones((fh, fw), dtype=bool)

    not_red_sand = ~((ss >= 115) & (rb >= 40.0))
    not_green_land = (g - b) < 12.0
    not_beige_plaza = ~(((g - b) >= 10.0) & ((r - g) >= 8.0))

    tol_b = max(22.0, min(36.0, 3.2 * ocean.ema_b_std))
    tol_g = max(22.0, min(36.0, 3.2 * ocean.ema_g_std))
    tol_r = max(22.0, min(36.0, 3.2 * ocean.ema_r_std))
    tol_bg = max(16.0, min(28.0, 2.8 * ocean.ema_bg_std))
    tol_rb = max(24.0, min(36.0, 3.0 * ocean.ema_rb_std))

    ema_core = (
        (np.abs(b - ocean.ema_b) <= tol_b)
        & (np.abs(g - ocean.ema_g) <= tol_g)
        & (np.abs(r - ocean.ema_r) <= tol_r)
        & (np.abs(bg - ocean.ema_bg) <= tol_bg)
        & (np.abs(rb - ocean.ema_rb) <= tol_rb)
        & (vf >= max(14.0, ocean.ema_v - 30.0))
        & (vf <= min(235.0, ocean.ema_v + 30.0))
        & not_foam
        & not_red_sand
        & not_green_land
        & not_beige_plaza
    ).astype(np.uint8) * 255

    ema_core = cv2.morphologyEx(
        ema_core, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    )
    num_e, lbl_e, st_e, _ = cv2.connectedComponentsWithStats(ema_core)
    ema_ocean = np.zeros_like(ema_core)
    lap_vf: Frame | None = None
    for lbl in range(1, num_e):
        x, y, bw, bh, area = st_e[lbl]
        if area >= 22000 and (x <= 4 or y <= 4 or x + bw >= fw - 4 or y + bh >= fh - 4):
            sub_mask = lbl_e == lbl
            if float(np.std(vf[sub_mask])) <= 24.0 and float(np.std(bg[sub_mask])) <= 18.0:
                # Reject high-frequency tufted night grass blades under tree/cliff shadows
                # (median |Laplacian(V)| ~ 4.0 vs smooth calm twilight/night water <= 2.0).
                if lap_vf is None:
                    lap_vf = np.abs(cv2.Laplacian(vf, cv2.CV_32F, ksize=3))
                if float(np.median(lap_vf[sub_mask])) <= 3.0:
                    ema_ocean[sub_mask] = 255

    if int(np.count_nonzero(ema_ocean)) < min_area:
        return None

    ema_ocean = cv2.morphologyEx(
        ema_ocean, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25))
    )
    ema_ocean[~not_foam] = 0
    inv_e = cv2.bitwise_not(ema_ocean)
    nh_e, lh_e, sh_e, _ = cv2.connectedComponentsWithStats(inv_e)
    for lbl in range(1, nh_e):
        if sh_e[lbl, cv2.CC_STAT_AREA] <= 22000:
            x, y, bw, bh, _ = sh_e[lbl]
            if x > 0 and y > 0 and x + bw < fw and y + bh < fh:
                if float(np.mean(~not_foam[lh_e == lbl])) < 0.25:
                    ema_ocean[lh_e == lbl] = 255

    mask_s = ema_ocean[::8, ::8] > 0
    if int(np.count_nonzero(mask_s)) < 300:
        return None
    new_b = float(np.median(b[::8, ::8][mask_s]))
    new_g = float(np.median(g[::8, ::8][mask_s]))
    new_r = float(np.median(r[::8, ::8][mask_s]))
    new_v = float(np.median(vf[::8, ::8][mask_s]))
    new_s = float(np.median(ss[::8, ::8][mask_s]))
    new_bg = new_b - new_g
    new_rb = new_r - new_b

    # Enforce bounded drift envelope relative to the last static-confirmed ocean anchor.
    if (
        abs(new_v - ocean.anchor_v) > 45.0
        or abs(new_bg - ocean.anchor_bg) > 28.0
        or abs(new_rb - ocean.anchor_rb) > 45.0
    ):
        return None

    tracker.observe_ema_ocean(new_b, new_g, new_r, new_v, new_s, new_bg, new_rb)
    return ema_ocean


@timed_fn("recognition")
def segment_coastal_scene(
    bgr: Frame,
    *,
    tracker: CoastalAdaptiveTracker,
    use_ai: bool = True,
) -> tuple[Frame, Frame | None]:
    """Return `(ocean_mask, pier_mask)` using AI coastal segmentation when available.

    When `CoastalSegmenterAI` is ready and `use_ai=True`, performs a single lightweight
    ONNX forward pass (`~20 ms` CPU) yielding both lighting-invariant open ocean
    (including morning shallow-teal water while rejecting inland grass/snow/plazas)
    and wooden coastal piers/ramps for proactive obstacle bypass. Falls back cleanly
    to legacy OpenCV segmentation when `use_ai=False` or weights are absent.
    """
    if use_ai:
        seg_ai = get_coastal_segmenter()
        if seg_ai is not None:
            res = seg_ai.segment(bgr, ocean_thr=0.50, pier_thr=0.50)
            if res is not None:
                tracker.observe_ai_ocean(has_ocean=res.ocean_px >= 15000)
                return res.ocean_mask, res.pier_mask
    return segment_open_ocean(bgr, tracker=tracker, use_ai=False), None


@timed_fn("recognition")
def segment_open_ocean(
    bgr: Frame,
    *,
    tracker: CoastalAdaptiveTracker | None = None,
    use_ai: bool = True,
) -> Frame:
    """Return binary uint8 mask (0/255) of deep fish-bearing ocean water across lighting modes.

    Defaults to the bundled ONNX coastal segmentation model (`CoastalSegmenterAI`) when
    available, falling back to multi-tier OpenCV optical rules + cross-frame EMA tracking
    when `use_ai=False` or ONNX weights are unavailable.
    """
    if use_ai:
        seg_ai = get_coastal_segmenter()
        if seg_ai is not None:
            res = seg_ai.segment(bgr, ocean_thr=0.50, pier_thr=0.50)
            if res is not None:
                if tracker is not None:
                    tracker.observe_ai_ocean(has_ocean=res.ocean_px >= 15000)
                return res.ocean_mask

    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    b = bgr[:, :, 0].astype(np.float32)
    g = bgr[:, :, 1].astype(np.float32)
    r = bgr[:, :, 2].astype(np.float32)
    hh = hsv[:, :, 0]
    ss = hsv[:, :, 1]
    vv = hsv[:, :, 2]

    r_ratio = r / np.maximum(b, 1.0)
    fh, fw = bgr.shape[:2]

    ocean = _segment_open_ocean_static(b, g, r, hh, ss, vv, r_ratio, fh, fw)
    if tracker is None:
        return ocean

    static_area = int(np.count_nonzero(ocean))
    if static_area >= 20000:
        tracker.observe_static_ocean(b, g, r, ss, vv, ocean)
        return ocean

    ema_ocean = _extract_ema_tracked_ocean(
        b, g, r, hh, ss, vv, tracker, min_area=max(22000, static_area * 2)
    )
    if ema_ocean is not None:
        return ema_ocean

    tracker.observe_ocean_lost()
    return ocean


def detect_ocean_side(bgr: Frame, ocean_mask: Frame) -> str | None:
    """Infer whether deep ocean lies on the `"left"` or `"right"` half of the screen."""
    band = ocean_mask[110:600, :]
    mid = band.shape[1] // 2
    left_ratio = float(np.mean(band[:, :mid] > 0))
    right_ratio = float(np.mean(band[:, mid:] > 0))
    if max(left_ratio, right_ratio) < 0.04:
        return None
    if abs(left_ratio - right_ratio) < 0.02:
        return "left" if left_ratio >= right_ratio else "right"
    return "left" if left_ratio > right_ratio else "right"


def extend_ocean_with_surf(
    bgr: Frame,
    ocean_mask: Frame,
    *,
    pier_mask: Frame | None = None,
) -> Frame:
    """Attach connected bright cool-white nearshore surf foam to `ocean_mask` for steering only.

    On sunlit beaches (e.g. daytime bright surf), animated white/pale-aqua surf foam can span
    180-260 px between the invisible water collider and the deep turquoise ocean mask. Including
    only cool/neutral bright surf pixels strictly connected to an already-confirmed ocean body
    (within a bounded nearshore strip, excluding piers, warm dry sand, and the player avatar)
    keeps coastline steering on walkable sand instead of driving head-first into the water wall.
    """
    if (
        bgr.size == 0
        or ocean_mask.size == 0
        or int(np.count_nonzero(ocean_mask)) < 15000
    ):
        return ocean_mask

    h, w = ocean_mask.shape[:2]
    sw, sh = max(16, w // 2), max(16, h // 2)
    bgr_s = cv2.resize(bgr, (sw, sh), interpolation=cv2.INTER_AREA)
    oc_s = cv2.resize(ocean_mask, (sw, sh), interpolation=cv2.INTER_NEAREST)

    b = bgr_s[:, :, 0].astype(np.int16)
    g = bgr_s[:, :, 1].astype(np.int16)
    r = bgr_s[:, :, 2].astype(np.int16)
    v = np.maximum(np.maximum(b, g), r)

    # Cool/neutral bright white surf foam or pale-aqua sunlit surf:
    # - V >= 175 and R >= 120 require genuine bright white/pale foam, excluding night shadows,
    #   dark boulders, wet sand, and glowing cyan night water caustics (high B/G, low R);
    # - B >= R - 10 & G >= R - 5 excludes warm dry/sunset sand (B - R ~ -55..-80);
    # - B - G >= -18 excludes bright yellow-green inland grass.
    cool_surf = (
        (v >= 175)
        & (r >= 120)
        & ((b - r) >= -10)
        & ((g - r) >= -5)
        & ((b - g) >= -18)
    ).astype(np.uint8) * 255

    if pier_mask is not None and pier_mask.size > 0:
        pr_s = cv2.resize(pier_mask, (sw, sh), interpolation=cv2.INTER_NEAREST)
        cool_surf[pr_s > 0] = 0
    # Exclude the player avatar silhouette so bright white/cyan outfits never bridge surf inland.
    cv2.circle(cool_surf, (sw // 2, int(sh * 0.58)), max(12, int(sw * 0.038)), (0,), -1)

    near_oc = cv2.dilate(oc_s, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (33, 33)), iterations=5)
    cand = cv2.bitwise_and(cool_surf, near_oc)
    if int(np.count_nonzero(cand)) < 400:
        return ocean_mask

    cand = cv2.morphologyEx(cand, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    union = cv2.bitwise_or(oc_s, cand)
    num, lbl, _, _ = cv2.connectedComponentsWithStats(union)
    out_s = oc_s.copy()
    for comp in range(1, num):
        if np.any(oc_s[lbl == comp] > 0):
            out_s[lbl == comp] = 255
    return cv2.resize(out_s, (w, h), interpolation=cv2.INTER_NEAREST)


def _row_shoreline_edge(
    row: Frame,
    ocean_side: str,
    *,
    center_x: int,
    bridge_px: int = 48,
    min_run_px: int = 25,
) -> float | None:
    """提取单行内属于当前巡逻海侧（`ocean_side`）的陆海交界点 `x`。

    在细长半岛、岬角或圆弧凸滩尖端，海面会从画面顶端同时绕到角色左右两侧并连成同一连通域；
    若简单取整行最左/最右像素，会将半岛另一侧的对岸海面错当成本侧岸线，导致镜头左右来回抖动。
    此处先合并 `< bridge_px` 的碎浪空隙得到连续海面区段，再以角色所在陆地中心列 `center_x`
    为参考，只选取当前海侧的陆海交界，同时完整保留 90° 内凹深水墙横跨画面时的内陆转向信号。
    """
    xs = np.nonzero(row)[0]
    if xs.size < min_run_px:
        return None
    gaps = np.nonzero(np.diff(xs) >= bridge_px)[0]
    starts = np.concatenate(([0], gaps + 1))
    ends = np.concatenate((gaps, [xs.size - 1]))
    runs = [
        (int(xs[s]), int(xs[e]))
        for s, e in zip(starts, ends)
        if (int(xs[e]) - int(xs[s]) + 1) >= min_run_px
    ]
    if not runs:
        return None

    w = int(row.size)
    if ocean_side == "right":
        for idx, (r0, r1) in enumerate(runs):
            if r0 <= center_x <= r1:
                if idx + 1 < len(runs) and (runs[idx + 1][0] - r1) >= 100 and r0 <= 120:
                    return float(runs[idx + 1][0])
                return float(r0)
        right_runs = [r for r in runs if r[0] > center_x]
        return float(right_runs[0][0]) if right_runs else None

    for idx, (r0, r1) in enumerate(runs):
        if r0 <= center_x <= r1:
            if idx - 1 >= 0 and (r0 - runs[idx - 1][1]) >= 100 and r1 >= (w - 120):
                return float(runs[idx - 1][1])
            return float(r1)
    left_runs = [r for r in runs if r[1] < center_x]
    return float(left_runs[-1][1]) if left_runs else None


@timed_fn("recognition")
def analyze_coastline(
    bgr: Frame,
    ocean_side: str,
    *,
    desired_offset_px: float = 140.0,
    ocean_mask: Frame,
) -> CoastlineState:
    """Measure the shoreline drop-off boundary and compute pure-pursuit steering error.

    When `ocean_side == "left"`, we trace the rightmost deep-ocean pixel per row and
    steer so the boundary stays near `x = 640 - desired_offset_px`.
    When `ocean_side == "right"`, we trace the leftmost deep-ocean pixel per row and
    steer so the boundary stays near `x = 640 + desired_offset_px`.
    In both orientations, `steer_err_x > 0` means yaw right (`dx > 0`) and
    `steer_err_x < 0` means yaw left (`dx < 0`).
    """
    ocean = ocean_mask
    fh, fw = ocean.shape[:2]
    ocean_ratio = float(np.mean(ocean[110:600, :] > 0))
    front_band = ocean[110:260, 480:800]
    front_ocean_ratio = float(np.mean(front_band > 0)) if front_band.size else 0.0
    inland_band = ocean[140:560, 680:] if ocean_side == "left" else ocean[140:560, :600]
    inland_ocean_ratio = float(np.mean(inland_band > 0)) if inland_band.size else 0.0

    # Select connected ocean component(s) belonging to the active coast side.
    num, labels, stats, _ = cv2.connectedComponentsWithStats(ocean)
    side_ocean = np.zeros_like(ocean)
    for lbl in range(1, num):
        if stats[lbl, cv2.CC_STAT_AREA] < 8000:
            continue
        x0 = stats[lbl, cv2.CC_STAT_LEFT]
        x1 = x0 + stats[lbl, cv2.CC_STAT_WIDTH]
        if ocean_side == "left" and x0 < fw // 2:
            side_ocean[labels == lbl] = 255
        elif ocean_side == "right" and x1 > fw // 2:
            side_ocean[labels == lbl] = 255

    ahead_xs: list[float] = []
    side_xs: list[float] = []
    center_x = fw // 2
    for y in range(140, 500, 10):
        edge_x = _row_shoreline_edge(side_ocean[y, :], ocean_side, center_x=center_x)
        if edge_x is None:
            continue
        if y <= 330:
            ahead_xs.append(edge_x)
        elif y >= 360:
            side_xs.append(edge_x)

    ahead_x = float(np.median(ahead_xs)) if len(ahead_xs) >= 3 else None
    side_x = float(np.median(side_xs)) if len(side_xs) >= 3 else None

    side_sign = 1.0 if ocean_side == "left" else -1.0
    target_edge_x = 640.0 - side_sign * desired_offset_px

    steer_err_x: float | None = None
    if ahead_x is not None and side_x is not None:
        blended_x = 0.72 * ahead_x + 0.28 * side_x
        steer_err_x = blended_x - target_edge_x
    elif ahead_x is not None:
        steer_err_x = ahead_x - target_edge_x
    elif side_x is not None:
        steer_err_x = side_x - target_edge_x

    return CoastlineState(
        ocean_ratio=ocean_ratio,
        ahead_x=ahead_x,
        side_x=side_x,
        steer_err_x=steer_err_x,
        has_ahead_coast=len(ahead_xs) >= 4,
        front_ocean_ratio=front_ocean_ratio,
        inland_ocean_ratio=inland_ocean_ratio,
    )


@timed_fn("recognition")
def plan_coastal_contour_2d(
    ocean_mask: Frame,
    ocean_side: str,
    *,
    pier_mask: Frame | None = None,
    desired_offset_px: float = 55.0,
    pier_extra_pad_px: float = 16.0,
    allow_pier_only: bool = False,
    lookahead_px: float = 165.0,
    preview_px: float = 280.0,
    player_xy: tuple[float, float] = (640.0, 420.0),
) -> Contour2DPlan | None:
    """基于 2D 欧氏距离场等高线与有向弧长纯追踪计算海岸巡逻转向目标。

    相比传统一维水平扫描线，此方法在俯视 2D 平面内直接提取距深海 `desired_offset_px`、
    距木码头 `desired_offset_px + pier_extra_pad_px` 的安全等高线，按 `ocean_side`
    利用距离场梯度确定唯一顺/逆时针巡逻方向，再沿等高线向前量取固定弧长的前瞻点：
    天然统一处理尖峰岬角、圆弧半岛、90° 内凹直角湾与岸边木码头。
    """
    if ocean_mask.ndim < 2 or ocean_mask.size == 0:
        return None
    h, w = ocean_mask.shape[:2]
    scale = 0.25
    sw = max(32, int(round(w * scale)))
    sh = max(24, int(round(h * scale)))

    # 1. 去噪：仅保留接触画面外缘且面积足够的真实深海连通域（自动剔除内陆孤立水洼/发蓝礁石假海面），
    #    防止孤立假海面在陆地内部形成闭合等高环把巡逻箭头反向拉偏。
    oc_s = cv2.resize((ocean_mask > 0).astype(np.uint8) * 255, (sw, sh), interpolation=cv2.INTER_NEAREST)
    num_o, lbl_o, stats_o, _ = cv2.connectedComponentsWithStats(oc_s)
    min_oc_s = max(20, int(round(4000.0 * scale * scale)))
    border_s = np.zeros((sh, sw), dtype=np.uint8)
    fallback_s = np.zeros((sh, sw), dtype=np.uint8)
    for lbl in range(1, num_o):
        if int(stats_o[lbl, cv2.CC_STAT_AREA]) < min_oc_s:
            continue
        x0 = int(stats_o[lbl, cv2.CC_STAT_LEFT])
        y0 = int(stats_o[lbl, cv2.CC_STAT_TOP])
        bw = int(stats_o[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats_o[lbl, cv2.CC_STAT_HEIGHT])
        fallback_s[lbl_o == lbl] = 255
        if x0 <= 1 or y0 <= 1 or (x0 + bw) >= (sw - 1) or (y0 + bh) >= (sh - 1):
            border_s[lbl_o == lbl] = 255
    blocked_s = border_s if int(np.count_nonzero(border_s)) >= min_oc_s else fallback_s
    has_ocean = int(np.count_nonzero(blocked_s)) >= min_oc_s
    if not has_ocean and not allow_pier_only:
        return None

    # 2. 合并木码头障碍并按 `pier_extra_pad_px` 整体均匀外扩，使等高线自然沿码头安全外缘平滑绕过。
    has_pier = False
    if pier_mask is not None and pier_mask.ndim >= 2 and pier_mask.size > 0:
        pr_s = cv2.resize((pier_mask > 0).astype(np.uint8) * 255, (sw, sh), interpolation=cv2.INTER_NEAREST)
        num_p, lbl_p, stats_p, _ = cv2.connectedComponentsWithStats(pr_s)
        min_pr_s = max(12, int(round(1200.0 * scale * scale)))
        clean_pr = np.zeros((sh, sw), dtype=np.uint8)
        for lbl in range(1, num_p):
            if int(stats_p[lbl, cv2.CC_STAT_AREA]) >= min_pr_s:
                clean_pr[lbl_p == lbl] = 255
        if np.any(clean_pr):
            has_pier = True
            if float(pier_extra_pad_px) > 0.0:
                pad_r = max(1, int(round(float(pier_extra_pad_px) * scale)))
                k_sz = pad_r * 2 + 1
                clean_pr = cv2.dilate(
                    clean_pr, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_sz, k_sz))
                )
            blocked_s = cv2.bitwise_or(blocked_s, clean_pr)

    if not has_ocean and not has_pier:
        return None

    # 3. 2D 欧氏距离场：每个陆地像素到最近深海/木码头的真实像素距离（1/4 尺度）。
    dist = cv2.distanceTransform((blocked_s == 0).astype(np.uint8), cv2.DIST_L2, 5)
    px_s = float(player_xy[0]) * scale
    py_s = float(player_xy[1]) * scale
    p_ix = int(np.clip(round(px_s), 0, sw - 1))
    p_iy = int(np.clip(round(py_s), 0, sh - 1))
    player_ocean_dist_px = float(dist[p_iy, p_ix]) / scale

    d_target = max(6.0, float(desired_offset_px) * scale)

    def _extract_shore_chains(d_thr: float) -> list[tuple[Frame, bool]]:
        safe = (dist >= d_thr).astype(np.uint8) * 255
        cnts, _ = cv2.findContours(safe, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
        chains: list[tuple[Frame, bool]] = []
        margin = 3
        for cnt in cnts:
            pts = cnt[:, 0, :]
            if len(pts) < 12:
                continue
            is_shore = (
                (pts[:, 0] >= margin)
                & (pts[:, 0] <= sw - 1 - margin)
                & (pts[:, 1] >= margin)
                & (pts[:, 1] <= sh - 1 - margin)
            )
            if not np.any(is_shore):
                continue
            if np.all(is_shore):
                chains.append((pts.astype(np.float32), True))
                continue
            first_off = int(np.nonzero(~is_shore)[0][0])
            pts_r = np.roll(pts, -first_off, axis=0)
            sh_r = np.roll(is_shore, -first_off)
            idx = np.nonzero(sh_r)[0]
            splits = np.nonzero(np.diff(idx) > 1)[0]
            starts = np.concatenate(([0], splits + 1))
            ends = np.concatenate((splits, [len(idx) - 1]))
            for s, e in zip(starts, ends):
                seg = pts_r[idx[s] : idx[e] + 1]
                if len(seg) >= 10:
                    chains.append((seg.astype(np.float32), False))
        return chains

    chains = _extract_shore_chains(d_target)
    if not chains:
        chains = _extract_shore_chains(max(4.0, d_target * 0.55))
    if not chains:
        return None

    long_chains = [ch for ch in chains if len(ch[0]) >= 16]
    if long_chains:
        chains = long_chains

    # 4. 用距离场法向梯度定向每条等高线：确保前行方向始终把深海保持在 `ocean_side`。
    oriented: list[tuple[Frame, bool]] = []
    for pts, is_closed in chains:
        n = len(pts)
        step = max(2, min(6, n // 4))
        votes = 0.0
        for i in range(0, n, max(1, n // 12)):
            p0 = pts[(i - step) % n] if is_closed else pts[max(0, i - step)]
            p1 = pts[(i + step) % n] if is_closed else pts[min(n - 1, i + step)]
            tx, ty = float(p1[0] - p0[0]), float(p1[1] - p0[1])
            norm = math.hypot(tx, ty)
            if norm < 1e-3:
                continue
            tx /= norm
            ty /= norm
            rx, ry = -ty, tx  # 画面坐标系 (+x 右, +y 下) 下切线右侧法向
            cx, cy = float(pts[i, 0]), float(pts[i, 1])
            probe = 3.0
            rx_p = int(np.clip(round(cx + rx * probe), 0, sw - 1))
            ry_p = int(np.clip(round(cy + ry * probe), 0, sh - 1))
            lx_p = int(np.clip(round(cx - rx * probe), 0, sw - 1))
            ly_p = int(np.clip(round(cy - ry * probe), 0, sh - 1))
            diff = float(dist[ly_p, lx_p] - dist[ry_p, rx_p])
            votes += diff if ocean_side == "right" else -diff
        if votes < 0.0:
            pts = pts[::-1].copy()
        oriented.append((pts, is_closed))

    # 5. 选取距角色最近的等高线轨道及其垂足点 `i0`。
    best: tuple[float, int, Frame, bool] | None = None
    for pts, is_closed in oriented:
        d2 = (pts[:, 0] - px_s) ** 2 + (pts[:, 1] - py_s) ** 2
        i0 = int(np.argmin(d2))
        min_d = math.sqrt(float(d2[i0]))
        if best is None or min_d < best[0]:
            best = (min_d, i0, pts, is_closed)
    assert best is not None
    min_d_s, i0, pts, is_closed = best
    dist_to_lane_px = min_d_s / scale

    # 离岸较远时适当缩短前瞻弧长，优先拉回贴岸轨道；在轨上时使用完整前瞻弧长平滑过弯。
    eff_look_px = max(95.0, float(lookahead_px) - 0.35 * max(0.0, dist_to_lane_px - 100.0))

    def _march_arc(arc_px: float) -> tuple[float, float]:
        n = len(pts)
        target_s = max(8.0, arc_px * scale)
        acc = 0.0
        cur = i0
        steps = 0
        while acc < target_s and steps < n - 1:
            nxt = (cur + 1) % n if is_closed else cur + 1
            if nxt >= n:
                break
            acc += math.hypot(float(pts[nxt, 0] - pts[cur, 0]), float(pts[nxt, 1] - pts[cur, 1]))
            cur = nxt
            steps += 1
        end_x, end_y = float(pts[cur, 0]), float(pts[cur, 1])
        # 若角色已逼近开链末端（贴近画面边缘），沿末端切线外推，防止夹角塌缩或反转。
        if (not is_closed) and acc < 7.5 and n >= 4:
            back = max(0, cur - min(8, n - 1))
            tx = float(pts[cur, 0] - pts[back, 0])
            ty = float(pts[cur, 1] - pts[back, 1])
            norm = math.hypot(tx, ty)
            if norm > 1e-3:
                rem = max(0.0, 28.0 - acc)
                end_x += (tx / norm) * rem
                end_y += (ty / norm) * rem
        return end_x / scale, end_y / scale

    tx_full, ty_full = _march_arc(eff_look_px)
    px_far, py_far = _march_arc(max(eff_look_px, float(preview_px)))
    video_annotations.publish("path", [player_xy, (tx_full, ty_full), (px_far, py_far)])

    bearing_deg = math.degrees(math.atan2(tx_full - float(player_xy[0]), float(player_xy[1]) - ty_full))
    preview_bearing_deg = math.degrees(math.atan2(px_far - float(player_xy[0]), float(player_xy[1]) - py_far))

    return Contour2DPlan(
        bearing_deg=bearing_deg,
        preview_bearing_deg=preview_bearing_deg,
        dist_to_lane_px=dist_to_lane_px,
        player_ocean_dist_px=player_ocean_dist_px,
    )


def _masked_local_means(
    fields: tuple[Frame, ...],
    weight: Frame,
    *,
    sigma: float = 30.0,
    scale: int = 4,
) -> tuple[Frame, ...]:
    """Compute smooth masked local Gaussian means for multiple fields sharing one weight mask."""
    h, w = weight.shape[:2]
    sw = max(8, w // scale)
    sh = max(8, h // scale)
    s_small = sigma / float(scale)
    w_small = cv2.resize(weight, (sw, sh), interpolation=cv2.INTER_AREA)
    den = cv2.GaussianBlur(w_small, (0, 0), sigmaX=s_small, sigmaY=s_small)
    den_up = cv2.resize(den, (w, h), interpolation=cv2.INTER_LINEAR)
    valid = den_up > 0.05
    inv_den = np.where(valid, 1.0 / np.maximum(den_up, 1e-4), 0.0)
    results: list[Frame] = []
    for field in fields:
        f_small = cv2.resize(field * weight, (sw, sh), interpolation=cv2.INTER_AREA)
        num = cv2.GaussianBlur(f_small, (0, 0), sigmaX=s_small, sigmaY=s_small)
        num_up = cv2.resize(num, (w, h), interpolation=cv2.INTER_LINEAR)
        results.append(np.where(valid, num_up * inv_den, field))
    return tuple(results)


def _masked_local_mean(
    field: Frame,
    weight: Frame,
    *,
    sigma: float = 30.0,
    scale: int = 4,
) -> Frame:
    """Compute a smooth masked local Gaussian mean via 1/scale downsampling (~10x faster)."""
    return _masked_local_means((field,), weight, sigma=sigma, scale=scale)[0]


def _split_reticle_move(
    dx: int, dy: int, *, max_dy_chunk: int = 260, max_dx_chunk: int | None = None,
) -> list[tuple[int, int]]:
    """Distribute the requested delta across legal inputs without rounding drift."""
    if dx == 0 and dy == 0:
        return []
    count = max(1, math.ceil(abs(dy) / max_dy_chunk))
    if max_dx_chunk is not None:
        count = max(count, math.ceil(abs(dx) / max_dx_chunk))
    if count == 1:
        return [(dx, dy)]
    chunks = []
    prev_x = prev_y = 0
    for index in range(1, count + 1):
        x, y = round(dx * index / count), round(dy * index / count)
        chunks.append((x - prev_x, y - prev_y))
        prev_x, prev_y = x, y
    return chunks


def _has_nearby_bullseye_beacon(
    hh: Frame,
    ss: Frame,
    vv: Frame,
    cx: float,
    cy: float,
    *,
    search_radius: int = 68,
    min_max_dist: float = 36.0,
    dist_scale: float = 2.45,
) -> bool:
    """Detect whether (cx, cy) sits next to a floating 「寻找友邻」 cyan bullseye beacon (`◎`).

    `◎` has a unique scale-invariant 3-layer concentric profile (white center dot ->
    dark charcoal ring -> vivid bright cyan outer ring) that natural water/fish never match.
    Used to reject the attached solid yellow off-screen arrow (`▸`) in both AI and CV gold-fish
    branches without masking real dark fish swimming nearby.
    """
    h, w = vv.shape[:2]
    x0 = max(0, int(round(cx)) - search_radius)
    x1 = min(w, int(round(cx)) + search_radius + 1)
    y0 = max(0, int(round(cy)) - search_radius)
    y1 = min(h, int(round(cy)) + search_radius + 1)
    if x1 - x0 < 16 or y1 - y0 < 16:
        return False
    ph = hh[y0:y1, x0:x1]
    ps = ss[y0:y1, x0:x1]
    pv = vv[y0:y1, x0:x1]
    dk = ((pv <= 105.0) & (ps <= 95.0)).astype(np.uint8)
    if int(np.count_nonzero(dk)) < 25:
        return False
    n, _, stats, _ = cv2.connectedComponentsWithStats(dk)
    pw, ph_h = pv.shape[1], pv.shape[0]
    for lbl in range(1, n):
        bx, by, bw, bh, area = stats[lbl]
        if area < 35 or area > 480 or bw < 8 or bh < 8 or bw > 28 or bh > 28:
            continue
        if max(bw, bh) / max(1, min(bw, bh)) > 1.45:
            continue
        pcx = bx + bw * 0.5
        pcy = by + bh * 0.5
        pr = max(bw, bh) * 0.5
        beacon_r = pr * 1.85
        if math.hypot((x0 + pcx) - cx, (y0 + pcy) - cy) > max(min_max_dist, beacon_r * dist_scale):
            continue
        cx_i, cy_i = int(round(pcx)), int(round(pcy))
        center_v = float(
            np.max(pv[max(0, cy_i - 2) : min(ph_h, cy_i + 3), max(0, cx_i - 2) : min(pw, cx_i + 3)])
        )
        if center_v < 155.0:
            continue
        rd = max(3.0, pr * 0.68)
        rxd = np.round(pcx + rd * _BEACON_COS).astype(int)
        ryd = np.round(pcy + rd * _BEACON_SIN).astype(int)
        okd = (rxd >= 0) & (rxd < pw) & (ryd >= 0) & (ryd < ph_h)
        if int(okd.sum()) < 14:
            continue
        if float(np.mean((pv[ryd[okd], rxd[okd]] <= 115.0) & (ps[ryd[okd], rxd[okd]] <= 105.0))) < 0.75:
            continue
        for sc in (1.32, 1.50):
            rc = max(6.5, pr * sc)
            rxc = np.round(pcx + rc * _BEACON_COS).astype(int)
            ryc = np.round(pcy + rc * _BEACON_SIN).astype(int)
            okc = (rxc >= 0) & (rxc < pw) & (ryc >= 0) & (ryc < ph_h)
            if int(okc.sum()) < 14:
                continue
            frac = float(
                np.mean(
                    (ph[ryc[okc], rxc[okc]] >= 80.0)
                    & (ph[ryc[okc], rxc[okc]] <= 108.0)
                    & (ps[ryc[okc], rxc[okc]] >= 90.0)
                    & (pv[ryc[okc], rxc[okc]] >= 195.0)
                )
            )
            if frac >= 0.80:
                return True
    return False


@timed_fn("recognition")
def detect_fish_shadows(
    bgr: Frame,
    *,
    ocean_mask: Frame | None = None,
    max_y: int = 575,
    player_xy: tuple[float, float] = PLAYER_SCREEN_CENTER,
    tracker: CoastalAdaptiveTracker,
    exclude_xy: tuple[float, float] | None = None,
    pier_mask: Frame | None = None,
    use_ai: bool = True,
) -> list[FishShadow]:
    """Detect fish shadows, schools, and gold-rimmed fish across all weather/lighting modes.

    Defaults to the bundled ONNX YOLOv8n detector (`FishDetectorAI`) paired with the
    coastal ocean/pier segmentation guardrail when available, falling back to legacy
    multi-branch OpenCV contrast/hue heuristics when `use_ai=False` or weights are absent.
    """
    h, w = bgr.shape[:2]
    if ocean_mask is not None:
        ocean = ocean_mask
    else:
        ocean, seg_pier = segment_coastal_scene(bgr, tracker=tracker, use_ai=use_ai)
        if pier_mask is None:
            pier_mask = seg_pier

    hud = _fish_hud_mask(bgr)
    if use_ai:
        fish_ai = get_fish_detector()
        if fish_ai is not None:
            # Gate detections tightly to segmented open ocean (22px nearshore buffer covers
            # 100% of real shallow-edge fish while rejecting wet-sand beach creatures such as
            # sea urchins, starfish, shells, crabs, and inland traps).
            ocean_gate = ocean if int(np.count_nonzero(ocean)) >= 8000 else np.zeros((h, w), dtype=np.uint8)
            s_fish = tracker.branch_scale("ai_fish")
            s_gold = tracker.branch_scale("ai_gold")
            conf_fish = max(0.16, min(0.45, 0.20 * s_fish))
            conf_gold = max(0.20, min(0.55, 0.26 * s_gold))
            ai_hits = fish_ai.detect(
                bgr,
                conf_fish=conf_fish,
                conf_gold=conf_gold,
                min_y=65,
                max_y=max_y,
                hud_mask=hud,
                exclude_xy=exclude_xy,
                water_mask=ocean_gate,
                max_water_dist_px=22.0,
                pier_mask=pier_mask,
                player_xy=player_xy,
            )
            # Lazily convert HSV only when compact AI gold candidates exist, filtering out the
            # yellow off-screen arrow `▸` attached to a floating 「寻找友邻」 cyan bullseye beacon (`◎`)
            # without suppressing larger real gold fish swimming nearby.
            hsv_ai = (
                cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
                if any(d.is_gold and max(d.box[2], d.box[3]) <= 45 for d in ai_hits)
                else None
            )
            filtered_ai: list[FishShadow] = []
            for d in ai_hits:
                if (
                    d.is_gold
                    and hsv_ai is not None
                    and max(d.box[2], d.box[3]) <= 45
                    and _has_nearby_bullseye_beacon(
                        hsv_ai[:, :, 0], hsv_ai[:, :, 1], hsv_ai[:, :, 2], d.cx, d.cy
                    )
                ):
                    continue
                filtered_ai.append(
                    FishShadow(
                        cx=d.cx,
                        cy=d.cy,
                        area_px=d.area_px,
                        peak_contrast=round(d.confidence * 100.0, 1),
                        box=d.box,
                        dist_to_player=d.dist_to_player,
                        is_gold=d.is_gold,
                        source="ai_gold" if d.is_gold else "ai_fish",
                    )
                )
            return filtered_ai

    s_pri = tracker.branch_scale("primary")
    s_day = tracker.branch_scale("day_neutral")
    s_gold = tracker.branch_scale("gold")
    s_dusk = tracker.branch_scale("dusk_chroma")
    s_rim = tracker.branch_scale("night_rim")
    if exclude_xy is not None:
        # Mask the active cast reticle & its outer glow halo during aiming so the bright
        # aiming ring on dark night water is never self-detected as a moving fish shadow.
        cv2.ellipse(
            hud,
            (int(round(exclude_xy[0])), int(round(exclude_xy[1]))),
            (78, 54),
            0.0,
            0.0,
            360.0,
            (255,),
            -1,
        )
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)

    b = bgr[:, :, 0].astype(np.float32)
    g = bgr[:, :, 1].astype(np.float32)
    r = bgr[:, :, 2].astype(np.float32)
    hh = hsv[:, :, 0].astype(np.float32)
    ss = hsv[:, :, 1].astype(np.float32)
    vv = hsv[:, :, 2].astype(np.float32)

    # Only treat desaturated pixels outside the segmented ocean as shore sand;
    # otherwise emissive pale-gold fish outlines in deep water self-mask as sand.
    sand_like = ((ocean == 0) & (ss <= 85.0) & (vv <= 220.0)).astype(np.uint8) * 255
    sand_like = cv2.morphologyEx(
        sand_like, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    )

    dist_from_shore = cv2.distanceTransform(ocean, cv2.DIST_L2, 5)
    dist_from_sand = cv2.distanceTransform(cv2.bitwise_not(sand_like), cv2.DIST_L2, 5)

    search = (dist_from_shore >= 8.0) & (dist_from_sand >= 46.0) & (hud == 0)
    search[:105, :] = False
    if max_y < h:
        search[max_y:, :] = False

    # Adaptive local water baseline covering dark night through bright sunlit/moonlit/overcast water.
    r_ratio = r / np.maximum(b, 1.0)
    bg_diff = b - g
    ocean_px = ocean > 0
    ocean_px_s = ocean[::4, ::4] > 0
    if np.any(ocean_px_s):
        ocean_r_med = float(np.median(r_ratio[::4, ::4][ocean_px_s]))
        ocean_v_med = float(np.median(vv[::4, ::4][ocean_px_s]))
        ocean_h_med = float(np.median(hh[::4, ::4][ocean_px_s]))
        ocean_bg_med = float(np.median(bg_diff[::4, ::4][ocean_px_s]))
    else:
        ocean_r_med = float(np.median(r_ratio[ocean_px])) if np.any(ocean_px) else 0.12
        ocean_v_med = float(np.median(vv[ocean_px])) if np.any(ocean_px) else 120.0
        ocean_h_med = float(np.median(hh[ocean_px])) if np.any(ocean_px) else 98.0
        ocean_bg_med = float(np.median(bg_diff[ocean_px])) if np.any(ocean_px) else 20.0
    is_tropical_teal = ocean_h_med < 92.0 and ocean_v_med >= 120.0
    w_r_cap = max(0.20, min(0.46, ocean_r_med + 0.08))
    w_h_min = max(78.0, ocean_h_med - 5.0) if is_tropical_teal else 89.0
    w_f = (
        ocean_px
        & (vv >= 28.0)
        & (vv <= 220.0)
        & (r_ratio <= w_r_cap)
        & (hh >= w_h_min)
        & (hh <= 118.0)
    ).astype(np.float32)
    if int(np.count_nonzero(w_f)) < 2000 and np.any(ocean_px):
        w_f = ocean_px.astype(np.float32)
    bg_g, bg_v, bg_h = _masked_local_means((g, vv, hh), w_f, sigma=30.0)

    # Bioluminescent / bright cyan breaking surf strips used to reject dark cavities
    # sandwiched inside glowing surf ribbons without harming open-water fish shadows
    # or calm shallow shelves.
    glow_surf_mask = (
        (hh >= 92.0)
        & (hh <= 122.0)
        & (ss >= 120.0)
        & (vv >= max(ocean_v_med + 42.0, 135.0))
        & (bg_diff >= 22.0)
    )
    has_glow_surf = ocean_v_med >= 70.0 and int(np.count_nonzero(glow_surf_mask)) >= 300
    glow_ray_thetas = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False, dtype=np.float32)
    glow_ray_rs = np.arange(8.0, 61.0, 4.0, dtype=np.float32)
    glow_ray_dx = np.outer(np.cos(glow_ray_thetas), glow_ray_rs)
    glow_ray_dy = np.outer(np.sin(glow_ray_thetas), glow_ray_rs)

    def _glow_surf_enclosure(
        cx_f: float, cy_f: float, bx: int, by: int, bbw: int, bbh: int
    ) -> tuple[float, int]:
        if not has_glow_surf:
            return 0.0, 0
        ex0, ey0 = max(0, bx - 24), max(0, by - 24)
        ex1, ey1 = min(w, bx + bbw + 24), min(h, by + bbh + 24)
        near_ratio = float(np.mean(glow_surf_mask[ey0:ey1, ex0:ex1]))
        if near_ratio < 0.025:
            return near_ratio, 0
        rxs_g = np.clip(np.round(cx_f + glow_ray_dx).astype(int), 0, w - 1)
        rys_g = np.clip(np.round(cy_f + glow_ray_dy).astype(int), 0, h - 1)
        dirs = int(np.count_nonzero(np.any(glow_surf_mask[rys_g, rxs_g], axis=1)))
        return near_ratio, dirs

    g_drop = bg_g - g
    g_rel_drop = g_drop / np.maximum(bg_g, 1.0)
    v_drop = bg_v - vv
    h_shift = hh - bg_h
    dark_scale = float(np.clip(ocean_v_med / 110.0, 0.55, 1.0))
    min_bg_diff = np.maximum(10.0 * dark_scale, 0.17 * bg_v)

    fish_px = (
        search
        & (g_drop >= 8.5 * dark_scale * s_pri)
        & (g_rel_drop >= 0.17 * s_pri)
        & (v_drop >= 7.0 * dark_scale * s_pri)
        & (h_shift >= 2.2)
        & (hh >= 99.0)
        & (hh <= 130.0)
        & ((b - g) >= min_bg_diff)
        & (r >= 2.0)
        & (r_ratio <= 0.44)
    ).astype(np.uint8) * 255

    fish_px = cv2.morphologyEx(
        fish_px, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    )
    grouped = cv2.dilate(
        fish_px, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (23, 23))
    )
    num, labels, stats, _ = cv2.connectedComponentsWithStats(grouped)

    # Compute unclipped dark silhouettes across the entire ocean (without shore-distance
    # cropping) so shadows cast from curbs, lampposts, planters, piers, or boulders remain
    # visibly attached to the water boundary instead of getting severed into fake "fish".
    # Use a 16-unit drop threshold and query the candidate's own pixels (`sub_raw`) so gentle
    # reef drop-off brightness gradients near glowing surf don't falsely merge offshore fish.
    unclipped_dark = ocean_px & ((v_drop >= 16.0) | (g_drop >= 16.0))
    _, dark_labels, _, _ = cv2.connectedComponentsWithStats(unclipped_dark.astype(np.uint8))
    shore_edge_mask = dist_from_shore <= 3.0
    shore_touch_cache: dict[int, bool] = {}

    def _is_shore_attached_shadow(
        bx: int,
        by: int,
        bbw: int,
        bbh: int,
        raw_mask: MaskBool,
    ) -> bool:
        patch = dark_labels[by : by + bbh, bx : bx + bbw]
        nonzero = patch[raw_mask & (patch > 0)]
        if nonzero.size == 0:
            return False
        u_lbls, counts = np.unique(nonzero, return_counts=True)
        dom = int(u_lbls[int(np.argmax(counts))])
        cached = shore_touch_cache.get(dom)
        if cached is not None:
            return cached
        attached = int(np.count_nonzero((dark_labels == dom) & shore_edge_mask)) >= 12
        shore_touch_cache[dom] = attached
        return attached

    px0, py0 = player_xy
    ring_thetas = np.linspace(0.0, 2.0 * np.pi, 24, endpoint=False, dtype=np.float32)
    ring_cos = np.cos(ring_thetas)
    ring_sin = np.sin(ring_thetas)
    candidates: list[FishShadow] = []
    for lbl in range(1, num):
        x, y, bw, bh, _ = stats[lbl]
        if max(bw, bh) > 200:
            continue
        sub_lbl = labels[y : y + bh, x : x + bw] == lbl
        sub_raw = (fish_px[y : y + bh, x : x + bw] > 0) & sub_lbl
        raw_px = int(np.sum(sub_raw))
        if raw_px < 75 or raw_px > 4500:
            continue
        if _is_shore_attached_shadow(int(x), int(y), int(bw), int(bh), sub_raw):
            continue
        ys, xs = np.nonzero(sub_raw)
        cx = x + float(np.mean(xs))
        cy = y + float(np.mean(ys))
        peak_dg = float(np.percentile(g_drop[y + ys, x + xs], 90))
        peak_rel = float(np.percentile(g_rel_drop[y + ys, x + xs], 90))
        med_dh = float(np.median(h_shift[y + ys, x + xs]))
        if peak_dg < 11.0 * dark_scale * s_pri or peak_rel < 0.22 * s_pri or med_dh < 3.0:
            continue
        # A dark aquatic silhouette cannot sit inside a glowing surf/shallow pocket far
        # brighter than the open ocean itself.
        body_v_vals = vv[y + ys, x + xs]
        body_g_vals = g[y + ys, x + xs]
        body_v_med = float(np.median(body_v_vals))
        if body_v_med > ocean_v_med + 25.0:
            continue
        shore_d = float(dist_from_shore[int(round(cy)), int(round(cx))])
        if shore_d < 18.0 and med_dh < 4.2:
            continue
        pad_r = max(28, int(max(bw, bh) * 0.55) + 14)
        rxs = np.clip(np.round(cx + pad_r * ring_cos).astype(int), 0, w - 1)
        rys = np.clip(np.round(cy + pad_r * ring_sin).astype(int), 0, h - 1)
        oc_ring = ocean[rys, rxs] > 0
        if float(np.mean(oc_ring)) < 0.50:
            continue
        # True 2D dark-island check against the 360-deg surrounding ocean ring: rejects
        # 1D bright-shallow-to-dark-deep reef drop-off steps and diffuse dark wave troughs
        # where the seaward side of the ring is just as dark or bluer than the candidate.
        ring_v_p25 = float(np.percentile(vv[rys[oc_ring], rxs[oc_ring]], 25))
        ring_g_p25 = float(np.percentile(g[rys[oc_ring], rxs[oc_ring]], 25))
        ring_h_p75 = float(np.percentile(hh[rys[oc_ring], rxs[oc_ring]], 75))
        body_v_dark = float(np.percentile(body_v_vals, 15))
        body_g_dark = float(np.percentile(body_g_vals, 15))
        body_h_med = float(np.median(hh[y + ys, x + xs]))
        if (
            (ring_v_p25 - body_v_med) < 3.5 * s_pri
            or (ring_v_p25 - body_v_dark) < 7.5 * s_pri
            or (ring_g_p25 - body_g_dark) < 6.0 * s_pri
            or (body_h_med - ring_h_p75) < -0.5
        ):
            continue
        # Reject bright-pocket "dark" cavities sandwiched between glowing cyan surf ribbons:
        # a surf trough only appears darker relative to blinding adjacent surf foam (V~160..210),
        # while its own luminance stays at or above calm open ocean (or washed out in saturation),
        # whereas genuine submerged dark fish shadows remain darker than the open ocean itself.
        if has_glow_surf:
            near_glow, glow_dirs = _glow_surf_enclosure(cx, cy, int(x), int(y), int(bw), int(bh))
            if near_glow >= 0.025 and glow_dirs >= 4:
                if body_v_med >= ocean_v_med + 2.0 or (
                    body_v_med >= ocean_v_med - 4.0 and float(np.median(ss[y + ys, x + xs])) < 216.0
                ):
                    continue
        dist = float(np.hypot(cx - px0, cy - py0))
        candidates.append(
            FishShadow(
                cx=cx,
                cy=cy,
                area_px=raw_px,
                peak_contrast=peak_dg,
                box=(int(x), int(y), int(bw), int(bh)),
                dist_to_player=dist,
                source="primary",
            )
        )

    # Secondary branch A: neutral-hue / daytime dark aquatic silhouettes surrounded 360deg
    # by brighter open ocean (including morning/shallow tropical-teal beaches where fish
    # retain the water's turquoise hue while dropping sharply in luminance).
    # Requiring the 25th percentile of the 24-point surrounding ocean ring to remain clearly
    # brighter than the fish body separates real fish islands from wave troughs & shore edges.
    v_rel_drop = v_drop / np.maximum(bg_v, 1.0)
    search_day = (dist_from_shore >= 12.0) & (dist_from_sand >= 46.0) & (hud == 0)
    search_day[:105, :] = False
    if max_y < h:
        search_day[max_y:, :] = False
    dn_h_min = max(78.0, ocean_h_med - 5.0) if is_tropical_teal else 85.0
    dn_bg_min = min(2.0, ocean_bg_med - 14.0) if is_tropical_teal else 2.0
    day_px = (
        search_day
        & (v_drop >= 16.0 * dark_scale * s_day)
        & (v_rel_drop >= 0.15 * s_day)
        & (g_drop >= 10.0 * dark_scale * s_day)
        & (g_rel_drop >= 0.14 * s_day)
        & (hh >= dn_h_min)
        & (hh <= 130.0)
        & (bg_diff >= dn_bg_min)
        & (r_ratio <= 0.48)
    ).astype(np.uint8) * 255
    day_px = cv2.morphologyEx(
        day_px, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    )
    if int(np.count_nonzero(day_px)) >= 95:
        day_grouped = cv2.dilate(
            day_px, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19))
        )
        d_num, d_labels, d_stats, _ = cv2.connectedComponentsWithStats(day_grouped)
        for lbl in range(1, d_num):
            x, y, bw, bh, _ = d_stats[lbl]
            if max(bw, bh) > 220:
                continue
            sub_lbl = d_labels[y : y + bh, x : x + bw] == lbl
            sub_raw = (day_px[y : y + bh, x : x + bw] > 0) & sub_lbl
            raw_px = int(np.sum(sub_raw))
            if raw_px < 95 or raw_px > 5000:
                continue
            if _is_shore_attached_shadow(int(x), int(y), int(bw), int(bh), sub_raw):
                continue
            ys, xs = np.nonzero(sub_raw)
            cx = x + float(np.mean(xs))
            cy = y + float(np.mean(ys))
            body_v = float(np.median(vv[y + ys, x + xs]))
            body_g = float(np.median(g[y + ys, x + xs]))
            pad_r = max(28, int(max(bw, bh) * 0.55) + 14)
            rxs = np.clip(np.round(cx + pad_r * ring_cos).astype(int), 0, w - 1)
            rys = np.clip(np.round(cy + pad_r * ring_sin).astype(int), 0, h - 1)
            if float(np.mean(ocean[rys, rxs] > 0)) < 0.65:
                continue
            # Reject shoreline boulders and surf-edge dark pockets enclosed by bright cyan surf.
            if has_glow_surf:
                near_glow_d, glow_dirs_d = _glow_surf_enclosure(
                    cx, cy, int(x), int(y), int(bw), int(bh)
                )
                if near_glow_d >= 0.03 and glow_dirs_d >= 4:
                    continue
            ring_v_p25 = float(np.percentile(vv[rys, rxs], 25))
            ring_g_p25 = float(np.percentile(g[rys, rxs], 25))
            dv25 = ring_v_p25 - body_v
            dg25 = ring_g_p25 - body_g
            min_dg25 = min(20.0 * dark_scale, max(8.0, 0.17 * ring_g_p25)) * s_day
            if (
                dv25 < 22.0 * dark_scale * s_day
                or dg25 < min_dg25
                or (dv25 / max(ring_v_p25, 1.0)) < 0.19 * s_day
                or (dg25 / max(ring_g_p25, 1.0)) < 0.17 * s_day
            ):
                continue
            if any(float(np.hypot(existing.cx - cx, existing.cy - cy)) <= 45.0 for existing in candidates):
                continue
            dist = float(np.hypot(cx - px0, cy - py0))
            candidates.append(
                FishShadow(
                    cx=cx,
                    cy=cy,
                    area_px=raw_px,
                    peak_contrast=dv25,
                    box=(int(x), int(y), int(bw), int(bh)),
                    dist_to_player=dist,
                    source="day_neutral",
                )
            )

    # Secondary branch B: gold-rimmed high-quality fish silhouettes inside cool deep ocean.
    # Open ocean has B > G >> R (r - b << 0), while an emissive golden rim blended over cool
    # cyan-blue water produces a yellow/chartreuse-gold outline (H in [24, 60], S in [42, 98]
    # median, G >= R) rather than desaturated white sun-glint ripples (S ~ 26..33), red-orange
    # bobber floats (H ~ 13..20, R >> G), or hyper-saturated opaque UI waypoint/buff icons
    # (S > 105, R > G).
    search_gold = (dist_from_shore >= 10.0) & (dist_from_sand >= 50.0) & (hud == 0)
    search_gold[:105, :] = False
    if max_y < h:
        search_gold[max_y:, :] = False
    # Exclude the player's own body and floating yellow overhead nameplate/title directly
    # above player_xy (default (640, 420); nameplate sits around y ~ 285..310) when wading
    # into shallow underwater seagrass surrounded by ocean_mask.
    px_i, py_i = int(round(px0)), int(round(py0))
    search_gold[
        max(0, py_i - 145) : min(h, py_i + 45),
        max(0, px_i - 48) : min(w, px_i + 48),
    ] = False
    rb_diff = r - b
    gb_diff = g - b
    gold_px = (
        search_gold
        & (
            (
                (hh >= 24.0)
                & (hh <= 60.0)
                & (ss >= 34.0)
                & (vv >= np.maximum(bg_v + 24.0 * s_gold, 115.0))
                & (rb_diff >= 4.0 * s_gold)
                & (gb_diff >= 18.0 * s_gold)
            )
            | (
                (hh >= 45.0)
                & (hh <= 67.0)
                & (ss >= 32.0)
                & (vv >= np.maximum(bg_v + 65.0 * s_gold, 200.0))
                & (rb_diff >= 1.5 * s_gold)
                & (gb_diff >= 28.0 * s_gold)
            )
        )
    ).astype(np.uint8) * 255

    if int(np.count_nonzero(gold_px)) >= 12:
        gold_grouped = cv2.dilate(
            gold_px, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19))
        )
        g_num, g_labels, g_stats, _ = cv2.connectedComponentsWithStats(gold_grouped)
        for lbl in range(1, g_num):
            x, y, bw, bh, _ = g_stats[lbl]
            if max(bw, bh) > 210:
                continue
            sub_lbl = g_labels[y : y + bh, x : x + bw] == lbl
            sub_raw = (gold_px[y : y + bh, x : x + bw] > 0) & sub_lbl
            raw_px = int(np.sum(sub_raw))
            if raw_px < 12 or raw_px > 4500:
                continue
            ys, xs = np.nonzero(sub_raw)
            cx = x + float(np.mean(xs))
            cy = y + float(np.mean(ys))
            # Player nameplates & shore-edge sparkles sit within ~35px of non-ocean shore/avatar.
            if float(dist_from_shore[int(round(cy)), int(round(cx))]) < 38.0:
                continue
            med_s = float(np.median(ss[y + ys, x + xs]))
            p90_s = float(np.percentile(ss[y + ys, x + xs], 90))
            if med_s < 35.0 or med_s > 98.0 or p90_s < 46.0:
                continue
            peak_gold = float(np.percentile(rb_diff[y + ys, x + xs], 90))
            peak_gb = float(np.percentile(gb_diff[y + ys, x + xs], 90))
            peak_v = float(np.percentile(vv[y + ys, x + xs], 90))
            ok_classic = peak_gold >= 6.0 * s_gold and peak_gb >= 40.0 * s_gold
            ok_bright_chartreuse = peak_v >= 210.0 and peak_gold >= 2.5 * s_gold and peak_gb >= 32.0 * s_gold
            if not (ok_classic or ok_bright_chartreuse) or peak_gb < peak_gold - 6.0:
                continue
            raw_span = max(int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1))
            if raw_px <= 280 and raw_span <= 38 and _has_nearby_bullseye_beacon(hh, ss, vv, cx, cy):
                continue
            pad_r = max(30, int(max(bw, bh) * 0.58) + 14)
            rxs = np.clip(np.round(cx + pad_r * ring_cos).astype(int), 0, w - 1)
            rys = np.clip(np.round(cy + pad_r * ring_sin).astype(int), 0, h - 1)
            if float(np.mean(ocean[rys, rxs] > 0)) < 0.85:
                continue
            # Ensure the surrounding ring is genuinely cool blue/cyan water, not warm sunset shore/sand.
            if float(np.median(rb_diff[rys, rxs])) > -18.0:
                continue

            # Merge with an overlapping dark-body fish shadow if both interior and gold rim matched.
            merged = False
            for idx, existing in enumerate(candidates):
                if float(np.hypot(existing.cx - cx, existing.cy - cy)) <= 55.0:
                    ex0, ey0, ebw, ebh = existing.box
                    nx0 = min(ex0, int(x))
                    ny0 = min(ey0, int(y))
                    nx1 = max(ex0 + ebw, int(x + bw))
                    ny1 = max(ey0 + ebh, int(y + bh))
                    candidates[idx] = FishShadow(
                        cx=existing.cx,
                        cy=existing.cy,
                        area_px=existing.area_px + raw_px,
                        peak_contrast=max(existing.peak_contrast, peak_gold),
                        box=(nx0, ny0, nx1 - nx0, ny1 - ny0),
                        dist_to_player=existing.dist_to_player,
                        is_gold=True,
                        source=existing.source,
                    )
                    merged = True
                    break
            if not merged:
                if raw_px < 40:
                    continue
                dist = float(np.hypot(cx - px0, cy - py0))
                candidates.append(
                    FishShadow(
                        cx=cx,
                        cy=cy,
                        area_px=raw_px,
                        peak_contrast=peak_gold,
                        box=(int(x), int(y), int(bw), int(bh)),
                        dist_to_player=dist,
                        is_gold=True,
                        source="gold",
                    )
                )

    # Secondary branch C: dusk/sunset cool-chroma & plum-contrast fish silhouettes in warm-reflected water.
    # Under dusk/sunset lighting, red/magenta sky reflection mutes the ocean surface
    # (ocean R/B >= 0.48, S ~ 30..95), while underwater fish silhouettes suppress sky glare
    # and stand out as noticeably more saturated, cooler steel-blue islands (`S - bg_S`,
    # `(B - R) - bg_(B - R)`) or darkened cool-contrast shapes against crimson-plum water.
    if ocean_r_med >= 0.48 and int(np.count_nonzero(ocean_px)) >= 15000:
        br = b - r
        w_dusk = (ocean_px & (vv >= 30.0) & (vv <= 125.0)).astype(np.float32)
        if int(np.count_nonzero(w_dusk)) < 2000:
            w_dusk = ocean_px.astype(np.float32)
        bg_s_d = _masked_local_mean(ss, w_dusk, sigma=30.0)
        bg_br_d = _masked_local_mean(br, w_dusk, sigma=30.0)
        s_boost = ss - bg_s_d
        br_boost = br - bg_br_d
        dusk_v_cap = max(105.0, min(160.0, ocean_v_med + 12.0))

        search_dusk = (dist_from_shore >= 10.0) & (hud == 0)
        search_dusk[:95, :] = False
        if max_y < h:
            search_dusk[max_y:, :] = False
        dusk_cool_px = (
            search_dusk
            & (hh >= 97.0)
            & (hh <= 118.0)
            & (ss >= 58.0)
            & (vv >= 40.0)
            & (vv <= dusk_v_cap)
            & (s_boost >= 16.0 * s_dusk)
            & (br_boost >= 7.0 * s_dusk)
            & ((b - g) >= 11.0)
        )
        dusk_dark_px = (
            search_dusk
            & (ocean_r_med >= 0.68)
            & (v_drop >= 10.0 * s_dusk)
            & ((br_boost >= 10.0 * s_dusk) | (v_drop >= 16.0 * s_dusk))
            & (vv >= 30.0)
            & (vv <= 95.0)
            & ((r - b) <= 18.0)
        )
        dusk_px = (dusk_cool_px | dusk_dark_px).astype(np.uint8) * 255
        dusk_px = cv2.morphologyEx(
            dusk_px, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        )
        if int(np.count_nonzero(dusk_px)) >= 75:
            dusk_grouped = cv2.dilate(
                dusk_px, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19))
            )
            dk_num, dk_labels, dk_stats, _ = cv2.connectedComponentsWithStats(dusk_grouped)
            for lbl in range(1, dk_num):
                x, y, bw, bh, _ = dk_stats[lbl]
                if max(bw, bh) > 200:
                    continue
                sub_raw = (dusk_px[y : y + bh, x : x + bw] > 0) & (
                    dk_labels[y : y + bh, x : x + bw] == lbl
                )
                raw_px = int(np.sum(sub_raw))
                if raw_px < 75 or raw_px > 4500:
                    continue
                ys, xs = np.nonzero(sub_raw)
                cx = x + float(np.mean(xs))
                cy = y + float(np.mean(ys))
                peak_s = float(np.percentile(s_boost[y + ys, x + xs], 90))
                peak_br = float(np.percentile(br_boost[y + ys, x + xs], 90))
                peak_dv = float(np.percentile(v_drop[y + ys, x + xs], 90))
                if not (
                    (peak_s >= 24.0 * s_dusk and peak_br >= 10.0 * s_dusk)
                    or (ocean_r_med >= 0.90 and peak_br >= 14.0 * s_dusk and peak_dv >= 12.0 * s_dusk)
                    or (ocean_r_med >= 0.68 and peak_dv >= 18.0 * s_dusk)
                ):
                    continue
                pad_r = max(28, int(max(bw, bh) * 0.55) + 14)
                rxs = np.clip(np.round(cx + pad_r * ring_cos).astype(int), 0, w - 1)
                rys = np.clip(np.round(cy + pad_r * ring_sin).astype(int), 0, h - 1)
                oc_ring_mask = ocean[rys, rxs] > 0
                if float(np.mean(oc_ring_mask)) < 0.70:
                    continue
                body_s = float(np.median(ss[y + ys, x + xs]))
                body_br = float(np.median(br[y + ys, x + xs]))
                body_v = float(np.median(vv[y + ys, x + xs]))
                ring_s_p75 = float(np.percentile(ss[rys[oc_ring_mask], rxs[oc_ring_mask]], 75))
                ring_br_p75 = float(np.percentile(br[rys[oc_ring_mask], rxs[oc_ring_mask]], 75))
                ring_v_p25 = float(np.percentile(vv[rys[oc_ring_mask], rxs[oc_ring_mask]], 25))
                ok_cool = (body_s - ring_s_p75) >= 14.0 * s_dusk and (body_br - ring_br_p75) >= 6.0 * s_dusk
                ok_plum = (
                    ocean_r_med >= 0.90
                    and (body_br - ring_br_p75) >= 10.0 * s_dusk
                    and (ring_v_p25 - body_v) >= 8.0 * s_dusk
                )
                ok_slate_dark = ocean_r_med >= 0.68 and (
                    ((ring_v_p25 - body_v) >= 15.0 * s_dusk and (body_br - ring_br_p75) >= 2.0)
                    or (ring_v_p25 - body_v) >= 20.0 * s_dusk
                )
                if not (ok_cool or ok_plum or ok_slate_dark):
                    continue
                if any(float(np.hypot(existing.cx - cx, existing.cy - cy)) <= 45.0 for existing in candidates):
                    continue
                dist = float(np.hypot(cx - px0, cy - py0))
                candidates.append(
                    FishShadow(
                        cx=cx,
                        cy=cy,
                        area_px=raw_px,
                        peak_contrast=max(peak_s, peak_br),
                        box=(int(x), int(y), int(bw), int(bh)),
                        dist_to_player=dist,
                        source="dusk_chroma",
                    )
                )

    # Secondary branch D: dark blue-hour / night bright-rim fish & fish schools.
    # In deep dark night or blue-hour ocean (ocean_v_med <= 88, ocean R/B < 0.72), underwater
    # fish lose dark-shadow contrast and instead appear via a crisp pale-cyan/blue Fresnel rim
    # (+6..+42 V above local dark water). Underwater Fresnel rims stay neutral or slightly
    # cyan-shifted (`H - bg_H <= +1.0`) with sharp silhouette gradients (`Sobel grad p90 >= 26`),
    # cleanly separating real fish from purple-indigo moonlight surf foam (`H - bg_H >= +1.8`)
    # and smooth rolling wave swells (`grad p90 < 22`).
    if ocean_v_med <= 88.0 and ocean_r_med < 0.72 and int(np.count_nonzero(ocean_px)) >= 15000:
        if int(np.count_nonzero(w_f)) < int(np.count_nonzero(ocean_px)) // 2:
            w_rim = ocean_px.astype(np.float32)
            bg_v_rim, bg_b_rim, bg_h_rim = _masked_local_means((vv, b, hh), w_rim, sigma=30.0)
        else:
            bg_v_rim = bg_v
            bg_b_rim = _masked_local_mean(b, w_f, sigma=30.0)
            bg_h_rim = bg_h
        v_boost = vv - bg_v_rim
        b_boost = b - bg_b_rim
        h_shift_rim = hh - bg_h_rim
        gx = cv2.Sobel(vv, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(vv, cv2.CV_32F, 0, 1, ksize=3)
        v_grad = np.hypot(gx, gy)
        rim_r_cap = max(0.48, ocean_r_med + 0.08)
        search_rim = (dist_from_shore >= 20.0) & (dist_from_sand >= 46.0) & (hud == 0)
        search_rim[:95, :] = False
        if max_y < h:
            search_rim[max_y:, :] = False
        rim_px = (
            search_rim
            & (v_boost >= 6.0 * s_rim)
            & (b_boost >= 6.0 * s_rim)
            & (v_boost <= 42.0)
            & (vv <= 124.0)
            & (h_shift_rim <= 1.2)
            & (h_shift_rim >= -4.5)
            & (hh >= 95.0)
            & (hh <= 112.0)
            & (ss >= 95.0)
            & (ss <= 215.0)
            & ((b - g) >= 8.0)
            & (r_ratio <= rim_r_cap)
        ).astype(np.uint8) * 255
        rim_px = cv2.morphologyEx(
            rim_px, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        )
        if int(np.count_nonzero(rim_px)) >= 45:
            rim_grouped = cv2.dilate(
                rim_px, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (17, 17))
            )
            rm_num, rm_labels, rm_stats, _ = cv2.connectedComponentsWithStats(rim_grouped)
            for lbl in range(1, rm_num):
                x, y, bw, bh, _ = rm_stats[lbl]
                if max(bw, bh) > 190:
                    continue
                sub_raw = (rim_px[y : y + bh, x : x + bw] > 0) & (
                    rm_labels[y : y + bh, x : x + bw] == lbl
                )
                raw_px = int(np.sum(sub_raw))
                if raw_px < 45 or raw_px > 3800:
                    continue
                ys, xs = np.nonzero(sub_raw)
                span_x = float(xs.max() - xs.min() + 1)
                span_y = float(ys.max() - ys.min() + 1)
                aspect = max(span_x, span_y) / max(min(span_x, span_y), 1.0)
                if aspect > 4.0:
                    continue
                cx = x + float(np.mean(xs))
                cy = y + float(np.mean(ys))
                if cx < 40.0 or cx > w - 40.0:
                    continue
                peak_dv = float(np.percentile(v_boost[y + ys, x + xs], 90))
                peak_db = float(np.percentile(b_boost[y + ys, x + xs], 90))
                if peak_dv < 10.0 * s_rim or peak_db < 10.0 * s_rim:
                    continue
                # Keep gradient floor strictly above smooth wave swells (< 22) even when loosened;
                # sparse thin wave-ripple streaks (< 6% fill inside the dilated box) also lack the
                # crisp Fresnel silhouette edge (>= 56) of a thin-rim underwater fish.
                grad_p90 = float(np.percentile(v_grad[y + ys, x + xs], 90))
                if grad_p90 < 26.0 * max(0.86, s_rim):
                    continue
                if (raw_px / max(float(bw * bh), 1.0)) < 0.06 and grad_p90 < 56.0:
                    continue
                # Underwater fish Fresnel rims shift cyan/neutral (H - bg_H <= +0.05), whereas
                # moonlight-lit surface wave lace & swells reflect indigo sky (H - bg_H >= +0.07).
                if float(np.median(h_shift_rim[y + ys, x + xs])) > 0.05:
                    continue
                if float(np.median(ss[y + ys, x + xs])) < 105.0:
                    continue
                # Reject smooth diffuse swells and tiny bobber/ripple specks on brighter moonlit
                # night water (ocean_v_med >= 70) that lack the area, deep-indigo hue, and crisp
                # high-pass rim contrast of an underwater fish silhouette.
                if ocean_v_med >= 70.0:
                    if ocean_v_med > 72.0 and raw_px < 110:
                        continue
                    sub_vg_box = v_grad[y : y + bh, x : x + bw]
                    if float(np.percentile(sub_vg_box, 95)) < 35.0 * s_rim:
                        continue
                    py0_b, py1_b = max(0, y - 8), min(h, y + bh + 8)
                    px0_b, px1_b = max(0, x - 8), min(w, x + bw + 8)
                    v_blur = cv2.GaussianBlur(vv[py0_b:py1_b, px0_b:px1_b], (0, 0), 3.0)
                    v_hp = vv[y : y + bh, x : x + bw] - v_blur[y - py0_b : y - py0_b + bh, x - px0_b : x - px0_b + bw]
                    if float(np.percentile(v_hp, 98)) < 7.0 * s_rim:
                        continue
                pad_r = max(28, int(max(bw, bh) * 0.55) + 14)
                rxs = np.clip(np.round(cx + pad_r * ring_cos).astype(int), 0, w - 1)
                rys = np.clip(np.round(cy + pad_r * ring_sin).astype(int), 0, h - 1)
                oc_ring_mask = ocean[rys, rxs] > 0
                if float(np.mean(oc_ring_mask)) < 0.80:
                    continue
                ring_v = vv[rys[oc_ring_mask], rxs[oc_ring_mask]]
                ring_v_p75 = float(np.percentile(ring_v, 75))
                body_v_p90 = float(np.percentile(vv[y + ys, x + xs], 90))
                body_v_p50 = float(np.percentile(vv[y + ys, x + xs], 50))
                if ring_v_p75 > ocean_v_med + 16.0:
                    continue
                if (body_v_p90 - ring_v_p75) < 8.5 * s_rim or (body_v_p50 - float(np.median(ring_v))) < 4.5 * s_rim:
                    continue
                if any(float(np.hypot(existing.cx - cx, existing.cy - cy)) <= 45.0 for existing in candidates):
                    continue
                dist = float(np.hypot(cx - px0, cy - py0))
                candidates.append(
                    FishShadow(
                        cx=cx,
                        cy=cy,
                        area_px=raw_px,
                        peak_contrast=peak_dv,
                        box=(int(x), int(y), int(bw), int(bh)),
                        dist_to_player=dist,
                        source="night_rim",
                    )
                )

    # Prefer closer, well-positioned targets within castable range.
    candidates.sort(key=lambda c: c.dist_to_player - min(c.area_px, 1800) * 0.04)
    return candidates


@timed_fn("recognition")
def coastal_scene_motion(
    prev: Frame | None,
    curr: Frame,
    *,
    ocean_side: str | None,
    ocean_mask: Frame | None,
) -> float:
    """Measure static-shore scrolling speed in top-down view (immune to surf caustics).

    Restricts sampling to the inland/shore half opposite `ocean_side` and filters to dry/solid
    scenery (`S <= 95`: sand, wooden piers, boulders, grass, coral tips) so shimmering shallow
    water and breaking surf waves beside a pier corner never mask a genuine movement stall.
    Falls back to Hann-windowed phase correlation on pure underwater shoals.
    """
    if prev is None or prev.shape != curr.shape:
        return 99.0

    if ocean_side == "left":
        p_roi = prev[130:580, 700:1180]
        c_roi = curr[130:580, 700:1180]
    elif ocean_side == "right":
        p_roi = prev[130:580, 100:580]
        c_roi = curr[130:580, 100:580]
    else:
        p_roi = prev[130:580, 180:1100]
        c_roi = curr[130:580, 180:1100]

    hsv = cv2.cvtColor(c_roi, cv2.COLOR_BGR2HSV)
    # Widened V range covers dark midnight boulders/piers through bright sunlit dry sand
    # while still rejecting all blue/green water and breaking surf foam.
    solid = (hsv[:, :, 1] <= 105) & (hsv[:, :, 2] >= 20) & (hsv[:, :, 2] <= 238)
    if ocean_side is None:
        solid[200:380, 380:540] = False

    diff = cv2.absdiff(p_roi, c_roi).mean(axis=2)
    if int(np.count_nonzero(solid)) >= 3000:
        return float(np.mean(diff[solid]))

    # Pure underwater coral flat fallback: coherent translation via phase correlation.
    pg = cv2.cvtColor(p_roi, cv2.COLOR_BGR2GRAY).astype(np.float32)
    cg = cv2.cvtColor(c_roi, cv2.COLOR_BGR2GRAY).astype(np.float32)
    hann = cv2.createHanningWindow((pg.shape[1], pg.shape[0]), cv2.CV_32F)
    (sx, sy), resp = cv2.phaseCorrelate(pg, cg, hann)
    shift_mag = float(math.hypot(sx, sy))
    if resp >= 0.22 and shift_mag <= 2.5:
        return 0.0
    ocean = segment_open_ocean(curr) if ocean_mask is None else ocean_mask
    if ocean_side == "left":
        o_roi = ocean[130:580, 700:1180]
    elif ocean_side == "right":
        o_roi = ocean[130:580, 100:580]
    else:
        o_roi = ocean[130:580, 180:1100]
    non_ocean = o_roi == 0
    if int(np.count_nonzero(non_ocean)) >= 3000:
        return float(np.mean(diff[non_ocean]))
    return float(np.mean(diff))


def extract_shore_features(
    frame: Frame,
    *,
    ocean_mask: Frame,
) -> ShoreFeatures:
    """Extract spatially bucketed ORB landmarks from static shore scenery.

    Masks HUD, dilated ocean + nearshore surf foam, and player/shadow, then caps
    keypoints to at most 3 strongest responses per 32x32 cell (640x360) so a single
    high-contrast floating quest beacon / NPC badge cannot dominate RANSAC odometry
    on smooth beaches.
    """
    small = cv2.resize(frame, (640, 360), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    ocean_s = cv2.resize(ocean_mask, (640, 360), interpolation=cv2.INTER_NEAREST)
    if np.any(ocean_s > 0):
        ocean_s = cv2.dilate(
            ocean_s,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25)),
        )
    hud_s = cv2.resize(
        build_hud_mask(frame.shape[0], frame.shape[1]),
        (640, 360),
        interpolation=cv2.INTER_NEAREST,
    )
    mask = np.full((360, 640), 255, dtype=np.uint8)
    mask[ocean_s > 0] = 0
    mask[hud_s > 0] = 0
    # Generous exclusion margins for top/bottom HUD, left quest memo, right Tab icon, and player+shadow.
    mask[:65, :] = 0
    mask[300:, :] = 0
    mask[:165, :185] = 0
    mask[235:, 555:] = 0
    cv2.circle(mask, (320, 205), 75, (0,), -1)
    kps, desc = _SHORE_ORB.detectAndCompute(gray, mask)
    if not kps or desc is None:
        return ShoreFeatures(keypoints=(), descriptors=None)
    buckets: dict[tuple[int, int], list[tuple[float, int]]] = {}
    for idx, kp in enumerate(kps):
        cell = (int(kp.pt[0] // 32), int(kp.pt[1] // 32))
        buckets.setdefault(cell, []).append((float(kp.response), idx))
    keep: list[int] = []
    for items in buckets.values():
        items.sort(key=lambda item: item[0], reverse=True)
        keep.extend(idx for _, idx in items[:3])
    keep.sort()
    kps_kept = tuple(kps[i] for i in keep)
    desc_kept = np.ascontiguousarray(desc[keep]) if keep else None
    return ShoreFeatures(keypoints=kps_kept, descriptors=desc_kept)


def match_shore_progress(
    old: ShoreFeatures,
    curr: ShoreFeatures,
) -> tuple[bool, int, float, float, float]:
    """Estimate rigid 2D shore displacement at player feet between an older keyframe and `curr`.

    Uses ORB + RANSAC 4-DOF similarity (`estimateAffinePartial2D`), making it invariant to
    camera yaw rotation and wide lateral sliding (`+-450 px`) along diagonal boulders/cliffs
    while accurately measuring true forward walking progress (`dy_1280 > 0`) on textured shores.
    Requires spatially distributed inliers (`>= 4` distinct 48x48 cells and `>= 120 px` span
    in 640x360) so single floating HUD/quest markers cannot spoof stationary ground.

    Returns `(matched, inliers, dy_1280, dx_1280, angle_deg)`.
    """
    if (
        old.descriptors is None
        or curr.descriptors is None
        or len(old.keypoints) < 12
        or len(curr.keypoints) < 12
    ):
        return (False, 0, 0.0, 0.0, 0.0)
    raw_matches = _SHORE_BF.knnMatch(old.descriptors, curr.descriptors, k=2)
    good = [m[0] for m in raw_matches if len(m) == 2 and m[0].distance < 0.78 * m[1].distance]
    if len(good) < 10:
        return (False, 0, 0.0, 0.0, 0.0)
    pts1 = np.asarray([old.keypoints[m.queryIdx].pt for m in good], dtype=np.float32).reshape(-1, 1, 2)
    pts2 = np.asarray([curr.keypoints[m.trainIdx].pt for m in good], dtype=np.float32).reshape(-1, 1, 2)
    M, inliers = cv2.estimateAffinePartial2D(
        pts1,
        pts2,
        method=cv2.RANSAC,
        ransacReprojThreshold=4.0,
        maxIters=500,
    )
    if M is None or inliers is None:
        return (False, 0, 0.0, 0.0, 0.0)
    in_mask = inliers.ravel() > 0
    n_in = int(np.sum(in_mask))
    scale = float(np.hypot(M[0, 0], M[0, 1]))
    angle_deg = float(np.degrees(np.arctan2(M[1, 0], M[0, 0])))
    if n_in < 14 or not (0.85 <= scale <= 1.18):
        return (False, n_in, 0.0, 0.0, angle_deg)
    in_pts = pts1[in_mask].reshape(-1, 2)
    n_cells = len({(int(x // 48), int(y // 48)) for x, y in in_pts})
    span_px = math.hypot(
        float(in_pts[:, 0].max() - in_pts[:, 0].min()),
        float(in_pts[:, 1].max() - in_pts[:, 1].min()),
    )
    if n_cells < 4 or span_px < 120.0:
        return (False, n_in, 0.0, 0.0, angle_deg)
    # Measure ground displacement directly under the player's feet (640, 420) -> (320, 210) in 640x360.
    px2 = float(M[0, 0] * 320.0 + M[0, 1] * 210.0 + M[0, 2])
    py2 = float(M[1, 0] * 320.0 + M[1, 1] * 210.0 + M[1, 2])
    dx_1280 = (px2 - 320.0) * 2.0
    dy_1280 = (py2 - 210.0) * 2.0
    return (True, n_in, dy_1280, dx_1280, angle_deg)


class CoastalVision:
    """Stateful template-backed detector for coastal cast reticles and coastline cues."""

    def __init__(self, image_root: Path = RESOURCE / "image" / "fishing"):
        self._image_root = image_root
        self._bobber_templates: list[tuple[str, float, Frame]] = []
        self._bobber_templates_half: list[tuple[str, float, Frame]] = []
        self._last_bobber_scale: float | None = None
        self._load_templates()

    def _load_gray(self, filename: str) -> Frame | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
        if raw is None or raw.ndim != 2:
            return None
        return np.ascontiguousarray(raw)

    def _load_templates(self, vertical_scale: float = 1.0) -> None:
        self._template_vertical_scale = vertical_scale
        self._last_bobber_scale = None
        self._bobber_templates.clear()
        self._bobber_templates_half.clear()
        for name, filename in (
            ("miss", "cast_bobber_miss.png"),
            ("hit", "cast_bobber_hit.png"),
        ):
            base = self._load_gray(filename)
            if base is None:
                continue
            th, tw = base.shape[:2]
            for scale in _BOBBER_SCALES:
                sw = max(8, int(round(tw * scale)))
                sh = max(8, int(round(th * scale * vertical_scale)))
                if (sw, sh) == (tw, th):
                    scaled = base
                else:
                    interp = cv2.INTER_AREA if sw <= tw and sh <= th else cv2.INTER_CUBIC
                    scaled = cv2.resize(base, (sw, sh), interpolation=interp)
                scaled_c = np.ascontiguousarray(scaled)
                self._bobber_templates.append((name, scale, scaled_c))
                hw = max(5, int(round(sw * 0.5)))
                hh = max(5, int(round(sh * 0.5)))
                half = cv2.resize(scaled_c, (hw, hh), interpolation=cv2.INTER_AREA)
                self._bobber_templates_half.append((name, scale, np.ascontiguousarray(half)))

    @property
    def reticle_ready(self) -> bool:
        return bool(self._bobber_templates)

    def _match_bobber_in_crop(
        self,
        hp_crop: Frame,
        ox: int,
        oy: int,
        best: tuple[float, float, int, int] | None = None,
        *,
        fast_scale: float | None = None,
    ) -> tuple[float, float, int, int] | None:
        ch, cw = hp_crop.shape[:2]
        templates = self._bobber_templates
        if fast_scale is not None:
            # Try templates near the last matched scale first and early-exit on a crisp match.
            near = [t for t in templates if abs(t[1] - fast_scale) <= 0.14]
            rest = [t for t in templates if abs(t[1] - fast_scale) > 0.14]
            for _, scale, tpl in near:
                th, tw = tpl.shape[:2]
                if ch < th or cw < tw:
                    continue
                res = cv2.matchTemplate(hp_crop, tpl, cv2.TM_CCOEFF_NORMED)
                _, mv, _, ml = cv2.minMaxLoc(res)
                score = float(mv)
                if best is None or score > best[0]:
                    best = (score, scale, ox + int(ml[0]) + tw // 2, oy + int(ml[1]) + th // 2)
            if best is not None and best[0] >= max(_BOBBER_MATCH_THRESHOLD + 0.12, 0.72):
                return best
            templates = rest
        for _, scale, tpl in templates:
            th, tw = tpl.shape[:2]
            if ch < th or cw < tw:
                continue
            res = cv2.matchTemplate(hp_crop, tpl, cv2.TM_CCOEFF_NORMED)
            _, mv, _, ml = cv2.minMaxLoc(res)
            score = float(mv)
            if best is None or score > best[0]:
                best = (score, scale, ox + int(ml[0]) + tw // 2, oy + int(ml[1]) + th // 2)
        return best

    def _classify_bobber_ring(
        self,
        hsv_roi: Frame,
        ox: int,
        oy: int,
        score: float,
        scale: float,
        cx: int,
        cy: int,
    ) -> CastReticle | None:
        rh, rw = hsv_roi.shape[:2]
        lx = cx - ox
        ly = cy - oy
        vertical_scale = self._template_vertical_scale
        y_offset = int(round(8.0 * scale * vertical_scale))
        ry_center_l = ly + y_offset
        v = hsv_roi[:, :, 2].astype(np.float32)
        s = hsv_roi[:, :, 1].astype(np.float32)
        ring_map = np.clip(v - 0.35 * s, 0.0, 255.0)
        best_ring: dict[str, float | int] | None = None
        rx_lo = max(36, int(round(48.0 * scale)))
        rx_hi = min(92, int(round(72.0 * scale)))
        dr_vec = np.array([-2.0, -1.0, 0.0, 1.0, 2.0], dtype=np.float32)[:, None]
        cos_row = _ELLIPSE_COS[None, :]
        sin_row = _ELLIPSE_SIN[None, :]
        for rx in range(rx_lo, rx_hi, 2):
            x2 = np.clip(np.round(lx + (rx + dr_vec) * cos_row).astype(np.intp), 0, rw - 1)
            xi = np.clip(np.round(lx + rx * 0.72 * _ELLIPSE_COS).astype(np.intp), 0, rw - 1)
            for base_aspect in (0.48, 0.56, 0.64, 0.72, 0.80):
                aspect = base_aspect * vertical_scale
                ry = rx * aspect
                y2 = np.clip(
                    np.round(ry_center_l + (ry + dr_vec * aspect) * sin_row).astype(np.intp),
                    0,
                    rh - 1,
                )
                vals = ring_map[y2, x2].max(axis=0)
                yi = np.clip(np.round(ry_center_l + ry * 0.72 * _ELLIPSE_SIN).astype(np.intp), 0, rh - 1)
                contrast = vals - ring_map[yi, xi]
                mean_c = float(np.mean(contrast))
                if best_ring is None or mean_c > best_ring["mean_c"]:
                    # Keep vals >= 145.0 without 1-sample gap bridging: a real dashed miss ring
                    # sits over a faint translucent circular glow halo (~110..138) between dashes,
                    # so lowering vals below 145 turns dashed rings into false cov=1.00 solid hits.
                    on = (contrast >= 32.0) & (vals >= 145.0)
                    cov72 = float(np.mean(on))
                    tr = int(np.sum(on != np.roll(on, 1)))
                    best_ring = {
                        "mean_c": mean_c,
                        "cov72": cov72,
                        "tr": tr,
                        "p50": float(np.percentile(contrast, 50)),
                    }
        if best_ring is not None and best_ring["cov72"] >= 0.30 and best_ring["mean_c"] >= 22.0:
            p_v = v[max(0, ly - 12) : min(rh, ly + 13), max(0, lx - 12) : min(rw, lx + 13)]
            p_s = s[max(0, ly - 12) : min(rh, ly + 13), max(0, lx - 12) : min(rw, lx + 13)]
            ib = int(np.sum((p_v >= 200.0) & (p_s <= 130.0)))
            tr = int(best_ring["tr"])
            cov = float(best_ring["cov72"])
            p50 = float(best_ring["p50"])
            is_hit = (
                (cov >= 0.58 and tr <= 10)
                or (cov >= 0.50 and tr <= 6)
                or (tr <= 10 and ib >= 170 * vertical_scale and p50 >= 65.0)
            )
            self._last_bobber_scale = scale
            return CastReticle(
                state="hit" if is_hit else "miss",
                cx=cx,
                cy=cy + y_offset,
                score=score,
                coverage=cov,
                transitions=tr,
                inner_bright=ib,
            )
        return None

    def _refine_white_reticle(
        self,
        bgr: Frame,
        hit_ret: CastReticle | None,
        score: float,
        scale: float,
        cx: int,
        cy: int,
        vertical_scale: float,
    ) -> CastReticle | None:
        """Refine white bobber ring classification with ultra-light 4-class AI crop classifier."""
        ret_ai = get_reticle_classifier()
        if ret_ai is None:
            return hit_ret
        y_offset = int(round(8.0 * scale * vertical_scale))
        rcx = hit_ret.cx if hit_ret is not None else cx
        rcy = hit_ret.cy if hit_ret is not None else (cy + y_offset)
        if hit_ret is None and score < 0.72:
            return None
        cls = ret_ai.classify(bgr, rcx, rcy, vertical_scale=vertical_scale)
        if cls is None:
            return hit_ret
        if cls.label == "none" and cls.confidence >= 0.80:
            return None
        if hit_ret is not None:
            if cls.label == "solid" and cls.confidence >= 0.72:
                return CastReticle(
                    state="hit",
                    cx=hit_ret.cx,
                    cy=hit_ret.cy,
                    score=hit_ret.score,
                    coverage=hit_ret.coverage,
                    transitions=hit_ret.transitions,
                    inner_bright=hit_ret.inner_bright,
                )
            if cls.label == "miss" and cls.confidence >= 0.50:
                return CastReticle(
                    state="miss",
                    cx=hit_ret.cx,
                    cy=hit_ret.cy,
                    score=hit_ret.score,
                    coverage=hit_ret.coverage,
                    transitions=hit_ret.transitions,
                    inner_bright=hit_ret.inner_bright,
                )
            if cls.label == "red" and cls.confidence >= 0.78:
                return CastReticle(
                    state="red",
                    cx=hit_ret.cx,
                    cy=hit_ret.cy,
                    score=cls.confidence,
                    coverage=hit_ret.coverage,
                    transitions=hit_ret.transitions,
                    inner_bright=hit_ret.inner_bright,
                )
            return hit_ret
        # Recover strong bobber match over extreme bright shallow/snow water when ring contrast dipped.
        if cls.label == "solid" and cls.confidence >= 0.85:
            self._last_bobber_scale = scale
            return CastReticle(state="hit", cx=rcx, cy=rcy, score=score, coverage=cls.confidence, transitions=0, inner_bright=0)
        if cls.label == "miss" and cls.confidence >= 0.85:
            self._last_bobber_scale = scale
            return CastReticle(state="miss", cx=rcx, cy=rcy, score=score, coverage=cls.confidence, transitions=30, inner_bright=0)
        return None

    def _detect_red_reticle(
        self,
        bgr: Frame,
        hsv: Frame,
        hud: Frame,
        vertical_scale: float,
        *,
        ox: int = 0,
        oy: int = 0,
        allow_warm_fallback: bool = True,
    ) -> CastReticle | None:
        """Detect the hollow red invalid cast ring inside `hsv` (optionally a local crop at `(ox, oy)`)."""
        fh, fw = bgr.shape[:2]
        rh, rw = hsv.shape[:2]
        ret_ai = get_reticle_classifier()
        min_red_px = (90 if ret_ai is not None else 120) * vertical_scale
        min_red_fill = 0.032 if ret_ai is not None else 0.042
        max_red_aspect = 1.68 if ret_ai is not None else 1.55

        def _scan_red_mask(red_mask: Frame, *, require_ai: bool = False) -> tuple[CastReticle | None, bool]:
            if int(cv2.countNonZero(red_mask)) < min_red_px:
                return (None, False)
            dil_r = cv2.dilate(red_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
            num_r, _, stats_r, _ = cv2.connectedComponentsWithStats(dil_r)
            had_oversized = False
            for lbl in range(1, num_r):
                x, y, bw, bh, _ = stats_r[lbl]
                if bw > 130 or bh / vertical_scale > 115:
                    had_oversized = True
                    continue
                if not (42 <= bw <= 130 and 32 <= bh / vertical_scale <= 115):
                    continue
                aspect = bw * vertical_scale / max(1, bh)
                if not (0.85 <= aspect <= max_red_aspect):
                    continue
                sub = red_mask[y : y + bh, x : x + bw]
                px = int(cv2.countNonZero(sub))
                if px > 2200 * vertical_scale:
                    had_oversized = True
                    continue
                fill_ratio = px / float(bw * bh)
                if not (min_red_px <= px <= 2200 * vertical_scale and min_red_fill <= fill_ratio <= 0.34):
                    continue
                rcx = x + bw / 2.0
                rcy = y + bh / 2.0
                rx_e = bw * 0.40
                ry_e = bh * 0.40
                ring_hits = 0
                mid_hits = 0
                for c_th, s_th in zip(_RED_COS, _RED_SIN):
                    px1 = int(round(rcx + rx_e * float(c_th)))
                    py1 = int(round(rcy + ry_e * float(s_th)))
                    if (
                        0 <= px1 < rw
                        and 0 <= py1 < rh
                        and np.any(red_mask[max(0, py1 - 2) : py1 + 3, max(0, px1 - 2) : px1 + 3] > 0)
                    ):
                        ring_hits += 1
                    px2 = int(round(rcx + rx_e * 0.52 * float(c_th)))
                    py2 = int(round(rcy + ry_e * 0.52 * float(s_th)))
                    if 0 <= px2 < rw and 0 <= py2 < rh and red_mask[py2, px2] > 0:
                        mid_hits += 1
                cx_l = int(round(rcx))
                cy_l = int(round(rcy))
                cy_pad = max(6, int(round(10 * vertical_scale)))
                center_px = int(
                    cv2.countNonZero(
                        red_mask[
                            max(0, cy_l - cy_pad) : min(rh, cy_l + cy_pad + 1),
                            max(0, cx_l - 12) : min(rw, cx_l + 13),
                        ]
                    )
                )
                cx_i = ox + cx_l
                cy_i = oy + cy_l
                if not (0 <= cx_i < fw and 0 <= cy_i < fh):
                    continue
                if ret_ai is not None:
                    if ring_hits >= 11 and mid_hits <= 9 and center_px >= 6 * vertical_scale:
                        cls = ret_ai.classify(bgr, cx_i, cy_i, vertical_scale=vertical_scale)
                        if cls is not None:
                            if cls.label == "red" and cls.confidence >= 0.70:
                                return (
                                    CastReticle(
                                        state="red",
                                        cx=cx_i,
                                        cy=cy_i,
                                        score=cls.confidence,
                                        coverage=ring_hits / 36.0,
                                        transitions=mid_hits,
                                        inner_bright=px,
                                    ),
                                    had_oversized,
                                )
                            continue
                if (not require_ai) and ring_hits >= 16 and mid_hits <= 6 and center_px >= 12 * vertical_scale:
                    return (
                        CastReticle(
                            state="red",
                            cx=cx_i,
                            cy=cy_i,
                            score=fill_ratio,
                            coverage=ring_hits / 36.0,
                            transitions=mid_hits,
                            inner_bright=px,
                        ),
                        had_oversized,
                    )
            return (None, had_oversized)

        red = (
            ((hsv[:, :, 0] <= 8) | (hsv[:, :, 0] >= 172))
            & (hsv[:, :, 1] >= 120)
            & (hsv[:, :, 2] >= 150)
        ).astype(np.uint8) * 255
        red[hud > 0] = 0
        red_hit, had_oversized = _scan_red_mask(red, require_ai=False)
        if red_hit is not None:
            return red_hit

        # Sunset/warm-sand fallback: when large warm orange-red sand merges with the thin crimson
        # reticle into an oversized connected component, isolate locally prominent thin red strokes
        # via morphological top-hat and require AI confirmation to prevent false positives.
        if allow_warm_fallback and had_oversized and ret_ai is not None:
            sub_bgr = bgr[oy : oy + rh, ox : ox + rw]
            b_ch = sub_bgr[:, :, 0].astype(np.int16)
            g_ch = sub_bgr[:, :, 1].astype(np.int16)
            r_ch = sub_bgr[:, :, 2].astype(np.int16)
            red_prom = np.clip(r_ch - np.maximum(g_ch, b_ch), 0, 255).astype(np.uint8)
            red_th = cv2.morphologyEx(
                red_prom,
                cv2.MORPH_TOPHAT,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)),
            )
            red_local = (
                (red_th >= 22)
                & ((hsv[:, :, 0] <= 10) | (hsv[:, :, 0] >= 170))
                & (hsv[:, :, 1] >= 100)
                & (hsv[:, :, 2] >= 130)
            ).astype(np.uint8) * 255
            red_local[hud > 0] = 0
            red_hit_local, _ = _scan_red_mask(red_local, require_ai=True)
            if red_hit_local is not None:
                return red_hit_local
        return None

    @timed_fn("recognition")
    def detect_cast_reticle(
        self,
        bgr: Frame,
        *,
        hint_xy: tuple[int, int] | None = None,
        vertical_scale: float = 1.0,
    ) -> CastReticle | None:
        """Locate and classify the fishing cast reticle."""
        if vertical_scale != self._template_vertical_scale:
            self._load_templates(vertical_scale)
        h, w = bgr.shape[:2]
        hud = _cast_hud_mask(h, w)

        # Fast path A: when previous reticle position is known, check both white bobber and
        # hollow red ring inside a local 360x280 crop (~5-8 ms vs ~150-300 ms full frame!).
        if hint_xy is not None:
            hx, hy = int(hint_xy[0]), int(hint_xy[1])
            x0 = max(0, hx - 180)
            y0 = max(0, hy - 140)
            x1 = min(w, hx + 180)
            y1 = min(h, hy + 140)
            if (x1 - x0) >= 80 and (y1 - y0) >= 80:
                sub_bgr = bgr[y0:y1, x0:x1]
                sub_hsv = cv2.cvtColor(sub_bgr, cv2.COLOR_BGR2HSV)
                sub_hud = hud[y0:y1, x0:x1]
                if self._bobber_templates:
                    sub_hp = whiteness_highpass(sub_hsv)
                    sub_hp[sub_hud > 0] = 0
                    local_best = self._match_bobber_in_crop(
                        sub_hp, x0, y0, fast_scale=self._last_bobber_scale
                    )
                    if local_best is not None and local_best[0] >= _BOBBER_MATCH_THRESHOLD:
                        score, scale, cx, cy = local_best
                        # Expand ring check ROI slightly if matched near local crop edge.
                        if (cx - x0) >= 95 and (x1 - cx) >= 95 and (cy - y0) >= 95 and (y1 - cy) >= 95:
                            hit_ret = self._classify_bobber_ring(sub_hsv, x0, y0, score, scale, cx, cy)
                        else:
                            rx0, ry0 = max(0, cx - 105), max(0, cy - 105)
                            rx1, ry1 = min(w, cx + 105), min(h, cy + 105)
                            ring_hsv = cv2.cvtColor(bgr[ry0:ry1, rx0:rx1], cv2.COLOR_BGR2HSV)
                            hit_ret = self._classify_bobber_ring(ring_hsv, rx0, ry0, score, scale, cx, cy)
                        hit_ret = self._refine_white_reticle(bgr, hit_ret, score, scale, cx, cy, vertical_scale)
                        if hit_ret is not None:
                            return hit_ret
                local_red = self._detect_red_reticle(
                    bgr, sub_hsv, sub_hud, vertical_scale, ox=x0, oy=y0,
                )
                if local_red is not None:
                    return local_red

        hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)

        # 1. Full-frame 0.5x coarse-to-fine bobber match + elliptical ring continuity check.
        if self._bobber_templates:
            hp = whiteness_highpass(hsv)
            hp[hud > 0] = 0
            best: tuple[float, float, int, int] | None = None
            if self._bobber_templates_half and h >= 120 and w >= 120:
                hp_half = cv2.resize(hp, (w // 2, h // 2), interpolation=cv2.INTER_AREA)
                hh_img, hw_img = hp_half.shape[:2]
                peaks: list[tuple[float, int, int]] = []
                coarse_floor = _BOBBER_MATCH_THRESHOLD - 0.16
                # Every other scale across miss/hit (6 coarse matches instead of 12) covers
                # the full 0.78..1.38 scale range, then full-res refines with all 12 templates.
                for idx_t, (_, _, tpl_h) in enumerate(self._bobber_templates_half):
                    if len(self._bobber_templates_half) >= 12 and (idx_t % 2 == 1):
                        continue
                    th, tw = tpl_h.shape[:2]
                    if hh_img < th or hw_img < tw:
                        continue
                    res_h = cv2.matchTemplate(hp_half, tpl_h, cv2.TM_CCOEFF_NORMED)
                    _, mv, _, ml = cv2.minMaxLoc(res_h)
                    if float(mv) >= coarse_floor:
                        peaks.append((float(mv), (int(ml[0]) + tw // 2) * 2, (int(ml[1]) + th // 2) * 2))
                peaks.sort(key=lambda item: item[0], reverse=True)
                chosen: list[tuple[int, int]] = []
                for _, px, py in peaks:
                    if all(abs(px - ox) > 28 or abs(py - oy) > 28 for ox, oy in chosen):
                        chosen.append((px, py))
                        if len(chosen) >= 4:
                            break
                for px, py in chosen:
                    x0 = max(0, px - 52)
                    y0 = max(0, py - 52)
                    x1 = min(w, px + 52)
                    y1 = min(h, py + 52)
                    best = self._match_bobber_in_crop(hp[y0:y1, x0:x1], x0, y0, best)
            else:
                best = self._match_bobber_in_crop(hp, 0, 0)

            if best is not None and best[0] >= _BOBBER_MATCH_THRESHOLD:
                score, scale, cx, cy = best
                rx0, ry0 = max(0, cx - 105), max(0, cy - 105)
                rx1, ry1 = min(w, cx + 105), min(h, cy + 105)
                hit_ret = self._classify_bobber_ring(hsv[ry0:ry1, rx0:rx1], rx0, ry0, score, scale, cx, cy)
                hit_ret = self._refine_white_reticle(bgr, hit_ret, score, scale, cx, cy, vertical_scale)
                if hit_ret is not None:
                    return hit_ret

        # 2. Hollow red invalid cast indicator on dry land (rejects solid red lanterns/props).
        return self._detect_red_reticle(bgr, hsv, hud, vertical_scale)


def detect_runtime_reticle(
    coastal: CoastalVisionProtocol,
    runtime: RuntimeProtocol,
    frame: Frame,
    *,
    hint_xy: tuple[int, int] | None = None,
) -> CastReticle | None:
    scale = runtime.capture_vertical_scale
    return coastal.detect_cast_reticle(frame, hint_xy=hint_xy, vertical_scale=scale)


def _fish_tracking_radius(dt: float) -> float:
    return max(75.0, min(145.0, 55.0 + 180.0 * max(0.0, dt)))


def _subpixel_peak_2d(res: Frame, mx: int, my: int) -> tuple[float, float]:
    """Parabolic 1D sub-pixel refinement along X and Y around a `matchTemplate` peak."""
    rh, rw = res.shape[:2]
    ox = oy = 0.0
    if 0 < mx < rw - 1:
        a, b, c = float(res[my, mx - 1]), float(res[my, mx]), float(res[my, mx + 1])
        denom = a - 2.0 * b + c
        if abs(denom) > 1e-6:
            ox = max(-0.5, min(0.5, 0.5 * (a - c) / denom))
    if 0 < my < rh - 1:
        a, b, c = float(res[my - 1, mx]), float(res[my, mx]), float(res[my + 1, mx])
        denom = a - 2.0 * b + c
        if abs(denom) > 1e-6:
            oy = max(-0.5, min(0.5, 0.5 * (a - c) / denom))
    return (mx + ox, my + oy)


def _estimate_aim_bg_shift(prev_small: Frame, curr_small: Frame) -> tuple[float, float]:
    """Estimate static-background screen shift `(bg_dx, bg_dy)` between two 1/4-res aim crops.

    While holding LMB, the game camera smoothly pans (~0.55x) toward the cast reticle and
    jumps vertically (~±80 px at 720p) when crossing an elevation cliff. Matching four
    quadrant patches at 1/4 resolution (~3-4 ms) captures both smooth pans and large
    single-step elevation jumps while staying immune to local player/reticle motion and
    uniform/blank test frames.
    """
    if prev_small.shape != curr_small.shape or prev_small.size == 0:
        return (0.0, 0.0)
    sh, sw = prev_small.shape[:2]
    if sh < 80 or sw < 120 or float(np.std(prev_small)) < 2.5 or float(np.std(curr_small)) < 2.5:
        return (0.0, 0.0)
    px = min(36, sw // 5)
    py = min(28, sh // 4)
    pw = max(24, (sw - 2 * px) // 2)
    ph = max(20, (sh - 2 * py) // 2)
    quadrants = (
        (px, py),
        (sw - px - pw, py),
        (px, sh - py - ph),
        (sw - px - pw, sh - py - ph),
    )
    shifts: list[tuple[float, float, float]] = []
    for tx, ty in quadrants:
        tpl = prev_small[ty : ty + ph, tx : tx + pw]
        if float(np.std(tpl)) < 3.5:
            continue
        sx0, sy0 = max(0, tx - px), max(0, ty - py)
        sx1, sy1 = min(sw, tx + pw + px), min(sh, ty + ph + py)
        search = curr_small[sy0:sy1, sx0:sx1]
        if search.shape[0] < ph or search.shape[1] < pw:
            continue
        res = cv2.matchTemplate(search, tpl, cv2.TM_CCOEFF_NORMED)
        _, mv, _, ml = cv2.minMaxLoc(res)
        if float(mv) >= 0.62:
            rx, ry = _subpixel_peak_2d(res, int(ml[0]), int(ml[1]))
            shifts.append(((sx0 + rx - tx) * 4.0, (sy0 + ry - ty) * 4.0, float(mv)))
    if not shifts:
        return (0.0, 0.0)
    if len(shifts) >= 2:
        mx = float(np.median([s[0] for s in shifts]))
        my = float(np.median([s[1] for s in shifts]))
        good = [(x, y) for x, y, _ in shifts if math.hypot(x - mx, y - my) <= 18.0]
        if len(good) >= 2:
            return (
                float(np.median([p[0] for p in good])),
                float(np.median([p[1] for p in good])),
            )
        best = max(shifts, key=lambda s: s[2])
        return (best[0], best[1]) if best[2] >= 0.78 else (0.0, 0.0)
    return (shifts[0][0], shifts[0][1]) if shifts[0][2] >= 0.75 else (0.0, 0.0)


class _AimCameraMotionTracker:
    """Tracks frame-to-frame background translation during LMB aiming for world-space servoing."""

    def __init__(self) -> None:
        self._prev_small: Frame | None = None
        self._last_step: tuple[float, float] = (0.0, 0.0)
        self._move_shift: tuple[float, float] = (0.0, 0.0)
        self._fish_shift: tuple[float, float] = (0.0, 0.0)

    @staticmethod
    def _prep(frame: Frame) -> Frame | None:
        if frame.ndim != 3 or frame.shape[0] < 360 or frame.shape[1] < 640:
            return None
        h, w = frame.shape[:2]
        roi = frame[int(h * 0.16) : int(h * 0.88), int(w * 0.14) : int(w * 0.90)]
        small = cv2.resize(roi, (roi.shape[1] // 4, roi.shape[0] // 4), interpolation=cv2.INTER_AREA)
        return cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)

    def observe(self, frame: Frame) -> tuple[float, float]:
        small = self._prep(frame)
        if small is None:
            self._last_step = (0.0, 0.0)
            return self._last_step
        if self._prev_small is None:
            self._prev_small = small
            self._last_step = (0.0, 0.0)
            return self._last_step
        dx, dy = _estimate_aim_bg_shift(self._prev_small, small)
        self._prev_small = small
        self._last_step = (dx, dy)
        self._move_shift = (self._move_shift[0] + dx, self._move_shift[1] + dy)
        self._fish_shift = (self._fish_shift[0] + dx, self._fish_shift[1] + dy)
        return self._last_step

    def mark_move_origin(self) -> None:
        self._move_shift = (0.0, 0.0)

    def consume_fish_shift(self) -> tuple[float, float]:
        shift = self._fish_shift
        self._fish_shift = (0.0, 0.0)
        return shift

    @property
    def move_shift(self) -> tuple[float, float]:
        return self._move_shift

    @property
    def last_step(self) -> tuple[float, float]:
        return self._last_step


@dataclass
class _ReticleHistory:
    prev_ret: CastReticle | None = None
    prev_move: tuple[int, int] | None = None

    def predict_hint(self, gain_x: float, gain_y: float) -> tuple[int, int] | None:
        ret = self.prev_ret
        if ret is None or ret.state not in ("hit", "miss", "red"):
            return None
        move = self.prev_move
        if move is not None:
            return (
                int(round(ret.cx + move[0] / max(gain_x, 1.0))),
                int(round(ret.cy + move[1] / max(gain_y, 1.0))),
            )
        return (ret.cx, ret.cy)

    def motion_sample(
        self,
        curr_ret: CastReticle,
        *,
        bg_shift: tuple[float, float] = (0.0, 0.0),
    ) -> tuple[int, int, int, int] | None:
        if self.prev_ret is None or self.prev_move is None:
            return None
        return (
            self.prev_move[0],
            self.prev_move[1],
            int(round((curr_ret.cx - self.prev_ret.cx) - bg_shift[0])),
            int(round((curr_ret.cy - self.prev_ret.cy) - bg_shift[1])),
        )

    def record(self, ret: CastReticle, move: tuple[int, int]) -> None:
        self.prev_ret = ret
        self.prev_move = move

    def clear(self) -> None:
        self.prev_ret = None
        self.prev_move = None


def _ai_conf_of(fish: FishShadow) -> float | None:
    if fish.source in ("ai_fish", "ai_gold"):
        return round(float(fish.peak_contrast) / 100.0, 3)
    return None


@dataclass(frozen=True)
class _TrackedFish:
    """Immutable snapshot of the active aiming target, velocity estimate, and sync state."""

    x: float
    y: float
    area: int
    is_gold: bool
    source: str
    box: tuple[int, int, int, int]
    conf: float | None
    last_seen_at: float
    vx: float = 0.0
    vy: float = 0.0
    vel_samples: int = 0
    first_live_snap: bool = True
    first_snap_miss_streak: int = 0
    live_synced: bool = False
    detection: FishShadow | None = field(default=None, compare=False)
    identity: object = field(default_factory=object, compare=False)

    @classmethod
    def from_initial(cls, fish: FishShadow, now: float) -> _TrackedFish:
        return cls(
            x=fish.cx,
            y=fish.cy,
            area=int(fish.area_px),
            is_gold=bool(fish.is_gold),
            source=fish.source,
            box=fish.box,
            conf=_ai_conf_of(fish),
            last_seen_at=now,
            first_live_snap=True,
            live_synced=False,
        )

    @classmethod
    def from_live(cls, fish: FishShadow, now: float) -> _TrackedFish:
        return cls(
            x=fish.cx,
            y=fish.cy,
            area=int(fish.area_px),
            is_gold=bool(fish.is_gold),
            source=fish.source,
            box=fish.box,
            conf=_ai_conf_of(fish),
            last_seen_at=now,
            first_live_snap=False,
            live_synced=True,
            detection=fish,
        )

    def updated_from_match(
        self,
        fish: FishShadow,
        now: float,
        *,
        preserve_metadata: bool = False,
    ) -> _TrackedFish:
        dt = now - self.last_seen_at
        vx, vy, samples = 0.0, 0.0, 0
        if self.live_synced and self.is_gold == fish.is_gold and 0.04 <= dt <= 0.60:
            inst_vx = (fish.cx - self.x) / dt
            inst_vy = (fish.cy - self.y) / dt
            speed = math.hypot(inst_vx, inst_vy)
            if 0 < speed <= 220.0:
                # Seed from the first displacement. A stop or turn invalidates
                # the old heading; require another agreeing displacement.
                same_band = (self.speed >= _CAST_MOVING_SPEED) == (speed >= _CAST_MOVING_SPEED)
                if self.vel_samples and same_band and self.vx * inst_vx + self.vy * inst_vy > 0:
                    vx, vy = (self.vx + inst_vx) / 2, (self.vy + inst_vy) / 2
                    samples = self.vel_samples + 1
                else:
                    vx, vy, samples = inst_vx, inst_vy, 1
        return _TrackedFish(
            x=fish.cx,
            y=fish.cy,
            area=max(self.area, int(fish.area_px)),
            is_gold=self.is_gold if preserve_metadata else (self.is_gold or fish.is_gold),
            source=self.source if preserve_metadata else fish.source,
            box=self.box if preserve_metadata else fish.box,
            conf=self.conf if preserve_metadata else _ai_conf_of(fish),
            last_seen_at=now,
            vx=vx,
            vy=vy,
            vel_samples=samples,
            first_live_snap=self.first_live_snap if preserve_metadata else False,
            first_snap_miss_streak=self.first_snap_miss_streak if preserve_metadata else 0,
            detection=fish,
            identity=object() if fish.is_gold and not self.is_gold and not preserve_metadata else self.identity,
            live_synced=self.live_synced if preserve_metadata else True,
        )

    def with_cleared_velocity(self) -> _TrackedFish:
        return replace(self, vx=0.0, vy=0.0, vel_samples=0)

    def shifted(self, dx: float, dy: float) -> _TrackedFish:
        """Translate screen coordinates by an observed camera/background shift."""
        bx, by, bw, bh = self.box
        return replace(
            self,
            detection=None,
            x=self.x + dx,
            y=self.y + dy,
            box=(int(round(bx + dx)), int(round(by + dy)), bw, bh),
        )

    def after_scan(self, now: float) -> _TrackedFish:
        if now == self.last_seen_at:
            return self
        stale = replace(self, detection=None)
        return stale.with_cleared_velocity() if now - self.last_seen_at > 0.60 else stale

    @property
    def moving(self) -> bool:
        return self.detection is not None and self.vel_samples >= 2 and self.speed >= _CAST_MOVING_SPEED

    def lead_offset(self, *, enabled: bool) -> tuple[float, float]:
        if not enabled or not self.moving:
            return (0.0, 0.0)
        # One ordinary correction interval, bounded by the approach lead cap.
        horizon = min(0.30, _CAST_LEAD_MAX_PX / self.speed)
        return self.vx * horizon, self.vy * horizon

    @property
    def speed(self) -> float:
        return math.hypot(self.vx, self.vy)


@dataclass(frozen=True)
class _AwaitingTarget:
    """No initial target was provided; waiting for the first aiming-camera fish scan."""


@dataclass(frozen=True)
class _ApproachTarget:
    """Closed-loop coarse-to-fine servoing toward a tracked fish target."""

    target: _TrackedFish
    clamped_streak: int = 0


@dataclass(frozen=True)
class _MicroProbing:
    """6-direction hex micro-probe around a dashed on-target candidate."""

    target: _TrackedFish
    anchor: tuple[float, float]
    scale: float
    step: int = 0
    stuck_steps: int = 0


_AimPhase = _AwaitingTarget | _ApproachTarget | _MicroProbing


def _phase_target(phase: _AimPhase) -> _TrackedFish | None:
    if isinstance(phase, (_ApproachTarget, _MicroProbing)):
        return phase.target
    return None


def _phase_first_live_snap(phase: _AimPhase) -> bool:
    if isinstance(phase, (_ApproachTarget, _MicroProbing)):
        return phase.target.first_live_snap
    return isinstance(phase, _AwaitingTarget)


@dataclass(frozen=True)
class _NudgeHit:
    ret: CastReticle
    frame: Frame
    rolled_back: bool


@dataclass(frozen=True)
class _NudgeSlipped:
    last_frame: Frame


_NudgeOutcome = _NudgeHit | _NudgeSlipped


def _accept_any_reticle(_ret: CastReticle) -> bool:
    return True


class _ReticleServo:
    """Encapsulates mouse-delta -> screen-pixel gain calibration, clamping, and reticle moves."""

    def __init__(self, tracker: CoastalAdaptiveTracker, vertical_scale: float, *, flick: bool = False) -> None:
        self.flick = flick
        # A long or short first move alone does not prove that sensitivity changed.
        # Require agreement from the next independent correction in this cast.
        self._gain_candidate: dict[int, tuple[int, float]] = {}
        self._sample_consumed = False
        self._tracker = tracker
        self._vertical_scale = float(vertical_scale)
        self._history = _ReticleHistory()
        # Unknown axes use a control fallback only. It never enters the fitted response.
        self.trial = (
            tracker._flick_trial
            if flick and isinstance(tracker._flick_trial, FlickTrial)
            else None
        )
        self._base_y = self.trial.gain(1) if self.trial else 3.2
        self.aim_x = self.aim_y = 0.0
        self.move_seq = 0
        self.near_move = False
        self.chunk_budget: float = float(_CAST_MAX_CHUNKS)
        saved_gain = tracker.reticle_gain
        if self.trial:
            saved_gain = (self.trial.gain(0), self._base_y) if any(a.weight for a in self.trial.frozen) else None
        if saved_gain is not None:
            self.gain_x = float(saved_gain[0])
            self.gain_y = float(saved_gain[1]) / self._vertical_scale
            self.calibrated = True
        else:
            self.gain_x = 3.2
            self.gain_y = 3.2 / self._vertical_scale
            self.calibrated = False

    def predict_hint(self) -> tuple[int, int] | None:
        return self._history.predict_hint(self.gain_x, self.gain_y)

    def clear_history(self) -> None:
        self._history.clear()
        self._gain_candidate.clear()

    def calibrate(
        self,
        ret: CastReticle,
        *,
        direct: bool = False,
        bg_shift: tuple[float, float] = (0.0, 0.0),
    ) -> None:
        motion_sample = self._history.motion_sample(ret, bg_shift=bg_shift)
        if motion_sample is None or self._sample_consumed:
            return
        self._sample_consumed = True
        sent_dx, sent_dy, drx, dry = motion_sample

        def learn(axis: int, sent: int, delta: int, gain: float) -> float | None:
            if abs(sent) < 40 or (self.flick and (abs(sent) < 60 or ret.state == "red")):
                return None
            if abs(delta) < (12 if self.flick else 6):
                # A substantial command with no travel may have hit the cast limit.
                # Unlike a tiny adjustment, it invalidates the earlier estimate.
                self._gain_candidate.pop(axis, None)
                return None
            candidate = self._gain_candidate.pop(axis, None)
            observed = sent / delta
            if not 0.35 <= observed <= 12.0:
                return None
            # Reject delayed input and travel clipped at the cast boundary independently
            # per axis. Retain the motion history for clamp detection.
            expected = sent / gain
            tolerance = max(8.0, abs(expected) * _CAST_DIRECT_MAX_TRAVEL_ERROR)
            if (direct or self.flick) and abs(delta - expected) > tolerance:
                if not self.flick or abs(delta) < 20:
                    return None
                if direct:
                    if 0.5 * gain <= observed <= 2 * gain:
                        self._gain_candidate[axis] = (sent, observed)
                    return None
                if candidate is not None:
                    first_sent, first_gain = candidate
                    same_direction = first_sent * sent > 0
                    if same_direction == (first_gain > gain) and abs(first_gain - observed) <= first_gain * 0.10:
                        weight = 0.8 if first_gain > gain else 0.95
                        return gain + weight * (min(first_gain, observed) - gain)
                return None
            if self.flick and direct and abs(sent) < 120:
                return None
            # Restore the original servo's response on the locked camera. Keep
            # first-move observations conservative during the camera transition.
            weight = 0.20 if self.flick and direct else 0.45
            return (1.0 - weight) * gain + weight * observed

        gx = learn(0, sent_dx, drx, self.gain_x)
        gy = learn(1, sent_dy, dry, self.gain_y)
        if gx is not None or gy is not None:
            self.gain_x = gx if gx is not None else self.gain_x
            self.gain_y = gy if gy is not None else self.gain_y
            self.calibrated = True
            if not self.flick:
                self._tracker.record_reticle_gain(
                    self.gain_x, self.gain_y * self._vertical_scale, observed=(gx is not None, gy is not None),
                )

    def response(
        self,
        ret: CastReticle,
        *,
        bg_shift: tuple[float, float] = (0.0, 0.0),
        include_consumed: bool = False,
    ) -> tuple[float, float, float] | None:
        """Background animation is not evidence of movement along the commanded axis."""
        sample = self._history.motion_sample(ret, bg_shift=bg_shift)
        if sample is None or (self._sample_consumed and not include_consumed):
            return None
        dx, dy, rx, ry = sample
        ex, ey = dx / max(self.gain_x, 0.1), dy / max(self.gain_y, 0.1)
        travel = math.hypot(ex, ey)
        if travel < 10.0:
            return None
        progress = (rx * ex + ry * ey) / travel
        return travel, math.hypot(rx, ry), progress

    def awaiting_response(
        self,
        ret: CastReticle,
        *,
        near: bool = False,
        bg_shift: tuple[float, float] = (0.0, 0.0),
    ) -> bool:
        sample = self.response(ret, bg_shift=bg_shift)
        if sample is None:
            return False
        travel, _, progress = sample
        threshold = min(4.0, travel * 0.25) if near else min(8.0, travel * 0.35)
        return progress < threshold

    def response_detail(
        self,
        ret: CastReticle,
        count: int,
        *,
        bg_shift: tuple[float, float] = (0.0, 0.0),
    ) -> str:
        sample = self.response(ret, bg_shift=bg_shift)
        prev = self._history.prev_ret
        if sample is None or prev is None:
            return ""
        travel, actual, progress = sample
        bg_tag = (
            f"，镜头平移 ({bg_shift[0]:+.0f},{bg_shift[1]:+.0f})"
            if math.hypot(bg_shift[0], bg_shift[1]) >= 4.0
            else ""
        )
        return (
            f"落点 ({prev.cx},{prev.cy}) → ({ret.cx},{ret.cy}){bg_tag}，预计 {travel:.1f}px，"
            f"实际 {actual:.1f}px，沿输入方向 {progress:.1f}px，采样 {count} 次，"
            f"疑似移动受限={'是' if self.is_clamped(ret, bg_shift=bg_shift) else '否'}"
        )

    def crossed_target(
        self,
        ret: CastReticle,
        target: _TrackedFish,
        *,
        bg_shift: tuple[float, float] = (0.0, 0.0),
    ) -> bool:
        prev = self._history.prev_ret
        if prev is None:
            return False
        # Compare post-move reticle against the camera-shifted target position.
        return any(
            (before - aim_before) * (after - aim_after) < 0 and abs(after - aim_after) > _CAST_DIRECT_DRIFT_PX
            for before, after, aim_before, aim_after in (
                (prev.cx, ret.cx, target.x, target.x + bg_shift[0]),
                (prev.cy, ret.cy, target.y, target.y + bg_shift[1]),
            )
        )

    def is_clamped(
        self,
        ret: CastReticle,
        *,
        bg_shift: tuple[float, float] = (0.0, 0.0),
    ) -> bool:
        sample = self.response(ret, bg_shift=bg_shift, include_consumed=True)
        prev = self._history.prev_ret
        if sample is None or prev is None:
            return False
        travel, actual, progress = sample
        # Camera jitter can inflate world distance at the boundary. Require
        # both a stationary screen ring and insufficient forward progress.
        raw = math.hypot(ret.cx - prev.cx, ret.cy - prev.cy)
        if self.near_move and progress >= min(4.0, travel * 0.25):
            return False
        return actual < min(6.0, travel * 0.25) or (
            raw < 6.0 and progress < min(6.0, travel * 0.15)
        )

    def has_motion_sample(self, ret: CastReticle) -> bool:
        return self._history.motion_sample(ret) is not None

    def send_single(
        self,
        controller: object,
        ret: CastReticle,
        dx: int,
        dy: int,
        *,
        move_fn: Callable[..., object],
    ) -> bool:
        self._history.clear()
        if not (dx or dy) or move_fn(controller, dx, dy, humanize=False) is False:
            self._gain_candidate.clear()
            if self.trial:
                self.trial.pending = None
            return False
        self.move_seq += 1
        self._sample_consumed = False
        self.near_move = True
        self._history.record(ret, (dx, dy))
        return True

    def send_split(
        self,
        controller: object,
        ret: CastReticle | None,
        dx: int,
        dy: int,
        *,
        move_fn: Callable[..., object],
        between_chunks: Callable[[], None] | None = None,
        near: bool = False,
    ) -> tuple[int, int]:
        self._history.clear()
        self._sample_consumed = False
        self.near_move = near
        sx = sy = 0
        for index, (x, y) in enumerate(_split_reticle_move(dx, dy, max_dx_chunk=460)):
            if index and between_chunks:
                between_chunks()
            if move_fn(controller, x, y, humanize=False) is False:
                break
            sx += x
            sy += y
        if sx or sy:
            self.move_seq += 1
        if (sx, sy) != (dx, dy) or not (sx or sy):
            self.clear_history()
            if self.trial:
                self.trial.pending = None
        elif ret is not None:
            self._history.record(ret, (sx, sy))
        return sx, sy

    def limit_time(self, remaining: float) -> None:
        gaps = int((remaining - _CAST_DIRECT_SETTLE_S) / _CAST_CHUNK_GAP_S)
        self.chunk_budget = float(max(1, min(_CAST_MAX_CHUNKS, 1 + gaps)))

    def limits(self, x: int, y: int) -> tuple[int, int]:
        def limit(axis: int, base: int, gain: float, chunk: int) -> int:
            confidence = self.trial.confidence(axis) if self.trial else self._tracker._reticle_samples[axis]
            if confidence and self.flick:
                base = round(base * max(1.0, gain / 3.2))
            return int(min(base, chunk * self.chunk_budget))
        return limit(0, x, self.gain_x, 460), limit(1, y, self.gain_y, 260)

    def passive_x(self, ret: CastReticle, dy: int) -> float:
        if not self.trial:
            return 0.0
        p = self.trial.perspective(ret.cx, self.aim_x, dy, self._vertical_scale)
        return self.trial.frozen[0].coupling * p

    def approach_move(
        self,
        ret: CastReticle,
        aim_x: float,
        aim_y: float,
        dist: float,
        *,
        direct: bool = False,
        center: bool = False,
    ) -> tuple[int, int]:
        ex = aim_x - ret.cx
        ey = aim_y - ret.cy
        if self.trial:
            self.aim_x, self.aim_y = aim_x, aim_y
            self.trial.z = plan_z(ret.cy, aim_y, self.trial.frame_h)
            base = self.trial.gain(1)
            self.gain_y *= base / self._base_y
            self._base_y = base
        if direct and dist > _CAST_DIRECT_MIN_DISTANCE:
            # Use one feedback interval, even if the vertical input needs splitting.
            # Budget more chunks only after observing the relevant axes. Keep the
            # single-input limits separate from the total travel budget.
            dx, dy = ex * self.gain_x, ey * self.gain_y
            fraction = self._tracker.direct_fraction(ex, ey)
            # Launching a flick from dry land (`red`) across an elevated bank can drop
            # the camera ~80px mid-flight; keep slight undershoot so it lands on water.
            if ret.state == "red":
                fraction = min(fraction, 0.82)
            # On high-sensitivity devices retain a margin while reversing overshoot.
            if self._tracker.flick_overran:
                fraction = min(fraction, 0.90)
            budget = (4, 7, 10)[self._tracker.direct_confidence(ex, ey)]
            max_dx, max_dy = self.limits(budget * 460, budget * 260)
            limit = max(abs(dx) / max_dx, abs(dy) / max_dy)
            if limit > 1.0:
                fraction = min(fraction, 1.0 / limit)
            sent_y = round(dy * fraction)
            sent_x = round((ex * fraction - self.passive_x(ret, sent_y)) * self.gain_x)
            return max(-max_dx, min(max_dx, sent_x)), sent_y

        # Coarse-to-fine approach: take brisk steps while far (>150 px), then smoothly
        # brake into fine micro-steps as the reticle nears the fish so it settles near
        # center instead of overshooting past the fish onto the seaward side.
        # On dry land (`red`) the reticle cannot lock onto a fish anyway, so keep full
        # recovery speed across all distances to pull it back onto water rapidly.
        if ret.state == "red":
            if dist > 150.0:
                scale_boost, max_dx, max_dy = 0.92, 460, 250
            elif dist > 75.0:
                scale_boost, max_dx, max_dy = 0.88, 380, 240
            else:
                scale_boost, max_dx, max_dy = 0.85, 260, 200
        elif dist > 150.0:
            scale_boost = 0.85
            max_dx = 320
            max_dy = 210
        elif dist > 75.0:
            scale_boost = 0.68
            max_dx = 260
            max_dy = 180
        else:
            scale_boost = 0.85 if center else 0.55
            max_dx = 160
            max_dy = 125
        if not self.calibrated:
            scale_boost = min(scale_boost, 0.78)
            max_dx = min(max_dx, 360)
        max_dx, max_dy = self.limits(max_dx, max_dy)
        min_step_err = 3.0 if ret.state == "red" else 5.0

        def bounded(error: float, gain: float, cap: int) -> int:
            delta = round(error * gain)
            if not delta and abs(error) >= min_step_err:
                delta = 1 if error > 0 else -1
            return max(-cap, min(cap, delta))

        dy = bounded(ey * scale_boost, self.gain_y, max_dy)
        return bounded(ex * scale_boost - self.passive_x(ret, dy), self.gain_x, max_dx), dy

    def probe_move(self, ret: CastReticle, phase: _MicroProbing) -> tuple[int, int]:
        off_x, off_y = _MICRO_SWEEP_OFFSETS[phase.step - 1]
        probe_x = phase.anchor[0] + off_x * phase.scale
        probe_y = phase.anchor[1] + off_y * phase.scale
        max_dx, max_dy = self.limits(320, 220)
        dx = max(-max_dx, min(max_dx, round((probe_x - ret.cx) * self.gain_x)))
        dy = max(-max_dy, min(max_dy, round((probe_y - ret.cy) * self.gain_y)))
        return (dx, dy)

    def try_nudge_with_rollback(
        self,
        runtime: RuntimeProtocol,
        ret: CastReticle,
        dx: int,
        dy: int,
        *,
        detect_reticle: Callable[[Frame, tuple[int, int] | None], CastReticle | None],
        move_fn: Callable[..., object],
        accept_post: Callable[[CastReticle], bool] = _accept_any_reticle,
        accept_back: Callable[[CastReticle], bool] = _accept_any_reticle,
    ) -> _NudgeOutcome:
        """Apply a bounded solid-lock nudge and step back immediately if it slips off solid."""
        if not self.send_single(runtime.controller, ret, dx, dy, move_fn=move_fn):
            return _NudgeSlipped(last_frame=runtime.capture())
        runtime.sleep(0.065)
        post = runtime.capture()
        post_hint = (
            int(round(ret.cx + dx / max(self.gain_x, 1.0))),
            int(round(ret.cy + dy / max(self.gain_y, 1.0))),
        )
        post_ret = detect_reticle(post, post_hint)
        if post_ret is not None and post_ret.state == "hit" and accept_post(post_ret):
            return _NudgeHit(ret=post_ret, frame=post, rolled_back=False)

        self.clear_history()
        if self.trial:
            self.trial.pending = self.trial.current = None
        if move_fn(runtime.controller, -dx, -dy, humanize=False) is False:
            return _NudgeSlipped(last_frame=post)
        self.move_seq += 1
        runtime.sleep(0.065)
        back = runtime.capture()
        back_ret = detect_reticle(back, (ret.cx, ret.cy))
        if back_ret is not None and back_ret.state == "hit" and accept_back(back_ret):
            return _NudgeHit(ret=back_ret, frame=back, rolled_back=True)
        # The inverse input is not represented by the original nudge sample.
        self.clear_history()
        return _NudgeSlipped(last_frame=back)


class _AdaptiveReticleServo(_ReticleServo):
    """Reuse input splitting and the lock/release guards without training Flick Cast."""

    def __init__(self, tracker: CoastalAdaptiveTracker, vertical_scale: float, profile: AdaptiveProfile) -> None:
        super().__init__(tracker, vertical_scale, flick=True)
        self.trial = None  # Only the original flick strategy trains the fish-relative model.
        self.profile = profile
        self.x, self.y = profile.begin()
        self._before: Frame | None = None
        self._after: Frame | None = None
        self.shift: tuple[float, float] | None = None
        self.just_confirmed = False
        self._probe_first = profile.probe_next
        self._regions: dict[int, tuple[tuple[int, int], float]] = {}
        self._local_used = False
        self._reference: _TrackedFish | None = None
        self.swim: SwimTrack | None = None
        self._motion_origin: _TrackedFish | None = None
        self._sent_gains = (1.0, 1.0)
        self._lead_input = (0, 0)
        self.bank: tuple[int, int] | None = None
        self.lead = (0.0, 0.0)
        self._refresh_gains()

    def _refresh_gains(self) -> None:
        self.gain_x = self.x.working_gain
        self.gain_y = self.y.working_gain / self._vertical_scale

    def _clear_input(self) -> None:
        # A failed release check consumes the previous command, not necessarily
        # the track. Never use that command again for calibration or clamping.
        super().clear_history()
        self._before = self._after = self.shift = None
        self._reference = self._motion_origin = None
        self.bank = None
        self.just_confirmed = False

    def clear_history(self) -> None:
        self._clear_input()
        if self.swim is not None:
            self.swim.reset()
        self.lead = (0.0, 0.0)

    def prepare_sample(
        self, frame: Frame, ret: CastReticle, *, eligible: bool, reference: _TrackedFish | None = None,
    ) -> None:
        self._before = scene_sample(frame) if eligible else None
        self._reference = reference if eligible and not self._local_used and ret.state == 'miss' else None
        if self.swim is not None:
            # A rejected solid lock may be the start of a new motion interval,
            # but never a calibration reference (even if the next ring is dashed).
            self._motion_origin = reference if eligible and not self._local_used and ret.state in ('hit', 'miss') else None
            self._sent_gains = self.gain_x, self.gain_y
            if self._motion_origin is None:
                self.swim.reset()
        self._after = self.shift = None

    def measure(self, frame: Frame) -> None:
        # Called once for EACH response frame, including repeated polls with the
        # same mutable capture buffer. Never compare two successive polls instead
        # of the pre-command image and the latest one.
        prev = self._history.prev_ret
        self.shift = self._after = None
        if prev is not None and self._before is not None and not self._sample_consumed:
            self._after = scene_sample(frame)
            self.shift = camera_shift(self._before, self._after, (prev.cx, prev.cy))

    def response(
        self, ret: CastReticle, *, bg_shift: tuple[float, float] = (0.0, 0.0), include_consumed: bool = False,
    ) -> tuple[float, float, float] | None:
        if self._sample_consumed and not include_consumed:
            return None
        sample = self._history.motion_sample(ret, bg_shift=self.shift or bg_shift)
        if sample is None:
            return None
        dx, dy, rx, ry = sample
        ex, ey = dx / self.gain_x, dy / self.gain_y
        travel = math.hypot(ex, ey)
        if travel < 4.0:
            return None
        return travel, math.hypot(rx, ry), (rx * ex + ry * ey) / travel

    def awaiting_response(
        self, ret: CastReticle, *, near: bool = False, bg_shift: tuple[float, float] = (0.0, 0.0),
    ) -> bool:
        sample = self.response(ret, bg_shift=bg_shift)
        if sample is None:
            return False
        travel, _, progress = sample
        # A 240-count probe can travel just 6px at the largest supported gain.
        return progress < min(4.0 if near else 5.0, travel * 0.25)

    def is_clamped(self, ret: CastReticle, *, bg_shift: tuple[float, float] = (0.0, 0.0)) -> bool:
        sample = self._history.motion_sample(ret, bg_shift=self.shift or bg_shift)
        if sample is None:
            return False
        dx, dy, rx, ry = sample
        expected = math.hypot(dx / self.gain_x, dy / self.gain_y)
        return math.hypot(dx, dy) >= 90 and math.hypot(rx, ry) < min(6.0, expected * 0.25)

    def probe_move(self, ret: CastReticle, phase: _MicroProbing) -> tuple[int, int]:
        if self.bank is None:
            return super().probe_move(ret, phase)
        nx, ny = self.bank
        length = math.hypot(nx, ny)
        if not length:
            return super().probe_move(ret, phase)
        side = (14, -14, 24, -24, 9, -9)[phase.step - 1]
        x = phase.target.x + nx - side * ny / length
        y = phase.target.y + ny + side * nx / length
        return (max(-320, min(320, round((x - ret.cx) * self.gain_x))),
                max(-220, min(220, round((y - ret.cy) * self.gain_y))))

    def center_step(
        self, offset: tuple[float, float], *, drift: float, isolated: bool, ordinary: bool, confidence: float,
    ) -> float:
        """Take one bounded step toward the *observed* fish, never a predicted point."""
        x, y = offset
        distance = math.hypot(x, y)
        if distance == 0:
            return 0.0
        base = min(0.70, 30.0 / distance)
        # Large off-center solid locks were left 40-60px away by the 30px cap.
        # Only enlarge the step when every significant axis is calibrated. Do
        # not chase a switching target, a moving camera or an uncertain lock.
        if (not ordinary or not isolated or drift > 8 or confidence < 0.65 or not 48 <= distance <= 82
                or (abs(x) > 10 and not self.x.ready) or (abs(y) > 10 and not self.y.ready)):
            return base
        # Blend the change in over 12px, with a residual margin for turns.
        maximum = min(50.0, 30.0 + (distance - 48.0) * 1.5)
        return min(0.80, maximum / distance)

    def nudging_lock(self) -> bool:
        prev = self._history.prev_ret
        return prev is not None and prev.state == "hit" and not self._sample_consumed

    def observe_move(self, frame: Frame, ret: CastReticle, *, direct: bool) -> None:
        sample = self._history.motion_sample(ret)
        prev = self._history.prev_ret
        self.just_confirmed = False
        if self._sample_consumed or sample is None or prev is None:
            return
        if self._after is None:
            self.measure(frame)
        self._sample_consumed = True
        if self._before is None or prev.state != 'miss' or ret.state == 'red' or self.is_clamped(ret):
            self._reference = None
            return
        if self.shift is None:
            # Screen travel alone includes the following camera. Defer to a fresh
            # detection of the same fish, or skip this command entirely.
            return
        self._reference = None
        dx, dy, rx, ry = sample
        sx, sy = self.shift
        for idx, (axis, sent, travel, scale) in enumerate((
            (self.x, dx, rx - sx, 1.0), (self.y, dy, ry - sy, self._vertical_scale),
        )):
            pending = axis.candidate is not None
            if axis.observe(sent, travel, scale):
                self.just_confirmed |= pending
                if math.hypot(sx, sy) <= 6 and abs(travel) >= 20:
                    self._regions[idx] = ((prev.cx, prev.cy), sent * scale / travel)
        self._refresh_gains()

    def recovered_progress(
        self, ret: CastReticle, fishes: list[FishShadow], now: float,
    ) -> bool:
        """A follow camera can cancel screen motion. Confirm closure before retrying."""
        old = self._reference
        sample = self._history.motion_sample(ret)
        if (old is None or not old.live_synced or self.shift is not None or sample is None
                or ret.state != 'miss' or not 0.0 <= now - old.last_seen_at <= 0.95):
            return False
        possible = [f for f in fishes if f.is_gold == old.is_gold and math.hypot(f.cx-old.x, f.cy-old.y) <= 120]
        if len(possible) != 1 or not 0.5 * old.area <= possible[0].area_px <= 2 * old.area:
            return False
        fish = possible[0]
        dx, dy, rx, ry = sample
        tx, ty = rx - (fish.cx - old.x), ry - (fish.cy - old.y)
        ex, ey = dx / self.gain_x, dy / self.gain_y
        expected = math.hypot(ex, ey)
        travel = math.hypot(tx, ty)
        old_gap = math.hypot(old.x - ret.cx + rx, old.y - ret.cy + ry)
        gap = math.hypot(fish.cx - ret.cx, fish.cy - ret.cy)
        return (expected >= 20 and 16 <= travel <= 2.5 * expected and old_gap - gap >= 14
                and tx * ex + ty * ey >= 0.85 * travel * expected)

    def observe_target(
        self, ret: CastReticle, fish: FishShadow, detections: list[FishShadow], now: float, runtime: RuntimeProtocol,
    ) -> None:
        """Cancel common camera translation with the change in target-to-ring error."""
        old, self._reference = self._reference, None
        sample = self._history.motion_sample(ret)
        if (old is None or not old.live_synced or sample is None or self.shift is not None
                or not self._sample_consumed
                or ret.state == 'red' or self._local_used or old.is_gold != fish.is_gold
                or not 0 <= now - old.last_seen_at <= 0.8):
            return
        fx, fy = fish.cx - old.x, fish.cy - old.y
        # Reject swaps, ambiguous schools and changes in apparent fish size.
        if (math.hypot(fx, fy) > 120 or not 0.5 * old.area <= fish.area_px <= 2 * old.area
                or sum(f.is_gold == old.is_gold and math.hypot(f.cx - old.x, f.cy - old.y) <= 120
                       for f in detections) != 1):
            return
        dx, dy, rx, ry = sample
        tx, ty = rx - fx, ry - fy
        # A large transverse change usually means the fish swam or changed identity.
        ex, ey = dx / self.gain_x, dy / self.gain_y
        if tx * ex + ty * ey < 0.78 * math.hypot(tx, ty) * math.hypot(ex, ey):
            return
        used = False
        for axis, sent, travel, scale in (
            (self.x, dx, tx, 1.0), (self.y, dy, ty, self._vertical_scale),
        ):
            if abs(sent) < 120 or abs(travel) < 24 or sent * travel <= 0:
                continue
            value = sent * scale / travel
            if not 0.5 <= value <= ADAPTIVE_GAIN_MAX:
                continue
            # Do not let one independently moving fish dislodge an established
            # gain or produce a long follow-up in the same attempt.
            if axis.confirmed and not 0.60 * axis.gain <= value <= 1.60 * axis.gain:
                continue
            pending = axis.candidate is not None
            if axis.observe(sent, travel, scale, relative=True):
                self.just_confirmed |= pending
            used = True
        if used:
            self._refresh_gains()
            runtime.log(
                f"自适应相对位移：落点 ({rx},{ry})，鱼影 ({fx:.0f},{fy:.0f})，"
                f"净移动 ({tx:.0f},{ty:.0f})，工作倍率 ({self.gain_x:.2f},{self.gain_y:.2f})。", detail=True,
            )

    def commit(self, runtime: RuntimeProtocol) -> None:
        # Limit each axis to one regional vote per verified cast.
        for idx, (xy, value) in self._regions.items():
            (self.x, self.y)[idx].record_region(xy, value)
        self.profile.commit(runtime, self.x, self.y)

    def track_local(self, target: _TrackedFish, ret: CastReticle, now: float) -> FishShadow | None:
        # Never chain template matches, classify gold, or verify release with a crop.
        allow = not self._local_used
        self._local_used = False
        if (not allow or self._before is None or self._after is None or self.shift is None
                or math.hypot(*self.shift) > 4 or target.is_gold or not target.live_synced
                or now - target.last_seen_at > 0.42 or ret.state != 'miss'):
            return None
        prev = self._history.prev_ret
        if prev is None or min(math.hypot(target.x - r.cx, target.y - r.cy) for r in (prev, ret)) < 115:
            return None
        x, y = round(target.x / 2), round(target.y / 2)
        if not 48 <= x < 592 or not 48 <= y < 312:
            return None
        patch = self._before[y-12:y+12, x-16:x+16]
        if patch.std() < 6 or patch[8:16, 10:22].mean() > patch.mean() - 4:
            return None
        scores = cv2.matchTemplate(self._after[y-40:y+40, x-44:x+44], patch, cv2.TM_CCOEFF_NORMED)
        _, peak, _, (i, j) = cv2.minMaxLoc(scores)
        scores[max(0,j-6):j+7, max(0,i-6):i+7] = -1
        if peak < 0.84 or peak - float(scores.max()) < 0.08:
            return None
        dx, dy = (i - 28) * 2, (j - 28) * 2
        if math.hypot(dx, dy) > 42 or math.hypot(target.x + dx - ret.cx, target.y + dy - ret.cy) < 85:
            return None
        self._local_used = True
        bx, by, w, h = target.box
        return FishShadow(target.x + dx, target.y + dy, target.area, (target.conf or 0) * 100,
                          (bx + dx, by + dy, w, h), 0.0, source=target.source)

    def predict_swim(
        self, ret: CastReticle, current: _TrackedFish, detections: list[FishShadow], now: float,
        water: Frame | None, runtime: RuntimeProtocol, *, failed_check: bool = False,
    ) -> None:
        """Estimate the fish displacement in the pre-command scene, not in raw screen space."""
        track = self.swim
        self.lead = (0.0, 0.0)
        origin, self._motion_origin = self._motion_origin, None
        if track is None:
            return
        def skip(reason: str) -> None:
            track.reset()
            runtime.log(f"鱼影预判跳过：{reason}。", detail=True)

        sample = self._history.motion_sample(ret)
        if origin is None or not origin.live_synced or sample is None or not self._sample_consumed:
            skip("缺少连续的有效观测")
            return
        if ret.state != 'miss' and not (failed_check and ret.state == 'hit'):
            skip("落点无效或已经锁定")
            return
        if current.last_seen_at != now or self._local_used:
            skip("未重新检测到当前鱼影")
            return
        if current.is_gold or origin.is_gold or self.bank is not None or self.is_clamped(ret):
            skip("金色鱼影、贴岸或移动受限")
            return
        dt = now - origin.last_seen_at
        if not 0.05 <= dt <= 0.75:
            skip("观测间隔超出范围")
            return
        close = [f for f in detections if math.hypot(f.cx-current.x, f.cy-current.y) <= 110]
        if (len(close) != 1 or math.hypot(close[0].cx-current.x, close[0].cy-current.y) > 1
                or not 0.55 * origin.area <= close[0].area_px <= 1.8 * origin.area):
            skip("附近多目标或鱼影大小突变")
            return
        if close[0].bank_offset is not None:
            skip("贴岸保护")
            return
        dx, dy, rx, ry = sample
        inferred = self.shift is None
        if self.shift is not None:
            sx, sy = self.shift
        else:
            # Infer pan from the applied command only on previously learned axes.
            # Never feed this measurement back into the relative gain estimator.
            if not self.x.ready or not self.y.ready:
                skip("背景配准失败且倍率尚未确认")
                return
            if math.hypot(rx, ry) < 8:
                skip("无法确认输入响应")
                return
            gx, gy = self._sent_gains
            ex, ey = dx / gx, dy / gy
            sx, sy = rx - ex, ry - ey
            if (math.hypot(sx, sy) > 125 or math.hypot(ex, ey) > 300
                    or rx * ex + ry * ey < 0.15 * (ex * ex + ey * ey)):
                skip("镜头偏移或输入响应不可信")
                return
            self._reference = None
        tx, ty = current.x - origin.x - sx, current.y - origin.y - sy
        if failed_check:
            # A new fish near the ring is not necessarily the one we followed.
            # Reject swaps in the motion-compensated frame, including a second
            # plausible fish near the old projected position.
            radius = min(135.0, 14.0 + dt * 220.0)
            if (math.hypot(tx, ty) > radius or sum(
                math.hypot(f.cx - origin.x - sx, f.cy - origin.y - sy) <= radius for f in detections
            ) != 1):
                skip("复核目标跳变或身份不明")
                return
        previous = track.ahead
        track.update(tx, ty, dt, latency=dt * 0.85, inferred=inferred)
        if track.samples:
            self.lead = safe_lead(water, current.x, current.y, track.ahead)
            if self.lead == (0.0, 0.0):
                skip("预判路径靠岸或缺少可靠水域")
                return
        elif previous == (0.0, 0.0):
            skip("静止、速度过低或位移异常")
            return
        if track.samples or previous != (0.0, 0.0):
            state = '停游/降级' if not track.samples else '起游' if track.samples == 1 else '直游'
            runtime.log(
                f"鱼影运动预判[{state}] 来源={'倍率推算' if inferred else '背景配准'}，"
                f"间隔 {dt * 1000:.0f}ms，净位移 ({tx:.1f},{ty:.1f})，"
                f"提前 ({self.lead[0]:.1f},{self.lead[1]:.1f})，上次提前量与本帧位移差 "
                f"{math.hypot(tx-previous[0], ty-previous[1]):.1f}px。", detail=True,
            )

    def resume_recheck(
        self, frame: Frame, ret: CastReticle, current: _TrackedFish, detections: list[FishShadow],
        water: Frame | None, runtime: RuntimeProtocol,
    ) -> None:
        """Consume a failed verification frame exactly once, independently of gain learning."""
        if self.swim is None:
            self.clear_history()
            return
        # The camera may have moved since the preview. Re-register the actual
        # recheck frame against the pre-input scene, not against the preview.
        prev = self._history.prev_ret
        self.shift = None
        if prev is not None and self._before is not None:
            self.shift = camera_shift(self._before, scene_sample(frame), (prev.cx, prev.cy))
        self.predict_swim(ret, current, detections, current.last_seen_at, water, runtime, failed_check=True)
        self._clear_input()

    def update_lead(self, old: _TrackedFish, new: _TrackedFish, now: float) -> None:
        self.lead = (0.0, 0.0)
        if (new.last_seen_at != now or new.vel_samples < 2 or new.vel_samples <= old.vel_samples
                or self._local_used or new.is_gold
                or self.shift is None or math.hypot(*self.shift) > 4 or new.speed < 24):
            return
        dx, dy = new.x - old.x, new.y - old.y
        if dx * old.vx + dy * old.vy < 0.85 * max(1, math.hypot(dx, dy) * old.speed):
            return
        seconds = min(0.22, max(0.06, (now - old.last_seen_at) * 0.65), 20.0 / new.speed)
        self.lead = (new.vx * seconds, new.vy * seconds)

    def approach_move(
        self, ret: CastReticle, aim_x: float, aim_y: float, dist: float, *,
        direct: bool = False, center: bool = False,
    ) -> tuple[int, int]:
        probing = direct and self._probe_first
        self._probe_first = False
        ex, ey = aim_x - ret.cx, aim_y - ret.cy
        if self.bank is not None:
            # Do not add a lead or a learned float bias back toward land.
            ex += self.bank[0]
            ey += self.bank[1]
        elif not center and dist > 50:
            bx, by = self.profile.landing_bias()
            ex += self.lead[0] - bx
            ey += self.lead[1] - by
        self.gain_x = self.x.gain_at(ret.cx, ret.cy)
        self.gain_y = self.y.gain_at(ret.cx, ret.cy) / self._vertical_scale

        def command(error: float, gain: float, axis: AxisResponse, chunk: int, probe: int, fine: int) -> int:
            ready = axis.ready
            if direct and ready and not probing:
                fraction, limit = (0.94, 4 * chunk) if axis.relative_only else (0.985, 10 * chunk)
            elif direct:
                # Scale the first sample for the native resolution. A failed long
                # cast always gets a short recovery probe, even on a 4K display.
                fraction, limit = 0.60, round(probe * (1 if probing else self.profile.scale))
            elif dist > _CAST_DIRECT_MIN_DISTANCE:
                # At high gains one legal input may move the ring only 6px.
                fraction = 0.92 if ready else 0.80
                limit = min(3 * chunk, max(chunk, round(60 * gain))) if ready else chunk
            else:
                fraction = 0.88 if center or ready else 0.68
                limit = min(2 * chunk, max(chunk, round(30 * gain))) if ready else min(chunk, round(fine * self.profile.scale))
            limit = int(min(limit, chunk * self.chunk_budget))
            return max(-limit, min(limit, round(error * gain * fraction)))

        move = (command(ex, self.gain_x, self.x, 460, 320, 180),
                command(ey, self.gain_y, self.y, 260, 240, 145))
        if self.swim is not None and self.lead != (0.0, 0.0) and not center and dist > 50 and self.bank is None:
            # Log the difference after clipping, not just the requested lead.
            self._lead_input = (
                move[0] - command(ex - self.lead[0], self.gain_x, self.x, 460, 320, 180),
                move[1] - command(ey - self.lead[1], self.gain_y, self.y, 260, 240, 145),
            )
        return move


@dataclass
class _CastResponse:
    """Track one outstanding move, independently of camera animation and prior moves."""

    deadline: float
    near: bool
    samples: int = 0
    first_pixels: Frame | None = None
    frame_updated: bool = False
    checked_target: bool = False

    def observe(self, frame: Frame) -> None:
        self.samples += 1
        if self.frame_updated:
            return
        pixels = frame[::16, ::16]
        if self.first_pixels is None:
            self.first_pixels = pixels.copy()  # Capture buffers can be reused.
        elif not np.array_equal(self.first_pixels, pixels):
            self.frame_updated = True


@dataclass
class _AimEvidence:
    """Observational frames and ring diagnostics accumulated across one aiming attempt."""

    last_frame: Frame
    last_aim_frame: Frame | None = None
    last_ret: CastReticle | None = None
    ret_seq: int = 0
    drop_xy: tuple[int, int] | None = None
    best_ring_diag: tuple[float, int, int] = (0.0, 99, 0)
    hit_ring_diag: tuple[float, int, int] | None = None
    last_miss_frame: Frame | None = None
    last_miss_xy: tuple[int, int] | None = None
    last_red_frame: Frame | None = None
    last_red_xy: tuple[int, int] | None = None
    rejected_sources: list[str] = field(default_factory=list)

    def observe_reticle(self, frame: Frame, ret: CastReticle) -> None:
        if ret.state in ("hit", "miss"):
            self.drop_xy = (ret.cx, ret.cy)
            if ret.state == "miss":
                self.last_miss_frame = frame
                self.last_miss_xy = (ret.cx, ret.cy)
            if ret.coverage > self.best_ring_diag[0] or (
                abs(ret.coverage - self.best_ring_diag[0]) < 0.02
                and ret.transitions < self.best_ring_diag[1]
            ):
                self.best_ring_diag = (ret.coverage, ret.transitions, ret.inner_bright)
        elif ret.state == "red":
            self.record_red(frame, ret)

    def record_hit(self, frame: Frame, ret: CastReticle) -> None:
        self.last_frame = frame
        self.last_aim_frame = frame
        self.drop_xy = (ret.cx, ret.cy)
        self.hit_ring_diag = (ret.coverage, ret.transitions, ret.inner_bright)

    def record_red(self, frame: Frame, ret: CastReticle) -> None:
        self.last_red_frame = frame
        self.last_red_xy = (ret.cx, ret.cy)

    def final_ring_diag(self) -> tuple[float, int, int] | None:
        return self.hit_ring_diag or (self.best_ring_diag if self.best_ring_diag[0] > 0.0 else None)

    def build_result(
        self,
        status: str,
        frame: Frame | None,
        *,
        cancel_reason: str | None = None,
        target: _TrackedFish | None = None,
        clear_target_source: bool = False,
        released_at: float | None = None,
    ) -> AimResult:
        return AimResult(
            status,
            frame,
            self.drop_xy,
            cancel_reason=cancel_reason,
            target_source=None if (target is None or clear_target_source) else target.source,
            rejected_sources=tuple(self.rejected_sources),
            aim_frame=self.last_aim_frame,
            ring_diag=self.final_ring_diag(),
            miss_frame=self.last_miss_frame,
            miss_xy=self.last_miss_xy,
            red_frame=self.last_red_frame,
            red_xy=self.last_red_xy,
            target_box=target.box if target is not None else None,
            target_conf=target.conf if target is not None else None,
            target_is_gold=target.is_gold if target is not None else False,
            released_at=released_at,
        )


@dataclass(frozen=True)
class _ExitHitLocked:
    ret: CastReticle
    aim_frame: Frame
    target: _TrackedFish | None


@dataclass(frozen=True)
class _ExitNeedCancelPull:
    reason: str
    abort_triggered: bool
    target: _TrackedFish | None


@dataclass(frozen=True)
class _ExitStaminaExhausted:
    frame: Frame


@dataclass(frozen=True)
class _ExitUserStopped:
    frame: Frame


_LoopExit = (
    _ExitHitLocked
    | _ExitNeedCancelPull
    | _ExitStaminaExhausted
    | _ExitUserStopped
)


@dataclass(frozen=True)
class _ReleaseCastNow:
    kind: Literal["hit_cast", "fallback_cast"]
    frame: Frame
    target: _TrackedFish | None
    clear_target_source: bool = False


@dataclass(frozen=True)
class _ReleaseCancelled:
    reason: str
    on_red: bool
    target: _TrackedFish | None


@dataclass(frozen=True)
class _ReleaseStamina:
    frame: Frame


@dataclass(frozen=True)
class _ReleaseStopped:
    frame: Frame


_ReleasePlan = _ReleaseCastNow | _ReleaseCancelled | _ReleaseStamina | _ReleaseStopped


def _refresh_phase_from_scan(
    phase: _AwaitingTarget | _ApproachTarget | _MicroProbing,
    ret: CastReticle,
    all_fishes: list[FishShadow],
    now_t: float,
    *,
    track_coastal_target: bool,
    quality_policy: str,
    runtime: RuntimeProtocol,
    bg_shift: tuple[float, float] = (0.0, 0.0),
) -> _AimPhase:
    """Update the tracked fish target and velocity estimate from a camera-compensated scan."""
    if math.hypot(bg_shift[0], bg_shift[1]) >= 2.0:
        if isinstance(phase, _ApproachTarget):
            phase = replace(phase, target=phase.target.shifted(bg_shift[0], bg_shift[1]))
        elif isinstance(phase, _MicroProbing):
            phase = replace(
                phase,
                target=phase.target.shifted(bg_shift[0], bg_shift[1]),
                anchor=(phase.anchor[0] + bg_shift[0], phase.anchor[1] + bg_shift[1]),
            )
    fishes = select_fish_shadows(all_fishes, quality_policy)
    current = _phase_target(phase)
    prev_clamped = phase.clamped_streak if isinstance(phase, _ApproachTarget) else 0
    snap_miss_updated = current

    if track_coastal_target and current is not None:
        xy = (current.x, current.y)
        dt_f = now_t - current.last_seen_at
        radius = _CAST_TARGET_SNAP_RADIUS if current.first_live_snap else _fish_tracking_radius(dt_f)
        matched = match_fish_shadow(fishes, xy, max_distance=radius, is_gold=current.is_gold)
        if matched is None and current.first_live_snap:
            # Entering LMB aiming pans/zooms the camera, which can shift edge/corner
            # pre-aim targets by > _CAST_TARGET_SNAP_RADIUS toward screen center.
            # If the stale pre-aim neighborhood stays empty for 2 consecutive frames
            # while a quality-compatible live fish is visible on the locked aiming
            # camera, re-anchor instead of clamping onto stale corner coordinates.
            next_miss = current.first_snap_miss_streak + 1
            if next_miss >= 2:
                require_gold_reanchor = current.is_gold or quality_policy == "gold_only"
                reanchor = match_fish_shadow(
                    fishes,
                    xy,
                    max_distance=_CAST_TARGET_CAMERA_SHIFT_REANCHOR_RADIUS,
                    is_gold=True if require_gold_reanchor else None,
                )
                if reanchor is not None:
                    matched = reanchor
                    prev_clamped = 0
                    snap_miss_updated = replace(current, first_snap_miss_streak=0)
                    runtime.log(
                        f"抛竿态镜头偏移较大，已重锚至当前画面鱼影（{int(reanchor.cx)},{int(reanchor.cy)}）继续瞄准。",
                        detail=True,
                    )
                else:
                    snap_miss_updated = replace(current, first_snap_miss_streak=next_miss)
            else:
                snap_miss_updated = replace(current, first_snap_miss_streak=next_miss)
        elif matched is not None:
            snap_miss_updated = replace(current, first_snap_miss_streak=0)
        if matched is None and current.is_gold and not current.first_live_snap:
            # The gold outline can flicker. Keep a close match without changing its grade.
            matched = match_fish_shadow(all_fishes, xy, max_distance=55.0)
        fishes = [matched] if matched is not None else []
        # Keep steering toward the last known target coordinates when live detection
        # momentarily drops (faint dusk fish, reticle occluding the fish before
        # first_live_snap, or surf shimmer): if the fish is still there, the reticle
        # will lock solid and cast; if it truly swam away, micro-probe/clamping cancels.

    next_phase: _AimPhase = phase
    if fishes:
        if _phase_first_live_snap(phase):
            # The coastal path has already matched the live detection to the
            # pre-aim target.
            picked = min(
                fishes,
                key=lambda f: (0 if f.is_gold else 1, math.hypot(f.cx - ret.cx, f.cy - ret.cy)),
            )
            live_target = _TrackedFish.from_live(picked, now_t)
            if isinstance(phase, _MicroProbing):
                next_phase = replace(phase, target=live_target)
            else:
                next_phase = _ApproachTarget(target=live_target, clamped_streak=prev_clamped)
        elif snap_miss_updated is not None:
            if quality_policy == "gold_priority" and not snap_miss_updated.is_gold and fishes[0].is_gold:
                next_phase = _ApproachTarget(
                    target=_TrackedFish.from_live(fishes[0], now_t),
                    clamped_streak=prev_clamped,
                )
            else:
                tx, ty = snap_miss_updated.x, snap_miss_updated.y
                nearest = min(fishes, key=lambda f: math.hypot(f.cx - tx, f.cy - ty))
                dt_f = now_t - snap_miss_updated.last_seen_at
                max_jump = _fish_tracking_radius(dt_f)
                if math.hypot(nearest.cx - tx, nearest.cy - ty) <= max_jump:
                    updated = snap_miss_updated.updated_from_match(nearest, now_t)
                    if any(
                        other is not nearest and other.is_gold == nearest.is_gold
                        and math.hypot(other.cx - tx, other.cy - ty) <= max_jump
                        for other in all_fishes
                    ):
                        updated = updated.with_cleared_velocity()
                    if isinstance(phase, _MicroProbing):
                        next_phase = replace(phase, target=updated)
                    else:
                        next_phase = _ApproachTarget(target=updated, clamped_streak=prev_clamped)
                elif ret.state == "red":
                    next_phase = _ApproachTarget(
                        target=_TrackedFish.from_live(fishes[0], now_t),
                        clamped_streak=prev_clamped,
                    )
                elif isinstance(phase, _MicroProbing):
                    next_phase = replace(phase, target=snap_miss_updated)
                else:
                    next_phase = _ApproachTarget(target=snap_miss_updated, clamped_streak=prev_clamped)
        else:
            next_phase = _ApproachTarget(target=_TrackedFish.from_live(fishes[0], now_t))
    elif quality_policy == "gold_only" and snap_miss_updated is not None and all_fishes:
        # Keep tight continuity tracking (<= 75 px) on an already-confirmed gold fish
        # if its golden rim momentarily flickers out for a single frame, without jumping
        # to unrelated ordinary fish elsewhere in the ocean.
        tx, ty = snap_miss_updated.x, snap_miss_updated.y
        nearest_any = min(all_fishes, key=lambda f: math.hypot(f.cx - tx, f.cy - ty))
        updated_gold = (
            snap_miss_updated.updated_from_match(nearest_any, now_t, preserve_metadata=True)
            if math.hypot(nearest_any.cx - tx, nearest_any.cy - ty) <= 75.0
            else snap_miss_updated
        )
        if isinstance(phase, _MicroProbing):
            next_phase = replace(phase, target=updated_gold)
        else:
            next_phase = _ApproachTarget(target=updated_gold, clamped_streak=prev_clamped)
    elif snap_miss_updated is not None:
        if isinstance(phase, _MicroProbing):
            next_phase = replace(phase, target=snap_miss_updated)
        else:
            next_phase = _ApproachTarget(target=snap_miss_updated, clamped_streak=prev_clamped)

    # Never extrapolate from an occluded shadow.
    if isinstance(next_phase, (_ApproachTarget, _MicroProbing)):
        return replace(next_phase, target=next_phase.target.after_scan(now_t))
    return next_phase


class _ReticleServoLike(Protocol):
    """Behavior shared by the legacy and independent reticle servos.

    The independent servo does not inherit the legacy implementation, but the
    shared steering/cancel helpers only depend on this structural contract.
    """

    flick: bool
    gain_x: float
    gain_y: float
    calibrated: bool
    trial: FlickTrial | None
    move_seq: int
    chunk_budget: float

    def predict_hint(self) -> tuple[int, int] | None: ...
    def clear_history(self) -> None: ...
    def calibrate(self, ret: CastReticle, *, direct: bool = False) -> None: ...
    def awaiting_response(self, ret: CastReticle, *, near: bool = False) -> bool: ...
    def response_detail(self, ret: CastReticle, count: int) -> str: ...
    def crossed_target(self, ret: CastReticle, target: _TrackedFish) -> bool: ...
    def is_clamped(self, ret: CastReticle, *, bg_shift: tuple[float, float] = (0.0, 0.0)) -> bool: ...
    def has_motion_sample(self, ret: CastReticle) -> bool: ...
    def limit_time(self, remaining: float) -> None: ...
    def send_single(
        self,
        controller: object,
        ret: CastReticle,
        dx: int,
        dy: int,
        *,
        move_fn: Callable[..., object],
    ) -> object: ...
    def send_split(
        self,
        controller: object,
        ret: CastReticle,
        dx: int,
        dy: int,
        *,
        move_fn: Callable[..., object],
        near: bool = False,
        between_chunks: Callable[[], None] | None = None,
    ) -> object: ...
    def approach_move(
        self,
        ret: CastReticle,
        aim_x: float,
        aim_y: float,
        dist: float,
        *,
        direct: bool = False,
        center: bool = False,
    ) -> tuple[int, int]: ...
    def probe_move(self, ret: CastReticle, phase: _MicroProbing) -> tuple[int, int]: ...
    def try_nudge_with_rollback(
        self,
        runtime: RuntimeProtocol,
        ret: CastReticle,
        dx: int,
        dy: int,
        *,
        detect_reticle: Callable[[Frame, tuple[int, int] | None], CastReticle | None],
        move_fn: Callable[..., object],
        accept_post: Callable[[CastReticle], bool],
        accept_back: Callable[[CastReticle], bool],
    ) -> _NudgeOutcome: ...


def _update_clamp_state(
    phase: _AimPhase,
    ret: CastReticle,
    servo: _ReticleServoLike,
    *,
    runtime: RuntimeProtocol,
    bg_shift: tuple[float, float] = (0.0, 0.0),
) -> _AimPhase | _ExitNeedCancelPull:
    """Detect max cast-radius clamping when a large move barely budges the reticle."""
    if not servo.has_motion_sample(ret):
        return phase
    clamped = servo.is_clamped(ret, bg_shift=bg_shift)
    if isinstance(phase, _MicroProbing):
        stuck_steps = phase.stuck_steps + 1 if clamped else 0
        if stuck_steps >= 3:
            runtime.log(
                "微扫探测期间抛竿落点连续未移动（达最大抛竿半径），放弃该目标继续巡逻。",
                detail=True,
            )
            return _ExitNeedCancelPull(reason="out_of_range", abort_triggered=False, target=phase.target)
        return replace(phase, stuck_steps=stuck_steps)

    if isinstance(phase, _ApproachTarget):
        clamped_streak = phase.clamped_streak + 1 if clamped else 0
        if clamped_streak >= 3:
            runtime.log("抛竿落点已达最大抛竿半径仍未命中目标鱼影，放弃该目标继续巡逻。", detail=True)
            return _ExitNeedCancelPull(reason="out_of_range", abort_triggered=False, target=phase.target)
        return replace(phase, clamped_streak=clamped_streak)

    return phase


@dataclass(frozen=True)
class _SteeringMove:
    phase: _AimPhase
    move: tuple[int, int] | None
    direct: bool = False


def _compute_steering_step(
    phase: _AimPhase,
    ret: CastReticle,
    servo: _ReticleServoLike,
    *,
    predictive_lead: bool,
    evidence: _AimEvidence,
    runtime: RuntimeProtocol,
    direct_first_move: bool = False,
    adaptive_lead: tuple[float, float] = (0.0, 0.0),
    suppress_micro_probe: bool = False,
) -> _SteeringMove | _LoopExit:
    """Advance `_AimPhase` by one tick and compute the reticle delta (or loop exit)."""
    if isinstance(phase, _AwaitingTarget):
        return _ExitNeedCancelPull(reason="target_lost", abort_triggered=False, target=None)

    active: _ApproachTarget | _MicroProbing = phase
    target = active.target
    dist = math.hypot(target.x - ret.cx, target.y - ret.cy)
    # A red ring already on the centroid still needs a way back to water.
    following = predictive_lead and target.moving and (ret.state != "red" or dist >= 3.0)
    if (
        isinstance(active, _MicroProbing)
        and (following or math.hypot(target.x - active.anchor[0], target.y - active.anchor[1]) > 48.0)
    ):
        active = _ApproachTarget(target=target, clamped_streak=0)

    adaptive_x, adaptive_y = adaptive_lead
    if suppress_micro_probe and isinstance(active, _MicroProbing):
        active = _ApproachTarget(target=target, clamped_streak=0)
    dist = math.hypot(target.x + adaptive_x - ret.cx, target.y + adaptive_y - ret.cy)
    in_micro_probe = isinstance(active, _MicroProbing) and ret.state in ("miss", "red")
    start_micro_probe = (
        not following
        and isinstance(active, _ApproachTarget)
        and dist <= 34.0
        and ret.state in ("miss", "red")
        and not suppress_micro_probe
    )

    if in_micro_probe or start_micro_probe:
        # Reticle reached the candidate centroid yet stayed dashed (or red on a bank edge).
        # Perform a continuous 6-direction 360-deg absolute-coordinate hex micro-probe
        # around `anchor` (1.35x radius for large fish >= 450 px or red-edge escape) so
        # off-center fish heads / adjacent water pockets lock without stalling until timeout.
        if isinstance(active, _MicroProbing):
            if (isinstance(servo, _AdaptiveReticleServo) and target.first_live_snap and not target.live_synced
                    and target.first_snap_miss_streak >= 3 and active.step >= 1):
                # The full unmasked aiming scans never saw the pre-hold target.
                # Keep the inward correction and one probe, but do not spend the
                # rest of the deadline sweeping a pre-pan screen coordinate.
                runtime.log("瞄准镜头下连续未重获鱼影，停止按旧位置微扫。", detail=True)
                return _ExitNeedCancelPull(reason="on_target_miss", abort_triggered=False, target=target)
            probing = replace(active, step=active.step + 1)
        else:
            probing = _MicroProbing(
                target=target,
                anchor=(float(target.x), float(target.y)),
                scale=1.35 if (target.area >= 450 or ret.state == "red") else 1.0,
                step=1,
                stuck_steps=0,
            )
            # On a red bank, only center if the segmentation supplies an offset into water.
            if isinstance(servo, _AdaptiveReticleServo) and servo.bank is not None:
                dx, dy = servo.bank
                gap = math.hypot(target.x + dx - ret.cx, target.y + dy - ret.cy)
                if gap > 6:
                    move = servo.approach_move(ret, target.x, target.y, dist, center=True)
                    return _SteeringMove(phase=replace(probing, step=0), move=move)
            elif servo.flick and ret.state == "miss" and dist > 6.0:
                # Prioritize centering over a wide probe, even on slower devices.
                move = servo.approach_move(ret, target.x, target.y, dist, center=True)
                return _SteeringMove(phase=replace(probing, step=0), move=move)
        if probing.step > len(_MICRO_SWEEP_OFFSETS):
            best = evidence.best_ring_diag
            runtime.log(
                "抛竿落点已环绕目标 6 方向微扫但虚线未变实线，判定并非真鱼影，取消抛竿继续巡逻"
                f"（最佳 cov={best[0]:.2f}, tr={best[1]}, ib={best[2]}, 面积={target.area}）。",
                detail=True,
            )
            return _ExitNeedCancelPull(reason="on_target_miss", abort_triggered=False, target=target)
        return _SteeringMove(phase=probing, move=servo.probe_move(ret, probing))

    direct = (
        direct_first_move and target.live_synced and isinstance(phase, _ApproachTarget)
        and dist > _CAST_DIRECT_MIN_DISTANCE
    )
    # Keep the first flick and its crossing test on the same physical target.
    lead_x, lead_y = target.lead_offset(enabled=following and not direct and ret.state == "miss")
    lead_x += adaptive_x
    lead_y += adaptive_y
    if lead_x or lead_y:
        runtime.log(
            f"移动鱼纠偏：速度 ({target.vx:.1f},{target.vy:.1f})px/s，提前量 ({lead_x:.1f},{lead_y:.1f})px。",
            detail=True,
        )
    move = servo.approach_move(ret, target.x + lead_x, target.y + lead_y, dist, direct=direct)
    if getattr(servo, "_last_route_detoured", False):
        # Independent aim took a safe waypoint around the unreachable centre;
        # this must not be treated as a direct first-hit attempt.
        direct = False
    if move == (0, 0) and (lead_x or lead_y):
        # Already at the intercept. Reobserve instead of sending an empty command.
        return _SteeringMove(phase=active, move=None)
    return _SteeringMove(phase=active, move=move, direct=direct)


def _execute_cancel_pull(
    exit_state: _ExitNeedCancelPull,
    *,
    runtime: RuntimeProtocol,
    servo: _ReticleServoLike,
    evidence: _AimEvidence,
    detect_reticle: Callable[[Frame, tuple[int, int] | None], CastReticle | None],
    move_fn: Callable[..., object],
    ocean_side: str | None,
    cancel_direction: str | None,
    verify_fish_before_release: bool,
    quality_policy: str,
    track_coastal_target: bool,
) -> _ReleasePlan:
    """Drag reticle onto dry land (`red`) before release, allowing safe opportunistic hits."""
    reason = exit_state.reason
    target = exit_state.target
    debug_hud.update_fishing(
        phase="retreating",
        phase_label="取消抛竿 · 回拉落点",
        detail=f"瞄准未命中 ({reason})，正将落点拖回岸上取消",
        clear_timer=True,
        fish_shadow={
            "state": "retreating",
            "retreat_reason": reason,
        },
        force=True,
    )

    def _accept_pull_hit(r_cand: CastReticle | None) -> tuple[bool, bool]:
        if (
            verify_fish_before_release
            or exit_state.abort_triggered
            or reason == "target_lost"
            or r_cand is None
            or r_cand.state != "hit"
            or quality_policy == "gold_only"
        ):
            return (False, False)
        near_target = (
            target is not None
            and math.hypot(r_cand.cx - target.x, r_cand.cy - target.y) <= 110.0
        )
        if (
            track_coastal_target
            or reason in ("out_of_range", "on_target_miss")
            or (target is not None and target.is_gold)
        ) and not near_target:
            return (False, False)
        clear_source = False
        if reason == "on_target_miss":
            if target is not None:
                evidence.rejected_sources.append(target.source)
            clear_source = True
        return (True, clear_source)

    move_seq = getattr(servo, "move_seq", evidence.ret_seq)
    if evidence.last_ret and evidence.last_ret.state == "red" and evidence.ret_seq != move_seq:
        evidence.last_frame = runtime.capture()
        evidence.last_ret = detect_reticle(evidence.last_frame, (evidence.last_ret.cx, evidence.last_ret.cy))
        evidence.ret_seq = move_seq
    # Already safely on dry land (`red`): release immediately instead of dragging blind
    # (which on narrow ponds can pull a red reticle back into water and accidentally cast).
    if evidence.last_ret is not None and evidence.last_ret.state == "red":
        evidence.record_red(evidence.last_frame, evidence.last_ret)
        return _ReleaseCancelled(reason=reason, on_red=True, target=target)

    # Drag reticle onto dry land (`red`) before release so unreachable casts cancel cleanly.
    # Pull both shoreward and back toward the player's feet so curved beaches & wading
    # positions reach dry land reliably within max cast radius.
    if cancel_direction == "down":
        for cancel_dx, cancel_dy in [(0, 240)] * 5:
            if runtime.stopped:
                return _ReleaseStopped(frame=evidence.last_frame)
            move_fn(runtime.controller, cancel_dx, cancel_dy, humanize=False)
            runtime.sleep(0.07)
            chk = runtime.capture()
            evidence.last_frame = chk
            r_chk = detect_reticle(chk, None)
            evidence.last_ret = r_chk
            accepted, clear_source = _accept_pull_hit(r_chk)
            if accepted and r_chk is not None:
                evidence.record_hit(chk, r_chk)
                runtime.log(
                    f"回拉取消途中抛竿落点实线命中鱼影（cov={r_chk.coverage:.2f}, tr={r_chk.transitions}），立即松手抛竿。",
                    detail=True,
                )
                return _ReleaseCastNow(
                    kind="hit_cast",
                    frame=chk,
                    target=target,
                    clear_target_source=clear_source,
                )
            if r_chk is not None and r_chk.state == "red":
                evidence.record_red(chk, r_chk)
                return _ReleaseCancelled(reason=reason, on_red=True, target=target)
        return _ReleaseCancelled(reason=reason, on_red=False, target=target)

    land_dir = 1 if ocean_side == "left" else -1
    # Choose mirrored points well onto dry sand while staying clear of the tool and chat HUD.
    land_tx = 640 + land_dir * 340
    r_hint = evidence.last_ret
    for attempt in range(7):
        land_ty = 570 if attempt < 4 else 630
        if runtime.stopped:
            return _ReleaseStopped(frame=evidence.last_frame)
        if r_hint is not None:
            ex_l = land_tx - r_hint.cx
            ey_l = land_ty - r_hint.cy
            drag_dx = int(max(-480, min(480, round(ex_l * servo.gain_x))))
            drag_dy = int(max(-260, min(260, round(ey_l * servo.gain_y))))
            if abs(drag_dx) < 35 and abs(drag_dy) < 35:
                # The near waypoint was still wet. Continue downward in the same lane.
                drag_dx, drag_dy = 0, 150
        else:
            drag_dx, drag_dy = land_dir * 260, 180
        for cdx, cdy in _split_reticle_move(drag_dx, drag_dy, max_dy_chunk=260):
            move_fn(runtime.controller, cdx, cdy, humanize=False)
        runtime.sleep(0.065)
        chk = runtime.capture()
        evidence.last_frame = chk
        r_chk = detect_reticle(chk, None)
        evidence.last_ret = r_chk
        r_hint = r_chk
        accepted, clear_source = _accept_pull_hit(r_chk)
        if accepted and r_chk is not None:
            evidence.record_hit(chk, r_chk)
            runtime.log(
                f"回拉取消途中抛竿落点实线命中鱼影（cov={r_chk.coverage:.2f}, tr={r_chk.transitions}），立即松手抛竿。",
                detail=True,
            )
            return _ReleaseCastNow(
                kind="hit_cast",
                frame=chk,
                target=target,
                clear_target_source=clear_source,
            )
        if r_chk is not None and r_chk.state == "red":
            evidence.record_red(chk, r_chk)
            return _ReleaseCancelled(reason=reason, on_red=True, target=target)
    return _ReleaseCancelled(reason=reason, on_red=False, target=target)


@dataclass(frozen=True)
class _RecheckContinue:
    """Recheck did not immediately cast; either re-aim after nudge/miss or continue steering."""

    phase: _AimPhase
    ret: CastReticle | None
    now_t: float
    sleep_s: float | None
    center_nudge_used: bool = False


_VerifiedHitOutcome = (
    _ExitHitLocked
    | _ExitNeedCancelPull
    | _ExitUserStopped
    | _RecheckContinue
)


@dataclass(frozen=True)
class _DirectHitConfirmed:
    exit_state: _ExitHitLocked
    center_nudge_used: bool = False


@dataclass(frozen=True)
class _DirectHitSlipped:
    center_nudge_used: bool = False


_DirectHitOutcome = _DirectHitConfirmed | _DirectHitSlipped


def _observe_flick(
    trial: FlickTrial,
    ret: CastReticle | None,
    fish: FishShadow | None,
    fishes: list[FishShadow],
    now: float,
    previous: _TrackedFish | None,
    shift: tuple[float, float],
    runtime: RuntimeProtocol,
    *,
    reset: bool = False,
    clamped: bool = False,
) -> None:
    """The tracking estimate guides association only. Always measure raw detections."""
    trial.frame_id += 1
    observation = None
    if reset:
        trial.epoch += 1
    if ret is not None and fish is not None and any(f is fish for f in fishes):
        anchor = (fish.cx, fish.cy)
        radius = _fish_tracking_radius(0)
        if previous is not None and not reset:
            anchor = (previous.x + shift[0], previous.y + shift[1])
            radius = _fish_tracking_radius(now - previous.last_seen_at)
        matches = [f for f in fishes if math.hypot(f.cx - anchor[0], f.cy - anchor[1]) <= radius]
        valid = len(matches) == 1 and matches[0] is fish
        if previous is not None and not reset and previous.is_gold != fish.is_gold:
            trial.epoch += 1
            valid = False
        observation = FlickObservation(trial.frame_id, now, trial.epoch, (ret.cx, ret.cy),
                                       (fish.cx, fish.cy), ret.state, valid)
    detail = trial.settle(observation, "限幅" if clamped else "")
    if detail:
        runtime.log(f"甩狙观测：{detail}", detail=True)


def _plan_verified_center_nudge(
    edge_x: float,
    edge_y: float,
    *,
    tracked: _TrackedFish | None,
    center_nudges_done: int,
    predictive_lead: bool,
) -> tuple[tuple[float, float] | None, float, bool]:
    """Decide whether a verified solid-ring lock should recenter before release.

    Returns ``(nudge_vector_px_or_None, step_fraction, skipped_moving)``.
    """
    edge_dist = math.hypot(edge_x, edge_y)
    is_moving = tracked is not None and tracked.moving
    if is_moving:
        assert tracked is not None
        lead_x, lead_y = tracked.lead_offset(enabled=predictive_lead)
        aim_x, aim_y = edge_x + lead_x, edge_y + lead_y
        aim_dist = math.hypot(aim_x, aim_y)
        close_moving = (
            edge_dist <= _COASTAL_CAST_MOVING_SKIP_MAX_OFFSET
            and aim_dist <= _COASTAL_CAST_MOVING_SKIP_MAX_OFFSET + 12.0
        )
        converging_moving = aim_dist <= _COASTAL_CAST_CENTER_MIN_OFFSET + 8.0
        if center_nudges_done >= 1 or close_moving or converging_moving:
            return (None, 0.0, edge_dist >= _COASTAL_CAST_CENTER_MIN_OFFSET)
        step = min(_COASTAL_CAST_CENTER_STEP_FRACTION, _COASTAL_CAST_CENTER_MAX_STEP / max(1.0, aim_dist))
        return ((aim_x * step, aim_y * step), step, False)

    if center_nudges_done >= _COASTAL_CAST_CENTER_MAX_NUDGES:
        return (None, 0.0, False)
    min_offset = (
        _COASTAL_CAST_CENTER_MIN_OFFSET
        if center_nudges_done == 0
        else _COASTAL_CAST_CENTER_SECOND_MIN_OFFSET
    )
    if edge_dist < min_offset:
        return (None, 0.0, False)
    base_frac = (
        _COASTAL_CAST_CENTER_STEP_FRACTION
        if center_nudges_done == 0
        else _COASTAL_CAST_CENTER_SECOND_STEP_FRACTION
    )
    step = min(base_frac, _COASTAL_CAST_CENTER_MAX_STEP / edge_dist)
    return ((edge_x * step, edge_y * step), step, False)


def _confirm_verified_hit(
    *,
    ret: CastReticle,
    phase: _AimPhase,
    now_t: float,
    aim_deadline: float,
    center_nudges_done: int,
    quality_policy: str,
    runtime: RuntimeProtocol,
    servo: _ReticleServoLike,
    evidence: _AimEvidence,
    detect_reticle: Callable[[Frame, tuple[int, int] | None], CastReticle | None],
    scan_fish: Callable[[Frame, tuple[float, float] | None, bool], list[FishShadow]],
    abort_check: Callable[[Frame, CastReticle | None], str | None] | None,
    move_fn: Callable[..., object],
    monotonic_fn: Callable[[], float],
    skip_center_nudge: bool = False,
    camera: _AimCameraMotionTracker | None = None,
    move_bg: tuple[float, float] = (0.0, 0.0),
    predictive_lead: bool = True,
    ocean_water: Callable[[], Frame | None] | None = None,
) -> _VerifiedHitOutcome:
    """Recheck a coastal solid-ring lock before release, nudging toward center if off-center."""
    cur_target = _phase_target(phase)
    preview_xy = (ret.cx, ret.cy)
    frame = runtime.capture()
    tracking = isinstance(servo, _AdaptiveReticleServo) and servo.swim is not None
    evidence.last_frame = frame
    evidence.last_aim_frame = frame
    captured_at = monotonic_fn()
    recheck_ret = detect_reticle(frame, preview_xy)
    evidence.last_ret = recheck_ret
    evidence.ret_seq = getattr(servo, "move_seq", evidence.ret_seq)
    if abort_check is not None:
        abort_reason = abort_check(frame, recheck_ret)
        if abort_reason:
            return _ExitNeedCancelPull(
                reason=str(abort_reason),
                abort_triggered=True,
                target=cur_target,
            )
    if runtime.stopped:
        return _ExitUserStopped(frame=frame)
    # Unlike ordinary tracking, don't mask the center of the landing ring.
    recheck_fish = scan_fish(frame, None, _phase_first_live_snap(phase))
    if runtime.stopped:
        return _ExitUserStopped(frame=frame)
    require_gold = (cur_target is not None and cur_target.is_gold) or quality_policy == "gold_only"
    compatible = [f for f in recheck_fish if not require_gold or f.is_gold]
    anchor = (recheck_ret.cx, recheck_ret.cy) if recheck_ret is not None else preview_xy
    nearby = match_fish_shadow(compatible, anchor, max_distance=_COASTAL_CAST_VERIFY_RADIUS)
    # Look for positive evidence that the fish moved outside the ring. Don't
    # treat a detector miss (the bright ring can cover the fish) as movement.
    relocated = nearby or match_fish_shadow(
        compatible, anchor, max_distance=_CAST_TARGET_SNAP_RADIUS,
    )
    wrong_quality = require_gold and match_fish_shadow(
        recheck_fish, anchor, max_distance=_COASTAL_CAST_VERIFY_RADIUS, is_gold=False,
    ) is not None
    drift = math.hypot(anchor[0] - preview_xy[0], anchor[1] - preview_xy[1])
    stable_lock = drift <= _COASTAL_CAST_RECHECK_DRIFT
    can_cast_without_detection = stable_lock and relocated is None and not wrong_quality
    locked = recheck_ret is not None and recheck_ret.state == "hit" and (nearby is not None or can_cast_without_detection)
    shift = move_bg
    if camera is not None:
        camera.observe(frame)
        move_bg = camera.move_shift
        shift = camera.consume_fish_shift()
    # The ring can pick up a different fish. Carry motion only across a
    # unique, camera-compensated match to the previous live shadow.
    tracked = None
    if relocated is not None and cur_target is not None and cur_target.live_synced:
        previous = cur_target.shifted(*shift)
        radius = _fish_tracking_radius(captured_at - previous.last_seen_at)
        matches = [f for f in compatible if math.hypot(f.cx - previous.x, f.cy - previous.y) <= radius]
        if len(matches) == 1 and matches[0] is relocated and previous.is_gold == relocated.is_gold:
            tracked = previous.updated_from_match(relocated, captured_at)
    first_hit = False
    trial = getattr(servo, "trial", None)
    if not isinstance(trial, FlickTrial):
        trial = None
    if trial:
        first_hit = bool(locked and trial.pending and trial.pending.direct)
        _observe_flick(
            trial, recheck_ret, nearby if locked else relocated, recheck_fish, captured_at,
            cur_target, shift, runtime, reset=not locked and relocated is not None,
            clamped=recheck_ret is not None and servo.is_clamped(recheck_ret, bg_shift=move_bg),
        )
        if first_hit:
            residual = None
            if nearby and trial.current and trial.current.association_valid:
                residual = (nearby.cx - anchor[0], nearby.cy - anchor[1])
            runtime.log(f"首段白实线命中，首段鱼影中心残差={residual}。", detail=True)
    if locked and recheck_ret is not None:
        confirmed_target = cur_target
        final_edge_dist: float | None = None
        if nearby is not None:
            if isinstance(servo, _AdaptiveReticleServo) and stable_lock:
                servo.observe_target(recheck_ret, nearby, recheck_fish, captured_at, runtime)
            edge_x, edge_y = nearby.cx - recheck_ret.cx, nearby.cy - recheck_ret.cy
            if isinstance(servo, _AdaptiveReticleServo) and servo.profile.mode == "pond" and nearby.bank_offset:
                # Keep a safe solid lock rather than centering back onto the grass.
                edge_x += nearby.bank_offset[0]
                edge_y += nearby.bank_offset[1]
            edge_dist = math.hypot(edge_x, edge_y)
            final_edge_dist = edge_dist
            if isinstance(servo, _AdaptiveReticleServo):
                # Keep the adaptive strategy's single, bounded correction on the observed fish.
                skipped_moving = False
                nudge_vec = None
                if center_nudges_done == 0 and edge_dist >= 28.0:
                    isolated = sum(math.hypot(f.cx - anchor[0], f.cy - anchor[1]) <= 125 for f in recheck_fish) == 1
                    step = servo.center_step(
                        (edge_x, edge_y), drift=drift, isolated=isolated,
                        ordinary=not require_gold and not nearby.is_gold and quality_policy == "all",
                        confidence=_ai_conf_of(nearby) or 0.0,
                    )
                    nudge_vec = (edge_x * step, edge_y * step)
            else:
                nudge_vec, _step_frac, skipped_moving = _plan_verified_center_nudge(
                    edge_x,
                    edge_y,
                    tracked=tracked,
                    center_nudges_done=center_nudges_done,
                    predictive_lead=predictive_lead,
                )
            if skipped_moving:
                runtime.log(f"复核仍锁定移动鱼（偏离 {edge_dist:.0f}px），跳过收心。", detail=True)
            if (
                nudge_vec is not None
                and not skip_center_nudge
                and monotonic_fn() + _COASTAL_CAST_CENTER_RECHECK_HEADROOM_S < aim_deadline
            ):
                dx = round(nudge_vec[0] * servo.gain_x)
                dy = round(nudge_vec[1] * servo.gain_y)
                next_phase = _ApproachTarget(target=tracked or _TrackedFish.from_live(nearby, captured_at))
                limit_time = getattr(servo, "limit_time", None)
                if callable(limit_time):
                    limit_time(aim_deadline - monotonic_fn())
                chunk_budget = getattr(servo, "chunk_budget", 1.0)
                chunks_x = chunks_y = chunk_budget
                settle_s = _CAST_AIM_STEP_SETTLE_S
                if isinstance(servo, _AdaptiveReticleServo):
                    servo.clear_history()
                    chunks_x = min(chunks_x, 3 if servo.x.ready else 1)
                    chunks_y = min(chunks_y, 5 if servo.y.ready else 1)
                    settle_s = servo.profile.settle_s
                    if abs(dx) > 460 or abs(dy) > 260:
                        settle_s = max(0.115, settle_s)
                dx = int(max(-460 * chunks_x, min(460 * chunks_x, dx)))
                dy = int(max(-260 * chunks_y, min(260 * chunks_y, dy)))
                send_split = getattr(servo, "send_split", None)
                if callable(send_split):
                    sent = send_split(
                        runtime.controller, recheck_ret, dx, dy, move_fn=move_fn, near=True,
                        between_chunks=lambda: runtime.sleep(_CAST_CHUNK_GAP_S),
                    )
                else:
                    servo.send_single(runtime.controller, recheck_ret, int(dx), int(dy), move_fn=move_fn)
                    sent = (dx, dy)
                if sent == (0, 0):
                    evidence.record_hit(frame, recheck_ret)
                    return _ExitHitLocked(ret=recheck_ret, aim_frame=frame, target=next_phase.target)
                if tracked is not None and tracked.moving and not isinstance(servo, _AdaptiveReticleServo):
                    runtime.log(
                        f"抛竿前收心（移动鱼）：偏离 {edge_dist:.0f}px，带提前量微调后重新确认。",
                        detail=True,
                    )
                else:
                    runtime.log(
                        f"抛竿前收心：鱼影偏离落点中心 {edge_dist:.0f}px（第 {center_nudges_done + 1} 次），微调后重新确认。",
                        detail=True,
                    )
                return _RecheckContinue(
                    phase=next_phase,
                    ret=recheck_ret,
                    now_t=now_t,
                    sleep_s=settle_s,
                    center_nudge_used=True,
                )
            confirmed_target = _TrackedFish.from_live(nearby, now_t)
        if isinstance(servo, _AdaptiveReticleServo):
            offset = f"{nearby.cx - anchor[0]:.0f},{nearby.cy - anchor[1]:.0f}" if nearby else "未检出"
            runtime.log(f"自适应松手复核：落点 {anchor}，鱼影相对中心 ({offset})，帧间漂移 {drift:.1f}px。", detail=True)
        if first_hit:
            runtime.log("甩狙无需收心直接命中。", detail=True)
        evidence.record_hit(frame, recheck_ret)
        runtime.log(
            f"抛竿前复核：白实线附近仍有目标鱼影（偏离 {final_edge_dist:.0f}px），松手抛竿。"
            if final_edge_dist is not None
            else "抛竿前复核：鱼影未单独检出，但白实线仍锁定，松手抛竿。",
            detail=True,
        )
        return _ExitHitLocked(ret=recheck_ret, aim_frame=frame, target=confirmed_target)

    # Continue within the original deadline, preserving only verified motion.
    next_phase = phase
    next_now = now_t
    if relocated is not None:
        reanchored = tracked or _TrackedFish.from_live(relocated, captured_at)
        next_phase = _ApproachTarget(target=reanchored)
        next_now = reanchored.last_seen_at
        runtime.log("抛竿前复核未锁定目标，重新定位鱼影继续瞄准。", detail=True)
    elif isinstance(phase, (_ApproachTarget, _MicroProbing)):
        next_phase = _ApproachTarget(target=phase.target.shifted(*shift).with_cleared_velocity())
    # Pause on hit, resume only when the failed recheck supplies a fresh fish.
    if (isinstance(servo, _AdaptiveReticleServo) and tracking and relocated is not None
            and recheck_ret is not None and recheck_ret.state in ("hit", "miss")
            and isinstance(next_phase, _ApproachTarget) and stable_lock):
        water = relocated.lead_water if servo.profile.mode == "pond" else (ocean_water() if ocean_water else None)
        servo.resume_recheck(frame, recheck_ret, next_phase.target, recheck_fish, water, runtime)
        servo.bank = relocated.bank_offset
    else:
        if tracking:
            runtime.log("鱼影预判跳过：复核无连续目标或落点漂移过大。", detail=True)
        servo.clear_history()
    return _RecheckContinue(
        phase=next_phase,
        ret=recheck_ret,
        now_t=next_now,
        sleep_s=0.065 if recheck_ret is None else None,
    )


def _confirm_direct_hit(
    *,
    frame: Frame,
    ret: CastReticle,
    cur_target: _TrackedFish | None,
    now_t: float,
    track_coastal_target: bool,
    center_nudges_done: int,
    runtime: RuntimeProtocol,
    servo: _ReticleServoLike,
    evidence: _AimEvidence,
    detect_reticle: Callable[[Frame, tuple[int, int] | None], CastReticle | None],
    move_fn: Callable[..., object],
) -> _DirectHitOutcome:
    """Confirm a direct solid-ring lock with optional bounded center/lead nudge & rollback."""
    center_used = False

    # When a live AI fish center has been observed on THIS locked aiming camera AND
    # mouse gain is calibrated for this PC, if the reticle caught off-center on
    # the solid lock (14-110 px away), apply ONE bounded center-nudge with instant
    # rollback if it ever slips off the solid ring. Never nudge toward stale pre-aim
    # coordinates before the aiming camera has re-anchored (`live_synced`).
    if (
        center_nudges_done == 0
        and cur_target is not None
        and cur_target.live_synced
        and servo.calibrated
        and cur_target.source in ("ai_fish", "ai_gold")
        and (now_t - cur_target.last_seen_at) <= 0.45
    ):
        edge_dx = cur_target.x - ret.cx
        edge_dy = cur_target.y - ret.cy
        edge_dist = math.hypot(edge_dx, edge_dy)
        lower_left_target = (
            track_coastal_target
            and cur_target.x < PLAYER_SCREEN_CENTER[0]
            and cur_target.y > PLAYER_SCREEN_CENTER[1]
        )
        nudge_limit = 90.0 if lower_left_target else 78.0
        if 14.0 < edge_dist <= nudge_limit:
            center_used = True
            step_frac = min(45.0, edge_dist * 0.80) / edge_dist
            cdx = int(max(-240, min(240, round(edge_dx * step_frac * servo.gain_x))))
            cdy = int(max(-180, min(180, round(edge_dy * step_frac * servo.gain_y))))
            if abs(cdx) >= 10 or abs(cdy) >= 10:
                tx_snap, ty_snap = cur_target.x, cur_target.y
                rx_snap, ry_snap = ret.cx, ret.cy
                nudge_res = servo.try_nudge_with_rollback(
                    runtime,
                    ret,
                    cdx,
                    cdy,
                    detect_reticle=detect_reticle,
                    move_fn=move_fn,
                    accept_post=lambda r: (
                        not track_coastal_target
                        or math.hypot(r.cx - tx_snap, r.cy - ty_snap) <= edge_dist
                    ),
                    accept_back=lambda r: (
                        not track_coastal_target
                        or math.hypot(r.cx - rx_snap, r.cy - ry_snap) <= 40.0
                    ),
                )
                if isinstance(nudge_res, _NudgeHit):
                    evidence.record_hit(nudge_res.frame, nudge_res.ret)
                    if nudge_res.rolled_back:
                        runtime.log(
                            f"抛竿收心回退至原实线锁定点（cov={nudge_res.ret.coverage:.2f}, tr={nudge_res.ret.transitions}），立即松手抛竿。",
                            detail=True,
                        )
                    else:
                        runtime.log(
                            f"抛竿落点已收心至鱼影中心附近并实线锁定（偏移 {edge_dist:.0f}px→居中），立即松手抛竿。",
                            detail=True,
                        )
                    return _DirectHitConfirmed(
                        exit_state=_ExitHitLocked(ret=nudge_res.ret, aim_frame=nudge_res.frame, target=cur_target),
                        center_nudge_used=center_used,
                    )
                evidence.last_frame = nudge_res.last_frame
                return _DirectHitSlipped(center_nudge_used=center_used)

    evidence.record_hit(frame, ret)
    runtime.log(
        f"抛竿落点实线命中鱼影（cov={ret.coverage:.2f}, tr={ret.transitions}），立即松手抛竿。",
        detail=True,
    )
    return _DirectHitConfirmed(
        exit_state=_ExitHitLocked(ret=ret, aim_frame=frame, target=cur_target),
        center_nudge_used=center_used,
    )


def _settle_cancelled_release(
    plan: _ReleaseCancelled,
    *,
    runtime: RuntimeProtocol,
    adapter: ForegroundInputProtocol,
    fishing_vision: FishingVisionProtocol,
    evidence: _AimEvidence,
    monotonic_fn: Callable[[], float],
) -> AimResult:
    """Wait for cancel settle after LMB release and retract if an accidental cast landed in water."""
    from maapetit.agent.fishing_vision import (
        is_idle_hud,
        retract_cast_and_wait,
        retract_if_line_still_active,
    )

    # Wait for cancel settle (short when released on red land; ~1.05s when released over
    # water so any accidental cast bobber finishes flying and can accept a retract click).
    settle_wait = 0.55 if plan.on_red else 1.05
    settle_deadline = monotonic_fn() + settle_wait
    chk = evidence.last_frame
    while monotonic_fn() < settle_deadline and not runtime.stopped:
        runtime.sleep(0.15)
        chk = runtime.capture()
        if is_idle_hud(fishing_vision, chk):
            break
    if runtime.stopped:
        return AimResult("stopped", chk, evidence.drop_xy)
    if not plan.on_red:
        if fishing_vision.rod_action_ready:
            chk = retract_if_line_still_active(runtime, adapter, fishing_vision, chk)
        elif (
            evidence.last_ret is not None
            and evidence.last_ret.state in ("hit", "miss")
            and fishing_vision.tool_tab_ready
            and not is_idle_hud(fishing_vision, chk)
        ):
            # With only the Tab template, require a visible water ring just before release.
            retract_cast_and_wait(runtime, adapter, fishing_vision, timeout_s=2.6, retries=2)
            chk = runtime.capture()
    return evidence.build_result("cancelled", chk, cancel_reason=plan.reason, target=plan.target)


@dataclass(frozen=True)
class _FlickGateAction:
    """Outcome of the flick response-wait gate after `response.deadline` expires."""

    kind: Literal["continue", "retry", "fallthrough", "cancel"]
    exit_state: _ExitNeedCancelPull | None = None
    clear_settling: bool = False
    clear_history: bool = False


def _evaluate_flick_response_timeout(
    *,
    ret: CastReticle,
    frame: Frame,
    cur_target: _TrackedFish | None,
    settling: bool,
    retry_used: bool,
    retry_pixels: Frame | None,
    response: _CastResponse,
    servo: _ReticleServo,
    move_bg: tuple[float, float],
    runtime: RuntimeProtocol,
) -> tuple[_FlickGateAction, Frame | None]:
    """Decide how to proceed when a flick move has not met its progress threshold by deadline."""
    detail = servo.response_detail(ret, response.samples, bg_shift=move_bg)
    clamped = servo.is_clamped(ret, bg_shift=move_bg)
    resp_sample = servo.response(ret, bg_shift=move_bg)
    actual_world = resp_sample[1] if resp_sample is not None else 0.0

    # Dry-land (`red`) recovery: never instant-kill a flick just because it landed on shore
    # or deflected across a cliff edge. Fall back to live fish rescan + closed-loop steering,
    # letting `_update_clamp_state` cancel cleanly only after 3 consecutive true clamps.
    if ret.state == "red":
        if not response.frame_updated:
            runtime.log(f"红圈落点画面未更新，取消本次瞄准（timeout）：{detail}。", detail=True)
            return (
                _FlickGateAction(
                    kind="cancel",
                    exit_state=_ExitNeedCancelPull(reason="timeout", abort_triggered=False, target=cur_target),
                ),
                None,
            )
        if clamped:
            runtime.log(f"红圈落点移动受限，转入闭环脱困复核：{detail}。", detail=True)
            return (_FlickGateAction(kind="fallthrough", clear_settling=True, clear_history=False), None)
        runtime.log(f"红圈落点偏离预期方向，清除本次运动样本并继续闭环拉回水面：{detail}。", detail=True)
        return (_FlickGateAction(kind="fallthrough", clear_settling=True, clear_history=True), None)

    if settling:
        if response.frame_updated and not clamped and actual_world >= 12.0:
            runtime.log(f"首段落点偏离预期方向但已产生位移，转入闭环纠偏：{detail}。", detail=True)
            return (_FlickGateAction(kind="fallthrough", clear_settling=True, clear_history=True), None)
        reason = "out_of_range" if response.frame_updated and clamped else "timeout"
        runtime.log(f"落点未响应移动，取消本次瞄准（{reason}）：{detail}。", detail=True)
        return (
            _FlickGateAction(
                kind="cancel",
                exit_state=_ExitNeedCancelPull(reason=reason, abort_triggered=False, target=cur_target),
            ),
            None,
        )

    if retry_used:
        reason = "out_of_range" if response.frame_updated and clamped else "timeout"
        runtime.log(f"落点未响应移动，取消本次瞄准（{reason}）：{detail}。", detail=True)
        return (
            _FlickGateAction(
                kind="cancel",
                exit_state=_ExitNeedCancelPull(reason=reason, abort_triggered=False, target=cur_target),
            ),
            None,
        )

    # One extra observation, without a predicted position hint. Do not
    # replay an old delta: rescan the target and recompute the correction.
    if retry_pixels is None:
        runtime.log(f"纠偏响应不足，复测落点：{detail}。", detail=True)
        return (_FlickGateAction(kind="continue"), frame[::16, ::16].copy())
    if np.array_equal(retry_pixels, frame[::16, ::16]):
        runtime.log(f"纠偏复测画面未更新，取消本次瞄准：{detail}。", detail=True)
        return (
            _FlickGateAction(
                kind="cancel",
                exit_state=_ExitNeedCancelPull(reason="timeout", abort_triggered=False, target=cur_target),
            ),
            None,
        )
    runtime.log(f"纠偏复测仍未响应，重新定位后限幅重试：{detail}。", detail=True)
    return (_FlickGateAction(kind="retry", clear_history=True), None)


@dataclass
class _FlickSettler:
    """Tracks post-flick observation samples while compensating for camera follow/elevation shift."""

    active: bool = False
    count: int = 0
    previous_sample: CastReticle | None = None
    previous_pixels: Frame | None = None
    previous_world_gap: float | None = None

    def start(self) -> None:
        self.active = True
        self.count = 0
        self.previous_sample = None
        self.previous_pixels = None
        self.previous_world_gap = None

    def stop(self) -> None:
        self.active = False
        self.count = 0
        self.previous_sample = self.previous_pixels = None
        self.previous_world_gap = None

    def observe(
        self,
        *,
        ret: CastReticle,
        frame: Frame,
        cur_target: _TrackedFish,
        move_bg: tuple[float, float],
        last_step_bg: tuple[float, float],
        servo: _ReticleServo,
        tracker: CoastalAdaptiveTracker,
        trial: FlickTrial | None,
        runtime: RuntimeProtocol,
    ) -> tuple[Literal["continue", "done", "cancel"], float]:
        """Observe one post-flick frame; returns `(action, sleep_s)`."""
        shifted_tx = cur_target.x + move_bg[0]
        shifted_ty = cur_target.y + move_bg[1]
        gap = math.hypot(ret.cx - shifted_tx, ret.cy - shifted_ty)
        self.count += 1
        previous = self.previous_sample
        step_bg_x, step_bg_y = last_step_bg
        raw_drift = math.hypot(ret.cx - previous.cx, ret.cy - previous.cy) if previous else 0.0
        world_drift = (
            math.hypot((ret.cx - previous.cx) - step_bg_x, (ret.cy - previous.cy) - step_bg_y)
            if previous
            else 0.0
        )
        bg_speed = math.hypot(step_bg_x, step_bg_y)
        pixels = frame[::16, ::16]
        duplicate = self.previous_pixels is not None and raw_drift == 0 and np.array_equal(self.previous_pixels, pixels)
        moving = world_drift > _CAST_DIRECT_DRIFT_PX
        cam_settling = bg_speed > 10.0
        if trial is not None and self.previous_world_gap is not None and (gap - self.previous_world_gap) >= 24.0:
            trial.pending = None
            runtime.log("甩狙跳过学习：首段明显回弹。", detail=True)
        keep_observing = ret.state != "hit" and (previous is None or moving or cam_settling or duplicate)
        status = "重复画面" if duplicate else "继续观察" if keep_observing else "结束观察"
        runtime.log(
            f"首段复测：落点 {ret.state} ({ret.cx},{ret.cy})，距目标 {gap:.0f}px，"
            f"帧间位移 {world_drift:.0f}px，{status}。", detail=True,
        )
        if keep_observing:
            if self.count >= _CAST_DIRECT_MAX_SAMPLES:
                if not duplicate and (ret.state == "red" or not moving):
                    runtime.log("首段观察达上限，保留当前落点转入闭环微调。", detail=True)
                    servo.clear_history()
                    if trial:
                        trial.pending = None
                    self.stop()
                    return ("done", 0.0)
                runtime.log("首段落点持续移动或画面未更新，取消本次抛竿。", detail=True)
                self.stop()
                return ("cancel", 0.0)
            self.previous_sample = ret
            self.previous_pixels = pixels.copy()
            self.previous_world_gap = gap
            if isinstance(servo, _AdaptiveReticleServo):
                return ("continue", 0.016)
            near_or_moving = gap <= _CAST_DIRECT_NEAR_PX or moving
            return ("continue", _CAST_AIM_STEP_SETTLE_S if near_or_moving else _CAST_DIRECT_SAMPLE_GAP_S)
        if moving or duplicate:
            servo.clear_history()
        if not isinstance(servo, _AdaptiveReticleServo):
            tracker.record_flick_result(
                overshot=ret.state != "hit" and servo.crossed_target(ret, cur_target, bg_shift=move_bg),
            )
        self.previous_world_gap = None
        return ("done", 0.0)


def _reset_recovery(servo: _ReticleServo, settler: _FlickSettler) -> None:
    servo.clear_history()
    settler.stop()
    if servo.trial:
        servo.trial.pending = servo.trial.current = None


@dataclass
class _ReticleReveal:
    steps: int = 0
    previous: Frame | None = None

    def advance(
        self, frame: Frame, runtime: RuntimeProtocol, servo: _ReticleServo, settler: _FlickSettler,
        move_fn: Callable[..., object],
    ) -> bool:
        # One bounded sequence per cast (155 px total). Reused capture buffers
        # must not trigger successive pushes on a frozen image.
        if self.steps >= 3 or (self.previous is not None and np.array_equal(self.previous, frame)):
            return False
        _reset_recovery(servo, settler)
        if not self.steps:
            runtime.log("未识别到抛竿落点，疑似被岸边草地遮挡，尝试上移落点显露。", detail=True)
        distance = (35, 50, 70)[self.steps]
        dy = min(servo.chunk_budget * 260, max(1, round(distance * servo.gain_y)))
        self.steps += 1
        self.previous = frame.copy()
        return servo.send_split(
            runtime.controller, None, 0, int(-dy), move_fn=move_fn,
            between_chunks=lambda: runtime.sleep(_CAST_CHUNK_GAP_S),
        ) != (0, 0)


def _record_flick_input(
    trial: FlickTrial, phase: _AimPhase, servo: _ReticleServo, sent: tuple[int, int], direct: bool,
) -> None:
    target = _phase_target(phase)
    before, trial.current = trial.current, None
    if trial.pending is not None or before is None or target is None:
        trial.pending = None
        return
    trial.pending = MotionContext(
        before, sent, servo.aim_y, trial.frame_h, servo._vertical_scale,
        (sent[0] / trial.gain(0), sent[1] * servo._vertical_scale / trial.gain(1)), direct,
        perspective=trial.perspective(before.reticle_xy[0], servo.aim_x, sent[1], servo._vertical_scale),
        probing=isinstance(phase, _MicroProbing) and phase.step > 0,
        speed=(target.vx, target.vy) if target.vel_samples >= 2 else (0.0, 0.0),
    )


def _show_aim_reticle(
    ret: CastReticle, cur_target: _TrackedFish | None, now_t: float, aim_started_at: float, timeout_s: float,
) -> None:
    if debug_hud.is_active():
        debug_hud.update_fishing(
            phase="aiming",
            phase_label="闭环瞄准中",
            detail=f"落点 {ret.state} ({ret.cx},{ret.cy}) cov={getattr(ret, 'coverage', 0.0):.2f} tr={getattr(ret, 'transitions', 0)}",
            timer_label="瞄准超时",
            elapsed_s=max(0.0, now_t - aim_started_at),
            timeout_s=timeout_s,
            fish_shadow={
                "state": "locked" if ret.state == "hit" else "aiming",
                "x": int(round(cur_target.x)) if cur_target is not None else None,
                "y": int(round(cur_target.y)) if cur_target is not None else None,
                "reticle_state": str(ret.state),
                "reticle_xy": [int(ret.cx), int(ret.cy)],
            },
            force=ret.state == "hit",
        )


def _show_missing_reticle(missing_ret_streak: int, max_missing: int, elapsed: float, timeout_s: float) -> None:
    if debug_hud.is_active():
        debug_hud.update_fishing(
            phase="aiming",
            phase_label="闭环瞄准中",
            detail=f"未识别到抛竿指示器 ({missing_ret_streak}/{max_missing})",
            timer_label="瞄准超时",
            elapsed_s=max(0.0, elapsed),
            timeout_s=timeout_s,
            fish_shadow={
                "state": "aiming",
                "reticle_state": "missing",
            },
        )


def aim_and_cast_reticle(
    runtime: RuntimeProtocol,
    adapter: ForegroundInputProtocol,
    coastal: CoastalVisionProtocol,
    fishing_vision: FishingVisionProtocol,
    *,
    mode: str = "strict",
    initial_target: FishShadow | None = None,
    ocean_side: str | None = None,
    fallback_hold_s: float = 0.35,
    timeout_s: float = 4.5,
    target_quality: str = "all",
    fish_detector: Callable[[Frame], list[FishShadow]] | None = None,
    cancel_direction: str | None = None,
    tracker: CoastalAdaptiveTracker | None = None,
    abort_check: Callable[[Frame, CastReticle | None], str | None] | None = None,
    verify_fish_before_release: bool = False,
    predictive_lead: bool = True,
    direct_first_move: bool = False,
    adaptive_mode: CastMode | None = None,
    motion_lead: bool = False,
    unhide_upward_on_miss: bool = False,
) -> AimResult:
    """Hold Left Mouse Button and closed-loop steer the cast reticle onto a fish until solid HIT.

    - While holding LMB, mouse deltas move the cast reticle while the camera smoothly pans
      (~0.55x) toward the reticle and shifts vertically (~±80 px) across bank elevation drops;
      `_AimCameraMotionTracker` tracks background shifts so fish tracking and gain calibration
      operate in world space.
    - With predictive lead enabled, uses live fish velocity to lead the target by up to 42 px.
    - Coastal patrol rechecks a solid ring before release, nudges once toward a visible
      off-center fish and rechecks again. A persistent solid ring can still confirm a
      fish hidden by its glow.
    - `mode="strict"`: Servos onto `initial_target` (or live deep-water fish); fast-fails if
      the reticle covers the candidate without turning solid (proving it is not a real fish)
      or hits max cast radius, then drags onto dry land (`red`) before release to cancel cleanly.

    All `relative_camera()` calls here pass `humanize=False`: this is a tight per-frame
    proportional closed loop against `timeout_s`, and stacking humanized sub-stepping on top
    of its own corrections would slow convergence and risk timing out the aim.
    """
    from maapetit.agent.fishing_vision import CENTER_TOAST_ROI, NO_STAMINA_KEYWORDS, set_left_hold
    from maapetit.agent.navigation.controller import relative_camera
    from maapetit.agent.task_control import task_time

    if mode != "strict":
        raise ValueError(f"Unsupported fishing aim mode: {mode}")
    track_coastal_target = initial_target is not None and (
        ocean_side in ("left", "right") or direct_first_move
    )
    # Bridge fishing also uses strict mode without opting into direct_first_move.
    # Coastal and inland-lake patrol opt in, and only the first steering tick may
    # use the new aiming-camera position.
    trace_approach = direct_first_move and track_coastal_target
    direct_pending = trace_approach
    followup_used = False
    settler = _FlickSettler()
    response = _CastResponse(deadline=0.0, near=False)
    retry_used = False
    retrying = False
    retry_pixels: Frame | None = None
    quality_policy = normalize_fish_target_quality(target_quality)
    adapter.release()
    adapter.check()

    init_now = task_time.monotonic()
    active_tracker = tracker if tracker is not None else CoastalAdaptiveTracker()
    trial = (
        active_tracker._flick_trial
        if trace_approach and adaptive_mode is None and isinstance(active_tracker._flick_trial, FlickTrial)
        else None
    )
    evidence = _AimEvidence(last_frame=runtime.capture())
    cam_motion = _AimCameraMotionTracker()
    adaptive: _AdaptiveReticleServo | None = None
    if adaptive_mode is not None:
        size = raw_size(runtime)
        profile = active_tracker.adaptive_profile
        if profile is None or profile.mode != adaptive_mode or profile.size != size:
            profile = AdaptiveProfile(adaptive_mode, size)
            active_tracker.adaptive_profile = profile
            runtime.log(f"甩狙2.0原始分辨率 {size or '未知，仅本次学习'}，初始倍率 "
                        f"({profile.x.gain:.2f},{profile.y.gain:.2f})。", detail=True)
        adaptive = _AdaptiveReticleServo(active_tracker, runtime.capture_vertical_scale, profile)
        if motion_lead:
            adaptive.swim = SwimTrack()
            runtime.log("甩狙2.0：鱼影运动预判已开启。", detail=True)
    servo = adaptive or _ReticleServo(active_tracker, runtime.capture_vertical_scale, flick=trace_approach)
    if adaptive is None and trace_approach and not active_tracker.allow_flick():
        direct_pending = False
        runtime.log("连续两次首段过冲，本次改用分段瞄准。", detail=True)
    phase: _AimPhase = (
        _ApproachTarget(target=_TrackedFish.from_initial(initial_target, init_now))
        if initial_target is not None
        else _AwaitingTarget()
    )
    cached_ocean: Frame | None = None
    reveal = _ReticleReveal()
    missing_ret_streak = 0
    center_nudges_done = 0

    def _detect_reticle(img: Frame, hint: tuple[int, int] | None = None) -> CastReticle | None:
        return detect_runtime_reticle(coastal, runtime, img, hint_xy=hint)

    def _scan_fish(
        img: Frame,
        exclude_xy: tuple[float, float] | None,
        first_live_snap: bool,
    ) -> list[FishShadow]:
        nonlocal cached_ocean
        if fish_detector is not None:
            fishes = fish_detector(img)
            if exclude_xy is not None and not first_live_snap:
                # The broad glare mask can hide the very last correction. Keep
                # confident model detections outside the bright center for adaptive pond casts.
                return [f for f in fishes if abs(f.cx - exclude_xy[0]) > 72.0 or abs(f.cy - exclude_xy[1]) > 50.0
                        or (adaptive_mode == "pond" and f.source == "ai_fish" and f.peak_contrast >= 65
                            and math.hypot(f.cx - exclude_xy[0], f.cy - exclude_xy[1]) >= 32)]
            return fishes
        if cached_ocean is None:
            cached_ocean = segment_open_ocean(img, tracker=active_tracker)
        return detect_fish_shadows(
            img,
            ocean_mask=cached_ocean,
            tracker=active_tracker,
            max_y=COASTAL_FISH_MAX_Y if track_coastal_target or verify_fish_before_release else 575,
            exclude_xy=None if track_coastal_target and first_live_snap else exclude_xy,
        )

    plan: _ReleasePlan
    release_at: float | None = None
    set_left_hold(adapter, True, allow_background=False)
    try:
        # The first pond capture at 250ms often precedes the ring, which costs
        # another capture and a missed-frame delay. Let the camera start zooming.
        runtime.sleep(0.36 if adaptive_mode == "pond" else max(0.18, min(0.25, fallback_hold_s)))
        aim_started_at = task_time.monotonic()
        aim_deadline = aim_started_at + timeout_s
        loop_exit: _LoopExit | None = None

        while task_time.monotonic() < aim_deadline and not runtime.stopped:
            adapter.check()
            frame = runtime.capture()
            now_t = task_time.monotonic()
            cam_motion.observe(frame)
            move_bg = cam_motion.move_shift
            evidence.last_frame = frame
            evidence.last_aim_frame = frame

            ret = _detect_reticle(frame, None if missing_ret_streak > 0 or retry_pixels is not None else servo.predict_hint())
            evidence.last_ret = ret
            evidence.ret_seq = servo.move_seq
            servo.limit_time(aim_deadline - now_t)
            if trial:
                trial.frame_h, trial.frame_w = frame.shape[:2]
            if abort_check is not None:
                abort_reason = abort_check(frame, ret)
                if abort_reason:
                    loop_exit = _ExitNeedCancelPull(
                        reason=str(abort_reason),
                        abort_triggered=True,
                        target=_phase_target(phase),
                    )
                    break
            if ret is None:
                missing_ret_streak += 1
                max_missing = 7 if unhide_upward_on_miss else 6
                _show_missing_reticle(missing_ret_streak, max_missing, now_t - aim_started_at, timeout_s)
                # Only run OCR for zero-stamina toast when reticle failed to appear
                # (keeps the active aiming loop running at ~10-12 FPS instead of ~1.8 FPS).
                if missing_ret_streak == 2:
                    if runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame, ignore_case=True) is not None:
                        loop_exit = _ExitStaminaExhausted(frame=frame)
                        break
                if (unhide_upward_on_miss and 2 <= missing_ret_streak < max_missing
                        and reveal.advance(frame, runtime, servo, settler, relative_camera)):
                    cam_motion.mark_move_origin()
                    retry_pixels = None
                    retrying = False
                    runtime.sleep(0.09)
                    continue
                if missing_ret_streak >= max_missing:
                    runtime.log("按住抛竿后未识别到抛竿落点指示器，取消本次瞄准。", detail=True)
                    loop_exit = _ExitNeedCancelPull(
                        reason="no_reticle",
                        abort_triggered=False,
                        target=_phase_target(phase),
                    )
                    break
                runtime.sleep(0.07)
                continue

            missing_ret_streak = 0
            cur_target = _phase_target(phase)
            _show_aim_reticle(ret, cur_target, now_t, aim_started_at, timeout_s)
            evidence.observe_reticle(frame, ret)

            # Wait for actual world-space reticle motion, even when the game renders fresh
            # scenery or pans the camera. Never stack compensation on an unacknowledged command.
            retry_now = False
            if adaptive is not None:
                adaptive.measure(frame)
            if (adaptive is not None and ret.state == "hit" and adaptive.awaiting_response(ret, near=True)
                    and now_t < response.deadline - (0.0 if adaptive.nudging_lock() else 0.20)):
                # A solid ring can appear before the input takes effect. Give the
                # command a chance to arrive before taking the verification frame.
                response.observe(frame)
                runtime.sleep(0.012)
                continue
            recovered: list[FishShadow] | None = None
            waiting = trace_approach and ret.state != "hit" and servo.awaiting_response(ret, near=response.near, bg_shift=move_bg)
            if (waiting and adaptive is not None and adaptive.shift is None and ret.state == "miss"
                    and response.samples >= 2 and now_t >= response.deadline - 0.12 and not response.checked_target):
                response.checked_target = True
                cached_ocean = None
                visible = _scan_fish(frame, None, False)
                if runtime.stopped:
                    loop_exit = _ExitUserStopped(frame=frame)
                    break
                if adaptive.recovered_progress(ret, visible, now_t):
                    recovered = visible
                    waiting = False
                    runtime.log("镜头运动抵消落点位移，已按鱼影与落点间距确认响应。", detail=True)
            if waiting:
                response.observe(frame)
                if now_t < response.deadline:
                    runtime.sleep(0.012 if adaptive is not None else _CAST_DIRECT_SAMPLE_GAP_S)
                    continue
                gate, retry_pixels = _evaluate_flick_response_timeout(
                    ret=ret,
                    frame=frame,
                    cur_target=cur_target,
                    settling=settler.active,
                    retry_used=retry_used,
                    retry_pixels=retry_pixels,
                    response=response,
                    servo=servo,
                    move_bg=move_bg,
                    runtime=runtime,
                )
                if trial and gate.kind != "continue":
                    trial.pending = None
                    runtime.log("甩狙跳过学习：响应超时或限幅重试。", detail=True)
                if gate.kind == "cancel" and gate.exit_state is not None:
                    loop_exit = gate.exit_state
                    break
                if gate.kind == "continue":
                    runtime.sleep(_CAST_AIM_STEP_SETTLE_S)
                    continue
                if gate.clear_settling:
                    settler.stop()
                if gate.clear_history:
                    servo.clear_history()
                if gate.kind == "retry":
                    retry_used = retry_now = True
                    if isinstance(phase, _MicroProbing):
                        phase = _ApproachTarget(target=phase.target)
            else:
                retry_pixels = None

            # Observe the long move before calibrating or issuing a second input.
            # Re-enter the normal loop to preserve the deadline and stop checks.
            if settler.active and cur_target is not None and recovered is None:
                settle_action, settle_sleep = settler.observe(
                    ret=ret,
                    frame=frame,
                    cur_target=cur_target,
                    move_bg=move_bg,
                    last_step_bg=cam_motion.last_step,
                    servo=servo,
                    tracker=active_tracker,
                    trial=trial,
                    runtime=runtime,
                )
                if settle_action == "cancel":
                    loop_exit = _ExitNeedCancelPull(reason="timeout", abort_triggered=False, target=cur_target)
                    break
                if settle_action == "continue":
                    runtime.sleep(settle_sleep)
                    continue

            # Calibrate before processing a solid lock, including single-step hits.
            before_gain = (servo.gain_x, servo.gain_y)
            was_settling = settler.active
            if retrying:
                # A late response can include both commands; never teach that as gain.
                runtime.log(f"纠偏重试收到反馈：{servo.response_detail(ret, response.samples + 1, bg_shift=move_bg)}。", detail=True)
                servo.clear_history()
                retrying = False
            elif adaptive is not None:
                if not was_settling and adaptive.has_motion_sample(ret):
                    # Learn when a new frame normally reflects an input. A missed poll
                    # costs more than a slightly longer initial wait on slower devices.
                    # One additional poll costs a full capture and detection.
                    # Follow repeated late frames past the old 165ms ceiling, but
                    # do not learn a boundary stall as normal input latency.
                    if response.samples <= 2:
                        delta = 0.012 if response.samples else -0.004
                        adaptive.profile.settle_s = min(0.205, max(0.035, adaptive.profile.settle_s + delta))
                observed = adaptive.response(ret)
                if observed is not None:
                    shift = adaptive.shift
                    motion = f"({shift[0]:.1f},{shift[1]:.1f})" if shift is not None else "未知"
                    runtime.log(
                        f"自适应反馈：镜头偏移 {motion}，沿输入方向 {observed[2]:.1f}px，"
                        f"额外采样 {response.samples} 次，纠偏等待 {adaptive.profile.settle_s * 1000:.0f}ms。",
                        detail=True,
                    )
                adaptive.observe_move(frame, ret, direct=was_settling)
            else:
                servo.calibrate(ret, direct=was_settling, bg_shift=move_bg)
            if trace_approach and not was_settling and before_gain != (servo.gain_x, servo.gain_y):
                runtime.log(
                    f"纠偏校准：倍率 ({before_gain[0]:.2f},{before_gain[1]:.2f}) → "
                    f"({servo.gain_x:.2f},{servo.gain_y:.2f})。", detail=True,
                )
            if was_settling:
                runtime.log(
                    f"首段校准：落点 ({ret.cx},{ret.cy})，更新后倍率 ({servo.gain_x:.2f},{servo.gain_y:.2f})。",
                    detail=True,
                )
            settler.stop()

            if adaptive is not None and (adaptive.shift is None or math.hypot(*adaptive.shift) > 4):
                # The shared camera tracker already projects the target into this frame.
                cached_ocean = None
                adaptive.lead = (0.0, 0.0)

            # Gate incidental gold-target hits before the final release check. Ordinary casts
            # must not be gated against pre-aim coordinates: holding LMB shifts the camera
            # by ~70-190 px, and the game's solid ring can lock well off the fish center.
            hit_allowed = True
            if (
                cur_target is not None
                and (quality_policy == "gold_only" or cur_target.is_gold)
                and math.hypot(ret.cx - (cur_target.x + move_bg[0]), ret.cy - (cur_target.y + move_bg[1]))
                > (_CAST_TARGET_SNAP_RADIUS if cur_target.first_live_snap else _CAST_TARGET_HIT_RADIUS)
            ):
                hit_allowed = False

            if ret.state == "hit":
                direct_pending = False
                if adaptive is not None and adaptive.swim is not None:
                    # A provisional hit suspends output; the verification frame
                    # determines whether tracking should resume or end.
                    adaptive.lead = (0.0, 0.0)
            rechecked = False
            if ret.state == "hit" and hit_allowed and verify_fish_before_release:
                rechecked = True
                recheck_res = _confirm_verified_hit(
                    ret=ret,
                    phase=phase,
                    now_t=now_t,
                    aim_deadline=aim_deadline,
                    center_nudges_done=center_nudges_done,
                    quality_policy=quality_policy,
                    runtime=runtime,
                    servo=servo,
                    evidence=evidence,
                    detect_reticle=_detect_reticle,
                    scan_fish=_scan_fish,
                    ocean_water=lambda: cached_ocean,
                    abort_check=abort_check,
                    move_fn=relative_camera,
                    monotonic_fn=task_time.monotonic,
                    camera=cam_motion,
                    move_bg=move_bg,
                    predictive_lead=predictive_lead,
                )
                if not isinstance(recheck_res, _RecheckContinue):
                    loop_exit = recheck_res
                    break
                phase = recheck_res.phase
                now_t = recheck_res.now_t
                if recheck_res.center_nudge_used:
                    center_nudges_done += 1
                    cam_motion.mark_move_origin()
                    if trace_approach:
                        response = _CastResponse(task_time.monotonic() + _CAST_RESPONSE_TIMEOUT_S, near=True)
                if recheck_res.sleep_s is not None:
                    runtime.sleep(recheck_res.sleep_s)
                    continue
                if recheck_res.ret is None:
                    continue
                ret = recheck_res.ret

            elif ret.state == "hit" and hit_allowed:
                direct_res = _confirm_direct_hit(
                    frame=frame,
                    ret=ret,
                    cur_target=cur_target,
                    now_t=now_t,
                    track_coastal_target=track_coastal_target,
                    center_nudges_done=center_nudges_done,
                    runtime=runtime,
                    servo=servo,
                    evidence=evidence,
                    detect_reticle=_detect_reticle,
                    move_fn=relative_camera,
                )
                if direct_res.center_nudge_used:
                    center_nudges_done += 1
                if isinstance(direct_res, _DirectHitConfirmed):
                    loop_exit = direct_res.exit_state
                    break
                continue

            # Refresh visible open-water fish shadows & estimate 2D swimming velocity on camera-compensated frames.
            # Cache ocean_mask once on the aiming camera (~3x faster loop) and mask out the
            # active cast reticle itself so its glowing ring/halo on dark night water is never
            # self-detected as a moving fish shadow.
            if adaptive is not None and not rechecked:
                adaptive.bank = None
            if not rechecked:
                ret_exclude = (float(ret.cx), float(ret.cy)) if ret.state in ("hit", "miss") else None
                local = None
                if adaptive is not None and isinstance(phase, _ApproachTarget) and quality_policy == "all":
                    local = adaptive.track_local(phase.target, ret, now_t)
                old_target = _phase_target(phase)
                if recovered is not None:
                    all_fishes = recovered
                elif local is not None:
                    all_fishes = [local]
                else:
                    all_fishes = _scan_fish(frame, ret_exclude, _phase_first_live_snap(phase))
                shift = cam_motion.consume_fish_shift()
                phase = _refresh_phase_from_scan(
                    phase,
                    ret,
                    all_fishes,
                    now_t,
                    track_coastal_target=track_coastal_target,
                    quality_policy=quality_policy,
                    runtime=runtime,
                    bg_shift=shift,
                )
                if trial:
                    live = _phase_target(phase)
                    _observe_flick(
                        trial, ret, live.detection if live and live.last_seen_at == now_t else None,
                        all_fishes, now_t, cur_target, shift, runtime,
                        reset=live is not None and (
                            cur_target is None
                            or not cur_target.live_synced
                            or live.identity is not cur_target.identity
                        ),
                        clamped=servo.is_clamped(ret, bg_shift=move_bg),
                    )

                if (adaptive is not None and adaptive_mode == "pond" and isinstance(phase, (_ApproachTarget, _MicroProbing))
                        and phase.target.live_synced and phase.target.last_seen_at == now_t and local is None):
                    fresh = match_fish_shadow(all_fishes, (phase.target.x, phase.target.y), max_distance=1.0,
                                              is_gold=phase.target.is_gold)
                    if fresh is not None and fresh.bank_offset is not None:
                        adaptive.bank = fresh.bank_offset
                        runtime.log(f"贴岸鱼影 ({fresh.cx:.0f},{fresh.cy:.0f})，落点向水内偏移 {adaptive.bank}。", detail=True)
                if adaptive is not None and old_target is not None and isinstance(phase, _ApproachTarget):
                    current = phase.target
                    if adaptive.swim is not None:
                        water = cached_ocean
                        if adaptive_mode == "pond":
                            matched = match_fish_shadow(all_fishes, (current.x, current.y), max_distance=1.0)
                            water = matched.lead_water if matched is not None else None
                        adaptive.predict_swim(ret, current, all_fishes, now_t, water, runtime)
                    if current.last_seen_at == now_t and local is None and adaptive.shift is None:
                        matched = match_fish_shadow(all_fishes, (current.x, current.y), max_distance=1.0)
                        if matched is not None:
                            adaptive.observe_target(ret, matched, all_fishes, now_t, runtime)
                    if adaptive.swim is None:
                        adaptive.update_lead(old_target, current, now_t)
                    if current.first_live_snap and current.first_snap_miss_streak == 1 and direct_pending:
                        # Reacquire after the opening camera transition before issuing
                        # any command against the stale pre-aim position.
                        continue

            clamp_outcome = _update_clamp_state(phase, ret, servo, runtime=runtime, bg_shift=move_bg)
            if isinstance(clamp_outcome, _ExitNeedCancelPull):
                loop_exit = clamp_outcome
                break
            phase = clamp_outcome

            # A cold probe followed by an independent correction can establish the
            # gain mid-cast. Allow one long follow-up only on a fresh target lock.
            if (
                adaptive is not None and adaptive.just_confirmed and not followup_used and not retry_used
                and isinstance(phase, _ApproachTarget) and phase.target.last_seen_at == now_t
                and ret.state == "miss"
            ):
                ex, ey = phase.target.x - ret.cx, phase.target.y - ret.cy
                if (abs(ex) > 120 and adaptive.x.ready) or (abs(ey) > 120 and adaptive.y.ready):
                    direct_pending = followup_used = True
                    runtime.log("甩狙2.0已确认倍率，按当前鱼影位置快速补移。", detail=True)

            if adaptive is not None and adaptive.swim is not None:
                adaptive._lead_input = (0, 0)
                if not isinstance(phase, _ApproachTarget) or retry_now:
                    adaptive.swim.reset()
                    adaptive.lead = (0.0, 0.0)
            servo.limit_time(aim_deadline - task_time.monotonic())
            step_outcome = _compute_steering_step(
                phase,
                ret,
                servo,
                predictive_lead=predictive_lead and adaptive is None,
                evidence=evidence,
                runtime=runtime,
                direct_first_move=direct_pending,
            )
            direct_pending = False
            if not isinstance(step_outcome, _SteeringMove):
                loop_exit = step_outcome
                break
            phase = step_outcome.phase
            move_delta = step_outcome.move
            if move_delta is None:
                runtime.sleep(_CAST_AIM_STEP_SETTLE_S)
                continue

            near_correction = False
            if trace_approach and isinstance(phase, (_ApproachTarget, _MicroProbing)):
                target = phase.target
                near_correction = not step_outcome.direct and math.hypot(
                    target.x - ret.cx, target.y - ret.cy,
                ) <= _CAST_DIRECT_MIN_DISTANCE
                if retry_now:
                    # A stale target inside the micro-probe radius must not cause a new
                    # outward sweep. Retry only toward the refreshed target center.
                    if isinstance(phase, _MicroProbing):
                        move_delta = servo.approach_move(
                            ret, target.x, target.y, math.hypot(target.x - ret.cx, target.y - ret.cy), center=True,
                        )
                        phase = replace(phase, step=0)
                    move_delta = (round(move_delta[0] * 0.5), round(move_delta[1] * 0.5))
                    if move_delta == (0, 0):
                        loop_exit = _ExitNeedCancelPull(reason="timeout", abort_triggered=False, target=target)
                        break
                    retrying = True
                reason = "首段直达" if step_outcome.direct else "闭环纠偏"
                if step_outcome.direct and followup_used:
                    reason = "校准补移"
                if isinstance(phase, _MicroProbing):
                    reason = "微扫" if phase.step else "收心纠偏"
                runtime.log(
                    f"瞄准[{reason}] 落点 {ret.state} ({ret.cx},{ret.cy})，鱼影 ({target.x:.0f},{target.y:.0f})，"
                    f"距离 {math.hypot(target.x - ret.cx, target.y - ret.cy):.0f}px，"
                    f"输入 {move_delta}，倍率 ({servo.gain_x:.2f},{servo.gain_y:.2f})。", detail=True,
                )
            if retry_now:
                _reset_recovery(servo, settler)
            if adaptive is not None:
                # Use the recheck image, reticle and observation time as a single
                # baseline. A correction from a rejected hit is motion-only.
                resume = (rechecked and adaptive.swim is not None and isinstance(phase, _ApproachTarget)
                          and phase.target.last_seen_at == now_t and evidence.last_aim_frame is not None)
                sample_frame = evidence.last_aim_frame if resume else frame
                adaptive.prepare_sample(
                    frame if sample_frame is None else sample_frame, ret,
                    eligible=not retry_now and (not rechecked or resume) and isinstance(phase, _ApproachTarget),
                    reference=(phase.target if isinstance(phase, _ApproachTarget)
                               and phase.target.last_seen_at == now_t else None),
                )
                if resume:
                    adaptive._reference = None
            paced = step_outcome.direct or (adaptive is not None and (
                abs(move_delta[0]) > 460 or abs(move_delta[1]) > 260
            ))
            sent = servo.send_split(
                runtime.controller, ret, move_delta[0], move_delta[1], move_fn=relative_camera, near=near_correction,
                between_chunks=lambda: runtime.sleep(_CAST_CHUNK_GAP_S),
            )
            if adaptive is not None and adaptive.swim is not None and adaptive.lead != (0.0, 0.0):
                if not adaptive.has_motion_sample(ret):
                    runtime.log("鱼影预判未应用：分段输入未全部完成。", detail=True)
                    adaptive.clear_history()
                elif adaptive._lead_input == (0, 0):
                    runtime.log("鱼影预判未应用：近距保护、限幅或取整后输入不变。", detail=True)
                else:
                    runtime.log(f"鱼影预判已应用：输入增量 {adaptive._lead_input}，复核续追={rechecked}。", detail=True)
            if trial and not retry_now and sent == move_delta and sent != (0, 0):
                if trial.current is None:
                    runtime.log("甩狙跳过学习：输入前无同帧鱼影。", detail=True)
                _record_flick_input(trial, phase, servo, sent, step_outcome.direct)
            if sent == (0, 0):
                loop_exit = _ExitNeedCancelPull(reason="timeout", abort_triggered=False, target=_phase_target(phase))
                break
            cam_motion.mark_move_origin()
            if trace_approach:
                response = _CastResponse(task_time.monotonic() + _CAST_RESPONSE_TIMEOUT_S, near=near_correction)
            if step_outcome.direct:
                settler.start()
            else:
                settler.stop()
            if adaptive is not None:
                delay = adaptive.profile.settle_s
                if paced:
                    multi_chunk = abs(move_delta[0]) > 460 or abs(move_delta[1]) > 260
                    delay = max(0.115 if multi_chunk else 0.095, delay)
                runtime.sleep(delay)
            else:
                runtime.sleep(_CAST_DIRECT_SETTLE_S if settler.active else _CAST_AIM_STEP_SETTLE_S)

        if loop_exit is None:
            if runtime.stopped:
                loop_exit = _ExitUserStopped(frame=evidence.last_frame)
            else:
                best = evidence.best_ring_diag
                runtime.log(
                    f"闭环瞄准超时未触发实线命中（最佳 cov={best[0]:.2f}, tr={best[1]}, ib={best[2]}），取消本次抛竿。",
                    detail=True,
                )
                loop_exit = _ExitNeedCancelPull(
                    reason="timeout",
                    abort_triggered=False,
                    target=_phase_target(phase),
                )

        if isinstance(loop_exit, _ExitStaminaExhausted):
            plan = _ReleaseStamina(frame=loop_exit.frame)
        elif isinstance(loop_exit, _ExitUserStopped):
            plan = _ReleaseStopped(frame=loop_exit.frame)
        elif runtime.stopped:
            plan = _ReleaseStopped(frame=evidence.last_frame)
        elif isinstance(loop_exit, _ExitHitLocked):
            plan = _ReleaseCastNow(kind="hit_cast", frame=loop_exit.aim_frame, target=loop_exit.target)
        else:
            _reset_recovery(servo, settler)
            plan = _execute_cancel_pull(
                loop_exit,
                runtime=runtime,
                servo=servo,
                evidence=evidence,
                detect_reticle=_detect_reticle,
                move_fn=relative_camera,
                ocean_side=ocean_side,
                cancel_direction=cancel_direction,
                verify_fish_before_release=verify_fish_before_release,
                quality_policy=quality_policy,
                track_coastal_target=track_coastal_target,
            )
    finally:
        set_left_hold(adapter, False, allow_background=False)
        release_at = wall_time.perf_counter()

    if isinstance(plan, _ReleaseStamina):
        return AimResult("stamina", plan.frame, None)
    if isinstance(plan, _ReleaseStopped) or runtime.stopped:
        return AimResult("stopped", evidence.last_frame, evidence.drop_xy)
    if isinstance(plan, _ReleaseCancelled):
        if adaptive is not None and plan.reason in ("out_of_range", "timeout", "no_reticle"):
            # A device change can push a formerly safe direct move off screen.
            # Probe on the next cast without overwriting the last known good file.
            adaptive.profile.probe_next = True
        return _settle_cancelled_release(
            plan,
            runtime=runtime,
            adapter=adapter,
            fishing_vision=fishing_vision,
            evidence=evidence,
            monotonic_fn=task_time.monotonic,
        )

    if adaptive is not None and isinstance(loop_exit, _ExitHitLocked) and not retry_used:
        adaptive.commit(runtime)
    return evidence.build_result(
        plan.kind,
        plan.frame,
        cancel_reason=None,
        target=plan.target,
        clear_target_source=plan.clear_target_source,
        released_at=release_at,
    )
