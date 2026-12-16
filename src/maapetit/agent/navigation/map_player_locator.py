"""Resolution-independent M-map player locator and closed-loop pan controller.

Standalone low-level navigation module that combines:
- 2D UI cream-white + dark-brown-stroke nameplate anchoring
- Vignette-invariant chrominance orange-arrow localization (with DOF-blur fallback)
- Analytic 2x2 PCA + 3rd-moment skewness heading estimation
- Pure-CV off-screen white-arrow direction detection
- Optional crop-only OCR verification
- Closed-loop W/A/S/D (or swipe fallback) auto-panning with boundary stall detection
"""
from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from enum import StrEnum
import math
import time
from typing import Any

import cv2
import numpy as np

from maapetit.agent.game_view import (
    clamp_hs, click_hud, desquash_frame, horizontal_scale_of, ocr_roi, scale_swipe_x, squash_box, squash_xy,
)
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation import beacon_nav as _bn
from maapetit.agent.navigation.models import GameWindowClosed
from maapetit.agent.task_control import TaskStopped

REF_HEIGHT: float = 1080.0
TARGET_CENTER_X: float = 0.50
TARGET_CENTER_Y: float = 0.42
CLEAR_TOL_X: float = 0.22
CLEAR_TOL_Y: float = 0.14
BLUR_TOL_X: float = 0.14
BLUR_TOL_Y: float = 0.10
STALL_MAD_THRESHOLD: float = 2.2
MAX_LOCATE_STEPS: int = 28
POST_PAN_SETTLE_S: float = 0.26

# Safe central viewport crop (normalized x0, y0, x1, y1) for pan stall MAD check.
SAFE_MAP_RECT: tuple[float, float, float, float] = (0.10, 0.12, 0.88, 0.66)

# Fixed M-map HUD exclusion regions in normalized (x0, y0, x1, y1) coordinates.
HUD_EXCLUDE_RECTS: tuple[tuple[float, float, float, float], ...] = (
    (0.000, 0.000, 0.245, 0.095),  # Top-left island title
    (0.720, 0.000, 1.000, 0.095),  # Top-right load toggle and close X
    (0.000, 0.250, 0.065, 0.680),  # Left zoom slider
    (0.030, 0.675, 0.390, 0.790),  # Bottom-left tabs (neighbors/facilities/houses)
    (0.000, 0.785, 1.000, 1.000),  # Bottom villager avatar dock and UID
)

_CARDINAL8: tuple[str, ...] = (
    "RIGHT",
    "DOWN_RIGHT",
    "DOWN",
    "DOWN_LEFT",
    "LEFT",
    "UP_LEFT",
    "UP",
    "UP_RIGHT",
)

_DIR_TO_VK: dict[str, int] = {
    "north": 0x57,  # W
    "south": 0x53,  # S
    "west": 0x41,   # A
    "east": 0x44,   # D
}
_DIR_TO_ACTION: dict[str, str] = {
    "north": "forward",
    "south": "backward",
    "west": "left",
    "east": "right",
}
_DIR_TO_KEY_NAME: dict[str, str] = {
    "north": "W",
    "south": "S",
    "west": "A",
    "east": "D",
}
_OPPOSITE_DIR: dict[str, str] = {
    "north": "south",
    "south": "north",
    "west": "east",
    "east": "west",
}
_SWIPE_BY_DIR: dict[str, tuple[int, int, int, int]] = {
    "west": (280, 320, 960, 320),
    "east": (960, 320, 280, 320),
    "north": (640, 180, 640, 490),
    "south": (640, 480, 640, 140),
}


class MapPlayerLocateState(StrEnum):
    NOT_FOUND = "not_found"
    OFF_SCREEN = "off_screen"
    IN_VIEW = "in_view"


@dataclass(frozen=True)
class MapOrangeArrowInfo:
    bbox: tuple[int, int, int, int]
    centroid: tuple[float, float]
    tip: tuple[float, float]
    facing_vec: tuple[float, float]
    facing_angle_deg: float
    compass_heading_deg: float
    area: int
    base_len: float
    height_len: float
    solidity: float
    mean_h: float
    mean_s: float
    mean_v: float
    mean_lab_a: float
    edge_sharpness: float
    is_blurred: bool
    confidence: float


@dataclass(frozen=True)
class MapWhiteArrowInfo:
    bbox: tuple[int, int, int, int]
    centroid: tuple[float, float]
    direction_vec: tuple[float, float]
    direction_angle_deg: float
    cardinal_direction: str
    area: int
    solidity: float
    stroke_ratio: float
    confidence: float


@dataclass(frozen=True)
class MapPlayerDetection:
    state: MapPlayerLocateState
    player_pos: tuple[float, float]
    nameplate_bbox: tuple[int, int, int, int] | None = None
    name_text: str | None = None
    orange_arrow: MapOrangeArrowInfo | None = None
    white_arrow: MapWhiteArrowInfo | None = None
    confidence: float = 0.0
    source: str = "nameplate_anchor"
    is_near_viewport_edge: bool = False
    foot_pos: tuple[float, float] | None = None

    @property
    def effective_foot_pos(self) -> tuple[float, float]:
        """统一脚底坐标（与 `player_locator.py` 对齐），缺失时回退 `player_pos`。"""
        return self.foot_pos if self.foot_pos is not None else self.player_pos


@dataclass(frozen=True)
class MapPlayerLocateFrameResult:
    state: MapPlayerLocateState
    primary: MapPlayerDetection | None
    all_detections: tuple[MapPlayerDetection, ...]
    candidate_plate_count: int
    frame_width: int
    frame_height: int


@dataclass(frozen=True)
class MapPlayerLocateSummary:
    succeeded: bool
    final_state: MapPlayerLocateState
    message: str
    detection: MapPlayerDetection | None
    pan_steps: int
    elapsed_seconds: float
    reached_boundary: bool
    frame: Frame | None = None
    zoomed_to_max: bool = False


@dataclass(frozen=True)
class _StrokeBlob:
    x: int
    y: int
    w: int
    h: int
    area: int
    stroke_ratio: float


def angle_to_cardinal8(angle_deg: float) -> str:
    """Convert screen-space angle (0=RIGHT, 90=DOWN) to 8-way cardinal label."""
    mod = ((float(angle_deg) % 360.0) + 360.0) % 360.0
    idx = int(round(mod / 45.0)) % 8
    return _CARDINAL8[idx]


def compass_heading_from_vec(vx: float, vy: float) -> float:
    """Convert screen-space unit vector to compass bearing (N=0, E=90, S=180, W=270)."""
    return round((math.degrees(math.atan2(float(vx), -float(vy)))) % 360.0, 1)


def to_normalized_1280x720(
    pos: tuple[float, float],
    frame_width: int,
    frame_height: int,
) -> tuple[float, float]:
    """Scale native pixel coordinates into MaaPetit's canonical 1280x720 space."""
    fw = float(max(1, frame_width))
    fh = float(max(1, frame_height))
    return (round(pos[0] * 1280.0 / fw, 1), round(pos[1] * 720.0 / fh, 1))


def _is_valid_bgr(frame: Frame | None) -> bool:
    return (
        isinstance(frame, np.ndarray)
        and frame.ndim == 3
        and frame.shape[2] >= 3
        and frame.shape[0] >= 64
        and frame.shape[1] >= 64
    )


def _is_near_edge(pos: tuple[float, float], w: int, h: int) -> bool:
    nx = pos[0] / float(max(1, w))
    ny = pos[1] / float(max(1, h))
    return nx < 0.22 or nx > 0.78 or ny < 0.20 or ny > 0.60


def _map_hud_rect_norm(rect: tuple[float, float, float, float], horizontal_scale: float) -> tuple[float, float, float, float]:
    """把参考 HUD 排除区映射到去压缩自然帧的归一化坐标（宽度 = 1280/hs）。"""
    hs = clamp_hs(horizontal_scale)
    if hs >= 0.999:
        return rect
    rx0, ry0, rx1, ry1 = rect
    if rx0 <= 0.0 and rx1 >= 1.0:
        return rect
    if rx0 <= 0.0:
        return (rx0, ry0, min(1.0, rx1 * hs), ry1)
    if rx1 >= 1.0:
        return (max(0.0, 1.0 - (1.0 - rx0) * hs), ry0, rx1, ry1)
    # 非贴边条目（如左下页签条）同样占固定参考像素宽度；不缩放会在自然帧上多屏蔽 ~170px 地图。
    return (rx0 * hs, ry0, min(1.0, rx1 * hs), ry1)


