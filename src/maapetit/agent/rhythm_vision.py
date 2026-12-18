"""Shared OpenCV vision & beat-replay helpers for 阿莱舞台「节奏挑战」in 《星布谷地》(Petit Planet).

Kept in a registration-free module so both resident assist (`daily/exploration.py`)
and future standalone tasks can import it cleanly without re-running `@agent_action`.

Design overview (100% vision-only, zero audio dependency, BPM-adaptive):
- Every gameplay round alternates between two equal-duration bars:
  1. LISTEN bar: top-center white banner 「记住当前动作」 while host 阿莱 demonstrates
     1..5 single-key poses (`A` left, `W` up, `D` right) from a fixed camera angle.
  2. PLAY bar: top-center yellow banner 「一起跳！」 where the player reproduces those
     exact poses on the matching musical beats.
- Session entry uses strict alpha-masked template matching (`banner_listen.png` /
  `banner_play.png`) for zero false positives anywhere outside the stage.
- During LISTEN, sampling runs at full capture rate (~50-60 FPS) with zero artificial
  sleep padding so high-frequency 8th/16th notes (110..170 BPM) and bar boundaries are
  captured at ~16-20ms resolution instead of 45ms.
- During PLAY, screencap is locked out ahead of every scheduled note and keys fire via
  low-latency key-down/short-hold/key-up (~22ms instead of 66ms blocking click_key),
  using sub-millisecond final pacing so rapid bursts land cleanly on beat.
- Consecutive identical keys (e.g. `W-W-W`, `A-A-D`, `A-A-A-A`) are separated from
  exit-to-idle animations via local motion-valley arming plus a causal post-impulse
  recovery check: a genuine same-pose retrigger dips and snaps back up without falling
  into `IDLE` (even when a different pose follows immediately on Hard difficulty).
"""
from __future__ import annotations

from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
import time as wall_time
from typing import TYPE_CHECKING, Protocol

import cv2
import numpy as np

from maapetit.agent.img_types import Frame
from maapetit.agent.daily.runtime import RESOURCE
from maapetit.agent.game_view import REFERENCE_SIZE, scale_vertical_roi

if TYPE_CHECKING:
    from maapetit.agent.navigation.controller import ForegroundInput


class _WaitJob(Protocol):
    @property
    def succeeded(self) -> bool: ...


class _PostHandle(Protocol):
    def wait(self) -> _WaitJob: ...


class _RhythmController(Protocol):
    def post_key_down(self, key: int) -> _PostHandle: ...
    def post_key_up(self, key: int) -> _PostHandle: ...


# Normalized 1280x720 ROIs calibrated from full 《星布谷地》 rhythm-challenge captures.
LISTEN_BANNER_ROI = (504, 176, 272, 58)
PLAY_BANNER_ROI = (552, 176, 164, 58)
BANNER_COLOR_ROI = (500, 180, 280, 56)
HOST_POSE_ROI = (570, 330, 140, 180)
HOST_POSE_SEARCH_PAD = 9

# Verified across full 5-minute session capture:
#   non-gameplay max <= 0.245, active gameplay >= 0.993.
BANNER_MATCH_THRESHOLD = 0.72
HOST_MIN_CONFIDENCE = 0.45

# Instantaneous frame-0 banner color thresholds (used ONLY once session is confirmed active).
PLAY_BANNER_YELLOW_MIN = 280
LISTEN_BANNER_WHITE_MIN = 350

# Motion impulse parameters (compared against a ~33.3ms reference frame).
MOTION_REF_TARGET_DT = 0.0333
MOTION_REF_MIN_DT = 0.022
MOTION_REF_MAX_DT = 0.095
# Only gently attenuate wide capture stalls (>55ms); do NOT linearly deflate 40-50ms frames.
MOTION_NORM_START_DT = 0.055
RETRIG_ARM_MOTION = 7.8
RETRIG_SPIKE_MOTION = 10.5
RETRIG_MIN_PROMINENCE = 3.2
# Softer motion threshold used ONLY when paired with a deep V-dip + full score rebound
# (e.g. smooth A->A or D->D same-key repeats whose peak motion hovers around 9.5..10.0).
RETRIG_SOFT_MOTION = 8.5
RETRIG_SOFT_PROMINENCE = 2.8
DUPLICATE_FRAME_DIFF_MAX = 0.5
RETRIG_LOCAL_ARM_MOTION = 23.0
RETRIG_LOCAL_SPIKE_MOTION = 25.0
RETRIG_LOCAL_MIN_PROMINENCE = 7.0
RETRIG_LOCAL_SOFT_MOTION = 23.0
RETRIG_LOCAL_SOFT_PROMINENCE = 5.5
RETRIG_LOCAL_SNAP_MOTION = 38.0
RETRIG_LOCAL_SNAP_PROMINENCE = 15.0
RETRIG_LOCAL_ADAPTIVE_ONSET = 38.0
RETRIG_LOCAL_ADAPTIVE_CAP = 29.0
RETRIG_LOCAL_STRONG_ONSET = 34.0

# Minimum peak confidence across a contiguous pose run to reject low-confidence IDLE sway flickers.
POSE_RUN_MIN_PEAK_SCORE = 0.68
POSE_RUN_MIN_PEAK_MARGIN = 0.08

# Replay timing offset (seconds) relative to `t_play + (t_onset - t_listen)`.
# Visual pose onset crosses classification threshold ~30-45ms AFTER the musical beat
# and key-down IPC + game input frame add ~35-45ms; -0.055s centers key-down inside
# the PERFECT window across both 30 FPS and 60 FPS captures.
DEFAULT_REPLAY_BIAS = -0.055

# Fast key hold duration for rhythm taps (~1.3 frames at 60 FPS, 3x faster than 65ms click_key).
RHYTHM_KEY_HOLD_SEC = 0.022

# Never start a blocking screencap within this window before a scheduled PLAY note.
PLAY_CAPTURE_LOCKOUT_SEC = 0.095

# Round-1 slow-song opening calibration: on slow tracks (bar >= 2.20s), the "3-2-1"
# countdown's final "1" occupies Beat 0..0.5, so LISTEN banner appears 1/8 bar late (~7/8 bar).
INITIAL_BAR_CALIB_MIN_SEC = 2.20
INITIAL_BAR_CALIB_MAX_EST_SEC = 3.55
INITIAL_BAR_CALIB_ONSET_LAG_SEC = 0.030

