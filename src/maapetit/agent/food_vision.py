"""Shared ultra-fast (<0.2ms, zero-OCR) hunger & quick-eat food detector for 《星布谷地》.

Kept in a registration-free module so auto-fishing actions (`action/coastal_fishing.py`,
`action/inland_lake_fishing.py`, `action/bazaar_bridge_fishing.py`) and resident
exploration assist (`daily/exploration.py`) can share it without re-importing `@agent_action`.

At the 1280x720 reference size the food HUD sits in the lower right. Its position
and scale vary with the equipped tool, the planting HUD, and the display aspect
ratio. Find the [Z] keycap first, then check the adjacent gauge and food slot.
"""
from __future__ import annotations

from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field, replace
import math
from pathlib import Path
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from maapetit.agent.protocols import FoodVisionProtocol

import cv2
import numpy as np

from maapetit.agent.game_view import horizontal_scale_of, hud_roi, panel_roi
from maapetit.agent.img_types import Frame
from maapetit.agent.daily.runtime import RESOURCE
from maapetit.agent.task_control import task_time
from maapetit.agent.vision import anisotropic_scale, prepared_template


VK_Z = ord("Z")
VK_ESCAPE = 27

FOOD_Z_ROI = (1072, 588, 42, 34)
HUNGER_ZERO_ROI = (1006, 560, 38, 32)
FOOD_SLOT_ROI = (1066, 554, 52, 46)
_FOOD_KEY_SEARCH_ROI = (1048, 575, 110, 87)
_FOOD_KEY_SCALE_Y = (0.90, 1.06)
# Calibrated from real 1280x720 《星布谷地》 low-stamina tool toast screenshot
# ("没有力气时无法使用工具，试试摇树或烹饪，获得并食用食物。" pill at (410, 162, 462, 46),
# leading "没有力气" glyphs at (432, 173, 66, 24)).
# The toast can shift vertically when the game uses the full 16:10 viewport.
# Keep both crops on the same rows so text must line up with the center of the pill.
LOW_STAMINA_TOAST_ROI = (380, 136, 520, 108)
LOW_STAMINA_STRIP_ROI = (585, LOW_STAMINA_TOAST_ROI[1], 110, LOW_STAMINA_TOAST_ROI[3])
# Calibrated from real 1280x720 《星布谷地》 overeat prompt screenshot:
# - Cream dialogue bubble: "现在似乎还不是很饿，需要吃饭吗？" at (537, 574, 194, 58)
# - Right-side choice capsules: "继续食用" (862, 354, 125, 46) & "取消" (862, 410, 88, 47)
OVEREAT_BUBBLE_ROI = (360, 535, 560, 145)
OVEREAT_CHOICE_ROI = (820, 260, 420, 250)
MIRACLE_MODAL_ROI = (260, 200, 760, 380)
OVEREAT_CANCEL_KEYWORDS = ("取消", "cancel")
OVEREAT_CONTINUE_KEYWORDS = ("继续食用", "繼續食用", "确定食用", "確定食用", "确认食用", "eat more")
MIRACLE_CONFIRM_BUTTON_LABELS = (
    "继续食用",
    "繼續食用",
    "eat more",
    "确定",
    "確定",
    "确认",
    "確認",
    "confirm",
)
MIRACLE_FOOD_CONFIRM_KEYWORDS = (
    "难得烹饪",
    "難得烹飪",
    "奇迹般的美味",
    "奇蹟般的美味",
    "miracle of flavor",
    "exceptionally prepared",
)
OVEREAT_CONFIRM_KEYWORDS = (
    "还不是很饿",
    "還不是很餓",
    "不是很饿",
    "似乎还是很饱",
    "似乎還是很飽",
    "还是很饱",
    "即便再吃",
    "无法增加力气",
    "無法增加體力",
    "需要吃饭吗",
    "需要吃飯嗎",
    "无法恢复",
    "无法完全恢复",
    "不会恢复",
    "溢出",
    "继续食用",
    "繼續食用",
    "确定食用",
    "確定食用",
    "是否食用",
    "确认食用",
    "饱食度已满",
    "体力已满",
    "力气已满",
    "还没消化完",
    "還沒消化完",
    "still full",
    "won't increase my strength",
    "wont increase my strength",
    "very hungry",
    "still want to eat",
    "eat more",
    "still digesting",
    *MIRACLE_FOOD_CONFIRM_KEYWORDS,
)
OVEREAT_CHOICE_SETTLED_MAX_CX = 925.0

EAT_SETTLE_TIMEOUT_S = 4.2
OVEREAT_TOAST_COOLDOWN_S = 1.2
EAT_POLL_INTERVAL_S = 0.45

Z_KEY_CC_THRESHOLD = 0.80
Z_KEY_SQ_THRESHOLD = 0.78
ZERO_MASK_CC_THRESHOLD = 0.76
EMPTY_SLOT_GRAY_CC_THRESHOLD = 0.78
LOW_STAMINA_TOAST_CC_THRESHOLD = 0.78

_HUNGER_ORANGE_LOWER = np.array((4, 135, 135), dtype=np.uint8)
_HUNGER_ORANGE_UPPER = np.array((22, 255, 255), dtype=np.uint8)
_IDLE_ORANGE_LOWER = np.array((2, 88, 85), dtype=np.uint8)
_IDLE_ORANGE_UPPER = np.array((19, 255, 255), dtype=np.uint8)
# At 2560x1440 downsampled to 720p the outlined zero can occupy 141 px
# and score only 0.71 against the thin mask. Require the hole and two polls.
_IDLE_ZERO_CC_THRESHOLD = 0.68


class OCRHitLike(Protocol):
    @property
    def text(self) -> str: ...
    @property
    def box(self) -> tuple[int, int, int, int]: ...


class _FoodRuntime(Protocol):
    @property
    def stopped(self) -> bool: ...
    def ocr(
        self,
        *,
        roi: Sequence[int],
        frame: Frame | None = None,
    ) -> Sequence[OCRHitLike]: ...
    def click(
        self,
        x: int,
        y: int,
        *,
        post_delay: float = 0.45,
        hold_alt: bool = False,
    ) -> bool: ...
    def click_box(self, box: tuple[int, int, int, int], *, post_delay: float = 0.45) -> bool: ...
    def press_key(self, target: int | str, *, post_delay: float = 0.0) -> bool: ...
    def sleep(self, seconds: float) -> None: ...
    def capture(self) -> Frame: ...
    def log(self, text: str, *, detail: bool = False) -> None: ...


@dataclass(frozen=True)
class _DismissSettled:
    result: tuple[bool, int, Frame]


@dataclass(frozen=True)
class _DismissStillHungry:
    pass


@dataclass(frozen=True)
class _DismissTimedOut:
    pass


_DismissPollOutcome = _DismissSettled | _DismissStillHungry | _DismissTimedOut


@dataclass(frozen=True)
class _ModalNone:
    pass


@dataclass(frozen=True)
class _ModalMiracleConfirmed:
    new_deadline: float


@dataclass(frozen=True)
class _ModalOvereatDismissed:
    settled: tuple[bool, int, Frame] | None


_ModalCheckOutcome = _ModalNone | _ModalMiracleConfirmed | _ModalOvereatDismissed


def _min_zero_pixels(scale: float) -> int:
    """Minimum orange pixels for a hollow zero, shrunk with the ultrawide x squeeze."""
    return max(20, round(45 * min(1.0, max(0.4, float(scale)))))


def _matches_any_keyword(text: str, keywords: Iterable[str]) -> bool:
    if not text:
        return False
    lowered = text.casefold()
    return any(kw.casefold() in lowered for kw in keywords)