def _build_valid_mask(h: int, w: int, apply_hud_mask: bool, horizontal_scale: float = 1.0) -> Frame:
    mask = np.full((h, w), 255, dtype=np.uint8)
    if not apply_hud_mask:
        return mask
    for rect in HUD_EXCLUDE_RECTS:
        rx0, ry0, rx1, ry1 = _map_hud_rect_norm(rect, horizontal_scale)
        x0 = max(0, min(w, int(round(rx0 * w))))
        y0 = max(0, min(h, int(round(ry0 * h))))
        x1 = max(x0, min(w, int(round(rx1 * w))))
        y1 = max(y0, min(h, int(round(ry1 * h))))
        mask[y0:y1, x0:x1] = 0
    return mask


def _detect_nameplate_candidates(
    frame_bgr: Frame,
    valid_mask: Frame,
    scale: float,
) -> tuple[list[tuple[int, int, int, int]], Frame, list[_StrokeBlob]]:
    h, w = frame_bgr.shape[:2]
    # 兼容 576p/720p 窗口模式及黄昏边角暗角抗锯齿衰减（实测边缘 2 字铭牌 BGR 低至 ~144,160,166）。
    cream_box = cv2.inRange(
        frame_bgr,
        np.array((136, 154, 158), dtype=np.uint8),
        np.array((245, 252, 255), dtype=np.uint8),
    )
    cream_box = cv2.bitwise_and(cream_box, valid_mask)

    b_ch = frame_bgr[:, :, 0].astype(np.int16)
    g_ch = frame_bgr[:, :, 1].astype(np.int16)
    r_ch = frame_bgr[:, :, 2].astype(np.int16)
    rb = r_ch - b_ch
    gb = g_ch - b_ch
    rg_abs = np.abs(r_ch - g_ch)
    chroma_ok = (rb >= 0) & (rb <= 48) & (gb >= 0) & (gb <= 42) & (rg_abs <= 26)
    cream_mask = np.where((cream_box > 0) & chroma_ok, 255, 0).astype(np.uint8)

    lum = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    dark_mask = (lum < 172).astype(np.uint8) * 255

    reach_r = max(2, int(round(5.0 * scale)))
    ker_reach = cv2.getStructuringElement(
        cv2.MORPH_ELLIPSE, (2 * reach_r + 1, 2 * reach_r + 1)
    )
    near_dark = cv2.dilate(dark_mask, ker_reach)
    stroked_cream = cv2.bitwise_and(cream_mask, near_dark)

    num, labels, stats, _ = cv2.connectedComponentsWithStats(stroked_cream, connectivity=8)

    min_area = max(4, int(round(8.0 * scale * scale)))
    max_area = int(round(850.0 * scale * scale))
    max_gw = max(6, int(round(42.0 * scale)))
    max_gh = max(6, int(round(36.0 * scale)))

    ring_r = max(1, int(round(2.0 * scale)))
    ker_ring = cv2.getStructuringElement(
        cv2.MORPH_ELLIPSE, (2 * ring_r + 1, 2 * ring_r + 1)
    )
    glyph_mask = np.zeros((h, w), dtype=np.uint8)
    stroke_blobs: list[_StrokeBlob] = []

    for i in range(1, num):
        x = int(stats[i, cv2.CC_STAT_LEFT])
        y = int(stats[i, cv2.CC_STAT_TOP])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < min_area or area > max_area or bw > max_gw or bh > max_gh:
            continue

        pad = ring_r + 2
        x1 = max(0, x - pad)
        y1 = max(0, y - pad)
        x2 = min(w, x + bw + pad)
        y2 = min(h, y + bh + pad)

        sub_comp = (labels[y1:y2, x1:x2] == i).astype(np.uint8) * 255
        dilated = cv2.dilate(sub_comp, ker_ring)
        ring = cv2.subtract(dilated, sub_comp)
        ring_bool = ring > 0
        if not np.any(ring_bool):
            continue

        sub_lum = lum[y1:y2, x1:x2]
        fill_lum = float(sub_lum[sub_comp > 0].mean())
        max_allowed = min(172.0, fill_lum - 42.0)
        dark_ratio = float(np.mean(sub_lum[ring_bool] < max_allowed))
        if dark_ratio >= 0.42:
            glyph_mask[y1:y2, x1:x2] = cv2.bitwise_or(glyph_mask[y1:y2, x1:x2], sub_comp)
            stroke_blobs.append(_StrokeBlob(x, y, bw, bh, area, dark_ratio))

    # 控制水平闭运算核宽 <= 5.5*scale，防止与铭牌仅隔 4~6px 的离屏小三角（◀/▶）被吞并进 plate 框。
    mw = max(3, int(round(5.5 * scale)))
    mh = max(1, int(round(3.5 * scale)))
    ker_merge = cv2.getStructuringElement(cv2.MORPH_RECT, (mw, mh))
    merged = cv2.morphologyEx(glyph_mask, cv2.MORPH_CLOSE, ker_merge)

    num2, _, stats2, _ = cv2.connectedComponentsWithStats(merged, connectivity=8)
    min_pw = max(8, int(round(16.0 * scale)))
    max_pw = int(round(320.0 * scale))
    min_ph = max(6, int(round(10.0 * scale)))
    max_ph = int(round(38.0 * scale))
    min_raw_px = max(12, int(round(36.0 * scale * scale)))

    plates: list[tuple[int, int, int, int]] = []
    for i in range(1, num2):
        x = int(stats2[i, cv2.CC_STAT_LEFT])
        y = int(stats2[i, cv2.CC_STAT_TOP])
        bw = int(stats2[i, cv2.CC_STAT_WIDTH])
        bh = int(stats2[i, cv2.CC_STAT_HEIGHT])
        if bw < min_pw or bw > max_pw or bh < min_ph or bh > max_ph:
            continue

        sub_g = glyph_mask[y : y + bh, x : x + bw] > 0
        raw_px = int(np.count_nonzero(sub_g))
        if raw_px < min_raw_px:
            continue

        fill_density = raw_px / float(bw * bh)
        if fill_density < 0.14 or fill_density > 0.76:
            continue

        if sub_g.shape[1] <= 1:
            continue
        h_trans = float(np.count_nonzero(sub_g[:, 1:] != sub_g[:, :-1])) / float(sub_g.shape[0])
        if h_trans < 2.2:
            continue

        plates.append((x, y, bw, bh))

    plates.sort(key=lambda rect: (rect[1], rect[0]))
    return plates, cream_mask, stroke_blobs


def _segment_orange_mask(
    roi_bgr: Frame,
    *,
    s_min: int,
    v_min: int,
    lab_a_min: int,
    rg_ratio_min: float,
    rb_diff_min: int,
) -> tuple[Frame, Frame, Frame]:
    hsv = cv2.cvtColor(roi_bgr, cv2.COLOR_BGR2HSV)
    lab = cv2.cvtColor(roi_bgr, cv2.COLOR_BGR2LAB)

    h_ok = (hsv[:, :, 0] <= 21) | (hsv[:, :, 0] >= 176)
    s_ok = hsv[:, :, 1] >= s_min
    v_ok = hsv[:, :, 2] >= v_min
    a_ok = lab[:, :, 1] >= lab_a_min

    b = roi_bgr[:, :, 0].astype(np.float32)
    g = roi_bgr[:, :, 1].astype(np.float32)
    r = roi_bgr[:, :, 2].astype(np.float32)
    rgb_ok = ((r - b) >= float(rb_diff_min)) & (r >= g * float(rg_ratio_min))

    mask = (h_ok & s_ok & v_ok & a_ok & rgb_ok).astype(np.uint8) * 255
    return mask, hsv, lab


def _measure_arrow_sharpness(roi_bgr: Frame, comp_rect: tuple[int, int, int, int]) -> float:
    bx, by, bw, bh = comp_rect
    pad = 4
    x1 = max(0, bx - pad)
    y1 = max(0, by - pad)
    x2 = min(roi_bgr.shape[1], bx + bw + pad)
    y2 = min(roi_bgr.shape[0], by + bh + pad)
    if x2 - x1 < 6 or y2 - y1 < 6:
        return 0.0
    patch = roi_bgr[y1:y2, x1:x2]
    gray = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    mag = cv2.magnitude(gx, gy)
    max_grad = float(np.max(mag))
    return (float(np.mean(mag)) + max_grad * 0.15) * 0.25


