"""OpenCV 3D tree-trunk, weed/wildflower & hybrid-garden safety vision for 《星布谷地》.

Designed for 1280x720 normalized frames (compatible with HDR WGC tonemapped BGR8):
1. `detect_tree_trunks`: Finds vertical tree trunks & bamboo stalks on the ground plane
   while masking HUD corners, ocean/river water, and the central player character sprite.
2. `estimate_target_world_xy`: Projects a detected screen ground point `(cx, bottom_y)`
   into global `M`-map coordinates relative to `(pose.x, pose.y, pose.heading_deg)` so
   already-chopped trees today are filtered before walking up to them.
3. `has_colorful_flower_at_feet`: Protects wildflowers & hybrid flowerbeds when
   `pull_wildflowers=False` by checking for high-chroma petal clusters around the
   character's feet before pressing `[F] 拾取`.
4. `RARE_HYBRID_FLOWER_KEYWORDS`: Built-in OCR blacklist covering Tier-2 & Tier-3 bred
   hybrid flower varieties so rare crossbred flowers are never pulled accidentally.
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Iterable

import cv2
import numpy as np

from maapetit.agent.island_map import Pose2D

# Central player sprite exclusion box in 1280x720 oblique top-down view.
PLAYER_BODY_BOX = (566, 245, 148, 290)  # (x, y, w, h)
FEET_FLORA_ROI = (575, 395, 130, 115)
TRUNK_SCAN_ROI = (180, 110, 920, 445)

RARE_HYBRID_FLOWER_KEYWORDS: tuple[str, ...] = (
    "紫霞",
    "黑绒",
    "黑丝绒",
    "炽橙",
    "奶黄",
    "淡粉",
    "樱红",
    "粉嫩樱红",
    "灿黄",
    "奶桃",
    "瑰茶",
    "炽霞",
    "绯红",
    "雀黄",
    "青夏",
    "霜蓝",
    "香槟",
    "堇紫",
    "天空蓝",
    "皇家紫",
    "暮光梅",
)


@dataclass(frozen=True)
class TreeCandidate:
    cx: float
    bottom_y: float
    box: tuple[int, int, int, int]  # (x, y, w, h) in 1280x720
    area: int
    kind: str  # "trunk" | "bamboo"

    @property
    def screen_dist_score(self) -> float:
        """Lower is closer & better aligned with screen center `(640, 465)`."""
        return math.hypot((self.cx - 640.0) * 0.85, max(0.0, 475.0 - self.bottom_y))


def _normalize_1280(frame: np.ndarray) -> np.ndarray:
    if frame.shape[:2] == (720, 1280):
        return frame
    return cv2.resize(frame, (1280, 720), interpolation=cv2.INTER_AREA)


def detect_tree_trunks(frame: np.ndarray | None) -> list[TreeCandidate]:
    """Detect upright tree trunks (and bamboo clusters) in `1280x720` field view."""
    if frame is None or getattr(frame, "ndim", 0) != 3 or frame.shape[2] < 3:
        return []
    img = _normalize_1280(frame)
    rx, ry, rw, rh = TRUNK_SCAN_ROI
    crop = img[ry : ry + rh, rx : rx + rw]

    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    hh, ss, vv = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]
    b_ch = crop[:, :, 0].astype(np.int16)
    g_ch = crop[:, :, 1].astype(np.int16)
    r_ch = crop[:, :, 2].astype(np.int16)

    # Warm woody brown / dark bark mask (covers pine, fruit trees, dragon-blood, ginkgo on grass & snow).
    brown_bark = (
        (hh >= 5)
        & (hh <= 26)
        & (ss >= 32)
        & (ss <= 195)
        & (vv >= 30)
        & (vv <= 150)
        & (r_ch >= b_ch + 8)
        & (r_ch + 6 >= g_ch)
    )

    # Mask out player sprite center so dark outfits/hats are never mistaken for tree bark!
    px, py, pw, ph = PLAYER_BODY_BOX
    lx0 = max(0, px - rx)
    ly0 = max(0, py - ry)
    lx1 = min(rw, px + pw - rx)
    ly1 = min(rh, py + ph - ry)
    if lx1 > lx0 and ly1 > ly0:
        brown_bark[ly0:ly1, lx0:lx1] = False

    # Emphasize vertical trunk continuity while removing thin horizontal cliff-dirt ledges!
    # Notice: 1-tier cliff dirt walls are wide & horizontal (`w >> h`), whereas tree trunks are upright (`h >= 0.85*w`)
    # and sit beneath a green/white foliage canopy!
    k_vert = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 9))
    bark_u8 = cv2.morphologyEx(brown_bark.astype(np.uint8) * 255, cv2.MORPH_OPEN, k_vert)
    bark_u8 = cv2.morphologyEx(bark_u8, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (5, 11)))

    n_cc, _, stats, _ = cv2.connectedComponentsWithStats(bark_u8, connectivity=8)
    candidates: list[TreeCandidate] = []
    for idx in range(1, n_cc):
        x, y, bw, bh, area = (int(stats[idx, k]) for k in range(5))
        if area < 340 or bh < 38 or bw < 14 or bw > 115:
            continue
        aspect = float(bh) / float(max(1, bw))
        if aspect < 0.82:
            # Reject horizontal cliff-edge dirt walls!
            continue

        gx = rx + x
        gy = ry + y
        bottom_y = float(gy + bh)
        cx = float(gx + bw * 0.5)
        if bottom_y < 185.0 or bottom_y > 548.0:
            continue

        # Canopy check above the trunk (`gy - 75 .. gy + 12`): real trees have evergreen/leaf/snow canopy
        # with distinct texture or foliage hue above the trunk top, unlike bare cliff soil Pillars.
        cy0 = max(0, gy - 75)
        cy1 = min(720, gy + 14)
        cx0 = max(0, int(cx - max(36, bw * 1.1)))
        cx1 = min(1280, int(cx + max(36, bw * 1.1)))
        canopy = img[cy0:cy1, cx0:cx1]
        if canopy.size > 0:
            chsv = cv2.cvtColor(canopy, cv2.COLOR_BGR2HSV)
            foliage_green = (chsv[:, :, 0] >= 30) & (chsv[:, :, 0] <= 95) & (chsv[:, :, 1] >= 28) & (chsv[:, :, 2] >= 35)
            autumn_gold_pink = ((chsv[:, :, 0] <= 28) | (chsv[:, :, 0] >= 145)) & (chsv[:, :, 1] >= 55) & (chsv[:, :, 2] >= 115)
            snow_crown = (chsv[:, :, 1] <= 48) & (chsv[:, :, 2] >= 185) & (float(np.std(chsv[:, :, 2])) >= 11.0)
            canopy_score = float(np.mean(foliage_green | autumn_gold_pink)) + (0.25 if np.mean(snow_crown) >= 0.22 else 0.0)
            if canopy_score < 0.14:
                continue

        candidates.append(
            TreeCandidate(
                cx=round(cx, 1),
                bottom_y=round(bottom_y, 1),
                box=(gx, gy, bw, bh),
                area=area,
                kind="trunk",
            )
        )

    candidates.sort(key=lambda c: c.screen_dist_score)
    return candidates


def estimate_target_world_xy(
    pose: Pose2D,
    screen_cx: float,
    screen_bottom_y: float,
    *,
    walk_speed_map_px_s: float = 12.0,
) -> tuple[float, float]:
    """Project a ground-plane point `(screen_cx, screen_bottom_y)` into `M`-map coordinates.

    Character feet sit near `(640, 470)` in `1280x720`. Points higher up (`bottom_y < 470`)
    lie ahead along `pose.heading_deg`, while `screen_cx - 640` shifts laterally perpendicular
    to `pose.heading_deg`.
    """
    scale = max(6.0, float(walk_speed_map_px_s)) / 12.0
    forward_screen_px = max(4.0, 472.0 - float(screen_bottom_y))
    lateral_screen_px = float(screen_cx) - 640.0
    # Perspective compression: upper-mid screen pixels cover slightly more ground per pixel.
    forward_map_px = (forward_screen_px * 0.115 + (forward_screen_px ** 1.15) * 0.015) * scale
    lateral_map_px = lateral_screen_px * 0.085 * scale

    rad = math.radians(float(pose.heading_deg))
    fwd_x, fwd_y = math.sin(rad), -math.cos(rad)
    right_x, right_y = math.cos(rad), math.sin(rad)

    wx = float(pose.x) + forward_map_px * fwd_x + lateral_map_px * right_x
    wy = float(pose.y) + forward_map_px * fwd_y + lateral_map_px * right_y
    return (round(wx, 1), round(wy, 1))


def has_colorful_flower_at_feet(frame: np.ndarray | None) -> bool:
    """Return True if vivid flower petals are visible right around the player's feet.

    Used when `pull_wildflowers=False` (weeding-only mode) so `[F] 拾取` skips wildflowers
    and planted garden flowers while still picking green/brown weeds, wood, and twigs.
    """
    if frame is None or getattr(frame, "ndim", 0) != 3 or frame.shape[2] < 3:
        return False
    img = _normalize_1280(frame)
    x, y, w, h = FEET_FLORA_ROI
    patch = img[y : y + h, x : x + w]
    if patch.size == 0:
        return False
    hsv = cv2.cvtColor(patch, cv2.COLOR_BGR2HSV)
    hh, ss, vv = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]

    # Vivid petal hues (reds, pinks, purples, bright yellows/oranges, vivid blues), excluding grass green (H 34..86)
    # and dull woody brown (low V / medium S).
    vivid_red_pink_purple = ((hh <= 10) | (hh >= 128)) & (ss >= 95) & (vv >= 135)
    vivid_petal_yellow_orange = (hh >= 14) & (hh <= 31) & (ss >= 135) & (vv >= 175)
    vivid_blue_petal = (hh >= 98) & (hh <= 126) & (ss >= 125) & (vv >= 155)
    petals = vivid_red_pink_purple | vivid_petal_yellow_orange | vivid_blue_petal
    return float(np.mean(petals)) >= 0.032


def contains_rare_flower_keyword(text: str, extra_blacklist: Iterable[str] = ()) -> bool:
    norm = "".join(str(text or "").split())
    if not norm:
        return False
    if any(kw in norm for kw in RARE_HYBRID_FLOWER_KEYWORDS):
        return True
    return any(kw.strip() and kw.strip() in norm for kw in extra_blacklist)


def detect_swing_drop_activity(pre_frame: np.ndarray | None, post_frame: np.ndarray | None) -> float:
    """Measure transient canopy/trunk shake + falling drop motion around the tree in front of player."""
    if pre_frame is None or post_frame is None or pre_frame.shape != post_frame.shape or pre_frame.ndim != 3:
        return 0.0
    a = _normalize_1280(pre_frame)
    b = _normalize_1280(post_frame)
    # ROI around front tree & ground drop zone (excluding central player sprite axe swing!).
    roi_a = cv2.cvtColor(a[130:520, 380:900], cv2.COLOR_BGR2GRAY)
    roi_b = cv2.cvtColor(b[130:520, 380:900], cv2.COLOR_BGR2GRAY)
    diff = cv2.absdiff(roi_a, roi_b).astype(np.float32)
    # Mask central axe-swing silhouette (x=555..725 -> local 175..345, y=245..500 -> local 115..370)
    diff[115:370, 175:345] = 0.0
    return float(np.mean(diff >= 16.0))
