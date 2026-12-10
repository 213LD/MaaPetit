"""OpenCV vision helpers for Inland River/Lake Patrol Fishing & Active Stealth Bug Patrol.

1. `segment_inland_freshwater`: Segments rivers, creeks, lowland ponds, and alpine lakes
   across grass, Taffeh sand, and snow banks while filling interior fish/bobber holes.
2. `analyze_riverbank_contour`: Computes riverbank shoreline tracking error, water side
   (`"left"` / `"right"`), and forward corridor water ratio so patrol stays safely on land
   parallel to the river.
3. `detect_river_fish`: Combines `MaaPetit`'s ONNX `detect_fish_shadows` with local
   freshwater luminance-drop & gold-rim silhouette detection inside `water_mask`.
4. `detect_bug_or_meteor_target`: Detects fluttering/crawling insect motion & bright
   low-altitude flying meteors (`飞流星`) inside `CATCH_SEARCH_ROI` while paused/slow-walking.
"""
from __future__ import annotations

from dataclasses import dataclass
import math

import cv2
import numpy as np

from maapetit.agent.coastal_vision import (
    CoastalAdaptiveTracker,
    FishShadow,
    PLAYER_SCREEN_CENTER,
    detect_fish_shadows,
    select_fish_shadows,
)
from maapetit.agent.foraging_vision import PLAYER_BODY_BOX
from maapetit.agent.tongs_vision import CATCH_SEARCH_ROI

RIVER_RED_LINE_ROI = (80, 95, 1120, 470)


@dataclass(frozen=True)
class RiverbankState:
    water_visible: bool
    water_ratio: float
    water_side: str  # "left" | "right"
    ahead_water_ratio: float
    shore_edge_x: float | None  # X coordinate of bank edge in mid-band (y=250..460)
    steering_error_px: float  # >0: turn camera right (+dx); <0: turn camera left (-dx)


@dataclass(frozen=True)
class BugMotionTarget:
    cx: float
    cy: float
    area: int
    is_meteor: bool = False


def _normalize_1280(bgr: np.ndarray) -> np.ndarray:
    if bgr.shape[:2] == (720, 1280):
        return bgr
    return cv2.resize(bgr, (1280, 720), interpolation=cv2.INTER_AREA)


def _build_field_hud_mask() -> np.ndarray:
    """Return bool (720, 1280) True on static HUD overlays and central player character."""
    m = np.zeros((720, 1280), dtype=bool)
    m[:88, :] = True
    m[:255, :350] = True  # Top-left memo / quest tracker
    m[610:, :220] = True  # Bottom-left emote / camera / chat
    m[415:, 1155:] = True  # Right jump button & Tab tool wheel
    m[560:, 960:] = True  # Bottom-right stamina / Z food / action icons
    px, py, pw, ph = PLAYER_BODY_BOX
    m[py : py + ph, px : px + pw] = True
    return m