def _matches_ocr_lines(texts: Iterable[str], keywords: Iterable[str]) -> bool:
    parts = [t.strip() for t in texts if t.strip()]
    if not parts:
        return False
    return _matches_any_keyword("".join(parts), keywords) or _matches_any_keyword(" ".join(parts), keywords)


def is_miracle_food_confirm_texts(texts: Iterable[str]) -> bool:
    """Return True if OCR lines indicate the miracle-dish confirmation prompt (TextMap 4692)."""
    return _matches_ocr_lines(texts, MIRACLE_FOOD_CONFIRM_KEYWORDS)


def is_food_bag(frame: Frame, horizontal_scale: float = 1.0) -> bool:
    """Long-Z quick-food editor: selected consumables tab AND a quick-slot control."""
    if not isinstance(frame, np.ndarray) or frame.shape != (720, 1280, 3):
        return False
    scale = round(horizontal_scale, 3)

    def matches(name: str, roi: tuple[int, int, int, int]) -> bool:
        x, y, w, h = hud_roi(roi, scale)
        crop = frame[y:y+h, x:x+w]
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        path = RESOURCE / "image" / "exploration" / f"food_bag_{name}.png"
        for sy in (1.0, 0.90, 1.06):
            try:
                tpl = prepared_template(path, scale=sy, scale_x=scale / sy, grayscale=True).image
            except (OSError, ValueError):
                return False
            scores = cv2.matchTemplate(gray, tpl, cv2.TM_CCOEFF_NORMED)
            _, score, _, (px, py) = cv2.minMaxLoc(scores)
            if score < 0.84:
                continue
            if name == "remove":
                # All slots occupied: require the orange minus badge, not an arbitrary white dash.
                badge = crop[py:py+tpl.shape[0], px:px+tpl.shape[1]]
                orange = cv2.inRange(
                    cv2.cvtColor(badge, cv2.COLOR_BGR2HSV), np.array((3, 115, 160)), np.array((26, 255, 255))
                )
                if cv2.countNonZero(orange) < 0.3 * orange.size:
                    continue
            return True
        return False

    return matches("tab", (1160, 148, 112, 135)) and (
        matches("slot", (70, 528, 327, 148)) or matches("remove", (105, 510, 283, 133))
    )


@dataclass
class FoodBagBackoff:
    """Count confirmed bag openings across eat sessions, not individual Esc retries."""

    openings: int = 0
    LIMIT = 3

    @property
    def paused(self) -> bool:
        return self.openings >= self.LIMIT

    def record(self, runtime: _FoodRuntime) -> None:
        self.openings += 1
        if self.openings == self.LIMIT:
            runtime.log("连续 3 次进食打开食物背包，已暂停自动进食，请手动进食并检查游戏键位。")

    def reset(self) -> None:
        self.openings = 0


@dataclass
class FoodBagGuard:
    """One post-Z window. Three consecutive matches per Esc, at most two Esc presses."""

    hits: int = 0
    presses: int = 0
    retry_at: float = 0.0
    POLL_S = 0.18

    def should_close(self, visible: bool, now: float) -> bool:
        if not visible or now < self.retry_at or self.presses >= 2:
            self.hits = 0
            return False
        self.hits += 1
        if self.hits < 3:
            return False
        self.hits = 0
        self.presses += 1
        self.retry_at = now + 1.0
        return True


def is_overeat_confirm_texts(texts: Iterable[str]) -> bool:
    """Return True if OCR lines indicate the game's full-stamina / overeat confirmation prompt."""
    return _matches_ocr_lines(texts, OVEREAT_CONFIRM_KEYWORDS)


def _find_cancel_hit(hits: Iterable[OCRHitLike]) -> OCRHitLike | None:
    return next(
        (
            h
            for h in hits
            if _matches_any_keyword(h.text, OVEREAT_CANCEL_KEYWORDS)
        ),
        None,
    )


def _find_miracle_confirm_hit(hits: Iterable[OCRHitLike]) -> OCRHitLike | None:
    """Find the positive button (`确定` / `继续食用` / `Confirm` / `Eat More`), ignoring prompt sentences."""
    for h in hits:
        raw = h.text.strip()
        if not raw or len(raw) > 12:
            continue
        if any(bad in raw for bad in ("吗", "嗎", "?", "？", "美味", "奇迹", "奇蹟", "烹饪", "烹飪", "食用吗")):
            continue
        if _matches_any_keyword(raw, MIRACLE_CONFIRM_BUTTON_LABELS):
            return h
    return None


def _detect_overeat_confirm(
    runtime: _FoodRuntime,
    image: Frame,
    *,
    inspect_bubble: bool = False,
) -> tuple[bool, OCRHitLike | None, bool]:
    """Check whether an eating confirmation prompt is visible.

    Returns `(confirmed, cancel_hit, is_miracle_dish)`.
    """
    choice_hits = runtime.ocr(roi=OVEREAT_CHOICE_ROI, frame=image)
    choice_texts = [h.text for h in choice_hits]
    has_continue_choice = any(
        _matches_any_keyword(t, OVEREAT_CONTINUE_KEYWORDS) for t in choice_texts
    )
    cancel_hit = _find_cancel_hit(choice_hits)

    confirmed = has_continue_choice
    is_miracle = False
    if not confirmed or inspect_bubble:
        bubble_hits = runtime.ocr(roi=OVEREAT_BUBBLE_ROI, frame=image)
        bubble_texts = [h.text for h in bubble_hits]
        all_texts = (*choice_texts, *bubble_texts)
        is_miracle = is_miracle_food_confirm_texts(all_texts)
        if not confirmed:
            confirmed = is_overeat_confirm_texts(all_texts)
        if confirmed and cancel_hit is None:
            cancel_hit = _find_cancel_hit(bubble_hits)
    return (confirmed, cancel_hit, is_miracle)


def _click_cancel_box(
    runtime: _FoodRuntime,
    box: tuple[int, int, int, int],
    *,
    post_delay: float = 0.35,
    hold_alt: bool = False,
) -> bool:
    if hold_alt:
        bx, by, bw, bh = (int(v) for v in box)
        cx, cy = bx + bw // 2, by + bh // 2
        return runtime.click(cx, cy, post_delay=post_delay, hold_alt=True) is not False
    return runtime.click_box(box, post_delay=post_delay) is not False


def _settle_choice_hit(
    runtime: _FoodRuntime,
    hit: OCRHitLike,
    finder: Callable[[Iterable[OCRHitLike]], OCRHitLike | None],
) -> OCRHitLike:
    """Wait briefly when a right-side choice capsule is still sliding leftward into position."""
    if runtime.stopped:
        return hit
    box = hit.box
    cx = float(box[0]) + float(box[2]) / 2.0
    if cx <= OVEREAT_CHOICE_SETTLED_MAX_CX:
        return hit
    best_hit = hit
    prev_cx = cx
    for _ in range(2):
        runtime.sleep(0.25)
        if runtime.stopped:
            break
        refreshed = runtime.capture()
        retry_hits = runtime.ocr(roi=OVEREAT_CHOICE_ROI, frame=refreshed)
        next_hit = finder(retry_hits)
        if next_hit is None:
            break
        best_hit = next_hit
        next_box = next_hit.box
        next_cx = float(next_box[0]) + float(next_box[2]) / 2.0
        if next_cx <= OVEREAT_CHOICE_SETTLED_MAX_CX or abs(next_cx - prev_cx) <= 6.0:
            break
        prev_cx = next_cx
    return best_hit


