"""Resident assist loop for 《星布谷地》(Petit Planet), starting with auto-dialogue.

Design follows MaaNikki's resident exploration architecture:
- Uses `ForegroundSession.coalesce_stop_queries()` and `background_observation()` so
  switching away from the game never triggers focus-loss popups or steals focus.
- Runs on a lightweight `PeriodicSchedule` (0.20s foreground / 0.50s background
  when idle, temporarily boosting to 0.05s foreground / 0.10s background once
  dialogue triggers until the dialogue bubble disappears).
- Detects 《星布谷地》's exact dialogue bubble (warm cream interior + text +
  top-right `”` watermark), pauses immediately whenever right-side charcoal
  dialogue choice pills or the bottom 3-dot waiting indicator (`○ ○ ○`) are
  present, and advances both:
  1. Ready lines (bouncing cream/gold teardrop), and
  2. Typing-in-progress lines (no bottom indicator yet) to speed up text reveal.
"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
import random
import re
import time as wall_time
from typing import TYPE_CHECKING

import cv2
import numpy as np

from maapetit.agent.img_types import F32Array, Frame, I16Array, MaskBool
from maapetit.agent.client_config import node_action_params
from maapetit.agent.daily.catalog import DEFAULT_DIALOGUE_CHOICE_BLACKLIST
from maapetit.agent.daily.runtime import OCRHit, RESOURCE, Runtime
from maapetit.agent.game_keys import Binding
from maapetit.agent.game_view import (
    DisplayProfile,
    GameFrameSizeError,
    panel_x,
    require_game_frame,
    scale_bottom_anchored_roi,
)
from maapetit.agent.mouse_guard import has_unmodified_key_down, is_any_key_down
from maapetit.agent.navigation.beacon_nav import VK_LSHIFT, sprint_button_state
from maapetit.agent.navigation.controller import ForegroundInput, scroll_controller, swipe_controller
from maapetit.agent.navigation.models import GameWindowClosed
from maapetit.agent.scheduling import PeriodicSchedule
from maapetit.agent.task_control import TaskStopped, active_session
from maapetit.agent.vision import anisotropic_scale

if TYPE_CHECKING:
    from maapetit.agent.claim_assist import CollectionAssistVision
    from maapetit.agent.coastal_vision import CoastalVision
    from maapetit.agent.cooking_vision import CookingVision
    from maapetit.agent.crafting_vision import CraftingVision
    from maapetit.agent.fishing_vision import FishingVision
    from maapetit.agent.food_vision import FoodVision
    from maapetit.agent.rhythm_vision import RhythmVision
    from maapetit.agent.tongs_vision import BugNetVision, TongsVision


# Normalized 1280x720 ROIs calibrated from launch-day 《星布谷地》 screenshots.
# Dialogue bubble interior: warm cream rounded box.
BUBBLE_INTERIOR_ROI = (360, 535, 560, 145)
# Subtle quotation mark watermark on the top-right shoulder of the dialogue bubble.
QUOTE_ROI = (890, 512, 52, 42)
# Right-side column where dialogue choice capsules appear (supports 1-6+ stacked options).
CHOICE_ROI = (820, 60, 420, 430)
# Bouncing teardrop indicator (cream hollow peak at y=690..705, golden dip at y=696..711).
ARROW_ROI = (615, 682, 50, 36)
# Closing-line 3 golden dots indicator (centered at x=618..664, y=669..685).
DOTS_ROI = (605, 662, 70, 33)

MIN_BUBBLE_CREAM_RATIO = 0.62
MIN_BUBBLE_TEXT_RATIO = 0.003

QUOTE_SQ_THRESHOLD = 0.95
QUOTE_CC_THRESHOLD = 0.88
ARROW_SQ_THRESHOLD = 0.91
ARROW_CC_THRESHOLD = 0.72
DOTS_SQ_THRESHOLD = 0.91
DOTS_CC_THRESHOLD = 0.75

# Calibrated 1280x720 ROIs for `[F]` interact prompt column (actual game labels from TagButtonInfoData).
INTERACT_F_ROI = (830, 340, 50, 180)
# Broader ROI & fade-tolerant SQ floor used only while suppressing dialogue detection when
# overworld `[F]` prompts (possibly stacked or mid fade-in) overlap `CHOICE_ROI`.
DIALOGUE_INTERACT_F_ROI = (820, 220, 70, 300)
PICKUP_PILL_X = 865
PICKUP_PILL_W = 220
INTERACT_F_CC_THRESHOLD = 0.84
INTERACT_F_SQ_THRESHOLD = 0.86
DIALOGUE_INTERACT_F_SQ_THRESHOLD = 0.80
PICKUP_TEXT_CC_THRESHOLD = 0.86
PICKUP_TEXT_SQ_THRESHOLD = 0.88
PICKUP_LABEL_PICK = "拾取"
PICKUP_LABEL_HARVEST = "采摘"
PICKUP_LABEL_SNOWBALL = "拾取雪球"
PICKUP_LABEL_OPEN = "打开"
DEFAULT_PICKUP_EXACT_LABELS: tuple[str, ...] = (PICKUP_LABEL_PICK,)
_KEYWORD_SPLIT_RE = re.compile(r"[,，、;；\s]+")
_PICKUP_SEP_RE = re.compile(r"[\s·•:：]+")
_CHOICE_NORM_RE = re.compile(r"[\s·•:：，,。.!！?？~～…]+")


def _normalize_pickup_text(text: str) -> str:
    return _PICKUP_SEP_RE.sub("", text or "")


def _normalize_choice_text(text: str) -> str:
    return _CHOICE_NORM_RE.sub("", text or "")


def parse_pickup_keywords(raw: str | Iterable[str] | None) -> tuple[str, ...]:
    """Parse comma/space/顿号-separated pickup filter keywords into a deduplicated tuple."""
    if raw is None:
        return ()
    tokens = _KEYWORD_SPLIT_RE.split(raw) if isinstance(raw, str) else list(raw)
    result: list[str] = []
    seen: set[str] = set()
    for token in tokens:
        if not isinstance(token, str):
            continue
        cleaned = _normalize_pickup_text(token)
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return tuple(result)


def parse_dialogue_choice_keywords(raw: str | Iterable[str] | None) -> tuple[str, ...]:
    """Parse comma/space/顿号-separated dialogue-choice blacklist keywords into a deduplicated tuple."""
    if raw is None:
        return ()
    tokens = _KEYWORD_SPLIT_RE.split(raw) if isinstance(raw, str) else list(raw)
    result: list[str] = []
    seen: set[str] = set()
    for token in tokens:
        if not isinstance(token, str):
            continue
        cleaned = _normalize_choice_text(token)
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return tuple(result)


def match_dialogue_choice_blacklist(
    texts: Iterable[str],
    blacklist: Iterable[str],
) -> str | None:
    """Return the first blacklisted keyword hit by any visible choice text line, else None."""
    norm_rules = [(nkw, kw) for kw in blacklist if (nkw := _normalize_choice_text(kw))]
    if not norm_rules:
        return None
    for text in texts:
        norm = _normalize_choice_text(text)
        if not norm:
            continue
        for nkw, raw in norm_rules:
            if nkw in norm:
                return raw
    return None


def choice_menu_roi(
    choice_boxes: Iterable[tuple[int, int, int, int]],
    fallback: tuple[int, int, int, int] = CHOICE_ROI,
    *,
    pad: int = 6,
) -> tuple[int, int, int, int]:
    """Build a tight 1280x720 OCR ROI spanning all detected choice capsules."""
    boxes = [b for b in choice_boxes if b[2] > 0 and b[3] > 0]
    if not boxes:
        return fallback
    x0 = max(0, min(b[0] for b in boxes) - pad)
    y0 = max(0, min(b[1] for b in boxes) - pad)
    x1 = min(1280, max(b[0] + b[2] for b in boxes) + pad)
    y1 = min(720, max(b[1] + b[3] for b in boxes) + pad)
    if x1 <= x0 or y1 <= y0:
        return fallback
    return (int(x0), int(y0), int(x1 - x0), int(y1 - y0))


@dataclass
class _AssistFrameCache:
    tab_visible_resolved: bool = False
    tab_visible_value: bool | None = None
    yellow_candidates: list[tuple[int, int, int, int]] | None = None
    eat_checked: bool = False
    eat_blocks_stamina_tools: bool = False

    def get_tab_visible(self, resolve: Callable[[], bool | None]) -> bool | None:
        if not self.tab_visible_resolved:
            self.tab_visible_value = resolve()
            self.tab_visible_resolved = True
        return self.tab_visible_value

    def get_yellow_candidates(
        self,
        resolve: Callable[[], list[tuple[int, int, int, int]]],
    ) -> list[tuple[int, int, int, int]]:
        if self.yellow_candidates is None:
            self.yellow_candidates = resolve()
        return self.yellow_candidates

    def begin_eat_check(self, initial_blocked: bool) -> None:
        self.eat_checked = False
        self.eat_blocks_stamina_tools = initial_blocked

    def mark_eat_checked(self) -> None:
        self.eat_checked = True

    def set_eat_blocked(self, blocked: bool) -> None:
        self.eat_blocks_stamina_tools = blocked


@dataclass
class _ChoiceMenuCache:
    sig: I16Array | None = None
    matched: str | None = None
    empty_streak: int = 0
    logged_kw: str | None = None
    settle_boxes: tuple[tuple[int, int, int, int], ...] | None = None

    def reset(self) -> None:
        self.sig = None
        self.matched = None
        self.empty_streak = 0
        self.logged_kw = None
        self.settle_boxes = None


@dataclass(frozen=True)
class PickupHit:
    kind: str  # "template" | "ocr"
    label: str


class PickupDetector:
    """Fast (<0.5ms) detector for 《星布谷地》 `[F]` interact prompts with sub-toggle & keyword filtering."""

    def __init__(
        self,
        image_root: Path = RESOURCE / "image" / "exploration",
        *,
        exact_labels: Iterable[str] = DEFAULT_PICKUP_EXACT_LABELS,
        blacklist: Iterable[str] = (),
        extra_whitelist: Iterable[str] = (),
        horizontal_scale_fn: Callable[[], float] | None = None,
    ):
        self._image_root = image_root
        self._f_tpl = self._load_bgr("interact_f.png")
        self._pickup_tpl = self._load_bgr("pickup_text.png")
        self._horizontal_scale_fn = horizontal_scale_fn
        self._scaled_templates: dict[float, tuple[Frame | None, Frame | None]] = {}
        self._exact_labels: tuple[str, ...] = ()
        self._blacklist: tuple[str, ...] = ()
        self._extra_whitelist: tuple[str, ...] = ()
        self._last_rejected_sig: I16Array | None = None
        self._last_rejected_at: float = 0.0
        self.configure_filter(
            exact_labels=exact_labels,
            blacklist=blacklist,
            extra_whitelist=extra_whitelist,
        )

    def _horizontal_scale(self) -> float:
        if self._horizontal_scale_fn is None:
            return 1.0
        try:
            return min(1.0, max(0.4, float(self._horizontal_scale_fn())))
        except Exception:
            return 1.0

    def _templates(self) -> tuple[Frame | None, Frame | None]:
        """Templates re-baked for the current horizontal squeeze."""
        scale = self._horizontal_scale()
        cached = self._scaled_templates.get(scale)
        if cached is not None:
            return cached
        pair = (
            anisotropic_scale(self._f_tpl, scale_x=scale) if self._f_tpl is not None else None,
            anisotropic_scale(self._pickup_tpl, scale_x=scale) if self._pickup_tpl is not None else None,
        )
        self._scaled_templates[scale] = pair
        return pair

    def configure_filter(
        self,
        *,
        exact_labels: Iterable[str] = DEFAULT_PICKUP_EXACT_LABELS,
        blacklist: Iterable[str] = (),
        extra_whitelist: Iterable[str] = (),
    ) -> None:
        self._exact_labels = parse_pickup_keywords(exact_labels)
        self._blacklist = parse_pickup_keywords(blacklist)
        self._extra_whitelist = parse_pickup_keywords(extra_whitelist)
        self.reset_cache()

    @property
    def exact_labels(self) -> tuple[str, ...]:
        return self._exact_labels

    @property
    def blacklist(self) -> tuple[str, ...]:
        return self._blacklist

    @property
    def extra_whitelist(self) -> tuple[str, ...]:
        return self._extra_whitelist

    def is_blacklisted(self, label: str) -> bool:
        norm = _normalize_pickup_text(label)
        return bool(norm) and any(bad in norm for bad in self._blacklist)

    def is_whitelisted(self, label: str) -> bool:
        norm = _normalize_pickup_text(label)
        if not norm or self.is_blacklisted(norm):
            return False
        if norm in self._exact_labels:
            return True
        return any(kw in norm for kw in self._extra_whitelist)

    def _load_bgr(self, filename: str) -> Frame | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
        return np.ascontiguousarray(raw) if raw is not None and raw.ndim == 3 else None

    @property
    def ready(self) -> bool:
        return self._f_tpl is not None or self._pickup_tpl is not None

    @staticmethod
    def _match_bgr(crop: Frame, tpl: Frame) -> tuple[float, float, int, int]:
        if crop.shape[0] < tpl.shape[0] or crop.shape[1] < tpl.shape[1]:
            return (0.0, 0.0, 0, 0)
        cc_map = cv2.matchTemplate(crop, tpl, cv2.TM_CCOEFF_NORMED)
        _, cc_val, _, cc_loc = cv2.minMaxLoc(cc_map)
        lx, ly = int(cc_loc[0]), int(cc_loc[1])
        patch = crop[ly : ly + tpl.shape[0], lx : lx + tpl.shape[1]]
        sq_val = float(cv2.matchTemplate(patch, tpl, cv2.TM_SQDIFF_NORMED)[0, 0])
        return (1.0 - sq_val, float(cc_val), lx, ly)

    @staticmethod
    def _has_trailing_pill_text(
        crop: Frame, lx: int, ly: int, th: int, *, horizontal_scale: float = 1.0,
    ) -> bool:
        """Return True if the charcoal interact pill continues with text after `拾取`.

        In `pickup_text.png` (80x34), `拾取` spans x=17..55 and x=56..79 is dark charcoal
        fill (~BGR [43, 46, 54]). Checking in-pill columns beyond x=58 distinguishes bare
        `[F] 拾取` (even on bright snow backgrounds) from extended prompts like `[F] 拾取雪球`.
        The column offsets are scaled by `horizontal_scale` because ultrawide narrows the
        pill (and therefore the template) horizontally.
        """
        scale = min(1.0, max(0.4, float(horizontal_scale)))
        x1 = lx + max(1, round(58 * scale))
        x2 = min(crop.shape[1], lx + max(2, round(124 * scale)))
        if x2 - x1 < 8:
            return False
        top = crop[max(0, ly + 1) : min(crop.shape[0], ly + 5), x1:x2]
        bot = crop[max(0, ly + th - 5) : min(crop.shape[0], ly + th - 1), x1:x2]
        mid = crop[max(0, ly + 5) : min(crop.shape[0], ly + th - 5), x1:x2]
        if top.size == 0 or bot.size == 0 or mid.size == 0:
            return False

        def _charcoal_cols(band: Frame) -> MaskBool:
            b = band[:, :, 0].astype(np.int16)
            g = band[:, :, 1].astype(np.int16)
            r = band[:, :, 2].astype(np.int16)
            mask = (np.abs(b - 43) <= 22) & (np.abs(g - 46) <= 22) & (np.abs(r - 54) <= 22)
            return mask.mean(axis=0) >= 0.5

        in_pill_cols = _charcoal_cols(top) & _charcoal_cols(bot)
        if not np.any(in_pill_cols):
            return False
        pill_mid = mid[:, in_pill_cols]
        cream_ink = (
            (pill_mid[:, :, 0] >= 160)
            & (pill_mid[:, :, 1] >= 180)
            & (pill_mid[:, :, 2] >= 185)
        )
        return int(cream_ink.sum()) >= 12

    def _pill_sig(self, frame: Frame, fy: int) -> I16Array:
        y1 = max(0, fy - 20)
        y2 = min(720, fy + 20)
        h_scale = self._horizontal_scale()
        x1 = panel_x(875, h_scale)
        x2 = max(x1 + 1, panel_x(1055, h_scale))
        crop = frame[y1:y2, x1:x2]
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        return cv2.resize(gray, (36, 10), interpolation=cv2.INTER_AREA).astype(np.int16)

    def reset_cache(self) -> None:
        self._last_rejected_sig = None
        self._last_rejected_at = 0.0

    @staticmethod
    def _pill_row_hits(row_hits: list[OCRHit]) -> list[OCRHit]:
        """Keep the leftmost contiguous OCR cluster belonging to the `[F]` interact pill."""
        if len(row_hits) <= 1:
            return row_hits
        pill_hits = [row_hits[0]]
        prev_box = row_hits[0].box
        for hit in row_hits[1:]:
            box = hit.box
            gap = box[0] - (prev_box[0] + prev_box[2])
            if gap > 24:
                break
            pill_hits.append(hit)
            prev_box = box
        return pill_hits

    def detect(self, frame: Frame, runtime: Runtime | None = None) -> PickupHit | None:
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return None
        if not self._exact_labels and not self._extra_whitelist:
            return None

        fy = 445
        f_matched = False
        h_scale = self._horizontal_scale()
        f_tpl, pickup_tpl = self._templates()
        if f_tpl is not None:
            fx, fy0, fw, fh = INTERACT_F_ROI
            fx0 = panel_x(fx, h_scale)
            fx1 = max(fx0 + 1, panel_x(fx + fw, h_scale))
            sq_f, cc_f, _, ly = self._match_bgr(frame[fy0 : fy0 + fh, fx0:fx1], f_tpl)
            if cc_f < INTERACT_F_CC_THRESHOLD or sq_f < INTERACT_F_SQ_THRESHOLD:
                self.reset_cache()
                return None
            fy = fy0 + ly + f_tpl.shape[0] // 2
            f_matched = True

        # Fast template path (<0.4ms) for bare `[F] 拾取` only; extended labels like `[F] 拾取雪球`
        # carry trailing cream ink inside the pill and must fall through to exact OCR evaluation.
        if pickup_tpl is not None and self.is_whitelisted(PICKUP_LABEL_PICK):
            ry = max(0, fy - 26)
            rh = min(52, 720 - ry)
            px0 = panel_x(PICKUP_PILL_X, h_scale)
            px1 = max(px0 + 1, panel_x(PICKUP_PILL_X + PICKUP_PILL_W, h_scale))
            crop = frame[ry : ry + rh, px0:px1]
            sq_p, cc_p, lx_p, ly_p = self._match_bgr(crop, pickup_tpl)
            if (
                cc_p >= PICKUP_TEXT_CC_THRESHOLD
                and sq_p >= PICKUP_TEXT_SQ_THRESHOLD
                and not self._has_trailing_pill_text(
                    crop, lx_p, ly_p, pickup_tpl.shape[0], horizontal_scale=h_scale
                )
            ):
                self.reset_cache()
                return PickupHit("template", PICKUP_LABEL_PICK)

        # Safe OCR fallback ONLY when `[F]` badge is confirmed and pill changed since last rejected prompt.
        if f_matched and runtime is not None:
            now = wall_time.monotonic()
            sig = self._pill_sig(frame, fy)
            if (
                self._last_rejected_sig is not None
                and (now - self._last_rejected_at) < 1.5
                and float(np.abs(sig - self._last_rejected_sig).mean()) < 4.5
            ):
                return None
            ocr_y = max(0, fy - 24)
            ocr_h = min(48, 720 - ocr_y)
            hits = runtime.ocr(roi=(875, ocr_y, 195, ocr_h), frame=frame)
            row_hits = [
                h
                for h in hits
                if h.text.strip() and abs((h.box[1] + h.box[3] / 2.0) - fy) <= 18.0
            ]
            row_hits.sort(key=lambda h: h.box[0])
            pill_hits = self._pill_row_hits(row_hits)
            combined_label = _normalize_pickup_text("".join(h.text for h in pill_hits))
            if combined_label and (
                self.is_blacklisted(combined_label)
                or any(self.is_blacklisted(h.text) for h in pill_hits)
            ):
                self._last_rejected_sig = sig
                self._last_rejected_at = now
                return None
            if combined_label and self.is_whitelisted(combined_label):
                self.reset_cache()
                return PickupHit("ocr", combined_label)
            self._last_rejected_sig = sig
            self._last_rejected_at = now
        return None


@dataclass(frozen=True)
class DialogueHit:
    kind: str  # "choice" | "teardrop" | "typing" | "waiting"
    template: str
    sq_score: float
    cc_score: float
    box: tuple[int, int, int, int] | None = None
    choice_count: int = 0
    choice_boxes: tuple[tuple[int, int, int, int], ...] = ()


class DialogueDetector:
    """Fast (~1ms) background-invariant detector for 《星布谷地》 dialogue states."""

    def __init__(
        self,
        image_root: Path = RESOURCE / "image" / "dialogue",
        *,
        vertical_scale_fn: Callable[[], float] | None = None,
        horizontal_scale_fn: Callable[[], float] | None = None,
    ):
        self._image_root = image_root
        self._vertical_scale_fn = vertical_scale_fn
        self._horizontal_scale_fn = horizontal_scale_fn
        self._quote_template: tuple[str, Frame, Frame] | None = None
        self._arrow_templates: list[tuple[str, Frame, Frame]] = []
        self._dots_templates: list[tuple[str, Frame, Frame]] = []
        self._interact_f_template: Frame | None = None
        self._scaled_interact_f: dict[float, Frame] = {}
        self._scaled_templates: dict[
            tuple[float, float],
            tuple[
                tuple[str, Frame, Frame] | None,
                list[tuple[str, Frame, Frame]],
                list[tuple[str, Frame, Frame]],
            ],
        ] = {}
        self._load_templates()

    def _load_one(self, filename: str) -> tuple[str, Frame, Frame] | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_UNCHANGED)
        if raw is None or raw.ndim != 3:
            return None
        if raw.shape[2] == 4:
            bgr = np.ascontiguousarray(raw[:, :, :3])
            alpha = np.ascontiguousarray(raw[:, :, 3])
        else:
            bgr = np.ascontiguousarray(raw[:, :, :3])
            alpha = np.full(bgr.shape[:2], 255, dtype=np.uint8)
        return (filename, bgr, alpha)

    def _load_templates(self) -> None:
        self._quote_template = self._load_one("bubble_quote.png")
        for name in ("continue_cream.png", "continue_gold.png"):
            item = self._load_one(name)
            if item is not None:
                self._arrow_templates.append(item)
        item = self._load_one("continue_dots.png")
        if item is not None:
            self._dots_templates.append(item)
        f_path = self._image_root.parent / "exploration" / "interact_f.png"
        if f_path.is_file():
            raw = cv2.imdecode(np.fromfile(str(f_path), dtype=np.uint8), cv2.IMREAD_COLOR)
            if raw is not None and raw.ndim == 3:
                self._interact_f_template = np.ascontiguousarray(raw)

    def _resolve_vertical_scale(self, vertical_scale: float | None) -> float:
        if vertical_scale is None:
            scale_fn = self._vertical_scale_fn
            vertical_scale = scale_fn() if scale_fn is not None else 1.0
        v = max(0.5, min(1.5, float(vertical_scale)))
        return 1.0 if abs(v - 1.0) < 1e-4 else round(v, 4)

    def _resolve_horizontal_scale(self, horizontal_scale: float | None = None) -> float:
        if horizontal_scale is None:
            scale_fn = self._horizontal_scale_fn
            try:
                value = float(scale_fn()) if scale_fn is not None else 1.0
            except Exception:
                return 1.0
        else:
            try:
                value = float(horizontal_scale)
            except Exception:
                return 1.0
        return value if 0.2 <= value <= 1.0 else 1.0

    @staticmethod
    def _scale_template_vertical(
        item: tuple[str, Frame, Frame],
        vertical_scale: float,
        horizontal_scale: float = 1.0,
    ) -> tuple[str, Frame, Frame]:
        name, bgr, alpha = item
        if abs(vertical_scale - 1.0) < 1e-6 and abs(horizontal_scale - 1.0) < 1e-6:
            return item
        th, tw = bgr.shape[:2]
        sh = max(2, int(round(th * vertical_scale)))
        sw = max(2, int(round(tw * horizontal_scale)))
        if sh == th and sw == tw:
            return item
        interp = cv2.INTER_AREA if (sh < th or sw < tw) else cv2.INTER_LINEAR
        # Premultiply BGR by alpha before resizing so unmasked transparent border
        # pixels cannot bleed into edge weights of subtle watermarks like `bubble_quote.png`.
        af = (alpha.astype(np.float32) / 255.0)[:, :, None]
        premul = cv2.resize(bgr.astype(np.float32) * af, (sw, sh), interpolation=interp)
        ra_f = cv2.resize(af[:, :, 0], (sw, sh), interpolation=interp)
        safe_a = np.where(ra_f > 1e-4, ra_f, 1.0)[:, :, None]
        sbgr = np.clip(np.round(premul / safe_a), 0, 255).astype(np.uint8)
        salpha = np.where(ra_f >= 0.75, 255, 0).astype(np.uint8)
        if not np.any(salpha):
            salpha = np.where(ra_f >= 0.5, 255, 0).astype(np.uint8)
        return (name, np.ascontiguousarray(sbgr), np.ascontiguousarray(salpha))

    def _templates_for_scale(
        self,
        vertical_scale: float,
        *,
        horizontal_scale: float | None = None,
    ) -> tuple[
        tuple[str, Frame, Frame] | None,
        list[tuple[str, Frame, Frame]],
        list[tuple[str, Frame, Frame]],
    ]:
        h_scale = self._resolve_horizontal_scale(horizontal_scale)
        if abs(vertical_scale - 1.0) < 1e-6 and abs(h_scale - 1.0) < 1e-6:
            return (self._quote_template, self._arrow_templates, self._dots_templates)
        key = (vertical_scale, round(h_scale, 4))
        cache = self._scaled_templates
        cached = cache.get(key)
        if cached is not None:
            return cached
        quote = (
            self._scale_template_vertical(self._quote_template, vertical_scale, h_scale)
            if self._quote_template is not None
            else None
        )
        arrows = [
            self._scale_template_vertical(item, vertical_scale, h_scale)
            for item in self._arrow_templates
        ]
        dots = [
            self._scale_template_vertical(item, vertical_scale, h_scale)
            for item in self._dots_templates
        ]
        scaled = (quote, arrows, dots)
        if len(cache) >= 8:
            cache.clear()
        cache[key] = scaled
        return scaled

    @property
    def ready(self) -> bool:
        return bool(self._quote_template or self._arrow_templates or self._dots_templates)

    @staticmethod
    def _match_masked(crop: Frame, bgr: Frame, alpha: Frame) -> tuple[float, float]:
        if crop.shape[0] < bgr.shape[0] or crop.shape[1] < bgr.shape[1]:
            return (0.0, 0.0)
        sq_res = cv2.matchTemplate(crop, bgr, cv2.TM_SQDIFF_NORMED, mask=alpha)
        sq_score = 1.0 - float(cv2.minMaxLoc(sq_res)[0])
        cc_res = cv2.matchTemplate(crop, bgr, cv2.TM_CCOEFF_NORMED, mask=alpha)
        cc_res = np.nan_to_num(cc_res, nan=0.0, posinf=0.0, neginf=0.0)
        cc_score = float(cv2.minMaxLoc(cc_res)[1])
        return (sq_score, cc_score)

    def _match_bubble_quote(
        self,
        frame: Frame,
        *,
        vertical_scale: float = 1.0,
        horizontal_scale: float | None = None,
    ) -> tuple[float, float] | None:
        quote_tpl, _, _ = self._templates_for_scale(vertical_scale, horizontal_scale=horizontal_scale)
        if quote_tpl is None:
            return None
        qx, qy, qw, qh = scale_bottom_anchored_roi(QUOTE_ROI, vertical_scale, pad_y=4)
        crop = frame[qy : qy + qh, qx : qx + qw]
        _, bgr, alpha = quote_tpl
        sq, cc = self._match_masked(crop, bgr, alpha)
        if sq >= QUOTE_SQ_THRESHOLD and cc >= QUOTE_CC_THRESHOLD:
            return (sq, cc)
        return None

    @staticmethod
    def _has_cream_bubble_body(frame: Frame, *, vertical_scale: float = 1.0) -> bool:
        x, y, w, h = scale_bottom_anchored_roi(BUBBLE_INTERIOR_ROI, vertical_scale)
        box = frame[y : y + h, x : x + w]
        b = box[:, :, 0].astype(np.int16)
        g = box[:, :, 1].astype(np.int16)
        r = box[:, :, 2].astype(np.int16)
        # Warm cream background (median BGR ~ [212, 234, 236]).
        cream = (
            (b >= 190) & (b <= 238)
            & (g >= 215) & (g <= 252)
            & (r >= 220) & (r <= 254)
            & (r >= b + 10)
        )
        if float(cream.mean()) < MIN_BUBBLE_CREAM_RATIO:
            return False
        # Accept any colored narration/dialogue text (dark brown, warm light brown,
        # green, cyan, gold) by measuring non-cream ink pixels inside the bubble.
        ink = np.maximum(np.maximum(np.abs(b - 212), np.abs(g - 234)), np.abs(r - 236)) > 35
        return float(ink.mean()) >= MIN_BUBBLE_TEXT_RATIO

    @staticmethod
    def _extract_pill_boxes(
        mask: Frame,
        *,
        min_h: int,
        max_h: int,
        min_w: int = 85,
        min_row_px: int = 32,
    ) -> list[tuple[int, int, int, int]]:
        """Extract capsule bounding boxes from a flat UI-color mask, splitting thin 3D-scenery bridges."""
        count, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
        boxes: list[tuple[int, int, int, int]] = []
        for i in range(1, count):
            x, y, w, h, area = stats[i]
            if w < min_w:
                continue
            if min_h <= h <= max_h and area / float(w * h) >= 0.50:
                boxes.append((int(x), int(y), int(w), int(h)))
                continue
            if h > max_h or area / float(w * h) < 0.50:
                # Shaded 3D scenery (e.g. dark wall shadows behind shop options) can produce a
                # narrow vertical iso-contour ribbon bridging stacked pills or merging a pill into
                # the background. Prune narrow bridge rows inside this component and re-segment.
                comp = labels[y : y + h, x : x + w] == i
                thin_rows = comp.sum(axis=1) < min_row_px
                if not np.any(thin_rows):
                    continue
                pruned = comp.astype(np.uint8)
                pruned[thin_rows, :] = 0
                sub_count, _, sub_stats, _ = cv2.connectedComponentsWithStats(pruned)
                for j in range(1, sub_count):
                    sx, sy, sw, sh, sarea = sub_stats[j]
                    if sw >= min_w and min_h <= sh <= max_h and sarea / float(sw * sh) >= 0.50:
                        boxes.append((int(x + sx), int(y + sy), int(sw), int(sh)))
        return boxes

    @classmethod
    def _find_choice_pills(
        cls,
        frame: Frame,
        *,
        vertical_scale: float = 1.0,
        horizontal_scale: float = 1.0,
    ) -> list[tuple[int, int, int, int]]:
        """Detect right-side dialogue choice capsules (golden quest pills & charcoal normal pills).

        Golden quest pills (solid BGR ~ [106, 211, 244] with dark text) are prioritized
        ahead of charcoal normal pills (solid BGR ~ [42, 46, 53] with white text).
        """
        cx, cy, cw, ch = CHOICE_ROI
        h_scale = min(1.0, max(0.4, float(horizontal_scale)))
        if h_scale < 0.999:
            left = min(cx, panel_x(cx, h_scale))
            right = max(cx + cw, panel_x(cx + cw, h_scale))
            cx, cw = left, right - left
        roi = frame[cy : cy + ch, cx : cx + cw]
        b = roi[:, :, 0].astype(np.int16)
        g = roi[:, :, 1].astype(np.int16)
        r = roi[:, :, 2].astype(np.int16)
        min_h = max(20, int(round(30 * vertical_scale)))
        max_h = max(min_h + 10, int(round(96 * vertical_scale)))
        min_w = max(50, int(round(85 * h_scale)))
        min_row_px = max(20, int(round(32 * h_scale)))
        found: list[tuple[int, int, int, int, int]] = []

        # 1. Golden quest / task completion pills (e.g. "家具做好了！", "关于友邻服饰。").
        # Tight tolerance (±4 around flat UI fill [106, 211, 244]) keeps the capsule cleanly
        # separated from shaded yellow 3D scenery (like cottage doors) behind it.
        gold = ((np.abs(b - 106) <= 4) & (np.abs(g - 211) <= 4) & (np.abs(r - 244) <= 4)).astype(np.uint8)
        for x, y, w, h in cls._extract_pill_boxes(gold, min_h=min_h, max_h=max_h, min_w=min_w, min_row_px=min_row_px):
            patch = roi[y : y + h, x : x + w]
            dark = (patch[:, :, 0] < 120) & (patch[:, :, 1] < 120) & (patch[:, :, 2] < 130)
            if float(dark.mean()) >= 0.015:
                found.append((0, int(x + cx), int(y + cy), int(w), int(h)))

        # 2. Standard charcoal choice pills (1-line and 2-line).
        # Tight tolerance (±5 around flat UI fill [42, 46, 53]) plus thin-bridge pruning keeps
        # stacked choice pills cleanly separated from dark shaded 3D interiors (e.g. Glen's shop).
        charcoal = ((np.abs(b - 42) <= 5) & (np.abs(g - 46) <= 5) & (np.abs(r - 53) <= 5)).astype(np.uint8)
        for x, y, w, h in cls._extract_pill_boxes(charcoal, min_h=min_h, max_h=max_h, min_w=min_w, min_row_px=min_row_px):
            patch = roi[y : y + h, x : x + w]
            white = (patch[:, :, 0] > 190) & (patch[:, :, 1] > 190) & (patch[:, :, 2] > 190)
            if float(white.mean()) >= 0.015:
                found.append((1, int(x + cx), int(y + cy), int(w), int(h)))

        found.sort(key=lambda item: (item[0], item[2]))
        return [(x, y, w, h) for _, x, y, w, h in found]

    def _has_waiting_dots(
        self,
        frame: Frame,
        *,
        vertical_scale: float = 1.0,
        horizontal_scale: float | None = None,
    ) -> bool:
        """Detect the 3-dot waiting wave (`○ ○ ○`) that cannot be sped up with F.

        Uses both animation-invariant blob geometry (3 aligned dots inside the
        blank bottom-center strip of the bubble) and the `continue_dots.png` template.
        """
        bx, by, bw, bh = scale_bottom_anchored_roi((610, 666, 62, 22), vertical_scale, pad_y=3)
        crop = frame[by : by + bh, bx : bx + bw]
        b = crop[:, :, 0].astype(np.int16)
        g = crop[:, :, 1].astype(np.int16)
        r = crop[:, :, 2].astype(np.int16)
        diff = np.maximum(np.maximum(np.abs(b - 212), np.abs(g - 234)), np.abs(r - 236))
        min_dh = max(5, int(round(8 * vertical_scale)))
        max_dh = max(min_dh + 4, int(round(18 * vertical_scale)))
        min_area = max(24, int(round(50 * vertical_scale)))
        count, _, stats, _ = cv2.connectedComponentsWithStats((diff > 25).astype(np.uint8))
        dots = [
            (stats[i][0], stats[i][1], stats[i][2], stats[i][3])
            for i in range(1, count)
            if 8 <= stats[i][2] <= 18 and min_dh <= stats[i][3] <= max_dh and stats[i][4] >= min_area
        ]
        if len(dots) >= 3:
            ys = [d[1] for d in dots]
            if max(ys) - min(ys) <= 4:
                return True

        dx, dy, dw, dh = scale_bottom_anchored_roi(DOTS_ROI, vertical_scale, pad_y=4)
        dots_crop = frame[dy : dy + dh, dx : dx + dw]
        _, _, dots_templates = self._templates_for_scale(vertical_scale, horizontal_scale=horizontal_scale)
        for _, bgr, alpha in dots_templates:
            sq, cc = self._match_masked(dots_crop, bgr, alpha)
            if sq >= DOTS_SQ_THRESHOLD and cc >= DOTS_CC_THRESHOLD:
                return True
        return False

    def _interact_f_for_scale(self, vertical_scale: float) -> Frame | None:
        tpl = self._interact_f_template
        if tpl is None:
            return None
        if abs(vertical_scale - 1.0) < 1e-6:
            return tpl
        cache = self._scaled_interact_f
        cached = cache.get(vertical_scale)
        if cached is not None:
            return cached
        th, tw = tpl.shape[:2]
        sh = max(2, int(round(th * vertical_scale)))
        if sh == th:
            return tpl
        interp = cv2.INTER_AREA if sh < th else cv2.INTER_LINEAR
        scaled = np.ascontiguousarray(cv2.resize(tpl, (tw, sh), interpolation=interp))
        if len(cache) >= 8:
            cache.clear()
        cache[vertical_scale] = scaled
        return scaled

    def _has_interact_f_prompt(self, frame: Frame, *, vertical_scale: float = 1.0) -> bool:
        """Return True when the overworld `[F]` interact prompt is already visible on screen.

        During the closing transition of a neighbor dialogue, the farewell bubble can linger
        for a few frames after overworld `[F] <NeighborName>` reappears inside `CHOICE_ROI`.
        Because world interact prompts never coexist with an active dialogue, suppressing
        detection prevents clicking `[F] <NeighborName>` as a fake choice pill or pressing `F`
        on the fading bubble and immediately re-entering the conversation.
        """
        raw_tpl = self._interact_f_template
        if raw_tpl is None:
            return False
        scaled_tpl = self._interact_f_for_scale(vertical_scale)
        candidates = [scaled_tpl] if scaled_tpl is not None else []
        if raw_tpl is not scaled_tpl:
            candidates.append(raw_tpl)
        fx, fy, fw, fh = DIALOGUE_INTERACT_F_ROI
        crop = frame[fy : fy + fh, fx : fx + fw]
        for tpl in candidates:
            sq, cc, _, _ = PickupDetector._match_bgr(crop, tpl)
            if cc >= INTERACT_F_CC_THRESHOLD and sq >= DIALOGUE_INTERACT_F_SQ_THRESHOLD:
                return True
        return False

    def has_bubble_body(
        self,
        frame: Frame | None,
        *,
        vertical_scale: float | None = None,
    ) -> bool:
        """Return True when the warm-cream dialogue bubble interior with text ink is visible."""
        if frame is None or frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return False
        v_scale = self._resolve_vertical_scale(vertical_scale)
        return self._has_cream_bubble_body(frame, vertical_scale=v_scale)

    def has_overworld_interact_f(
        self,
        frame: Frame | None,
        *,
        vertical_scale: float | None = None,
    ) -> bool:
        """Return True when an overworld `[F]` interact prompt is visible on screen."""
        if frame is None or frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return False
        v_scale = self._resolve_vertical_scale(vertical_scale)
        return self._has_interact_f_prompt(frame, vertical_scale=v_scale)

    def find_choice_pills(
        self,
        frame: Frame | None,
        *,
        vertical_scale: float | None = None,
        horizontal_scale: float | None = None,
    ) -> list[tuple[int, int, int, int]]:
        """Public wrapper for right-side capsule detection with active display scaling applied."""
        if frame is None or frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return []
        v_scale = self._resolve_vertical_scale(vertical_scale)
        h_scale = self._resolve_horizontal_scale(horizontal_scale)
        return self._find_choice_pills(frame, vertical_scale=v_scale, horizontal_scale=h_scale)

    def detect(
        self,
        frame: Frame,
        *,
        include_waiting: bool = False,
        vertical_scale: float | None = None,
        horizontal_scale: float | None = None,
    ) -> DialogueHit | None:
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return None
        v_scale = self._resolve_vertical_scale(vertical_scale)
        h_scale = self._resolve_horizontal_scale(horizontal_scale)
        if not self._has_cream_bubble_body(frame, vertical_scale=v_scale):
            return None
        quote_scores = self._match_bubble_quote(frame, vertical_scale=v_scale, horizontal_scale=h_scale)
        if self._quote_template is not None and quote_scores is None:
            return None
        if self._has_interact_f_prompt(frame, vertical_scale=v_scale):
            return None
        # Return choice pills first so Exploration can click or pause per user setting.
        pills = self._find_choice_pills(frame, vertical_scale=v_scale, horizontal_scale=h_scale)
        if pills:
            return DialogueHit(
                "choice",
                f"choice_{len(pills)}",
                1.0,
                1.0,
                box=pills[0],
                choice_count=len(pills),
                choice_boxes=tuple(pills),
            )
        # Pause cleanly on the 3-dot waiting indicator (`○ ○ ○`).
        if self._has_waiting_dots(frame, vertical_scale=v_scale, horizontal_scale=h_scale):
            if include_waiting:
                return DialogueHit("waiting", "continue_dots.png", 1.0, 1.0)
            return None

        ax, ay, aw, ah = scale_bottom_anchored_roi(ARROW_ROI, v_scale, pad_y=4)
        arrow_crop = frame[ay : ay + ah, ax : ax + aw]
        _, arrow_templates, _ = self._templates_for_scale(v_scale, horizontal_scale=h_scale)
        best_arrow: DialogueHit | None = None
        for name, bgr, alpha in arrow_templates:
            sq, cc = self._match_masked(arrow_crop, bgr, alpha)
            if sq >= ARROW_SQ_THRESHOLD and cc >= ARROW_CC_THRESHOLD:
                hit = DialogueHit("teardrop", name, sq, cc)
                if best_arrow is None or (hit.cc_score, hit.sq_score) > (best_arrow.cc_score, best_arrow.sq_score):
                    best_arrow = hit
        if best_arrow is not None:
            return best_arrow

        # Confirmed dialogue bubble with text, no choice pills, and no 3-dot wait:
        # press advance key to speed up text reveal.
        if quote_scores is not None:
            return DialogueHit("typing", "bubble_quote.png", quote_scores[0], quote_scores[1])
        return None


@dataclass(frozen=True)
class _BubbleTextSig:
    """Fade- and bounce-scale-tolerant ink signature of a dialogue bubble's text."""

    grid: I16Array
    bbox_grid: F32Array | None = None
    bbox_w: int = 0
    bbox_h: int = 0


