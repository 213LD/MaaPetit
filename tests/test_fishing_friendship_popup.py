"""Regression tests for the friendship confirmation that interrupts fishing."""
from __future__ import annotations

from types import SimpleNamespace
import unittest

import cv2
import numpy as np

from maapetit.agent.fishing_vision import (
    BLOCKING_DISMISS_POINT,
    FRIENDSHIP_PROMPT_ROI,
    FRIENDSHIP_TITLE_ROI,
    _has_friendship_completion_cue,
    dismiss_fishing_blocking_popup,
    has_fishing_social_popup,
)


def _overlay() -> np.ndarray:
    frame = np.zeros((720, 1280, 3), dtype=np.uint8)
    # Two overlapping yellow shapes stand in for the paired stars in the report.
    for x in (610, 670):
        cv2.ellipse(frame, (x, 192), (36, 38), 0, 0, 360, (40, 214, 247), -1)
    return frame


class _Replay:
    stopped = False

    def __init__(self, popup, *, title="You're Now Friends!", footer="Click anywhere to close",
                 keep_visible=False):
        self.popup = popup
        self.title = title
        self.footer = footer
        self.keep_visible = keep_visible
        self.clicks = []
        self.log_messages = []
        self.closed = np.zeros_like(popup)

    def ocr(self, *, roi, frame):
        if frame is not self.popup:
            return []
        texts = {FRIENDSHIP_TITLE_ROI: self.title, FRIENDSHIP_PROMPT_ROI: self.footer}
        text = texts.get(roi, "")
        return [SimpleNamespace(text=text, box=(0, 0, 0, 0))] if text else []

    def click(self, x, y, *, post_delay=0.0, hold_alt=False):
        self.clicks.append((x, y, hold_alt))
        return True

    def capture(self):
        return self.popup if self.keep_visible or not self.clicks else self.closed

    def log(self, message, **kwargs):
        self.log_messages.append(message)


class FriendshipPopupTests(unittest.TestCase):
    def test_friendship_overlay_dismisses_and_confirms_the_next_frame(self):
        for title in ("You're Now Friends!", "You’re now friends!"):
            with self.subTest(title=title):
                runtime = _Replay(_overlay(), title=title)
                closed, newest = dismiss_fishing_blocking_popup(runtime, runtime.popup)
                self.assertTrue(closed)
                self.assertIs(newest, runtime.closed)
                self.assertEqual(runtime.clicks, [(*BLOCKING_DISMISS_POINT, False)])

    def test_close_footer_alone_and_title_without_close_footer_do_not_click(self):
        for title, footer in (("Friend request", "Click anywhere to close"),
                              ("You're Now Friends!", "Invite to Follow")):
            with self.subTest(title=title, footer=footer):
                runtime = _Replay(_overlay(), title=title, footer=footer)
                closed, _ = dismiss_fishing_blocking_popup(runtime, runtime.popup)
                self.assertFalse(closed)
                self.assertEqual(runtime.clicks, [])

    def test_same_screen_after_two_attempts_stays_blocked(self):
        runtime = _Replay(_overlay(), keep_visible=True)
        closed, newest = dismiss_fishing_blocking_popup(runtime, runtime.popup)
        self.assertFalse(closed)
        self.assertIs(newest, runtime.popup)
        self.assertEqual(runtime.clicks, [(*BLOCKING_DISMISS_POINT, False),
                                          (*BLOCKING_DISMISS_POINT, True)])

    def test_sunlit_grass_does_not_trigger_friendship_cue(self):
        self.assertTrue(_has_friendship_completion_cue(_overlay()))
        self.assertTrue(has_fishing_social_popup(_overlay()))

        # Morning sunlit yellow-green grass (HSV ~ 42, 132, 202) in the top-center star band
        # must not trigger the friendship completion pre-check (Issue #164).
        grass_bgr = cv2.cvtColor(np.array([[[42, 132, 202]]], dtype=np.uint8), cv2.COLOR_HSV2BGR)[0, 0]
        grass = np.full((720, 1280, 3), (120, 145, 70), dtype=np.uint8)
        grass[135:245, 580:700] = grass_bgr
        self.assertFalse(_has_friendship_completion_cue(grass))
        self.assertFalse(has_fishing_social_popup(grass))

        # Bright sunlit backdrop around a gold patch is not a dimmed modal overlay.
        bright_bg = np.full((720, 1280, 3), (185, 205, 175), dtype=np.uint8)
        for x in (610, 670):
            cv2.ellipse(bright_bg, (x, 192), (36, 38), 0, 0, 360, (40, 214, 247), -1)
        self.assertFalse(_has_friendship_completion_cue(bright_bg))
