"""Shared OpenCV crafting assist vision helpers for 《星布谷地》(Petit Planet).

Kept in a registration-free module so resident assist (`daily/exploration.py`)
and offline unit tests can import it cleanly without re-running `@agent_action`.

Detects:
1. Crafting detail screen confirmation button (`确认制作`) in the bottom-right:
   used strictly as a menu gate to arm crafting cutscene skipping, keeping all
   unrelated story/event/travel `[Esc] 跳过` cutscenes untouched.
2. Crafting cutscene skip prompt (`[Esc] 跳过 ⏭`) in the top-right corner:
   reuses `CookingVision.detect_skip()` and its background-invariant templates.
3. Crafting completion screen (`制作完成` banner + `继续制作` button):
   requires both the top-left golden `制作完成` banner and bottom-right dark
   `继续制作` pill button to match simultaneously before clicking `继续制作`
   (returning directly to the workbench item list without increasing clicks for
   users who want to exit).
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

from maapetit.agent.img_types import Frame
from maapetit.agent.cooking_vision import CookingVision
from maapetit.agent.daily.runtime import RESOURCE
from maapetit.agent.game_view import hud_roi, panel_roi
from maapetit.agent.vision import anisotropic_scale


# Normalized 1280x720 ROIs with generous margins around calibrated UI positions.
CONFIRM_BTN_ROI = (940, 620, 260, 90)
DONE_TITLE_ROI = (90, 70, 240, 95)
CONTINUE_BTN_ROI = (680, 595, 240, 90)

# Thresholds calibrated with >0.43 separation margin against 1,000+ historical non-crafting frames.
CONFIRM_CC_THRESHOLD = 0.76
DONE_TITLE_CC_THRESHOLD = 0.76
CONTINUE_CC_THRESHOLD = 0.76

DARK_PILL_MIN_RATIO = 0.40
DARK_PILL_BRIGHT_TEXT_MIN_RATIO = 0.04
DARK_PILL_MIN_STD = 18.0

DONE_BANNER_YELLOW_MIN_RATIO = 0.40
DONE_BANNER_MIN_STD = 16.0


@dataclass(frozen=True)
class CraftingHit:
    kind: str  # "confirm" | "skip" | "complete"
    click_point: tuple[int, int]
    primary_score: float
    secondary_score: float


@dataclass(frozen=True)
class CraftingStepDecision:
    action: str  # "none" | "esc" | "click"
    kind: str  # "idle" | "craft_menu" | "skip" | "post_skip" | "continue" | "complete_closing" | "done"
    click_point: tuple[int, int] | None = None
    cooldown: float = 0.0
    primary_score: float = 0.0
    secondary_score: float = 0.0


@dataclass(frozen=True)
class _CompleteTemplates:
    done_title_gray: Frame
    continue_gray: Frame


class CraftingVision:
    """Fast (<1ms) detector for workbench crafting detail, skip cutscene, and completion screens."""

    def __init__(
        self,
        image_root: Path = RESOURCE / "image" / "exploration",
        *,
        skip_vision: CookingVision | None = None,
        horizontal_scale_fn: Callable[[], float] | None = None,
    ):
        self._image_root = image_root
        self._horizontal_scale_fn = horizontal_scale_fn
        self._scaled_cache: dict[tuple[int, float], Frame] = {}
        self._complete_cache: dict[float, _CompleteTemplates] = {}
        self._skip_vision = (
            skip_vision
            if skip_vision is not None
            else CookingVision(image_root=image_root, horizontal_scale_fn=horizontal_scale_fn)
        )
        self._confirm_gray: Frame | None = None
        self._complete: _CompleteTemplates | None = None
        self._load_templates()

    def horizontal_scale(self) -> float:
        """Ultrawide horizontal squeeze of the frames this detector is fed."""
        if self._horizontal_scale_fn is None:
            return 1.0
        try:
            return min(1.0, max(0.4, float(self._horizontal_scale_fn())))
        except Exception:
            return 1.0

    def _scaled(self, template: Frame | None) -> Frame | None:
        """Narrow a template by the current horizontal squeeze (cached per scale)."""
        if template is None:
            return None
        scale = self.horizontal_scale()
        if scale >= 0.999:
            return template
        key = (id(template), scale)
        cached = self._scaled_cache.get(key)
        if cached is None:
            cached = anisotropic_scale(template, scale_x=scale)
            self._scaled_cache[key] = cached
        return cached

    def _scaled_complete(self) -> _CompleteTemplates | None:
        complete = self._complete
        if complete is None:
            return None
        scale = self.horizontal_scale()
        if scale >= 0.999:
            return complete
        cached = self._complete_cache.get(scale)
        if cached is None:
            cached = _CompleteTemplates(
                done_title_gray=anisotropic_scale(complete.done_title_gray, scale_x=scale),
                continue_gray=anisotropic_scale(complete.continue_gray, scale_x=scale),
            )
            self._complete_cache[scale] = cached
        return cached

    def _load_gray(self, filename: str) -> Frame | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
        if raw is None or raw.ndim != 3:
            return None
        return np.ascontiguousarray(cv2.cvtColor(raw, cv2.COLOR_BGR2GRAY))

    def _load_templates(self) -> None:
        self._confirm_gray = self._load_gray("craft_confirm_btn.png")
        done_title = self._load_gray("craft_done_title.png")
        cont = self._load_gray("craft_continue_btn.png")
        self._complete = (
            _CompleteTemplates(done_title_gray=done_title, continue_gray=cont)
            if done_title is not None and cont is not None
            else None
        )

    @property
    def skip_ready(self) -> bool:
        return self._skip_vision.skip_ready

    @property
    def confirm_ready(self) -> bool:
        return self._confirm_gray is not None

    @property
    def complete_ready(self) -> bool:
        return self._complete is not None

    @property
    def ready(self) -> bool:
        return self.skip_ready and self.confirm_ready and self.complete_ready

    @staticmethod
    def _safe_match_max(crop_gray: Frame, template_gray: Frame) -> tuple[float, int, int]:
        if crop_gray.shape[0] < template_gray.shape[0] or crop_gray.shape[1] < template_gray.shape[1]:
            return (0.0, 0, 0)
        res = cv2.matchTemplate(crop_gray, template_gray, cv2.TM_CCOEFF_NORMED)
        res = np.nan_to_num(res, nan=0.0, posinf=0.0, neginf=0.0)
        _, max_val, _, max_loc = cv2.minMaxLoc(res)
        return (float(max_val), int(max_loc[0]), int(max_loc[1]))

    @staticmethod
    def _verify_dark_pill_patch(patch_bgr: Frame, patch_gray: Frame) -> float | None:
        """Verify dark charcoal pill interior with crisp light text; returns dark pixel ratio or None."""
        if patch_bgr.size == 0 or float(patch_gray.std()) < DARK_PILL_MIN_STD:
            return None
        dark = (
            (patch_bgr[:, :, 0] <= 115)
            & (patch_bgr[:, :, 1] <= 115)
            & (patch_bgr[:, :, 2] <= 120)
        )
        dark_ratio = float(dark.mean())
        if dark_ratio < DARK_PILL_MIN_RATIO:
            return None
        bright_ratio = float((patch_gray >= 150).mean())
        if bright_ratio < DARK_PILL_BRIGHT_TEXT_MIN_RATIO:
            return None
        return dark_ratio

    @staticmethod
    def _verify_gold_banner_patch(patch_bgr: Frame, patch_gray: Frame) -> float | None:
        """Verify golden-yellow `制作完成` ribbon banner with dark text; returns yellow ratio or None."""
        if patch_bgr.size == 0 or float(patch_gray.std()) < DONE_BANNER_MIN_STD:
            return None
        hsv = cv2.cvtColor(patch_bgr, cv2.COLOR_BGR2HSV)
        yellow = (
            (hsv[:, :, 0] >= 14)
            & (hsv[:, :, 0] <= 34)
            & (hsv[:, :, 1] >= 90)
            & (hsv[:, :, 2] >= 170)
        )
        yellow_ratio = float(yellow.mean())
        if yellow_ratio < DONE_BANNER_YELLOW_MIN_RATIO:
            return None
        return yellow_ratio

    def detect_confirm_button(self, frame: Frame) -> CraftingHit | None:
        """Detect bottom-right `确认制作` button on the crafting detail screen."""
        if self._confirm_gray is None or frame.ndim != 3:
            return None
        rx, ry, rw, rh = hud_roi(CONFIRM_BTN_ROI, self.horizontal_scale())
        if frame.shape[0] < ry + rh or frame.shape[1] < rx + rw:
            return None
        confirm_gray = self._scaled(self._confirm_gray)
        if confirm_gray is None:
            return None
        crop_bgr = frame[ry : ry + rh, rx : rx + rw]
        crop_gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
        cc, lx, ly = self._safe_match_max(crop_gray, confirm_gray)
        if cc < CONFIRM_CC_THRESHOLD:
            return None
        th, tw = confirm_gray.shape[:2]
        patch_bgr = crop_bgr[ly : ly + th, lx : lx + tw]
        patch_gray = crop_gray[ly : ly + th, lx : lx + tw]
        dark_ratio = self._verify_dark_pill_patch(patch_bgr, patch_gray)
        if dark_ratio is None:
            return None
        abs_x, abs_y = rx + lx, ry + ly
        return CraftingHit(
            kind="confirm",
            click_point=(int(abs_x + tw // 2), int(abs_y + th // 2)),
            primary_score=cc,
            secondary_score=dark_ratio,
        )

    def detect_skip(self, frame: Frame) -> CraftingHit | None:
        """Detect top-right `[Esc] 跳过 ⏭` on the crafting cutscene."""
        if not self.skip_ready or frame.ndim != 3:
            return None
        hit = self._skip_vision.detect_skip(frame)
        if hit is None:
            return None
        return CraftingHit(
            kind="skip",
            click_point=hit.click_point,
            primary_score=hit.primary_score,
            secondary_score=hit.secondary_score,
        )

    def detect_complete(self, frame: Frame) -> CraftingHit | None:
        """Detect `制作完成` top-left golden banner + bottom-right `继续制作` button."""
        complete = self._scaled_complete()
        if complete is None or frame.ndim != 3:
            return None
        scale = self.horizontal_scale()
        tx, ty, tw_roi, th_roi = hud_roi(DONE_TITLE_ROI, scale)
        cx, cy, cw_roi, ch_roi = panel_roi(CONTINUE_BTN_ROI, scale)
        if (
            frame.shape[0] < max(ty + th_roi, cy + ch_roi)
            or frame.shape[1] < max(tx + tw_roi, cx + cw_roi)
        ):
            return None

        title_bgr = frame[ty : ty + th_roi, tx : tx + tw_roi]
        title_gray = cv2.cvtColor(title_bgr, cv2.COLOR_BGR2GRAY)
        title_cc, tlx, tly = self._safe_match_max(title_gray, complete.done_title_gray)
        if title_cc < DONE_TITLE_CC_THRESHOLD:
            return None
        tth, ttw = complete.done_title_gray.shape[:2]
        if self._verify_gold_banner_patch(
            title_bgr[tly : tly + tth, tlx : tlx + ttw],
            title_gray[tly : tly + tth, tlx : tlx + ttw],
        ) is None:
            return None

        cont_bgr = frame[cy : cy + ch_roi, cx : cx + cw_roi]
        cont_gray = cv2.cvtColor(cont_bgr, cv2.COLOR_BGR2GRAY)
        cont_cc, clx, cly = self._safe_match_max(cont_gray, complete.continue_gray)
        if cont_cc < CONTINUE_CC_THRESHOLD:
            return None
        cth, ctw = complete.continue_gray.shape[:2]
        if self._verify_dark_pill_patch(
            cont_bgr[cly : cly + cth, clx : clx + ctw],
            cont_gray[cly : cly + cth, clx : clx + ctw],
        ) is None:
            return None

        abs_cx, abs_cy = cx + clx, cy + cly
        return CraftingHit(
            kind="complete",
            click_point=(int(abs_cx + ctw // 2), int(abs_cy + cth // 2)),
            primary_score=title_cc,
            secondary_score=cont_cc,
        )


class CraftingSkipController:
    """Menu-gated crafting cutscene skipper and `继续制作` auto-clicker.

    - Stage 1 (`[Esc] 跳过 ⏭`) is ONLY allowed after the crafting detail screen
      (`确认制作`) has been observed within `craft_menu_arm_window`, and clears
      immediately whenever the 3D world `Tab` HUD reappears or the window expires.
      Unrelated story/event/sailing/cooking cutscenes never trigger Esc.
    - Stage 2 (`制作完成` + `继续制作`) clicks `继续制作` when both the golden
      completion banner and the `继续制作` button are visible, returning cleanly to
      the crafting list screen and disarming immediately once closed.
    """

    def __init__(
        self,
        vision: CraftingVision,
        *,
        require_menu_gate: bool = True,
        craft_menu_arm_window: float = 10.0,
        post_skip_window: float = 8.0,
        complete_close_window: float = 4.0,
        skip_cooldown: float = 0.18,
        continue_cooldown: float = 0.40,
        max_continue_presses: int = 4,
    ):
        self._vision = vision
        self.require_menu_gate = bool(require_menu_gate)
        self.craft_menu_arm_window = float(craft_menu_arm_window)
        self.post_skip_window = float(post_skip_window)
        self.complete_close_window = float(complete_close_window)
        self.skip_cooldown = float(skip_cooldown)
        self.continue_cooldown = float(continue_cooldown)
        self.max_continue_presses = int(max_continue_presses)
        self.phase: str = "idle"  # "idle" | "post_skip" | "complete_closing"
        self._craft_menu_armed_until: float = 0.0
        self._armed_until: float = 0.0
        self._complete_miss: int = 0
        self._continue_presses: int = 0

    @property
    def active(self) -> bool:
        return self.phase != "idle"

    def arm_from_craft_menu(self, now: float) -> None:
        self._craft_menu_armed_until = now + self.craft_menu_arm_window

    def is_menu_armed(self, now: float) -> bool:
        return (not self.require_menu_gate) or (now <= self._craft_menu_armed_until)

    def _disarm_sequence(self) -> None:
        self.phase = "idle"
        self._armed_until = 0.0
        self._complete_miss = 0
        self._continue_presses = 0

    def reset(self) -> None:
        self._disarm_sequence()
        self._craft_menu_armed_until = 0.0

    def step(
        self,
        frame: Frame,
        now: float,
        *,
        tab_visible: bool = False,
        dialogue_active: bool = False,
    ) -> CraftingStepDecision:
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return CraftingStepDecision("none", self.phase)

        if dialogue_active:
            if self.phase != "idle" and now > self._armed_until:
                self._disarm_sequence()
            return CraftingStepDecision("none", self.phase)

        if tab_visible:
            was_active = self.phase != "idle"
            self.reset()
            return CraftingStepDecision("none", "done" if was_active else "idle")

        if self._craft_menu_armed_until > 0.0 and now > self._craft_menu_armed_until:
            self._craft_menu_armed_until = 0.0

        # Crafting detail screen (`确认制作`) both arms Stage 1 entry and cleanly disarms any prior sequence.
        confirm_hit = self._vision.detect_confirm_button(frame)
        if confirm_hit is not None:
            was_active = self.phase != "idle"
            self._disarm_sequence()
            self.arm_from_craft_menu(now)
            return CraftingStepDecision(
                "none",
                "done" if was_active else "craft_menu",
                primary_score=confirm_hit.primary_score,
                secondary_score=confirm_hit.secondary_score,
            )

        if self.phase != "idle" and now > self._armed_until:
            self._disarm_sequence()
            return CraftingStepDecision("none", "done")

        # Stage 1: `[Esc] 跳过 ⏭` is strictly gated on prior crafting-detail observation (or active post_skip).
        if self.phase == "post_skip" or (self.phase == "idle" and self.is_menu_armed(now)):
            skip_hit = self._vision.detect_skip(frame)
            if skip_hit is not None:
                return CraftingStepDecision(
                    "esc",
                    "skip",
                    cooldown=self.skip_cooldown,
                    primary_score=skip_hit.primary_score,
                    secondary_score=skip_hit.secondary_score,
                )

        # Stage 2: `制作完成` + `继续制作` click (allowed after Stage 1 skip, or when menu-armed in case
        # the player pressed Esc manually or let the cutscene finish).
        if self.phase != "idle" or self.is_menu_armed(now):
            comp_hit = self._vision.detect_complete(frame)
            if comp_hit is not None:
                if self.phase == "complete_closing" and self._continue_presses >= self.max_continue_presses:
                    self.reset()
                    return CraftingStepDecision("none", "done")
                return CraftingStepDecision(
                    "click",
                    "continue",
                    click_point=comp_hit.click_point,
                    cooldown=self.continue_cooldown,
                    primary_score=comp_hit.primary_score,
                    secondary_score=comp_hit.secondary_score,
                )

        if self.phase == "complete_closing":
            self._complete_miss += 1
            if self._complete_miss >= 2:
                # Returned to the workbench list screen (`手工图桌 / 全部`): clear menu gate too so
                # exiting the workbench never leaves a stale arming window for unrelated cutscenes.
                self.reset()
                return CraftingStepDecision("none", "done")
            return CraftingStepDecision("none", "complete_closing")

        return CraftingStepDecision("none", self.phase)

    def on_acted(self, decision: CraftingStepDecision, now: float) -> None:
        if decision.action == "esc" and decision.kind == "skip":
            self.phase = "post_skip"
            self._armed_until = now + self.post_skip_window
            self._complete_miss = 0
            self._continue_presses = 0
        elif decision.action == "click" and decision.kind == "continue":
            if self.phase != "complete_closing":
                self.phase = "complete_closing"
                self._armed_until = now + self.complete_close_window
                self._continue_presses = 1
            else:
                self._continue_presses += 1
            self._complete_miss = 0
