"""Independent production cast-aim entry.

This module owns its own aim loop, reticle gain state, and cache.  The legacy
``aim_and_cast_reticle`` function and its callers are untouched.  The first
production slice intentionally reuses the existing observation/target helpers
read-only while keeping all mutable aim state new, so the new entry can be
selected explicitly and rolled back at the entry boundary.

The source of truth for the first slice is still the existing reticle detector
(``detect_cast_reticle``).  The independent bobber/reticle motion tracker is
currently used only by the calibration diagnostic as a cross-check; it has not
entered the production control chain.  A future independent observer can replace
it only after recalibrating the input mapping and validating hit/miss/red states.

This module is a deliberate independent fork of the legacy aim loop.  Legacy
fixes do not automatically propagate here; the parity test in
``tests/test_cast_aim_entry.py`` is the required behavior-alignment gate for
changes that affect both entries.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
import math
from typing import Callable, Literal

import numpy as np

from maapetit.agent import debug_hud
from maapetit.agent.cast_aim_calibration import (
    CAST_AIM_GAIN_MAX,
    CAST_AIM_GAIN_MIN,
    CastAimGainStore,
)
from maapetit.agent.cast_aim_local_gain import CastAimLocalGainTable
from maapetit.agent.coastal_vision import (
    AimResult,
    COASTAL_FISH_MAX_Y,
    CastReticle,
    CoastalAdaptiveTracker,
    FishShadow,
    _AimEvidence,
    _AimPhase,
    _ApproachTarget,
    _AwaitingTarget,
    _CAST_AIM_STEP_SETTLE_S,
    _CAST_CHUNK_GAP_S,
    _CAST_DIRECT_DRIFT_PX,
    _CAST_DIRECT_MAX_SAMPLES,
    _CAST_DIRECT_MAX_TRAVEL_ERROR,
    _CAST_DIRECT_MIN_DISTANCE,
    _CAST_DIRECT_NEAR_PX,
    _CAST_DIRECT_SAMPLE_GAP_S,
    _CAST_DIRECT_SETTLE_S,
    _CAST_RESPONSE_TIMEOUT_S,
    _CAST_TARGET_HIT_RADIUS,
    _CAST_TARGET_SNAP_RADIUS,
    _CastResponse,
    _DirectHitConfirmed,
    _ExitHitLocked,
    _ExitNeedCancelPull,
    _ExitStaminaExhausted,
    _ExitUserStopped,
    _LoopExit,
    _MICRO_SWEEP_OFFSETS,
    _MicroProbing,
    _NudgeHit,
    _NudgeOutcome,
    _NudgeSlipped,
    _RecheckContinue,
    _ReleaseCancelled,
    _ReleaseCastNow,
    _ReleasePlan,
    _ReleaseStamina,
    _ReleaseStopped,
    _SteeringMove,
    _TrackedFish,
    _accept_any_reticle,
    _compute_steering_step,
    _confirm_direct_hit,
    _confirm_verified_hit,
    _execute_cancel_pull,
    _phase_first_live_snap,
    _phase_target,
    _refresh_phase_from_scan,
    _settle_cancelled_release,
    _split_reticle_move,
    _update_clamp_state,
    detect_fish_shadows,
    detect_runtime_reticle,
    normalize_fish_target_quality,
    segment_open_ocean,
)
from maapetit.agent.img_types import Frame
from maapetit.agent.protocols import (
    CoastalVisionProtocol,
    FishingVisionProtocol,
    ForegroundInputProtocol,
    RuntimeProtocol,
)

@dataclass
class _CastAimReticleHistory:
    prev_ret: CastReticle | None = None
    prev_move: tuple[int, int] | None = None

    def predict_hint(self, gain_x: float, gain_y: float) -> tuple[int, int] | None:
        ret = self.prev_ret
        if ret is None or ret.state not in ("hit", "miss"):
            return None
        move = self.prev_move
        if move is not None:
            return (
                int(round(ret.cx + move[0] / max(gain_x, 1.0))),
                int(round(ret.cy + move[1] / max(gain_y, 1.0))),
            )
        return (ret.cx, ret.cy)

    def motion_sample(self, curr_ret: CastReticle) -> tuple[int, int, int, int] | None:
        if self.prev_ret is None or self.prev_move is None:
            return None
        return (
            self.prev_move[0],
            self.prev_move[1],
            curr_ret.cx - self.prev_ret.cx,
            curr_ret.cy - self.prev_ret.cy,
        )

    def record(self, ret: CastReticle, move: tuple[int, int]) -> None:
        self.prev_ret = ret
        self.prev_move = move

    def clear(self) -> None:
        self.prev_ret = None
        self.prev_move = None


class _CastAimReticleServo:
    """Independent fork of the legacy reticle servo; no shared mutable state.

    The legacy and independent entries intentionally own separate loops.  Any
    safety/gain fix that must apply to both entries needs its own parity test
    in ``tests/test_cast_aim_entry.py``; this class must not inherit the legacy
    servo and silently claim shared behavior.
    """

    def __init__(
        self,
        tracker: CoastalAdaptiveTracker,
        vertical_scale: float,
        *,
        flick: bool = False,
        local_gain: Callable[[float, float], tuple[float, float] | None] | None = None,
        direct_fraction_cap: float | None = None,
    ) -> None:
        self.flick = flick
        self._local_gain = local_gain
        self._used_local = False
        self._direct_fraction_cap = direct_fraction_cap
        # A long or short first move alone does not prove that sensitivity changed.
        # Require agreement from the next independent correction in this cast.
        self._gain_candidate: dict[int, tuple[int, float]] = {}
        self._sample_consumed = False
        self._tracker = tracker
        self._vertical_scale = float(vertical_scale)
        self._history = _CastAimReticleHistory()
        # Verified from live SeizeInput telemetry: ~3.5-4.5 mouse counts per 1280x720 reticle px.
        # Start slightly conservative (3.2) on cast #1, self-calibrate on observed displacement,
        # and reuse the learned per-PC ratio across subsequent casts via `tracker`.
        saved_gain = tracker.reticle_gain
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

    def calibrate(self, ret: CastReticle, *, direct: bool = False) -> None:
        if self._used_local:
            # Local-gain corrections must not also train the global gain.
            self._sample_consumed = True
            return
        motion_sample = self._history.motion_sample(ret)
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
            if not CAST_AIM_GAIN_MIN <= observed <= CAST_AIM_GAIN_MAX:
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
                        self._tracker.clear_correction_gain(axis)
                        weight = 0.8 if first_gain > gain else 0.95
                        return gain + weight * (min(first_gain, observed) - gain)
                # The camera can still pan on the first move. Learn from two regular
                # corrections instead of requiring either to agree with that move.
                scale = self._vertical_scale if axis else 1.0
                normalized = observed * scale
                if (
                    abs(sent) >= 120
                    and CAST_AIM_GAIN_MIN <= normalized <= CAST_AIM_GAIN_MAX
                ):
                    confirmed = self._tracker.confirm_correction_gain(axis, normalized)
                    if confirmed is not None:
                        # High ratios near the cast boundary can be transient. Once
                        # calibrated, don't let two clipped steps replace a good gain.
                        weight = 0.25 if self._tracker.axis_calibrated(axis) else 0.8
                        return gain + weight * (confirmed / scale - gain)
                return None
            if self.flick and direct and abs(sent) < 120:
                return None
            if not direct:
                self._tracker.clear_correction_gain(axis)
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
            self._tracker.record_reticle_gain(
                self.gain_x,
                self.gain_y * self._vertical_scale,
                observed=(gx is not None, gy is not None),
                max_gain=CAST_AIM_GAIN_MAX,
            )

    def response(self, ret: CastReticle) -> tuple[float, float, float] | None:
        """Background animation is not evidence of movement along the commanded axis."""
        sample = self._history.motion_sample(ret)
        if sample is None or self._sample_consumed:
            return None
        dx, dy, rx, ry = sample
        ex, ey = dx / self.gain_x, dy / self.gain_y
        travel = math.hypot(ex, ey)
        if travel < 10.0:
            return None
        progress = (rx * ex + ry * ey) / travel
        return travel, math.hypot(rx, ry), progress

    def awaiting_response(self, ret: CastReticle, *, near: bool = False) -> bool:
        sample = self.response(ret)
        if sample is None:
            return False
        travel, _, progress = sample
        threshold = min(4.0, travel * 0.25) if near else min(8.0, travel * 0.35)
        return progress < threshold

    def response_detail(self, ret: CastReticle, count: int) -> str:
        sample = self.response(ret)
        prev = self._history.prev_ret
        if sample is None or prev is None:
            return ""
        travel, actual, progress = sample
        return (
            f"落点 ({prev.cx},{prev.cy}) → ({ret.cx},{ret.cy})，预计 {travel:.1f}px，"
            f"实际 {actual:.1f}px，沿输入方向 {progress:.1f}px，采样 {count} 次，"
            f"疑似移动受限={'是' if self.is_clamped(ret) else '否'}"
        )

    def crossed_target(self, ret: CastReticle, target: _TrackedFish) -> bool:
        prev = self._history.prev_ret
        if prev is None:
            return False
        return any(
            (before - aim) * (after - aim) < 0 and abs(after - aim) > _CAST_DIRECT_DRIFT_PX
            for before, after, aim in ((prev.cx, ret.cx, target.x), (prev.cy, ret.cy, target.y))
        )

    def is_clamped(self, ret: CastReticle) -> bool:
        motion_sample = self._history.motion_sample(ret)
        if motion_sample is None:
            return False
        sent_dx, sent_dy, drx, dry = motion_sample
        expected = math.hypot(
            sent_dx / max(self.gain_x, 0.1),
            sent_dy / max(self.gain_y, 0.1),
        )
        actual = math.hypot(drx, dry)
        # At high sensitivity a small, legitimate correction can be only 2-5 px.
        # Only call it clamped when this command should have moved much farther
        # and the observed travel is clearly below that expectation.
        return expected >= 6.0 and actual < expected * 0.5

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
    ) -> None:
        self._sample_consumed = False
        self._history.record(ret, (dx, dy))
        move_fn(controller, dx, dy, humanize=False)

    def send_split(
        self,
        controller: object,
        ret: CastReticle,
        dx: int,
        dy: int,
        *,
        move_fn: Callable[..., object],
        between_chunks: Callable[[], None] | None = None,
    ) -> None:
        self._history.clear()
        self._sample_consumed = False
        chunks = _split_reticle_move(dx, dy, max_dx_chunk=460 if between_chunks else None)
        for index, (step_dx, step_dy) in enumerate(chunks):
            if index and between_chunks is not None:
                between_chunks()
            if move_fn(controller, step_dx, step_dy, humanize=False) is False:
                # The requested total no longer describes the cursor displacement.
                self._gain_candidate.clear()
                return
        self._history.record(ret, (dx, dy))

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
        if direct and dist > _CAST_DIRECT_MIN_DISTANCE:
            self._used_local = False
            # Use one feedback interval, even if the vertical input needs splitting.
            # Budget more chunks only after observing the relevant axes. Keep the
            # single-input limits separate from the total travel budget.
            dx, dy = ex * self.gain_x, ey * self.gain_y
            fraction = self._tracker.direct_fraction(ex, ey)
            if self._direct_fraction_cap is not None:
                fraction = min(fraction, self._direct_fraction_cap)
            # On high-sensitivity devices retain a margin while reversing overshoot.
            if self._tracker.flick_overran:
                fraction = min(fraction, 0.90)
            budget = (4, 7, 10)[self._tracker.direct_confidence(ex, ey)]
            limit = max(abs(dx) / (budget * 460), abs(dy) / (budget * 260))
            if limit > 1.0:
                fraction = min(fraction, 1.0 / limit)
            return round(dx * fraction), round(dy * fraction)

        # Coarse-to-fine approach: take brisk steps while far (>150 px), then smoothly
        # brake into fine micro-steps as the reticle nears the fish so it settles near
        # center instead of overshooting past the fish onto the seaward side.
        if dist > 150.0:
            scale_boost = 0.92 if ret.state == "red" else 0.85
            max_dx = 460 if ret.state == "red" else 320
            max_dy = 250 if ret.state == "red" else 210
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
        local = (
            self._local_gain(ret.cx, ret.cy)
            if self._local_gain is not None and dist <= 220.0
            else None
        )
        self._used_local = local is not None
        gain_x = local[0] if local is not None else self.gain_x
        gain_y = (local[1] / self._vertical_scale) if local is not None else self.gain_y
        dx = int(max(-max_dx, min(max_dx, round(ex * gain_x * scale_boost))))
        # Note: relative_camera caps |dy| <= 300; stay safely within +-260.
        dy = int(max(-max_dy, min(max_dy, round(ey * gain_y * scale_boost))))
        if dx == 0 and abs(ex) >= 5.0:
            dx = 24 if ex > 0 else -24
        if dy == 0 and abs(ey) >= 5.0:
            dy = 24 if ey > 0 else -24
        return (dx, dy)

    def probe_move(self, ret: CastReticle, phase: _MicroProbing) -> tuple[int, int]:
        self._used_local = False
        off_x, off_y = _MICRO_SWEEP_OFFSETS[phase.step - 1]
        probe_x = phase.anchor[0] + off_x * phase.scale
        probe_y = phase.anchor[1] + off_y * phase.scale
        dx = int(max(-320, min(320, round((probe_x - ret.cx) * self.gain_x))))
        dy = int(max(-220, min(220, round((probe_y - ret.cy) * self.gain_y))))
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
        self._used_local = False
        self.send_single(runtime.controller, ret, dx, dy, move_fn=move_fn)
        runtime.sleep(0.065)
        post = runtime.capture()
        post_hint = (
            int(round(ret.cx + dx / max(self.gain_x, 1.0))),
            int(round(ret.cy + dy / max(self.gain_y, 1.0))),
        )
        post_ret = detect_reticle(post, post_hint)
        if post_ret is not None and post_ret.state == "hit" and accept_post(post_ret):
            return _NudgeHit(ret=post_ret, frame=post, rolled_back=False)

        move_fn(runtime.controller, -dx, -dy, humanize=False)
        runtime.sleep(0.065)
        back = runtime.capture()
        back_ret = detect_reticle(back, (ret.cx, ret.cy))
        if back_ret is not None and back_ret.state == "hit" and accept_back(back_ret):
            return _NudgeHit(ret=back_ret, frame=back, rolled_back=True)
        # The inverse input is not represented by the original nudge sample.
        self.clear_history()
        return _NudgeSlipped(last_frame=back)


def _aim_and_cast_reticle_v2_core(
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
    unhide_upward_on_miss: bool = False,
    local_gain: Callable[[float, float], tuple[float, float] | None] | None = None,
) -> AimResult:
    """Hold Left Mouse Button and closed-loop steer the cast reticle onto a fish until solid HIT.

    - While holding LMB, the camera locks in place and mouse deltas move the 2D cast reticle.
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
    # use the new locked-camera position.
    trace_approach = direct_first_move and track_coastal_target
    direct_pending = trace_approach
    settling = False
    response = _CastResponse(deadline=0.0, near=False)
    retry_used = False
    retrying = False
    retry_pixels: Frame | None = None
    settle_count = 0
    previous_sample: CastReticle | None = None
    previous_pixels: Frame | None = None
    quality_policy = normalize_fish_target_quality(target_quality)
    adapter.release()
    adapter.check()

    init_now = task_time.monotonic()
    active_tracker = tracker if tracker is not None else CoastalAdaptiveTracker()
    trial_active = trace_approach and active_tracker.has_active_trial
    evidence = _AimEvidence(last_frame=runtime.capture())
    servo = _CastAimReticleServo(
        active_tracker,
        runtime.capture_vertical_scale,
        flick=trace_approach,
        local_gain=local_gain,
        direct_fraction_cap=0.80,
    )
    if trace_approach and not active_tracker.allow_flick():
        direct_pending = False
        runtime.log("连续两次首段过冲，本次改用分段瞄准。", detail=True)
    phase: _AimPhase = (
        _ApproachTarget(target=_TrackedFish.from_initial(initial_target, init_now))
        if initial_target is not None
        else _AwaitingTarget()
    )
    cached_ocean: Frame | None = None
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
                return [f for f in fishes if abs(f.cx - exclude_xy[0]) > 72.0 or abs(f.cy - exclude_xy[1]) > 50.0]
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
    set_left_hold(adapter, True, allow_background=False)
    try:
        runtime.sleep(max(0.18, min(0.25, fallback_hold_s)))
        aim_started_at = task_time.monotonic()
        aim_deadline = aim_started_at + timeout_s
        loop_exit: _LoopExit | None = None

        while task_time.monotonic() < aim_deadline and not runtime.stopped:
            adapter.check()
            frame = runtime.capture()
            now_t = task_time.monotonic()
            evidence.last_frame = frame
            evidence.last_aim_frame = frame

            ret = _detect_reticle(frame, None if missing_ret_streak > 0 or retry_pixels is not None else servo.predict_hint())
            evidence.last_ret = ret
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
                if debug_hud.is_active():
                    debug_hud.update_fishing(
                        phase="aiming",
                        phase_label="闭环瞄准中",
                        detail=f"未识别到抛竿指示器 ({missing_ret_streak}/{max_missing})",
                        timer_label="瞄准超时",
                        elapsed_s=max(0.0, now_t - aim_started_at),
                        timeout_s=timeout_s,
                        fish_shadow={
                            "state": "aiming",
                            "reticle_state": "missing",
                        },
                    )
                # Only run OCR for zero-stamina toast when reticle failed to appear
                # (keeps the active aiming loop running at ~10-12 FPS instead of ~1.8 FPS).
                if missing_ret_streak == 2:
                    if runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame, ignore_case=True) is not None:
                        loop_exit = _ExitStaminaExhausted(frame=frame)
                        break
                # On sunken inland ponds, the initial reticle can spawn tucked beneath the overhanging
                # grass cliff lip at the bottom edge of the pond; nudging the reticle upward reveals it.
                if unhide_upward_on_miss and not settling and missing_ret_streak in (2, 3, 4):
                    if missing_ret_streak == 2:
                        runtime.log("未识别到抛竿落点，疑似被岸边草地遮挡，尝试上移落点显露。", detail=True)
                    relative_camera(runtime.controller, 0, -240, humanize=False)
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

            evidence.observe_reticle(frame, ret)

            # Wait for actual reticle motion, even when the game renders fresh
            # scenery. Never stack compensation on an unacknowledged command.
            retry_now = False
            if trace_approach and ret.state != "hit" and servo.awaiting_response(ret, near=response.near):
                response.observe(frame)
                if now_t < response.deadline:
                    runtime.sleep(_CAST_DIRECT_SAMPLE_GAP_S)
                    continue
                detail = servo.response_detail(ret, response.samples)
                if settling or retry_used or ret.state != "miss":
                    reason = "out_of_range" if response.frame_updated and servo.is_clamped(ret) else "timeout"
                    runtime.log(f"落点未响应移动，取消本次瞄准（{reason}）：{detail}。", detail=True)
                    loop_exit = _ExitNeedCancelPull(reason=reason, abort_triggered=False, target=cur_target)
                    break
                # One extra observation, without a predicted position hint. Do not
                # replay an old delta: rescan the target and recompute the correction.
                if retry_pixels is None:
                    runtime.log(f"纠偏响应不足，复测落点：{detail}。", detail=True)
                    retry_pixels = frame[::16, ::16].copy()
                    runtime.sleep(_CAST_AIM_STEP_SETTLE_S)
                    continue
                if np.array_equal(retry_pixels, frame[::16, ::16]):
                    runtime.log(f"纠偏复测画面未更新，取消本次瞄准：{detail}。", detail=True)
                    loop_exit = _ExitNeedCancelPull(reason="timeout", abort_triggered=False, target=cur_target)
                    break
                retry_used = retry_now = True
                servo.clear_history()
                if isinstance(phase, _MicroProbing):
                    phase = _ApproachTarget(target=phase.target)
                runtime.log(f"纠偏复测仍未响应，重新定位后限幅重试：{detail}。", detail=True)
            retry_pixels = None

            # Observe the long move before calibrating or issuing a second input.
            # Re-enter the normal loop to preserve the deadline and stop checks.
            if settling and cur_target is not None:
                gap = math.hypot(ret.cx - cur_target.x, ret.cy - cur_target.y)
                settle_count += 1
                previous = previous_sample
                drift = math.hypot(ret.cx - previous.cx, ret.cy - previous.cy) if previous else 0.0
                # Copy a small frame sample; some backends reuse their capture buffer.
                pixels = frame[::16, ::16]
                duplicate = previous_pixels is not None and drift == 0 and np.array_equal(previous_pixels, pixels)
                moving = drift > _CAST_DIRECT_DRIFT_PX
                if trial_active and previous is not None:
                    prior_gap = math.hypot(previous.cx - cur_target.x, previous.cy - cur_target.y)
                    if gap - prior_gap >= 24.0:
                        active_tracker.aim_trial_reject("首段明显回弹")
                observe = ret.state != "hit" and (previous is None or moving or duplicate)
                status = "重复画面" if duplicate else "继续观察" if observe else "结束观察"
                runtime.log(
                    f"首段复测：落点 {ret.state} ({ret.cx},{ret.cy})，距目标 {gap:.0f}px，"
                    f"帧间位移 {drift:.0f}px，{status}。", detail=True,
                )
                if observe:
                    if settle_count >= _CAST_DIRECT_MAX_SAMPLES:
                        runtime.log("首段落点持续移动或画面未更新，取消本次抛竿。", detail=True)
                        loop_exit = _ExitNeedCancelPull(reason="timeout", abort_triggered=False, target=cur_target)
                        break
                    previous_sample = ret
                    previous_pixels = pixels.copy()
                    near_or_moving = gap <= _CAST_DIRECT_NEAR_PX or moving
                    runtime.sleep(_CAST_AIM_STEP_SETTLE_S if near_or_moving else _CAST_DIRECT_SAMPLE_GAP_S)
                    continue
                if moving or duplicate:
                    servo.clear_history()
                active_tracker.record_flick_result(
                    overshot=ret.state != "hit" and servo.crossed_target(ret, cur_target),
                )

            # Calibrate before processing a solid lock, including single-step hits.
            before_gain = (servo.gain_x, servo.gain_y)
            if retrying:
                # A late response can include both commands; never teach that as gain.
                runtime.log(f"纠偏重试收到反馈：{servo.response_detail(ret, response.samples + 1)}。", detail=True)
                servo.clear_history()
                retrying = False
            else:
                servo.calibrate(ret, direct=settling)
            if trace_approach and not settling and before_gain != (servo.gain_x, servo.gain_y):
                runtime.log(
                    f"纠偏校准：倍率 ({before_gain[0]:.2f},{before_gain[1]:.2f}) → "
                    f"({servo.gain_x:.2f},{servo.gain_y:.2f})。", detail=True,
                )
            if settling:
                runtime.log(
                    f"首段校准：落点 ({ret.cx},{ret.cy})，更新后倍率 ({servo.gain_x:.2f},{servo.gain_y:.2f})。",
                    detail=True,
                )
            settling = False

            # Gate incidental gold-target hits before the final release check. Ordinary casts
            # must not be gated against pre-aim coordinates: holding LMB shifts the camera
            # by ~70-190 px, and the game's solid ring can lock well off the fish center.
            hit_allowed = True
            if (
                cur_target is not None
                and (quality_policy == "gold_only" or cur_target.is_gold)
                and math.hypot(ret.cx - cur_target.x, ret.cy - cur_target.y)
                > (_CAST_TARGET_SNAP_RADIUS if cur_target.first_live_snap else _CAST_TARGET_HIT_RADIUS)
            ):
                hit_allowed = False

            if ret.state == "hit":
                direct_pending = False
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
                    abort_check=abort_check,
                    move_fn=relative_camera,
                    monotonic_fn=task_time.monotonic,
                )
                if not isinstance(recheck_res, _RecheckContinue):
                    loop_exit = recheck_res
                    break
                phase = recheck_res.phase
                now_t = recheck_res.now_t
                if recheck_res.center_nudge_used:
                    center_nudges_done += 1
                    if trial_active:
                        active_tracker.aim_trial_motion(
                            direct=False, probing=False, retry=False
                        )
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

            # Refresh visible open-water fish shadows & estimate 2D swimming velocity on static camera.
            # Cache ocean_mask once on the locked aiming camera (~3x faster loop) and mask out the
            # active cast reticle itself so its glowing ring/halo on dark night water is never
            # self-detected as a moving fish shadow.
            if not rechecked:
                ret_exclude = (float(ret.cx), float(ret.cy)) if ret.state in ("hit", "miss") else None
                all_fishes = _scan_fish(frame, ret_exclude, _phase_first_live_snap(phase))
                phase = _refresh_phase_from_scan(
                    phase,
                    ret,
                    all_fishes,
                    now_t,
                    track_coastal_target=track_coastal_target,
                    quality_policy=quality_policy,
                    runtime=runtime,
                )

            clamp_outcome = _update_clamp_state(phase, ret, servo, runtime=runtime)
            if isinstance(clamp_outcome, _ExitNeedCancelPull):
                loop_exit = clamp_outcome
                break
            phase = clamp_outcome

            step_outcome = _compute_steering_step(
                phase,
                ret,
                servo,
                predictive_lead=predictive_lead,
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
                if isinstance(phase, _MicroProbing):
                    reason = "微扫" if phase.step else "收心纠偏"
                runtime.log(
                    f"瞄准[{reason}] 落点 {ret.state} ({ret.cx},{ret.cy})，鱼影 ({target.x:.0f},{target.y:.0f})，"
                    f"距离 {math.hypot(target.x - ret.cx, target.y - ret.cy):.0f}px，"
                    f"输入 {move_delta}，倍率 ({servo.gain_x:.2f},{servo.gain_y:.2f})。", detail=True,
                )
            if trial_active:
                active_tracker.aim_trial_motion(
                    direct=step_outcome.direct,
                    retry=retry_now,
                    probing=isinstance(phase, _MicroProbing) and phase.step > 0,
                )
            servo.send_split(
                runtime.controller, ret, move_delta[0], move_delta[1], move_fn=relative_camera,
                between_chunks=(lambda: runtime.sleep(_CAST_CHUNK_GAP_S)) if step_outcome.direct else None,
            )
            if trace_approach:
                response = _CastResponse(task_time.monotonic() + _CAST_RESPONSE_TIMEOUT_S, near=near_correction)
            settling = step_outcome.direct
            runtime.sleep(_CAST_DIRECT_SETTLE_S if settling else _CAST_AIM_STEP_SETTLE_S)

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
            if trial_active:
                active_tracker.aim_trial_reject("取消抛竿")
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

    if isinstance(plan, _ReleaseStamina):
        return AimResult("stamina", plan.frame, None)
    if isinstance(plan, _ReleaseStopped) or runtime.stopped:
        return AimResult("stopped", evidence.last_frame, evidence.drop_xy)
    if isinstance(plan, _ReleaseCancelled):
        return _settle_cancelled_release(
            plan,
            runtime=runtime,
            adapter=adapter,
            fishing_vision=fishing_vision,
            evidence=evidence,
            monotonic_fn=task_time.monotonic,
        )

    return evidence.build_result(
        plan.kind,
        plan.frame,
        cancel_reason=None,
        target=plan.target,
        clear_target_source=plan.clear_target_source,
    )


class _CastAimFlickAdapter:
    """Adapter letting the shared per-cast trial logic write the new cache."""

    def __init__(self, store: CastAimGainStore) -> None:
        self.store = store
        self.key = (store.mode, *store.content_size)

    def save(self, gain: tuple[float, float], observed: tuple[bool, bool]) -> bool:
        return self.store.save(gain, observed=observed)


def aim_and_cast_reticle_v2(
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
    abort_check: Callable[[Frame, CastReticle | None], str | None] | None = None,
    verify_fish_before_release: bool = False,
    predictive_lead: bool = True,
    direct_first_move: bool = False,
    unhide_upward_on_miss: bool = False,
    calibration_mode: Literal["coastal", "pond"] = "coastal",
    session_tracker: CoastalAdaptiveTracker | None = None,
) -> AimResult:
    """Production entry for the independent cast-aim path.

    ``session_tracker`` must be a fresh new-entry tracker shared across casts of
    this action.  Passing the legacy tracker is not supported.  The entry never
    writes the legacy flick cache.
    """
    active_tracker = session_tracker if session_tracker is not None else CoastalAdaptiveTracker()
    viewport = getattr(runtime, "frame_viewport", None)
    content_size = getattr(viewport, "content_size", None)
    store = (
        CastAimGainStore(calibration_mode, content_size)
        if content_size is not None
        else None
    )
    cache_adapter = _CastAimFlickAdapter(store) if store is not None else None
    if store is not None:
        cache_key = cache_adapter.key if cache_adapter is not None else None
        if active_tracker.aim_cache_key != cache_key:
            active_tracker.reset_reticle_gain()
        state = store.load_state()
        if state is None or not state.complete:
            runtime.log(
                "当前分辨率没有完整的独立抛竿标定文件，请清空缓存后在实验性任务中"
                "重新运行对应的抛竿标定任务。",
            )
            return AimResult(
                "calibration_missing",
                runtime.capture(),
                cancel_reason="cast_aim_calibration_missing",
            )
        if active_tracker.reticle_gain is None:
            seed = store.load_seed()
            if seed is not None:
                active_tracker.record_reticle_gain(
                    seed.x,
                    seed.y,
                    observed=(seed.observed_x, seed.observed_y),
                    max_gain=CAST_AIM_GAIN_MAX,
                )
                runtime.log(f"独立瞄准已加载{seed.source}倍率：{active_tracker.reticle_gain}。", detail=True)
    local_query: Callable[[float, float], tuple[float, float] | None] | None = None
    if store is not None and state.needs_local:
        local_table = CastAimLocalGainTable(
            calibration_mode,
            store.content_size,
            path=store.path.with_name(f"local-{store.path.name}"),
        )
        if local_table.load():
            local_query = local_table.query
            runtime.log("独立瞄准已加载局部增益表。", detail=True)
    active_tracker.start_aim_session(cache_adapter)
    result: AimResult | None = None
    try:
        result = _aim_and_cast_reticle_v2_core(
            runtime,
            adapter,
            coastal,
            fishing_vision,
            mode=mode,
            initial_target=initial_target,
            ocean_side=ocean_side,
            fallback_hold_s=fallback_hold_s,
            timeout_s=timeout_s,
            target_quality=target_quality,
            fish_detector=fish_detector,
            cancel_direction=cancel_direction,
            tracker=active_tracker,
            abort_check=abort_check,
            verify_fish_before_release=verify_fish_before_release,
            predictive_lead=predictive_lead,
            direct_first_move=direct_first_move,
            unhide_upward_on_miss=unhide_upward_on_miss,
            local_gain=local_query,
        )
    finally:
        if active_tracker.has_active_trial:
            if result is None:
                active_tracker.abort_aim_session()
            else:
                active_tracker.finish_flick(runtime, result, max_gain=CAST_AIM_GAIN_MAX)
    return result
