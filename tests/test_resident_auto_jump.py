"""Offline regression coverage for the resident auto-jump chat-box latch.

Without a latch, `run_assist` re-presses Space on every ~0.55s cooldown tick for as long as
the right-side yellow jump prompt stays visible, even when the player has opened the chat box
and the prompt never actually causes a jump (the character isn't moving). This spams Space into
the chat input. The fix presses once per continuously-visible prompt, and only re-arms when the
prompt clears for 2 *consecutive, uninterrupted* evaluations; any interruption (unfocused,
minimized, stopped, dialogue-guarded, a skipped/failed capture, or a blocking feature like
rhythm/footprints) resets the miss streak rather than letting pre/post-interruption evaluations
combine.
"""
from __future__ import annotations

from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import cv2
import numpy as np

from maapetit.agent.daily import exploration as exp_mod
from maapetit.agent.game_keys import GameKeys
from maapetit.agent.jump_vision import has_jump_prompt as detect_jump_prompt

SPACE = 32

# Fake-clock epoch: must be > the 0.55s dialogue-seen guard so a start at t=0 doesn't look like
# "a dialogue bubble just closed 0 seconds ago". The old "4 seconds -> 7 presses" framing from an
# earlier draft of this suite was an artifact of starting the fake clock at 0.0; it was never a
# real-game number and must not be cited as one.
START = 10.0


def _flat_frame(color: tuple[int, int, int] = (60, 60, 60)) -> np.ndarray:
    return np.full((720, 1280, 3), color, dtype=np.uint8)


