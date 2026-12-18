"""Shared OpenCV jump-prompt detector for 《星布谷地》(Petit Planet).

Kept in a registration-free module so both 3D beacon navigation
(`navigation/beacon_nav.py`) and resident assist (`daily/exploration.py`)
share the exact same detection logic without re-running `@agent_action`.
"""
from __future__ import annotations

import cv2
import numpy as np

from maapetit.agent.img_types import Frame
from maapetit.agent.game_view import hud_roi, scale_bottom_anchored_roi


# Normalized 1280x720 ROI around the right-side yellow circular `[␣]` jump prompt.
# Keep a margin around the prompt so component checks can reject scene colors touching
# the search area's edges.
JUMP_PROMPT_ROI = (1140, 390, 140, 170)

# Compact prompts (the small hint disc) are accepted on shape alone. Real captures of the
# current, larger button are an ~83x77 disc whose bottom is bitten by the space keycap, so
# anything outside the compact bounds must also show the light glyph inside the disc.
_COMPACT_MAX_SPAN = 72
_COMPACT_MAX_AREA = 3300
_COMPACT_MIN_CIRCULARITY = 0.70
_COMPACT_FILL_RANGE = (0.62, 0.86)
_COMPACT_MIN_ENCLOSING_RATIO = 0.85
_LARGE_MAX_SPAN = 104
_LARGE_MAX_AREA = 7800


def _has_glyph_cue(hsv: Frame, contour: Frame) -> bool:
    """Whether a light, low-saturation glyph sits enclosed in the middle of the disc.

    Every quantity is a ratio against the contour's own bounding box or area, so the
    check is unchanged by independent horizontal/vertical squeezing of the frame. Plain
    yellow objects, thin specular highlights and scenery speckles do not match.
    """
    x, y, width, height = cv2.boundingRect(contour)
    mask = np.zeros(hsv.shape[:2], dtype=np.uint8)
    cv2.drawContours(mask, [contour], -1, (1,), thickness=-1)
    rows, cols = np.ogrid[: hsv.shape[0], : hsv.shape[1]]
    # Only the central core of the disc counts: rim reflections and the space keycap
    # outline at the bottom of the button are light too, but are not the glyph.
    core = mask.astype(bool) & (
        ((cols + 0.5 - (x + width / 2)) / (0.31 * width)) ** 2
        + ((rows + 0.5 - (y + height / 2)) / (0.31 * height)) ** 2
        <= 1.0
    )
    core_count = int(core.sum())
    if core_count <= 0:
        return False
    light = core & (hsv[:, :, 1] <= 70) & (hsv[:, :, 2] >= 190)
    if not 0.12 <= int(light.sum()) / core_count <= 0.50:
        return False
    ys, xs = np.nonzero(light)
    left = (xs.min() - x) / width
    right = (xs.max() + 1 - x) / width
    top = (ys.min() - y) / height
    bottom = (ys.max() + 1 - y) / height
    # Glyph-sized (not a dot or a scatter of speckles) and centred in the disc.
    if not 0.18 <= right - left <= 0.62 or not 0.20 <= bottom - top <= 0.62:
        return False
    return bool(0.35 <= (left + right) / 2 <= 0.65 and 0.35 <= (top + bottom) / 2 <= 0.70)