VK_MAP: dict[str, int] = {
    "A": ord("A"),
    "W": ord("W"),
    "D": ord("D"),
}


@dataclass(frozen=True)
class BannerHit:
    phase: str  # "LISTEN" | "PLAY"


@dataclass(frozen=True)
class HostSample:
    t: float
    pose: str  # "IDLE" | "A" | "W" | "D"
    score: float
    motion: float
    margin: float = 0.0
    primary_score: float | None = None
    local_motion: float | None = None
    is_duplicate: bool = False
    motion_valid: bool = True


@dataclass(frozen=True)
class RhythmNote:
    offset: float  # seconds after bar start (t_listen)
    key: str  # "A" | "W" | "D"
    kind: str  # "POSE" | "RETRIG"


@dataclass(frozen=True)
class RhythmSessionResult:
    rounds: int
    notes_played: int
    avg_bar_sec: float
    outcome: str  # "completed" | "stopped" | "window_lost"


def _load_rgba_template(path: Path) -> tuple[Frame, Frame] | None:
    if not path.is_file():
        return None
    raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_UNCHANGED)
    if raw is None or raw.ndim != 3:
        return None
    bgr = np.ascontiguousarray(raw[:, :, :3])
    if raw.shape[2] == 4:
        alpha = raw[:, :, 3]
        mask3 = np.ascontiguousarray(cv2.merge([alpha, alpha, alpha]))
    else:
        mask3 = np.full(bgr.shape, 255, dtype=np.uint8)
    return (bgr, mask3)


def _load_bgr_template(path: Path) -> Frame | None:
    if not path.is_file():
        return None
    raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
    if raw is None or raw.ndim != 3:
        return None
    return np.ascontiguousarray(raw)


class RhythmVision:
    """Fast vision detector for 阿莱舞台「节奏挑战」."""

    _HOST_FILES: dict[str, tuple[str, ...]] = {
        "IDLE": ("host_idle_1.png", "host_idle_2.png"),
        "A": ("host_a.png", "host_a_on.png"),
        "D": ("host_d.png", "host_d_on.png"),
        "W": ("host_w.png", "host_w_in.png", "host_w_on.png"),
    }

    def __init__(
        self,
        image_root: Path = RESOURCE / "image" / "rhythm",
        *,
        vertical_scale_fn: Callable[[], float] | None = None,
    ):
        self._image_root = image_root
        self._vertical_scale = vertical_scale_fn or (lambda: 1.0)
        self._listen_tpl = _load_rgba_template(image_root / "banner_listen.png")
        self._play_tpl = _load_rgba_template(image_root / "banner_play.png")
        self._banner_scale = 1.0
        self._scaled_banners = (self._listen_tpl, self._play_tpl)
        self._host_tpls: dict[str, list[Frame]] = {}
        self._primary_tpls: dict[str, Frame] = {}
        for pose, names in self._HOST_FILES.items():
            loaded: list[Frame] = []
            for name in names:
                tpl = _load_bgr_template(image_root / name)
                if tpl is not None:
                    loaded.append(tpl)
                    if name == names[0]:
                        self._primary_tpls[pose] = tpl
            if loaded:
                self._host_tpls[pose] = loaded

    @property
    def ready(self) -> bool:
        return (
            self._listen_tpl is not None
            and self._play_tpl is not None
            and all(pose in self._host_tpls for pose in ("IDLE", "A", "W", "D"))
        )

    @staticmethod
    def _match_masked_roi(
        frame: Frame,
        roi: tuple[int, int, int, int],
        tpl_pair: tuple[Frame, Frame],
    ) -> float:
        rx, ry, rw, rh = roi
        if frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
            return 0.0
        tpl_bgr, tpl_mask = tpl_pair
        crop = frame[ry : ry + rh, rx : rx + rw]
        if crop.shape[0] < tpl_bgr.shape[0] or crop.shape[1] < tpl_bgr.shape[1]:
            return 0.0
        result = cv2.matchTemplate(crop, tpl_bgr, cv2.TM_CCOEFF_NORMED, mask=tpl_mask)
        valid = np.where(np.isfinite(result) & (result <= 1.01), result, 0.0)
        return float(cv2.minMaxLoc(valid)[1])

    @staticmethod
    def _banner_roi(roi: tuple[int, int, int, int], scale: float) -> tuple[int, int, int, int]:
        # The banner is above the stage center. Cover both the top- and center-anchored positions.
        x, top_y, w, top_h = scale_vertical_roi(roi, scale, anchor_y=0, pad_y=3)
        _, center_y, _, center_h = scale_vertical_roi(roi, scale, anchor_y=360, pad_y=3)
        y = min(top_y, center_y)
        return (x, y, w, max(top_y + top_h, center_y + center_h) - y)

    @staticmethod
    def _scale_banner(
        template: tuple[Frame, Frame], scale: float,
    ) -> tuple[Frame, Frame]:
        if scale == 1.0:
            return template
        bgr, mask = template
        h, w = bgr.shape[:2]
        size = (w, max(1, round(h * scale)))
        return (
            cv2.resize(bgr, size, interpolation=cv2.INTER_LINEAR),
            cv2.resize(mask, size, interpolation=cv2.INTER_NEAREST),
        )

    def detect_banner_fast(self, frame: Frame) -> str | None:
        """Read the phase color after session entry or before strict template matching."""
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return None
        scale = self._vertical_scale()
        bx, by, bw, bh = self._banner_roi(BANNER_COLOR_ROI, scale)
        crop = frame[by : by + bh, bx : bx + bw]
        b = crop[:, :, 0]
        g = crop[:, :, 1]
        r = crop[:, :, 2]
        yellow = int(((r > 210) & (g > 180) & (b < 125)).sum())
        if yellow >= PLAY_BANNER_YELLOW_MIN * scale:
            return "PLAY"
        white = int(((r > 220) & (g > 220) & (b > 220)).sum())
        if white >= LISTEN_BANNER_WHITE_MIN * scale:
            return "LISTEN"
        return None

    def detect_banner(self, frame: Frame) -> BannerHit | None:
        """Confirm a rhythm-challenge banner with the phase's masked template."""
        fast = self.detect_banner_fast(frame)
        if fast is None:
            return None
        scale = self._vertical_scale()
        if scale != self._banner_scale:
            self._scaled_banners = (
                self._scale_banner(self._listen_tpl, scale) if self._listen_tpl is not None else None,
                self._scale_banner(self._play_tpl, scale) if self._play_tpl is not None else None,
            )
            self._banner_scale = scale
        listen, play = self._scaled_banners
        candidates = (("LISTEN", LISTEN_BANNER_ROI, listen), ("PLAY", PLAY_BANNER_ROI, play))
        if fast == "PLAY":
            candidates = candidates[::-1]
        for phase, roi, template in candidates:
            if template is None:
                continue
            score = self._match_masked_roi(frame, self._banner_roi(roi, scale), template)
            if score >= BANNER_MATCH_THRESHOLD:
                return BannerHit(phase)
        return None

    def extract_host_crop(self, frame: Frame) -> Frame | None:
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return None
        x, y, w, h = HOST_POSE_ROI
        pad = HOST_POSE_SEARCH_PAD
        center_x = REFERENCE_SIZE[0] // 2
        # The stage camera preserves its vertical field of view. Normalizing 16:10 stretches
        # the character horizontally about the screen center while keeping its height.
        scale = self._vertical_scale()
        left = round(center_x + (x - pad - center_x) / scale)
        right = round(center_x + (x + w + pad - center_x) / scale)
        crop = frame[y - pad:y + h + pad, left:right]
        if crop.shape[1] != w + 2 * pad:
            return cv2.resize(crop, (w + 2 * pad, h + 2 * pad), interpolation=cv2.INTER_LINEAR)
        return np.ascontiguousarray(crop)

    def classify_host_crop_detail(self, crop: Frame) -> tuple[str, float, float]:
        """Search the padded host crop and return `(pose, best_score, margin)`."""
        return self.classify_host_crop_full(crop)[:3]

    def classify_host_crop_full(self, crop: Frame) -> tuple[str, float, float, float]:
        """Also return the score of the pose's primary template."""
        best_pose = "IDLE"
        best_score = -1.0
        second_score = -1.0
        primary_scores: dict[str, float] = {}
        for pose, tpls in self._host_tpls.items():
            pose_best = -1.0
            primary_tpl = self._primary_tpls.get(pose)
            for tpl in tpls:
                scores = cv2.matchTemplate(crop, tpl, cv2.TM_CCOEFF_NORMED)
                val = float(cv2.minMaxLoc(scores)[1])
                if np.isfinite(val) and val > pose_best:
                    pose_best = val
                if tpl is primary_tpl:
                    primary_scores[pose] = val
            if pose_best > best_score:
                second_score = best_score
                best_score = pose_best
                best_pose = pose
            elif pose_best > second_score:
                second_score = pose_best
        margin = max(0.0, best_score - second_score) if second_score > -1.0 else max(0.0, best_score)
        if best_score < HOST_MIN_CONFIDENCE:
            return ("IDLE", best_score, 0.0, primary_scores.get("IDLE", best_score))
        return (best_pose, best_score, margin, primary_scores.get(best_pose, best_score))