def _settle_cancel_hit(runtime: _FoodRuntime, cancel_hit: OCRHitLike) -> OCRHitLike:
    return _settle_choice_hit(runtime, cancel_hit, _find_cancel_hit)


def _retry_delayed_dialog_hit(
    runtime: _FoodRuntime,
    probe_fn: Callable[[Frame], OCRHitLike | None],
    *,
    delay_s: float = 0.4,
) -> OCRHitLike | None:
    """Wait briefly once when a dialogue bubble finishes fading in before its action capsules appear."""
    if runtime.stopped:
        return None
    runtime.sleep(delay_s)
    if runtime.stopped:
        return None
    refreshed = runtime.capture()
    return probe_fn(refreshed)


def _confirm_miracle_food_dialog(
    runtime: _FoodRuntime,
    image: Frame,
    *,
    known_miracle: bool = False,
    hold_alt: bool = False,
) -> bool:
    """Confirm eating a miracle dish when the user placed it in `[Z]` and hunger is 0.

    Supports both center confirmation modals (`确定` / `Confirm`) and dialogue choice capsules
    (`继续食用` / `Eat More`). Never clicks unless the prompt explicitly matches TextMap 4692.
    """
    choice_hits = runtime.ocr(roi=OVEREAT_CHOICE_ROI, frame=image)
    confirm_hit = _find_miracle_confirm_hit(choice_hits)
    is_miracle = known_miracle or is_miracle_food_confirm_texts(
        h.text for h in choice_hits
    )
    if not is_miracle or confirm_hit is None:
        modal_hits = runtime.ocr(roi=MIRACLE_MODAL_ROI, frame=image)
        if not is_miracle:
            is_miracle = is_miracle_food_confirm_texts(
                h.text for h in modal_hits
            )
        if is_miracle and confirm_hit is None:
            confirm_hit = _find_miracle_confirm_hit(modal_hits)
    if not is_miracle:
        return False

    if confirm_hit is None:
        def _probe_miracle_button(refreshed: Frame) -> OCRHitLike | None:
            hit = _find_miracle_confirm_hit(runtime.ocr(roi=OVEREAT_CHOICE_ROI, frame=refreshed))
            if hit is not None:
                return hit
            return _find_miracle_confirm_hit(runtime.ocr(roi=MIRACLE_MODAL_ROI, frame=refreshed))

        confirm_hit = _retry_delayed_dialog_hit(runtime, _probe_miracle_button)

    if confirm_hit is None:
        return False
    confirm_hit = _settle_choice_hit(runtime, confirm_hit, _find_miracle_confirm_hit)
    if not _click_cancel_box(runtime, confirm_hit.box, post_delay=0.35, hold_alt=hold_alt):
        return False
    runtime.log("检测到奇迹美味料理的食用确认框，已自动确认食用。", detail=True)
    return True


def _log_overeat_dismissed(runtime: _FoodRuntime, *, is_miracle: bool, via_escape: bool) -> None:
    if is_miracle:
        action = "已按 Esc 取消" if via_escape else "已自动取消"
        runtime.log(
            f"检测到奇迹美味料理的食用确认框，{action}避免误食（请将快捷栏 [Z] 更换为普通料理）。",
            detail=False,
        )
        return
    action = "已按 Esc 取消并继续" if via_escape else "已自动取消并继续"
    runtime.log(f"检测到「还不是很饿」的进食确认框，{action}。", detail=True)


def _dismiss_overeat_confirm_detailed(
    runtime: _FoodRuntime,
    frame: Frame,
    *,
    inspect_bubble: bool = False,
) -> tuple[bool, bool]:
    """Detect and cancel an eating confirmation dialog; returns `(dismissed, is_miracle_dish)`."""
    confirmed, cancel_hit, is_miracle = _detect_overeat_confirm(
        runtime, frame, inspect_bubble=inspect_bubble
    )
    if not confirmed:
        return (False, False)

    # The dialogue bubble can finish fading in ~0.4s before the right-side choice capsules appear.
    # Wait briefly once for the `取消` capsule so we click it cleanly instead of relying on Esc.
    if cancel_hit is None:
        cancel_hit = _retry_delayed_dialog_hit(
            runtime,
            lambda refreshed: _find_cancel_hit(runtime.ocr(roi=OVEREAT_CHOICE_ROI, frame=refreshed)),
        )

    if cancel_hit is not None:
        cancel_hit = _settle_cancel_hit(runtime, cancel_hit)
        if not _click_cancel_box(runtime, cancel_hit.box, post_delay=0.35, hold_alt=False):
            return (False, is_miracle)
        _log_overeat_dismissed(runtime, is_miracle=is_miracle, via_escape=False)
        return (True, is_miracle)
    if runtime.press_key(VK_ESCAPE, post_delay=0.35) is False:
        return (False, is_miracle)
    _log_overeat_dismissed(runtime, is_miracle=is_miracle, via_escape=True)
    return (True, is_miracle)


def dismiss_overeat_confirm(runtime: _FoodRuntime, frame: Frame) -> bool:
    """Detect and cancel the "现在似乎还不是很饿 / 似乎还是很饱" choice dialog without eating.

    In 《星布谷地》 this prompt renders as a standard bottom cream dialogue bubble paired with
    two right-side charcoal choice capsules (`继续食用` and `取消`). Clicking `取消` dismisses
    it cleanly without consuming food.
    """
    return _dismiss_overeat_confirm_detailed(runtime, frame, inspect_bubble=False)[0]


@dataclass
class EatDiagnostics:
    """仅记录本次进食失败的原因，不参与按键、重试或恢复判断。"""

    stop_reason: str = "进食后未能确认体力恢复"


