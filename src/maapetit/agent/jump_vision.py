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


# Normalized 1280x720 ROI covering the right-side yellow circular `[␣]` jump prompt.
JUMP_PROMPT_ROI = (1170, 420, 100, 110)


def has_jump_prompt(
    frame: Frame, *, vertical_scale: float = 1.0, horizontal_scale: float = 1.0,
) -> bool:
    """Detect right-side bright yellow circular `[␣]` obstacle-jump prompt."""
    roi = scale_bottom_anchored_roi(JUMP_PROMPT_ROI, vertical_scale)
    rx, ry, rw, rh = hud_roi(roi, horizontal_scale)
    if frame.ndim != 3 or frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
        return False
    hsv = cv2.cvtColor(frame[ry : ry + rh, rx : rx + rw], cv2.COLOR_BGR2HSV)
    yel = (hsv[:, :, 0] >= 18) & (hsv[:, :, 0] <= 32) & (hsv[:, :, 1] >= 130) & (hsv[:, :, 2] >= 170)
    ratio = float(np.mean(yel))
    return 0.15 <= ratio <= 0.72