@dataclass(frozen=True)
class _RetrigProfile:
    t_play: float
    use_local: bool
    med_dt: float
    idle_guard_win: float
    rebound_win: float
    min_retrig_gap: float
    snap_thr: float
    snap_prom_thr: float
    soft_dip_thr: float
    soft_recovery_thr: float
    soft_max_score_thr: float
    strong_onset_thr: float


def _evaluate_retrigger(
    tail_samples: list[HostSample],
    start_idx: int,
    *,
    pose: str,
    sample: HostSample,
    p_score: float,
    mot: float,
    valley_motion: float,
    pre_peak: float,
    pre_trough: float,
    pre_trough_t: float,
    has_recent_trough: bool,
    cur_trough_score: float,
    hard_motion_hit: bool,
    soft_dip_hit: bool,
    last_note_t: float,
    has_notes: bool,
    cfg: _RetrigProfile,
) -> tuple[float, float, float] | None:
    """Verify a gated same-pose retrigger impulse and return `(event_t, peak_mot, rebound_peak_t)`."""
    # Causal post-impulse check:
    # 1. Must NOT drop into IDLE during the immediate post-impulse window (rejects exit-to-idle).
    # 2. Scan the contiguous same-pose run up to `rebound_win` so smooth A->A / D->D
    #    retriggers (~0.18-0.25s rebound) are verified without bleeding into a subsequent
    #    different pose (e.g. A->A->D).
    near_samples = [
        tail_samples[m]
        for m in range(start_idx + 1, len(tail_samples))
        if sample.t < tail_samples[m].t <= sample.t + cfg.idle_guard_win
    ]
    if not near_samples or any(fs.pose == "IDLE" for fs in near_samples):
        return None

    same_future: list[HostSample] = []
    for m in range(start_idx + 1, len(tail_samples)):
        wm = tail_samples[m]
        if wm.t <= sample.t:
            continue
        if wm.t > sample.t + cfg.rebound_win:
            break
        if wm.pose != pose:
            break
        if not wm.is_duplicate:
            same_future.append(wm)
    if not same_future:
        return None

    trough_score = cur_trough_score
    trough_t = pre_trough_t if (has_recent_trough and pre_trough < p_score) else sample.t
    best_recovery_gain = max(0.0, p_score - trough_score)
    rebound_peak_t = sample.t
    max_mot = mot
    fall_samples: list[tuple[float, float]] = [(sample.t, mot)]
    rise_samples: list[tuple[float, float]] = [] if trough_t > sample.t else [(sample.t, mot)]
    rising_after_trough = 0
    prev_after = trough_score
    for fs in same_future:
        fs_p = fs.primary_score if fs.primary_score is not None else fs.score
        fs_mot = fs.local_motion if cfg.use_local and fs.local_motion is not None else fs.motion
        if fs_p < trough_score - 0.002:
            # Only treat an immediate wind-up frame (within `idle_guard_win`) as
            # part of THIS impulse's trough; a deeper dip further ahead belongs to
            # a separate upcoming retrigger, so stop scanning before stealing it.
            if fs.t <= sample.t + cfg.idle_guard_win:
                trough_score = fs_p
                trough_t = fs.t
                best_recovery_gain = 0.0
                rebound_peak_t = fs.t
                if fs.motion_valid:
                    fall_samples.append((fs.t, fs_mot))
                rise_samples.clear()
                rising_after_trough = 0
                prev_after = trough_score
            else:
                break
        else:
            if fs_p > prev_after:
                rising_after_trough += 1
            prev_after = fs_p
            if fs.motion_valid:
                rise_samples.append((fs.t, fs_mot))
            gain = fs_p - trough_score
            if gain > best_recovery_gain:
                best_recovery_gain = gain
                rebound_peak_t = fs.t
            if fs.motion_valid and fs_p >= p_score:
                max_mot = max(max_mot, fs_mot)

    max_same_score = max(p_score, trough_score + best_recovery_gain)
    dip_from_peak = max(0.0, pre_peak - trough_score)
    rise_win = [(t_, m_) for t_, m_ in rise_samples if t_ <= rebound_peak_t + 0.01]
    fall_t, fall_m = max(fall_samples, key=lambda x: x[1]) if fall_samples else (sample.t, mot)
    rise_t, rise_m = max(rise_win, key=lambda x: x[1]) if rise_win else (trough_t, 0.0)
    early_decay = soft_dip_hit and (trough_t - sample.t) > 0.045
    end_of_bar = (cfg.t_play - sample.t) <= 0.26

    if hard_motion_hit:
        first_sf = same_future[0]
        first_sf_p = first_sf.primary_score if first_sf.primary_score is not None else first_sf.score
        rebounded = (
            (dip_from_peak >= 0.075 and best_recovery_gain >= 0.055)
            or (
                dip_from_peak >= 0.105
                and best_recovery_gain >= 0.042
                and rising_after_trough >= 3
            )
        )
        if not rebounded and end_of_bar and cfg.use_local:
            rebounded = (
                max(fall_m, rise_m) >= cfg.strong_onset_thr
                and dip_from_peak >= 0.14
                and best_recovery_gain >= 0.035
                and rising_after_trough >= 2
            )
        strong_snap = (
            pre_peak >= 0.85
            and dip_from_peak >= 0.02
            and max_mot >= cfg.snap_thr
            and (max_mot - valley_motion) >= cfg.snap_prom_thr
            and max_same_score >= 0.78
            and (best_recovery_gain >= 0.035 or max_same_score >= (p_score + 0.02))
            and first_sf_p >= (p_score - 0.015)
        )
    else:
        # Softer motion trigger requires an unmistakable deep V-dip and full rebound.
        rebounded = (
            not early_decay
            and dip_from_peak >= cfg.soft_dip_thr
            and best_recovery_gain >= cfg.soft_recovery_thr
            and max_same_score >= cfg.soft_max_score_thr
        )
        strong_snap = False

    enough_evidence = (
        len(same_future) >= 2
        or (cfg.med_dt >= 0.034 and (rebounded or strong_snap))
    )
    if not (enough_evidence and (rebounded or strong_snap)):
        return None

    # Anchor RETRIG on the dominant motion impulse around the V-trough:
    # snap-up exit for W/D, or onset reset frame for A-style impulses.
    if rebounded and cfg.use_local:
        if rise_m > fall_m * 0.92 and rise_m >= 24.0:
            cands = [t_ for t_, m_ in rise_win if m_ >= max(24.0, rise_m * 0.78)]
            event_t = cands[0] if cands else rise_t
        elif fall_m >= 25.0 and trough_t > sample.t:
            cands = [t_ for t_, m_ in fall_samples if m_ >= max(25.0, fall_m * 0.85)]
            event_t = cands[0] if cands else fall_t
        else:
            event_t = max(sample.t, trough_t)
    elif rebounded:
        event_t = max(sample.t, trough_t)
    else:
        event_t = sample.t

    if has_notes and (event_t - last_note_t) < cfg.min_retrig_gap:
        return None
    return (event_t, max(max_mot, fall_m, rise_m), rebound_peak_t)