@dataclass
class _SafeEatSession:
    """Explicit state machine backing `perform_safe_eat` without nested `nonlocal` closures."""

    runtime: _FoodRuntime
    food_vision: FoodVisionProtocol
    latest: Frame
    max_attempts: int = 2
    settle_timeout_s: float = EAT_SETTLE_TIMEOUT_S
    poll_interval_s: float = EAT_POLL_INTERVAL_S
    stamina_toast_active_fn: Callable[[Frame], bool] | None = None
    idle_hud_ready_fn: Callable[[Frame], bool] | None = None
    pre_eat_ready_fn: Callable[[Frame], bool] | None = None
    pre_eat_timeout_s: float = 2.6
    pre_eat_settle_s: float = 0.0
    eat_rejected_fn: Callable[[Frame], bool] | None = None
    diagnostics: EatDiagnostics = field(default_factory=EatDiagnostics)
    ref_st: FoodStatus = field(init=False)
    started_from_toast: bool = field(init=False, default=False)
    saw_animation: bool = field(init=False, default=False)

    bag_backoff: FoodBagBackoff = field(init=False)

    def __post_init__(self) -> None:
        # 每个任务复用自己的检测器；不在不同实例或任务间共享失败计数。
        self.bag_backoff = getattr(self.food_vision, "bag_backoff", None) or FoodBagBackoff()
        self.ref_st = self.food_vision.inspect(self.latest)
        self.started_from_toast = bool(
            self.stamina_toast_active_fn is not None
            or (self.ref_st.low_stamina_toast and not self.ref_st.hunger_zero)
        )

    def _is_gameplay_hud_visible(
        self,
        img: Frame,
        *,
        z_hud_visible: bool | None = None,
    ) -> bool:
        if self.idle_hud_ready_fn is not None:
            return bool(self.idle_hud_ready_fn(img))
        return self.food_vision.is_hud_visible(img) if z_hud_visible is None else z_hud_visible

    def _is_recovered(
        self,
        img: Frame,
        st: FoodStatus,
        *,
        hud_visible: bool | None = None,
    ) -> bool:
        hud_ok = self._is_gameplay_hud_visible(img) if hud_visible is None else hud_visible
        if not hud_ok or st.hunger_zero:
            return False
        if self.started_from_toast and st.low_stamina_toast:
            return False
        if self.stamina_toast_active_fn is not None and bool(self.stamina_toast_active_fn(img)):
            return False
        return True

    def _retry_close_stuck_overeat_modal(self) -> bool:
        """If the eating confirmation dialog survived the first click, retry Alt+click and Esc."""
        retried = False
        for retry_idx in range(2):
            if self.runtime.stopped:
                return retried
            still_open, retry_cancel_hit, _ = _detect_overeat_confirm(
                self.runtime, self.latest, inspect_bubble=False
            )
            if not still_open:
                return retried
            retried = True
            if retry_idx == 0 and retry_cancel_hit is not None:
                retry_cancel_hit = _settle_cancel_hit(self.runtime, retry_cancel_hit)
                _click_cancel_box(self.runtime, retry_cancel_hit.box, post_delay=0.35, hold_alt=True)
            else:
                self.runtime.press_key(VK_ESCAPE, post_delay=0.35)
            if self.runtime.stopped:
                return retried
            self.latest = self.runtime.capture()
            if self._is_gameplay_hud_visible(self.latest):
                return retried
        return retried

    def _classify_post_dismiss_frame(
        self,
        img: Frame,
        *,
        was_miracle: bool,
    ) -> _DismissPollOutcome | None:
        hud_ok = self._is_gameplay_hud_visible(img)
        st_after = self.food_vision.inspect(img)
        if was_miracle and (hud_ok or st_after.hunger_zero):
            return _DismissSettled((False, 0, img))
        if not was_miracle and self._is_recovered(img, st_after, hud_visible=hud_ok):
            return _DismissSettled((True, 0, img))
        if st_after.hunger_zero:
            return _DismissStillHungry()
        return None

    def _poll_after_dismiss_once(self, *, was_miracle: bool) -> _DismissPollOutcome:
        immediate = self._classify_post_dismiss_frame(self.latest, was_miracle=was_miracle)
        if immediate is not None:
            return immediate

        # Wait briefly for dialog close animation / stale low-stamina toast fade-out.
        fade_step_s = max(0.15, min(0.4, float(self.poll_interval_s)))
        max_polls = max(1, int(round(OVEREAT_TOAST_COOLDOWN_S / fade_step_s)))
        fade_deadline = task_time.monotonic() + OVEREAT_TOAST_COOLDOWN_S
        for _ in range(max_polls):
            if self.runtime.stopped:
                return _DismissSettled((False, 0, self.latest))
            rem = fade_deadline - task_time.monotonic()
            if rem <= 0:
                break
            self.runtime.sleep(min(fade_step_s, rem))
            if self.runtime.stopped:
                return _DismissSettled((False, 0, self.latest))
            self.latest = self.runtime.capture()
            outcome = self._classify_post_dismiss_frame(self.latest, was_miracle=was_miracle)
            if outcome is not None:
                return outcome
        return _DismissTimedOut()

    def _after_overeat_dismiss(
        self,
        *,
        was_miracle: bool = False,
    ) -> tuple[bool, int, Frame] | None:
        """Verify state after cancelling an overeat prompt without re-pressing `Z` on full stamina."""
        self.latest = self.runtime.capture()
        first = self._poll_after_dismiss_once(was_miracle=was_miracle)
        if isinstance(first, _DismissSettled):
            return first.result
        if isinstance(first, _DismissStillHungry):
            return None

        # First cancel click may have landed mid-slide or been swallowed without Alt cursor mode.
        if self._retry_close_stuck_overeat_modal():
            second = self._poll_after_dismiss_once(was_miracle=was_miracle)
            if isinstance(second, _DismissSettled):
                return second.result
            if isinstance(second, _DismissStillHungry):
                return None

        if was_miracle or self.started_from_toast:
            return (False, 0, self.latest)
        # When full stamina auto-hides the `[Z]` widget and no `idle_hud_ready_fn` is available,
        # confirm the overeat prompt actually closed; the game itself already proved hunger > 0.
        if (
            self.idle_hud_ready_fn is None
            and not _detect_overeat_confirm(self.runtime, self.latest)[0]
        ):
            return (True, 0, self.latest)
        return (False, 0, self.latest)

    def _try_dismiss_blocking_dialog(
        self,
        *,
        inspect_bubble: bool = True,
        require_hud_hidden: bool = True,
    ) -> tuple[bool, tuple[bool, int, Frame] | None]:
        """Try dismissing a blocking overeat/miracle prompt; returns `(dismissed, terminal_result)`."""
        if require_hud_hidden and (
            self.food_vision.is_hud_visible(self.latest) or self._is_gameplay_hud_visible(self.latest)
        ):
            return (False, None)
        dismissed, was_miracle = _dismiss_overeat_confirm_detailed(
            self.runtime, self.latest, inspect_bubble=inspect_bubble
        )
        if not dismissed:
            return (False, None)
        return (True, self._after_overeat_dismiss(was_miracle=was_miracle))

    def _wait_pre_eat_ready(
        self,
        attempt_idx: int,
        pre_eat_ready_fn: Callable[[Frame], bool],
    ) -> tuple[bool, int, Frame] | None:
        """按 Z 前等待主界面恢复空闲（未在使用工具且无弹窗/地图/对话遮挡），避免吞 Z。

        返回 `None` 表示已就绪可按 Z；返回三元组表示提前结束（已恢复/食物耗尽/停止/超时跳过）。
        仅当调用方显式传入 `pre_eat_ready_fn` 时启用，保持既有 `idle_hud_ready_fn` 行为零变更。
        """
        step_s = max(0.10, min(0.20, float(self.poll_interval_s)))
        settled = False
        blocked = False
        pre_deadline = task_time.monotonic() + max(0.0, float(self.pre_eat_timeout_s))
        while not self.runtime.stopped:
            # 仅靠体力条归零触发时，首次按键前必须仍能看见快捷栏；隐藏不是零体力。
            needs_visible_slot = not self.saw_animation and (
                attempt_idx > 1 or (self.ref_st.hunger_zero and not self.started_from_toast)
            )
            blocked = self.eat_rejected_fn is not None and self.eat_rejected_fn(self.latest)
            if not blocked and pre_eat_ready_fn(self.latest) and (
                not needs_visible_slot or self.food_vision.is_hud_visible(self.latest)
            ):
                # 松键或等上一口动画结束时，体力可能已经恢复。力气不足提示可在非零时
                # 触发，不能仅因数值非零跳过该分支。先看恢复，再判断最后一份是否用完。
                st_pre = self.food_vision.inspect(self.latest)
                if (
                    (not self.bag_backoff.openings or settled or self.pre_eat_settle_s <= 0.0)
                    and self.ref_st.hunger_zero
                    and not self.started_from_toast
                    and not st_pre.low_stamina_toast
                    and (st_pre.hud_visible or self.saw_animation)
                    and self._is_recovered(self.latest, st_pre)
                ):
                    return (True, int(self.saw_animation), self.latest)
                if st_pre.hud_visible and not st_pre.food_configured:
                    self.diagnostics.stop_reason = "快捷栏未配置食物"
                    return (False, 0, self.latest)
                if self.pre_eat_settle_s <= 0.0 or settled:
                    return None
                self.runtime.sleep(self.pre_eat_settle_s)
                if self.runtime.stopped:
                    return (False, 0, self.latest)
                self.latest = self.runtime.capture()
                settled = True
                continue
            else:
                settled = False
                dismissed_pre, settled_pre = self._try_dismiss_blocking_dialog(
                    inspect_bubble=True, require_hud_hidden=True
                )
                if dismissed_pre:
                    if settled_pre is not None:
                        return settled_pre
                    continue
            rem = pre_deadline - task_time.monotonic()
            if rem <= 0.0:
                break
            self.runtime.sleep(min(step_s, rem))
            if self.runtime.stopped:
                return (False, 0, self.latest)
            self.latest = self.runtime.capture()
        if not self.runtime.stopped:
            self.diagnostics.stop_reason = "进食前等待工具空闲或界面恢复超时"
            reason = "当前状态无法打开界面" if blocked else "工具未空闲、快捷栏不可见或界面被遮挡"
            self.runtime.log(f"进食前等待超时（{reason}），第 {attempt_idx} 次尝试跳过按 Z。")
        return (False, 0, self.latest)

    def _check_occluding_modal(
        self,
        frame: Frame,
        *,
        miracle_confirm_clicks: int,
        deadline: float,
    ) -> _ModalCheckOutcome:
        """Handle miracle-dish confirmation or overeat cancellation when HUD is hidden after pressing Z."""
        overeat_confirmed, _, is_miracle_bubble = _detect_overeat_confirm(
            self.runtime, frame, inspect_bubble=True
        )
        if (is_miracle_bubble or not overeat_confirmed) and miracle_confirm_clicks < 2:
            if _confirm_miracle_food_dialog(
                self.runtime,
                frame,
                known_miracle=is_miracle_bubble,
                hold_alt=(miracle_confirm_clicks > 0),
            ):
                extended = max(deadline, task_time.monotonic() + max(0.5, float(self.settle_timeout_s)))
                return _ModalMiracleConfirmed(new_deadline=extended)
        if overeat_confirmed and not is_miracle_bubble:
            dismissed_loop, _ = _dismiss_overeat_confirm_detailed(
                self.runtime, frame, inspect_bubble=False
            )
            if dismissed_loop:
                return _ModalOvereatDismissed(settled=self._after_overeat_dismiss(was_miracle=False))
        return _ModalNone()

    def _close_food_bag(self, guard: FoodBagGuard) -> bool:
        """The third matching frame is current. Reconfirm the bag before any second Esc."""
        self._send_bag_escape(guard)
        for _ in range(20):
            if self.runtime.stopped:
                return False
            self.runtime.sleep(guard.POLL_S)
            if self.runtime.stopped:
                return False
            self.latest = self.runtime.capture()
            st = self.food_vision.inspect(self.latest)
            visible = not st.hud_visible and is_food_bag(self.latest, horizontal_scale_of(self.runtime))
            if guard.should_close(visible, task_time.monotonic()):
                self._send_bag_escape(guard)
            if not st.hud_visible or not self._is_gameplay_hud_visible(self.latest):
                continue
            if self.pre_eat_ready_fn is not None and not self.pre_eat_ready_fn(self.latest):
                continue
            if not st.food_configured:
                self.diagnostics.stop_reason = "快捷栏已无食物"
            return st.food_configured
        self.diagnostics.stop_reason = "退出食物背包后未确认快捷栏恢复"
        self.runtime.log("食物背包退出后未确认快捷栏恢复，跳过补按。")
        return False

    def _send_bag_escape(self, guard: FoodBagGuard) -> None:
        if self.runtime.stopped:
            return
        sent = self.runtime.press_key("menu", post_delay=0.0)
        status = "已发送" if sent else "发送失败"
        self.runtime.log(f"进食误开食物背包，第 {guard.presses} 次 Esc {status}，等待快捷栏恢复。")

    def _run_single_attempt(
        self,
        attempt_idx: int,
    ) -> tuple[bool, tuple[bool, int, Frame] | None]:
        """Press `[Z]` once and poll until recovered, modal handled, stopped, or timed out."""
        if self.pre_eat_ready_fn is not None:
            early = self._wait_pre_eat_ready(attempt_idx, self.pre_eat_ready_fn)
            if early is not None:
                return (False, early)

        if self.bag_backoff.paused:
            self.diagnostics.stop_reason = "连续误开食物背包，自动进食已暂停"
            return (False, (False, 0, self.latest))
        self.saw_animation = False
        bag = FoodBagGuard()
        press_at = task_time.monotonic()
        sent = self.runtime.press_key("food", post_delay=0.0)
        if sent is False:
            self.diagnostics.stop_reason = "进食按键发送失败"
            self.runtime.log(f"第 {attempt_idx} 次进食按键发送失败。")
            if self.runtime.stopped:
                return (False, (False, 0, self.latest))
            self.latest = self.runtime.capture()
            return (False, None)
        self.diagnostics.stop_reason = "进食后未能确认体力恢复"
        self.runtime.log(f"已发送第 {attempt_idx} 次进食按键，等待体力恢复。", detail=True)
        deadline = task_time.monotonic() + max(0.5, float(self.settle_timeout_s))
        saw_modal = False
        miracle_confirm_clicks = 0
        toast_wait_polls = 0
        max_toast_wait_polls = max(1, math.ceil(0.9 / max(0.15, float(self.poll_interval_s))))

        while not self.runtime.stopped:
            remaining = deadline - task_time.monotonic()
            interval = bag.POLL_S if bag.hits else max(0.15, float(self.poll_interval_s))
            sleep_s = min(interval, max(0.0, remaining))
            if sleep_s > 0:
                self.runtime.sleep(sleep_s)
            if self.runtime.stopped:
                return (False, (False, 0, self.latest))

            curr = self.runtime.capture()
            self.latest = curr
            z_hud_up = self.food_vision.is_hud_visible(curr)
            hud_up = self._is_gameplay_hud_visible(curr, z_hud_visible=z_hud_up)
            in_bag = not z_hud_up and is_food_bag(curr, horizontal_scale_of(self.runtime))
            if bag.should_close(in_bag, task_time.monotonic()):
                self.saw_animation = False
                self.diagnostics.stop_reason = "进食误开食物背包"
                self.bag_backoff.record(self.runtime)
                if not self._close_food_bag(bag):
                    return (True, (False, 0, self.latest))
                if self.bag_backoff.paused:
                    self.diagnostics.stop_reason = "连续误开食物背包，自动进食已暂停"
                    return (True, (False, 0, self.latest))
                return (True, None)
            if in_bag:
                self.saw_animation = False
                if task_time.monotonic() >= deadline:
                    return (True, (False, 0, self.latest))
                continue
            st = self.food_vision.inspect(curr)
            if self.eat_rejected_fn is not None and self.eat_rejected_fn(curr):
                self.saw_animation = False
                self.diagnostics.stop_reason = "当前状态无法进食"
                self.runtime.log(f"第 {attempt_idx} 次进食被游戏拒绝：当前状态无法打开界面。")
                # 交回下一次按键前的守卫，等提示消失再复核，不额外增加按键次数。
                return (False, None)
            # 快捷栏单独消失不代表进食。工具栏也消失后才允许用满体力隐藏 Z 判定恢复。
            if not hud_up and self.idle_hud_ready_fn is not None:
                self.saw_animation = True
            visible_change = st.hud_visible and self.ref_st.hunger_zero and not st.hunger_zero
            has_evidence = self.saw_animation or visible_change
            if hud_up and not z_hud_up and not has_evidence:
                if task_time.monotonic() >= deadline:
                    break
                continue
            if self._is_recovered(curr, st, hud_visible=hud_up):
                # 由力气不足 toast 触发且启用进食前守卫时，若按 Z 后 <0.9s toast 就自然消失且从未见到
                # HUD 隐藏/饥饿值变化，继续短暂观察避免把工具残余提示淡出误判为吃成功。
                now_poll = task_time.monotonic()
                if (
                    self.started_from_toast
                    and self.pre_eat_ready_fn is not None
                    and (not has_evidence)
                    and toast_wait_polls < max_toast_wait_polls
                    and (now_poll - press_at) < 0.9
                    and now_poll < deadline
                ):
                    toast_wait_polls += 1
                    continue
                return (False, (True, 1, curr))

            if not z_hud_up and not hud_up:
                modal_outcome = self._check_occluding_modal(
                    curr,
                    miracle_confirm_clicks=miracle_confirm_clicks,
                    deadline=deadline,
                )
                if isinstance(modal_outcome, _ModalMiracleConfirmed):
                    miracle_confirm_clicks += 1
                    self.saw_animation = True
                    deadline = modal_outcome.new_deadline
                    continue
                if isinstance(modal_outcome, _ModalOvereatDismissed):
                    saw_modal = True
                    if modal_outcome.settled is not None:
                        return (True, modal_outcome.settled)
                    break

            if task_time.monotonic() >= deadline:
                if not has_evidence and st.hud_visible and st.hunger_zero and st.food_configured:
                    self.runtime.log(f"第 {attempt_idx} 次按 Z 后快捷栏仍有食物，体力仍为 0，未观察到进食动画。")
                break
        return (saw_modal, None)

    def run(self) -> tuple[bool, int, Frame]:
        # Step 0: If an overeat confirmation dialog is already blocking the screen, cancel it first.
        _, settled_0 = self._try_dismiss_blocking_dialog(inspect_bubble=True, require_hud_hidden=True)
        if settled_0 is not None:
            return settled_0

        attempts = max(1, int(self.max_attempts))
        for attempt_idx in range(1, attempts + 1):
            if self.runtime.stopped:
                return (False, 0, self.latest)
            saw_modal, result = self._run_single_attempt(attempt_idx)
            if result is not None:
                if result[0] and result[1] > 0:
                    self.bag_backoff.reset()
                return result
            if saw_modal:
                continue
            # Final check before retrying Z: make sure no confirmation dialog is sitting on screen.
            _, settled_final = self._try_dismiss_blocking_dialog(
                inspect_bubble=True, require_hud_hidden=False
            )
            if settled_final is not None:
                return settled_final
            # Re-check slot before sending a second Z in case food just ran out.
            st_retry = self.food_vision.inspect(self.latest)
            if st_retry.hud_visible and not st_retry.food_configured:
                self.diagnostics.stop_reason = "快捷栏已无食物"
                return (False, 0, self.latest)
        return (False, 0, self.latest)


