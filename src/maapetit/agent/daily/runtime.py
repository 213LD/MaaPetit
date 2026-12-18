from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass, field
import re
import time as _wall_time
from typing import TYPE_CHECKING, Callable, Generator, Iterable, Iterator, Sequence

import cv2

from maa.define import OCRResult, RecognitionDetail, Rect

from maapetit.agent import video_annotations
from maapetit.agent.diagnostics import FailureEvidence
from maapetit.agent.time_budget import timed as _budget_timed
from maapetit.agent.img_types import Frame
from maapetit.agent.game_keys import DEFAULTS, GameKeys, parse_key
from maapetit.agent.game_view import (
    DisplayProfile,
    GameViewport,
    REFERENCE_VIEWPORT,
    display_profile,
    parse_game_frame,
)
from maapetit.agent.message_log import write_message
from maapetit.agent.model_metrics import run_with_metrics
from maapetit.agent.navigation.controller import ForegroundInput, adapt_controller, create_foreground_input, scroll_controller, swipe_controller
from maapetit.agent.task_control import active_session, task_time
from maapetit.agent.telemetry import record_perf_sample
from maapetit.agent.zh_text import normalize_zh_ocr, zh_text_matches
from maapetit.paths import app_root

if TYPE_CHECKING:
    from maa.controller import Controller

ROOT = app_root()
RESOURCE = ROOT / "resource"
FULL_ROI = (0, 0, 1280, 720)
_FOOD_TAP_S = 0.032