def parse_listen_notes(
    samples: list[HostSample],
    t_listen: float,
    t_play: float,
) -> list[RhythmNote]:
    """Extract ordered `(offset, key)` notes from one completed LISTEN bar.

    All guard intervals scale proportionally with `bar_dur = t_play - t_listen`,
    supporting fast 8th/16th bursts across 110..170 BPM (including rapid same-key
    retriggers such as `W-W-W`, `A-A-D`, and `W-D-W-D-W`).
    """
    bar_dur = max(0.8, float(t_play - t_listen))
    # Skip initial frame-0 banner jitter (~0.10s) while detecting carryover poses via `window[0]`.
    start_skip = min(0.11, bar_dur * 0.050)
    end_margin = min(0.05, bar_dur * 0.025)
    # Allow fast 16th-note / triplet / 8th-note switches & repeats (~140ms @ 110 BPM, ~92ms @ 170 BPM).
    min_pose_gap = max(0.085, min(0.140, bar_dur * 0.065))
    min_retrig_gap = max(0.100, min(0.155, bar_dur * 0.070))
    confirm_win = max(0.068, min(0.115, bar_dur * 0.052))
    # Same-key A/D repeats can take ~0.18-0.25s to rebound from wind-up trough back to full pose.
    rebound_win = max(confirm_win, min(0.30, bar_dur * 0.14))
    idle_guard_win = min(confirm_win, 0.078)

    tail_samples = [
        s for s in samples
        if (t_listen + start_skip) <= s.t <= t_play
    ]
    window = [
        s for s in tail_samples
        if s.t <= (t_play - end_margin)
    ]
    if len(window) < 2:
        return []
    use_local = any(s.local_motion is not None for s in window)
    arm_thr = RETRIG_LOCAL_ARM_MOTION if use_local else RETRIG_ARM_MOTION
    spike_thr = RETRIG_LOCAL_SPIKE_MOTION if use_local else RETRIG_SPIKE_MOTION
    prom_thr = RETRIG_LOCAL_MIN_PROMINENCE if use_local else RETRIG_MIN_PROMINENCE
    soft_thr = RETRIG_LOCAL_SOFT_MOTION if use_local else RETRIG_SOFT_MOTION
    soft_prom_thr = RETRIG_LOCAL_SOFT_PROMINENCE if use_local else RETRIG_SOFT_PROMINENCE
    snap_thr = RETRIG_LOCAL_SNAP_MOTION if use_local else 13.0
    snap_prom_thr = RETRIG_LOCAL_SNAP_PROMINENCE if use_local else 5.2
    adaptive_onset = RETRIG_LOCAL_ADAPTIVE_ONSET if use_local else 11.0
    adaptive_cap = RETRIG_LOCAL_ADAPTIVE_CAP if use_local else 10.2
    soft_dip_thr = 0.08 if use_local else 0.10
    soft_recovery_thr = 0.08 if use_local else 0.095
    soft_max_score_thr = 0.91 if use_local else 0.86
    strong_onset_thr = RETRIG_LOCAL_STRONG_ONSET if use_local else 13.0

    # Estimate median inter-frame dt to distinguish 50-60 FPS vs slower ~22-28 FPS machines.
    dts = sorted(
        window[k].t - window[k - 1].t
        for k in range(1, len(window))
        if 0.004 <= (window[k].t - window[k - 1].t) <= 0.20
    )
    med_dt = dts[len(dts) // 2] if dts else 0.033
    retrig_cfg = _RetrigProfile(
        t_play=t_play,
        use_local=use_local,
        med_dt=med_dt,
        idle_guard_win=idle_guard_win,
        rebound_win=rebound_win,
        min_retrig_gap=min_retrig_gap,
        snap_thr=snap_thr,
        snap_prom_thr=snap_prom_thr,
        soft_dip_thr=soft_dip_thr,
        soft_recovery_thr=soft_recovery_thr,
        soft_max_score_thr=soft_max_score_thr,
        strong_onset_thr=strong_onset_thr,
    )

    notes: list[RhythmNote] = []
    # If the host is ALREADY holding a pose at the very start of the bar (carryover from a
    # late beat-3.5 pose at the end of the previous PLAY bar), do NOT emit it as a fake note
    # at +0.16..+0.19s; wait until the host returns to IDLE or switches to a new pose.
    first_s = window[0]
    if first_s.pose != "IDLE" and (first_s.t - t_listen) <= min(0.24, bar_dur * 0.11):
        cur_active = first_s.pose
        last_note_t = t_listen
        first_mot = first_s.local_motion if use_local and first_s.local_motion is not None else first_s.motion
        onset_peak_motion = max(35.0 if use_local else 12.0, first_mot)
        active_peak_score = first_s.primary_score if first_s.primary_score is not None else first_s.score
    else:
        cur_active = "IDLE"
        last_note_t = -1e9
        onset_peak_motion = 0.0
        active_peak_score = 0.0

    motion_armed = False
    valley_motion = 999.0
    # Track recent wind-up dip trough (`score`, `t`) BEFORE the snap frame so rapid 27 FPS
    # repeats whose motion spikes on the snap frame still see the full dip-and-rebound.
    recent_trough_score = 1.0
    recent_trough_t = -1e9
    retrig_settle_t = -1e9

    for j in range(1, len(window)):
        s = window[j]
        pose = s.pose
        p_score = s.primary_score if s.primary_score is not None else s.score
        mot = s.local_motion if use_local and s.local_motion is not None else s.motion
        if pose == "IDLE":
            cur_active = "IDLE"
            motion_armed = False
            valley_motion = 999.0
            onset_peak_motion = 0.0
            active_peak_score = 0.0
            recent_trough_score = 1.0
            recent_trough_t = -1e9
            retrig_settle_t = -1e9
            continue

        if pose != cur_active:
            # Inspect the contiguous run of `pose` frames so low-confidence IDLE sway flickers
            # (e.g., score ~0.60, margin ~0.02) never emit phantom notes.
            run_end = j + 1
            run_peak_score = s.score
            run_peak_margin = s.margin
            while run_end < len(window) and window[run_end].pose == pose:
                rs = window[run_end]
                if rs.score > run_peak_score:
                    run_peak_score = rs.score
                if rs.margin > run_peak_margin:
                    run_peak_margin = rs.margin
                run_end += 1
                if (rs.t - s.t) >= 0.25:
                    break
            next_agrees = (run_end - j) >= 2
            strong_single = (
                med_dt >= 0.034
                and s.score >= 0.72
                and (s.margin >= 0.09 or s.score >= 0.80)
                and (j + 1 >= len(window) or window[j + 1].pose != "IDLE")
            )
            run_confirmed = (
                run_peak_score >= POSE_RUN_MIN_PEAK_SCORE
                and run_peak_margin >= POSE_RUN_MIN_PEAK_MARGIN
            )
            if (next_agrees or strong_single) and run_confirmed:
                if not notes or (s.t - last_note_t) >= min_pose_gap:
                    notes.append(RhythmNote(offset=s.t - t_listen, key=pose, kind="POSE"))
                    cur_active = pose
                    last_note_t = s.t
                    motion_armed = False
                    valley_motion = 999.0
                    onset_peak_motion = mot
                    active_peak_score = p_score
                    recent_trough_score = 1.0
                    recent_trough_t = -1e9
                    retrig_settle_t = -1e9
        else:
            dt_since_note = s.t - last_note_t
            pre_peak = active_peak_score
            pre_trough = recent_trough_score
            pre_trough_t = recent_trough_t
            if s.is_duplicate:
                continue

            settling = dt_since_note < 0.045 or s.t < retrig_settle_t
            if settling and s.motion_valid:
                onset_peak_motion = max(onset_peak_motion, mot)
            elif s.motion_valid:
                valley_motion = min(valley_motion, mot)

                # Arm retrigger as soon as motion dips into a local valley (even a single settled
                # frame at ~74ms between two rapid 200-272ms identical notes).
                adaptive_arm = max(arm_thr, onset_peak_motion * 0.60)
                if not motion_armed and (
                    mot < arm_thr
                    or (onset_peak_motion >= adaptive_onset and mot <= adaptive_arm and mot <= adaptive_cap)
                ):
                    motion_armed = True

                has_recent_trough = (s.t - pre_trough_t) <= 0.16
                cur_trough_score = min(p_score, pre_trough) if has_recent_trough else p_score
                cur_dip = max(0.0, pre_peak - cur_trough_score)
                hard_motion_hit = mot >= spike_thr and (mot - valley_motion) >= prom_thr
                soft_dip_hit = (
                    not hard_motion_hit
                    and mot >= soft_thr
                    and (mot - valley_motion) >= soft_prom_thr
                    and pre_peak >= 0.84
                    and cur_dip >= soft_dip_thr
                )

                if motion_armed and (hard_motion_hit or soft_dip_hit) and dt_since_note >= min_retrig_gap:
                    retrig = _evaluate_retrigger(
                        tail_samples,
                        j,
                        pose=pose,
                        sample=s,
                        p_score=p_score,
                        mot=mot,
                        valley_motion=valley_motion,
                        pre_peak=pre_peak,
                        pre_trough=pre_trough,
                        pre_trough_t=pre_trough_t,
                        has_recent_trough=has_recent_trough,
                        cur_trough_score=cur_trough_score,
                        hard_motion_hit=hard_motion_hit,
                        soft_dip_hit=soft_dip_hit,
                        last_note_t=last_note_t,
                        has_notes=bool(notes),
                        cfg=retrig_cfg,
                    )
                    if retrig is not None:
                        event_t, peak_mot, rebound_peak_t = retrig
                        notes.append(RhythmNote(offset=event_t - t_listen, key=pose, kind="RETRIG"))
                        last_note_t = event_t
                        motion_armed = False
                        valley_motion = 999.0
                        onset_peak_motion = peak_mot
                        # Do NOT teleport the future rebound peak backward into `active_peak_score`
                        # while `j` is still in the trough; let `active_peak_score` climb naturally
                        # through `rebound_peak_t` so the same rebound wave can never double-fire.
                        active_peak_score = p_score
                        recent_trough_score = p_score
                        recent_trough_t = s.t
                        retrig_settle_t = max(s.t, rebound_peak_t - 0.04)
                        continue

            if p_score > active_peak_score:
                active_peak_score = p_score
                recent_trough_score = p_score
                recent_trough_t = s.t
            elif dt_since_note >= 0.045 and ((s.t - recent_trough_t) > 0.18 or p_score < recent_trough_score):
                recent_trough_score = p_score
                recent_trough_t = s.t

    return notes


def _grid_residuals(
    offsets: list[float],
    bar_sec: float,
    delta: float,
    subdiv: int,
) -> tuple[list[float], list[int], float]:
    """Compute per-note deviations from an evenly subdivided beat grid."""
    step = bar_sec / subdiv
    errs: list[float] = []
    slots: list[int] = []
    for off in offsets:
        t = off + delta - INITIAL_BAR_CALIB_ONSET_LAG_SEC
        slot = round(t / step)
        errs.append(abs(t - slot * step))
        slots.append(slot)
    return errs, slots, step


def _calibrate_initial_listen_notes(
    notes: list[RhythmNote],
    bar_dur: float,
) -> tuple[list[RhythmNote], float]:
    """Compensate Round-1 truncation on slow songs where countdown `1` delays LISTEN by 1/8 bar.

    Only accepts the 7/8-bar hypothesis (with bounded PLAY-relative slack for entry polling lag)
    when notes align markedly better on an 8th-note grid than both a full-bar 8th-note grid
    and a full-bar 16th-note grid. Fast songs (< 2.20s) and ambiguous patterns remain untouched.
    """
    if bar_dur < INITIAL_BAR_CALIB_MIN_SEC or len(notes) < 2:
        return notes, bar_dur

    offsets = [n.offset for n in notes]
    first_off_ratio = offsets[0] / bar_dur
    if not (0.08 <= first_off_ratio <= 0.24):
        return notes, bar_dur

    errs0, _, _ = _grid_residuals(offsets, bar_dur, 0.0, 8)
    mean0 = sum(errs0) / len(errs0)
    errs0_16, _, _ = _grid_residuals(offsets, bar_dur, 0.0, 16)
    mean0_16 = sum(errs0_16) / len(errs0_16)

    base_bar1 = bar_dur * (8.0 / 7.0)
    best: tuple[float, float, float, float, float, list[int], float] | None = None
    for i in range(-10, 31):
        bar_est = base_bar1 + i * 0.005
        delta = bar_est - bar_dur
        if delta <= 0.0 or bar_est > INITIAL_BAR_CALIB_MAX_EST_SEC:
            continue
        errs1, slots1, step1 = _grid_residuals(offsets, bar_est, delta, 8)
        m1 = sum(errs1) / len(errs1)
        mx1 = max(errs1)
        obj = m1 + 0.35 * mx1 + 0.15 * abs(bar_est - base_bar1)
        if best is None or obj < best[0]:
            best = (obj, bar_est, delta, m1, mx1, slots1, step1)

    if best is None:
        return notes, bar_dur

    _, best_bar_est, best_delta, mean1, max1, slots1, step1 = best
    if not (
        slots1[0] >= 2
        and mean1 <= min(0.035, step1 * 0.10)
        and max1 <= min(0.052, step1 * 0.15)
        and mean1 + 0.025 < mean0
        and mean1 < mean0 * 0.50
        and mean1 < mean0_16
    ):
        return notes, bar_dur

    calibrated = [
        RhythmNote(key=n.key, offset=n.offset + best_delta, kind=n.kind)
        for n in notes
    ]
    return calibrated, best_bar_est


def _compute_fps_invariant_motion(
    history: deque[tuple[float, Frame]],
    now_t: float,
    crop: Frame,
) -> float:
    """Compute mean absdiff against the frame closest to a 33.3ms lookback."""
    return _compute_fps_invariant_motion_metrics(history, now_t, crop)[0]


def _compute_fps_invariant_motion_metrics(
    history: deque[tuple[float, Frame]],
    now_t: float,
    crop: Frame,
) -> tuple[float, float, bool]:
    """Return mean and local p90 motion when the lookback frame is available."""
    best_ref: tuple[float, Frame] | None = None
    best_err = 999.0
    for prev_t, prev_crop in reversed(history):
        dt = now_t - prev_t
        if dt < MOTION_REF_MIN_DT:
            continue
        if dt > MOTION_REF_MAX_DT:
            break
        err = abs(dt - MOTION_REF_TARGET_DT)
        if err < best_err:
            best_err = err
            best_ref = (dt, prev_crop)
    if best_ref is None:
        return (0.0, 0.0, False)
    dt, ref_crop = best_ref
    diff = cv2.absdiff(crop, ref_crop)
    px_sum = diff.sum(axis=2, dtype=np.uint16)
    n_px = int(px_sum.size)
    if n_px == 0:
        return (0.0, 0.0, False)
    mean_raw = float(px_sum.sum()) / (n_px * 3.0)
    cumsum = np.bincount(px_sum.ravel(), minlength=766).cumsum()
    pos = 0.90 * (n_px - 1)
    lo = int(pos)
    hi = min(n_px - 1, lo + 1)
    v_lo, v_hi = (int(x) for x in np.searchsorted(cumsum, (lo + 1, hi + 1)))
    p90_raw = (v_lo + (pos - lo) * (v_hi - v_lo)) / 3.0
    # Only gently dampen wide capture stalls (>55ms); 33..55ms single-frame steps capture
    # the same animation impulse amplitude and must not be deflated.
    if dt > MOTION_NORM_START_DT:
        scale = MOTION_NORM_START_DT / dt
        mean_raw *= scale
        p90_raw *= scale
    return (mean_raw, p90_raw, True)


def _precision_wait(
    target_t: float,
    *,
    now_fn: Callable[[], float],
    sleep_fn: Callable[[float], bool],
    is_stopped: Callable[[], bool],
    real_clock: bool,
) -> bool:
    """Wait accurately until `target_t`, avoiding Windows 15.6ms timer overshoot on real clocks."""
    while True:
        if is_stopped():
            return False
        rem = target_t - now_fn()
        if rem <= 0.0015:
            return True
        if not real_clock:
            if not sleep_fn(rem):
                return False
            continue
        if rem > 0.022:
            if not sleep_fn(min(0.015, rem - 0.020)):
                return False
        elif rem > 0.004:
            wall_time.sleep(0.001)
        else:
            # Final <=4ms tight poll for +-1ms beat accuracy.
            pass


def run_rhythm_session(
    adapter: ForegroundInput,
    controller: _RhythmController,
    vision: RhythmVision,
    *,
    capture_frame: Callable[[], Frame | None],
    sleep_fn: Callable[[float], bool],
    is_stopped: Callable[[], bool],
    now_fn: Callable[[], float] = wall_time.monotonic,
    initial_phase: str = "LISTEN",
    initial_frame: Frame | None = None,
    initial_ts: float | None = None,
    replay_bias: float = DEFAULT_REPLAY_BIAS,
    log_fn: Callable[[str], None] | None = None,
) -> RhythmSessionResult:
    """Run one complete rhythm-challenge session until the song ends or user stops."""
    real_clock = now_fn is wall_time.monotonic
    phase = initial_phase
    now = float(initial_ts) if initial_ts is not None else now_fn()
    t_listen = now if phase == "LISTEN" else 0.0
    t_play = now if phase == "PLAY" else 0.0
    phase_entered_at = now
    last_verified_banner_at = now

    listen_samples: list[HostSample] = []
    crop_history: deque[tuple[float, Frame]] = deque(maxlen=24)
    prev_motion_crop: Frame | None = None
    pending_notes: list[RhythmNote] = []
    next_note_idx = 0

    rounds = 0
    notes_played = 0
    bar_durations: list[float] = []

    def _record_host(frame: Frame, ts: float) -> None:
        nonlocal prev_motion_crop
        crop = vision.extract_host_crop(frame)
        if crop is None:
            return
        classify_full = getattr(vision, "classify_host_crop_full", None)
        if callable(classify_full):
            pose, score, margin, primary_score = classify_full(crop)
        else:
            pose, score, margin = vision.classify_host_crop_detail(crop)
            primary_score = score
        pad = HOST_POSE_SEARCH_PAD
        motion_crop = crop[pad:-pad, pad:-pad]
        is_duplicate = (
            prev_motion_crop is not None
            and float(np.mean(cv2.absdiff(motion_crop, prev_motion_crop))) < DUPLICATE_FRAME_DIFF_MAX
        )
        if is_duplicate:
            motion, local_motion, motion_valid = 0.0, 0.0, False
        else:
            prev_motion_crop = motion_crop
            motion, local_motion, motion_valid = _compute_fps_invariant_motion_metrics(crop_history, ts, motion_crop)
            crop_history.append((ts, motion_crop))
        listen_samples.append(
            HostSample(
                t=ts, pose=pose, score=score, motion=motion, margin=margin, primary_score=primary_score,
                local_motion=local_motion, is_duplicate=is_duplicate, motion_valid=motion_valid,
            )
        )

    def _tap_key(key: str) -> bool:
        vk = VK_MAP.get(key)
        if vk is None or is_stopped():
            return False
        if adapter.foreground():
            down_job = controller.post_key_down(vk).wait()
            if not down_job.succeeded:
                return False
            try:
                _precision_wait(
                    now_fn() + RHYTHM_KEY_HOLD_SEC,
                    now_fn=now_fn,
                    sleep_fn=sleep_fn,
                    is_stopped=is_stopped,
                    real_clock=real_clock,
                )
            finally:
                controller.post_key_up(vk).wait()
            return True
        if not adapter.capture_requires_foreground and adapter.capturable():
            return bool(adapter.click_window_key(vk, sleep_fn, seconds=RHYTHM_KEY_HOLD_SEC))
        return False

    if phase == "LISTEN" and initial_frame is not None:
        _record_host(initial_frame, now)

    # After the final PLAY bar finishes, banners disappear for ~25s during celebration;
    # 4.2s without seeing any banner cleanly ends the rhythm session.
    NO_BANNER_EXIT_SEC = 4.2
    # Minimum elapsed time inside a bar before allowing a phase transition (shortest possible
    # 4-beat bar at 170 BPM is 1.41s, so 0.85s safely prevents bounce/fade glitches).
    MIN_BAR_SWITCH_SEC = 0.85
    # Cap LISTEN capture only if a machine returns frames faster than ~65 FPS (<15ms).
    LISTEN_MIN_STEP_SEC = 0.015
    PLAY_IDLE_STEP_SEC = 0.025

    while not is_stopped():
        if not adapter.window_alive():
            return RhythmSessionResult(
                rounds=rounds,
                notes_played=notes_played,
                avg_bar_sec=(sum(bar_durations) / len(bar_durations)) if bar_durations else 0.0,
                outcome="window_lost",
            )

        # In PLAY phase, prioritize exact beat execution and lock out blocking screencaps
        # whenever a scheduled note is approaching (within PLAY_CAPTURE_LOCKOUT_SEC).
        if phase == "PLAY" and next_note_idx < len(pending_notes):
            note = pending_notes[next_note_idx]
            target_t = t_play + note.offset + replay_bias
            rem = target_t - now_fn()
            if rem <= 0.002:
                if _tap_key(note.key):
                    notes_played += 1
                next_note_idx += 1
                continue
            if rem <= PLAY_CAPTURE_LOCKOUT_SEC:
                if not _precision_wait(
                    target_t,
                    now_fn=now_fn,
                    sleep_fn=sleep_fn,
                    is_stopped=is_stopped,
                    real_clock=real_clock,
                ):
                    break
                if _tap_key(note.key):
                    notes_played += 1
                next_note_idx += 1
                continue
            # Even when >95ms away, if we are still well before the bar could possibly end,
            # wait straight toward the note instead of burning screencap IPC overhead.
            est_bar = bar_durations[-1] if bar_durations else 2.0
            if (now_fn() - t_play) < max(MIN_BAR_SWITCH_SEC, est_bar - 0.35):
                wake_t = min(target_t, t_play + max(MIN_BAR_SWITCH_SEC, est_bar - 0.35))
                if not _precision_wait(
                    wake_t,
                    now_fn=now_fn,
                    sleep_fn=sleep_fn,
                    is_stopped=is_stopped,
                    real_clock=real_clock,
                ):
                    break
                continue

        loop_start = now_fn()
        frame = capture_frame()
        cap_done = now_fn()
        # Use capture midpoint on real clocks to halve FramePool capture-return timestamp lag.
        ts = (loop_start + cap_done) * 0.5 if real_clock else cap_done
        if frame is None:
            if not sleep_fn(0.02):
                break
            continue

        # Fast frame-0 banner check (catches the very first frame of LISTEN/PLAY even during scale-in).
        fast_phase = vision.detect_banner_fast(frame)
        if fast_phase is not None:
            last_verified_banner_at = ts
            if fast_phase != phase and (ts - phase_entered_at) >= MIN_BAR_SWITCH_SEC:
                if fast_phase == "LISTEN":
                    phase = "LISTEN"
                    t_listen = ts
                    phase_entered_at = ts
                    listen_samples.clear()
                    crop_history.clear()
                    prev_motion_crop = None
                    pending_notes = []
                    next_note_idx = 0
                elif fast_phase == "PLAY":
                    prev_phase = phase
                    phase = "PLAY"
                    t_play = ts
                    phase_entered_at = ts
                    if prev_phase == "LISTEN" and t_listen > 0.0:
                        raw_bar_dur = ts - t_listen
                        sample_count = len(listen_samples)
                        eff_fps = (sample_count / raw_bar_dur) if raw_bar_dur > 0.1 else 0.0
                        pending_notes = parse_listen_notes(listen_samples, t_listen, t_play)
                        bar_dur = raw_bar_dur
                        cal_delta = 0.0
                        if rounds == 0 and initial_phase == "LISTEN":
                            pending_notes, cal_bar_dur = _calibrate_initial_listen_notes(
                                pending_notes, raw_bar_dur
                            )
                            if cal_bar_dur > raw_bar_dur:
                                cal_delta = cal_bar_dur - raw_bar_dur
                                bar_dur = cal_bar_dur
                        if 0.8 <= bar_dur <= 6.0:
                            bar_durations.append(bar_dur)
                        next_note_idx = 0
                        rounds += 1
                        if log_fn is not None:
                            seq = "".join(n.key for n in pending_notes) or "(无)"
                            offs = ",".join(
                                f"{n.key}@{n.offset:.2f}{'r' if n.kind == 'RETRIG' else ''}"
                                for n in pending_notes
                            )
                            detail_suffix = f" [{offs}]" if offs else ""
                            cal_suffix = f"，首轮校准+{cal_delta * 1000:.0f}ms" if cal_delta > 0.0 else ""
                            log_fn(
                                f"节奏挑战第 {rounds} 轮：识别到 {seq}"
                                f"（小节 {bar_dur:.2f}s，{eff_fps:.0f}fps{cal_suffix}{detail_suffix}）。"
                            )
                    else:
                        pending_notes = []
                        next_note_idx = 0
                    listen_samples.clear()
                    crop_history.clear()
                    prev_motion_crop = None
        else:
            if (ts - last_verified_banner_at) >= NO_BANNER_EXIT_SEC:
                return RhythmSessionResult(
                    rounds=rounds,
                    notes_played=notes_played,
                    avg_bar_sec=(sum(bar_durations) / len(bar_durations)) if bar_durations else 0.0,
                    outcome="completed",
                )

        # CRITICAL: keep recording host poses throughout the ENTIRE LISTEN bar — even after
        # the white banner fades out mid-bar — right up until the PLAY bar begins!
        if phase == "LISTEN":
            _record_host(frame, ts)
            # Run at full capture speed (~50-60 FPS) during LISTEN; only yield if faster than 65 FPS.
            elapsed = now_fn() - loop_start
            if not real_clock:
                wait = max(0.0, LISTEN_MIN_STEP_SEC - elapsed)
                if wait > 0.002 and not sleep_fn(wait):
                    break
            elif elapsed < LISTEN_MIN_STEP_SEC:
                if not _precision_wait(
                    loop_start + LISTEN_MIN_STEP_SEC,
                    now_fn=now_fn,
                    sleep_fn=sleep_fn,
                    is_stopped=is_stopped,
                    real_clock=True,
                ):
                    break
            continue

        # In PLAY phase near bar end (waiting for next LISTEN frame-0), poll rapidly without
        # Windows 15.6ms sleep inflation so next bar's `t_listen` is caught within ~16-20ms.
        elapsed = now_fn() - loop_start
        est_bar = bar_durations[-1] if bar_durations else 2.0
        near_bar_end = (ts - t_play) >= max(MIN_BAR_SWITCH_SEC, est_bar - 0.35)
        step = LISTEN_MIN_STEP_SEC if near_bar_end else PLAY_IDLE_STEP_SEC
        wait = max(0.0, step - elapsed)
        if next_note_idx < len(pending_notes):
            note = pending_notes[next_note_idx]
            rem = (t_play + note.offset + replay_bias) - now_fn()
            wait = min(wait, max(0.0, rem))
        if wait > 0.002:
            if real_clock and wait <= 0.022:
                if not _precision_wait(
                    now_fn() + wait,
                    now_fn=now_fn,
                    sleep_fn=sleep_fn,
                    is_stopped=is_stopped,
                    real_clock=True,
                ):
                    break
            elif not sleep_fn(wait):
                break

    return RhythmSessionResult(
        rounds=rounds,
        notes_played=notes_played,
        avg_bar_sec=(sum(bar_durations) / len(bar_durations)) if bar_durations else 0.0,
        outcome="stopped",
    )