def perform_safe_eat(
    runtime: _FoodRuntime,
    food_vision: FoodVisionProtocol,
    ref_frame: Frame,
    *,
    max_attempts: int = 2,
    settle_timeout_s: float = EAT_SETTLE_TIMEOUT_S,
    poll_interval_s: float = EAT_POLL_INTERVAL_S,
    stamina_toast_active_fn: Callable[[Frame], bool] | None = None,
    idle_hud_ready_fn: Callable[[Frame], bool] | None = None,
    pre_eat_ready_fn: Callable[[Frame], bool] | None = None,
    pre_eat_timeout_s: float = 2.6,
    pre_eat_settle_s: float = 0.0,
    eat_rejected_fn: Callable[[Frame], bool] | None = None,
    diagnostics: EatDiagnostics | None = None,
) -> tuple[bool, int, Frame]:
    """Press `[Z]` patiently to recover from 0 hunger while preventing double-Z overeat popups.

    Waits for the eating animation (~2-4s) to finish and update the hunger HUD instead of rapidly
    re-pressing `Z`, and cancels any overeat confirmation dialog if one appears.
    When `idle_hud_ready_fn` (e.g. bottom-right `Tab`/rod idle HUD) is provided:
    - Eating does not exit early mid-animation while the tool HUD is still hidden.
    - Full-stamina states where the `[Z]` widget auto-hides still count as recovered once the
      idle tool HUD returns and hunger is no longer `0`.
    When triggered from an OCR low-stamina toast (even if template `low_stamina_toast` missed),
    pass `stamina_toast_active_fn` so recovery requires the toast to actually disappear.

    Returns `(recovered_ok, eats_added, latest_frame)`.
    """
    return _SafeEatSession(
        runtime=runtime,
        food_vision=food_vision,
        latest=ref_frame,
        max_attempts=max_attempts,
        settle_timeout_s=settle_timeout_s,
        poll_interval_s=poll_interval_s,
        stamina_toast_active_fn=stamina_toast_active_fn,
        idle_hud_ready_fn=idle_hud_ready_fn,
        pre_eat_ready_fn=pre_eat_ready_fn,
        pre_eat_timeout_s=pre_eat_timeout_s,
        pre_eat_settle_s=pre_eat_settle_s,
        eat_rejected_fn=eat_rejected_fn,
        diagnostics=diagnostics or EatDiagnostics(),
    ).run()