def has_jump_prompt(
    frame: Frame, *, vertical_scale: float = 1.0, horizontal_scale: float = 1.0,
) -> bool:
    """Detect right-side bright yellow circular `[␣]` obstacle-jump prompt."""
    roi = scale_bottom_anchored_roi(JUMP_PROMPT_ROI, vertical_scale)
    rx, ry, rw, rh = hud_roi(roi, horizontal_scale)
    if frame.ndim != 3 or frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
        return False
    hsv = cv2.cvtColor(frame[ry : ry + rh, rx : rx + rw], cv2.COLOR_BGR2HSV)
    yellow = ((hsv[:, :, 0] >= 18) & (hsv[:, :, 0] <= 32)
              & (hsv[:, :, 1] >= 130) & (hsv[:, :, 2] >= 170)).astype(np.uint8)
    # Fill small holes from the keycap glyph and antialiasing, then look for the
    # compact yellow disk itself instead of treating any yellow-rich ROI as a prompt.
    kernel_w = max(3, round(5 * max(0.1, horizontal_scale)))
    kernel_h = max(3, round(5 * max(0.1, vertical_scale)))
    yellow = cv2.morphologyEx(
        yellow, cv2.MORPH_CLOSE, np.ones((kernel_h, kernel_w), dtype=np.uint8), iterations=1,
    )
    contours, _ = cv2.findContours(yellow, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    scale_x = max(0.1, horizontal_scale)
    scale_y = max(0.1, vertical_scale)
    inverse_scale = np.array([[[1.0 / scale_x, 1.0 / scale_y]]], dtype=np.float32)
    canonical_rw = rw / scale_x
    canonical_rh = rh / scale_y
    for contour in contours:
        # Measure area, perimeter, bounds and hull in the same reference-sized
        # coordinates so the physical prompt keeps its size and circularity under
        # independent horizontal/vertical squeezing. Mixing raw and reference
        # coordinates makes the perimeter shrink and inflates circularity.
        canonical = contour.astype(np.float32) * inverse_scale
        area = cv2.contourArea(canonical)
        if not 900 <= area <= _LARGE_MAX_AREA:
            continue
        raw_x, raw_y, raw_width, raw_height = cv2.boundingRect(contour)
        x, y = raw_x / scale_x, raw_y / scale_y
        width, height = raw_width / scale_x, raw_height / scale_y
        if (
            x < 6 or y < 6
            or x + width > canonical_rw - 6
            or y + height > canonical_rh - 6
        ):
            continue
        center_x = x + width / 2
        center_y = y + height / 2
        if (
            not 0.20 * canonical_rw <= center_x <= 0.80 * canonical_rw
            or not 0.30 * canonical_rh <= center_y <= 0.85 * canonical_rh
        ):
            continue
        if not 34 <= width <= _LARGE_MAX_SPAN or not 34 <= height <= _LARGE_MAX_SPAN:
            continue
        if min(width, height) / max(width, height) < 0.72:
            continue
        perimeter = cv2.arcLength(canonical, True)
        circularity = 4.0 * np.pi * area / (perimeter * perimeter) if perimeter else 0.0
        fill = area / (width * height)
        if (
            area <= _COMPACT_MAX_AREA
            and width <= _COMPACT_MAX_SPAN
            and height <= _COMPACT_MAX_SPAN
        ):
            # Shape alone must say "disc": a disc fills ~0.785 of its bounding box and
            # ~0.95+ of its minimum enclosing circle, while squares (fill ~0.95, circle
            # ratio 0.64), diamonds (fill 0.5, ratio 0.64), pluses and dense flower
            # patches (ratio ~0.67) all miss at least one of these.
            (_, _), enclosing_radius = cv2.minEnclosingCircle(canonical)
            enclosing_ratio = (
                area / (np.pi * enclosing_radius * enclosing_radius) if enclosing_radius else 0.0
            )
            if (
                circularity >= _COMPACT_MIN_CIRCULARITY
                and _COMPACT_FILL_RANGE[0] <= fill <= _COMPACT_FILL_RANGE[1]
                and enclosing_ratio >= _COMPACT_MIN_ENCLOSING_RATIO
            ):
                return True
            continue
        # Larger disc (the current button): require a clean, round, solid body and the
        # glyph inside it, so big yellow scenery, rectangles and plain balls stay out.
        hull_area = cv2.contourArea(cv2.convexHull(canonical))
        solidity = area / hull_area if hull_area else 0.0
        if (
            min(width, height) / max(width, height) >= 0.80
            and circularity >= 0.68
            and 0.62 <= fill <= 0.86
            and solidity >= 0.85
            and _has_glyph_cue(hsv, contour)
        ):
            return True
    return False
