"""Shared OpenCV cooking vision helpers for 《星布谷地》(Petit Planet).

Kept in a registration-free module so resident assist (`daily/exploration.py`),
standalone auto-cooking (`action/cooking.py`), and offline unit tests can
import it cleanly without re-running `@agent_action`.

Detects:
1. Cooking cutscene skip prompt (`[Esc] 跳过 ⏭`) in the top-right corner:
   matches both the opaque `[Esc]` keycap badge and the `⏭` skip icon at
   consistent horizontal alignment, remaining invariant to sky/wall lighting.
2. Item-obtained result screen (`获得物品` + `点击屏幕继续`):
   matches both the bottom-center `点击屏幕继续` prompt and the top-center
   golden `获得物品` banner (tolerating moving sparkle particles over any
   single character and translucent backdrop brightness shifts).
3. Cooking main-screen controls & fail-closed quality guards for auto-cooking:
   - Bottom-right `开始烹饪` button presence and active yellow state.
   - Quantity bar `+` button presence & enabled state (anchored relative to `开始烹饪`).
   - Dynamic right-column circular ingredient slot discovery & outer-ring
     rarity classification (`normal` grey / `blue` / `purple` / `gold`, fail-closed)
     evaluated against the user-selected quality cap (`blue`, `purple`, `gold`).
   - High-quality ingredient confirmation modal (`本次烹饪会使用高品质的食材，是否确认？`)
     with exact `取消` and `开始烹饪` button localization (auto-cancel under `blue`,
     auto-confirm under `purple`/`gold`).
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import overload

import cv2
import numpy as np

from maapetit.agent.game_view import hud_roi, hud_x, panel_roi, panel_x, scale_vertical_roi
from maapetit.agent.img_types import Frame, MaskBool
from maapetit.agent.daily.runtime import RESOURCE
from maapetit.agent.vision import anisotropic_scale


# Normalized 1280x720 ROIs with generous margins around calibrated UI positions.
SKIP_ROI = (1080, 10, 195, 75)
REWARD_TITLE_ROI = (545, 130, 195, 85)
REWARD_CONTINUE_ROI = (530, 620, 220, 80)

# Auto-cooking main screen & high-quality warning modal ROIs (1280x720).
COOK_START_BTN_ROI = (1030, 632, 230, 72)
HQ_TITLE_ROI = (410, 118, 460, 62)
HQ_CANCEL_ROI = (400, 548, 260, 78)
HQ_CANCEL_FALLBACK = (531, 588)
HQ_CONFIRM_FALLBACK = (753, 588)
HQ_CONFIRM_BUTTON_DX = 224

COOK_MAX_QUALITY_ALLOWED: dict[str, frozenset[str]] = {
    "white": frozenset(("normal",)),
    "blue": frozenset(("normal", "blue")),
    "purple": frozenset(("normal", "blue", "purple")),
    "gold": frozenset(("normal", "blue", "purple", "gold")),
}
DEFAULT_COOK_MAX_QUALITY = "blue"


def normalize_cook_max_quality(value: object) -> str:
    """Normalize user-selected auto-cook ingredient quality cap, defaulting fail-closed to `blue`."""
    text = str(value or "").strip().lower()
    if text in COOK_MAX_QUALITY_ALLOWED:
        return text
    return DEFAULT_COOK_MAX_QUALITY
# Neutral empty-floor point on the 1280x720 cooking screen (between recipe grid x<=421 and
# quantity slider x>=650, below dish card y<=468, and below HQ modal buttons y<=613).
# Advances Stage 2 showcase & Stage 3 `点击屏幕继续` without ever risking closing the
# cooking menu the way a stray Esc press during fade-back does.
SAFE_CONTINUE_CLICK = (590, 660)

# Right-column ingredient slot scan bounds & solid UI rarity swatches (BGR).
SLOT_CENTER_X_CANDIDATES = (1206, 1204, 1208)
SLOT_SCAN_Y_MIN = 170
SLOT_SCAN_Y_MAX = 560
SLOT_PATCH_RADIUS = 36
SLOT_NMS_MIN_DY = 70
SLOT_RIM_MIN_RATIO = 0.62
SLOT_RIM_MIN_CONTRAST = 24.0

SLOT_SWATCH_NORMAL_BGR = np.array((198.0, 203.0, 203.0), dtype=np.float32)
SLOT_SWATCH_BLUE_BGR = np.array((187.0, 181.0, 132.0), dtype=np.float32)
SLOT_SWATCH_PURPLE_BGR = np.array((165.0, 133.0, 159.0), dtype=np.float32)
SLOT_SWATCH_GOLD_BGR = np.array((60.0, 166.0, 207.0), dtype=np.float32)

SLOT_NORMAL_MIN_RATIO = 0.45
SLOT_RARE_BLOCK_RATIO = 0.20
SLOT_RARE_CONTAMINATION_MAX = 0.08

COOK_START_CC_THRESHOLD = 0.72
COOK_START_YELLOW_MIN_RATIO = 0.45
COOK_START_YELLOW_MIN_SAT = 75
COOK_START_DIMMED_MIN_SAT = 65
COOK_START_DIMMED_MIN_VAL = 45
COOK_START_BRIGHT_MIN_VAL = 190
COOK_EXPLORE_CC_THRESHOLD = 0.72
HQ_TITLE_CC_THRESHOLD = 0.72
HQ_CANCEL_CC_THRESHOLD = 0.72
HQ_STRUCTURAL_TITLE_CC = 0.58
HQ_STRUCTURAL_CANCEL_CC = 0.65

# Quantity `+` circular button anchored immediately left of `开始烹饪` (1280x720 normalized).
# Active state renders a bright cream-white circle (~35x35 in 16:9, ~35x32 in 16:10) with a
# dark `+` cross at its center; disabled/MAX state drops the circle to dark grey (V~61).
QUANTITY_PLUS_ROI_LEFT_OFFSET = 96
QUANTITY_PLUS_ROI_RIGHT_OFFSET = 36
QUANTITY_PLUS_ROI_HALF_H = 26
QUANTITY_PLUS_EXPECTED_DX = 66
QUANTITY_PLUS_EXPECTED_DY = 1
QUANTITY_PLUS_WHITE_MAX_SAT = 70
QUANTITY_PLUS_WHITE_MIN_VAL = 180
QUANTITY_PLUS_MIN_W = 22
QUANTITY_PLUS_MAX_W = 46
QUANTITY_PLUS_MIN_H = 20
QUANTITY_PLUS_MAX_H = 46
QUANTITY_PLUS_MIN_AREA = 240
QUANTITY_PLUS_MIN_FILL = 0.40
QUANTITY_PLUS_MAX_FILL = 0.85
QUANTITY_PLUS_PATCH_RADIUS = 12
QUANTITY_PLUS_DIAG_MIN_VAL = 180.0
QUANTITY_PLUS_CROSS_MAX_VAL = 175.0
QUANTITY_PLUS_CONTRAST_MIN = 45.0

# Quantity slider orange circular knob anchored left of the `+` button (1280x720 normalized).
# Vertical ROI half-height (+/-19 px) strictly stays inside the dark slider capsule below the
# floating quantity number bubble (~30 px above the knob), while a 23 px vertical morphological
# opening removes orange track fill bars (~19 px in 16:10, up to ~21 px in 16:9) when
# quantity > 1 so the circular knob core stays isolated at its exact center.
QUANTITY_SLIDER_ROI_LEFT_OFFSET = 225
QUANTITY_SLIDER_ROI_RIGHT_OFFSET = 24
QUANTITY_SLIDER_ROI_HALF_H = 19
QUANTITY_SLIDER_END_OFFSET = 32
QUANTITY_SLIDER_ORANGE_H_MIN = 12
QUANTITY_SLIDER_ORANGE_H_MAX = 34
QUANTITY_SLIDER_ORANGE_S_MIN = 100
QUANTITY_SLIDER_ORANGE_V_MIN = 170
QUANTITY_SLIDER_OPEN_H = 23
QUANTITY_SLIDER_MIN_W = 12
QUANTITY_SLIDER_MAX_W = 44
QUANTITY_SLIDER_MIN_H = 23
QUANTITY_SLIDER_MAX_H = 38
QUANTITY_SLIDER_MIN_AREA = 220
QUANTITY_SLIDER_MIN_FILL = 0.55
QUANTITY_SLIDER_MAX_DY = 6

_SLIDER_OPEN_KERNEL = np.ones((QUANTITY_SLIDER_OPEN_H, 1), dtype=np.uint8)

_PLUS_GRID_Y, _PLUS_GRID_X = np.ogrid[
    -QUANTITY_PLUS_PATCH_RADIUS : QUANTITY_PLUS_PATCH_RADIUS + 1,
    -QUANTITY_PLUS_PATCH_RADIUS : QUANTITY_PLUS_PATCH_RADIUS + 1,
]
_PLUS_DIST = np.hypot(_PLUS_GRID_X, _PLUS_GRID_Y)
_PLUS_CROSS_MASK = (
    ((np.abs(_PLUS_GRID_X) <= 2) & (np.abs(_PLUS_GRID_Y) <= 6))
    | ((np.abs(_PLUS_GRID_Y) <= 2) & (np.abs(_PLUS_GRID_X) <= 6))
)
_PLUS_DIAG_MASK = (
    (_PLUS_DIST >= 6.0)
    & (_PLUS_DIST <= 11.0)
    & (np.abs(_PLUS_GRID_X) >= 4)
    & (np.abs(_PLUS_GRID_Y) >= 4)
)

# Left-arc annulus masks (excluding the top-right swap icon and bottom-right count badge),
# cached per (horizontal_scale, vertical_scale) squeeze.
_SLOT_MASK_CACHE: dict[tuple[float, float], tuple[int, int, MaskBool, MaskBool]] = {}


def _slot_masks(
    horizontal_scale: float,
    vertical_scale: float = 1.0,
) -> tuple[int, int, MaskBool, MaskBool]:
    """Return slot patch half-extents plus rim/background masks for the current squeeze.

    The ingredient column is edge-anchored, so on ultrawide its circular slots become
    horizontal ellipses (`horizontal_scale < 1`) and on 16:10 fullscreen they become
    vertical ellipses (`vertical_scale < 1`) in the normalized 1280x720 frame. The masks
    are evaluated in reference-pixel space so the original rim/background thresholds
    remain valid across 16:9, 16:10, and 21:9.
    """
    sx = min(1.0, max(0.4, float(horizontal_scale)))
    sy = min(1.0, max(0.5, float(vertical_scale)))
    key = (sx, sy)
    cached = _SLOT_MASK_CACHE.get(key)
    if cached is not None:
        return cached
    half_width = SLOT_PATCH_RADIUS if sx >= 0.999 else max(1, int(np.ceil(35.0 * sx)))
    half_height = SLOT_PATCH_RADIUS if sy >= 0.999 else max(1, int(np.ceil(35.0 * sy)))
    gy, gx = np.ogrid[
        -half_height : half_height + 1,
        -half_width : half_width + 1,
    ]
    ref_x = gx if sx >= 0.999 else gx / sx
    ref_y = gy if sy >= 0.999 else gy / sy
    dist = np.hypot(ref_x, ref_y)
    ang = np.degrees(np.arctan2(ref_y, ref_x))
    left_arc = (ang >= 100.0) | (ang <= -90.0)
    rim = (dist >= 32.0) & (dist <= 35.0) & left_arc
    bg = (dist >= 24.0) & (dist <= 29.0) & left_arc
    cached = (half_width, half_height, rim, bg)
    _SLOT_MASK_CACHE[key] = cached
    return cached


# Thresholds calibrated with >0.32 separation margin against 1,300+ historical non-cooking frames.
SKIP_ESC_CC_THRESHOLD = 0.78
SKIP_ESC_SQ_THRESHOLD = 0.80
SKIP_ICON_CC_THRESHOLD = 0.76
SKIP_ICON_CONTRAST_MIN = 40.0
SKIP_DX_MIN = 70
SKIP_DX_MAX = 122
SKIP_DY_MAX = 5

REWARD_CONTINUE_CC_THRESHOLD = 0.72
REWARD_TITLE_CC_THRESHOLD = 0.72
REWARD_TITLE_CHAR_CC_THRESHOLD = 0.80
REWARD_TITLE_GOLD_MIN_RATIO = 0.08


@dataclass(frozen=True)
class CookingHit:
    kind: str  # "skip" | "reward" | "explore_menu"
    click_point: tuple[int, int]
    primary_score: float
    secondary_score: float


@dataclass(frozen=True)
class CookingStepDecision:
    action: str  # "none" | "esc"
    kind: str  # "idle" | "skip" | "stage2" | "reward" | "reward_fade" | "reward_closing" | "done"
    cooldown: float = 0.0
    primary_score: float = 0.0
    secondary_score: float = 0.0


@dataclass(frozen=True)
class CookStartButton:
    click_point: tuple[int, int]
    box: tuple[int, int, int, int]
    score: float
    yellow_ratio: float
    enabled: bool
    kind: str = "start"  # "start" | "start_hq" | "insufficient"
    dimmed_yellow_ratio: float = 0.0

    @property
    def dimmed(self) -> bool:
        """True when an active yellow `开始烹饪` button is temporarily darkened by a modal scrim or fade."""
        return (
            self.kind != "insufficient"
            and not self.enabled
            and (self.yellow_ratio + self.dimmed_yellow_ratio) >= COOK_START_YELLOW_MIN_RATIO
        )


@dataclass(frozen=True)
class QuantityPlusButton:
    click_point: tuple[int, int]
    box: tuple[int, int, int, int]
    contrast: float


@dataclass(frozen=True)
class QuantitySliderKnob:
    center: tuple[int, int]
    box: tuple[int, int, int, int]
    drag_end: tuple[int, int]


@dataclass(frozen=True)
class IngredientSlotInspection:
    center: tuple[int, int]
    rarity: str  # "normal" | "blue" | "purple" | "gold" | "unknown"


@dataclass(frozen=True)
class SlotSafetyReport:
    slots: tuple[IngredientSlotInspection, ...]
    allowed: bool
    blocked_reason: str  # "" | "no_slots" | "purple_slot" | "gold_slot" | "unknown_slot"
    max_quality: str = DEFAULT_COOK_MAX_QUALITY


@dataclass(frozen=True)
class HighQualityWarningHit:
    cancel_point: tuple[int, int]
    confirm_point: tuple[int, int]
    title_score: float
    cancel_score: float
    structural_match: bool


@dataclass(frozen=True)
class _SkipTemplates:
    esc_bgr: Frame
    esc_mask3: Frame
    icon_gray: Frame
    icon_alpha: Frame
    icon_fill_mask: MaskBool | None
    icon_outline_mask: MaskBool | None


@dataclass(frozen=True)
class _RewardTitleTemplates:
    title_gray: Frame
    char_slices: tuple[tuple[int, Frame], ...]


class CookingVision:
    """Fast (<1ms) background-invariant detector for cooking screens & safety guards."""

    def __init__(
        self,
        image_root: Path = RESOURCE / "image" / "exploration",
        *,
        horizontal_scale_fn: Callable[[], float] | None = None,
        vertical_scale_fn: Callable[[], float] | None = None,
    ):
        self._image_root = image_root
        self._horizontal_scale_fn = horizontal_scale_fn
        self._vertical_scale_fn = vertical_scale_fn
        self._scaled_cache: dict[tuple[int, float, float], Frame] = {}
        self._mask_cache: dict[tuple[int, float, float], Frame] = {}
        self._title_cache: dict[tuple[float, float], _RewardTitleTemplates] = {}
        self._skip_cache: dict[tuple[float, float], _SkipTemplates] = {}
        self._skip: _SkipTemplates | None = None
        self._reward_title: _RewardTitleTemplates | None = None
        self._continue_gray: Frame | None = None
        self._start_btn_gray: Frame | None = None
        self._start_btn_hq_gray: Frame | None = None
        self._insufficient_btn_gray: Frame | None = None
        self._explore_btn_gray: Frame | None = None
        self._hq_title_gray: Frame | None = None
        self._hq_cancel_gray: Frame | None = None
        self._load_templates()

    def horizontal_scale(self) -> float:
        """Ultrawide horizontal squeeze of the frames this detector is fed."""
        if self._horizontal_scale_fn is None:
            return 1.0
        try:
            return min(1.0, max(0.4, float(self._horizontal_scale_fn())))
        except Exception:
            return 1.0

    def vertical_scale(self) -> float:
        """16:10 vertical squeeze of the frames this detector is fed."""
        if self._vertical_scale_fn is None:
            return 1.0
        try:
            return min(1.0, max(0.5, float(self._vertical_scale_fn())))
        except Exception:
            return 1.0

    @overload
    def _scaled(self, template: Frame) -> Frame: ...

    @overload
    def _scaled(self, template: None) -> None: ...

    def _scaled(self, template: Frame | None) -> Frame | None:
        """Resize a template by the current horizontal/vertical squeeze (cached per scale pair)."""
        if template is None:
            return None
        sx = self.horizontal_scale()
        sy = self.vertical_scale()
        if sx >= 0.999 and sy >= 0.999:
            return template
        key = (id(template), sx, sy)
        cached = self._scaled_cache.get(key)
        if cached is None:
            cached = anisotropic_scale(template, scale_x=sx, scale_y=sy)
            self._scaled_cache[key] = cached
        return cached

    @overload
    def _scaled_mask(self, mask: Frame) -> Frame: ...

    @overload
    def _scaled_mask(self, mask: None) -> None: ...

    def _scaled_mask(self, mask: Frame | None) -> Frame | None:
        """Resize a binary 0/255 mask in lockstep with its template.

        `cv2.matchTemplate(..., mask=...)` requires the mask and template to have exactly
        the same size. Nearest-neighbour keeps the mask binary instead of producing the
        intermediate greys `INTER_AREA` would introduce.
        """
        if mask is None:
            return None
        sx = self.horizontal_scale()
        sy = self.vertical_scale()
        if sx >= 0.999 and sy >= 0.999:
            return mask
        key = (id(mask), sx, sy)
        cached = self._mask_cache.get(key)
        if cached is None:
            width = max(1, round(mask.shape[1] * sx))
            height = max(1, round(mask.shape[0] * sy))
            cached = np.ascontiguousarray(
                cv2.resize(mask, (width, height), interpolation=cv2.INTER_NEAREST)
            )
            self._mask_cache[key] = cached
        return cached

    def _scaled_bool_mask(self, mask: MaskBool | None) -> MaskBool | None:
        scaled = self._scaled_mask(mask.astype(np.uint8) * 255) if mask is not None else None
        return None if scaled is None else scaled.astype(bool)

    def _scaled_skip(self) -> _SkipTemplates | None:
        """Skip templates *and their masks* re-baked for the current squeeze."""
        skip = self._skip
        if skip is None:
            return None
        sx = self.horizontal_scale()
        sy = self.vertical_scale()
        if sx >= 0.999 and sy >= 0.999:
            return skip
        key = (sx, sy)
        cached = self._skip_cache.get(key)
        if cached is None:
            cached = _SkipTemplates(
                esc_bgr=self._scaled(skip.esc_bgr),
                esc_mask3=self._scaled_mask(skip.esc_mask3),
                icon_gray=self._scaled(skip.icon_gray),
                icon_alpha=self._scaled_mask(skip.icon_alpha),
                icon_fill_mask=self._scaled_bool_mask(skip.icon_fill_mask),
                icon_outline_mask=self._scaled_bool_mask(skip.icon_outline_mask),
            )
            self._skip_cache[key] = cached
        return cached

    def _scaled_reward_title(self) -> _RewardTitleTemplates | None:
        """Reward-title templates re-baked for the current squeeze."""
        title = self._reward_title
        if title is None:
            return None
        sx = self.horizontal_scale()
        sy = self.vertical_scale()
        if sx >= 0.999 and sy >= 0.999:
            return title
        key = (sx, sy)
        cached = self._title_cache.get(key)
        if cached is None:
            cached = _RewardTitleTemplates(
                title_gray=anisotropic_scale(title.title_gray, scale_x=sx, scale_y=sy),
                char_slices=tuple(
                    (round(offset * sx), anisotropic_scale(slice_gray, scale_x=sx, scale_y=sy))
                    for offset, slice_gray in title.char_slices
                ),
            )
            self._title_cache[key] = cached
        return cached

    def _vertical_union_roi(
        self,
        roi: tuple[int, int, int, int],
        *,
        anchors: tuple[int, ...],
    ) -> tuple[int, int, int, int]:
        """Widen a ROI vertically on 16:10 frames to cover its candidate vertical anchors."""
        sy = self.vertical_scale()
        if sy >= 0.999:
            return roi
        x, y, w, h = roi
        top = y
        bottom = y + h
        for anchor_y in anchors:
            _, ay, _, ah = scale_vertical_roi(roi, sy, anchor_y=anchor_y, pad_y=2)
            top = min(top, ay)
            bottom = max(bottom, ay + ah)
        top = max(0, min(719, top))
        bottom = max(top + 1, min(720, bottom))
        return (x, top, w, bottom - top)

    def panel_roi(
        self,
        roi: tuple[int, int, int, int],
        *,
        vertical_anchors: tuple[int, ...] = (),
    ) -> tuple[int, int, int, int]:
        """Map a 1280x720 centred-panel ROI onto the squeezed frame."""
        mapped = panel_roi(roi, self.horizontal_scale())
        return self._vertical_union_roi(mapped, anchors=vertical_anchors) if vertical_anchors else mapped

    def hud_roi(
        self,
        roi: tuple[int, int, int, int],
        *,
        vertical_anchors: tuple[int, ...] = (),
    ) -> tuple[int, int, int, int]:
        """Map a 1280x720 edge-anchored HUD ROI onto the squeezed frame."""
        mapped = hud_roi(roi, self.horizontal_scale())
        return self._vertical_union_roi(mapped, anchors=vertical_anchors) if vertical_anchors else mapped

    def _load_image(self, filename: str, flags: int) -> Frame | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), flags)
        return np.ascontiguousarray(raw) if raw is not None else None

    def _load_templates(self) -> None:
        esc_raw = self._load_image("cook_skip_esc.png", cv2.IMREAD_UNCHANGED)
        ico_raw = self._load_image("cook_skip_icon.png", cv2.IMREAD_UNCHANGED)
        if (
            esc_raw is not None
            and esc_raw.ndim == 3
            and esc_raw.shape[2] == 4
            and ico_raw is not None
            and ico_raw.ndim == 3
            and ico_raw.shape[2] == 4
        ):
            esc_bgr = np.ascontiguousarray(esc_raw[:, :, :3])
            esc_alpha = np.ascontiguousarray(esc_raw[:, :, 3])
            esc_mask3 = np.ascontiguousarray(cv2.merge([esc_alpha, esc_alpha, esc_alpha]))
            bgr = np.ascontiguousarray(ico_raw[:, :, :3])
            alpha = np.ascontiguousarray(ico_raw[:, :, 3])
            icon_gray = np.ascontiguousarray(cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY))
            # Separate bright cream interior of ⏭ from its darker outline for contrast verification.
            fill = (alpha > 0) & (bgr[:, :, 2] > 180) & (bgr[:, :, 1] > 190) & (bgr[:, :, 0] > 160)
            outline = (alpha > 0) & (~fill)
            fill_mask = fill if int(fill.sum()) >= 30 and int(outline.sum()) >= 20 else None
            outline_mask = outline if fill_mask is not None else None
            self._skip = _SkipTemplates(
                esc_bgr=esc_bgr,
                esc_mask3=esc_mask3,
                icon_gray=icon_gray,
                icon_alpha=alpha,
                icon_fill_mask=fill_mask,
                icon_outline_mask=outline_mask,
            )

        title_raw = self._load_image("cook_reward_title.png", cv2.IMREAD_COLOR)
        if title_raw is not None and title_raw.ndim == 3 and title_raw.shape[1] >= 60:
            title_gray = np.ascontiguousarray(cv2.cvtColor(title_raw, cv2.COLOR_BGR2GRAY))
            # Split the 3 clean characters ('得', '物', '品') so a sparkle over any 1 char still matches.
            w = title_gray.shape[1]
            c1 = w // 3
            c2 = (2 * w) // 3
            char_slices = (
                (0, np.ascontiguousarray(title_gray[:, 0 : min(w, c1 + 1)])),
                (max(0, c1 - 1), np.ascontiguousarray(title_gray[:, max(0, c1 - 1) : min(w, c2 + 1)])),
                (max(0, c2 - 1), np.ascontiguousarray(title_gray[:, max(0, c2 - 1) : w])),
            )
            self._reward_title = _RewardTitleTemplates(title_gray=title_gray, char_slices=char_slices)

        cont_raw = self._load_image("cook_reward_continue.png", cv2.IMREAD_COLOR)
        if cont_raw is not None and cont_raw.ndim == 3:
            self._continue_gray = np.ascontiguousarray(cv2.cvtColor(cont_raw, cv2.COLOR_BGR2GRAY))

        start_raw = self._load_image("cook_start_btn.png", cv2.IMREAD_COLOR)
        if start_raw is not None and start_raw.ndim == 3:
            self._start_btn_gray = np.ascontiguousarray(cv2.cvtColor(start_raw, cv2.COLOR_BGR2GRAY))

        start_hq_raw = self._load_image("cook_start_btn_hq.png", cv2.IMREAD_COLOR)
        if start_hq_raw is not None and start_hq_raw.ndim == 3:
            self._start_btn_hq_gray = np.ascontiguousarray(cv2.cvtColor(start_hq_raw, cv2.COLOR_BGR2GRAY))

        insufficient_raw = self._load_image("cook_insufficient_btn.png", cv2.IMREAD_COLOR)
        if insufficient_raw is not None and insufficient_raw.ndim == 3:
            self._insufficient_btn_gray = np.ascontiguousarray(cv2.cvtColor(insufficient_raw, cv2.COLOR_BGR2GRAY))

        explore_raw = self._load_image("cook_explore_btn.png", cv2.IMREAD_COLOR)
        if explore_raw is not None and explore_raw.ndim == 3:
            self._explore_btn_gray = np.ascontiguousarray(cv2.cvtColor(explore_raw, cv2.COLOR_BGR2GRAY))

        hq_title_raw = self._load_image("cook_hq_title.png", cv2.IMREAD_COLOR)
        if hq_title_raw is not None and hq_title_raw.ndim == 3:
            self._hq_title_gray = np.ascontiguousarray(cv2.cvtColor(hq_title_raw, cv2.COLOR_BGR2GRAY))

        hq_cancel_raw = self._load_image("cook_hq_cancel.png", cv2.IMREAD_COLOR)
        if hq_cancel_raw is not None and hq_cancel_raw.ndim == 3:
            self._hq_cancel_gray = np.ascontiguousarray(cv2.cvtColor(hq_cancel_raw, cv2.COLOR_BGR2GRAY))

    @property
    def skip_ready(self) -> bool:
        return self._skip is not None

    @property
    def reward_ready(self) -> bool:
        return self._reward_title is not None and self._continue_gray is not None

    @property
    def menu_ready(self) -> bool:
        return self._start_btn_gray is not None

    @property
    def explore_ready(self) -> bool:
        return self._explore_btn_gray is not None

    @property
    def auto_cook_ready(self) -> bool:
        return (
            self.ready
            and self._hq_title_gray is not None
            and self._hq_cancel_gray is not None
        )

    @property
    def ready(self) -> bool:
        return self.skip_ready and self.reward_ready and self.menu_ready

    @staticmethod
    def _safe_match_max(
        crop: Frame,
        template: Frame,
        mask: Frame | None = None,
    ) -> tuple[float, int, int]:
        if crop.shape[0] < template.shape[0] or crop.shape[1] < template.shape[1]:
            return (0.0, 0, 0)
        if mask is not None:
            res = cv2.matchTemplate(crop, template, cv2.TM_CCOEFF_NORMED, mask=mask)
        else:
            res = cv2.matchTemplate(crop, template, cv2.TM_CCOEFF_NORMED)
        res = np.nan_to_num(res, nan=0.0, posinf=0.0, neginf=0.0)
        _, max_val, _, max_loc = cv2.minMaxLoc(res)
        return (float(max_val), int(max_loc[0]), int(max_loc[1]))

    def detect_skip(self, frame: Frame) -> CookingHit | None:
        """Detect top-right `[Esc] 跳过 ⏭` on the cooking cutscene."""
        skip = self._scaled_skip()
        if skip is None or frame.ndim != 3:
            return None
        esc_bgr, esc_mask3 = skip.esc_bgr, skip.esc_mask3
        icon_gray = skip.icon_gray
        if esc_bgr is None or icon_gray is None:
            return None
        scale = self.horizontal_scale()
        rx, ry, rw, rh = self.hud_roi(SKIP_ROI, vertical_anchors=(0,))
        if frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
            return None

        crop_bgr = frame[ry : ry + rh, rx : rx + rw]
        esc_cc, ex, ey = self._safe_match_max(crop_bgr, esc_bgr, esc_mask3)
        if esc_cc < SKIP_ESC_CC_THRESHOLD:
            return None

        eh, ew = esc_bgr.shape[:2]
        esc_patch = crop_bgr[ey : ey + eh, ex : ex + ew]
        sq_res = cv2.matchTemplate(esc_patch, esc_bgr, cv2.TM_SQDIFF_NORMED, mask=esc_mask3)
        esc_sq = 1.0 - float(np.nan_to_num(sq_res[0, 0], nan=1.0, posinf=1.0, neginf=1.0))
        if esc_sq < SKIP_ESC_SQ_THRESHOLD:
            return None

        crop_gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
        ico_cc, ix, iy = self._safe_match_max(crop_gray, icon_gray, skip.icon_alpha)
        if ico_cc < SKIP_ICON_CC_THRESHOLD:
            return None

        dx = ix - ex
        dy = abs(iy - ey)
        # The gap between the `[Esc]` keycap and `⏭` narrows with the horizontal squeeze.
        if not (SKIP_DX_MIN * scale <= dx <= SKIP_DX_MAX * scale and dy <= SKIP_DY_MAX):
            return None

        ih, iw = icon_gray.shape[:2]
        ico_patch = crop_gray[iy : iy + ih, ix : ix + iw]
        if skip.icon_fill_mask is not None and skip.icon_outline_mask is not None:
            fill_mean = float(ico_patch[skip.icon_fill_mask].mean())
            outline_mean = float(ico_patch[skip.icon_outline_mask].mean())
            if (fill_mean - outline_mean) < SKIP_ICON_CONTRAST_MIN:
                return None

        abs_ex, abs_ey = rx + ex, ry + ey
        abs_ix, abs_iy = rx + ix, ry + iy
        # Click directly on `跳过` centered between `[Esc]` right edge and `⏭` left edge.
        click_x = (abs_ex + ew + abs_ix) // 2
        click_y = (abs_ey + eh // 2 + abs_iy + ih // 2) // 2
        return CookingHit(
            kind="skip",
            click_point=(int(click_x), int(click_y)),
            primary_score=min(esc_cc, esc_sq),
            secondary_score=ico_cc,
        )

    @staticmethod
    def _has_gold_title_ink(title_bgr: Frame) -> bool:
        if title_bgr.size == 0:
            return False
        hsv = cv2.cvtColor(title_bgr, cv2.COLOR_BGR2HSV)
        gold = (
            (hsv[:, :, 0] >= 14)
            & (hsv[:, :, 0] <= 38)
            & (hsv[:, :, 1] >= 60)
            & (hsv[:, :, 2] >= 150)
        )
        return float(gold.mean()) >= REWARD_TITLE_GOLD_MIN_RATIO

    def _match_reward_title(
        self,
        crop_bgr: Frame,
        title_tpl: _RewardTitleTemplates,
    ) -> tuple[float, tuple[int, int, int, int]] | None:
        crop_gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
        th, tw = title_tpl.title_gray.shape[:2]
        full_cc, fx, fy = self._safe_match_max(crop_gray, title_tpl.title_gray)
        if full_cc >= REWARD_TITLE_CC_THRESHOLD:
            patch = crop_bgr[fy : fy + th, fx : fx + tw]
            if self._has_gold_title_ink(patch):
                return (full_cc, (fx, fy, tw, th))

        # Sparkle fallback: if a bright sparkle overlaps 1 character of '得物品',
        # verify at least 2 of the 3 character slices match at their expected horizontal offsets.
        if len(title_tpl.char_slices) == 3:
            hits: list[tuple[int, float, int, int]] = []
            for offset_x, ch_tpl in title_tpl.char_slices:
                ch_cc, cx, cy = self._safe_match_max(crop_gray, ch_tpl)
                if ch_cc >= REWARD_TITLE_CHAR_CC_THRESHOLD:
                    hits.append((offset_x, ch_cc, cx, cy))
            for i in range(len(hits)):
                for j in range(i + 1, len(hits)):
                    off_i, sc_i, xi, yi = hits[i]
                    off_j, sc_j, xj, yj = hits[j]
                    expected_dx = off_j - off_i
                    if abs((xj - xi) - expected_dx) <= 3 and abs(yj - yi) <= 3:
                        est_x = max(0, min(crop_bgr.shape[1] - tw, xi - off_i))
                        est_y = max(0, min(crop_bgr.shape[0] - th, (yi + yj) // 2))
                        patch = crop_bgr[est_y : est_y + th, est_x : est_x + tw]
                        if self._has_gold_title_ink(patch):
                            return (min(sc_i, sc_j), (est_x, est_y, tw, th))
        return None

    def detect_reward_title(self, frame: Frame) -> float | None:
        """Detect the golden `获得物品` banner alone (e.g., while `点击屏幕继续` is fading in)."""
        title_tpl = self._scaled_reward_title()
        if title_tpl is None or frame.ndim != 3:
            return None
        tx0, ty0, tw, th = self.panel_roi(REWARD_TITLE_ROI, vertical_anchors=(0, 360))
        if frame.shape[0] < ty0 + th or frame.shape[1] < tx0 + tw:
            return None
        title_match = self._match_reward_title(frame[ty0 : ty0 + th, tx0 : tx0 + tw], title_tpl)
        return title_match[0] if title_match is not None else None

    def detect_reward(self, frame: Frame) -> CookingHit | None:
        """Detect `获得物品` + `点击屏幕继续` cooking result screen."""
        title_tpl = self._scaled_reward_title()
        continue_gray = self._scaled(self._continue_gray)
        if title_tpl is None or continue_gray is None or frame.ndim != 3:
            return None
        cx0, cy0, cw, ch = self.panel_roi(REWARD_CONTINUE_ROI, vertical_anchors=(360, 720))
        tx0, ty0, tw, th = self.panel_roi(REWARD_TITLE_ROI, vertical_anchors=(0, 360))
        if frame.shape[0] < max(cy0 + ch, ty0 + th) or frame.shape[1] < max(cx0 + cw, tx0 + tw):
            return None

        cont_gray = cv2.cvtColor(frame[cy0 : cy0 + ch, cx0 : cx0 + cw], cv2.COLOR_BGR2GRAY)
        cont_cc, lx, ly = self._safe_match_max(cont_gray, continue_gray)
        if cont_cc < REWARD_CONTINUE_CC_THRESHOLD:
            return None

        title_bgr = frame[ty0 : ty0 + th, tx0 : tx0 + tw]
        title_match = self._match_reward_title(title_bgr, title_tpl)
        if title_match is None:
            return None
        title_cc, _ = title_match

        tpl_h, tpl_w = continue_gray.shape[:2]
        abs_cx = cx0 + lx
        abs_cy = cy0 + ly
        click_x = abs_cx + tpl_w // 2
        click_y = abs_cy + tpl_h // 2
        return CookingHit(
            kind="reward",
            click_point=(int(click_x), int(click_y)),
            primary_score=title_cc,
            secondary_score=cont_cc,
        )

    def detect_cook_button(self, frame: Frame) -> CookStartButton | None:
        """Detect bottom-right `开始烹饪` (normal or HQ-tinted) or disabled `食材不足` button."""
        if (
            (self._start_btn_gray is None and self._start_btn_hq_gray is None)
            or frame.ndim != 3
        ):
            return None
        # The bottom-right cook controls keep their distance to the right screen edge;
        # treating them as a centred panel pushes the ROI ~160px left on 21:9.
        rx, ry, rw, rh = self.hud_roi(COOK_START_BTN_ROI, vertical_anchors=(720,))
        if frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
            return None

        crop_bgr = frame[ry : ry + rh, rx : rx + rw]
        crop_gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)

        best_cc = -1.0
        best_loc = (0, 0)
        best_tpl: Frame | None = None
        best_kind = "start"
        for tpl_kind, tpl in (
            ("start", self._scaled(self._start_btn_gray)),
            ("start_hq", self._scaled(self._start_btn_hq_gray)),
        ):
            if tpl is None:
                continue
            cc, lx, ly = self._safe_match_max(crop_gray, tpl)
            if cc > best_cc:
                best_cc = cc
                best_loc = (lx, ly)
                best_tpl = tpl
                best_kind = tpl_kind

        if best_tpl is not None and best_cc >= COOK_START_CC_THRESHOLD:
            lx, ly = best_loc
            th, tw = best_tpl.shape[:2]
            patch_bgr = crop_bgr[ly : ly + th, lx : lx + tw]
            hsv = cv2.cvtColor(patch_bgr, cv2.COLOR_BGR2HSV)
            hue_ok = (hsv[:, :, 0] >= 15) & (hsv[:, :, 0] <= 32)
            yellow = hue_ok & (hsv[:, :, 1] >= COOK_START_YELLOW_MIN_SAT) & (hsv[:, :, 2] >= COOK_START_BRIGHT_MIN_VAL)
            dimmed_yellow = (
                hue_ok
                & (hsv[:, :, 1] >= COOK_START_DIMMED_MIN_SAT)
                & (hsv[:, :, 2] >= COOK_START_DIMMED_MIN_VAL)
                & (hsv[:, :, 2] < COOK_START_BRIGHT_MIN_VAL)
            )
            yellow_ratio = float(yellow.mean())
            dimmed_yellow_ratio = float(dimmed_yellow.mean())
            abs_x = rx + lx
            abs_y = ry + ly
            return CookStartButton(
                click_point=(int(abs_x + tw // 2), int(abs_y + th // 2)),
                box=(abs_x, abs_y, tw, th),
                score=best_cc,
                yellow_ratio=yellow_ratio,
                enabled=yellow_ratio >= COOK_START_YELLOW_MIN_RATIO,
                kind=best_kind,
                dimmed_yellow_ratio=dimmed_yellow_ratio,
            )

        insufficient_gray = self._scaled(self._insufficient_btn_gray)
        if insufficient_gray is not None:
            ins_cc, lx, ly = self._safe_match_max(crop_gray, insufficient_gray)
            if ins_cc >= COOK_START_CC_THRESHOLD:
                th, tw = insufficient_gray.shape[:2]
                patch_gray = crop_gray[ly : ly + th, lx : lx + tw]
                if float(patch_gray.std()) >= 10.0:
                    abs_x = rx + lx
                    abs_y = ry + ly
                    return CookStartButton(
                        click_point=(int(abs_x + tw // 2), int(abs_y + th // 2)),
                        box=(abs_x, abs_y, tw, th),
                        score=ins_cc,
                        yellow_ratio=0.0,
                        enabled=False,
                        kind="insufficient",
                        dimmed_yellow_ratio=0.0,
                    )
        return None

    def detect_quantity_plus_button(
        self,
        frame: Frame,
        cook_btn: CookStartButton | None = None,
    ) -> QuantityPlusButton | None:
        """Detect the active (clickable) white circular `+` button left of `开始烹饪`.

        Returns `None` when the button is dimmed/disabled (already at 5x MAX or max craftable),
        obscured, or absent. Anchors relative to `cook_btn` so both 16:9 and 16:10 layouts work.
        """
        if frame.ndim != 3:
            return None
        btn = cook_btn if cook_btn is not None else self.detect_cook_button(frame)
        if btn is None or not btn.enabled:
            return None

        frame_h, frame_w = frame.shape[:2]
        bx = btn.box[0]
        bcy = btn.click_point[1]
        x0 = max(0, bx - QUANTITY_PLUS_ROI_LEFT_OFFSET)
        x1 = min(frame_w, bx - QUANTITY_PLUS_ROI_RIGHT_OFFSET)
        y0 = max(0, bcy - QUANTITY_PLUS_ROI_HALF_H)
        y1 = min(frame_h, bcy + QUANTITY_PLUS_ROI_HALF_H)
        if x1 - x0 < QUANTITY_PLUS_MIN_W or y1 - y0 < QUANTITY_PLUS_MIN_H:
            return None

        roi_hsv = cv2.cvtColor(frame[y0:y1, x0:x1], cv2.COLOR_BGR2HSV)
        white = (
            (roi_hsv[:, :, 1] <= QUANTITY_PLUS_WHITE_MAX_SAT)
            & (roi_hsv[:, :, 2] >= QUANTITY_PLUS_WHITE_MIN_VAL)
        )
        num_labels, _, stats, centroids = cv2.connectedComponentsWithStats(white.astype(np.uint8))
        if num_labels <= 1:
            return None

        rad = QUANTITY_PLUS_PATCH_RADIUS
        expected_cx = float(bx - QUANTITY_PLUS_EXPECTED_DX)
        expected_cy = float(bcy + QUANTITY_PLUS_EXPECTED_DY)
        best: tuple[float, float, QuantityPlusButton] | None = None

        for label_idx in range(1, num_labels):
            lx = int(stats[label_idx, cv2.CC_STAT_LEFT])
            ly = int(stats[label_idx, cv2.CC_STAT_TOP])
            ww = int(stats[label_idx, cv2.CC_STAT_WIDTH])
            hh = int(stats[label_idx, cv2.CC_STAT_HEIGHT])
            area = int(stats[label_idx, cv2.CC_STAT_AREA])
            if (
                area < QUANTITY_PLUS_MIN_AREA
                or not (QUANTITY_PLUS_MIN_W <= ww <= QUANTITY_PLUS_MAX_W)
                or not (QUANTITY_PLUS_MIN_H <= hh <= QUANTITY_PLUS_MAX_H)
            ):
                continue
            aspect = ww / float(hh)
            fill = area / float(ww * hh)
            if not (0.65 <= aspect <= 1.45) or not (QUANTITY_PLUS_MIN_FILL <= fill <= QUANTITY_PLUS_MAX_FILL):
                continue

            abs_cx = int(round(x0 + float(centroids[label_idx, 0])))
            abs_cy = int(round(y0 + float(centroids[label_idx, 1])))
            if abs_cx - rad < 0 or abs_cx + rad >= frame_w or abs_cy - rad < 0 or abs_cy + rad >= frame_h:
                continue

            patch_v = cv2.cvtColor(
                frame[abs_cy - rad : abs_cy + rad + 1, abs_cx - rad : abs_cx + rad + 1],
                cv2.COLOR_BGR2HSV,
            )[:, :, 2]
            diag_v = float(patch_v[_PLUS_DIAG_MASK].mean())
            cross_v = float(patch_v[_PLUS_CROSS_MASK].mean())
            contrast = diag_v - cross_v
            if (
                diag_v < QUANTITY_PLUS_DIAG_MIN_VAL
                or cross_v > QUANTITY_PLUS_CROSS_MAX_VAL
                or contrast < QUANTITY_PLUS_CONTRAST_MIN
            ):
                continue

            dist = float(np.hypot(abs_cx - expected_cx, abs_cy - expected_cy))
            candidate = QuantityPlusButton(
                click_point=(abs_cx, abs_cy),
                box=(x0 + lx, y0 + ly, ww, hh),
                contrast=contrast,
            )
            if best is None or dist < best[0] or (abs(dist - best[0]) < 1.0 and contrast > best[1]):
                best = (dist, contrast, candidate)

        return best[2] if best is not None else None

    def detect_quantity_slider_knob(
        self,
        frame: Frame,
        cook_btn: CookStartButton | None = None,
        plus_btn: QuantityPlusButton | None = None,
    ) -> QuantitySliderKnob | None:
        """Detect the orange circular quantity slider knob left of the active `+` button.

        Returns `None` when `+` is dimmed/absent (already at MAX or max craftable) or no
        valid circular knob is found on the track. `drag_end` stops safely left of `+`
        so releasing the drag reaches MAX without leaving the cursor over `+`.
        """
        if frame.ndim != 3:
            return None
        plus = plus_btn if plus_btn is not None else self.detect_quantity_plus_button(frame, cook_btn)
        if plus is None:
            return None

        frame_h, frame_w = frame.shape[:2]
        scale = self.horizontal_scale()
        plus_cx, plus_cy = plus.click_point
        x0 = max(0, plus_cx - int(round(QUANTITY_SLIDER_ROI_LEFT_OFFSET * scale)))
        x1 = min(frame_w, plus_cx - int(round(QUANTITY_SLIDER_ROI_RIGHT_OFFSET * scale)))
        y0 = max(0, plus_cy - QUANTITY_SLIDER_ROI_HALF_H)
        y1 = min(frame_h, plus_cy + QUANTITY_SLIDER_ROI_HALF_H)

        min_w = max(8, int(round(QUANTITY_SLIDER_MIN_W * scale)))
        max_w = max(min_w + 1, int(round(QUANTITY_SLIDER_MAX_W * scale)))
        min_area = max(140, int(round(QUANTITY_SLIDER_MIN_AREA * scale)))
        if x1 - x0 < min_w or y1 - y0 < QUANTITY_SLIDER_MIN_H:
            return None

        roi_hsv = cv2.cvtColor(frame[y0:y1, x0:x1], cv2.COLOR_BGR2HSV)
        orange = (
            (roi_hsv[:, :, 0] >= QUANTITY_SLIDER_ORANGE_H_MIN)
            & (roi_hsv[:, :, 0] <= QUANTITY_SLIDER_ORANGE_H_MAX)
            & (roi_hsv[:, :, 1] >= QUANTITY_SLIDER_ORANGE_S_MIN)
            & (roi_hsv[:, :, 2] >= QUANTITY_SLIDER_ORANGE_V_MIN)
        ).astype(np.uint8)
        opened = cv2.morphologyEx(orange, cv2.MORPH_OPEN, _SLIDER_OPEN_KERNEL)
        num_labels, _, stats, centroids = cv2.connectedComponentsWithStats(opened)
        if num_labels <= 1:
            return None

        drag_end_x = max(0, min(frame_w - 1, plus_cx - int(round(QUANTITY_SLIDER_END_OFFSET * scale))))
        best: tuple[int, float, QuantitySliderKnob] | None = None

        for label_idx in range(1, num_labels):
            lx = int(stats[label_idx, cv2.CC_STAT_LEFT])
            ly = int(stats[label_idx, cv2.CC_STAT_TOP])
            ww = int(stats[label_idx, cv2.CC_STAT_WIDTH])
            hh = int(stats[label_idx, cv2.CC_STAT_HEIGHT])
            area = int(stats[label_idx, cv2.CC_STAT_AREA])
            if (
                area < min_area
                or not (min_w <= ww <= max_w)
                or not (QUANTITY_SLIDER_MIN_H <= hh <= QUANTITY_SLIDER_MAX_H)
            ):
                continue
            fill = area / float(ww * hh)
            if fill < QUANTITY_SLIDER_MIN_FILL:
                continue

            abs_cx = int(round(x0 + float(centroids[label_idx, 0])))
            abs_cy = int(round(y0 + float(centroids[label_idx, 1])))
            dy = abs(abs_cy - plus_cy)
            if dy > QUANTITY_SLIDER_MAX_DY:
                continue

            candidate = QuantitySliderKnob(
                center=(abs_cx, abs_cy),
                box=(x0 + lx, y0 + ly, ww, hh),
                drag_end=(max(abs_cx, drag_end_x), plus_cy),
            )
            if best is None or area > best[0] or (area == best[0] and dy < best[1]):
                best = (area, float(dy), candidate)

        return best[2] if best is not None else None

    def detect_explore_button(self, frame: Frame) -> CookingHit | None:
        """Detect bottom-right `? 探索菜肴` button on unmastered recipe exploration screens."""
        if self._explore_btn_gray is None or frame.ndim != 3:
            return None
        rx, ry, rw, rh = self.hud_roi(COOK_START_BTN_ROI, vertical_anchors=(720,))
        if frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
            return None

        crop_bgr = frame[ry : ry + rh, rx : rx + rw]
        crop_gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
        explore_gray = self._scaled(self._explore_btn_gray)
        if explore_gray is None:
            return None
        cc, lx, ly = self._safe_match_max(crop_gray, explore_gray)
        if cc < COOK_EXPLORE_CC_THRESHOLD:
            return None

        th, tw = explore_gray.shape[:2]
        patch_bgr = crop_bgr[ly : ly + th, lx : lx + tw]
        hsv = cv2.cvtColor(patch_bgr, cv2.COLOR_BGR2HSV)
        teal = (
            (hsv[:, :, 0] >= 80)
            & (hsv[:, :, 0] <= 105)
            & (hsv[:, :, 1] >= 80)
            & (hsv[:, :, 2] >= 120)
        )
        abs_x = rx + lx
        abs_y = ry + ly
        return CookingHit(
            kind="explore_menu",
            click_point=(int(abs_x + tw // 2), int(abs_y + th // 2)),
            primary_score=cc,
            secondary_score=float(teal.mean()),
        )

    @staticmethod
    def _classify_slot_bg_pixels(pts_bgr: Frame) -> str:
        """Classify opaque circular slot background pixels fail-closed into normal/blue/purple/gold/unknown."""
        if pts_bgr.size == 0:
            return "unknown"
        b = pts_bgr[:, 0]
        g = pts_bgr[:, 1]
        r = pts_bgr[:, 2]
        max_c = np.maximum(np.maximum(b, g), r)
        min_c = np.minimum(np.minimum(b, g), r)

        d_purple = np.linalg.norm(pts_bgr - SLOT_SWATCH_PURPLE_BGR, axis=1)
        d_gold = np.linalg.norm(pts_bgr - SLOT_SWATCH_GOLD_BGR, axis=1)
        d_blue = np.linalg.norm(pts_bgr - SLOT_SWATCH_BLUE_BGR, axis=1)
        d_normal = np.linalg.norm(pts_bgr - SLOT_SWATCH_NORMAL_BGR, axis=1)

        is_purple = (d_purple <= 24.0) | (
            (b - g >= 16.0) & (r - g >= 14.0) & (max_c >= 100.0) & (max_c <= 215.0)
        )
        is_gold = (d_gold <= 28.0) | (
            (r - b >= 90.0) & (g - b >= 65.0) & (r >= 155.0) & (g >= 120.0) & (b <= 115.0)
        )
        is_blue = (
            (~is_purple)
            & (~is_gold)
            & (
                (d_blue <= 24.0)
                | (
                    (b - r >= 35.0)
                    & (g - r >= 30.0)
                    & (np.abs(b - g) <= 22.0)
                    & (b >= 145.0)
                    & (b <= 220.0)
                )
            )
        )
        is_normal = (
            (~is_purple)
            & (~is_gold)
            & (~is_blue)
            & (
                (d_normal <= 22.0)
                | ((max_c - min_c <= 18.0) & (max_c >= 172.0) & (max_c <= 228.0))
            )
        )

        purple_ratio = float(is_purple.mean())
        gold_ratio = float(is_gold.mean())
        blue_ratio = float(is_blue.mean())
        normal_ratio = float(is_normal.mean())

        if gold_ratio >= SLOT_RARE_BLOCK_RATIO:
            rarity = "gold"
        elif purple_ratio >= SLOT_RARE_BLOCK_RATIO:
            rarity = "purple"
        elif (
            blue_ratio >= SLOT_NORMAL_MIN_RATIO
            and purple_ratio < SLOT_RARE_CONTAMINATION_MAX
            and gold_ratio < SLOT_RARE_CONTAMINATION_MAX
        ):
            rarity = "blue"
        elif (
            normal_ratio >= SLOT_NORMAL_MIN_RATIO
            and purple_ratio < SLOT_RARE_CONTAMINATION_MAX
            and gold_ratio < SLOT_RARE_CONTAMINATION_MAX
        ):
            rarity = "normal"
        else:
            rarity = "unknown"
        return rarity

    def inspect_slots(
        self,
        frame: Frame,
        *,
        max_quality: str = DEFAULT_COOK_MAX_QUALITY,
    ) -> SlotSafetyReport:
        """Locate all right-column circular ingredient slots and verify all are within `max_quality`."""
        tier = normalize_cook_max_quality(max_quality)
        allowed_rarities = COOK_MAX_QUALITY_ALLOWED[tier]
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return SlotSafetyReport(slots=(), allowed=False, blocked_reason="no_slots", max_quality=tier)

        f = frame.astype(np.float32)
        sx = self.horizontal_scale()
        sy = self.vertical_scale()
        half_width, half_height, rim_mask, bg_mask = _slot_masks(sx, sy)
        center_x_candidates = tuple(hud_x(x, sx) for x in SLOT_CENTER_X_CANDIDATES)
        rim_sample_dx = max(1, round(34 * sx))
        nms_min_dy = max(1, round(SLOT_NMS_MIN_DY * sy))
        candidates: list[tuple[float, int, int]] = []
        for cy in range(SLOT_SCAN_Y_MIN, SLOT_SCAN_Y_MAX + 1, 2):
            if cy - half_height < 0 or cy + half_height >= frame.shape[0]:
                continue
            best_score = 0.0
            best_cx = center_x_candidates[0]
            for cx in center_x_candidates:
                sample_x = cx - rim_sample_dx
                if sample_x < 0 or cx + half_width >= frame.shape[1]:
                    continue
                b0, g0, r0 = f[cy, sample_x]
                if not (b0 > 195.0 and g0 > 215.0 and r0 > 220.0):
                    continue
                patch = f[cy - half_height : cy + half_height + 1, cx - half_width : cx + half_width + 1]
                rim_pts = patch[rim_mask]
                rim_ok = float(((rim_pts[:, 0] > 200.0) & (rim_pts[:, 1] > 220.0) & (rim_pts[:, 2] > 225.0)).mean())
                if rim_ok < SLOT_RIM_MIN_RATIO:
                    continue
                inn_pts = patch[bg_mask]
                contrast = float(np.linalg.norm(rim_pts.mean(axis=0) - inn_pts.mean(axis=0)))
                if contrast < SLOT_RIM_MIN_CONTRAST:
                    continue
                if rim_ok > best_score:
                    best_score = rim_ok
                    best_cx = cx
            if best_score >= SLOT_RIM_MIN_RATIO:
                candidates.append((best_score, best_cx, cy))

        # Non-maximum suppression vertically (slots are ~93px apart at 16:9, ~84px at 16:10).
        candidates.sort(key=lambda item: item[0], reverse=True)
        picked: list[tuple[int, int]] = []
        for _, cx, cy in candidates:
            if all(abs(cy - py) >= nms_min_dy for _, py in picked):
                picked.append((cx, cy))
        picked.sort(key=lambda item: item[1])

        inspected: list[IngredientSlotInspection] = []
        for cx, cy in picked:
            patch = f[cy - half_height : cy + half_height + 1, cx - half_width : cx + half_width + 1]
            rarity = self._classify_slot_bg_pixels(patch[bg_mask])
            inspected.append(IngredientSlotInspection(rarity=rarity, center=(cx, cy)))

        if not inspected:
            return SlotSafetyReport(slots=(), allowed=False, blocked_reason="no_slots", max_quality=tier)
        if "gold" not in allowed_rarities and any(s.rarity == "gold" for s in inspected):
            return SlotSafetyReport(slots=tuple(inspected), allowed=False, blocked_reason="gold_slot", max_quality=tier)
        if "purple" not in allowed_rarities and any(s.rarity == "purple" for s in inspected):
            return SlotSafetyReport(slots=tuple(inspected), allowed=False, blocked_reason="purple_slot", max_quality=tier)
        if "blue" not in allowed_rarities and any(s.rarity == "blue" for s in inspected):
            return SlotSafetyReport(slots=tuple(inspected), allowed=False, blocked_reason="blue_slot", max_quality=tier)
        if any(s.rarity not in allowed_rarities for s in inspected):
            return SlotSafetyReport(slots=tuple(inspected), allowed=False, blocked_reason="unknown_slot", max_quality=tier)
        return SlotSafetyReport(slots=tuple(inspected), allowed=True, blocked_reason="", max_quality=tier)

    @staticmethod
    def _check_hq_modal_bands(
        f: Frame,
        px: Callable[[int], int],
        vertical_scale: float,
    ) -> bool:
        def py(value: int) -> int:
            if vertical_scale >= 0.999:
                return value
            return max(0, min(720, round(360 + (value - 360) * vertical_scale)))

        # 1. Dark brown-grey header bar on left/right sides away from centered title text.
        hdr_l = f[py(138):py(172), px(245):px(370)]
        hdr_r = f[py(138):py(172), px(910):px(1035)]
        hdr_ref = np.array((61.0, 65.0, 67.0), dtype=np.float32)
        hdr_l_ok = float((np.linalg.norm(hdr_l - hdr_ref, axis=2) <= 28.0).mean())
        hdr_r_ok = float((np.linalg.norm(hdr_r - hdr_ref, axis=2) <= 28.0).mean())
        if hdr_l_ok < 0.70 or hdr_r_ok < 0.70:
            return False

        # 2. Opaque cream modal body below the ingredient rows.
        body = f[py(430):py(535), px(260):px(1020)]
        cream_ref = np.array((212.0, 234.0, 236.0), dtype=np.float32)
        cream_ok = float((np.linalg.norm(body - cream_ref, axis=2) <= 28.0).mean())
        if cream_ok < 0.70:
            return False

        # 3. Dual dark pill buttons at the bottom of the modal (`取消` left, `开始烹饪` right).
        btn_ref = np.array((42.0, 46.0, 53.0), dtype=np.float32)
        left_btn = f[py(570):py(605), px(435):px(620)]
        right_btn = f[py(570):py(605), px(660):px(845)]
        left_ok = float((np.linalg.norm(left_btn - btn_ref, axis=2) <= 30.0).mean())
        right_ok = float((np.linalg.norm(right_btn - btn_ref, axis=2) <= 30.0).mean())
        return left_ok >= 0.55 and right_ok >= 0.55

    def _match_hq_modal_scale(self, frame: Frame) -> float | None:
        """Return the matched vertical scale for the centered high-quality confirm modal, or None."""
        f = frame.astype(np.float32)
        px = lambda value: panel_x(value, self.horizontal_scale())  # noqa: E731
        sy = self.vertical_scale()
        if self._check_hq_modal_bands(f, px, sy):
            return sy
        if sy < 0.999 and self._check_hq_modal_bands(f, px, 1.0):
            return 1.0
        return None

    def _match_hq_modal_structure(self, frame: Frame) -> bool:
        """Language-independent structural check for the centered high-quality confirm modal."""
        return self._match_hq_modal_scale(frame) is not None

    def detect_high_quality_warning(
        self,
        frame: Frame,
        *,
        allow_structural_fallback: bool = False,
    ) -> HighQualityWarningHit | None:
        """Detect `本次烹饪会使用高品质的食材，是否确认？` modal and locate its `取消` button."""
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return None

        title_cc = 0.0
        scale = self.horizontal_scale()
        hq_title_gray = self._scaled(self._hq_title_gray)
        if hq_title_gray is not None:
            tx, ty, tw, th = self.panel_roi(HQ_TITLE_ROI, vertical_anchors=(360,))
            t_gray = cv2.cvtColor(frame[ty : ty + th, tx : tx + tw], cv2.COLOR_BGR2GRAY)
            title_cc, _, _ = self._safe_match_max(t_gray, hq_title_gray)

        cancel_cc = 0.0
        cancel_point = HQ_CANCEL_FALLBACK
        confirm_point = HQ_CONFIRM_FALLBACK
        hq_cancel_gray = self._scaled(self._hq_cancel_gray)
        if hq_cancel_gray is not None:
            cx, cy, cw, ch = self.panel_roi(HQ_CANCEL_ROI, vertical_anchors=(360,))
            c_gray = cv2.cvtColor(frame[cy : cy + ch, cx : cx + cw], cv2.COLOR_BGR2GRAY)
            cancel_cc, lx, ly = self._safe_match_max(c_gray, hq_cancel_gray)
            if cancel_cc >= HQ_STRUCTURAL_CANCEL_CC:
                cth, ctw = hq_cancel_gray.shape[:2]
                cancel_point = (int(cx + lx + ctw // 2), int(cy + ly + cth // 2))
                # Both buttons live inside the centred panel: scale the offset and the
                # clamp bounds with the same horizontal squeeze used for the ROI above.
                dx = panel_x(HQ_CONFIRM_BUTTON_DX, scale) - panel_x(0, scale)
                confirm_point = (
                    int(min(panel_x(840, scale), max(panel_x(665, scale),
                                                      cancel_point[0] + dx))),
                    int(cancel_point[1]),
                )

        structural_scale = self._match_hq_modal_scale(frame)
        structural = structural_scale is not None
        matched = (
            (title_cc >= HQ_TITLE_CC_THRESHOLD and cancel_cc >= HQ_CANCEL_CC_THRESHOLD)
            or (structural and (title_cc >= HQ_STRUCTURAL_TITLE_CC or cancel_cc >= HQ_STRUCTURAL_CANCEL_CC))
            or (allow_structural_fallback and structural)
        )
        if not matched:
            return None

        # Fallback points are calibrated 1280x720 panel coordinates; detected points are
        # already in the frame. Map only the fallbacks so every consumer gets frame-space
        # coordinates and `Runtime.click` stays correct.
        fallback_y = (
            round(360 + (HQ_CANCEL_FALLBACK[1] - 360) * structural_scale)
            if structural_scale is not None and structural_scale < 0.999
            else HQ_CANCEL_FALLBACK[1]
        )
        if cancel_point is HQ_CANCEL_FALLBACK or cancel_point == HQ_CANCEL_FALLBACK:
            cancel_point = (panel_x(HQ_CANCEL_FALLBACK[0], scale), fallback_y)
        if confirm_point is HQ_CONFIRM_FALLBACK or confirm_point == HQ_CONFIRM_FALLBACK:
            confirm_point = (panel_x(HQ_CONFIRM_FALLBACK[0], scale), fallback_y)

        return HighQualityWarningHit(
            cancel_point=cancel_point,
            confirm_point=confirm_point,
            title_score=title_cc,
            cancel_score=cancel_cc,
            structural_match=structural,
        )


class CookingSkipController:
    """Shared 3-stage cooking accelerator gated strictly on the cooking recipe screen.

    Stage 1 (`[Esc] 跳过 ⏭`) is ONLY allowed to trigger after the cooking main screen (`开始烹饪`)
    has been observed (or explicitly armed by `AutoCookAction`), and the gate clears immediately
    whenever the 3D world `Tab` HUD reappears or the arming window expires. This prevents unrelated
    story/event cutscenes with `[Esc] 跳过` from ever triggering Esc or Stage 2 rapid Esc.

    Once Stage 1 fires from a verified cooking screen, Stage 2 spams Esc unconditionally across all
    outcome variants (normal proficiency, great success, cooking failure, level-up) until Stage 3
    (`获得物品`) appears for single-press dismissal, returning cleanly to the cooking menu.
    """

    def __init__(
        self,
        vision: CookingVision,
        *,
        require_menu_gate: bool = True,
        cook_menu_arm_window: float = 8.0,
        post_skip_window: float = 10.0,
        reward_close_window: float = 4.0,
        reward_fade_hold: float = 0.70,
        skip_cooldown: float = 0.18,
        stage2_cooldown: float = 0.06,
        stage2_bg_cooldown: float = 0.25,
        reward_cooldown: float = 0.40,
        max_reward_presses: int = 5,
    ):
        self._vision = vision
        self.require_menu_gate = bool(require_menu_gate)
        self.cook_menu_arm_window = float(cook_menu_arm_window)
        self.post_skip_window = float(post_skip_window)
        self.reward_close_window = float(reward_close_window)
        self.reward_fade_hold = float(reward_fade_hold)
        self.skip_cooldown = float(skip_cooldown)
        self.stage2_cooldown = float(stage2_cooldown)
        self.stage2_bg_cooldown = float(stage2_bg_cooldown)
        self.reward_cooldown = float(reward_cooldown)
        self.max_reward_presses = int(max_reward_presses)
        self.phase: str = "idle"  # "idle" | "stage2" | "reward_closing"
        self._cook_menu_armed_until: float = 0.0
        self._armed_until: float = 0.0
        self._reward_miss: int = 0
        self._reward_presses: int = 0
        self._reward_fade_since: float | None = None

    @property
    def active(self) -> bool:
        return self.phase != "idle"

    def arm_from_cook_menu(self, now: float) -> None:
        self._cook_menu_armed_until = now + self.cook_menu_arm_window

    def is_menu_armed(self, now: float) -> bool:
        return (not self.require_menu_gate) or (now <= self._cook_menu_armed_until)

    def _disarm_sequence(self) -> None:
        self.phase = "idle"
        self._armed_until = 0.0
        self._reward_miss = 0
        self._reward_presses = 0
        self._reward_fade_since = None

    def reset(self) -> None:
        self._disarm_sequence()
        self._cook_menu_armed_until = 0.0

    def step(
        self,
        frame: Frame,
        now: float,
        *,
        tab_visible: bool = False,
        foreground: bool = True,
        dialogue_active: bool = False,
        allow_standalone_reward: bool = False,
        check_menu_guards: bool = True,
    ) -> CookingStepDecision:
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return CookingStepDecision("none", self.phase)

        if dialogue_active:
            if self.phase != "idle" and now > self._armed_until:
                self._disarm_sequence()
            return CookingStepDecision("none", self.phase)

        if tab_visible:
            was_active = self.phase != "idle"
            self.reset()
            return CookingStepDecision("none", "done" if was_active else "idle")

        if self._cook_menu_armed_until > 0.0 and now > self._cook_menu_armed_until:
            self._cook_menu_armed_until = 0.0

        # Detect cooking recipe screen (`开始烹饪` or `探索菜肴`) to BOTH arm Stage 1 entry
        # AND immediately disarm any active Stage 2/3 state when returning to the stove menu
        # (including recipe exploration flows that skip Stage 3 `获得物品` entirely).
        if check_menu_guards:
            if (
                self._vision.detect_cook_button(frame) is not None
                or self._vision.detect_explore_button(frame) is not None
            ):
                was_active = self.phase != "idle"
                self._disarm_sequence()
                self.arm_from_cook_menu(now)
                return CookingStepDecision("none", "done" if was_active else "cook_menu")
            if (self.phase != "idle" or self._cook_menu_armed_until > 0.0) and (
                self._vision.detect_high_quality_warning(frame) is not None
            ):
                was_active = self.phase != "idle"
                self._disarm_sequence()
                self.arm_from_cook_menu(now)
                return CookingStepDecision("none", "done" if was_active else "cook_menu")

        # Stage 1: `[Esc] 跳过 ⏭` is strictly gated on prior cooking-menu detection (or active sequence).
        if self.phase != "idle" or self.is_menu_armed(now):
            skip_hit = self._vision.detect_skip(frame)
            if skip_hit is not None:
                return CookingStepDecision(
                    "esc",
                    "skip",
                    cooldown=self.skip_cooldown,
                    primary_score=skip_hit.primary_score,
                    secondary_score=skip_hit.secondary_score,
                )

        if self.phase == "idle":
            if allow_standalone_reward and self.is_menu_armed(now):
                rew_hit = self._vision.detect_reward(frame)
                if rew_hit is not None:
                    self._reward_fade_since = None
                    return CookingStepDecision(
                        "esc",
                        "reward",
                        cooldown=self.reward_cooldown,
                        primary_score=rew_hit.primary_score,
                        secondary_score=rew_hit.secondary_score,
                    )
                title_score = self._vision.detect_reward_title(frame)
                if title_score is not None:
                    if self._reward_fade_since is None:
                        self._reward_fade_since = now
                    if (now - self._reward_fade_since) < self.reward_fade_hold:
                        return CookingStepDecision("none", "reward_fade", primary_score=title_score)
                    return CookingStepDecision(
                        "esc",
                        "reward",
                        cooldown=self.reward_cooldown,
                        primary_score=title_score,
                        secondary_score=0.0,
                    )
                self._reward_fade_since = None
            else:
                self._reward_fade_since = None
            return CookingStepDecision("none", "idle")

        if now > self._armed_until:
            self._disarm_sequence()
            return CookingStepDecision("none", "done")

        # Stage 3: full `获得物品` + `点击屏幕继续` screen.
        rew_hit = self._vision.detect_reward(frame)
        if rew_hit is not None:
            if self.phase == "reward_closing" and self._reward_presses >= self.max_reward_presses:
                self._disarm_sequence()
                return CookingStepDecision("none", "done")
            return CookingStepDecision(
                "esc",
                "reward",
                cooldown=self.reward_cooldown,
                primary_score=rew_hit.primary_score,
                secondary_score=rew_hit.secondary_score,
            )

        # Once Stage 3 has been pressed, never revert to blind Stage 2 Esc spam.
        if self.phase == "reward_closing":
            self._reward_miss += 1
            if self._reward_miss >= 2:
                self._disarm_sequence()
                return CookingStepDecision("none", "done")
            return CookingStepDecision("none", "reward_closing")

        # Stage 2 (`post_skip`): pause briefly if the golden `获得物品` banner is already fading in,
        # so blind Esc does not accidentally dismiss Stage 3 before transitioning to `reward_closing`.
        title_score = self._vision.detect_reward_title(frame)
        if title_score is not None:
            if self._reward_fade_since is None:
                self._reward_fade_since = now
            if (now - self._reward_fade_since) < self.reward_fade_hold:
                return CookingStepDecision("none", "reward_fade", primary_score=title_score)
            return CookingStepDecision(
                "esc",
                "reward",
                cooldown=self.reward_cooldown,
                primary_score=title_score,
                secondary_score=0.0,
            )
        self._reward_fade_since = None

        # Unconditional Stage 2 rapid Esc acceleration (normal showcase / 大成功 / 烹饪失败 / 升级).
        cd = self.stage2_cooldown if foreground else self.stage2_bg_cooldown
        return CookingStepDecision(
            "esc",
            "stage2",
            cooldown=cd,
            primary_score=1.0,
            secondary_score=1.0,
        )

    def on_acted(self, decision: CookingStepDecision, now: float) -> None:
        if decision.action != "esc":
            return
        if decision.kind == "skip":
            self.phase = "stage2"
            self._armed_until = now + self.post_skip_window
            self._reward_miss = 0
            self._reward_presses = 0
            self._reward_fade_since = None
        elif decision.kind == "reward":
            if self.phase != "reward_closing":
                self.phase = "reward_closing"
                self._armed_until = now + self.reward_close_window
                self._reward_presses = 1
            else:
                self._reward_presses += 1
            self._reward_miss = 0
            self._reward_fade_since = None
            # Keep the cooking-menu gate warm briefly for fast back-to-back dishes
            # (still cleared immediately if the user exits to the 3D world).
            self._cook_menu_armed_until = max(
                self._cook_menu_armed_until,
                now + self.cook_menu_arm_window,
            )
        elif decision.kind == "stage2":
            self.phase = "stage2"
            self._reward_fade_since = None