def segment_inland_freshwater(bgr: np.ndarray | None) -> np.ndarray:
    """Segment 3D inland river / lake water into a `uint8 (720, 1280)` mask (`255` = water)."""
    if bgr is None or getattr(bgr, "ndim", 0) != 3 or bgr.shape[2] < 3:
        return np.zeros((720, 1280), dtype=np.uint8)
    img = _normalize_1280(bgr)
    hud = _build_field_hud_mask()

    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    hh, ss, vv = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]
    b_ch = img[:, :, 0].astype(np.int16)
    g_ch = img[:, :, 1].astype(np.int16)
    r_ch = img[:, :, 2].astype(np.int16)

    # Freshwater rivers/ponds span turquoise-teal (H~80..96) to cobalt-blue (H~96..126),
    # whereas snow shadows are very bright & low-saturation (S < 42, V > 175) and grass has G > B + 8.
    teal_cobalt = (
        (~hud)
        & (hh >= 78)
        & (hh <= 128)
        & (ss >= 44)
        & (vv >= 42)
        & (b_ch - r_ch >= 12)
        & (b_ch + 10 >= g_ch)
    )
    # Reject bright pale snow-shadow tint (high V + low S).
    snow_shadow = (ss <= 62) & (vv >= 182)
    # Reject distant upper-horizon sky mist (`y < 145` with high V & low-mid S).
    sky_band = np.zeros((720, 1280), dtype=bool)
    sky_band[:145, :] = True
    sky_mist = sky_band & (vv >= 195) & (ss <= 110)

    raw_u8 = (teal_cobalt & (~snow_shadow) & (~sky_mist)).astype(np.uint8) * 255
    k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (23, 23))
    cleaned = cv2.morphologyEx(raw_u8, cv2.MORPH_OPEN, k_open)
    # Close interior holes so dark fish silhouettes & golden ripples remain inside `water > 0`!
    closed = cv2.morphologyEx(cleaned, cv2.MORPH_CLOSE, k_close)

    n_cc, labels, stats, _ = cv2.connectedComponentsWithStats(closed, connectivity=8)
    out = np.zeros((720, 1280), dtype=np.uint8)
    for idx in range(1, n_cc):
        if int(stats[idx, cv2.CC_STAT_AREA]) >= 2200:
            out[labels == idx] = 255
    return out


def analyze_riverbank_contour(
    water_mask: np.ndarray,
    *,
    preferred_side: str | None = None,
    desired_offset_px: float = 175.0,
) -> RiverbankState:
    """Compute shoreline tracking metrics so the character walks parallel to the riverbank."""
    if water_mask is None or water_mask.size == 0:
        return RiverbankState(False, 0.0, preferred_side or "left", 0.0, None, 0.0)

    wm = water_mask if water_mask.shape[:2] == (720, 1280) else cv2.resize(water_mask, (1280, 720), interpolation=cv2.INTER_NEAREST)
    active_band = wm[140:560, :] > 0
    water_ratio = float(np.mean(active_band))
    if water_ratio < 0.025:
        return RiverbankState(False, round(water_ratio, 4), preferred_side or "left", 0.0, None, 0.0)

    left_ratio = float(np.mean(wm[180:540, :640] > 0))
    right_ratio = float(np.mean(wm[180:540, 640:] > 0))
    if preferred_side in ("left", "right"):
        # Switch side only if the opposite side overwhelmingly dominates (>3x).
        if preferred_side == "left" and right_ratio > max(0.08, left_ratio * 3.0):
            side = "right"
        elif preferred_side == "right" and left_ratio > max(0.08, right_ratio * 3.0):
            side = "left"
        else:
            side = preferred_side
    else:
        side = "left" if left_ratio >= right_ratio else "right"

    # Forward walking corridor right ahead of player (`x=555..725, y=250..420`).
    ahead_ratio = float(np.mean(wm[250:420, 555:725] > 0))

    # Measure shoreline X in the lookahead band (`y=240..430`).
    edge_xs: list[float] = []
    for yy in range(240, 435, 15):
        row = np.nonzero(wm[yy, :] > 0)[0]
        if row.size < 18:
            continue
        if side == "left":
            # Rightmost boundary of left-side river (closest to land on the right)
            left_Water = row[row < 780]
            if left_Water.size >= 10:
                edge_xs.append(float(left_Water[-1]))
        else:
            # Leftmost boundary of right-side river (closest to land on the left)
            right_water = row[row > 500]
            if right_water.size >= 10:
                edge_xs.append(float(right_water[0]))

    if not edge_xs:
        # Water directly ahead blocking path -> steer away from `side` onto land!
        steer = 140.0 if side == "left" else -140.0
        return RiverbankState(True, round(water_ratio, 4), side, round(ahead_ratio, 4), None, steer)

    shore_x = float(np.median(edge_xs))
    # Target shoreline position: `640 - desired_offset_px` when river is on the left,
    # or `640 + desired_offset_px` when river is on the right.
    target_x = (640.0 - float(desired_offset_px)) if side == "left" else (640.0 + float(desired_offset_px))
    # If `shore_x > target_x` when river is on left, water is encroaching too close to center -> steer right (+error)!
    # If `shore_x < target_x` when river is on left, character is drifting inland away from river -> steer left (-error)!
    steering_error = shore_x - target_x

    if ahead_ratio >= 0.30:
        # River bends across our nose -> bias away from water to follow the bank bend!
        steering_error += 110.0 if side == "left" else -110.0

    return RiverbankState(
        water_visible=True,
        water_ratio=round(water_ratio, 4),
        water_side=side,
        ahead_water_ratio=round(ahead_ratio, 4),
        shore_edge_x=round(shore_x, 1),
        steering_error_px=round(steering_error, 1),
    )