def _extract_orange_arrow(
    roi_bgr: Frame,
    comp_mask: Frame,
    comp_rect: tuple[int, int, int, int],
    ox: int,
    oy: int,
    hsv: Frame,
    lab: Frame,
    scale: float,
    player_hint: tuple[float, float] | None,
    *,
    strict: bool,
    relaxed_blur: bool,
) -> MapOrangeArrowInfo | None:
    contours, _ = cv2.findContours(comp_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return None
    cnt = max(contours, key=cv2.contourArea)
    cnt_area = float(cv2.contourArea(cnt))
    hull_area = float(cv2.contourArea(cv2.convexHull(cnt)))
    if hull_area <= 1.0:
        return None

    solidity = cnt_area / hull_area
    min_sol = 0.80 if strict else (0.65 if relaxed_blur else 0.70)
    if solidity < min_sol:
        return None

    ys_i, xs_i = np.nonzero(comp_mask)
    area = int(xs_i.size)
    if area < 10:
        return None

    (_, _), (rw, rh), _ = cv2.minAreaRect(cnt)
    rect_fill = float(area) / max(1.0, float(rw * rh))
    max_rect_fill = 0.75 if strict else (0.88 if relaxed_blur else 0.82)
    if rect_fill > max_rect_fill:
        return None

    xs = xs_i.astype(np.float64)
    ys = ys_i.astype(np.float64)
    mean_x = float(xs.mean())
    mean_y = float(ys.mean())
    dx_a = xs - mean_x
    dy_a = ys - mean_y
    sxx = float(np.mean(dx_a * dx_a))
    syy = float(np.mean(dy_a * dy_a))
    sxy = float(np.mean(dx_a * dy_a))

    trace = sxx + syy
    det_term = math.hypot(sxx - syy, 2.0 * sxy)
    lam_max = max(1e-6, 0.5 * (trace + det_term))
    lam_min = max(1e-6, 0.5 * (trace - det_term))

    theta = 0.5 * math.atan2(2.0 * sxy, sxx - syy)
    u1x, u1y = math.cos(theta), math.sin(theta)
    u2x, u2y = -u1y, u1x

    p1 = dx_a * u1x + dy_a * u1y
    p2 = dx_a * u2x + dy_a * u2y
    span1 = float(p1.max() - p1.min())
    span2 = float(p2.max() - p2.min())
    min_span, max_span = min(span1, span2), max(span1, span2)
    if min_span < 3.0 or max_span < 4.0 or (max_span / max(1e-6, min_span)) > 3.20:
        return None

    # Evaluate standardized 3rd-moment skewness on BOTH principal axes so wide
    # chevrons (b/h > 2/sqrt(3)), 2.5D-foreshortened East/West arrows (b/h ≈ 1),
    # and slender triangles (b/h < 2/sqrt(3)) select the true symmetry axis.
    s1 = float(np.mean(p1 * p1 * p1)) / max(1e-6, math.pow(lam_max, 1.5))
    s2 = float(np.mean(p2 * p2 * p2)) / max(1e-6, math.pow(lam_min, 1.5))
    if strict and max(abs(s1), abs(s2)) < 0.20:
        return None

    if abs(s1) >= abs(s2):
        fx, fy = (u1x, u1y) if s1 >= 0.0 else (-u1x, -u1y)
    else:
        fx, fy = (u2x, u2y) if s2 >= 0.0 else (-u2x, -u2y)

    bx, by, bw, bh = comp_rect
    cx = mean_x + bx + ox
    cy = mean_y + by + oy

    anisotropy = (lam_max - lam_min) / max(1e-6, lam_max + lam_min)
    if player_hint is not None:
        vx = cx - player_hint[0]
        vy = cy - player_hint[1]
        vnorm = math.hypot(vx, vy)
        if vnorm > 4.0 * scale:
            ox_u, oy_u = vx / vnorm, vy / vnorm
            dot = fx * ox_u + fy * oy_u
            if dot < -0.25:
                fx, fy = -fx, -fy
                dot = -dot
            # Near-equilateral degeneracy (lam_max ≈ lam_min at b/h = 2/sqrt(3))
            # or DOF-blur skew noise: orbital ray from player center resolves heading.
            if anisotropy < 0.12 or dot < 0.65:
                fx, fy = ox_u, oy_u
    else:
        # 无铭牌/中心先验时用 minEnclosingTriangle 顶点镜像对称投票校验，防止近等边三角 180° 翻转。
        from .player_locator import _extract_yaw_from_contour

        sym_yaw = _extract_yaw_from_contour(cnt, mean_x, mean_y)
        if sym_yaw is not None:
            rad_sym = math.radians(sym_yaw)
            sym_fx, sym_fy = math.sin(rad_sym), -math.cos(rad_sym)
            if (fx * sym_fx + fy * sym_fy) < 0.0 or anisotropy < 0.14:
                fx, fy = sym_fx, sym_fy

    proj_facing = dx_a * fx + dy_a * fy
    proj_ortho = dx_a * (-fy) + dy_a * fx
    height_len = float(proj_facing.max() - proj_facing.min())
    base_len = float(proj_ortho.max() - proj_ortho.min())
    if height_len < 3.0 or base_len < 3.0:
        return None

    sorted_pf = np.sort(proj_facing)
    tip_idx = max(0, min(sorted_pf.size - 1, int(sorted_pf.size * 0.95)))
    tip_mask = proj_facing >= sorted_pf[tip_idx]
    if np.any(tip_mask):
        tx = float(xs[tip_mask].mean()) + bx + ox
        ty = float(ys[tip_mask].mean()) + by + oy
    else:
        tx, ty = cx, cy

    facing_angle = math.degrees(math.atan2(fy, fx))
    compass_heading = compass_heading_from_vec(fx, fy)

    sub_hsv = hsv[by : by + bh, bx : bx + bw]
    sub_lab = lab[by : by + bh, bx : bx + bw]
    fg = comp_mask > 0
    mean_h = float(sub_hsv[:, :, 0][fg].mean())
    mean_s = float(sub_hsv[:, :, 1][fg].mean())
    mean_v = float(sub_hsv[:, :, 2][fg].mean())
    mean_lab_a = float(sub_lab[:, :, 1][fg].mean())

    if strict and 16.0 < mean_h < 175.0:
        return None

    sharpness = _measure_arrow_sharpness(roi_bgr, comp_rect)
    is_blurred = relaxed_blur or sharpness < 18.0 or mean_v < 78.0

    sol_score = max(0.0, min(1.0, (solidity - 0.65) / 0.30))
    sat_score = max(0.0, min(1.0, (mean_s - 125.0) / 85.0))
    lab_score = max(0.0, min(1.0, (mean_lab_a - 135.0) / 25.0))
    skew_score = max(0.0, min(1.0, (max(abs(s1), abs(s2)) - 0.08) / 0.30))
    v_score = max(0.0, min(1.0, (mean_v - 135.0) / 85.0))
    conf = 0.25 * sol_score + 0.25 * sat_score + 0.25 * lab_score + 0.15 * skew_score + 0.10 * v_score
    if relaxed_blur:
        conf *= 0.80

    return MapOrangeArrowInfo(
        bbox=(bx + ox, by + oy, bw, bh),
        centroid=(cx, cy),
        tip=(tx, ty),
        facing_vec=(fx, fy),
        facing_angle_deg=facing_angle,
        compass_heading_deg=compass_heading,
        area=area,
        base_len=base_len,
        height_len=height_len,
        solidity=solidity,
        mean_h=mean_h,
        mean_s=mean_s,
        mean_v=mean_v,
        mean_lab_a=mean_lab_a,
        edge_sharpness=sharpness,
        is_blurred=is_blurred,
        confidence=conf,
    )


def _search_orange_in_mask(
    roi_bgr: Frame,
    omask: Frame,
    hsv: Frame,
    lab: Frame,
    ox: int,
    oy: int,
    scale: float,
    player_hint: tuple[float, float] | None,
    *,
    strict: bool,
    relaxed_blur: bool,
) -> MapOrangeArrowInfo | None:
    num, labels, stats, _ = cv2.connectedComponentsWithStats(omask, connectivity=8)
    if num <= 1:
        return None

    min_a = max(20.0, (220.0 if strict else (90.0 if relaxed_blur else 130.0)) * scale * scale)
    max_a = (1600.0 if strict else 2600.0) * scale * scale

    best: MapOrangeArrowInfo | None = None
    best_score = -1.0
    for i in range(1, num):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < min_a or area > max_a:
            continue
        bx = int(stats[i, cv2.CC_STAT_LEFT])
        by = int(stats[i, cv2.CC_STAT_TOP])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        comp = (labels[by : by + bh, bx : bx + bw] == i).astype(np.uint8) * 255
        info = _extract_orange_arrow(
            roi_bgr,
            comp,
            (bx, by, bw, bh),
            ox,
            oy,
            hsv,
            lab,
            scale,
            player_hint,
            strict=strict,
            relaxed_blur=relaxed_blur,
        )
        if info is None:
            continue

        score = info.confidence
        if player_hint is not None:
            dist = math.hypot(info.centroid[0] - player_hint[0], info.centroid[1] - player_hint[1])
            dist_score = max(0.0, 1.0 - dist / max(1.0, 65.0 * scale))
            score = 0.65 * info.confidence + 0.35 * dist_score
            # 角色头顶棕橙色方块帽恰好落在 player_hint 正中心（dist < 10*scale 且 Lab_a 明显低于高亮 UI 橙三角）。
            if dist < 10.0 * scale and info.mean_lab_a < 150.0:
                score *= 0.55
        if score > best_score:
            best_score = score
            best = info
    return best


def _find_local_orange_arrow(
    frame_bgr: Frame,
    plate: tuple[int, int, int, int],
    scale: float,
) -> MapOrangeArrowInfo | None:
    h, w = frame_bgr.shape[:2]
    px, py, pw, ph = plate
    pcx = px + pw * 0.5
    pcy = py + ph * 0.5
    dx_rad = max(int(round(55.0 * scale)), int(round(ph * 2.8)))
    dy_min = int(round(ph * 0.20))
    dy_max = max(int(round(95.0 * scale)), int(round(ph * 4.8)))

    x1 = max(0, int(round(pcx)) - dx_rad)
    x2 = min(w, int(round(pcx)) + dx_rad)
    y1 = max(0, int(round(pcy)) + dy_min)
    y2 = min(h, int(round(pcy)) + dy_max)
    if x2 - x1 < 8 or y2 - y1 < 8:
        return None

    roi = frame_bgr[y1:y2, x1:x2]
    player_hint = (pcx, pcy + 47.0 * scale)

    omask_raw, hsv, lab = _segment_orange_mask(
        roi, s_min=138, v_min=40, lab_a_min=139, rg_ratio_min=1.36, rb_diff_min=38
    )
    found = _search_orange_in_mask(
        roi, omask_raw, hsv, lab, x1, y1, scale, player_hint, strict=False, relaxed_blur=False
    )
    if found is not None:
        return found

    k_close = max(3, int(round(3.0 * scale)) | 1)
    ker = cv2.getStructuringElement(cv2.MORPH_RECT, (k_close, k_close))
    closed = cv2.morphologyEx(omask_raw, cv2.MORPH_CLOSE, ker)
    found = _search_orange_in_mask(
        roi, closed, hsv, lab, x1, y1, scale, player_hint, strict=False, relaxed_blur=False
    )
    if found is not None:
        return found

    blur_mask, hsv2, lab2 = _segment_orange_mask(
        roi, s_min=105, v_min=35, lab_a_min=134, rg_ratio_min=1.24, rb_diff_min=26
    )
    return _search_orange_in_mask(
        roi, blur_mask, hsv2, lab2, x1, y1, scale, player_hint, strict=False, relaxed_blur=True
    )


def _find_global_orange_arrows(
    frame_bgr: Frame,
    valid_mask: Frame,
    scale: float,
) -> list[MapOrangeArrowInfo]:
    omask, hsv, lab = _segment_orange_mask(
        frame_bgr, s_min=170, v_min=40, lab_a_min=146, rg_ratio_min=1.36, rb_diff_min=38
    )
    omask = cv2.bitwise_and(omask, valid_mask)
    num, labels, stats, _ = cv2.connectedComponentsWithStats(omask, connectivity=8)

    min_a = max(20.0, 220.0 * scale * scale)
    max_a = 1600.0 * scale * scale
    results: list[MapOrangeArrowInfo] = []
    for i in range(1, num):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < min_a or area > max_a:
            continue
        bx = int(stats[i, cv2.CC_STAT_LEFT])
        by = int(stats[i, cv2.CC_STAT_TOP])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        comp = (labels[by : by + bh, bx : bx + bw] == i).astype(np.uint8) * 255
        info = _extract_orange_arrow(
            frame_bgr,
            comp,
            (bx, by, bw, bh),
            0,
            0,
            hsv,
            lab,
            scale,
            None,
            strict=True,
            relaxed_blur=False,
        )
        if info is not None and info.confidence >= 0.72:
            results.append(info)
    return results


def _estimate_player_foot_pos(orange: MapOrangeArrowInfo) -> tuple[float, float]:
    """与 `player_locator.py` 对齐的脚底偏移估算（沿箭头反方向退 `0.330 * sqrt(area)`）。"""
    sq = math.sqrt(max(1.0, float(orange.area)))
    fx = orange.centroid[0] - orange.facing_vec[0] * (0.330 * sq)
    fy = orange.centroid[1] - orange.facing_vec[1] * (0.330 * sq)
    return (round(fx, 1), round(fy, 1))


def _estimate_player_center(
    plate: tuple[int, int, int, int],
    orange: MapOrangeArrowInfo,
    scale: float,
) -> tuple[float, float]:
    r_orbit = 0.56 * max(orange.base_len, orange.height_len)
    pa_x = orange.centroid[0] - r_orbit * orange.facing_vec[0]
    pa_y = orange.centroid[1] - r_orbit * orange.facing_vec[1]

    px, py, pw, ph = plate
    pp_x = px + pw * 0.5
    pp_y = py + ph * 0.5 + 47.0 * scale
    if math.hypot(pa_x - pp_x, pa_y - pp_y) <= 18.0 * scale:
        return (0.70 * pa_x + 0.30 * pp_x, 0.70 * pa_y + 0.30 * pp_y)
    return (pa_x, pa_y)



def _find_local_white_arrow(
    frame_bgr: Frame,
    hsv: Frame,
    plate: tuple[int, int, int, int],
    scale: float,
    valid_mask: Frame,
) -> MapWhiteArrowInfo | None:
    """Detect the off-screen cream-white edge indicator triangle near a nameplate."""
    h_img, w_img = frame_bgr.shape[:2]
    px, py, pw, ph = plate
    pcx = px + pw * 0.5
    pcy = py + ph * 0.5

    # Off-screen white arrow sits adjacent to the nameplate (above/below/left/right).
    pad_x = max(14, int(round(48.0 * scale)))
    pad_y_top = max(14, int(round(44.0 * scale)))
    pad_y_bot = max(18, int(round(62.0 * scale)))
    rx0 = max(0, int(round(px - pad_x)))
    ry0 = max(0, int(round(py - pad_y_top)))
    rx1 = min(w_img, int(round(px + pw + pad_x)))
    ry1 = min(h_img, int(round(py + ph + pad_y_bot)))
    if rx1 - rx0 < 10 or ry1 - ry0 < 10:
        return None

    roi_hsv = hsv[ry0:ry1, rx0:rx1]
    roi_valid = valid_mask[ry0:ry1, rx0:rx1]
    roi_lum = cv2.cvtColor(frame_bgr[ry0:ry1, rx0:rx1], cv2.COLOR_BGR2GRAY)

    # Cream-white UI arrow interior + dark brown / black vignette stroke around it.
    white_mask = cv2.inRange(
        roi_hsv,
        np.array([0, 0, 168], dtype=np.uint8),
        np.array([179, 78, 255], dtype=np.uint8),
    )
    white_mask = cv2.bitwise_and(white_mask, roi_valid)

    # Exclude the nameplate rectangle itself (with slight margin) so text glyphs
    # are never confused with the indicator triangle.
    ex0 = max(0, px - rx0 - max(1, int(round(2.0 * scale))))
    ey0 = max(0, py - ry0 - max(1, int(round(2.0 * scale))))
    ex1 = min(rx1 - rx0, px + pw - rx0 + max(1, int(round(2.0 * scale))))
    ey1 = min(ry1 - ry0, py + ph - ry0 + max(1, int(round(2.0 * scale))))
    if ex1 > ex0 and ey1 > ey0:
        white_mask[ey0:ey1, ex0:ex1] = 0

    # 边角强暗角下描边与背景亮度常跌破 V<18（接近纯黑），必须并入低亮度判据避免 stroke_ratio 归零。
    brown_stroke = cv2.inRange(
        roi_hsv,
        np.array([4, 35, 18], dtype=np.uint8),
        np.array([32, 255, 145], dtype=np.uint8),
    )
    dark_stroke = (roi_lum < 152).astype(np.uint8) * 255
    stroke_mask = cv2.bitwise_or(brown_stroke, dark_stroke)

    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    white_mask = cv2.morphologyEx(white_mask, cv2.MORPH_CLOSE, k_close)
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(white_mask, connectivity=8)

    scale2 = scale * scale
    min_a = max(8, int(round(24.0 * scale2)))
    max_a = max(200, int(round(1400.0 * scale2)))
    k_ring = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))

    best: MapWhiteArrowInfo | None = None
    best_score = 0.0

    for i in range(1, num_labels):
        area = int(stats[i, cv2.CC_STAT_AREA])
        if area < min_a or area > max_a:
            continue
        bx = int(stats[i, cv2.CC_STAT_LEFT])
        by = int(stats[i, cv2.CC_STAT_TOP])
        bw = int(stats[i, cv2.CC_STAT_WIDTH])
        bh = int(stats[i, cv2.CC_STAT_HEIGHT])
        if bw < 3 or bh < 3:
            continue
        aspect = max(bw, bh) / max(1.0, float(min(bw, bh)))
        if aspect > 2.6:
            continue

        comp = (labels[by : by + bh, bx : bx + bw] == i).astype(np.uint8) * 255
        contours, _ = cv2.findContours(comp, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        if not contours:
            continue
        cnt = max(contours, key=cv2.contourArea)
        hull = cv2.convexHull(cnt)
        hull_area = float(cv2.contourArea(hull))
        if hull_area <= 1.0:
            continue
        solidity = float(area) / hull_area
        if solidity < 0.52:
            continue

        # Measure dark-brown stroke coverage on dilated ring.
        pad = 3
        sx0 = max(0, bx - pad)
        sy0 = max(0, by - pad)
        sx1 = min(rx1 - rx0, bx + bw + pad)
        sy1 = min(ry1 - ry0, by + bh + pad)
        local_comp = (labels[sy0:sy1, sx0:sx1] == i).astype(np.uint8) * 255
        dilated = cv2.dilate(local_comp, k_ring, iterations=1)
        ring = cv2.subtract(dilated, local_comp)
        ring_px = int(cv2.countNonZero(ring))
        if ring_px <= 0:
            continue
        stroke_hits = int(cv2.countNonZero(cv2.bitwise_and(ring, stroke_mask[sy0:sy1, sx0:sx1])))
        stroke_ratio = float(stroke_hits) / float(ring_px)
        if stroke_ratio < 0.18:
            continue

        # Estimate pointing vector via 2x2 PCA + 3rd-moment skewness, anchored by
        # the relative placement of the arrow outside the nameplate box (e.g. '幻歆 ▶').
        ys, xs = np.nonzero(comp)
        if xs.size < 6:
            continue
        cx_local = float(xs.mean())
        cy_local = float(ys.mean())
        gx = rx0 + bx + cx_local
        gy = ry0 + by + cy_local

        rvx = gx - pcx
        rvy = gy - pcy
        rnorm = math.hypot(rvx, rvy)

        # 若小三角明确位于铭牌左/右侧（◀ 名字 / 名字 ▶）或上/下方，其相对方位天然无栅格离散噪声。
        if gx >= px + pw and abs(gy - pcy) <= ph * 0.95:
            vx, vy = 1.0, 0.0
        elif gx <= px and abs(gy - pcy) <= ph * 0.95:
            vx, vy = -1.0, 0.0
        elif gy <= py and abs(gx - pcx) <= pw * 0.65:
            vx, vy = 0.0, -1.0
        elif gy >= py + ph and abs(gx - pcx) <= pw * 0.65:
            vx, vy = 0.0, 1.0
        else:
            dx = xs.astype(np.float64) - cx_local
            dy = ys.astype(np.float64) - cy_local
            c_xx = float(np.mean(dx * dx))
            c_yy = float(np.mean(dy * dy))
            c_xy = float(np.mean(dx * dy))
            trace = c_xx + c_yy
            det_term = math.hypot(c_xx - c_yy, 2.0 * c_xy)
            lam_max = 0.5 * (trace + det_term)
            lam_min = max(1e-6, 0.5 * (trace - det_term))

            theta = 0.5 * math.atan2(2.0 * c_xy, c_xx - c_yy)
            u1x, u1y = math.cos(theta), math.sin(theta)
            u2x, u2y = -u1y, u1x

            p1 = dx * u1x + dy * u1y
            p2 = dx * u2x + dy * u2y
            s1 = float(np.mean(p1 * p1 * p1)) / max(1e-6, math.pow(lam_max, 1.5))
            s2 = float(np.mean(p2 * p2 * p2)) / max(1e-6, math.pow(lam_min, 1.5))

            if xs.size >= 24 and abs(s1) >= abs(s2) and abs(s1) >= 0.12:
                vx, vy = (u1x, u1y) if s1 > 0 else (-u1x, -u1y)
            elif xs.size >= 24 and abs(s2) >= 0.12:
                vx, vy = (u2x, u2y) if s2 > 0 else (-u2x, -u2y)
            else:
                if rnorm < 1e-3:
                    continue
                vx, vy = rvx / rnorm, rvy / rnorm
            if rnorm > 2.0 and (vx * rvx + vy * rvy) < 0.0:
                vx, vy = -vx, -vy

        # Align with outward direction from viewport center when near an edge.
        out_x = gx - w_img * 0.5
        out_y = gy - h_img * 0.5
        out_norm = math.hypot(out_x, out_y)
        if out_norm > 1.0:
            dot_out = (vx * out_x + vy * out_y) / out_norm
            if dot_out < -0.25:
                vx, vy = -vx, -vy

        angle_deg = round(math.degrees(math.atan2(vy, vx)) % 360.0, 1)
        cardinal = angle_to_cardinal8(angle_deg)

        dist = math.hypot(gx - pcx, gy - pcy)
        max_dist = max(48.0, 110.0 * scale)
        if dist > max_dist:
            continue
        prox = max(0.0, 1.0 - dist / max_dist)
        conf = min(
            0.98,
            0.35 + 0.30 * min(1.0, stroke_ratio / 0.55) + 0.20 * solidity + 0.15 * prox,
        )
        if conf > best_score:
            best_score = conf
            best = MapWhiteArrowInfo(
                bbox=(rx0 + bx, ry0 + by, bw, bh),
                centroid=(round(gx, 1), round(gy, 1)),
                direction_vec=(round(vx, 4), round(vy, 4)),
                direction_angle_deg=angle_deg,
                cardinal_direction=cardinal,
                area=area,
                solidity=round(solidity, 3),
                stroke_ratio=round(stroke_ratio, 3),
                confidence=round(conf, 3),
            )

    return best


def _normalize_name(text: str) -> str:
    return "".join(ch.lower() for ch in text.strip() if not ch.isspace())


def _name_similarity(a: str, b: str) -> float:
    na = _normalize_name(a)
    nb = _normalize_name(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    if na in nb or nb in na:
        return min(len(na), len(nb)) / max(len(na), len(nb))
    # Character multiset overlap (Dice coefficient) for short CJK/ASCII nicknames.
    counts_a: dict[str, int] = {}
    for ch in na:
        counts_a[ch] = counts_a.get(ch, 0) + 1
    overlap = 0
    for ch in nb:
        rem = counts_a.get(ch, 0)
        if rem > 0:
            overlap += 1
            counts_a[ch] = rem - 1
    return (2.0 * overlap) / float(len(na) + len(nb))


def _read_nameplate_crop(
    frame_bgr: Frame,
    plate: tuple[int, int, int, int],
    scale: float,
    ocr_reader: Callable[[Frame, tuple[int, int, int, int]], str | None] | None,
) -> str | None:
    if ocr_reader is None:
        return None
    h_img, w_img = frame_bgr.shape[:2]
    px, py, pw, ph = plate
    pad_x = max(6, int(round(10.0 * scale)))
    pad_y = max(4, int(round(8.0 * scale)))
    rx0 = max(0, px - pad_x)
    ry0 = max(0, py - pad_y)
    rx1 = min(w_img, px + pw + pad_x)
    ry1 = min(h_img, py + ph + pad_y)
    if rx1 - rx0 < 8 or ry1 - ry0 < 8:
        return None
    try:
        raw = ocr_reader(frame_bgr, (rx0, ry0, rx1 - rx0, ry1 - ry0))
    except (TaskStopped, GameWindowClosed):
        raise
    except Exception:
        return None
    if not raw:
        return None
    cleaned = raw.strip()
    return cleaned if cleaned else None


def _select_primary(
    detections: list[MapPlayerDetection],
    target_name: str | None,
) -> MapPlayerDetection | None:
    if not detections:
        return None
    if target_name and target_name.strip():
        scored: list[tuple[float, float, MapPlayerDetection]] = []
        for det in detections:
            sim = _name_similarity(det.name_text or "", target_name)
            state_bonus = 0.08 if det.state == MapPlayerLocateState.IN_VIEW else 0.0
            scored.append((sim, det.confidence + state_bonus, det))
        scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
        if scored[0][0] >= 0.45:
            return scored[0][2]

    # Without a matched target_name, prefer IN_VIEW (sharp before blurred) over OFF_SCREEN.
    def _rank(det: MapPlayerDetection) -> tuple[int, int, float]:
        in_view = 1 if det.state == MapPlayerLocateState.IN_VIEW else 0
        sharp = 1 if (det.orange_arrow is not None and not det.orange_arrow.is_blurred) else 0
        return (in_view, sharp, det.confidence)

    return max(detections, key=_rank)


def _squash_orange(info: MapOrangeArrowInfo, hs: float) -> MapOrangeArrowInfo:
    return replace(
        info,
        bbox=squash_box(info.bbox, hs) or info.bbox,
        centroid=squash_xy(info.centroid, hs),
        tip=squash_xy(info.tip, hs),
    )


def _squash_white(info: MapWhiteArrowInfo, hs: float) -> MapWhiteArrowInfo:
    return replace(
        info,
        bbox=squash_box(info.bbox, hs) or info.bbox,
        centroid=squash_xy(info.centroid, hs),
    )


def _squash_detection(det: MapPlayerDetection, hs: float) -> MapPlayerDetection:
    return replace(
        det,
        player_pos=squash_xy(det.player_pos, hs),
        nameplate_bbox=squash_box(det.nameplate_bbox, hs),
        orange_arrow=_squash_orange(det.orange_arrow, hs) if det.orange_arrow is not None else None,
        white_arrow=_squash_white(det.white_arrow, hs) if det.white_arrow is not None else None,
        foot_pos=squash_xy(det.foot_pos, hs) if det.foot_pos is not None else None,
    )


def locate_map_player(
    frame_bgr: Frame,
    *,
    target_name: str | None = None,
    ocr_reader: Callable[[Frame, tuple[int, int, int, int]], str | None] | None = None,
    enable_global_fallback: bool = True,
    horizontal_scale: float = 1.0,
) -> MapPlayerLocateFrameResult:
    """Locate the player marker on a single M-map BGR screenshot.

    Pure OpenCV/NumPy by default. Pass ``ocr_reader(frame_bgr, roi_xywh) -> str | None``
    when crop-only nameplate OCR disambiguation is desired (for example in multiplayer).

    21:9 归一化帧横向压扁会破坏箭头 PCA 航向与铭牌字形阈值，此时先还原到自然比例帧检测，
    再把坐标映射回输入帧（压缩归一化帧）。
    """
    if not _is_valid_bgr(frame_bgr):
        return MapPlayerLocateFrameResult(
            state=MapPlayerLocateState.NOT_FOUND,
            primary=None,
            all_detections=(),
            candidate_plate_count=0,
            frame_width=0,
            frame_height=0,
        )

    hs = clamp_hs(horizontal_scale)
    orig_h, orig_w = frame_bgr.shape[:2]
    reader = ocr_reader
    if hs < 0.999:
        orig_frame = frame_bgr
        frame_bgr = desquash_frame(frame_bgr, hs)
        if ocr_reader is not None:
            def _reader_squeezed(_frame: Frame, roi_xywh: tuple[int, int, int, int]) -> str | None:
                rx, ry, rw, rh = roi_xywh
                sq_roi = (int(round(rx * hs)), ry, max(1, int(round(rw * hs))), rh)
                # 底层二参 reader 内部已用 ocr_roi(world) 指定锚点，这里保持二参契约。
                return ocr_reader(orig_frame, sq_roi)
            reader = _reader_squeezed

    h_img, w_img = frame_bgr.shape[:2]
    scale = float(h_img) / REF_HEIGHT
    hsv = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2HSV)
    valid_mask = _build_valid_mask(h_img, w_img, apply_hud_mask=True, horizontal_scale=hs)

    plates, _stroke_mask, _blobs = _detect_nameplate_candidates(frame_bgr, valid_mask, scale)
    detections: list[MapPlayerDetection] = []

    for plate in plates:
        orange = _find_local_orange_arrow(frame_bgr, plate, scale)
        if orange is not None:
            px, py = _estimate_player_center(plate, orange, scale)
            pos = (round(px, 1), round(py, 1))
            foot = _estimate_player_foot_pos(orange)
            near_edge = _is_near_edge(pos, w_img, h_img)
            name_text = _read_nameplate_crop(frame_bgr, plate, scale, reader)
            detections.append(
                MapPlayerDetection(
                    state=MapPlayerLocateState.IN_VIEW,
                    player_pos=pos,
                    nameplate_bbox=plate,
                    name_text=name_text,
                    orange_arrow=orange,
                    white_arrow=None,
                    confidence=orange.confidence,
                    source="nameplate_anchor",
                    is_near_viewport_edge=near_edge,
                    foot_pos=foot,
                )
            )
            continue

        white = _find_local_white_arrow(frame_bgr, hsv, plate, scale, valid_mask)
        if white is not None:
            pos = white.centroid
            name_text = _read_nameplate_crop(frame_bgr, plate, scale, reader)
            detections.append(
                MapPlayerDetection(
                    state=MapPlayerLocateState.OFF_SCREEN,
                    player_pos=pos,
                    nameplate_bbox=plate,
                    name_text=name_text,
                    orange_arrow=None,
                    white_arrow=white,
                    confidence=white.confidence,
                    source="white_arrow_edge",
                    is_near_viewport_edge=True,
                )
            )

    if not detections and enable_global_fallback:
        for orange in _find_global_orange_arrows(frame_bgr, valid_mask, scale):
            r_orbit = 0.56 * max(orange.base_len, orange.height_len)
            px = orange.centroid[0] - r_orbit * orange.facing_vec[0]
            py = orange.centroid[1] - r_orbit * orange.facing_vec[1]
            pos = (round(px, 1), round(py, 1))
            foot = _estimate_player_foot_pos(orange)
            detections.append(
                MapPlayerDetection(
                    state=MapPlayerLocateState.IN_VIEW,
                    player_pos=pos,
                    nameplate_bbox=None,
                    name_text=None,
                    orange_arrow=orange,
                    white_arrow=None,
                    confidence=round(orange.confidence * 0.92, 3),
                    source="global_orange_fallback",
                    is_near_viewport_edge=_is_near_edge(pos, w_img, h_img),
                    foot_pos=foot,
                )
            )

    if hs < 0.999:
        detections = [_squash_detection(det, hs) for det in detections]
    primary = _select_primary(detections, target_name)
    state = primary.state if primary is not None else MapPlayerLocateState.NOT_FOUND
    return MapPlayerLocateFrameResult(
        state=state,
        primary=primary,
        all_detections=tuple(detections),
        candidate_plate_count=len(plates),
        frame_width=orig_w,
        frame_height=orig_h,
    )


def choose_pan_axis(
    ex: float,
    ey: float,
    *,
    stalled: Mapping[str, bool] | None = None,
    last_dir: str | None = None,
    threshold_x: float = 0.08,
    threshold_y: float = 0.08,
    alt_floor: float = 0.08,
) -> tuple[str | None, float]:
    """Choose a cardinal pan direction ('north'/'south'/'east'/'west') and error magnitude.

    Positive ``ex`` means target is to the right of viewport center (pan ``east``).
    Positive ``ey`` means target is below viewport center (pan ``south``).
    """
    stalled_map = stalled or {}
    h_dir = "east" if ex > 0.0 else "west"
    v_dir = "south" if ey > 0.0 else "north"
    ax = abs(ex)
    ay = abs(ey)

    can_h = ax >= threshold_x and not stalled_map.get(h_dir, False)
    can_v = ay >= threshold_y and not stalled_map.get(v_dir, False)

    if not can_h and not can_v:
        return (None, 0.0)
    if can_h and not can_v:
        return (h_dir, ax)
    if can_v and not can_h:
        return (v_dir, ay)

    # Alternate H/V when both axes are meaningful so diagonal pulls converge smoothly.
    if last_dir in ("east", "west") and ay >= alt_floor:
        return (v_dir, ay)
    if last_dir in ("north", "south") and ax >= alt_floor:
        return (h_dir, ax)
    return (h_dir, ax) if ax >= ay else (v_dir, ay)


def plan_pan_direction(
    result: MapPlayerLocateFrameResult,
    *,
    stalled: Mapping[str, bool] | None = None,
    last_dir: str | None = None,
    not_found_step: int = 0,
    zoomed_max: bool = False,
) -> tuple[str | None, int, str]:
    """Plan the next map pan command: ``(direction, hold_ms, reason)``.

    Returns ``(None, 0, reason)`` when the player is already well-centered or all
    candidate pan directions are stalled at the map boundary.
    """
    stalled_map = stalled or {}
    fw = max(1, result.frame_width)
    fh = max(1, result.frame_height)
    res_mul = 1.0 if (fw >= 2200 or fh >= 1300) else 1.45
    tol_mul = 1.18 if zoomed_max else 1.0
    min_h = (38.0 if zoomed_max else 65.0) * res_mul
    max_h = (105.0 if zoomed_max else 240.0) * res_mul
    gain_h = (145.0 if zoomed_max else 340.0) * res_mul

    def _damp_reversal(direction: str, raw_hold: float, floor_ms: float = 35.0) -> int:
        damp = 0.52 if (last_dir is not None and direction == _OPPOSITE_DIR.get(last_dir)) else 1.0
        return int(round(max(floor_ms, raw_hold * damp)))

    if result.state == MapPlayerLocateState.IN_VIEW and result.primary is not None:
        det = result.primary
        nx = det.player_pos[0] / float(fw)
        ny = det.player_pos[1] / float(fh)
        ex = nx - TARGET_CENTER_X
        ey = ny - TARGET_CENTER_Y
        is_blurred = bool(det.orange_arrow is not None and det.orange_arrow.is_blurred)
        tol_x = (BLUR_TOL_X if is_blurred else CLEAR_TOL_X) * tol_mul
        tol_y = (BLUR_TOL_Y if is_blurred else CLEAR_TOL_Y) * tol_mul

        if abs(ex) <= tol_x and abs(ey) <= tol_y and not is_blurred:
            return (None, 0, "centered_clear")

        if abs(ex) <= tol_x and abs(ey) <= tol_y and is_blurred:
            # Blurred near edge: nudge slightly closer to center if possible.
            direction, err = choose_pan_axis(
                ex,
                ey,
                stalled=stalled_map,
                last_dir=last_dir,
                threshold_x=0.05,
                threshold_y=0.05,
                alt_floor=0.05,
            )
            if direction is None:
                return (None, 0, "centered_blurred_boundary")
            hold_ms = _damp_reversal(direction, max(min_h, min(max_h, err * gain_h)))
            return (direction, hold_ms, "deblur_center")

        direction, err = choose_pan_axis(
            ex,
            ey,
            stalled=stalled_map,
            last_dir=last_dir,
            threshold_x=tol_x * 0.5,
            threshold_y=tol_y * 0.5,
            alt_floor=0.08,
        )
        if direction is None:
            return (None, 0, "boundary_stalled")
        hold_ms = _damp_reversal(direction, max(min_h, min(max_h, err * gain_h)))
        return (direction, hold_ms, "center_player")

    if result.state == MapPlayerLocateState.OFF_SCREEN and result.primary is not None:
        det = result.primary
        nx = det.player_pos[0] / float(fw)
        ny = det.player_pos[1] / float(fh)
        ex = nx - TARGET_CENTER_X
        ey = ny - TARGET_CENTER_Y
        vx, vy = det.white_arrow.direction_vec if det.white_arrow is not None else (0.0, 0.0)
        pull_x = vx * 0.70 + max(-1.0, min(1.0, ex * 1.8)) * 0.65
        pull_y = vy * 0.70 + max(-1.0, min(1.0, ey * 1.8)) * 0.65

        direction, _ = choose_pan_axis(
            pull_x,
            pull_y,
            stalled=stalled_map,
            last_dir=last_dir,
            threshold_x=0.28,
            threshold_y=0.28,
            alt_floor=0.14,
        )
        if direction is None:
            # Relax threshold if primary axis is stalled.
            direction, _ = choose_pan_axis(
                pull_x,
                pull_y,
                stalled=stalled_map,
                last_dir=last_dir,
                threshold_x=0.10,
                threshold_y=0.10,
                alt_floor=0.10,
            )
        if direction is None:
            return (None, 0, "off_screen_boundary_stalled")
        pull_base = (135.0 if zoomed_max else 240.0) * res_mul
        return (direction, _damp_reversal(direction, pull_base, floor_ms=55.0), "pull_off_screen")

    # NOT_FOUND fallback: step 0 unhide behind bottom bar (south), step 1 north,
    # then serpentine east/west alternating with north/south.
    sweep_plan = (
        "south",
        "north",
        "east",
        "east",
        "south",
        "west",
        "west",
        "north",
        "west",
        "south",
        "east",
    )
    start_idx = max(0, int(not_found_step)) % len(sweep_plan)
    sweep_base = int(round((145.0 if zoomed_max else 260.0) * res_mul))
    for offset in range(len(sweep_plan)):
        cand = sweep_plan[(start_idx + offset) % len(sweep_plan)]
        if not stalled_map.get(cand, False):
            return (cand, sweep_base, "not_found_sweep")
    return (None, 0, "sweep_all_stalled")


def _safe_map_mad(frame_a: Frame, frame_b: Frame) -> float:
    """Mean absolute pixel difference inside SAFE_MAP_RECT to detect map stall."""
    if not _is_valid_bgr(frame_a) or not _is_valid_bgr(frame_b):
        return 0.0
    if frame_a.shape != frame_b.shape:
        return 255.0
    h_img, w_img = frame_a.shape[:2]
    x0 = int(round(SAFE_MAP_RECT[0] * w_img))
    y0 = int(round(SAFE_MAP_RECT[1] * h_img))
    x1 = int(round(SAFE_MAP_RECT[2] * w_img))
    y1 = int(round(SAFE_MAP_RECT[3] * h_img))
    if x1 <= x0 or y1 <= y0:
        return 0.0
    diff = cv2.absdiff(frame_a[y0:y1, x0:x1], frame_b[y0:y1, x0:x1])
    return float(np.mean(diff))


def _pan_map(runtime: Any, direction: str, hold_ms: int, *, horizontal_scale: float = 1.0) -> None:
    """Pan the M-map via semantic GameKeys hold_key, Win32 VK fallback, or swipe."""
    hold_s = max(0.032, float(hold_ms) / 1000.0)
    action = _DIR_TO_ACTION.get(direction)
    hold_fn = getattr(runtime, "hold_key", None)
    if action is not None and callable(hold_fn):
        hold_fn(action, hold_s)
        return

    vk = _DIR_TO_VK.get(direction)
    controller = getattr(runtime, "controller", None)
    if (
        vk is not None
        and controller is not None
        and hasattr(controller, "post_key_down")
        and hasattr(controller, "post_key_up")
    ):
        controller.post_key_down(vk).wait()
        try:
            runtime.sleep(hold_s)
        finally:
            controller.post_key_up(vk).wait()
        return

    swipe_coords = _SWIPE_BY_DIR.get(direction)
    swipe_fn = getattr(runtime, "swipe", None)
    if swipe_coords is not None and callable(swipe_fn):
        x1, y1, x2, y2 = scale_swipe_x(swipe_coords, horizontal_scale)
        swipe_fn(x1, y1, x2, y2, duration_ms=max(180, int(hold_ms)), post_delay=0.05)


def _make_runtime_ocr_reader(
    runtime: Any,
) -> Callable[[Frame, tuple[int, int, int, int]], str | None] | None:
    if not callable(getattr(runtime, "ocr", None)):
        return None

    def _reader(frame: Frame, roi_xywh: tuple[int, int, int, int]) -> str | None:
        h_img, w_img = frame.shape[:2]
        rx, ry, rw, rh = roi_xywh
        # Runtime.ocr expects 1280x720 normalized ROI coordinates.
        nx = max(0, int(round(rx * 1280.0 / max(1.0, float(w_img)))))
        ny = max(0, int(round(ry * 720.0 / max(1.0, float(h_img)))))
        nw = max(1, int(round(rw * 1280.0 / max(1.0, float(w_img)))))
        nh = max(1, int(round(rh * 720.0 / max(1.0, float(h_img)))))
        # 已换算到压缩帧的局部 ROI 必须 world 锚，避免 Runtime.ocr 默认 auto 二次偏移/扩框。
        results = ocr_roi(runtime.ocr, roi=(nx, ny, nw, nh), frame=frame, anchor="world")
        if not results:
            return None
        texts: list[str] = []
        for item in results:
            if isinstance(item, Mapping):
                raw = item.get("text", "")
            elif isinstance(item, str):
                raw = item
            else:
                raw = getattr(item, "text", "")
            cleaned = str(raw or "").strip()
            if cleaned:
                texts.append(cleaned)
        joined = "".join(texts)
        return joined or None

    return _reader


def _zoom_map_to_max(runtime: Any, *, clicks: int = 8) -> Frame | None:
    """点击 M 图左侧 `+` 按钮放大至最大平面倍率，消除星球曲面拱曲与边缘透视畸变。"""
    click_fn = getattr(runtime, "click", None)
    if not callable(click_fn) and not callable(getattr(runtime, "click_hud", None)):
        return None
    # 与 _flat_wasd._ZOOM_PLUS_CLICK = (0.036, 0.312) 对齐的 1280x720 归一化坐标 (46, 225)。
    for _ in range(max(1, int(clicks))):
        if getattr(runtime, "stopped", False):
            return None
        click_hud(runtime, 46, 225, post_delay=0.09)
    if callable(getattr(runtime, "sleep", None)):
        runtime.sleep(0.22)
    return runtime.capture()


def locate_player_on_map_closed_loop(
    runtime: Any,
    *,
    target_name: str | None = None,
    max_steps: int = MAX_LOCATE_STEPS,
    ensure_map_open: bool = True,
    close_on_finish: bool = False,
    enable_ocr: bool = False,
    settle_s: float = POST_PAN_SETTLE_S,
    zoom_max_after_found: bool = False,
) -> MapPlayerLocateSummary:
    """Open (if needed) and closed-loop pan the M-map until the player is located.

    Returns a ``MapPlayerLocateSummary`` describing the final detection, pan step
    count, elapsed time, and whether a map boundary was reached.
    """
    t0 = time.monotonic()
    max_steps = max(1, int(max_steps))
    ocr_reader = _make_runtime_ocr_reader(runtime) if (enable_ocr or bool(target_name)) else None
    hs = clamp_hs(horizontal_scale_of(runtime))

    if ensure_map_open:
        frame0 = runtime.capture()
        if not _bn._is_map_open(runtime, frame0):
            if not _bn.open_map(runtime):
                return MapPlayerLocateSummary(
                    succeeded=False,
                    final_state=MapPlayerLocateState.NOT_FOUND,
                    message="Failed to open M-map.",
                    detection=None,
                    pan_steps=0,
                    elapsed_seconds=round(time.monotonic() - t0, 2),
                    reached_boundary=False,
                    frame=frame0,
                )

    stalled: dict[str, bool] = {}
    stall_hits: dict[str, int] = {}
    last_dir: str | None = None
    not_found_step = 0
    pan_steps = 0
    reached_boundary = False
    last_frame: Frame | None = None
    last_result: MapPlayerLocateFrameResult | None = None
    zoomed_to_max = False
    zoom_step_start: int | None = None
    axis_reversals = 0
    best_zoomed_hit: tuple[float, Frame, MapPlayerLocateFrameResult] | None = None

    try:
        for step in range(max_steps + 6):
            if getattr(runtime, "stopped", False):
                return MapPlayerLocateSummary(
                    succeeded=False,
                    final_state=(
                        last_result.state if last_result is not None else MapPlayerLocateState.NOT_FOUND
                    ),
                    message="Task stopped by user.",
                    detection=last_result.primary if last_result is not None else None,
                    pan_steps=pan_steps,
                    elapsed_seconds=round(time.monotonic() - t0, 2),
                    reached_boundary=reached_boundary,
                    frame=last_frame,
                    zoomed_to_max=zoomed_to_max,
                )

            frame = runtime.capture()
            last_frame = frame
            hs = clamp_hs(horizontal_scale_of(runtime))
            result = locate_map_player(
                frame,
                target_name=target_name,
                ocr_reader=ocr_reader,
                horizontal_scale=hs,
            )
            last_result = result
            if zoomed_to_max and result.state == MapPlayerLocateState.IN_VIEW and result.primary is not None:
                fw_r, fh_r = float(max(1, result.frame_width)), float(max(1, result.frame_height))
                err_r = math.hypot(
                    result.primary.player_pos[0] / fw_r - TARGET_CENTER_X,
                    result.primary.player_pos[1] / fh_r - TARGET_CENTER_Y,
                )
                if best_zoomed_hit is None or err_r < best_zoomed_hit[0]:
                    best_zoomed_hit = (err_r, frame, result)

            if result.state == MapPlayerLocateState.NOT_FOUND:
                not_found_step += 1
            else:
                not_found_step = 0

            direction, hold_ms, reason = plan_pan_direction(
                result,
                stalled=stalled,
                last_dir=last_dir,
                not_found_step=max(0, not_found_step - 1),
                zoomed_max=zoomed_to_max,
            )
            if zoomed_to_max and direction is not None and last_dir is not None and direction == _OPPOSITE_DIR.get(last_dir):
                axis_reversals += 1
                if axis_reversals >= 2 and result.state == MapPlayerLocateState.IN_VIEW and result.primary is not None:
                    direction, hold_ms, reason = None, 0, "centered_damped"

            eff_limit = (zoom_step_start + 4) if zoom_step_start is not None else max_steps
            if direction is None or step >= eff_limit:
                succeeded = result.state == MapPlayerLocateState.IN_VIEW and result.primary is not None
                # 先在宽视野下找到并居中玩家，再放大至最大平面倍率做二次微调，彻底避开曲面畸变！
                if (
                    succeeded
                    and zoom_max_after_found
                    and not zoomed_to_max
                    and callable(getattr(runtime, "click", None))
                ):
                    zoomed_to_max = True
                    zoom_step_start = step + 1
                    axis_reversals = 0
                    stalled.clear()
                    stall_hits.clear()
                    last_dir = None
                    runtime.log("[map_player_locator] 已找到并居中角色，正在放大地图至最大倍率以消除球面曲面影响…")
                    z_fr = _zoom_map_to_max(runtime, clicks=8)
                    if z_fr is not None:
                        last_frame = z_fr
                    continue
                if not succeeded and zoomed_to_max and best_zoomed_hit is not None:
                    _, frame, result = best_zoomed_hit
                    succeeded = True
                    reason = "recovered_zoomed_in_view"
                if reason in ("boundary_stalled", "centered_blurred_boundary", "off_screen_boundary_stalled", "sweep_all_stalled"):
                    reached_boundary = True
                if succeeded and result.primary is not None:
                    norm_pos = to_normalized_1280x720(
                        result.primary.player_pos,
                        result.frame_width,
                        result.frame_height,
                    )
                    heading = (
                        f"{result.primary.orange_arrow.compass_heading_deg:.1f} deg"
                        if result.primary.orange_arrow is not None
                        else "unknown"
                    )
                    msg = (
                        f"Located player at 1280x720={norm_pos}, heading={heading}, "
                        f"reason={reason}, steps={pan_steps}."
                    )
                else:
                    msg = f"Player not centered (state={result.state.value}, reason={reason}, steps={pan_steps})."
                runtime.log(f"[map_player_locator] {msg}")
                return MapPlayerLocateSummary(
                    succeeded=succeeded,
                    final_state=result.state,
                    message=msg,
                    detection=result.primary,
                    pan_steps=pan_steps,
                    elapsed_seconds=round(time.monotonic() - t0, 2),
                    reached_boundary=reached_boundary,
                    frame=frame,
                    zoomed_to_max=zoomed_to_max,
                )

            key_label = _DIR_TO_KEY_NAME.get(direction, direction)
            runtime.log(
                f"[map_player_locator] step={step + 1}/{max_steps} state={result.state.value} "
                f"pan={direction}({key_label}) hold={hold_ms}ms reason={reason}"
            )
            _pan_map(runtime, direction, hold_ms, horizontal_scale=hs)
            pan_steps += 1
            last_dir = direction
            if settle_s > 0.0:
                runtime.sleep(settle_s)

            after_frame = runtime.capture()
            mad = _safe_map_mad(frame, after_frame)
            if mad < STALL_MAD_THRESHOLD:
                stall_hits[direction] = stall_hits.get(direction, 0) + 1
                if stall_hits[direction] >= 2 or hold_ms >= 180:
                    stalled[direction] = True
                    reached_boundary = True
                    runtime.log(
                        f"[map_player_locator] boundary stall on {direction} (MAD={mad:.2f})"
                    )
            else:
                stall_hits[direction] = 0
                stalled[direction] = False
                opp = _OPPOSITE_DIR.get(direction)
                if opp is not None:
                    stall_hits[opp] = 0
                    stalled[opp] = False

        # Defensive fallback (loop always returns above).
        final_det = last_result.primary if last_result is not None else None
        final_state = last_result.state if last_result is not None else MapPlayerLocateState.NOT_FOUND
        return MapPlayerLocateSummary(
            succeeded=final_state == MapPlayerLocateState.IN_VIEW and final_det is not None,
            final_state=final_state,
            message="Max locate steps reached.",
            detection=final_det,
            pan_steps=pan_steps,
            elapsed_seconds=round(time.monotonic() - t0, 2),
            reached_boundary=reached_boundary,
            frame=last_frame,
        )
    finally:
        if close_on_finish and not getattr(runtime, "stopped", False):
            try:
                cur = runtime.capture()
                if _bn._is_map_open(runtime, cur):
                    close_key: Any = "map" if hasattr(runtime, "game_keys") else _bn.VK_M
                    runtime.press_key(close_key, post_delay=0.3)
            except (TaskStopped, GameWindowClosed):
                raise
            except Exception:
                pass


__all__ = [
    "BLUR_TOL_X",
    "BLUR_TOL_Y",
    "CLEAR_TOL_X",
    "CLEAR_TOL_Y",
    "HUD_EXCLUDE_RECTS",
    "MAX_LOCATE_STEPS",
    "POST_PAN_SETTLE_S",
    "REF_HEIGHT",
    "SAFE_MAP_RECT",
    "STALL_MAD_THRESHOLD",
    "TARGET_CENTER_X",
    "TARGET_CENTER_Y",
    "MapOrangeArrowInfo",
    "MapPlayerDetection",
    "MapPlayerLocateFrameResult",
    "MapPlayerLocateState",
    "MapPlayerLocateSummary",
    "MapWhiteArrowInfo",
    "angle_to_cardinal8",
    "choose_pan_axis",
    "compass_heading_from_vec",
    "locate_map_player",
    "locate_player_on_map_closed_loop",
    "plan_pan_direction",
    "to_normalized_1280x720",
]