@dataclass(frozen=True)
class OCRHit:
    text: str
    box: tuple[int, int, int, int]
    score: float = 1.0

    @property
    def center(self) -> tuple[int, int]:
        x, y, w, h = self.box
        return (x + w // 2, y + h // 2)


def _normalize_box(box: Rect | Sequence[int] | None) -> tuple[int, int, int, int] | None:
    if isinstance(box, Rect):
        return (int(box.x), int(box.y), int(box.w), int(box.h))
    if isinstance(box, (list, tuple)) and len(box) == 4:
        return (int(box[0]), int(box[1]), int(box[2]), int(box[3]))
    return None


def _desquash_ocr_input(
    image: Frame, roi: Sequence[int], horizontal_scale: float,
) -> tuple[Frame, list[int], float]:
    """Undo the ultrawide horizontal squeeze before OCR.

    `GameViewport.normalize` squeezes the full ultrawide width into 1280, which leaves UI
    glyphs `horizontal_scale` (< 1) narrower than their 16:9 proportions. PaddleOCR loses
    accuracy on 25% horizontally compressed Chinese text, so the frame is stretched back
    to its natural proportions for recognition only. Returns the image to recognize, the
    ROI expressed in that image, and the factor mapping result boxes back to 1280x720.
    """
    if horizontal_scale >= 0.999 or image is None or image.size == 0:
        return image, [int(v) for v in roi], 1.0
    factor = 1.0 / horizontal_scale
    height, width = image.shape[:2]
    target_w = max(1, int(round(width * factor)))
    expanded = cv2.resize(image, (target_w, height), interpolation=cv2.INTER_LINEAR)
    x, y, w, h = (int(v) for v in roi)
    x0 = max(0, min(target_w - 1, int(round(x * factor))))
    w0 = max(1, min(target_w - x0, int(round(w * factor))))
    y0 = max(0, min(height - 1, y))
    h0 = max(1, min(height - y0, h))
    return expanded, [x0, y0, w0, h0], horizontal_scale


def _rescale_box(box: tuple[int, int, int, int], factor: float) -> tuple[int, int, int, int]:
    x, y, w, h = box
    return (int(round(x * factor)), y, max(1, int(round(w * factor))), h)


def _extract_ocr_hits(detail: RecognitionDetail | None, *, unfiltered: bool = False) -> list[OCRHit]:
    if detail is None:
        return []
    hits: list[OCRHit] = []
    candidates = detail.all_results if unfiltered else detail.filtered_results or detail.all_results
    if candidates:
        for item in candidates:
            if isinstance(item, OCRResult):
                text = item.text.strip()
                box = _normalize_box(item.box)
                if text and box and box[2] > 0 and box[3] > 0:
                    hits.append(OCRHit(text=text, box=box, score=float(item.score)))
        if hits:
            return hits
    if unfiltered:
        # A single best match cannot prove that all fragments of an identifier were read.
        return []
    best = detail.best_result
    if isinstance(best, OCRResult):
        text = best.text.strip()
        box = _normalize_box(best.box)
        if text and box and box[2] > 0 and box[3] > 0:
            hits.append(OCRHit(text=text, box=box, score=float(best.score)))
            return hits
    raw = detail.raw_detail
    if isinstance(raw, dict):
        for bucket_name in ("filtered", "all"):
            bucket = raw.get(bucket_name)
            if isinstance(bucket, list):
                for item in bucket:
                    if not isinstance(item, dict):
                        continue
                    text = item.get("text")
                    box = _normalize_box(item.get("box"))
                    score = float(item.get("score", 1.0) or 1.0)
                    if isinstance(text, str) and text.strip() and box and box[2] > 0 and box[3] > 0:
                        hits.append(OCRHit(text=text.strip(), box=box, score=score))
                if hits:
                    return hits
    return hits


def capture_original_frame(controller: Controller | None, reference: Frame) -> Frame | None:
    """Return unscaled game content without letterbox bars, or None for normal capture."""
    if controller is None:
        return None
    session = active_session()
    if session is not None:
        # Use the session's current background policy before changing screenshot scale.
        session.wait()
    try:
        width, height = controller.resolution
        if width <= 0 or height <= 0 or reference.shape[:2] == (height, width):
            return None
        if not controller.set_screenshot_use_raw_size(True):
            return None
    except (AttributeError, OSError, RuntimeError):
        return None

    try:
        job = controller.post_screencap().wait()
        raw = controller.cached_image if job.succeeded else None
    except (OSError, RuntimeError):
        return None
    finally:
        # Input coordinates rely on the controller's normal screenshot scale.
        if not controller.set_screenshot_use_raw_size(False):
            raise RuntimeError("截图后无法恢复识别用的截图缩放。")

    if raw is None or raw.shape != (height, width, 3):
        return None
    if width * 10 == height * 16:
        # Both UID masking and toast detection use coordinates relative to the game content.
        viewport, _ = parse_game_frame(raw, DisplayProfile.FULLSCREEN)
        return raw[viewport.top:viewport.top + viewport.height]
    return raw


@dataclass
class PopupCooldowns:
    failure_times: dict[tuple[str, str], float] = field(default_factory=dict)
    retry_after: dict[str, float] = field(default_factory=dict)


class Runtime:
    display_profile = DisplayProfile.WINDOWED
    frame_viewport: GameViewport | None = None
    _viewport_generation: int | None = None

    def __init__(self, context, *, allow_background: bool = False):
        self.context = context
        session = active_session()
        self.display_profile = session.display_profile if session else display_profile(context)
        bg_setting = bool(session.background_mode()) if session is not None else False
        self.allow_background = bool(allow_background and bg_setting)
        if session is not None:
            session.set_allow_background(self.allow_background)
        self.controller = session.controller if session else adapt_controller(context.tasker.controller)
        from maapetit.agent.mac.controller import MacController
        if isinstance(self.controller, MacController):
            self.allow_background = False
            if session is not None:
                session.set_allow_background(False)
            self.controller.stopped = lambda: self.stopped
        self.game_keys = GameKeys(context)
        self._evidence = session.evidence if session else FailureEvidence()
        self.popup_cooldowns = PopupCooldowns()
        self._input: ForegroundInput | None = None
        from .ui import GameUI
        self.ui = GameUI(self)

    @property
    def stopped(self) -> bool:
        session = active_session()
        if session is not None:
            return session.stopped()
        return bool(self.context.tasker.stopping)

    def _sync_session_background(self) -> None:
        session = active_session()
        if session is not None:
            session.set_allow_background(self.allow_background)

    def _foreground_guard(self, *, require_foreground: bool = False) -> None:
        session = active_session()
        if session is not None:
            session.set_allow_background(self.allow_background)
            use_bg = self.allow_background and not require_foreground
            session.wait(require_foreground=not use_bg, allow_background=use_bg)

    def _use_background_input(self) -> bool:
        if not self.allow_background:
            return False
        adapter = self._foreground_input()
        if not adapter.supports_background_window_messages:
            return False
        return (not adapter.foreground()) and adapter.capturable()

    def _foreground_input(self) -> ForegroundInput:
        if self._input is None:
            self._input = create_foreground_input(
                self.controller,
                lambda: self.stopped,
                bindings=self.game_keys,
            )
        return self._input

    def sleep(self, seconds: float) -> None:
        if seconds > 0:
            self._sync_session_background()
            task_time.sleep(seconds)

    def log(self, text: str, *, detail: bool = False, after_stop: bool = False) -> None:
        stopped = self.stopped
        display = None if detail or (stopped and not after_stop) else text
        saved = write_message(text, display)
        if stopped:
            # 停止后 run_task 不再执行，改走 agent 标准输出，客户端日志面板同样会显示。
            if display:
                print(display, flush=True)
        elif display or not saved:
            self.context.run_task(
                "MaaPetit_Daily_Message",
                {"MaaPetit_Daily_Message": {"focus": {"Node.Action.Starting": display if saved else text}}},
            )

    def capture(self, *, stop_on_bad_frame: bool = True) -> Frame:
        with _budget_timed("capture"):
            return self._capture_inner(stop_on_bad_frame=stop_on_bad_frame)

    def _capture_inner(self, *, stop_on_bad_frame: bool) -> Frame:
        session = active_session()
        if session is not None:
            session.set_allow_background(self.allow_background)
            session.wait(allow_background=self.allow_background)
        self.frame_viewport = None
        t0 = _wall_time.perf_counter()
        job = self.controller.post_screencap()
        job.wait()
        frame = self.controller.cached_image if job.succeeded else None
        elapsed_ms = (_wall_time.perf_counter() - t0) * 1000.0
        if session is not None and stop_on_bad_frame:
            viewport, valid_frame = session.parse_frame(frame)
        else:
            viewport, valid_frame = parse_game_frame(frame, self.display_profile)
        normalized = viewport.normalize(valid_frame)
        generation = session.generation if session is not None else None
        if session is not None:
            session.evidence.remember_frame(normalized, generation)
        video_annotations.publish("keys", self._held_inputs())
        self.frame_viewport = viewport
        self._viewport_generation = generation
        record_perf_sample("capture", elapsed_ms, frame_wh=viewport.frame_size)
        return normalized

    def _held_inputs(self) -> Iterator[tuple[int, int]]:
        """Keys (kind 0) and mouse buttons (kind 1) held right now, for the task video."""
        adapter = getattr(self, "_input", None)
        if adapter is not None:
            yield from ((0, code) for code in sorted(getattr(adapter, "held", ())))
            yield from ((1, button) for button in sorted(getattr(adapter, "buttons", ())))

    @property
    def viewport(self) -> GameViewport:
        """The geometry of the most recent capture (reference viewport before any)."""
        return self.frame_viewport or REFERENCE_VIEWPORT

    def anchor_roi(self, roi: Sequence[int]) -> tuple[int, int, int, int]:
        """Widen a reference ROI so panel, HUD and world layouts are all covered."""
        x, y, w, h = (int(v) for v in roi)
        return self.viewport.anchor_roi((x, y, w, h))

    def panel_roi(self, roi: Sequence[int]) -> tuple[int, int, int, int]:
        """Map a centred-panel reference ROI onto the normalized frame."""
        x, y, w, h = (int(v) for v in roi)
        return self.viewport.panel_roi((x, y, w, h))

    def hud_roi(self, roi: Sequence[int]) -> tuple[int, int, int, int]:
        """Map an edge-anchored HUD reference ROI onto the normalized frame."""
        x, y, w, h = (int(v) for v in roi)
        return self.viewport.hud_roi((x, y, w, h))

    def _search_roi(self, roi: Sequence[int], anchor: str) -> list[int]:
        """Resolve a reference ROI to the region searched in the normalized frame.

        `anchor="auto"` (the default) unions the panel, HUD and world interpretations,
        which is safe for every layout: a wrong guess only widens the search. Pass
        `"panel"`, `"hud"` or `"world"` to pin an exact interpretation.
        """
        x, y, w, h = (int(v) for v in roi)
        box = (x, y, w, h)
        if anchor == "world":
            resolved = box
        elif anchor == "panel":
            resolved = self.viewport.panel_roi(box)
        elif anchor == "hud":
            resolved = self.viewport.hud_roi(box)
        else:
            resolved = self.viewport.anchor_roi(box)
        return [int(v) for v in resolved]

    @property
    def capture_vertical_scale(self) -> float:
        return self.frame_viewport.vertical_scale if self.frame_viewport is not None else 1.0

    @property
    def capture_horizontal_scale(self) -> float:
        return self.frame_viewport.horizontal_scale if self.frame_viewport is not None else 1.0

    def _input_viewport(self) -> GameViewport:
        # Prefer the geometry of the most recent capture: it is the only description of
        # the window we have actually measured, and a stale one still beats assuming 16:9
        # on an ultrawide screen. The task loop's own `capture()` refreshes it.
        if self.frame_viewport is not None:
            return self.frame_viewport
        if self.display_profile == DisplayProfile.WINDOWED:
            # Nothing captured yet and the option says 16:9: skip the extra screencap.
            return REFERENCE_VIEWPORT
        self.capture()
        return self.frame_viewport or REFERENCE_VIEWPORT

    def move(self, x: int, y: int) -> bool:
        self._foreground_guard(require_foreground=True)
        cx, cy = self._input_viewport().to_capture(x, y)
        return bool(self.controller.post_touch_move(cx, cy).wait().succeeded)

    def drag_with_preview(
        self, start: tuple[int, int], preview: Callable[[], bool], *, cancel_key: str,
        confirm_cancel: Callable[[], None] | None = None,
    ) -> bool:
        """Keep LMB down during inspection. Only an explicit True commits the drop."""
        code = self.game_keys.get(cancel_key).code
        if not self.move(*start):
            raise RuntimeError("无法定位拖动起点。")
        self.sleep(.06)

        def verify_position() -> None:
            # mouse_down may have waited for the game to regain focus.
            pointer = self.cursor_position()
            if pointer is None or max(abs(pointer[0] - start[0]), abs(pointer[1] - start[1])) > 5:
                raise RuntimeError("鼠标未到达拖动起点。")

        adapter = self._foreground_input()
        commit = False
        adapter.mouse_down(0, verify_position=verify_position)
        try:
            self.sleep(.05)
            commit = preview() is True and not self.stopped
        finally:
            try:
                if not commit and adapter.foreground():
                    # Cleanup also runs on TaskStopped, when press_key's task guard refuses input.
                    cancelled = self.controller.post_click_key(code).wait().succeeded
                    if not self.stopped:
                        self.sleep(.25)
                        if confirm_cancel is not None:
                            confirm_cancel()
                        elif not cancelled:
                            raise RuntimeError("无法取消拖动预览，请检查游戏。")
            finally:
                adapter.release_mouse(0)
        self.sleep(.55)
        return commit

    def cursor_position(self) -> tuple[int, int] | None:
        """Read the foreground game's pointer in the same reference coordinates as move()."""
        import ctypes
        from ctypes import wintypes

        from maapetit.agent.navigation.controller import Win32ForegroundInput

        adapter = self._foreground_input()
        if not isinstance(adapter, Win32ForegroundInput) or not adapter.foreground():
            return None
        point, rect = wintypes.POINT(), wintypes.RECT()
        user = adapter.user32
        with adapter._per_monitor_dpi():
            if not (user.GetCursorPos(ctypes.byref(point))
                    and user.ScreenToClient(adapter.hwnd, ctypes.byref(point))
                    and user.GetClientRect(adapter.hwnd, ctypes.byref(rect))
                    and 0 <= point.x < rect.right and 0 <= point.y < rect.bottom):
                return None
        viewport = self._input_viewport()
        w, h = viewport.frame_size
        return viewport.to_reference(round(point.x*w/rect.right), round(point.y*h/rect.bottom))

    def click(self, x: int, y: int, *, post_delay: float = 0.45, hold_alt: bool = False) -> bool:
        self._foreground_guard()
        viewport = self._input_viewport()
        cx, cy = viewport.to_capture(x, y)
        if self._use_background_input():
            succeeded = bool(
                self._foreground_input().click_window_pos(
                    cx, cy, with_cursor_pos=True, hold_alt=hold_alt, ref_size=viewport.frame_size,
                )
            )
        elif hold_alt:
            binding = self.game_keys.get("cursor")
            from maapetit.agent.mac.controller import MacController
            cursor_vk = int(binding.code) if binding.kind != "mouse" else 0x12
            if isinstance(self.controller, MacController):
                cursor_vk = self.controller.cursor_modifier(cursor_vk)
            key_down_attempted = False
            raised = False
            try:
                key_down_attempted = True
                self.controller.post_key_down(cursor_vk).wait()
                self.sleep(0.08)
                succeeded = bool(self.controller.post_click(cx, cy).wait().succeeded)
                self.sleep(0.03)
            except BaseException:
                raised = True
                raise
            finally:
                if key_down_attempted:
                    try:
                        self.controller.post_key_up(cursor_vk).wait()
                    except Exception:
                        if not raised:
                            raise
        else:
            succeeded = bool(self.controller.post_click(cx, cy).wait().succeeded)
        if succeeded:
            video_annotations.publish("click", [(x, y)])
        if succeeded and post_delay > 0:
            self.sleep(post_delay)
        return succeeded

    def click_box(self, box: tuple[int, int, int, int], *, post_delay: float = 0.45) -> bool:
        x, y, w, h = box
        video_annotations.publish("boxes", [box])
        return self.click(x + w // 2, y + h // 2, post_delay=post_delay)

    def click_panel(self, x: int, y: int, *, post_delay: float = 0.45) -> bool:
        """Click a hard-coded reference point that lives in the centred 16:9 panel band.

        Detected boxes do not need this: they already sit in the normalized frame and
        `click` maps them back exactly. Hard-coded points are the ones that must declare
        which layout they belong to, otherwise ultrawide shifts them by hundreds of
        pixels (the phone's mail icon at 368 lands at 1176, not 989).
        """
        viewport = self._input_viewport()
        cx, cy = viewport.to_capture_panel(x, y)
        return self._click_capture(cx, cy, viewport, post_delay=post_delay)

    def click_hud(self, x: int, y: int, *, post_delay: float = 0.45) -> bool:
        """Click a hard-coded reference point anchored to the nearest screen edge."""
        viewport = self._input_viewport()
        cx, cy = viewport.to_capture_hud(x, y)
        return self._click_capture(cx, cy, viewport, post_delay=post_delay)

    def _click_capture(
        self, cx: int, cy: int, viewport: GameViewport, *, post_delay: float = 0.45,
    ) -> bool:
        self._foreground_guard()
        if self._use_background_input():
            succeeded = bool(
                self._foreground_input().click_window_pos(
                    cx, cy, with_cursor_pos=True, hold_alt=False, ref_size=viewport.frame_size,
                )
            )
        else:
            succeeded = bool(self.controller.post_click(cx, cy).wait().succeeded)
        if succeeded:
            video_annotations.publish("click", [viewport.to_reference(cx, cy)])
        if succeeded and post_delay > 0:
            self.sleep(post_delay)
        return succeeded

    def swipe(
        self,
        x1: int,
        y1: int,
        x2: int,
        y2: int,
        *,
        duration_ms: int = 160,
        end_hold_ms: int = 300,
        post_delay: float = 0.35,
        contact: int = 0,
    ) -> bool:
        self._foreground_guard(require_foreground=bool(contact))
        viewport = self._input_viewport()
        sx1, sy1 = viewport.to_capture(x1, y1)
        sx2, sy2 = viewport.to_capture(x2, y2)
        if not contact and self._use_background_input():
            succeeded = bool(
                self._foreground_input().swipe_window_pos(
                    (sx1, sy1),
                    (sx2, sy2),
                    duration_ms=max(80, int(duration_ms)),
                    end_hold_ms=max(0, int(end_hold_ms)),
                    ref_size=viewport.frame_size,
                )
            )
        else:
            adapter = self._input
            if adapter is None:
                try:
                    adapter = self._foreground_input()
                except Exception:
                    adapter = None
            succeeded = bool(
                swipe_controller(
                    self.controller,
                    (sx1, sy1),
                    (sx2, sy2),
                    contact=contact,
                    duration_ms=max(80, int(duration_ms)),
                    end_hold_ms=max(0, int(end_hold_ms)),
                    stopped=lambda: self.stopped,
                    ready=(adapter.poll_input_focus if adapter is not None else None),
                    release_fallback=(lambda: adapter.force_release_mouse(contact)) if adapter is not None else None,
                )
            )
        if succeeded:
            video_annotations.publish("path", [(x1, y1), (x2, y2)])
        if succeeded and post_delay > 0:
            self.sleep(post_delay)
        return succeeded

    def scroll_in_place(self, x: int, y: int, *, dy: int, steps: int) -> bool:
        """Keep the Win32 pointer on the map. Seize post_scroll can move it to (0, 0)."""
        from maapetit.agent.navigation.controller import Win32ForegroundInput

        adapter = self._foreground_input()
        if not isinstance(adapter, Win32ForegroundInput) or self.stopped or not self.move(x, y):
            return False
        self.sleep(.1)
        for _ in range(steps):
            point = self.cursor_position()
            if self.stopped or point is None or max(abs(point[0] - x), abs(point[1] - y)) > 5:
                return False
            if not adapter.wheel_tick(dy):
                return False
            self.sleep(.075)
        return True

    def scroll(
        self,
        x: int,
        y: int,
        *,
        dx: int = 0,
        dy: int = -120,
        steps: int = 1,
        step_interval: float = 0.025,
        post_delay: float = 0.25,
    ) -> bool:
        self._foreground_guard()
        viewport = self._input_viewport()
        sx, sy = viewport.to_capture(x, y)
        if self._use_background_input():
            succeeded = bool(
                self._foreground_input().scroll_window_pos(
                    sx,
                    sy,
                    int(dx),
                    int(dy),
                    steps=max(1, int(steps)),
                    step_interval=float(step_interval),
                    ref_size=viewport.frame_size,
                )
            )
        else:
            adapter = self._input
            if adapter is None:
                try:
                    adapter = self._foreground_input()
                except Exception:
                    adapter = None
            succeeded = bool(
                scroll_controller(
                    self.controller,
                    sx,
                    sy,
                    int(dx),
                    int(dy),
                    steps=max(1, int(steps)),
                    step_interval=float(step_interval),
                    stopped=lambda: self.stopped,
                    ready=(adapter.poll_input_focus if adapter is not None else None),
                )
            )
        if succeeded and post_delay > 0:
            self.sleep(post_delay)
        return succeeded

    def _tap_food(self, code: int, *, background: bool = False) -> bool:
        if self.stopped:
            return False
        if background:
            return self._foreground_input().click_window_key(code, seconds=_FOOD_TAP_S)
        # 两次异步提交之间的延时不等于实际按键时长。让控制器在同一操作内完成短按。
        return bool(self.controller.post_click_key(code).wait().succeeded)

    def press_key(
        self,
        target: str | int,
        *,
        post_delay: float = 0.4,
        allow_brief_focus: bool = False,
    ) -> bool:
        self._foreground_guard()
        use_bg = self._use_background_input()
        if isinstance(target, int):
            if use_bg:
                adapter = self._foreground_input()
                succeeded = bool(
                    adapter.pulse_key_brief_focus(target)
                    if allow_brief_focus
                    else adapter.click_window_key(target)
                )
            else:
                succeeded = bool(self.controller.post_click_key(target).wait().succeeded)
        else:
            binding = self.game_keys.get(target) if target in DEFAULTS else parse_key(target)
            if binding.kind == "mouse":
                self._foreground_guard(require_foreground=True)
                succeeded = self._foreground_input().click_mouse(binding.code)
            elif target == "food":
                succeeded = self._tap_food(binding.code, background=use_bg)
            elif use_bg:
                adapter = self._foreground_input()
                succeeded = bool(
                    adapter.pulse_key_brief_focus(binding.code)
                    if allow_brief_focus
                    else adapter.click_window_key(binding.code)
                )
            else:
                succeeded = bool(self.controller.post_click_key(binding.code).wait().succeeded)
        if succeeded and post_delay > 0:
            self.sleep(post_delay)
        return succeeded

    def hold_key(self, target: str, seconds: float) -> bool:
        self._sync_session_background()
        duration = float(seconds)
        if duration <= 0:
            return self.press_key(target, post_delay=0.0)
        adapter = self._foreground_input()
        if target in DEFAULTS:
            adapter.hold(target, duration)
            return True
        binding = parse_key(target)
        adapter._down(binding)
        try:
            adapter.wait(duration)
        finally:
            if binding.kind == "mouse":
                adapter.release_mouse(binding.code)
            else:
                adapter.release_key(binding.code)
        return True

    @contextmanager
    def pressed_keys(self, keys: Sequence[str]) -> Generator[ForegroundInput, None, None]:
        """Hold multiple logical actions; yield the input adapter for focus-aware waits."""
        self._sync_session_background()
        adapter = self._foreground_input()
        with adapter.pressed_many(keys):
            yield adapter

    def ocr(
        self,
        *,
        roi: Sequence[int] = FULL_ROI,
        frame: Frame | None = None,
        anchor: str = "auto",
        unfiltered: bool = False,
    ) -> list[OCRHit]:
        image = self.capture() if frame is None else frame
        search = self._search_roi(roi, anchor)
        image, ocr_roi, scale_back = _desquash_ocr_input(image, search, self.capture_horizontal_scale)
        override = {
            "MaaPetit_Daily_OCR": {
                "roi": ocr_roi,
                "expected": [".*"],
            }
        }
        t0 = _wall_time.perf_counter()
        detail = run_with_metrics(
            "ocr_runtime",
            "maa:ocr",
            lambda: self.context.run_recognition("MaaPetit_Daily_OCR", image, override),
        )
        record_perf_sample("ocr", (_wall_time.perf_counter() - t0) * 1000.0)
        hits = _extract_ocr_hits(detail, unfiltered=unfiltered)
        if scale_back != 1.0:
            hits = [OCRHit(h.text, _rescale_box(h.box, scale_back), h.score) for h in hits]
        return hits

    def find_text(
        self,
        patterns: str | Iterable[str],
        *,
        roi: Sequence[int] = FULL_ROI,
        frame: Frame | None = None,
        exact: bool = False,
        regex: bool = False,
        ignore_case: bool = False,
        anchor: str = "auto",
    ) -> OCRHit | None:
        pattern_list = [patterns] if isinstance(patterns, str) else list(patterns)
        if not pattern_list:
            return None
        hits = self.ocr(roi=roi, frame=frame, anchor=anchor)
        flags = re.IGNORECASE if ignore_case else 0
        for pattern in pattern_list:
            for hit in hits:
                if regex:
                    if re.search(pattern, hit.text, flags=flags):
                        return hit
                    if not hit.text.isascii():
                        norm = normalize_zh_ocr(hit.text)
                        if norm != hit.text and re.search(pattern, norm, flags=flags):
                            return hit
                    continue
                if zh_text_matches(hit.text, pattern, exact=exact, ignore_case=ignore_case):
                    return hit
        return None

    def click_text(
        self,
        patterns: str | Iterable[str],
        *,
        roi: Sequence[int] = FULL_ROI,
        post_delay: float = 0.65,
        frame: Frame | None = None,
        exact: bool = False,
        regex: bool = False,
        anchor: str = "auto",
    ) -> OCRHit | None:
        hit = self.find_text(patterns, roi=roi, frame=frame, exact=exact, regex=regex, anchor=anchor)
        if hit is None:
            return None
        if self.click_box(hit.box, post_delay=post_delay):
            return hit
        return None

    def wait_for_text(
        self,
        patterns: str | Iterable[str],
        *,
        roi: Sequence[int] = FULL_ROI,
        timeout: float = 5.0,
        interval: float = 0.45,
        exact: bool = False,
        regex: bool = False,
        anchor: str = "auto",
    ) -> OCRHit | None:
        self._sync_session_background()
        deadline = task_time.monotonic() + max(0.1, float(timeout))
        while not self.stopped:
            hit = self.find_text(patterns, roi=roi, exact=exact, regex=regex, anchor=anchor)
            if hit is not None:
                return hit
            self._sync_session_background()
            if task_time.monotonic() >= deadline:
                return None
            self.sleep(interval)
        return None

    def find_template(
        self,
        templates: str | Sequence[str],
        *,
        roi: Sequence[int] = FULL_ROI,
        threshold: float = 0.8,
        frame: Frame | None = None,
        anchor: str = "auto",
    ) -> tuple[int, int, int, int] | None:
        self._sync_session_background()
        tpl_list = [templates] if isinstance(templates, str) else list(templates)
        image_root = RESOURCE / "image"
        existing = [tpl for tpl in tpl_list if (image_root / tpl).is_file()]
        if not existing:
            return None
        image = self.capture() if frame is None else frame
        override = {
            "MaaPetit_UITemplate": {
                "custom_recognition_param": {
                    "roi": [int(v) for v in self._search_roi(roi, anchor)],
                    "template": existing,
                    "threshold": threshold,
                    "scale_x": round(self.capture_horizontal_scale, 4),
                }
            }
        }
        detail = self.context.run_recognition("MaaPetit_UITemplate", image, override)
        if detail and detail.hit:
            return _normalize_box(detail.box)
        return None

    def diagnostic(self, category: str, reason: str, image: Frame | None = None, details=None):
        return self._evidence.save(category, reason, image=image, details=details)


class Executors(Runtime):
    pass