class Exploration(Runtime):
    """Resident assist runner invoked by `MaaPetit_Exploration`."""

    # Unified harmonic polling grid (0.10s base + 0.035s coalescing) keeps IPC
    # screencaps capped at <=10 Hz when idle even when all assist toggles are enabled.
    # Once auto-dialogue triggers, it temporarily boosts to a harmonic 0.05s (fg) / 0.10s (bg)
    # burst cadence until the dialogue bubble disappears.
    COALESCE_WINDOW = 0.035
    FOREGROUND_INTERVAL = 0.20
    BACKGROUND_INTERVAL = 0.50
    DIALOGUE_ACTIVE_INTERVAL = 0.05
    DIALOGUE_ACTIVE_BG_INTERVAL = 0.10
    DIALOGUE_BURST_GRACE = 0.35
    PICKUP_INTERVAL = 0.20
    PICKUP_COOLDOWN = 0.24
    FISHING_INTERVAL = 0.10
    FISHING_COOLDOWN = 0.80
    AUTO_EAT_INTERVAL = 0.60
    AUTO_EAT_COOLDOWN = 4.20
    AUTO_EAT_REJECTION_CHECK = 0.22
    AUTO_EAT_VERIFY_DELAY = 0.55
    AUTO_EAT_RETRY_COOLDOWN = 1.00
    AUTO_EAT_BACKOFF_STREAK = 4
    AUTO_EAT_GUARD = 2.40
    AUTO_JUMP_INTERVAL = 0.10
    AUTO_JUMP_COOLDOWN = 0.55
    AUTO_SPRINT_INTERVAL = 0.20
    AUTO_SPRINT_COOLDOWN = 1.80
    AUTO_CATCH_INTERVAL = 0.10
    AUTO_CATCH_COOLDOWN = 0.75
    AUTO_BUG_INTERVAL = 0.10
    AUTO_BUG_COOLDOWN = 0.75
    RHYTHM_INTERVAL = 0.10
    RHYTHM_COOLDOWN = 2.0
    COOKING_INTERVAL = 0.20
    COOKING_MENU_INTERVAL = 0.10
    COOKING_ARMED_INTERVAL = 0.05
    COOKING_COOLDOWN = 0.40
    COOKING_SKIP_COOLDOWN = 0.18
    COOKING_STAGE2_COOLDOWN = 0.10
    COOKING_STAGE2_BG_COOLDOWN = 0.25
    COOKING_MENU_ARM_WINDOW = 8.0
    COOKING_POST_SKIP_WINDOW = 10.0
    CRAFTING_INTERVAL = 0.20
    CRAFTING_MENU_INTERVAL = 0.10
    CRAFTING_ARMED_INTERVAL = 0.08
    CRAFTING_COOLDOWN = 0.40
    CRAFTING_SKIP_COOLDOWN = 0.18
    CRAFTING_MENU_ARM_WINDOW = 10.0
    CRAFTING_POST_SKIP_WINDOW = 8.0
    FOOTPRINTS_INTERVAL = 0.60
    FOOTPRINTS_COOLDOWN = 1.60
    ENCYCLOPEDIA_INTERVAL = 0.60
    ENCYCLOPEDIA_COOLDOWN = 1.60
    HARVEST_STATS_INTERVAL = 0.25
    HARVEST_STATS_COOLDOWN = 0.25
    TYPING_COOLDOWN = 0.12
    TEARDROP_COOLDOWN = 0.14
    CHOICE_COOLDOWN = 0.16
    SAME_TEARDROP_RETRY_GUARD = 0.45
    SAME_CHOICE_RETRY_GUARD = 0.48
    PICKUP_MODES = ("tap", "hold", "step_forward")
    PICKUP_MODE_LABELS = {
        "tap": "点按拾取",
        "hold": "长按拾取",
        "step_forward": "向前一步拾取",
    }
    PICKUP_HOLD_SECONDS = 0.65
    PICKUP_STEP_FORWARD_SECONDS = 0.22
    PICKUP_STEP_SETTLE_SECONDS = 0.06

    def __init__(self, context):
        super().__init__(context)
        self._detector = DialogueDetector(
            vertical_scale_fn=lambda: self.capture_vertical_scale,
            horizontal_scale_fn=lambda: self.capture_horizontal_scale,
        )
        self._pickup = PickupDetector(
            horizontal_scale_fn=lambda: self.capture_horizontal_scale,
        )
        self._fishing_vision: FishingVision | None = None
        self._food_vision: FoodVision | None = None
        self._tongs_vision: TongsVision | None = None
        self._bug_vision: BugNetVision | None = None
        self._rhythm_vision: RhythmVision | None = None
        self._cooking_vision: CookingVision | None = None
        self._crafting_vision: CraftingVision | None = None
        self._collection_vision: CollectionAssistVision | None = None
        self._tool_tab_tpl: Frame | None = None
        self._scaled_tool_tab_tpl: dict[float, Frame] = {}
        self._last_frame_size_error: str | None = None
        self._coastal_reticle_checked: bool = False
        self._coastal_reticle_vision: CoastalVision | None = None

    @staticmethod
    def _bubble_text_sig(
        frame: Frame,
        vertical_scale: float = 1.0,
    ) -> _BubbleTextSig | None:
        """Compute a fade- and bounce-scale-invariant ink signature inside the dialogue bubble.

        Measuring BGR deviation from the bubble's own cream median and normalizing
        peak ink contrast prevents alpha-fading closing bubbles from looking like new
        text to `_bubble_text_changed`, while a tight text-bbox normalized ink vector
        prevents the closing spring/bounce scale animation (~2-3% zoom + 1-4px shift)
        from masquerading as a newly typed line.
        """
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return None
        x, y, w, h = scale_bottom_anchored_roi((370, 540, 530, 128), vertical_scale)
        crop = frame[y : y + h, x : x + w]
        bg = np.median(crop[::4, ::4].reshape(-1, 3), axis=0).astype(np.int16)
        ink = np.max(np.abs(crop.astype(np.int16) - bg), axis=2)
        ink_clean = np.maximum(0, ink - 30).astype(np.float32)
        small = cv2.resize(ink_clean, (64, 16), interpolation=cv2.INTER_AREA)
        peak = float(small.max())
        if peak < 2.0:
            grid = np.zeros((16, 64), dtype=np.int16)
        else:
            grid = np.rint(np.clip(small / peak, 0.0, 1.0) * 255.0).astype(np.int16)

        bbox_grid: F32Array | None = None
        bbox_w = 0
        bbox_h = 0
        ink_peak = float(ink_clean.max())
        if ink_peak >= 12.0:
            ys, xs = np.where(ink_clean >= max(10.0, ink_peak * 0.15))
            if ys.size >= 12:
                x0, x1 = int(xs.min()), int(xs.max())
                y0, y1 = int(ys.min()), int(ys.max())
                bbox_w = x1 - x0 + 1
                bbox_h = y1 - y0 + 1
                patch = ink_clean[y0 : y1 + 1, x0 : x1 + 1]
                vec = cv2.resize(patch, (48, 16), interpolation=cv2.INTER_AREA).astype(np.float32).ravel()
                vec = vec - float(vec.mean())
                norm = float(np.linalg.norm(vec))
                if norm > 1e-5:
                    bbox_grid = vec / norm

        return _BubbleTextSig(grid=grid, bbox_grid=bbox_grid, bbox_w=bbox_w, bbox_h=bbox_h)

    @staticmethod
    def _sig_changed(prev: I16Array, curr: I16Array) -> bool:
        return float(np.abs(prev - curr).mean()) >= 3.5

    @staticmethod
    def _bubble_text_changed(
        prev: _BubbleTextSig | I16Array | None,
        curr: _BubbleTextSig | I16Array | None,
    ) -> bool:
        """Detect text changes inside the opaque cream bubble, including short 1-line pages.

        A single short line occupies only ~1.5-2.5% of the bubble interior, so replacing
        Page 1 with a different 1-line Page 2 can produce a whole-box mean diff of ~2.5
        (< 3.5) while still shifting dozens of local grid cells sharply (>= 12 gray levels).
        Meanwhile, a closing bubble's uniform bounce/scale animation shifts strokes across
        fixed grid cells without changing the text itself; comparing tight text-bbox
        normalized ink vectors filters out small isotropic scales while keeping typing
        reveals and page turns immediately sensitive.
        """
        if prev is None or curr is None:
            return True
        prev_grid = prev.grid if isinstance(prev, _BubbleTextSig) else prev
        curr_grid = curr.grid if isinstance(curr, _BubbleTextSig) else curr
        diff = np.abs(prev_grid - curr_grid)
        if float(diff.mean()) < 3.5 and int(np.count_nonzero(diff >= 12)) < 6:
            return False
        if (
            isinstance(prev, _BubbleTextSig)
            and isinstance(curr, _BubbleTextSig)
            and prev.bbox_grid is not None
            and curr.bbox_grid is not None
            and prev.bbox_w > 0
            and prev.bbox_h > 0
        ):
            sx = curr.bbox_w / float(prev.bbox_w)
            sy = curr.bbox_h / float(prev.bbox_h)
            if 0.92 <= sx <= 1.08 and 0.92 <= sy <= 1.08 and abs(sx - sy) <= 0.05:
                if float(np.dot(prev.bbox_grid, curr.bbox_grid)) >= 0.95:
                    return False
        return True

    @classmethod
    def _dialogue_poll_interval(
        cls,
        *,
        foreground: bool,
        can_bg_capture: bool,
        burst_active: bool,
    ) -> float:
        if burst_active:
            if foreground:
                return cls.DIALOGUE_ACTIVE_INTERVAL
            if can_bg_capture:
                return cls.DIALOGUE_ACTIVE_BG_INTERVAL
        return cls.FOREGROUND_INTERVAL if foreground else cls.BACKGROUND_INTERVAL

    def _feature_enabled(self, node: str, default: bool = True) -> bool:
        params = node_action_params(self.context, node)
        return bool(params.get("value", default))

    def _choice_mode(self) -> str:
        params = node_action_params(self.context, "MaaPetit_Assist_DialogueChoice")
        mode = str(params.get("mode", "first")).strip().lower()
        return mode if mode in {"first", "single", "pause"} else "first"

    def _choice_blacklist_config(self) -> tuple[bool, tuple[str, ...], tuple[str, ...]]:
        params = node_action_params(self.context, "MaaPetit_Assist_DialogueChoice")
        skip_npc_menu = bool(params.get("skip_npc_menu", True))
        custom_blacklist = parse_dialogue_choice_keywords(params.get("blacklist", ""))
        combined = parse_dialogue_choice_keywords((
            *(DEFAULT_DIALOGUE_CHOICE_BLACKLIST if skip_npc_menu else ()),
            *custom_blacklist,
        ))
        return (skip_npc_menu, custom_blacklist, combined)

    @staticmethod
    def _choice_menu_sig(
        frame: Frame,
        roi: tuple[int, int, int, int],
    ) -> I16Array | None:
        if frame.ndim != 3:
            return None
        rx, ry, rw, rh = roi
        if rw <= 0 or rh <= 0 or frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
            return None
        crop = frame[ry : ry + rh, rx : rx + rw]
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        return cv2.resize(gray, (48, 32), interpolation=cv2.INTER_AREA).astype(np.int16)

    @staticmethod
    def _choice_boxes_settled(
        prev_boxes: tuple[tuple[int, int, int, int], ...] | None,
        curr_boxes: tuple[tuple[int, int, int, int], ...],
        *,
        tol: int = 4,
    ) -> bool:
        """Return True when consecutive polls observe the same pill count and stable geometry."""
        if not prev_boxes or len(prev_boxes) != len(curr_boxes):
            return False
        for a, b in zip(prev_boxes, curr_boxes):
            if (
                abs(a[0] - b[0]) > tol
                or abs(a[1] - b[1]) > tol
                or abs(a[2] - b[2]) > tol
                or abs(a[3] - b[3]) > tol
            ):
                return False
        return True

    def _should_skip_choice_menu(
        self,
        frame: Frame,
        hit: DialogueHit,
        blacklist: tuple[str, ...],
        cache: _ChoiceMenuCache,
    ) -> tuple[bool, str | None]:
        """Pause auto-selection when any visible dialogue choice hits the blacklist.

        Caches the OCR decision per visual signature of the choice capsule region so a paused
        neighbor/NPC menu incurs only one OCR call instead of running OCR every poll tick.
        """
        if not blacklist:
            return (False, None)
        boxes = hit.choice_boxes if hit.choice_boxes else ((hit.box,) if hit.box is not None else ())
        menu_roi = choice_menu_roi(boxes)
        sig = self._choice_menu_sig(frame, menu_roi)
        cached_sig = cache.sig
        empty_streak = cache.empty_streak
        if (
            sig is not None
            and cached_sig is not None
            and empty_streak == 0
            and not self._sig_changed(cached_sig, sig)
        ):
            return (cache.matched is not None, cache.matched)

        ocr_hits = self.ocr(roi=menu_roi, frame=frame)
        texts = [h.text for h in ocr_hits if h.text.strip()]
        if not texts:
            next_empty = empty_streak + 1
            if next_empty < 2:
                # Choice capsules can appear 1 tick before text finishes fading in; wait 1 poll.
                cache.empty_streak = next_empty
                return (True, None)
            cache.sig = sig
            cache.matched = None
            cache.empty_streak = 0
            return (False, None)

        matched = match_dialogue_choice_blacklist(texts, blacklist)
        cache.sig = sig
        cache.matched = matched
        cache.empty_streak = 0
        return (matched is not None, matched)

    def _assist_pause(self, seconds: float) -> bool:
        deadline = wall_time.monotonic() + max(0.0, float(seconds))
        while True:
            if self.stopped:
                return False
            if self._input is not None and not self._input.window_alive():
                raise GameWindowClosed("连接的游戏窗口已经关闭，请重新连接。")
            remaining = deadline - wall_time.monotonic()
            if remaining <= 0:
                return True
            wall_time.sleep(min(0.05, remaining))

    def _capture_assist(self):
        self.frame_viewport = None
        job = self.controller.post_screencap()
        job.wait()
        if not job.succeeded:
            return None
        frame = self.controller.cached_image
        if frame is None or not frame.size:
            return None
        try:
            viewport = require_game_frame(frame, self.display_profile)
        except GameFrameSizeError as error:
            message = str(error)
            if message != self._last_frame_size_error:
                self._last_frame_size_error = message
                self.log(message)
            return None
        self._last_frame_size_error = None
        self.frame_viewport = viewport
        session = active_session()
        self._viewport_generation = session.generation if session is not None else None
        return viewport.normalize(frame)

    def _advance_dialogue(self, adapter: ForegroundInput, foreground: bool, *, prefer_bg_click: bool = False) -> bool:
        binding = self.game_keys.get("skip")
        if binding.kind == "mouse":
            if foreground:
                return adapter.click_mouse(binding.code, seconds=0.04)
            if binding.code == 0:
                return self._click_point(adapter, (640, 620), foreground=False, seconds=0.06)
            return False
        # Foreground uses native Maa key input (zero cursor movement).
        if foreground:
            return bool(self.controller.post_click_key(binding.code).wait().succeeded)
        # Background dialogue: prefer invisible window-scoped key first; fall back to
        # borrowed-cursor click on the dialogue bubble only if the key stops advancing.
        if prefer_bg_click:
            return self._click_point(adapter, (640, 620), foreground=False, seconds=0.06)
        return adapter.click_window_key(binding.code, self._assist_pause, seconds=0.06)

    def _click_choice(self, adapter: ForegroundInput, box: tuple[int, int, int, int], foreground: bool) -> bool:
        x, y, w, h = box
        return self._click_point(adapter, (x + w // 2, y + h // 2), foreground)

    def _click_point(
        self, adapter: ForegroundInput, point: tuple[int, int], foreground: bool, *, seconds: float = 0.05,
    ) -> bool:
        viewport = self._input_viewport()
        cx, cy = viewport.to_capture(*point)
        if foreground:
            return bool(self.controller.post_click(cx, cy).wait().succeeded)
        return adapter.click_window_pos(cx, cy, self._assist_pause, seconds=seconds, ref_size=viewport.frame_size)

    def _click_point_restore_cursor(
        self, adapter: ForegroundInput, point: tuple[int, int], foreground: bool, *, seconds: float = 0.04,
    ) -> bool:
        """Click a safe screen point and immediately restore the user's cursor position."""
        viewport = self._input_viewport()
        cx, cy = viewport.to_capture(*point)
        if not foreground:
            return adapter.click_window_pos(cx, cy, self._assist_pause, seconds=seconds, ref_size=viewport.frame_size)
        with adapter.restore_cursor():
            return bool(self.controller.post_click(cx, cy).wait().succeeded)

    def _press_escape(self, adapter: ForegroundInput, foreground: bool) -> bool:
        if foreground:
            return bool(self.controller.post_click_key(27).wait().succeeded)
        return adapter.click_window_key(27, self._assist_pause, seconds=0.06)

    def _load_tool_tab_template(self) -> Frame | None:
        if self._tool_tab_tpl is not None:
            return self._tool_tab_tpl
        path = RESOURCE / "image" / "fishing" / "tool_tab.png"
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
        if raw is not None and raw.ndim == 3:
            self._tool_tab_tpl = np.ascontiguousarray(raw)
        return self._tool_tab_tpl

    def _scaled_tool_tab_template(self, scale: float) -> Frame | None:
        """Cache the horizontally squeezed fallback Tab template per capture scale."""
        tpl = self._tool_tab_tpl
        if tpl is None:
            return None
        key = round(min(1.0, max(0.4, float(scale))), 3)
        if key >= 0.999:
            return tpl
        cached = self._scaled_tool_tab_tpl.get(key)
        if cached is None:
            cached = np.ascontiguousarray(anisotropic_scale(tpl, scale_x=key))
            self._scaled_tool_tab_tpl[key] = cached
        return cached

    def _is_tab_hud_visible(self, frame: Frame) -> bool | None:
        """Fast (<0.08ms) check for whether the 3D idle HUD (`Tab` tool badge) is visible.

        Returns True/False when the template is loaded, or None when unavailable.
        """
        if frame.ndim != 3 or frame.shape[0] < 630 or frame.shape[1] < 1265:
            return None
        if self._fishing_vision is not None and self._fishing_vision.tool_tab_ready:
            return self._fishing_vision.is_tool_visible(frame)
        scale = self.capture_horizontal_scale
        tpl = self._scaled_tool_tab_template(scale)
        if tpl is None:
            return None
        from maapetit.agent.fishing_vision import (
            TOOL_TAB_CC_THRESHOLD, TOOL_TAB_ROI, TOOL_TAB_SQ_THRESHOLD, tool_tab_match_scores,
        )
        from maapetit.agent.game_view import hud_roi

        cc, sq = tool_tab_match_scores(frame, tpl, roi=hud_roi(TOOL_TAB_ROI, scale))
        return cc >= TOOL_TAB_CC_THRESHOLD and sq >= TOOL_TAB_SQ_THRESHOLD

    def _is_auto_eat_hud_clear(self, frame: Frame, *, tab_visible: bool | None) -> bool:
        """确认常驻自动吃食物按 Z 前既未在使用工具（含抛竿），也未打开大地图/来电/菜单等界面。"""
        if tab_visible is False:
            return False
        from maapetit.agent.fishing_vision import (
            detect_friend_summary_popup,
            detect_incoming_call_popup,
            is_cast_line_active,
            is_map_overlay_frame,
        )

        fv = self._fishing_vision
        if fv is not None:
            if is_cast_line_active(fv, frame):
                return False
            if fv.rod_action_ready and fv.is_fishing_rod_active(frame):
                return False
        if (
            is_map_overlay_frame(frame)
            or detect_incoming_call_popup(frame) is not None
            or detect_friend_summary_popup(frame) is not None
        ):
            return False
        return not (
            self._detector.ready and self._detector.detect(frame, include_waiting=True) is not None
        )

    def _assist_click(self, adapter: ForegroundInput, x: int, y: int, post_delay: float = 0.65) -> bool:
        if self.stopped or not adapter.foreground():
            return False
        ok = self._click_point(adapter, (x, y), True)
        if ok and post_delay > 0:
            self._assist_pause(post_delay)
        return ok

    def _assist_press_key(self, adapter: ForegroundInput, key: int, post_delay: float = 0.65) -> bool:
        if self.stopped or not adapter.foreground():
            return False
        code = int(key)
        ok = (
            self._press_escape(adapter, True)
            if code == 27
            else bool(self.controller.post_click_key(code).wait().succeeded)
        )
        if ok and post_delay > 0:
            self._assist_pause(post_delay)
        return ok

    def _assist_swipe(
        self,
        adapter: ForegroundInput,
        x1: int,
        y1: int,
        x2: int,
        y2: int,
        duration_ms: int = 160,
        post_delay: float = 0.25,
        *,
        end_hold_ms: int = 300,
    ) -> bool:
        if self.stopped or not adapter.foreground():
            return False
        viewport = self._input_viewport()
        ok = swipe_controller(
            self.controller,
            viewport.to_capture(x1, y1),
            viewport.to_capture(x2, y2),
            duration_ms=max(80, int(duration_ms)),
            end_hold_ms=max(0, int(end_hold_ms)),
            stopped=lambda: self.stopped,
            ready=adapter.foreground,
            sleep_fn=self._assist_pause,
            release_fallback=lambda: adapter.force_release_mouse(0),
        )
        if ok and post_delay > 0:
            self._assist_pause(post_delay)
        return ok

    def _assist_scroll(
        self,
        adapter: ForegroundInput,
        x: int,
        y: int,
        dy: int = -120,
        steps: int = 4,
        post_delay: float = 0.25,
    ) -> bool:
        if self.stopped or not adapter.foreground():
            return False
        sx, sy = self._input_viewport().to_capture(x, y)
        ok = scroll_controller(
            self.controller,
            sx,
            sy,
            0,
            int(dy),
            steps=max(1, int(steps)),
            stopped=lambda: self.stopped,
            ready=adapter.foreground,
            sleep_fn=self._assist_pause,
        )
        if ok and post_delay > 0:
            self._assist_pause(post_delay)
        return ok

    def _tap_binding(self, adapter: ForegroundInput, binding: Binding) -> bool:
        if binding.kind == "mouse":
            return adapter.click_mouse(binding.code, seconds=0.04)
        return bool(self.controller.post_click_key(binding.code).wait().succeeded)

    def _hold_binding_interruptible(
        self,
        adapter: ForegroundInput,
        binding: Binding,
        seconds: float,
    ) -> bool:
        if binding.kind == "mouse":
            return adapter.click_mouse(binding.code, seconds=min(max(float(seconds), 0.01), 1.0))
        code = binding.code
        if code in adapter.held:
            return False
        adapter.held.add(code)
        pressed = False
        try:
            pressed = bool(self.controller.post_key_down(code).wait().succeeded)
            if not pressed:
                return False
            deadline = wall_time.monotonic() + max(0.0, float(seconds))
            while not self.stopped and adapter.foreground():
                remaining = deadline - wall_time.monotonic()
                if remaining <= 0:
                    break
                self._assist_pause(min(0.05, remaining))
        finally:
            adapter.release_key(code, strict=True)
        return pressed

    def _pickup_mode(self) -> str:
        params = node_action_params(self.context, "MaaPetit_Assist_PickupFilter")
        mode = str(params.get("mode", "tap")).strip().lower()
        return mode if mode in self.PICKUP_MODES else "tap"

    def _trigger_pickup(
        self,
        adapter: ForegroundInput,
        foreground: bool,
        mode: str = "tap",
    ) -> bool:
        # 3D world interact (`F`) requires foreground focus in 《星布谷地》.
        if not foreground:
            return False
        binding = self.game_keys.get("interact")
        if mode == "hold":
            return self._hold_binding_interruptible(adapter, binding, self.PICKUP_HOLD_SECONDS)
        if mode == "step_forward":
            acted = self._hold_binding_interruptible(adapter, binding, self.PICKUP_HOLD_SECONDS)
            if not acted or self.stopped or not adapter.foreground():
                return acted
            forward = self.game_keys.get("forward")
            can_step_forward = (
                is_any_key_down((forward.code,)) is False
                if forward.kind == "key"
                else True
            )
            if can_step_forward:
                self._hold_binding_interruptible(adapter, forward, self.PICKUP_STEP_FORWARD_SECONDS)
            if not self.stopped and adapter.foreground():
                self._assist_pause(self.PICKUP_STEP_SETTLE_SECONDS)
                if not self.stopped and adapter.foreground():
                    self._hold_binding_interruptible(adapter, binding, self.PICKUP_HOLD_SECONDS)
            return True
        return self._tap_binding(adapter, binding)

    def _run_auto_reel(self, adapter: ForegroundInput, vision: FishingVision):
        """Reel a hooked fish with initial lift hold, red-line pulsing, and background support."""
        from maapetit.agent.coastal_vision import CoastalVision, detect_runtime_reticle
        from maapetit.agent.fishing_vision import run_reel_loop

        detect_reticle = None
        if not self._coastal_reticle_checked:
            self._coastal_reticle_checked = True
            self._coastal_reticle_vision = None
            try:
                cv_inst = CoastalVision()
                if cv_inst.reticle_ready:
                    self._coastal_reticle_vision = cv_inst
            except Exception:
                self._coastal_reticle_vision = None
        reticle_vision = self._coastal_reticle_vision
        if reticle_vision is not None:
            detect_reticle = lambda frame, v=reticle_vision: detect_runtime_reticle(v, self, frame)

        return run_reel_loop(
            adapter,
            vision,
            capture_frame=self._capture_assist,
            sleep_fn=self._assist_pause,
            is_stopped=lambda: self.stopped,
            now_fn=wall_time.monotonic,
            detect_dialogue=self._detector.detect if self._detector.ready else None,
            detect_reticle=detect_reticle,
            reel_timeout=45.0,
            allow_background=not adapter.capture_requires_foreground,
        )

    def _pickup_filter_config(self) -> tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
        params = node_action_params(self.context, "MaaPetit_Assist_PickupFilter")
        allow_pick = bool(params.get("allow_pick", True))
        allow_harvest = bool(params.get("allow_harvest", False))
        if "allow_snowball" in params:
            allow_snowball = bool(params.get("allow_snowball", False))
        else:
            # Backward compatibility for configs saved with legacy skip_snowball.
            allow_snowball = not bool(params.get("skip_snowball", True))
        allow_open = bool(params.get("allow_open", False))
        exact_labels: list[str] = []
        if allow_pick:
            exact_labels.append(PICKUP_LABEL_PICK)
        if allow_harvest:
            exact_labels.append(PICKUP_LABEL_HARVEST)
        if allow_snowball:
            exact_labels.append(PICKUP_LABEL_SNOWBALL)
        if allow_open:
            exact_labels.append(PICKUP_LABEL_OPEN)
        blacklist = parse_pickup_keywords(params.get("blacklist", ""))
        extra_whitelist = parse_pickup_keywords(params.get("whitelist", ""))
        return (tuple(exact_labels), blacklist, extra_whitelist)

    def run_assist(self) -> bool:
        dialogue_on = self._feature_enabled("MaaPetit_Assist_Dialogue", True)
        pickup_on = self._feature_enabled("MaaPetit_Assist_Pickup", False)
        fishing_on = self._feature_enabled("MaaPetit_Assist_Fishing", False)
        auto_eat_on = self._feature_enabled("MaaPetit_Assist_AutoEat", False)
        auto_jump_on = self._feature_enabled("MaaPetit_Assist_AutoJump", False)
        auto_sprint_on = self._feature_enabled("MaaPetit_Assist_AutoSprint", False)
        auto_catch_on = self._feature_enabled("MaaPetit_Assist_AutoCatch", False)
        auto_bug_on = self._feature_enabled("MaaPetit_Assist_AutoBug", False)
        rhythm_on = self._feature_enabled("MaaPetit_Assist_Rhythm", False)
        cooking_on = self._feature_enabled("MaaPetit_Assist_Cooking", False)
        crafting_on = self._feature_enabled("MaaPetit_Assist_Crafting", False)
        footprints_on = self._feature_enabled("MaaPetit_Assist_Footprints", False)
        encyclopedia_on = self._feature_enabled("MaaPetit_Assist_Encyclopedia", False)
        harvest_stats_on = self._feature_enabled("MaaPetit_Assist_HarvestStats", True)
        if not any((
            dialogue_on,
            pickup_on,
            fishing_on,
            auto_eat_on,
            auto_jump_on,
            auto_sprint_on,
            auto_catch_on,
            auto_bug_on,
            rhythm_on,
            cooking_on,
            crafting_on,
            footprints_on,
            encyclopedia_on,
            harvest_stats_on,
        )):
            self.log("未开启任何辅助功能，常驻助手已退出。")
            return True
        if dialogue_on and not self._detector.ready:
            self.log("缺少自动对话识别模板（resource/image/dialogue/），自动对话将跳过。")
            dialogue_on = False
        pickup_mode = "tap"
        if pickup_on:
            if not self._pickup.ready:
                self.log("缺少自动拾取识别模板（resource/image/exploration/），自动拾取将跳过。")
                pickup_on = False
            else:
                pickup_mode = self._pickup_mode()
                exact_labels, blacklist, extra_whitelist = self._pickup_filter_config()
                self._pickup.configure_filter(
                    exact_labels=exact_labels,
                    blacklist=blacklist,
                    extra_whitelist=extra_whitelist,
                )
                if not exact_labels and not extra_whitelist:
                    self.log("自动拾取未启用任何子开关或自定义白名单，将跳过。")
                    pickup_on = False
        if fishing_on:
            from maapetit.agent.fishing_vision import FishingVision
            self._fishing_vision = FishingVision(
                fullscreen=self.display_profile == DisplayProfile.FULLSCREEN,
                horizontal_scale_fn=lambda: self.capture_horizontal_scale,
            )
            if not self._fishing_vision.bite_ready:
                self.log("缺少咬钩图标模板（resource/image/fishing/bite_icon.png），自动提竿将跳过。")
                fishing_on = False
        if auto_eat_on:
            from maapetit.agent.food_vision import FoodBagBackoff, FoodBagGuard, FoodVision, dismiss_overeat_confirm, is_food_bag
            self._food_vision = FoodVision(
                horizontal_scale_fn=lambda: getattr(self, "capture_horizontal_scale", 1.0)
            )
            if not self._food_vision.ready:
                self.log("缺少食物状态识别模板（resource/image/exploration/food_*.png），自动吃食物将跳过。")
                auto_eat_on = False
        else:
            dismiss_overeat_confirm = None
        if auto_jump_on:
            from maapetit.agent.jump_vision import has_jump_prompt
        else:
            has_jump_prompt = None
        extract_yellow_candidates = None
        if auto_catch_on:
            from maapetit.agent.tongs_vision import TongsVision, extract_yellow_catch_candidates
            extract_yellow_candidates = extract_yellow_catch_candidates
            self._tongs_vision = TongsVision()
            if not self._tongs_vision.ready:
                self.log("缺少赶海识别模板（resource/image/exploration/tongs_catch_icon.png），自动赶海将跳过。")
                auto_catch_on = False
        if auto_bug_on:
            from maapetit.agent.tongs_vision import BugNetVision, extract_yellow_catch_candidates
            extract_yellow_candidates = extract_yellow_catch_candidates
            self._bug_vision = BugNetVision()
            if not self._bug_vision.ready:
                self.log("缺少捕虫识别模板（resource/image/exploration/bug_catch_icon.png），自动捕虫将跳过。")
                auto_bug_on = False
        if rhythm_on:
            from maapetit.agent.rhythm_vision import RhythmVision, run_rhythm_session
            self._rhythm_vision = RhythmVision(vertical_scale_fn=lambda: self.capture_vertical_scale)
            if not self._rhythm_vision.ready:
                self.log("缺少节奏挑战识别模板（resource/image/rhythm/），自动节奏挑战将跳过。")
                rhythm_on = False
        else:
            run_rhythm_session = None
        cook_ctrl = None
        cook_continue_pt = (590, 660)
        if cooking_on:
            from maapetit.agent.cooking_vision import CookingSkipController, CookingVision, SAFE_CONTINUE_CLICK
            cook_continue_pt = SAFE_CONTINUE_CLICK
            self._cooking_vision = CookingVision(
                horizontal_scale_fn=lambda: self.capture_horizontal_scale,
                vertical_scale_fn=lambda: self.capture_vertical_scale,
            )
            if not self._cooking_vision.ready:
                self.log("缺少辅助做菜识别模板（resource/image/exploration/cook_*.png），辅助做菜将跳过。")
                cooking_on = False
            else:
                cook_ctrl = CookingSkipController(
                    self._cooking_vision,
                    require_menu_gate=True,
                    cook_menu_arm_window=self.COOKING_MENU_ARM_WINDOW,
                    post_skip_window=self.COOKING_POST_SKIP_WINDOW,
                    skip_cooldown=self.COOKING_SKIP_COOLDOWN,
                    stage2_cooldown=self.COOKING_STAGE2_COOLDOWN,
                    stage2_bg_cooldown=self.COOKING_STAGE2_BG_COOLDOWN,
                    reward_cooldown=self.COOKING_COOLDOWN,
                )
        craft_ctrl = None
        if crafting_on:
            from maapetit.agent.crafting_vision import CraftingSkipController, CraftingVision
            self._crafting_vision = CraftingVision(
                skip_vision=self._cooking_vision,
                horizontal_scale_fn=lambda: self.capture_horizontal_scale,
            )
            if not self._crafting_vision.ready:
                self.log("缺少辅助制作识别模板（resource/image/exploration/craft_*.png），辅助制作将跳过。")
                crafting_on = False
            else:
                craft_ctrl = CraftingSkipController(
                    self._crafting_vision,
                    require_menu_gate=True,
                    craft_menu_arm_window=self.CRAFTING_MENU_ARM_WINDOW,
                    post_skip_window=self.CRAFTING_POST_SKIP_WINDOW,
                    skip_cooldown=self.CRAFTING_SKIP_COOLDOWN,
                    continue_cooldown=self.CRAFTING_COOLDOWN,
                )
        claim_helpers = None
        if footprints_on or encyclopedia_on:
            from maapetit.agent import claim_assist as claim_helpers
            self._collection_vision = claim_helpers.CollectionAssistVision(
                horizontal_scale_fn=lambda: self.capture_horizontal_scale
            )
            if not self._collection_vision.ready:
                self.log("缺少橙色礼物角标模板（resource/image/ui/gift_badge.png），足迹手册/万象收藏自动领取将跳过。")
                footprints_on = False
                encyclopedia_on = False
        if (
            dialogue_on
            or auto_eat_on
            or cooking_on
            or crafting_on
            or footprints_on
            or encyclopedia_on
            or harvest_stats_on
        ) and not fishing_on:
            self._load_tool_tab_template()
        from maapetit.agent.resident_harvest import ResidentHarvestCoordinator

        harvest_coord = ResidentHarvestCoordinator(
            harvest_stats_on=harvest_stats_on,
            log_fn=lambda msg: self.log(msg, detail=True),
        )
        if not any((
            dialogue_on,
            pickup_on,
            fishing_on,
            auto_eat_on,
            auto_jump_on,
            auto_sprint_on,
            auto_catch_on,
            auto_bug_on,
            rhythm_on,
            cooking_on,
            crafting_on,
            footprints_on,
            encyclopedia_on,
            harvest_stats_on,
        )):
            return False

        adapter = self._foreground_input()
        binding = self.game_keys.get("skip")
        jump_binding = self.game_keys.get("jump")
        sprint_movement_keys: tuple[int, ...] = ()
        if auto_sprint_on:
            movement = (self.game_keys.get(name) for name in ("forward", "backward", "left", "right"))
            sprint_movement_keys = tuple(binding.code for binding in movement if binding.kind == "key")
        choice_mode = self._choice_mode()
        choice_skip_npc, choice_custom_blacklist, choice_blacklist = self._choice_blacklist_config()
        choice_labels = {
            "first": "自动选第一项",
            "single": "仅自动选唯一选项",
            "pause": "遇到选项暂停",
        }
        key_hint = "鼠标左键" if binding.kind == "mouse" else (
            "Space" if binding.code == 32 else chr(binding.code) if 32 < binding.code < 127 else f"VK_{binding.code}"
        )
        enabled_desc: list[str] = []
        if dialogue_on:
            choice_notes = [f"选项：{choice_labels[choice_mode]}"]
            if choice_mode != "pause" and choice_blacklist:
                if choice_skip_npc:
                    choice_notes.append("避开友邻/功能菜单")
                if choice_custom_blacklist:
                    preview = "/".join(choice_custom_blacklist[:3])
                    if len(choice_custom_blacklist) > 3:
                        preview += "…"
                    choice_notes.append(f"自定义排除：{preview}")
            enabled_desc.append(f"自动对话（推进键 {key_hint}，{'，'.join(choice_notes)}）")
        if pickup_on:
            filter_notes: list[str] = [self.PICKUP_MODE_LABELS.get(pickup_mode, pickup_mode)]
            if self._pickup.exact_labels:
                filter_notes.append(f"[F] {'/'.join(self._pickup.exact_labels)}")
            else:
                filter_notes.append("仅自定义白名单")
            if self._pickup.blacklist:
                preview = "/".join(self._pickup.blacklist[:3])
                if len(self._pickup.blacklist) > 3:
                    preview += "…"
                filter_notes.append(f"排除：{preview}")
            if self._pickup.extra_whitelist:
                preview = "/".join(self._pickup.extra_whitelist[:3])
                if len(self._pickup.extra_whitelist) > 3:
                    preview += "…"
                filter_notes.append(f"补充：{preview}")
            enabled_desc.append(f"自动拾取（{'，'.join(filter_notes)}）")
        if fishing_on:
            bg_note = "，支持后台收线" if not adapter.capture_requires_foreground else ""
            enabled_desc.append(f"自动提竿（咬钩自动收线 + 红线点按防断线{bg_note}）")
        if auto_eat_on:
            enabled_desc.append("自动吃食物（饥饿值为 0 且已配置食物时按 Z）")
        if auto_jump_on:
            enabled_desc.append("自动跳跃（右侧黄色跳跃提示出现时自动按空格）")
        if auto_sprint_on:
            enabled_desc.append("自动疾跑（前台移动时识别右下角跑步图标并按 Shift）")
        if auto_catch_on:
            enabled_desc.append("自动赶海（出现黄色赶海捕捉提示时自动按左键）")
        if auto_bug_on:
            enabled_desc.append("自动捕虫（出现黄色蝴蝶捕捉提示时自动按左键）")
        if rhythm_on:
            enabled_desc.append("自动节奏挑战（阿莱舞台对局中纯视觉识别动作并按节拍按键）")
        if cooking_on:
            enabled_desc.append("辅助做菜（过场按 Esc 跳过，展示与获得物品页点击安全空白处并自动归位鼠标，防误按 Esc 退界面）")
        if crafting_on:
            enabled_desc.append("辅助制作（识别手工制作页后按 Esc 跳过制作动画并点击「继续制作」回到列表，不误伤其他过场）")
        if footprints_on:
            enabled_desc.append("足迹手册自动领取（打开足迹手册时自动领取常驻与每日绕圈奖励）")
        if encyclopedia_on:
            enabled_desc.append("万象收藏自动领取（打开万象收藏或子页时自动领取橙色礼物角标奖励）")
        if harvest_stats_on:
            enabled_desc.append("常驻收获统计（被动记录钓鱼 / 赶海 / 捕虫与焕彩）")
        self.log(f"常驻辅助已启动：{'、'.join(enabled_desc)}。")

        session = active_session()
        now = wall_time.monotonic()
        intervals: dict[str, float] = {}
        cooldowns: dict[str, float] = {}
        if dialogue_on:
            intervals["dialogue"] = self.FOREGROUND_INTERVAL
            cooldowns["dialogue"] = self.TEARDROP_COOLDOWN
        if pickup_on:
            intervals["pickup"] = self.PICKUP_INTERVAL
            cooldowns["pickup"] = self.PICKUP_COOLDOWN
        if fishing_on:
            intervals["fishing"] = self.FISHING_INTERVAL
            cooldowns["fishing"] = self.FISHING_COOLDOWN
        if auto_eat_on:
            intervals["auto_eat"] = self.AUTO_EAT_INTERVAL
            cooldowns["auto_eat"] = self.AUTO_EAT_COOLDOWN
        if auto_jump_on:
            intervals["auto_jump"] = self.AUTO_JUMP_INTERVAL
            cooldowns["auto_jump"] = self.AUTO_JUMP_COOLDOWN
        if auto_sprint_on:
            intervals["auto_sprint"] = self.AUTO_SPRINT_INTERVAL
            cooldowns["auto_sprint"] = self.AUTO_SPRINT_COOLDOWN
        if auto_catch_on:
            intervals["auto_catch"] = self.AUTO_CATCH_INTERVAL
            cooldowns["auto_catch"] = self.AUTO_CATCH_COOLDOWN
        if auto_bug_on:
            intervals["auto_bug"] = self.AUTO_BUG_INTERVAL
            cooldowns["auto_bug"] = self.AUTO_BUG_COOLDOWN
        if rhythm_on:
            intervals["rhythm"] = self.RHYTHM_INTERVAL
            cooldowns["rhythm"] = self.RHYTHM_COOLDOWN
        if cooking_on:
            intervals["cooking"] = self.COOKING_INTERVAL
            cooldowns["cooking"] = self.COOKING_COOLDOWN
        if crafting_on:
            intervals["crafting"] = self.CRAFTING_INTERVAL
            cooldowns["crafting"] = self.CRAFTING_COOLDOWN
        if footprints_on:
            intervals["footprints"] = self.FOOTPRINTS_INTERVAL
            cooldowns["footprints"] = self.FOOTPRINTS_COOLDOWN
        if encyclopedia_on:
            intervals["encyclopedia"] = self.ENCYCLOPEDIA_INTERVAL
            cooldowns["encyclopedia"] = self.ENCYCLOPEDIA_COOLDOWN
        if harvest_stats_on:
            intervals["harvest_stats"] = self.HARVEST_STATS_INTERVAL
            cooldowns["harvest_stats"] = self.HARVEST_STATS_COOLDOWN
        schedule = PeriodicSchedule(intervals, cooldowns, now=now)

        advances = 0
        choice_blocks = 0
        pickups = 0
        reels = 0
        harvest_last_passive_sig: _BubbleTextSig | None = None
        eats = 0
        jumps = 0
        sprints = 0
        catches = 0
        bugs = 0
        rhythm_runs = 0
        rhythm_rounds = 0
        rhythm_notes = 0
        rhythm_failures = 0
        rhythm_bar_sum = 0.0
        rhythm_bar_n = 0
        cooking_clicks = 0
        crafting_clicks = 0
        footprints_claims = 0
        encyclopedia_claims = 0
        assist_started = wall_time.monotonic()
        eat_stall_streak = 0
        last_eat_at = 0.0
        eat_confirmed_at = 0.0
        eat_pending_verify = False
        eat_started_from_zero = False
        eat_toast_consumed = False
        eat_retry_armed = False
        bag_guard = FoodBagGuard() if auto_eat_on else None
        bag_backoff = FoodBagBackoff() if auto_eat_on else None
        recovered_polls = 0
        eat_cooldown_until = 0.0
        last_dialogue_seen_at = 0.0
        dialogue_burst_active = False
        dialogue_miss_since: float | None = None
        dialogue_exit_latched = False
        last_teardrop_sig: _BubbleTextSig | None = None
        last_teardrop_at = 0.0
        typing_acted_sig: _BubbleTextSig | None = None
        last_choice_sig: I16Array | None = None
        last_choice_at = 0.0
        bg_key_stall_count = 0
        bg_key_last_sig: _BubbleTextSig | None = None
        bg_use_click_fallback = False
        fp_reject_sig: I16Array | None = None
        fp_stalled_sig: I16Array | None = None
        enc_reject_sig: I16Array | None = None
        enc_stalled_sig: I16Array | None = None
        bg_capable_names = frozenset({"dialogue", "fishing", "rhythm", "cooking", "crafting"})
        choice_cache = _ChoiceMenuCache()

        def _reset_choice_cache() -> None:
            choice_cache.reset()

        def _loop() -> bool:
            nonlocal advances, choice_blocks, pickups, reels, eats, jumps, sprints, catches, bugs, rhythm_runs, cooking_clicks, crafting_clicks
            nonlocal rhythm_rounds, rhythm_notes, rhythm_failures, rhythm_bar_sum, rhythm_bar_n
            nonlocal harvest_last_passive_sig
            nonlocal footprints_claims, encyclopedia_claims
            nonlocal eat_stall_streak, eat_pending_verify, eat_started_from_zero, eat_retry_armed
            nonlocal last_eat_at, eat_confirmed_at, eat_cooldown_until, last_dialogue_seen_at
            nonlocal dialogue_burst_active, dialogue_miss_since, dialogue_exit_latched
            nonlocal last_teardrop_sig, last_teardrop_at, typing_acted_sig
            nonlocal last_choice_sig, last_choice_at
            nonlocal bg_key_stall_count, bg_key_last_sig, bg_use_click_fallback
            nonlocal fp_reject_sig, fp_stalled_sig, enc_reject_sig, enc_stalled_sig
            while not self.stopped:
                if not adapter.window_alive():
                    raise GameWindowClosed("连接的游戏窗口已经关闭。")
                if adapter.minimized():
                    dialogue_burst_active = False
                    dialogue_miss_since = None
                    dialogue_exit_latched = False
                    if cook_ctrl is not None:
                        cook_ctrl.reset()
                    if craft_ctrl is not None:
                        craft_ctrl.reset()
                    if not self._assist_pause(0.25):
                        break
                    continue

                foreground = adapter.foreground()
                can_bg_capture = not adapter.capture_requires_foreground
                now = wall_time.monotonic()
                if dialogue_on:
                    if dialogue_burst_active and not foreground and not can_bg_capture:
                        dialogue_burst_active = False
                        dialogue_miss_since = None
                    schedule.intervals["dialogue"] = self._dialogue_poll_interval(
                        foreground=foreground,
                        can_bg_capture=can_bg_capture,
                        burst_active=dialogue_burst_active,
                    )
                if pickup_on:
                    schedule.intervals["pickup"] = self.PICKUP_INTERVAL if foreground else 1.00
                if fishing_on:
                    schedule.intervals["fishing"] = (
                        self.FISHING_INTERVAL if foreground else (0.40 if can_bg_capture else 1.00)
                    )
                if auto_eat_on:
                    schedule.intervals["auto_eat"] = self.AUTO_EAT_INTERVAL if foreground else 1.20
                if auto_jump_on:
                    schedule.intervals["auto_jump"] = self.AUTO_JUMP_INTERVAL if foreground else 1.00
                if auto_sprint_on:
                    schedule.intervals["auto_sprint"] = self.AUTO_SPRINT_INTERVAL if foreground else 1.00
                if auto_catch_on:
                    schedule.intervals["auto_catch"] = self.AUTO_CATCH_INTERVAL if foreground else 1.00
                if auto_bug_on:
                    schedule.intervals["auto_bug"] = self.AUTO_BUG_INTERVAL if foreground else 1.00
                if rhythm_on:
                    schedule.intervals["rhythm"] = (
                        self.RHYTHM_INTERVAL if foreground else (0.40 if can_bg_capture else 1.00)
                    )
                if cooking_on:
                    if cook_ctrl is not None and cook_ctrl.active:
                        cook_fg_interval = self.COOKING_ARMED_INTERVAL
                    elif cook_ctrl is not None and cook_ctrl.is_menu_armed(now):
                        cook_fg_interval = self.COOKING_MENU_INTERVAL
                    else:
                        cook_fg_interval = self.COOKING_INTERVAL
                    schedule.intervals["cooking"] = (
                        cook_fg_interval if foreground else (0.50 if can_bg_capture else 1.00)
                    )
                if crafting_on:
                    if craft_ctrl is not None and craft_ctrl.active:
                        craft_fg_interval = self.CRAFTING_ARMED_INTERVAL
                    elif craft_ctrl is not None and craft_ctrl.is_menu_armed(now):
                        craft_fg_interval = self.CRAFTING_MENU_INTERVAL
                    else:
                        craft_fg_interval = self.CRAFTING_INTERVAL
                    schedule.intervals["crafting"] = (
                        craft_fg_interval if foreground else (0.50 if can_bg_capture else 1.00)
                    )
                if footprints_on:
                    schedule.intervals["footprints"] = self.FOOTPRINTS_INTERVAL if foreground else 1.00
                if encyclopedia_on:
                    schedule.intervals["encyclopedia"] = self.ENCYCLOPEDIA_INTERVAL if foreground else 1.00
                if harvest_stats_on:
                    schedule.intervals["harvest_stats"] = self.HARVEST_STATS_INTERVAL if foreground else 1.00

                due = schedule.due(now, coalesce_window=self.COALESCE_WINDOW)
                if "auto_sprint" in due and (not foreground or not has_unmodified_key_down(sprint_movement_keys)):
                    schedule.checked("auto_sprint", now)
                    due.remove("auto_sprint")
                if not due:
                    wait_for = max(0.02, schedule.deadline() - now)
                    if not self._assist_pause(min(wait_for, 0.12)):
                        break
                    continue

                # Skip screencap completely when unfocused if no due feature can act in background.
                if not foreground and (
                    adapter.capture_requires_foreground
                    or not any(name in bg_capable_names for name in due)
                ):
                    now_skip = wall_time.monotonic()
                    for name in due:
                        schedule.checked(name, now_skip, acted=False)
                    continue

                frame = self._capture_assist()
                frame_ts = wall_time.monotonic()
                dialogue_active_now = False
                frame_cache = _AssistFrameCache()

                def _get_tab_visible() -> bool | None:
                    return frame_cache.get_tab_visible(
                        lambda: self._is_tab_hud_visible(frame) if frame is not None else None
                    )

                if "rhythm" in due and self._rhythm_vision is not None and run_rhythm_session is not None:
                    rhythm_acted = False
                    can_rhythm_now = adapter.foreground() or (
                        not adapter.capture_requires_foreground and adapter.capturable()
                    )
                    if frame is not None and can_rhythm_now and not self.stopped:
                        b_hit = self._rhythm_vision.detect_banner(frame)
                        if b_hit is not None:
                            rhythm_acted = True
                            rhythm_runs += 1
                            # Log locally without blocking RPC so Round 1's t_listen stays exact.
                            self.log(
                                f"检测到阿莱舞台「节奏挑战」（{b_hit.phase}），开始第 {rhythm_runs} 场自动接管。",
                                detail=True,
                            )
                            rhythm_t0 = wall_time.monotonic()
                            result = run_rhythm_session(
                                adapter,
                                self.controller,
                                self._rhythm_vision,
                                capture_frame=self._capture_assist,
                                sleep_fn=self._assist_pause,
                                is_stopped=lambda: self.stopped,
                                now_fn=wall_time.monotonic,
                                initial_phase=b_hit.phase,
                                initial_frame=frame,
                                initial_ts=frame_ts,
                                log_fn=lambda msg: self.log(msg, detail=True),
                            )
                            rhythm_dur = round(max(0.0, wall_time.monotonic() - rhythm_t0), 1)
                            rhythm_rounds += int(result.rounds)
                            rhythm_notes += int(result.notes_played)
                            if str(result.outcome) != "completed":
                                rhythm_failures += 1
                            if float(result.avg_bar_sec) > 0.0:
                                rhythm_bar_sum += float(result.avg_bar_sec)
                                rhythm_bar_n += 1
                            try:
                                from maapetit.agent.telemetry import emit_event, get_perf_summary

                                # Downsample completed rhythm sessions (10%) to avoid flooding
                                # daily quotas; always emit non-completed outcomes for diagnosis.
                                should_emit_rhythm = (
                                    str(result.outcome) != "completed" or random.random() < 0.10
                                )
                                if should_emit_rhythm:
                                    perf = get_perf_summary()
                                    r_payload = {
                                        "outcome": str(result.outcome),
                                        "rounds": int(result.rounds),
                                        "notes_played": int(result.notes_played),
                                        "avg_bar_sec": round(float(result.avg_bar_sec), 3),
                                        "duration_s": rhythm_dur,
                                    }
                                    if "capture_ms_p50" in perf:
                                        r_payload["capture_ms_p50"] = perf["capture_ms_p50"]
                                        r_payload["capture_ms_p95"] = perf["capture_ms_p95"]
                                    emit_event("rhythm_session", r_payload)
                            except Exception:
                                pass
                            bar_note = f"，平均小节 {result.avg_bar_sec:.2f}s" if result.avg_bar_sec > 0 else ""
                            self.log(
                                f"自动节奏挑战第 {rhythm_runs} 场结束（状态：{result.outcome}，完成 {result.rounds} 轮，按键 {result.notes_played} 次{bar_note}）。"
                            )
                            now_r = wall_time.monotonic()
                            dialogue_burst_active = False
                            dialogue_miss_since = None
                            dialogue_exit_latched = False
                            for name in due:
                                schedule.checked(name, now_r, acted=(name == "rhythm"))
                            continue
                    schedule.checked("rhythm", wall_time.monotonic(), acted=rhythm_acted)

                if "dialogue" in due:
                    acted = False
                    if frame is not None:
                        now_d = wall_time.monotonic()
                        tab_hud_on = _get_tab_visible() is True
                        has_interact_f_fn = getattr(self._detector, "has_overworld_interact_f", None)
                        overworld_f_on = (
                            bool(has_interact_f_fn(frame))
                            if callable(has_interact_f_fn)
                            else False
                        )
                        has_bubble_fn = getattr(self._detector, "has_bubble_body", None)
                        if tab_hud_on or overworld_f_on:
                            hit = None
                            has_bubble_now = (
                                bool(has_bubble_fn(frame))
                                if callable(has_bubble_fn)
                                else (
                                    dialogue_burst_active
                                    or last_teardrop_sig is not None
                                    or typing_acted_sig is not None
                                )
                            )
                            dialogue_exit_latched = has_bubble_now
                        else:
                            hit = self._detector.detect(frame, include_waiting=True)
                            if hit is None:
                                has_bubble_now = (
                                    bool(has_bubble_fn(frame))
                                    if callable(has_bubble_fn)
                                    else False
                                )
                                if not has_bubble_now:
                                    dialogue_exit_latched = False
                            elif hit.kind != "typing":
                                # Real waiting/choice/teardrop indicators only exist in an active
                                # dialogue, never on a closing bubble after overworld HUD appears.
                                dialogue_exit_latched = False
                        if hit is None:
                            last_choice_sig = None
                            last_choice_at = 0.0
                            bg_key_stall_count = 0
                            bg_key_last_sig = None
                            bg_use_click_fallback = False
                            _reset_choice_cache()
                            if dialogue_miss_since is None:
                                dialogue_miss_since = now_d
                            elif (now_d - dialogue_miss_since) >= self.DIALOGUE_BURST_GRACE:
                                last_teardrop_sig = None
                                last_teardrop_at = 0.0
                                typing_acted_sig = None
                                dialogue_burst_active = False
                                dialogue_exit_latched = False
                                harvest_coord.reset_dialogue_sig()
                        elif not self.stopped and adapter.window_alive():
                            dialogue_active_now = True
                            last_dialogue_seen_at = now_d
                            dialogue_miss_since = None
                            is_fg = adapter.foreground()
                            if hit.kind == "waiting":
                                last_teardrop_sig = None
                                last_teardrop_at = 0.0
                                # Keep the revealed line's signature across `○ ○ ○` so the 1-frame
                                # gap between dots vanishing and teardrop appearing does not fire
                                # a redundant blind typing speedup.
                                typing_acted_sig = self._bubble_text_sig(frame, self.capture_vertical_scale)
                                last_choice_sig = None
                                last_choice_at = 0.0
                                _reset_choice_cache()
                            elif hit.kind == "choice":
                                typing_acted_sig = None
                                should_pick = (
                                    choice_mode == "first"
                                    or (choice_mode == "single" and hit.choice_count == 1)
                                )
                                boxes = (
                                    hit.choice_boxes
                                    if hit.choice_boxes
                                    else ((hit.box,) if hit.box is not None else ())
                                )
                                curr_choice_sig = (
                                    self._choice_menu_sig(frame, choice_menu_roi(boxes))
                                    if boxes
                                    else None
                                )
                                is_same_choice = (
                                    last_choice_sig is not None
                                    and curr_choice_sig is not None
                                    and (now_d - last_choice_at) < self.SAME_CHOICE_RETRY_GUARD
                                    and not self._bubble_text_changed(last_choice_sig, curr_choice_sig)
                                )
                                if should_pick and hit.box is not None:
                                    if not is_same_choice:
                                        if not self._choice_boxes_settled(choice_cache.settle_boxes, boxes):
                                            # Choice capsules slide in from the right and stagger vertically;
                                            # wait until two consecutive polls show stable pill count & bounds
                                            # before running blacklist OCR or clicking.
                                            choice_cache.settle_boxes = boxes
                                            choice_cache.sig = None
                                            choice_cache.matched = None
                                            choice_cache.empty_streak = 0
                                            dialogue_burst_active = True
                                        else:
                                            blocked, matched_kw = self._should_skip_choice_menu(
                                                frame, hit, choice_blacklist, choice_cache
                                            )
                                            if blocked:
                                                if (
                                                    matched_kw is None
                                                    and choice_cache.empty_streak > 0
                                                ):
                                                    dialogue_burst_active = True
                                                else:
                                                    dialogue_burst_active = False
                                                    last_teardrop_sig = self._bubble_text_sig(
                                                        frame, self.capture_vertical_scale
                                                    )
                                                    last_teardrop_at = now_d
                                                    if matched_kw and choice_cache.logged_kw != matched_kw:
                                                        choice_cache.logged_kw = matched_kw
                                                        choice_blocks += 1
                                                        self.log(
                                                            f"检测到友邻/受保护对话选项（命中「{matched_kw}」），已暂停自动选择等待手动操作。",
                                                            detail=True,
                                                        )
                                            else:
                                                acted = self._click_choice(adapter, hit.box, is_fg)
                                                if acted:
                                                    action_ts = wall_time.monotonic()
                                                    last_choice_sig = curr_choice_sig
                                                    last_choice_at = action_ts
                                                    last_teardrop_sig = self._bubble_text_sig(frame, self.capture_vertical_scale)
                                                    last_teardrop_at = action_ts
                                                    choice_cache.settle_boxes = None
                                                    schedule.cooldowns["dialogue"] = self.CHOICE_COOLDOWN
                                                else:
                                                    last_teardrop_sig = None
                                                    last_teardrop_at = 0.0
                                else:
                                    choice_cache.settle_boxes = None
                                    dialogue_burst_active = False
                                    last_teardrop_sig = self._bubble_text_sig(frame, self.capture_vertical_scale)
                                    last_teardrop_at = now_d
                            elif hit.kind == "teardrop":
                                _reset_choice_cache()
                                last_choice_sig = None
                                last_choice_at = 0.0
                                sig = self._bubble_text_sig(frame, self.capture_vertical_scale)
                                is_same_teardrop = (
                                    last_teardrop_sig is not None
                                    and (now_d - last_teardrop_at) < self.SAME_TEARDROP_RETRY_GUARD
                                    and not self._bubble_text_changed(last_teardrop_sig, sig)
                                )
                                if not is_same_teardrop:
                                    harvest_coord.observe_dialogue(
                                        self,
                                        frame,
                                        now_d,
                                        dialogue_sig=sig,
                                        sig_changed=True,
                                    )
                                    if not is_fg and not bg_use_click_fallback and binding.kind == "key":
                                        if bg_key_last_sig is not None and not self._bubble_text_changed(bg_key_last_sig, sig):
                                            bg_key_stall_count += 1
                                            if bg_key_stall_count >= 2:
                                                bg_use_click_fallback = True
                                                self.log(
                                                    "后台键盘消息连续 2 次未被游戏响应，已临时切换为短暂借用鼠标的后台点击推进。",
                                                    detail=True,
                                                )
                                        else:
                                            bg_key_stall_count = 0
                                        bg_key_last_sig = sig
                                    else:
                                        bg_key_stall_count = 0
                                        bg_key_last_sig = None
                                    acted = self._advance_dialogue(
                                        adapter,
                                        is_fg,
                                        prefer_bg_click=bg_use_click_fallback,
                                    )
                                    if acted:
                                        last_teardrop_sig = sig
                                        last_teardrop_at = wall_time.monotonic()
                                        typing_acted_sig = None
                                        schedule.cooldowns["dialogue"] = self.TEARDROP_COOLDOWN
                            elif hit.kind == "typing":
                                _reset_choice_cache()
                                last_choice_sig = None
                                last_choice_at = 0.0
                                sig = self._bubble_text_sig(frame, self.capture_vertical_scale)
                                is_closing_same_line = (
                                    last_teardrop_sig is not None
                                    and not self._bubble_text_changed(last_teardrop_sig, sig)
                                )
                                already_sped = (
                                    typing_acted_sig is not None
                                    and not self._bubble_text_changed(typing_acted_sig, sig)
                                )
                                if not dialogue_exit_latched and not is_closing_same_line and not already_sped:
                                    acted = self._advance_dialogue(
                                        adapter,
                                        is_fg,
                                        prefer_bg_click=bg_use_click_fallback,
                                    )
                                    if acted:
                                        typing_acted_sig = sig
                                        last_teardrop_sig = None
                                        last_teardrop_at = 0.0
                                        schedule.cooldowns["dialogue"] = self.TYPING_COOLDOWN
                            if acted:
                                dialogue_burst_active = True
                                dialogue_miss_since = None
                                advances += 1
                                if advances == 1 or advances % 25 == 0:
                                    self.log(
                                        f"自动对话已触发 {advances} 次（最近状态：{hit.kind} / {hit.template}）。",
                                        detail=True,
                                    )
                    schedule.intervals["dialogue"] = self._dialogue_poll_interval(
                        foreground=adapter.foreground(),
                        can_bg_capture=can_bg_capture,
                        burst_active=dialogue_burst_active,
                    )
                    schedule.checked("dialogue", wall_time.monotonic(), acted=acted)

                if "auto_sprint" in due:
                    sprint_acted = False
                    now_s = wall_time.monotonic()
                    in_dialogue_guard = dialogue_active_now or (now_s - last_dialogue_seen_at) < 0.55
                    if (
                        frame is not None
                        and not in_dialogue_guard
                        and sprint_button_state(
                            frame,
                            vertical_scale=self.capture_vertical_scale,
                            horizontal_scale=self.capture_horizontal_scale,
                        ) is False
                        and adapter.foreground()
                        and not self.stopped
                    ):
                        if not dialogue_on and self._detector.ready and self._detector.detect(frame, include_waiting=True) is not None:
                            last_dialogue_seen_at = now_s
                        elif has_unmodified_key_down(sprint_movement_keys) and adapter.foreground() and not self.stopped:
                            sprint_acted = bool(self.controller.post_click_key(VK_LSHIFT).wait().succeeded)
                            if sprint_acted:
                                sprints += 1
                                if sprints == 1 or sprints % 20 == 0:
                                    self.log(f"自动疾跑已触发 {sprints} 次。", detail=True)
                    schedule.checked("auto_sprint", wall_time.monotonic(), acted=sprint_acted)

                # Priority: check zero-stamina auto-eat on its own 0.80s cadence OR lazily
                # right before a stamina tool fires (avoiding 10 Hz redundant checks).
                now_eat_guard = wall_time.monotonic()
                frame_cache.begin_eat_check(
                    self._food_vision is not None
                    and (
                        (
                            eat_pending_verify
                            and last_eat_at > 0.0
                            and (now_eat_guard - last_eat_at) < self.AUTO_EAT_GUARD
                        )
                        or (
                            eat_confirmed_at > 0.0
                            and (now_eat_guard - eat_confirmed_at) < self.AUTO_EAT_GUARD
                        )
                    )
                )

                def _check_auto_eat(*, force_schedule_mark: bool = False) -> bool:
                    nonlocal eats, eat_stall_streak, eat_pending_verify, eat_started_from_zero, eat_retry_armed
                    nonlocal last_eat_at, eat_confirmed_at, eat_cooldown_until, bag_guard, eat_toast_consumed
                    nonlocal recovered_polls
                    if self._food_vision is None or bag_backoff is None or frame_cache.eat_checked:
                        return frame_cache.eat_blocks_stamina_tools
                    frame_cache.mark_eat_checked()
                    eat_acted = False
                    now_e = wall_time.monotonic()
                    in_dialogue_guard = dialogue_active_now or (now_e - last_dialogue_seen_at) < 0.60
                    in_eat_anim = (
                        (eat_pending_verify and last_eat_at > 0.0 and (now_e - last_eat_at) < self.AUTO_EAT_GUARD)
                        or (eat_confirmed_at > 0.0 and (now_e - eat_confirmed_at) < self.AUTO_EAT_GUARD)
                    )
                    if in_eat_anim:
                        frame_cache.set_eat_blocked(True)
                    if frame is not None and adapter.foreground() and not self.stopped:
                        # 仅本轮 Z 后接管背包。跨帧确认，不阻塞常驻其他功能。
                        if eat_pending_verify and bag_guard is not None:
                            age = now_e - last_eat_at
                            visible = (
                                0 <= age < (5.2 if bag_guard.presses else self.AUTO_EAT_GUARD)
                                and not self._food_vision.is_hud_visible(frame)
                                and is_food_bag(frame, self.capture_horizontal_scale)
                            )
                            if bag_guard.should_close(visible, now_e):
                                if bag_guard.presses == 1:
                                    eat_toast_consumed = False  # 确认误开背包，保留原有退避补按。
                                    bag_backoff.record(self)
                                    recovered_polls = 0
                                eat_retry_armed = False
                                closed = self._press_escape(adapter, foreground=True)
                                self.log("自动吃食物误开背包，已发送 Esc。" if closed else "食物背包关闭按键发送失败。")
                            if bag_guard.presses and not visible:
                                ready = self._food_vision.is_hud_visible(frame) and self._is_auto_eat_hud_clear(
                                    frame, tab_visible=_get_tab_visible()
                                )
                                if ready or age >= 5.2:
                                    eat_pending_verify = False
                                    eat_stall_streak += 1
                                    delay = self.AUTO_EAT_RETRY_COOLDOWN if ready and bag_backoff.openings == 1 else self.AUTO_EAT_COOLDOWN
                                    eat_cooldown_until = now_e + delay
                                    if not ready:
                                        self.log("食物背包关闭后未确认快捷栏恢复，停止本轮补按。")
                            if visible or bag_guard.presses:
                                schedule.cooldowns["auto_eat"] = bag_guard.POLL_S
                                schedule.checked("auto_eat", now_e, acted=True)
                                frame_cache.set_eat_blocked(True)
                                return True
                        # The overeat prompt ("现在似乎还不是很饿，需要吃饭吗？" + 继续食用/取消)
                        # renders as a dialogue choice bubble, so `dialogue_active_now` is True
                        # while it is open. Check and cancel it BEFORE the `in_dialogue_guard`
                        # check whenever Auto-Eat itself recently pressed Z.
                        if (
                            dismiss_overeat_confirm is not None
                            and last_eat_at > 0.0
                            and (now_e - last_eat_at) < 6.0
                            and not self._food_vision.is_hud_visible(frame)
                            and dismiss_overeat_confirm(self, frame)
                        ):
                            eat_acted = True
                            eat_pending_verify = False
                            eat_confirmed_at = wall_time.monotonic()
                            eat_retry_armed = False
                            eat_stall_streak = 0
                            eat_cooldown_until = eat_confirmed_at + self.AUTO_EAT_COOLDOWN
                            schedule.cooldowns["auto_eat"] = self.AUTO_EAT_COOLDOWN
                            frame_cache.set_eat_blocked(True)
                        elif not in_dialogue_guard:
                            hud_clear = self._is_auto_eat_hud_clear(frame, tab_visible=_get_tab_visible())
                            food_st = self._food_vision.inspect_resident(frame, hud_clear=hud_clear, now=now_e)
                            # 背包关闭时快捷栏可能先于体力数字出现，不能用单帧非零解除保护。
                            if bag_backoff.openings:
                                recovered = hud_clear and food_st.hud_visible and not food_st.hunger_zero and not food_st.low_stamina_toast
                                recovered_polls = recovered_polls + 1 if recovered else 0
                                if recovered_polls >= 2:
                                    bag_backoff.reset()
                            # 同一条力气不足提示可能比进食动画更长。仅在可操作的 HUD 上
                            # 确认提示消失后才接收下一条；零饥饿时视觉层会跳过提示检测。
                            if hud_clear and food_st.hud_visible and not food_st.hunger_zero and not food_st.low_stamina_toast:
                                eat_toast_consumed = False
                            should_eat = food_st.should_eat and (food_st.hunger_zero or not eat_toast_consumed)
                            # Only a new rejection shortly after our own Z can bypass the cooldown.
                            # A lingering toast must not turn a retry into another immediate retry.
                            if now_e - last_eat_at >= self.AUTO_EAT_GUARD:
                                eat_retry_armed = False
                            rejected = (
                                hud_clear and food_st.hud_visible and food_st.food_configured
                                and (should_eat or eat_retry_armed)
                                and self._food_vision.eat_rejected(frame)
                            )
                            fast_retry = rejected and eat_retry_armed and now_e - last_eat_at >= 0.15
                            if fast_retry:
                                eat_retry_armed = False
                                eat_pending_verify = False
                            elif eat_pending_verify and hud_clear and now_e - last_eat_at >= self.AUTO_EAT_VERIFY_DELAY:
                                # 等恢复可操作后再验效，工具动作或其他界面遮挡不能证明已经进食。
                                food_hud_changed = not food_st.hud_visible or not food_st.food_configured
                                hunger_recovered = eat_started_from_zero and not food_st.hunger_zero
                                if food_hud_changed or hunger_recovered:
                                    eat_retry_armed = False
                                    eat_pending_verify = False
                                    eat_confirmed_at = last_eat_at
                                    eat_stall_streak = 0
                                    eat_cooldown_until = last_eat_at + self.AUTO_EAT_COOLDOWN
                                    schedule.cooldowns["auto_eat"] = self.AUTO_EAT_COOLDOWN
                                    in_eat_anim = (now_e - eat_confirmed_at) < self.AUTO_EAT_GUARD
                                    frame_cache.set_eat_blocked(in_eat_anim)
                                else:
                                    eat_pending_verify = False
                                    eat_stall_streak += 1
                                    if eat_stall_streak < self.AUTO_EAT_BACKOFF_STREAK:
                                        retry_cd = self.AUTO_EAT_RETRY_COOLDOWN
                                    elif eat_stall_streak == self.AUTO_EAT_BACKOFF_STREAK:
                                        retry_cd = self.AUTO_EAT_COOLDOWN
                                    else:
                                        retry_cd = 8.0
                                    eat_cooldown_until = last_eat_at + retry_cd
                                    schedule.cooldowns["auto_eat"] = retry_cd
                                    in_eat_anim = (
                                        eat_confirmed_at > 0.0
                                        and (now_e - eat_confirmed_at) < self.AUTO_EAT_GUARD
                                    )
                                    frame_cache.set_eat_blocked(in_eat_anim)
                            if should_eat or fast_retry:
                                # 使用工具（浇水/挥网/抛竿/做菜）或打开任意界面（Tab 隐藏/地图/来电）时
                                # 直接跳过，既不盲按 Z 也不累加 eat_stall_streak 落入长冷却。
                                if not hud_clear or eat_pending_verify or bag_backoff.paused:
                                    pass
                                elif fast_retry or now_e >= eat_cooldown_until:
                                    eat_acted = self._tap_food(self.game_keys.get("food").code)
                                    if eat_acted:
                                        eats += 1
                                        last_eat_at = wall_time.monotonic()
                                        bag_guard = FoodBagGuard()
                                        eat_pending_verify = True
                                        eat_started_from_zero = food_st.hunger_zero
                                        if food_st.low_stamina_toast:
                                            eat_toast_consumed = True
                                        eat_retry_armed = not rejected
                                        eat_cooldown_until = last_eat_at + self.AUTO_EAT_RETRY_COOLDOWN
                                        schedule.cooldowns["auto_eat"] = (
                                            self.AUTO_EAT_REJECTION_CHECK if eat_retry_armed else self.AUTO_EAT_INTERVAL
                                        )
                                        frame_cache.set_eat_blocked(True)
                                        if fast_retry:
                                            self.log("自动吃食物：检测到「当前状态无法打开界面」，已补按一次 Z。", detail=True)
                                        elif eats == 1 or eats % 10 == 0 or food_st.low_stamina_toast:
                                            trigger_reason = (
                                                "检测到力气不足提示"
                                                if food_st.low_stamina_toast and not food_st.hunger_zero
                                                else "饥饿值为 0"
                                            )
                                            self.log(
                                                f"自动吃食物已触发 {eats} 次（{trigger_reason}，已按 Z）。",
                                                detail=True,
                                            )
                                elif eat_stall_streak < self.AUTO_EAT_BACKOFF_STREAK and in_eat_anim:
                                    frame_cache.set_eat_blocked(True)
                            elif hud_clear and not in_eat_anim:
                                eat_stall_streak = 0
                                schedule.cooldowns["auto_eat"] = self.AUTO_EAT_COOLDOWN
                    if force_schedule_mark or eat_acted:
                        schedule.checked("auto_eat", wall_time.monotonic(), acted=eat_acted)
                    return frame_cache.eat_blocks_stamina_tools

                if "auto_eat" in due and self._food_vision is not None:
                    _check_auto_eat(force_schedule_mark=True)

                if "fishing" in due and self._fishing_vision is not None:
                    fishing_acted = False
                    can_reel_now = adapter.foreground() or (
                        not adapter.capture_requires_foreground and adapter.capturable()
                    )
                    if (
                        not dialogue_active_now
                        and not frame_cache.eat_blocks_stamina_tools
                        and frame is not None
                        and can_reel_now
                        and not self.stopped
                    ):
                        bite = self._fishing_vision.detect_assist_bite(frame, tab_visible=_get_tab_visible())
                        # 鱼咬钩瞬间鱼竿正抛在水中，强行按 Z 既吃不到食物又会错过提竿时机；
                        # 已通过上方 `not eat_blocks_stamina_tools` 避免与正在进行的进食动画冲突。
                        if bite is not None:
                            fishing_acted = True
                            reels += 1
                            result = self._run_auto_reel(adapter, self._fishing_vision)
                            harvest_coord.record_assist_fishing_reel(
                                used_background=bool(result.used_background),
                            )
                            caught_name = None
                            catch_rarity = None
                            caught_radiant = False
                            if result.outcome in ("caught", "new_catch"):
                                try:
                                    from maapetit.agent.fishing_vision import (
                                        inspect_catch_toast_rarity,
                                        recognize_catch_info,
                                        wait_for_catch_dialogue_settle,
                                    )

                                    catch_rarity, _ = inspect_catch_toast_rarity(result.catch_toast_frames)
                                    settled_dialogue = result.dialogue_frame
                                    if (
                                        result.outcome == "new_catch"
                                        and settled_dialogue is not None
                                        and self._detector.ready
                                    ):
                                        settled_dialogue, _ = wait_for_catch_dialogue_settle(
                                            self,
                                            self._detector.detect,
                                            settled_dialogue,
                                        )
                                    catch_info = recognize_catch_info(
                                        self,
                                        dialogue_frame=settled_dialogue,
                                        toast_frames=result.catch_toast_frames,
                                        live_fallback=False,
                                    )
                                    caught_name = catch_info.name
                                    caught_radiant = catch_info.is_radiant
                                except Exception:
                                    caught_name = None
                                uid_probe_frame = (
                                    result.catch_toast_frames[0]
                                    if result.catch_toast_frames
                                    else (result.dialogue_frame if result.dialogue_frame is not None else frame)
                                )
                                harvest_coord.record_assist_fishing_catch(
                                    self,
                                    probe_frame=uid_probe_frame,
                                    caught_name=caught_name,
                                    rarity=catch_rarity,
                                    is_radiant=caught_radiant,
                                    is_new=(result.outcome == "new_catch"),
                                    red_events=result.red_events,
                                    used_background=bool(result.used_background),
                                    now=wall_time.monotonic(),
                                )
                            else:
                                uid_probe_frame = (
                                    result.catch_toast_frames[0]
                                    if result.catch_toast_frames
                                    else (result.dialogue_frame if result.dialogue_frame is not None else frame)
                                )
                                harvest_coord.record_assist_fishing_uncaught_reel(
                                    self,
                                    probe_frame=uid_probe_frame,
                                    used_background=bool(result.used_background),
                                    timed_out=result.outcome in ("timeout", "focus_lost"),
                                )
                            radiant_tag = "【焕彩】" if caught_radiant else ""
                            name_tag = f"{caught_name}{radiant_tag}，" if caught_name else (f"{radiant_tag}，" if radiant_tag else "")
                            bg_tag = "，后台收线" if result.used_background else ""
                            self.log(
                                f"自动提竿第 {reels} 次完成（{name_tag}状态：{result.outcome}，红线控线 {result.red_events} 次{bg_tag}）。",
                                detail=True,
                            )
                    schedule.checked("fishing", wall_time.monotonic(), acted=fishing_acted)

                if "harvest_stats" in due and harvest_coord.watcher is not None:
                    harvest_acted = False
                    if frame is not None and not self.stopped:
                        now_h = wall_time.monotonic()
                        harvest_acted = harvest_coord.observe_toast(self, frame, now_h)
                        if not dialogue_on and self._detector.ready and _get_tab_visible() is not True:
                            try:
                                d_hit = self._detector.detect(frame, include_waiting=False)
                                if d_hit is not None and d_hit.kind == "teardrop":
                                    d_sig = self._bubble_text_sig(frame, self.capture_vertical_scale)
                                    sig_changed = (
                                        harvest_last_passive_sig is None
                                        or self._bubble_text_changed(harvest_last_passive_sig, d_sig)
                                    )
                                    if sig_changed:
                                        harvest_coord.observe_dialogue(
                                            self,
                                            frame,
                                            now_h,
                                            dialogue_sig=d_sig,
                                            sig_changed=True,
                                        )
                                        harvest_last_passive_sig = d_sig
                                elif d_hit is None:
                                    harvest_last_passive_sig = None
                                    harvest_coord.reset_dialogue_sig()
                            except Exception:
                                pass
                    schedule.checked("harvest_stats", wall_time.monotonic(), acted=harvest_acted)

                if "pickup" in due:
                    pickup_acted = False
                    # Guard: 3D interact (`F`) requires foreground, never during or right after a dialogue bubble.
                    now_p = wall_time.monotonic()
                    in_dialogue_guard = dialogue_active_now or (now_p - last_dialogue_seen_at) < 0.55
                    if not in_dialogue_guard and frame is not None and adapter.foreground() and not self.stopped:
                        # If dialogue_on is disabled, still double-check no dialogue bubble is open.
                        if not dialogue_on and self._detector.ready and self._detector.detect(frame, include_waiting=True) is not None:
                            last_dialogue_seen_at = now_p
                        else:
                            p_hit = self._pickup.detect(frame, runtime=self)
                            if p_hit is not None and adapter.foreground() and not self.stopped:
                                pickup_acted = self._trigger_pickup(adapter, True, mode=pickup_mode)
                                if pickup_acted:
                                    pickups += 1
                                    if pickups == 1 or pickups % 20 == 0:
                                        self.log(
                                            f"自动拾取已触发 {pickups} 次（{p_hit.label} / {p_hit.kind}）。",
                                            detail=True,
                                        )
                    schedule.checked("pickup", wall_time.monotonic(), acted=pickup_acted)

                if "auto_jump" in due and has_jump_prompt is not None:
                    jump_acted = False
                    now_j = wall_time.monotonic()
                    in_dialogue_guard = dialogue_active_now or (now_j - last_dialogue_seen_at) < 0.55
                    if not in_dialogue_guard and frame is not None and adapter.foreground() and not self.stopped:
                        if has_jump_prompt(
                            frame,
                            vertical_scale=self.capture_vertical_scale,
                            horizontal_scale=self.capture_horizontal_scale,
                        ):
                            if jump_binding.kind == "mouse":
                                jump_acted = adapter.click_mouse(jump_binding.code, seconds=0.04)
                            else:
                                jump_acted = bool(self.controller.post_click_key(jump_binding.code).wait().succeeded)
                            if jump_acted:
                                jumps += 1
                                if jumps == 1 or jumps % 20 == 0:
                                    self.log(
                                        f"自动跳跃已触发 {jumps} 次（检测到右侧黄色跳跃提示）。",
                                        detail=True,
                                    )
                    schedule.checked("auto_jump", wall_time.monotonic(), acted=jump_acted)

                # Share one half-res yellow candidate scan across both auto_catch and auto_bug.
                def _get_yellow_candidates() -> list[tuple[int, int, int, int]]:
                    return frame_cache.get_yellow_candidates(
                        lambda: (
                            extract_yellow_candidates(frame)
                            if extract_yellow_candidates is not None and frame is not None
                            else []
                        )
                    )

                catch_acted = False
                if "auto_catch" in due and self._tongs_vision is not None:
                    now_c = wall_time.monotonic()
                    in_dialogue_guard = dialogue_active_now or (now_c - last_dialogue_seen_at) < 0.55
                    if (
                        not in_dialogue_guard
                        and not frame_cache.eat_blocks_stamina_tools
                        and frame is not None
                        and adapter.foreground()
                        and not self.stopped
                    ):
                        cands = _get_yellow_candidates()
                        c_hit = self._tongs_vision.detect(frame, candidates=cands) if cands else None
                        if c_hit is not None and not _check_auto_eat() and adapter.foreground() and not self.stopped:
                            catch_acted = adapter.click_mouse(0, seconds=0.05)
                            if catch_acted:
                                catches += 1
                                if catches == 1 or catches % 15 == 0:
                                    self.log(
                                        f"自动赶海已触发 {catches} 次（提示={c_hit.icon_score:.2f}）。",
                                        detail=True,
                                    )
                    schedule.checked("auto_catch", wall_time.monotonic(), acted=catch_acted)

                if "auto_bug" in due and self._bug_vision is not None:
                    bug_acted = False
                    now_b = wall_time.monotonic()
                    in_dialogue_guard = dialogue_active_now or (now_b - last_dialogue_seen_at) < 0.55
                    if (
                        not catch_acted
                        and not in_dialogue_guard
                        and not frame_cache.eat_blocks_stamina_tools
                        and frame is not None
                        and adapter.foreground()
                        and not self.stopped
                    ):
                        cands = _get_yellow_candidates()
                        b_hit = self._bug_vision.detect(frame, candidates=cands) if cands else None
                        if b_hit is not None and not _check_auto_eat() and adapter.foreground() and not self.stopped:
                            bug_acted = adapter.click_mouse(0, seconds=0.05)
                            if bug_acted:
                                bugs += 1
                                if bugs == 1 or bugs % 15 == 0:
                                    self.log(
                                        f"自动捕虫已触发 {bugs} 次（提示={b_hit.icon_score:.2f}）。",
                                        detail=True,
                                    )
                    schedule.checked("auto_bug", wall_time.monotonic(), acted=bug_acted)

                if "cooking" in due and cook_ctrl is not None:
                    cook_acted = False
                    can_cook_now = adapter.foreground() or (
                        not adapter.capture_requires_foreground and adapter.capturable()
                    )
                    if frame is not None and can_cook_now and not self.stopped:
                        is_fg = adapter.foreground()
                        decision = cook_ctrl.step(
                            frame,
                            wall_time.monotonic(),
                            tab_visible=(_get_tab_visible() is True),
                            foreground=is_fg,
                            dialogue_active=dialogue_active_now,
                        )
                        if decision.action == "esc" and not self.stopped and adapter.window_alive():
                            if decision.kind == "skip":
                                cook_acted = self._press_escape(adapter, is_fg)
                            else:
                                cook_acted = self._click_point_restore_cursor(
                                    adapter,
                                    cook_continue_pt,
                                    is_fg,
                                    seconds=0.04,
                                )
                            if cook_acted:
                                cooking_clicks += 1
                                now_done = wall_time.monotonic()
                                cook_ctrl.on_acted(decision, now_done)
                                schedule.cooldowns["cooking"] = decision.cooldown
                                if cooking_clicks == 1 or cooking_clicks % 10 == 0:
                                    stage_labels = {
                                        "skip": "按 Esc 跳过烹饪过场",
                                        "stage2": "点击安全空白处加速第二阶段结算展示",
                                        "reward": "点击安全空白处关闭获得物品页",
                                    }
                                    stage = stage_labels.get(decision.kind, decision.kind)
                                    self.log(
                                        f"辅助做菜已触发 {cooking_clicks} 次（最近状态：{stage}，score={decision.primary_score:.2f}/{decision.secondary_score:.2f}）。",
                                        detail=True,
                                    )
                    schedule.checked("cooking", wall_time.monotonic(), acted=cook_acted)

                if "crafting" in due and craft_ctrl is not None:
                    craft_acted = False
                    can_craft_now = adapter.foreground() or (
                        not adapter.capture_requires_foreground and adapter.capturable()
                    )
                    if frame is not None and can_craft_now and not self.stopped:
                        is_fg = adapter.foreground()
                        decision = craft_ctrl.step(
                            frame,
                            wall_time.monotonic(),
                            tab_visible=(_get_tab_visible() is True),
                            dialogue_active=dialogue_active_now,
                        )
                        if decision.action != "none" and not self.stopped and adapter.window_alive():
                            if decision.action == "esc":
                                craft_acted = self._press_escape(adapter, is_fg)
                            elif decision.action == "click" and decision.click_point is not None:
                                # Bounded UI button (`继续制作`): avoid instant SetCursorPos snap-back
                                # right after LBUTTONUP, which makes Unity EventSystem cancel OnPointerClick
                                # as a pointer-exit drag-out.
                                craft_acted = self._click_point(
                                    adapter,
                                    decision.click_point,
                                    is_fg,
                                    seconds=0.06,
                                )
                            if craft_acted:
                                crafting_clicks += 1
                                now_done = wall_time.monotonic()
                                craft_ctrl.on_acted(decision, now_done)
                                schedule.cooldowns["crafting"] = decision.cooldown
                                if crafting_clicks == 1 or crafting_clicks % 10 == 0:
                                    stage_labels = {
                                        "skip": "按 Esc 跳过制作动画",
                                        "continue": "点击「继续制作」返回图桌列表",
                                    }
                                    stage = stage_labels.get(decision.kind, decision.kind)
                                    self.log(
                                        f"辅助制作已触发 {crafting_clicks} 次（最近状态：{stage}，score={decision.primary_score:.2f}/{decision.secondary_score:.2f}）。",
                                        detail=True,
                                    )
                    schedule.checked("crafting", wall_time.monotonic(), acted=craft_acted)

                # Share one orange gift-badge scan across Footprints & Encyclopedia (only when Tab HUD is hidden).
                ui_claim_due = (
                    self._collection_vision is not None
                    and claim_helpers is not None
                    and ("footprints" in due or "encyclopedia" in due)
                )
                shared_badges: list[tuple[int, int]] | None = None
                if (
                    ui_claim_due
                    and not dialogue_active_now
                    and frame is not None
                    and adapter.foreground()
                    and not self.stopped
                    and _get_tab_visible() is not True
                ):
                    shared_badges = self._collection_vision.scan_gift_badges(frame)
                elif ui_claim_due and _get_tab_visible() is True:
                    # Back in 3D world -> reset per-visit reject/stall latches cleanly.
                    fp_reject_sig = None
                    fp_stalled_sig = None
                    enc_reject_sig = None
                    enc_stalled_sig = None

                if "footprints" in due and self._collection_vision is not None and claim_helpers is not None:
                    fp_acted = False
                    if (
                        shared_badges is not None
                        and frame is not None
                        and adapter.foreground()
                        and not self.stopped
                        and self._collection_vision.has_footprints_cue(
                            frame,
                            badges=shared_badges,
                            horizontal_scale=self.capture_horizontal_scale,
                        )
                    ):
                        hdr_sig = self._collection_vision.header_signature(
                            frame, claim_helpers.FOOTPRINTS_HEADER_ROI
                        )
                        body_sig = self._collection_vision.header_signature(
                            frame, (40, 68, 1200, 632)
                        )
                        is_rejected = (
                            fp_reject_sig is not None
                            and not self._collection_vision.sig_changed(fp_reject_sig, hdr_sig)
                        )
                        is_stalled = (
                            fp_stalled_sig is not None
                            and not self._collection_vision.sig_changed(fp_stalled_sig, body_sig)
                        )
                        if not is_rejected and not is_stalled:
                            on_fp = (
                                self.find_text(
                                    claim_helpers.FOOTPRINTS_HEADER_KEYWORDS,
                                    roi=claim_helpers.FOOTPRINTS_HEADER_ROI,
                                    frame=frame,
                                )
                                is not None
                            )
                            if not on_fp:
                                fp_reject_sig = hdr_sig
                            else:
                                fp_reject_sig = None
                                fp_aborted = False

                                def _fp_stopped() -> bool:
                                    nonlocal fp_aborted
                                    if self.stopped or not adapter.foreground():
                                        fp_aborted = True
                                        return True
                                    return False

                                perm_got, daily_got = claim_helpers.claim_footprints_current_page(
                                    self,
                                    self._collection_vision.badge_template,
                                    resident_mode=True,
                                    capture_fn=self._capture_assist,
                                    click_fn=lambda x, y, d: self._assist_click(adapter, x, y, d),
                                    scroll_fn=lambda x, y, dy, st, d: self._assist_scroll(
                                        adapter, x, y, dy, st, d
                                    ),
                                    swipe_fn=lambda x1, y1, x2, y2, dur, d: self._assist_swipe(
                                        adapter, x1, y1, x2, y2, dur, d
                                    ),
                                    sleep_fn=self._assist_pause,
                                    now_fn=wall_time.monotonic,
                                    is_stopped=_fp_stopped,
                                )
                                total_fp = perm_got + daily_got
                                if total_fp > 0:
                                    fp_acted = True
                                    fp_stalled_sig = None
                                    footprints_claims += total_fp
                                    detail_part = (
                                        f"（常驻 {perm_got} 项，每日绕圈 {daily_got} 次）"
                                        if daily_got > 0
                                        else ""
                                    )
                                    self.log(
                                        f"常驻足迹手册自动领取完成：本次领取 {total_fp} 项{detail_part}（累计 {footprints_claims} 项）。",
                                        detail=True,
                                    )
                                else:
                                    if not fp_aborted and not _fp_stopped():
                                        fp_stalled_sig = body_sig
                    schedule.checked("footprints", wall_time.monotonic(), acted=fp_acted)
                    if fp_acted:
                        now_fp = wall_time.monotonic()
                        for name in due:
                            if name != "footprints":
                                schedule.checked(name, now_fp, acted=False)
                        continue

                if "encyclopedia" in due and self._collection_vision is not None and claim_helpers is not None:
                    enc_acted = False
                    if (
                        shared_badges is not None
                        and frame is not None
                        and adapter.foreground()
                        and not self.stopped
                        and self._collection_vision.has_encyclopedia_cue(frame, badges=shared_badges)
                    ):
                        hdr_sig = self._collection_vision.header_signature(
                            frame, (20, 15, 270, 75)
                        )
                        body_sig = self._collection_vision.header_signature(
                            frame, claim_helpers.BADGE_SCAN_ROI
                        )
                        is_rejected = (
                            enc_reject_sig is not None
                            and not self._collection_vision.sig_changed(enc_reject_sig, hdr_sig)
                        )
                        is_stalled = (
                            enc_stalled_sig is not None
                            and not self._collection_vision.sig_changed(enc_stalled_sig, body_sig)
                        )
                        if not is_rejected and not is_stalled:
                            in_main = claim_helpers.is_encyclopedia_main_header(self, frame)
                            in_value_page = (
                                not in_main
                                and claim_helpers.is_encyclopedia_value_header(self, frame)
                            )
                            in_category = (
                                not in_main
                                and not in_value_page
                                and self.find_text(
                                    claim_helpers.ENCYCLOPEDIA_CATEGORY_KEYWORDS,
                                    roi=claim_helpers.ENCYCLOPEDIA_CATEGORY_HEADER_ROI,
                                    frame=frame,
                                )
                                is not None
                                and (
                                    claim_helpers.is_encyclopedia_bar_expanded(frame)
                                    or self.find_text(
                                        "收集度",
                                        roi=claim_helpers.ENCYCLOPEDIA_CAPSULE_ROI,
                                        frame=frame,
                                    )
                                    is not None
                                )
                            )
                            if not in_main and not in_value_page and not in_category:
                                enc_reject_sig = hdr_sig
                            else:
                                enc_reject_sig = None
                                enc_click = lambda x, y, d: self._assist_click(adapter, x, y, d)
                                enc_scroll = lambda x, y, dy, st, d: self._assist_scroll(
                                    adapter, x, y, dy, st, d
                                )
                                enc_swipe = lambda x1, y1, x2, y2, dur, d: self._assist_swipe(
                                    adapter, x1, y1, x2, y2, dur, d
                                )
                                enc_press_key = lambda k, d: self._assist_press_key(adapter, k, d)
                                enc_aborted = False

                                def _enc_stopped() -> bool:
                                    nonlocal enc_aborted
                                    if self.stopped or not adapter.foreground():
                                        enc_aborted = True
                                        return True
                                    return False

                                if in_main:
                                    got = claim_helpers.claim_encyclopedia_main_page(
                                        self,
                                        self._collection_vision.badge_template,
                                        resident_mode=True,
                                        capture_fn=self._capture_assist,
                                        click_fn=enc_click,
                                        scroll_fn=enc_scroll,
                                        swipe_fn=enc_swipe,
                                        press_key_fn=enc_press_key,
                                        sleep_fn=self._assist_pause,
                                        now_fn=wall_time.monotonic,
                                        is_stopped=_enc_stopped,
                                    )
                                elif in_value_page:
                                    got = claim_helpers.claim_encyclopedia_collection_value_page(
                                        self,
                                        self._collection_vision.badge_template,
                                        return_to_main=False,
                                        capture_fn=self._capture_assist,
                                        click_fn=enc_click,
                                        press_key_fn=enc_press_key,
                                        sleep_fn=self._assist_pause,
                                        now_fn=wall_time.monotonic,
                                        is_stopped=_enc_stopped,
                                    )
                                else:
                                    got = claim_helpers.claim_encyclopedia_category_page(
                                        self,
                                        self._collection_vision.badge_template,
                                        return_to_main=False,
                                        capture_fn=self._capture_assist,
                                        click_fn=enc_click,
                                        scroll_fn=enc_scroll,
                                        swipe_fn=enc_swipe,
                                        press_key_fn=enc_press_key,
                                        sleep_fn=self._assist_pause,
                                        is_stopped=_enc_stopped,
                                    )
                                if got > 0:
                                    enc_acted = True
                                    enc_stalled_sig = None
                                    encyclopedia_claims += got
                                    self.log(
                                        f"常驻万象收藏自动领取完成：本次领取 {got} 项收藏奖励（累计 {encyclopedia_claims} 项）。",
                                        detail=True,
                                    )
                                else:
                                    if not enc_aborted and not _enc_stopped():
                                        post_frame = self._capture_assist()
                                        enc_stalled_sig = (
                                            self._collection_vision.header_signature(
                                                post_frame, claim_helpers.BADGE_SCAN_ROI
                                            )
                                            if post_frame is not None
                                            else body_sig
                                        )
                    schedule.checked("encyclopedia", wall_time.monotonic(), acted=enc_acted)
            return True

        try:
            if session is not None:
                with session.coalesce_stop_queries(0.2), session.background_observation():
                    return _loop()
            return _loop()
        except GameWindowClosed:
            self.log("游戏窗口已关闭，自动对话已暂停等待重连。")
            return True
        except TaskStopped:
            return True
        finally:
            harvest_coord.finish_all()
            try:
                from maapetit.agent.telemetry import emit_event, record_task_metrics

                assist_dur = round(max(0.0, wall_time.monotonic() - assist_started), 1)
                assist_counts = {
                    "advances": advances,
                    "choice_blocks": choice_blocks,
                    "pickups": pickups,
                    "reels": reels,
                    "eats": eats,
                    "jumps": jumps,
                    "catches": catches,
                    "bugs": bugs,
                    "shore_catches": harvest_coord.shore_catches,
                    "insect_catches": harvest_coord.insect_catches,
                    "cooking_clicks": cooking_clicks,
                    "crafting_clicks": crafting_clicks,
                    "rhythm_runs": rhythm_runs,
                    "rhythm_rounds": rhythm_rounds,
                    "rhythm_notes": rhythm_notes,
                    "rhythm_failures": rhythm_failures,
                    "footprints_claims": footprints_claims,
                    "encyclopedia_claims": encyclopedia_claims,
                }
                if rhythm_bar_n > 0:
                    assist_counts["rhythm_avg_bar_sec"] = round(rhythm_bar_sum / rhythm_bar_n, 3)
                record_task_metrics(**assist_counts)
                if assist_dur >= 10.0:
                    emit_event(
                        "assist_summary",
                        {
                            "duration_s": assist_dur,
                            "enabled": sorted(intervals.keys()),
                            **assist_counts,
                        },
                    )
            except Exception:
                pass
            try:
                adapter.release()
            except Exception:
                pass