def detect_river_fish(
    bgr: np.ndarray | None,
    *,
    water_mask: np.ndarray | None = None,
    target_quality: str = "all",
    tracker: CoastalAdaptiveTracker | None = None,
) -> list[FishShadow]:
    """Detect fish silhouettes & golden-rimmed rare fish inside inland freshwater."""
    if bgr is None or getattr(bgr, "ndim", 0) != 3:
        return []
    img = _normalize_1280(bgr)
    wm = segment_inland_freshwater(img) if water_mask is None else water_mask
    if int(np.count_nonzero(wm)) < 2000:
        return []

    # 1. Run MaaPetit's bundled ONNX FishDetectorAI + multi-branch heuristics constrained to `wm`.
    shadows = list(
        detect_fish_shadows(
            img,
            ocean_mask=wm,
            max_y=560,
            player_xy=PLAYER_SCREEN_CENTER,
            tracker=tracker,
            use_ai=True,
        )
    )

    # 2. Supplemental freshwater local contrast + golden-glint branch for narrow streams where
    # coastal background priors differ from bright green/snow riverbanks.
    eroded_wm = cv2.erode(wm, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (17, 17)))
    eroded_wm[560:, :] = 0
    if int(np.count_nonzero(eroded_wm)) >= 900:
        hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
        vv = hsv[:, :, 2].astype(np.float32)
        hh = hsv[:, :, 0]
        ss = hsv[:, :, 1]
        bg_v = cv2.GaussianBlur(vv, (31, 31), 0)
        drop_v = (bg_v - vv) * (eroded_wm > 0)

        dark_fish = (drop_v >= 21.0) & (eroded_wm > 0)
        gold_fish = (eroded_wm > 0) & (hh >= 14) & (hh <= 36) & (ss >= 95) & (vv >= 155)
        comb = cv2.morphologyEx((dark_fish | gold_fish).astype(np.uint8) * 255, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
        n_cc, _, stats, centroids = cv2.connectedComponentsWithStats(comb, connectivity=8)
        for idx in range(1, n_cc):
            x, y, bw, bh, area = (int(stats[idx, k]) for k in range(5))
            if not (65 <= area <= 2600 and 8 <= bw <= 115 and 8 <= bh <= 95):
                continue
            cx, cy = float(centroids[idx, 0]), float(centroids[idx, 1])
            if any(math.hypot(cx - s.cx, cy - s.cy) <= 34.0 for s in shadows):
                continue
            patch_gold = gold_fish[y : y + bh, x : x + bw]
            is_gold = float(np.mean(patch_gold)) >= 0.14
            peak = float(np.max(drop_v[y : y + bh, x : x + bw]))
            dist = math.hypot(cx - PLAYER_SCREEN_CENTER[0], cy - PLAYER_SCREEN_CENTER[1])
            shadows.append(
                FishShadow(
                    cx=round(cx, 1),
                    cy=round(cy, 1),
                    area_px=area,
                    peak_contrast=round(max(peak, 28.0 if is_gold else 0.0), 1),
                    box=(x, y, bw, bh),
                    dist_to_player=round(dist, 1),
                    is_gold=is_gold,
                    source="river_gold" if is_gold else "river_contrast",
                )
            )

    return select_fish_shadows(shadows, target_quality=target_quality)


def detect_bug_or_meteor_target(
    prev_frame: np.ndarray | None,
    curr_frame: np.ndarray | None,
) -> BugMotionTarget | None:
    """Detect localized fluttering insect motion or glowing low-altitude flying meteors (`飞流星`).

    Must be called on two consecutive frames taken while stationary or slow-walking.
    """
    if curr_frame is None or getattr(curr_frame, "ndim", 0) != 3:
        return None
    curr = _normalize_1280(curr_frame)
    rx, ry, rw, rh = CATCH_SEARCH_ROI
    crop_c = curr[ry : ry + rh, rx : rx + rw]

    # 1. Check bright glowing Flying Meteor (`飞流星`: saturated cyan/gold halo surrounding a near-white core V>=242).
    hsv_c = cv2.cvtColor(crop_c, cv2.COLOR_BGR2HSV)
    core = (hsv_c[:, :, 1] <= 55) & (hsv_c[:, :, 2] >= 244)
    halo = ((hsv_c[:, :, 0] >= 18) & (hsv_c[:, :, 0] <= 108)) & (hsv_c[:, :, 1] >= 115) & (hsv_c[:, :, 2] >= 205)
    # Exclude player center inside `CATCH_SEARCH_ROI`
    px, py, pw, ph = PLAYER_BODY_BOX
    lx0, ly0 = max(0, px - rx - 16), max(0, py - ry - 16)
    lx1, ly1 = min(rw, px + pw - rx + 16), min(rh, py + ph - ry + 16)

    if int(np.count_nonzero(core)) >= 18:
        core_u8 = core.astype(np.uint8) * 255
        core_u8[ly0:ly1, lx0:lx1] = 0
        dil = cv2.dilate(core_u8, np.ones((9, 9), np.uint8)) > 0
        meteor_mask = (core_u8 > 0) & (cv2.dilate(halo.astype(np.uint8) * 255, np.ones((9, 9), np.uint8)) > 0) & dil
        n_m, _, st_m, cent_m = cv2.connectedComponentsWithStats(meteor_mask.astype(np.uint8) * 255)
        for idx in range(1, n_m):
            area = int(st_m[idx, cv2.CC_STAT_AREA])
            if 18 <= area <= 650:
                return BugMotionTarget(
                    cx=round(rx + float(cent_m[idx, 0]), 1),
                    cy=round(ry + float(cent_m[idx, 1]), 1),
                    area=area,
                    is_meteor=True,
                )

    # 2. Localized bug wing/crawl motion between `prev_frame` and `curr_frame` when camera background is still.
    if prev_frame is None or prev_frame.shape != curr_frame.shape:
        return None
    prev = _normalize_1280(prev_frame)
    crop_p = prev[ry : ry + rh, rx : rx + rw]
    gp = cv2.cvtColor(crop_p, cv2.COLOR_BGR2GRAY)
    gc = cv2.cvtColor(crop_c, cv2.COLOR_BGR2GRAY)
    diff = cv2.absdiff(gp, gc)
    # If global scene MAD is high (camera rotating or sprinting), skip to prevent grass parallax false positives.
    diff_bg = diff.copy()
    diff_bg[ly0:ly1, lx0:lx1] = 0
    if float(np.mean(diff_bg)) > 4.2:
        return None

    bug_m = (diff_bg >= 24).astype(np.uint8) * 255
    bug_m = cv2.morphologyEx(bug_m, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    n_cc, _, stats, centroids = cv2.connectedComponentsWithStats(bug_m, connectivity=8)
    best: BugMotionTarget | None = None
    best_dist = 1e9
    for idx in range(1, n_cc):
        x, y, bw, bh, area = (int(stats[idx, k]) for k in range(5))
        if not (26 <= area <= 920 and 5 <= bw <= 68 and 5 <= bh <= 68):
            continue
        cx = rx + float(centroids[idx, 0])
        cy = ry + float(centroids[idx, 1])
        dist = math.hypot(cx - 640.0, cy - 395.0)
        if dist < best_dist:
            best_dist = dist
            best = BugMotionTarget(cx=round(cx, 1), cy=round(cy, 1), area=area, is_meteor=False)
    return best