@dataclass(frozen=True)
class FoodStatus:
    hud_visible: bool
    hunger_zero: bool
    food_configured: bool
    low_stamina_toast: bool = False
    toast_score: float = 0.0

    @property
    def should_eat(self) -> bool:
        return (
            self.hud_visible
            and (self.hunger_zero or self.low_stamina_toast)
            and self.food_configured
        )


@dataclass(frozen=True)
class _SqueezedFood:
    """Templates and ROIs for one horizontal squeeze of the normalized frame.

    On 21:9 `normalize()` squeezes the whole content width into 1280 px, so the bottom-right
    quick-eat HUD arrives `horizontal_scale` narrower (0.744) and shifted towards the screen
    edge. Every template and every x offset has to follow that squeeze; otherwise the `[Z]`
    keycap never matches, `hud_visible` stays False and `food_configured` collapses to False,
    which reads as "快捷栏没食物了" on a slot that is actually full.
    """

    scale: float
    z_templates: tuple[Frame, ...]
    empty_templates: tuple[Frame, ...]
    zero_shape: Frame | None
    no_stamina: Frame | None
    ui_blocked: Frame | None
    key_search_roi: tuple[int, int, int, int]
    hunger_zero_roi: tuple[int, int, int, int]
    toast_roi: tuple[int, int, int, int]
    toast_strip_roi: tuple[int, int, int, int]