def _irregular_yellow_scene(target_ratio: float) -> np.ndarray:
    scene = _flat_frame()
    roi = np.zeros((110, 100), dtype=np.uint8)
    block_width = 78
    block_height = round((100 * 110 * target_ratio + 30 * 11) / block_width)
    roi[10:10 + block_height, 11:11 + block_width] = 1
    roi[10 + block_height // 3:21 + block_height // 3, 11:41] = 0
    scene[420:530, 1170:1270][roi.astype(bool)] = (51, 191, 242)
    return scene


def _make_exp() -> exp_mod.Exploration:
    with patch.object(exp_mod.Runtime, "__init__", return_value=None):
        exp = exp_mod.Exploration(None)
    exp.context = SimpleNamespace(tasker=SimpleNamespace(stopping=False))
    exp.controller = Mock()
    exp.controller.post_click_key.return_value.wait.return_value.succeeded = True
    exp.game_keys = GameKeys()
    exp.frame_viewport = None
    exp._detector = SimpleNamespace(ready=True, detect=lambda *a, **kw: None)
    exp._feature_enabled = lambda name, _default: name == "MaaPetit_Assist_AutoJump"
    exp._choice_mode = lambda: "first"
    exp._choice_blacklist_config = lambda: (True, (), ())
    exp.log = Mock()
    return exp


def _run_case(
    exp,
    *,
    prompt_fn,
    frame_fn,
    duration: float = 4.0,
    foreground_fn=None,
    minimized_fn=None,
    capture_requires_foreground: bool = False,
    detect_fn=None,
    stopped_fn=None,
    click_mouse_fn=None,
) -> None:
    """Drive `run_assist` on a fake clock for `duration` simulated seconds past `START`.

    `prompt_fn(t)`/`frame_fn(t)`/`foreground_fn(t)`/`minimized_fn(t)`/`detect_fn(t)` are sampled
    on the fake monotonic clock `t`, which only advances inside `_assist_pause` (the loop's
    idle-wait path) — mirroring how `tests/test_resident_sprint.py` drives the same loop without
    real sleeps.

    `stopped_fn(t, nth_access_at_t)`, if given, backs `self.stopped`. `nth_access_at_t` counts
    accesses to `self.stopped` since `t` last changed (1 for the first access this tick, 2 for
    the next, ...): with only auto_jump enabled, a tick where auto_jump is actually due reads
    `self.stopped` twice at the same `t` (the loop's own `while not self.stopped` check, then
    again inside the auto_jump guard), while an idle tick reads it only once -- so
    `nth_access_at_t >= 2` identifies "we're past the loop's own check and now evaluating
    auto_jump itself" regardless of exact scheduler timing.
    """
    clock = Mock()
    state = {"t": START}
    clock.monotonic.side_effect = lambda: state["t"]

    def wait(seconds: float) -> bool:
        state["t"] += seconds
        return state["t"] < START + duration

    exp._assist_pause = wait
    exp._capture_assist = Mock(side_effect=lambda: frame_fn(state["t"]))

    fg_fn = foreground_fn or (lambda _t: True)
    min_fn = minimized_fn or (lambda _t: False)
    exp._foreground_input = lambda: SimpleNamespace(
        capture_requires_foreground=capture_requires_foreground,
        window_alive=lambda: True,
        minimized=lambda: min_fn(state["t"]),
        foreground=lambda: fg_fn(state["t"]),
        click_mouse=lambda code, seconds=0.04: (
            click_mouse_fn(code, seconds) if click_mouse_fn is not None else True
        ),
        release=lambda: None,
    )

    def fake_has_jump_prompt(frame, **kwargs) -> bool:
        return prompt_fn(state["t"])

    if detect_fn is not None:
        exp._detector.detect = Mock(side_effect=lambda *a, **kw: detect_fn(state["t"]))

    if stopped_fn is not None:
        access_state = {"t": None, "n": 0}

        class _StoppingTasker:
            @property
            def stopping(self_) -> bool:
                if access_state["t"] != state["t"]:
                    access_state["t"] = state["t"]
                    access_state["n"] = 0
                access_state["n"] += 1
                return stopped_fn(state["t"], access_state["n"])

        exp.context = SimpleNamespace(tasker=_StoppingTasker())

    with (
        patch.object(exp_mod, "active_session", return_value=None),
        patch.object(exp_mod, "wall_time", clock),
        patch("maapetit.agent.jump_vision.has_jump_prompt", side_effect=fake_has_jump_prompt),
    ):
        exp.run_assist()


class TestResidentAutoJumpLatch(unittest.TestCase):
    def test_yellow_scene_false_positive_never_sends_space_when_dialogue_is_off(self) -> None:
        for ratio in (0.29, 0.47, 0.58):
            with self.subTest(old_roi_ratio=ratio):
                scene = _irregular_yellow_scene(ratio)
                exp = _make_exp()
                exp._detector.detect = Mock(return_value=None)
                _run_case(
                    exp,
                    prompt_fn=lambda _t: detect_jump_prompt(scene),
                    frame_fn=lambda _t: scene,
                )
                exp.controller.post_click_key.assert_not_called()
                exp._detector.detect.assert_not_called()

    def test_dialogue_guard_updates_timestamp_then_allows_one_later_jump(self) -> None:
        exp = _make_exp()
        scene = _flat_frame()
        ticks = {"last_bubble_time": -1.0, "last_prompt_time": -1.0, "space_time": -1.0}
        exp._detector.detect = Mock()
        exp.controller.post_click_key.side_effect = lambda _code: (
            ticks.__setitem__("space_time", ticks["last_prompt_time"]),
            exp.controller.post_click_key.return_value,
        )[1]

        def prompt_fn(t: float) -> bool:
            ticks["last_prompt_time"] = t
            return True

        def detect_fn(t: float):
            if t - START < 1.0:
                ticks["last_bubble_time"] = t
                return object()
            return None

        _run_case(
            exp, prompt_fn=prompt_fn, frame_fn=lambda _t: scene,
            detect_fn=detect_fn, duration=2.0,
        )
        self.assertGreater(ticks["last_bubble_time"], START)
        self.assertEqual(exp.controller.post_click_key.call_count, 1)
        self.assertGreaterEqual(ticks["space_time"] - ticks["last_bubble_time"], 0.55)

    def test_dialogue_on_keeps_existing_jump_path(self) -> None:
        exp = _make_exp()
        exp._feature_enabled = lambda name, _default: name in (
            "MaaPetit_Assist_AutoJump", "MaaPetit_Assist_Dialogue",
        )
        exp._detector.detect = Mock(return_value=None)
        scene = _flat_frame()
        _run_case(exp, prompt_fn=lambda _t: True, frame_fn=lambda _t: scene)
        exp.controller.post_click_key.assert_called_once_with(SPACE)
        # The dialogue feature itself still runs. The candidate does not add another
        # dialogue rejection once dialogue handling is enabled.
        self.assertGreater(exp._detector.detect.call_count, 0)

    def test_unready_dialogue_detector_preserves_jump_path(self) -> None:
        exp = _make_exp()
        exp._detector.ready = False
        exp._detector.detect = Mock(return_value=object())
        scene = _flat_frame()
        _run_case(exp, prompt_fn=lambda _t: True, frame_fn=lambda _t: scene)
        exp.controller.post_click_key.assert_called_once_with(SPACE)
        exp._detector.detect.assert_not_called()

    def test_dialogue_bubble_guards_true_jump_candidate_when_dialogue_is_off(self) -> None:
        scene = _flat_frame()
        exp = _make_exp()
        exp._detector.detect = Mock(return_value=object())
        _run_case(
            exp,
            prompt_fn=lambda _t: True,
            frame_fn=lambda _t: scene,
            detect_fn=lambda _t: object(),
        )
        exp.controller.post_click_key.assert_not_called()
        self.assertGreater(exp._detector.detect.call_count, 0)
        self.assertTrue(
            all(call.kwargs.get("include_waiting") is True for call in exp._detector.detect.call_args_list)
        )

    def test_dialogue_detector_is_skipped_without_jump_candidate(self) -> None:
        scene = _flat_frame()
        exp = _make_exp()
        exp._detector.detect = Mock(return_value=None)
        _run_case(exp, prompt_fn=lambda _t: False, frame_fn=lambda _t: scene)
        exp.controller.post_click_key.assert_not_called()
        exp._detector.detect.assert_not_called()

    def test_real_jump_prompt_without_dialogue_still_uses_one_press_latch(self) -> None:
        scene = _flat_frame()
        cv2.circle(scene, (1220, 502), 27, (51, 191, 242), -1)
        exp = _make_exp()
        _run_case(
            exp,
            prompt_fn=lambda _t: detect_jump_prompt(scene),
            frame_fn=lambda _t: scene,
            duration=8.0,
        )
        exp.controller.post_click_key.assert_called_once_with(SPACE)

    def test_persistent_prompt_static_scene_presses_once(self) -> None:
        static = _flat_frame()
        exp = _make_exp()
        _run_case(exp, prompt_fn=lambda t: True, frame_fn=lambda t: static)
        self.assertEqual(exp.controller.post_click_key.call_count, 1)
        exp.controller.post_click_key.assert_called_with(SPACE)

    def test_persistent_prompt_over_ten_seconds_presses_once(self) -> None:
        """Many ticks (12+ simulated seconds) of continuous prompt visibility must never re-press."""
        static = _flat_frame()
        exp = _make_exp()
        _run_case(exp, prompt_fn=lambda t: True, frame_fn=lambda t: static, duration=12.0)
        self.assertEqual(exp.controller.post_click_key.call_count, 1)

    def test_prompt_missing_two_ticks_then_reappears_presses_again(self) -> None:
        exp = _make_exp()
        static = _flat_frame()

        def prompt_fn(t: float) -> bool:
            elapsed = t - START
            if elapsed < 1.0:
                return True
            if elapsed < 2.0:
                return False
            return True

        _run_case(exp, prompt_fn=prompt_fn, frame_fn=lambda t: static)
        self.assertEqual(exp.controller.post_click_key.call_count, 2)

    def test_single_miss_then_true_still_one_press(self) -> None:
        """A single False evaluation (detector flicker) must not clear the latch by itself."""
        exp = _make_exp()
        static = _flat_frame()
        calls = {"n": 0}

        def prompt_fn(t: float) -> bool:
            calls["n"] += 1
            # 1st evaluation: True (initial press). 2nd evaluation (post-press): a lone miss.
            # 3rd onward: True again. Only 2 *consecutive* misses are allowed to clear the latch.
            return calls["n"] != 2

        _run_case(exp, prompt_fn=prompt_fn, frame_fn=lambda t: static, duration=2.0)
        self.assertEqual(exp.controller.post_click_key.call_count, 1)

    def test_no_prompt_then_prompt_presses_once(self) -> None:
        """Misses accumulated while unlatched (no prompt) must not affect the first press."""
        exp = _make_exp()
        static = _flat_frame()

        def prompt_fn(t: float) -> bool:
            return (t - START) >= 1.5

        _run_case(exp, prompt_fn=prompt_fn, frame_fn=lambda t: static, duration=3.0)
        self.assertEqual(exp.controller.post_click_key.call_count, 1)

    def test_foreground_lost_then_regained_still_one_press(self) -> None:
        """Losing foreground (and thus capture) for a while must not cost an extra press on return."""
        exp = _make_exp()
        static = _flat_frame()

        def foreground_fn(t: float) -> bool:
            elapsed = t - START
            return not (0.5 <= elapsed < 1.5)

        _run_case(
            exp,
            prompt_fn=lambda t: True,
            frame_fn=lambda t: static,
            foreground_fn=foreground_fn,
            duration=2.5,
        )
        self.assertEqual(exp.controller.post_click_key.call_count, 1)

    def test_capture_failure_then_recovery_still_one_press(self) -> None:
        """A stretch of failed captures (`_capture_assist` -> None) must not cost an extra press."""
        exp = _make_exp()
        static = _flat_frame()

        def frame_fn(t: float) -> np.ndarray | None:
            elapsed = t - START
            return None if 0.5 <= elapsed < 1.5 else static

        _run_case(exp, prompt_fn=lambda t: True, frame_fn=frame_fn, duration=2.5)
        self.assertEqual(exp.controller.post_click_key.call_count, 1)

    def test_minimized_then_restored_still_one_press(self) -> None:
        """Minimizing the window for a while must not cost an extra press once restored."""
        exp = _make_exp()
        static = _flat_frame()

        def minimized_fn(t: float) -> bool:
            elapsed = t - START
            return 0.5 <= elapsed < 1.5

        _run_case(
            exp,
            prompt_fn=lambda t: True,
            frame_fn=lambda t: static,
            minimized_fn=minimized_fn,
            duration=2.5,
        )
        self.assertEqual(exp.controller.post_click_key.call_count, 1)

    def test_no_prompt_never_presses(self) -> None:
        exp = _make_exp()
        static = _flat_frame()
        _run_case(exp, prompt_fn=lambda t: False, frame_fn=lambda t: static)
        exp.controller.post_click_key.assert_not_called()

    def test_mouse_jump_binding_latches_persistent_prompt(self) -> None:
        """A mouse jump binding uses adapter.click_mouse instead of post_click_key and obeys
        the same one-press latch."""
        exp = _make_exp()
        exp.game_keys = GameKeys(values={"jump": "MouseLeft"})
        static = _flat_frame()
        clicks: list[tuple[int, float]] = []

        def click_mouse_fn(code: int, seconds: float) -> bool:
            clicks.append((code, seconds))
            return True

        _run_case(
            exp,
            prompt_fn=lambda t: True,
            frame_fn=lambda t: static,
            click_mouse_fn=click_mouse_fn,
        )
        exp.controller.post_click_key.assert_not_called()
        self.assertEqual(clicks, [(0, 0.04)])

    def test_retries_after_a_failed_press(self) -> None:
        """A failed key send must not latch; the next tick retries until it succeeds."""
        exp = _make_exp()
        static = _flat_frame()
        outcomes = iter([False, True])
        wait_mock = Mock()
        wait_mock.succeeded = False

        def post_click_key(_code):
            wait_mock.succeeded = next(outcomes, True)
            return SimpleNamespace(wait=lambda: wait_mock)

        exp.controller.post_click_key = Mock(side_effect=post_click_key)
        _run_case(exp, prompt_fn=lambda t: True, frame_fn=lambda t: static, duration=0.5)
        self.assertEqual(exp.controller.post_click_key.call_count, 2)

    def test_log_message_counts_presses(self) -> None:
        static = _flat_frame()
        exp = _make_exp()
        _run_case(exp, prompt_fn=lambda t: True, frame_fn=lambda t: static)
        logged = [str(c.args[0]) for c in exp.log.call_args_list]
        self.assertTrue(
            any("自动跳跃已触发 1 次（检测到右侧黄色跳跃提示）。" in text for text in logged),
            logged,
        )

    def _assert_missing_streak_reset_across_interruption(self, kind: str) -> None:
        exp = _make_exp()
        if kind == "dialogue_guard":
            exp._feature_enabled = lambda name, _default: name in (
                "MaaPetit_Assist_AutoJump",
                "MaaPetit_Assist_Dialogue",
            )
        static = _flat_frame()
        state = {"prompt_calls": 0, "pending": False, "fired": False}

        def prompt_fn(_t: float) -> bool:
            state["prompt_calls"] += 1
            n = state["prompt_calls"]
            if n == 2:
                state["pending"] = True
            # Calls: 1 True(press) -> 2 False(miss#1, pre) -> [interruption] -> 3 False(miss#1,
            # post: must NOT combine with #2) -> 4 True(must stay latched) -> 5,6 False,False
            # (2 consecutive post-recovery misses -> unlock) -> 7+ True(press again).
            return n not in (2, 3, 5, 6)

        def consume_trigger() -> bool:
            if state["pending"] and not state["fired"]:
                state["pending"] = False
                state["fired"] = True
                return True
            return False

        def frame_fn(_t: float) -> np.ndarray | None:
            if kind == "capture_failure" and consume_trigger():
                return None
            return static

        def foreground_fn(_t: float) -> bool:
            if kind == "foreground" and consume_trigger():
                return False
            return True

        def minimized_fn(_t: float) -> bool:
            if kind == "minimized" and consume_trigger():
                return True
            return False

        def detect_fn(_t: float):
            if kind == "dialogue_guard" and consume_trigger():
                return SimpleNamespace(kind="waiting")
            return None

        _run_case(
            exp,
            prompt_fn=prompt_fn,
            frame_fn=frame_fn,
            foreground_fn=foreground_fn if kind == "foreground" else None,
            minimized_fn=minimized_fn if kind == "minimized" else None,
            detect_fn=detect_fn if kind == "dialogue_guard" else None,
            duration=2.5,
        )
        self.assertTrue(state["fired"], kind)
        self.assertGreaterEqual(state["prompt_calls"], 7, kind)
        self.assertEqual(exp.controller.post_click_key.call_count, 2, kind)

    def test_missing_streak_not_accumulated_across_interruption(self) -> None:
        """One miss before an interruption + one miss after it must not combine into "2
        consecutive misses"; a later pair of uninterrupted misses must still unlock. Covers
        foreground loss, minimize, capture failure, and dialogue guard."""
        for kind in ("foreground", "minimized", "capture_failure", "dialogue_guard"):
            with self.subTest(kind=kind):
                self._assert_missing_streak_reset_across_interruption(kind)

    def test_stopped_mid_tick_resets_missing_streak_without_press(self) -> None:
        """`self.stopped` flipping true *within* a tick (after the loop's own `while not
        self.stopped` check already passed) must clear the miss streak (not just skip the press):
        a pre-stop miss must not combine with a post-stop miss to unlock."""
        exp = _make_exp()
        static = _flat_frame()
        state = {"prompt_calls": 0, "triggered": False}

        def prompt_fn(_t: float) -> bool:
            state["prompt_calls"] += 1
            n = state["prompt_calls"]
            return n not in (2, 3, 5, 6)

        def stopped_fn(t: float, nth_access: int) -> bool:
            elapsed = t - START
            # First access is the loop's own guard (False); second access is auto_jump's guard
            # inside the same tick -> report stopped once, without stopping the loop next tick.
            if 0.58 <= elapsed < 0.62 and nth_access == 2:
                state["triggered"] = True
                return True
            return False

        _run_case(
            exp,
            prompt_fn=prompt_fn,
            frame_fn=lambda t: static,
            stopped_fn=stopped_fn,
            duration=1.5,
        )
        self.assertTrue(state["triggered"])
        self.assertGreaterEqual(state["prompt_calls"], 7)
        self.assertEqual(exp.controller.post_click_key.call_count, 2)

    def test_stale_missing_streak_cleared_by_rhythm_continue(self) -> None:
        """The rhythm session path skips auto_jump's evaluation via `continue` for the whole
        minigame and must clear the pre-session miss streak: a miss collected before the block
        must not pair with the first post-session miss to re-arm."""
        exp = _make_exp()
        exp._feature_enabled = lambda name, _default: name in (
            "MaaPetit_Assist_AutoJump",
            "MaaPetit_Assist_Rhythm",
        )
        static = _flat_frame()
        state = {"sessions": 0, "prompt_calls": 0}

        class _FakeRhythmVision:
            def __init__(self, **_kwargs) -> None:
                self.ready = True

            def detect_banner(self, _frame):
                return (
                    SimpleNamespace(phase="round")
                    if exp_mod.wall_time.monotonic() - START >= 0.57
                    else None
                )

        def _fake_session(*_args, sleep_fn, **_kwargs):
            state["sessions"] += 1
            sleep_fn(0.8)
            return SimpleNamespace(rounds=0, notes_played=0, outcome="completed", avg_bar_sec=0.0)

        def prompt_fn(_t: float) -> bool:
            state["prompt_calls"] += 1
            n = state["prompt_calls"]
            # Calls: 1 True(press) -> 2 False(miss#1, pre) -> [rhythm continue clears the
            # streak] -> 3 False(miss#1, post: must NOT combine with #2) -> 4 True(must stay
            # latched) -> 5,6 False,False (2 consecutive post-session misses -> unlock) ->
            # 7+ True(press again).
            return n not in (2, 3, 5, 6)

        with (
            patch("maapetit.agent.rhythm_vision.RhythmVision", _FakeRhythmVision),
            patch("maapetit.agent.rhythm_vision.run_rhythm_session", side_effect=_fake_session),
        ):
            _run_case(
                exp,
                prompt_fn=prompt_fn,
                frame_fn=lambda t: static,
                duration=2.5,
            )
        self.assertEqual(state["sessions"], 1)
        self.assertGreaterEqual(state["prompt_calls"], 7)
        self.assertEqual(exp.controller.post_click_key.call_count, 2)

    def test_stale_missing_streak_cleared_by_footprints_continue(self) -> None:
        """The footprints claim path skips auto_jump's evaluation via `continue` after a
        blocking claim run and must clear the pre-claim miss streak, not only the later
        feature checks."""
        exp = _make_exp()
        exp._feature_enabled = lambda name, _default: name in (
            "MaaPetit_Assist_AutoJump",
            "MaaPetit_Assist_Footprints",
        )
        exp._load_tool_tab_template = lambda: None
        exp._is_tab_hud_visible = lambda _frame: False
        exp.find_text = lambda *a, **k: "足迹手册"
        static = _flat_frame()
        state = {"claims": 0, "prompt_calls": 0}

        class _FakeCollectionVision:
            def __init__(self, **_kwargs) -> None:
                self.ready = True
                self.badge_template = object()

            def scan_gift_badges(self, _frame):
                return [(1, 1)]

            def has_footprints_cue(self, _frame, **_kwargs) -> bool:
                return exp_mod.wall_time.monotonic() - START >= 0.57

            def header_signature(self, _frame, _roi):
                return None

            def sig_changed(self, _prev, _curr) -> bool:
                return True

        def _fake_claim(*_args, sleep_fn, **_kwargs):
            state["claims"] += 1
            sleep_fn(0.8)
            return (1, 0)

        def prompt_fn(_t: float) -> bool:
            state["prompt_calls"] += 1
            n = state["prompt_calls"]
            # Calls: 1 True(press) -> 2 True(latched) -> 3 False(miss#1, same tick as the
            # footprint claim) -> [claim continue clears the streak] -> 4 False(miss#1, post:
            # must NOT combine with #3) -> 5 True(must stay latched) -> 6,7 False,False
            # (2 consecutive post-claim misses -> unlock) -> 8+ True(press again).
            return n not in (3, 4, 6, 7)

        with (
            patch("maapetit.agent.claim_assist.CollectionAssistVision", _FakeCollectionVision),
            patch("maapetit.agent.claim_assist.claim_footprints_current_page", side_effect=_fake_claim),
        ):
            _run_case(
                exp,
                prompt_fn=prompt_fn,
                frame_fn=lambda t: static,
                duration=2.5,
            )
        self.assertEqual(state["claims"], 1)
        self.assertGreaterEqual(state["prompt_calls"], 8)
        self.assertEqual(exp.controller.post_click_key.call_count, 2)


if __name__ == "__main__":
    unittest.main()