class FoodVision:
    """Fast (<0.2ms, zero-OCR) dual-track detector for auto-eating (`Z`).

    Triggers when the bottom-right `[Z]` quick-eat food slot is visible and configured AND either:
    1. Hunger displays bright orange `0` (`hunger_zero`), OR
    2. The top-center dark toast `"没有力气..."` appears when remaining stamina is non-zero
       but insufficient for a tool action like multi-tile watering (`low_stamina_toast`).
    """

    def __init__(
        self,
        image_root: Path = RESOURCE / "image" / "exploration",
        *,
        horizontal_scale_fn: Callable[[], float] | None = None,
    ):
        self._image_root = image_root
        self._horizontal_scale_fn = horizontal_scale_fn
        self._squeezed_cache: dict[float, _SqueezedFood] = {}
        self._idle_zero_at: float | None = None
        self.bag_backoff = FoodBagBackoff()
        self._z_tpl = self._load_bgr("food_z_key.png")
        self._empty_gray = self._load_gray("food_empty.png")
        self._zero_mask = self._load_gray("food_zero_mask.png")
        self._no_stamina_gray = self._load_gray("food_no_stamina.png")
        self._ui_blocked_gray = self._load_gray("food_ui_blocked.png")
        self._z_templates = self._scaled_hud_templates(self._z_tpl) if self._z_tpl is not None else ()
        self._empty_templates = self._scaled_hud_templates(self._empty_gray) if self._empty_gray is not None else ()
        if self._zero_mask is not None:
            x, y, w, h = cv2.boundingRect(self._zero_mask)
            self._zero_shape = self._zero_mask[y:y + h, x:x + w]
        else:
            self._zero_shape = None

    def horizontal_scale(self) -> float:
        """Horizontal squeeze of the normalized frame this detector is reading."""
        if self._horizontal_scale_fn is None:
            return 1.0
        try:
            return min(1.0, max(0.4, float(self._horizontal_scale_fn())))
        except (TypeError, ValueError):
            return 1.0

    def _squeezed(self) -> _SqueezedFood:
        scale = round(self.horizontal_scale(), 3)
        cached = self._squeezed_cache.get(scale)
        if cached is None:
            cached = self._build_squeezed(scale)
            self._squeezed_cache[scale] = cached
        return cached

    def _build_squeezed(self, scale: float) -> _SqueezedFood:
        def squeeze(image: Frame, *, y_scale: float = 1.0) -> Frame:
            return anisotropic_scale(image, y_scale, scale)

        z_templates = (
            tuple(squeeze(t) for t in self._scaled_hud_templates(self._z_tpl))
            if self._z_tpl is not None
            else ()
        )
        empty_templates = (
            tuple(squeeze(t) for t in self._scaled_hud_templates(self._empty_gray))
            if self._empty_gray is not None
            else ()
        )
        return _SqueezedFood(
            scale=scale,
            z_templates=z_templates,
            empty_templates=empty_templates,
            zero_shape=None if self._zero_shape is None else squeeze(self._zero_shape),
            no_stamina=None if self._no_stamina_gray is None else squeeze(self._no_stamina_gray),
            ui_blocked=None if self._ui_blocked_gray is None else squeeze(self._ui_blocked_gray),
            # The [Z] widget is pinned to the bottom-right corner -> edge anchored.
            key_search_roi=hud_roi(_FOOD_KEY_SEARCH_ROI, scale),
            hunger_zero_roi=hud_roi(HUNGER_ZERO_ROI, scale),
            # The stamina toast is a centred pill -> it shrinks inside the 16:9 band.
            toast_roi=panel_roi(LOW_STAMINA_TOAST_ROI, scale),
            toast_strip_roi=panel_roi(LOW_STAMINA_STRIP_ROI, scale),
        )

    @staticmethod
    def _scaled_hud_templates(image: Frame) -> tuple[Frame, ...]:
        h, w = image.shape[:2]
        scaled = tuple(
            cv2.resize(image, (w, max(1, round(h * scale))), interpolation=cv2.INTER_LINEAR)
            for scale in _FOOD_KEY_SCALE_Y
        )
        return (image, *scaled)

    def _load_bgr(self, filename: str) -> Frame | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
        return np.ascontiguousarray(raw) if raw is not None and raw.ndim == 3 else None

    def _load_gray(self, filename: str) -> Frame | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
        return np.ascontiguousarray(raw) if raw is not None and raw.ndim == 2 else None

    @property
    def ready(self) -> bool:
        return bool(self._z_templates and self._empty_templates and self._zero_shape is not None and self._zero_shape.size)

    @property
    def toast_ready(self) -> bool:
        return self._no_stamina_gray is not None

    def _zero_threshold(self, sq: _SqueezedFood) -> float:
        """NCC floor for the hollow zero, relaxed for quantization-limited squeezed glyphs.

        At 21:9 the digit arrives ~8 px wide. Losing a single column there costs ~0.2 NCC
        without changing what the glyph is, so the structural gates (single hollow
        component, no adjacent digit, no filled centre) carry the decision instead.
        """
        template = sq.zero_shape
        if template is not None and template.shape[1] < 10:
            return _IDLE_ZERO_CC_THRESHOLD
        return ZERO_MASK_CC_THRESHOLD

    def _match_low_stamina_toast(self, frame: Frame, sq: _SqueezedFood) -> float:
        return self._match_tool_toast(frame, sq.no_stamina, sq)

    def eat_rejected(self, frame: Frame) -> bool:
        """Recognize 当前状态无法打开界面, which can follow a rejected Z during a tool swing."""
        sq = self._squeezed()
        return self._match_tool_toast(frame, sq.ui_blocked, sq) >= LOW_STAMINA_TOAST_CC_THRESHOLD

    @staticmethod
    def _match_tool_toast(frame: Frame, reference: Frame | None, sq: _SqueezedFood) -> float:
        """Match the text and confirm the charcoal pill at the same height."""
        if reference is None:
            return 0.0

        sx, sy, sw, sh = sq.toast_strip_roi
        strip = frame[sy:sy + sh, sx:sx + sw]
        if strip.ndim != 3 or strip.size == 0:
            return 0.0
        b = strip[:, :, 0].astype(np.int16)
        g = strip[:, :, 1].astype(np.int16)
        r = strip[:, :, 2].astype(np.int16)
        dark = (b < 118) & (g < 118) & (r < 122) & (np.abs(r - b) < 35)
        if float(dark.mean()) < 0.16:
            return 0.0

        rx, ry, rw, rh = sq.toast_roi
        crop = frame[ry:ry + rh, rx:rx + rw]
        if crop.ndim != 3 or crop.size == 0:
            return 0.0
        crop_gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        height, width = reference.shape
        compact = cv2.resize(reference, (width, round(height * 0.90)), interpolation=cv2.INTER_LINEAR)
        best = 0.0
        for template in (reference, compact):
            th, tw = template.shape
            result = cv2.matchTemplate(crop_gray, template, cv2.TM_CCOEFF_NORMED)
            valid = np.where(np.isfinite(result) & (result <= 1.01), result, 0.0)
            _, score, _, (lx, ly) = cv2.minMaxLoc(valid)
            if score < LOW_STAMINA_TOAST_CC_THRESHOLD:
                best = max(best, score)
                continue
            if float(dark[ly:ly + th].mean()) < 0.45:
                continue
            patch = crop_gray[ly:ly + th, lx:lx + tw]
            margin = np.concatenate([patch[:3, :].ravel(), patch[-3:, :].ravel()])
            if float(np.median(margin)) > 115.0:
                continue
            if float(np.percentile(patch, 96) - np.percentile(patch, 15)) < 65.0:
                continue
            best = max(best, score)
        return best

    def _match_hunger_zero(
        self,
        frame: Frame,
        key_xy: tuple[int, int] | None,
        sq: _SqueezedFood,
        *,
        adaptive: bool = False,
    ) -> float:
        """Require a single hollow zero in the short band to the left of the food key."""
        template = sq.zero_shape
        if template is None or not template.size:
            return 0.0

        scale = sq.scale
        if key_xy is None:
            x, y, w, h = sq.hunger_zero_roi
        else:
            kx, ky = key_xy
            x, y = kx - round(87 * scale), ky - 51
            w, h = max(1, round(48 * scale)), 39
        x, y = max(0, x), max(0, y)
        patch = frame[y:y + h, x:x + w]
        if patch.ndim != 3 or patch.shape[0] < h or patch.shape[1] < w:
            return 0.0
        hsv = cv2.cvtColor(patch, cv2.COLOR_BGR2HSV)
        if not adaptive:
            orange = cv2.inRange(hsv, _HUNGER_ORANGE_LOWER, _HUNGER_ORANGE_UPPER)
            return self._score_zero_mask(orange, template, adaptive=False, scale=scale)

        orange = cv2.inRange(hsv, _IDLE_ORANGE_LOWER, _IDLE_ORANGE_UPPER)
        if cv2.countNonZero(orange) < _min_zero_pixels(scale):
            return 0.0
        # Keep the dim-digit detector. On yellow grass the red-blue difference
        # can be as strong as the digit, so retry with red-green contrast.
        chroma = cv2.subtract(patch[:, :, 2], patch[:, :, 0])
        chroma[orange == 0] = 0
        threshold, _ = cv2.threshold(chroma, 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)
        _, strokes = cv2.threshold(chroma, max(48, threshold), 255, cv2.THRESH_BINARY)
        score = self._score_zero_mask(strokes, template, adaptive=True, scale=scale)
        if score >= _IDLE_ZERO_CC_THRESHOLD:
            return score

        # At 1440p the solid strokes have R-G near 93. Blended edge pixels
        # can add a column to the 11 px glyph. Keep only its orange core.
        red_green = cv2.subtract(patch[:, :, 2], patch[:, :, 1])
        orange[red_green < 64] = 0
        return max(score, self._score_zero_mask(orange, template, adaptive=True, scale=scale))

    @staticmethod
    def _score_zero_mask(
        orange: Frame, template: Frame, *, adaptive: bool, scale: float = 1.0,
    ) -> float:
        """Both color passes must isolate a single hollow digit in the same HUD band."""
        scale = min(1.0, max(0.4, float(scale)))
        if cv2.countNonZero(orange) < _min_zero_pixels(scale):
            return 0.0

        # Glyph bounds are reference pixels; on ultrawide the digit arrives `scale` narrower.
        min_w = max(3, round(7 * scale))
        max_w = max(min_w + 1, round(16 * scale))
        max_area = max(1, round((165 if adaptive else 135) * scale))
        min_area = max(1, round(45 * scale))
        neighbour = max(3, round(7 * scale))
        _, labels, stats, _ = cv2.connectedComponentsWithStats(orange)
        best = 0.0
        for idx, (sx, sy, sw, sh, area) in enumerate(stats[1:], start=1):
            if not (min_area <= area <= max_area and min_w <= sw <= max_w and 11 <= sh <= 21):
                continue
            # Reject the zero in a multi-digit number. Ignore orange objects elsewhere in the ROI.
            row = orange[sy:sy + sh]
            if (
                cv2.countNonZero(row[:, max(0, sx - neighbour):sx])
                + cv2.countNonZero(row[:, sx + sw:sx + sw + neighbour])
                > 8
            ):
                continue
            glyph = labels[sy:sy + sh, sx:sx + sw] == idx
            if float(np.mean(glyph[sh // 3:2 * sh // 3, sw // 3:2 * sw // 3])) > 0.35:
                continue
            if adaptive:
                # Reject open digits, 6/9 and the two smaller holes of an 8.
                if abs(sx + sw / 2 - 26 * scale) > 9 or abs(sy + sh / 2 - 21) > 9:
                    continue
                holes = cv2.connectedComponentsWithStats((~np.pad(glyph, 1)).astype(np.uint8))[2][2:]
                if len(holes) != 1:
                    continue
                _, hy, _, hh, _ = holes[0]
                if hh < sh * 0.42 or abs(hy - 1 + hh / 2 - sh / 2) > sh * 0.14:
                    continue
            normalized = cv2.resize(glyph.astype(np.uint8) * 255, template.shape[::-1], interpolation=cv2.INTER_LINEAR)
            score = float(cv2.matchTemplate(normalized, template, cv2.TM_CCOEFF_NORMED)[0, 0])
            best = max(best, score)
        return best

    def _locate_z_keycap(self, frame: Frame, sq: _SqueezedFood) -> tuple[int, int] | None:
        x, y, w, h = sq.key_search_roi
        crop = frame[y:y + h, x:x + w]
        for template in sq.z_templates:
            th, tw = template.shape[:2]
            if crop.shape[0] < th or crop.shape[1] < tw:
                continue
            corr = cv2.matchTemplate(crop, template, cv2.TM_CCOEFF_NORMED)
            _, cc, _, (px, py) = cv2.minMaxLoc(corr)
            if cc < Z_KEY_CC_THRESHOLD:
                continue
            patch = crop[py:py + th, px:px + tw]
            similarity = 1.0 - float(cv2.matchTemplate(patch, template, cv2.TM_SQDIFF_NORMED)[0, 0])
            if similarity >= Z_KEY_SQ_THRESHOLD:
                return (x + px + tw // 2, y + py + th // 2)
        return None

    def is_hud_visible(self, frame: Frame) -> bool:
        """Return True if the bottom-right [Z] quick-eat keycap is visible."""
        return (
            frame.ndim == 3
            and frame.shape[0] >= 720
            and frame.shape[1] >= 1280
            and self._locate_z_keycap(frame, self._squeezed()) is not None
        )

    def _empty_slot_score(self, frame: Frame, key_xy: tuple[int, int], sq: _SqueezedFood) -> float:
        """Grayscale NCC against the crossed spoon-and-fork placeholder above the key."""
        x, y = key_xy
        dx = max(1, round(33 * sq.scale))
        top, bottom = max(0, y - 54), max(0, y - 4)
        if bottom <= top:
            return 0.0
        crop = cv2.cvtColor(frame[top:bottom, max(0, x - dx):x + dx], cv2.COLOR_BGR2GRAY)
        best = 0.0
        for template in sq.empty_templates:
            th, tw = template.shape[:2]
            if crop.shape[0] < th or crop.shape[1] < tw:
                continue
            result = cv2.matchTemplate(crop, template, cv2.TM_CCOEFF_NORMED)
            valid = np.where(np.isfinite(result) & (result <= 1.01), result, 0.0)
            best = max(best, float(cv2.minMaxLoc(valid)[1]))
        return best

    def inspect_resident(self, frame: Frame, *, hud_clear: bool, now: float) -> FoodStatus:
        """Confirm a faint standalone zero on two idle polls, without waiting for a tool toast."""
        status, key = self._inspect_with_key(frame)
        previous = self._idle_zero_at
        self._idle_zero_at = None
        if not hud_clear or status.should_eat or not status.food_configured:
            return status
        if key is None or self._match_hunger_zero(frame, key, self._squeezed(), adaptive=True) < _IDLE_ZERO_CC_THRESHOLD:
            return status
        self._idle_zero_at = now
        if previous is not None and 0.0 < now - previous <= 1.5:
            return replace(status, hunger_zero=True)
        return status

    def inspect(self, frame: Frame) -> FoodStatus:
        """Detect the visible food slot and whether the gauge or toast requires eating."""
        return self._inspect_with_key(frame)[0]

    def _inspect_with_key(self, frame: Frame) -> tuple[FoodStatus, tuple[int, int] | None]:
        if frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280 or not self.ready:
            return FoodStatus(False, False, False), None

        sq = self._squeezed()
        key = self._locate_z_keycap(frame, sq)
        zero_score = self._match_hunger_zero(frame, key, sq)
        hunger_zero = zero_score >= self._zero_threshold(sq)
        toast_score = 0.0 if hunger_zero else self._match_low_stamina_toast(frame, sq)
        empty_score = self._empty_slot_score(frame, key, sq) if key is not None else 0.0
        return FoodStatus(
            hud_visible=key is not None,
            hunger_zero=hunger_zero,
            food_configured=key is not None and empty_score < EMPTY_SLOT_GRAY_CC_THRESHOLD,
            low_stamina_toast=toast_score >= LOW_STAMINA_TOAST_CC_THRESHOLD,
            toast_score=toast_score,
        ), key
