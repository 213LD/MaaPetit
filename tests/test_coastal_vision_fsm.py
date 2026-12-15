from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from maapetit.agent import coastal_vision as cv_mod
from maapetit.agent import fishing_vision as fv_mod


class CoastalAdaptiveTrackerEncapsulationTests(unittest.TestCase):
    def test_coupled_fields_are_read_only_and_transitions_enforce_bounds(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker(global_scale=0.1)
        self.assertEqual(tracker.global_scale, tracker.MIN_SCALE)
        self.assertIsNone(tracker.reticle_gain)
        self.assertEqual(tracker.verify_reject_streak, 0)
        self.assertEqual(tracker.last_ocean_mode, "init")

        for attr, value in (
            ("global_scale", 1.0),
            ("reticle_gain", (3.0, 3.0)),
            ("verify_reject_streak", 2),
            ("last_ocean_mode", "static"),
            ("ema_v", 50.0),
            ("fallback_streak", 1),
            ("hit_count", 1),
            ("false_positive_count", 1),
        ):
            with self.assertRaises(AttributeError):
                setattr(tracker, attr, value)

        with self.assertRaises(TypeError):
            tracker.branch_bias["primary"] = 9.0  # type: ignore[index]

        tracker.record_reticle_gain(0.05, 99.0)
        self.assertEqual(tracker.reticle_gain, (0.5, 10.0))

        tracker.observe_ai_ocean(has_ocean=True)
        self.assertEqual(tracker.last_ocean_mode, "ai_seg")
        tracker.observe_ai_ocean(has_ocean=False)
        self.assertEqual(tracker.last_ocean_mode, "ai_lost")

        cand = cv_mod.FishShadow(400.0, 300.0, 220, 45.0, (380, 285, 40, 30), 180.0, False, "day_neutral")
        self.assertIsNone(tracker.record_verify_result(verified=False, candidate=cand, now=1.0))
        self.assertEqual(tracker.verify_reject_streak, 1)
        self.assertIsNone(tracker.record_verify_result(verified=True, candidate=cand, now=2.0))
        self.assertEqual(tracker.verify_reject_streak, 0)


class RouteRecastTests(unittest.TestCase):
    def test_route_retry_uses_patrol_distance_and_tolerates_a_missed_frame(self) -> None:
        start = cv_mod.FishShadow(870, 182, 500, 40, (850, 167, 40, 30), 330)
        retry = cv_mod.RouteRecast(start, 10.0, 20.0)
        closer = replace(start, cx=840, cy=240, dist_to_player=275)
        self.assertIsNone(retry.observe([closer], 10.0))  # camera change before walking
        self.assertIsNone(retry.observe([], 10.3))
        self.assertIsNone(retry.observe([replace(start, dist_to_player=325)], 10.4))
        self.assertEqual(retry.observe([closer], 10.5), closer)
        self.assertFalse(retry.expired(10.5, 21.0))
        self.assertTrue(retry.expired(11.7, 21.7))
        self.assertTrue(retry.expired(10.0, 24.1))


class ReticleServoAndAimFsmTests(unittest.TestCase):
    def test_direct_approach_scales_and_splits_without_losing_motion(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        ret = cv_mod.CastReticle("miss", 500, 500, 0.9, 0.4, 8, 50)
        servo = cv_mod._ReticleServo(tracker, vertical_scale=1.0)
        self.assertEqual(servo.approach_move(ret, 900, 500, 400, direct=True), (998, 0))
        self.assertEqual(servo.approach_move(ret, 900, 500, 400), (320, 0))
        self.assertEqual(servo.approach_move(ret, 560, 500, 60, direct=True), servo.approach_move(ret, 560, 500, 60))
        tracker.record_reticle_gain(4, 4)
        servo = cv_mod._ReticleServo(tracker, vertical_scale=1.25)
        delta = servo.approach_move(ret, 200, 200, 424, direct=True)
        self.assertEqual(delta, (-1008, -806))
        chunks = cv_mod._split_reticle_move(*delta)
        self.assertEqual(len(chunks), 4)
        self.assertTrue(all(abs(dy) <= 260 for _, dy in chunks))
        self.assertEqual((sum(x for x, _ in chunks), sum(y for _, y in chunks)), delta)
        self.assertEqual(servo.approach_move(ret, 1150, 500, 650, direct=True), (2184, 0))

    def test_coastal_direct_approach_only_on_first_live_move(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        initial = cv_mod.FishShadow(800, 340, 400, 82, (780, 325, 40, 30), 180, False, "ai_fish")
        fish = cv_mod.FishShadow(900, 340, 400, 82, (880, 325, 40, 30), 180, False, "ai_fish")
        # Intermediate x positions from the camera before the final solid lock.
        for enabled, visible, positions, expected, waits_ms in (
            (True, True, [700, 700], [1344], [120, 30, 30]),  # Repeated capture: wait for fresh feedback.
            (True, True, [865], [1344], [120, 65]),  # A near miss turns solid without nudging.
            (True, True, [700, 840], [1344], [120, 30, 65]),  # Still moving, then locks.
            (True, True, [], [1344], [120]),  # Instant hit does not need an extra sample.
            (True, False, [700], [320, 320], [65, 65]),
            (False, True, [700], [320, 320], [65, 65]),
        ):
            with self.subTest(enabled=enabled, visible=visible, positions=positions):
                tracker = cv_mod.CoastalAdaptiveTracker()
                tracker.record_reticle_gain(4, 4)
                rings = iter([
                    cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50),
                    *(cv_mod.CastReticle("miss", x, 340, 0.9, 0.4, 8, 50) for x in positions),
                    cv_mod.CastReticle("hit", 900, 340, 0.95, 0.97, 0, 195),
                ])
                scans = iter([[fish] if visible else [], [fish]])
                waits: list[float] = []
                rt = SimpleNamespace(stopped=False, controller=object(), capture_vertical_scale=1.0,
                                     capture=lambda: frame, sleep=waits.append, log=lambda *a, **kw: None)
                with (
                    patch("maapetit.agent.navigation.controller.relative_camera", return_value=True) as move,
                    patch.object(fv_mod, "set_left_hold", return_value=True),
                ):
                    result = cv_mod.aim_and_cast_reticle(
                        rt, SimpleNamespace(release=lambda: None, check=lambda: None),  # type: ignore[arg-type]
                        SimpleNamespace(detect_cast_reticle=lambda *a, **kw: next(rings)),  # type: ignore[arg-type]
                        SimpleNamespace(tool_tab_ready=False),  # type: ignore[arg-type]
                        mode="strict", ocean_side="right", initial_target=initial, tracker=tracker,
                        fish_detector=lambda _: next(scans, [fish]), direct_first_move=enabled,
                    )
                self.assertEqual(result.status, "hit_cast")
                self.assertEqual([c.args[1:] for c in move.call_args_list], [(chunk, 0) for dx in expected for chunk in ([448] * 3 if dx == 1344 else [dx])])
                self.assertEqual([round(sec * 1000) for sec in waits if 0.02 <= sec < 0.2], waits_ms)
                if len(expected) == 1:
                    expected_gain = 4.0 if positions else 3.872
                    self.assertEqual(tracker.reticle_gain, (expected_gain, 4.0))

    def test_flick_waits_for_stable_samples_and_recenters_before_probing(self) -> None:
        fish = cv_mod.FishShadow(900, 340, 400, 82, (880, 325, 40, 30), 180, False, "ai_fish")
        for positions, stamps in (
            ([920, 920], [1, 2]),  # Overshoot inside the old probe radius.
            ([700, 700, 950, 950], [1, 1, 2, 3]),  # Same render returned twice.
            ([650, 750, 850, 970, 970], [1, 2, 3, 4, 5]),  # Still moving at sample three.
        ):
            with self.subTest(positions=positions):
                tracker = cv_mod.CoastalAdaptiveTracker()
                tracker.record_reticle_gain(4, 4)
                samples = iter([(500, 0), *zip(positions, stamps), (900, 9)])
                moves: list[tuple[int, int, int]] = []
                frame = np.zeros((720, 1280, 3), dtype=np.uint8)

                def detect(*_args, **_kwargs):
                    x, stamp = next(samples)
                    frame.fill(stamp)
                    return cv_mod.CastReticle("hit" if stamp == 9 else "miss", x, 340, 0.9, 0.4, 8, 50)

                def send(_ctrl, dx, dy, **_kwargs):
                    moves.append((int(frame[0, 0, 0]), dx, dy))
                    return True

                rt = SimpleNamespace(stopped=False, controller=object(), capture_vertical_scale=1.0,
                                     capture=lambda: frame, sleep=lambda _: None, log=lambda *a, **kw: None)
                with (
                    patch("maapetit.agent.navigation.controller.relative_camera", side_effect=send),
                    patch.object(fv_mod, "set_left_hold", return_value=True),
                ):
                    result = cv_mod.aim_and_cast_reticle(
                        rt, SimpleNamespace(release=lambda: None, check=lambda: None),
                        SimpleNamespace(detect_cast_reticle=detect), SimpleNamespace(tool_tab_ready=False),
                        ocean_side="right", initial_target=fish, tracker=tracker,
                        fish_detector=lambda _: [fish], direct_first_move=True,
                    )
                self.assertEqual(result.status, "hit_cast")
                corrections = [move for move in moves if move[0] != 0]
                self.assertEqual(len(corrections), 1)
                self.assertLess(corrections[0][1], 0)
                self.assertEqual(corrections[0][0], stamps[-1])

    def test_flick_waits_for_response_even_when_background_changes(self) -> None:
        fish = cv_mod.FishShadow(900, 340, 400, 82, (880, 325, 40, 30), 180, False, "ai_fish")
        # Fresh frames and a little detector jitter are not evidence that either
        # the initial flick or subsequent correction has reached the game.
        positions = iter([500, 501, 500, 501, 800, 800, 801, 800, 900])
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        moves: list[tuple[int, int]] = []

        def detect(*_args, **_kwargs):
            x = next(positions)
            frame[0, 0, 0] += 1
            return cv_mod.CastReticle("hit" if x == 900 else "miss", x, 340, 0.9, 0.4, 8, 50)

        def send(_ctrl, dx, dy, **_kwargs):
            moves.append((int(frame[0, 0, 0]), dx))
            return True

        rt = SimpleNamespace(stopped=False, controller=object(), capture_vertical_scale=1.0,
                             capture=lambda: frame, sleep=lambda _: None, log=lambda *a, **kw: None)
        with (
            patch("maapetit.agent.navigation.controller.relative_camera", side_effect=send),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            result = cv_mod.aim_and_cast_reticle(
                rt, SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=detect), SimpleNamespace(tool_tab_ready=False),
                ocean_side="right", initial_target=fish, tracker=cv_mod.CoastalAdaptiveTracker(),
                fish_detector=lambda _: [fish], direct_first_move=True,
            )
        self.assertEqual(result.status, "hit_cast")
        self.assertEqual({stamp for stamp, _ in moves}, {1, 6})
        self.assertEqual(len([dx for stamp, dx in moves if stamp == 6]), 1)

    def test_small_response_only_counts_for_close_corrections(self) -> None:
        servo = cv_mod._ReticleServo(cv_mod.CoastalAdaptiveTracker(), 1.0, flick=True)
        start = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        servo.send_split(None, start, 128, 0, move_fn=lambda *a, **kw: True)
        self.assertTrue(servo.awaiting_response(replace(start, cx=505)))
        self.assertFalse(servo.awaiting_response(replace(start, cx=505), near=True))
        self.assertTrue(servo.awaiting_response(replace(start, cy=365), near=True))
        self.assertTrue(servo.awaiting_response(replace(start, cx=501), near=True))

    def test_verified_center_nudge_waits_for_its_own_response(self) -> None:
        fish = cv_mod.FishShadow(680, 340, 400, 82, (660, 325, 40, 30), 180, False, "ai_fish")
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        now = [0.0]
        logs: list[str] = []
        # Initial solid lock, verification, two delayed frames, then a new lock.
        samples = iter([("hit", 640)] * 2 + [("miss", 640)] * 2 + [("hit", 668)] * 2)

        def sleep(seconds):
            now[0] += seconds

        def detect(*_args, **_kwargs):
            state, x = next(samples)
            return cv_mod.CastReticle(state, x, 340, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(stopped=False, controller=object(), capture_vertical_scale=1.0,
                             capture=lambda: frame, sleep=sleep, log=lambda s, **kw: logs.append(s))
        with (
            patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: now[0]),
            patch("maapetit.agent.navigation.controller.relative_camera", return_value=True) as move,
            patch.object(cv_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(fv_mod, "set_left_hold", return_value=True),
            patch.object(cv_mod, "_execute_cancel_pull", return_value=cv_mod._ReleaseCancelled(
                reason="timeout", on_red=True, target=None,
            )) as cancel,
        ):
            result = cv_mod.aim_and_cast_reticle(
                rt, SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(), SimpleNamespace(tool_tab_ready=False, rod_action_ready=False),
                ocean_side="right", initial_target=fish, fish_detector=lambda _: [fish],
                direct_first_move=True, verify_fish_before_release=True,
            )
        self.assertEqual(result.status, "hit_cast")
        move.assert_called_once()
        cancel.assert_not_called()
        self.assertFalse(any("复测落点" in s for s in logs))

    def test_flick_rechecks_before_one_bounded_retry(self) -> None:
        fish = cv_mod.FishShadow(690, 340, 400, 82, (670, 325, 40, 30), 180, False, "ai_fish")
        for outcome, expected_moves in (
            ("late_hit", 1), ("retry_hit", 2), ("stuck", 2), ("frozen", 1), ("clamped_retry", 2),
        ):
            with self.subTest(outcome=outcome):
                moves: list[int] = []
                hints: list[object] = []
                logs: list[str] = []
                now = [0.0]
                frame = np.zeros((720, 1280, 3), dtype=np.uint8)
                tracker = cv_mod.CoastalAdaptiveTracker()
                start_x = 640
                if outcome == "clamped_retry":
                    # Force a segmented approach with a retry still above the 90-count clamp threshold.
                    tracker.record_flick_result(overshot=True)
                    tracker.record_flick_result(overshot=True)
                    start_x = 590

                def sleep(seconds):
                    now[0] += seconds

                def detect(_coastal, _runtime, _img, *, hint_xy):
                    hints.append(hint_xy)
                    if outcome != "frozen":
                        frame[0, 0, 0] += 1
                    hit = (outcome == "late_hit" and any("复测落点" in s for s in logs)) or (
                        outcome == "retry_hit" and len(moves) == 2
                    )
                    return cv_mod.CastReticle("hit" if hit else "miss", 690 if hit else start_x, 340, 0.9, 0.4, 8, 50)

                rt = SimpleNamespace(stopped=False, controller=object(), capture_vertical_scale=1.0,
                                     capture=lambda: frame, sleep=sleep, log=lambda s, **kw: logs.append(s))
                with (
                    patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: now[0]),
                    patch("maapetit.agent.navigation.controller.relative_camera",
                          side_effect=lambda _c, dx, dy, **kw: moves.append(dx)),
                    patch.object(cv_mod, "detect_runtime_reticle", side_effect=detect),
                    patch.object(fv_mod, "set_left_hold", return_value=True),
                    patch.object(cv_mod, "_execute_cancel_pull", return_value=cv_mod._ReleaseCancelled(
                        reason="timeout", on_red=True, target=None,
                    )) as cancel,
                ):
                    result = cv_mod.aim_and_cast_reticle(
                        rt, SimpleNamespace(release=lambda: None, check=lambda: None),
                        SimpleNamespace(), SimpleNamespace(tool_tab_ready=False, rod_action_ready=False),
                        ocean_side="right", initial_target=fish, tracker=tracker,
                        fish_detector=lambda _: [fish], direct_first_move=True,
                    )
                self.assertEqual(len(moves), expected_moves)
                self.assertTrue(any("复测落点" in s and "沿输入方向" in s for s in logs))
                self.assertGreaterEqual(hints.count(None), 2)
                if expected_moves == 2:
                    self.assertEqual(moves[1], round(moves[0] / 2))
                    self.assertIsNone(tracker.reticle_gain)
                if outcome.endswith("hit"):
                    self.assertEqual(result.status, "hit_cast")
                    cancel.assert_not_called()
                else:
                    cancel.assert_called_once()
                    reason = "out_of_range" if outcome == "clamped_retry" else "timeout"
                    self.assertEqual(cancel.call_args.args[0].reason, reason)

    def test_flick_rejects_delayed_motion_and_keeps_unobserved_axis_conservative(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        start = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        servo.send_split(None, start, 320, 0, move_fn=lambda *a, **kw: True)
        servo.calibrate(cv_mod.CastReticle("miss", 750, 340, 0.9, 0.4, 8, 50))
        self.assertIsNone(tracker.reticle_gain)
        servo.send_split(None, start, 320, 0, move_fn=lambda *a, **kw: True)
        servo.calibrate(cv_mod.CastReticle("miss", 600, 340, 0.9, 0.4, 8, 50))
        fresh = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        dx, _ = fresh.approach_move(start, 700, 340, 200, direct=True)
        _, dy = fresh.approach_move(start, 500, 540, 200, direct=True)
        self.assertLess(dy, dx)
        self.assertLess(dx, 640)

    def test_flick_learns_short_travel_only_after_independent_confirmation(self) -> None:
        for axis in (0, 1):
            with self.subTest(axis=axis):
                tracker = cv_mod.CoastalAdaptiveTracker()
                servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)

                def ring(pos):
                    x, y = (pos, 340) if axis == 0 else (640, pos)
                    return cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50)

                # Actual gain 4.6 instead of 3.2: both motions fall outside the 25% gate.
                for start, sent, travel in [(100, 920, 200), (300, 230, 50)]:
                    move = (sent, 0) if axis == 0 else (0, sent)
                    servo.send_split(None, ring(start), *move, move_fn=lambda *a, **kw: True)
                    servo.calibrate(ring(start + travel), direct=start == 100)
                    if start == 100:
                        servo.calibrate(ring(start + travel))  # same command is not confirmation
                        self.assertIsNone(tracker.reticle_gain)
                fresh = cv_mod._ReticleServo(tracker, 1.0, flick=True)
                target = ring(400)
                delta = fresh.approach_move(ring(200), target.cx, target.cy, 200, direct=True)
                self.assertGreater(abs(delta[axis]) / 4.6, 150)
                self.assertLess(abs(delta[axis]) / 4.6, 200)

    def test_flick_does_not_learn_clipped_or_inconsistent_short_motion(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        start = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        for sent, travel in [(920, 200), (320, 0), (320, 70), (320, 50), (320, -50)]:
            servo.send_split(None, start, sent, 0, move_fn=lambda *a, **kw: True)
            servo.calibrate(cv_mod.CastReticle("miss", 500 + travel, 340, 0.9, 0.4, 8, 50), direct=sent == 920)
            self.assertIsNone(tracker.reticle_gain)

    def test_learned_vertical_flick_is_not_limited_to_four_inputs(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(5.2, 5.2)
        tracker.record_reticle_gain(5.2, 5.2)
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        start = cv_mod.CastReticle("miss", 640, 480, 0.9, 0.4, 8, 50)
        dx, dy = servo.approach_move(start, 840, 80, 447, direct=True)
        self.assertAlmostEqual(dy / 5.2, -400, delta=1)
        self.assertAlmostEqual(dx / 5.2, 200, delta=1)
        events = []
        servo.send_split(None, start, dx, dy, move_fn=lambda _, x, y, **kw: events.append((x, y)),
                         between_chunks=lambda: events.append(None))
        self.assertEqual(events[1::2], [None] * 7)
        chunks = events[::2]
        self.assertTrue(all(abs(x) <= 460 and abs(y) <= 260 for x, y in chunks))
        self.assertEqual(tuple(map(sum, zip(*chunks))), (dx, dy))

    def test_late_response_and_reverse_correction_calibrate_fast_device(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)

        def ring(x, y=340):
            return cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50)

        servo.send_split(None, ring(500), 998, 0, move_fn=lambda *a, **kw: True)
        self.assertTrue(servo.awaiting_response(ring(501, 360)))
        self.assertTrue(servo.awaiting_response(ring(490)))
        self.assertFalse(servo.awaiting_response(ring(999)))
        servo.calibrate(ring(999), direct=True)
        self.assertIsNone(tracker.reticle_gain)
        servo.send_split(None, ring(999), -200, 0, move_fn=lambda *a, **kw: True)
        self.assertTrue(servo.awaiting_response(ring(999)))
        self.assertFalse(servo.awaiting_response(ring(899)))
        servo.calibrate(ring(899))
        self.assertAlmostEqual(servo.gain_x, 2.06)

    def test_flick_learns_high_sensitivity_from_two_independent_corrections(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        start = cv_mod.CastReticle("miss", 500, 300, 0.9, 0.4, 8, 50)
        for sign in (1, -1):
            servo = cv_mod._ReticleServo(tracker, 1.2, flick=True)
            servo.send_split(None, start, 120 * sign, 120 * sign, move_fn=lambda *a, **kw: True)
            end = replace(start, cx=start.cx + 100 * sign, cy=start.cy + 120 * sign)
            servo.calibrate(end)
            servo.calibrate(end)  # Re-reading one command must not count twice.
            if sign == 1:
                self.assertIsNone(tracker.reticle_gain)
        self.assertEqual(tracker.reticle_gain, (1.6, 1.6))  # 80% toward 1.2 on both axes.

    def test_flick_preserves_first_move_candidate_through_tiny_adjustment(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        start = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        for sent, travel in [(400, 200), (-40, -20), (-160, -80)]:
            servo.send_split(None, start, sent, 0, move_fn=lambda *a, **kw: True)
            servo.calibrate(replace(start, cx=start.cx + travel), direct=sent == 400)
        self.assertAlmostEqual(servo.gain_x, 2.06)

    def test_flick_learns_from_coastal_corrections_despite_camera_shift(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()

        def ring(x, y):
            return cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50)

        # Recorded first moves include a camera shift. Corrections are independent
        # observations on the locked camera, not confirmations of the first ratio.
        for start, move, settled, correction, after in (
            ((623, 248), (1042, 80), (741, 293), (320, 42), (795, 301)),
            ((624, 236), (577, -31), (691, 282), (260, -25), (730, 282)),
            ((624, 235), (326, 0), (666, 282), (246, -1), (704, 287)),
        ):
            servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
            servo.send_split(None, ring(*start), *move, move_fn=lambda *a, **kw: True)
            servo.calibrate(ring(*settled), direct=True)
            servo.send_split(None, ring(*settled), *correction, move_fn=lambda *a, **kw: True)
            servo.calibrate(ring(*after))

        fresh = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        self.assertGreater(fresh.gain_x, 5.0)
        self.assertLess(fresh.gain_x, 7.0)
        self.assertEqual(fresh.gain_y, 3.2)
        dx, dy = fresh.approach_move(ring(624, 235), 1024, 246, 400, direct=True)
        self.assertGreater(dx, 1900)
        self.assertLessEqual(dy, 36)

    def test_flick_does_not_promote_a_single_slow_correction(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        ret = cv_mod.CastReticle("miss", 500, 300, 0.9, 0.4, 8, 50)
        servo.send_split(None, ret, 320, 0, move_fn=lambda *a, **kw: True)
        servo.calibrate(cv_mod.CastReticle("miss", 554, 300, 0.9, 0.4, 8, 50))
        self.assertIsNone(tracker.reticle_gain)

    def test_flick_overrun_in_either_direction_falls_back_for_one_cast(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        fish = cv_mod.FishShadow(500, 340, 400, 82, (480, 325, 40, 30), 180, False, "ai_fish")
        target = cv_mod._TrackedFish.from_live(fish, 0.0)
        for x, y in ((800, 340), (500, 500)):
            self.assertTrue(tracker.allow_flick())
            start = cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50)
            dx, dy = servo.approach_move(start, 500, 340, 300, direct=True)
            servo.send_split(None, start, dx, dy, move_fn=lambda *a, **kw: True)
            end = cv_mod.CastReticle("miss", 480 if dx else 500, 320 if dy else 340, 0.9, 0.4, 8, 50)
            self.assertTrue(servo.crossed_target(end, target))
            tracker.record_flick_result(overshot=True)
        self.assertFalse(tracker.allow_flick())
        self.assertTrue(tracker.allow_flick())

    def test_flick_distinguishes_frozen_capture_from_cast_radius_limit(self) -> None:
        for updated, reason in ((False, "timeout"), (True, "out_of_range")):
            with self.subTest(updated=updated):
                self._check_stalled_flick(updated, reason)

    def _check_stalled_flick(self, updated: bool, reason: str) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        now = [0.0]

        def sleep(seconds):
            now[0] += seconds

        def capture():
            if updated:
                frame[0, 0, 0] += 1  # Capture backend reuses the same buffer.
            return frame

        fish = cv_mod.FishShadow(900, 340, 400, 82, (880, 325, 40, 30), 180, False, "ai_fish")
        ring = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        rt = SimpleNamespace(stopped=False, controller=object(), capture_vertical_scale=1.0,
                             capture=capture, sleep=sleep, log=lambda *a, **kw: None)
        with (
            patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: now[0]),
            patch("maapetit.agent.navigation.controller.relative_camera", return_value=True) as move,
            patch.object(fv_mod, "set_left_hold", return_value=True),
            patch.object(cv_mod, "_execute_cancel_pull", return_value=cv_mod._ReleaseCancelled(
                reason="timeout", on_red=True, target=None,
            )) as cancel,
        ):
            cv_mod.aim_and_cast_reticle(
                rt, SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: ring), SimpleNamespace(tool_tab_ready=False, rod_action_ready=False),
                ocean_side="right", initial_target=fish, fish_detector=lambda _: [fish], direct_first_move=True,
            )
        self.assertEqual(sum(call.args[1] for call in move.call_args_list), 998)
        cancel.assert_called_once()
        self.assertEqual(cancel.call_args.args[0].reason, reason)

    def test_partial_split_stops_and_discards_motion(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(4, 4)
        servo = cv_mod._ReticleServo(tracker, vertical_scale=1.0)
        start = cv_mod.CastReticle("miss", 640, 540, 0.9, 0.4, 8, 50)
        end = cv_mod.CastReticle("miss", 640, 440, 0.9, 0.4, 8, 50)
        calls = []

        def send(_controller, dx, dy, **_kwargs):
            calls.append((dx, dy))
            return len(calls) != 2

        servo.send_split(object(), start, 0, -960, move_fn=send)
        self.assertEqual(calls, [(0, -240), (0, -240)])
        self.assertFalse(servo.has_motion_sample(end))
        self.assertIsNone(servo.predict_hint())
        servo.calibrate(end)
        self.assertEqual(tracker.reticle_gain, (4.0, 4.0))

    def test_direct_move_rejects_short_travel_but_learns_normal_gain(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(4, 4)
        servo = cv_mod._ReticleServo(tracker, vertical_scale=1.0)
        start = cv_mod.CastReticle("miss", 640, 540, 0.9, 0.4, 8, 50)
        for y in (440, 540, 120, 340):
            servo.send_split(object(), start, 0, -960, move_fn=lambda *a, **kw: True)
            end = cv_mod.CastReticle("miss", 640, y, 0.9, 0.4, 8, 50)
            servo.calibrate(end, direct=True)
            if y == 340:
                self.assertAlmostEqual(servo.gain_y, 4.36)
            else:
                self.assertEqual(tracker.reticle_gain, (4.0, 4.0))
            self.assertEqual(servo.is_clamped(end), y == 540)

    def test_reticle_servo_calibration_clamp_and_rollback(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = cv_mod._ReticleServo(tracker, vertical_scale=1.0)
        self.assertFalse(servo.calibrated)

        r0 = cv_mod.CastReticle("miss", 500, 300, 0.9, 0.4, 8, 50)
        moves: list[tuple[int, int]] = []
        servo.send_single(object(), r0, 200, 0, move_fn=lambda _c, dx, dy, **_kw: moves.append((dx, dy)))
        r1 = cv_mod.CastReticle("miss", 600, 300, 0.9, 0.4, 8, 50)
        servo.calibrate(r1)
        self.assertTrue(servo.calibrated)
        self.assertIsNotNone(tracker.reticle_gain)
        assert tracker.reticle_gain is not None
        self.assertAlmostEqual(tracker.reticle_gain[0], 0.55 * 3.2 + 0.45 * 2.0, places=3)

        # Clamped when a large delta barely moves the reticle.
        servo.send_single(object(), r1, 150, 0, move_fn=lambda _c, dx, dy, **_kw: moves.append((dx, dy)))
        self.assertTrue(servo.is_clamped(cv_mod.CastReticle("miss", 602, 300, 0.9, 0.4, 8, 50)))
        self.assertFalse(servo.is_clamped(cv_mod.CastReticle("miss", 630, 300, 0.9, 0.4, 8, 50)))

        # Nudge slips off solid -> rolls back to original solid lock cleanly.
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = SimpleNamespace(controller=object(), sleep=lambda _s: None, capture=lambda: frame)
        seq = iter([
            cv_mod.CastReticle("miss", 620, 300, 0.9, 0.4, 8, 50),
            cv_mod.CastReticle("hit", 600, 300, 0.95, 0.96, 0, 180),
        ])
        nudge_moves: list[tuple[int, int]] = []
        outcome = servo.try_nudge_with_rollback(
            rt,  # type: ignore[arg-type]
            cv_mod.CastReticle("hit", 600, 300, 0.95, 0.96, 0, 180),
            40,
            -20,
            detect_reticle=lambda _f, _h: next(seq, None),
            move_fn=lambda _c, dx, dy, **_kw: nudge_moves.append((dx, dy)),
        )
        self.assertIsInstance(outcome, cv_mod._NudgeHit)
        assert isinstance(outcome, cv_mod._NudgeHit)
        self.assertTrue(outcome.rolled_back)
        self.assertEqual(nudge_moves, [(40, -20), (-40, 20)])

        # Nudge slips off both forward and rollback -> _NudgeSlipped.
        seq_fail = iter([
            cv_mod.CastReticle("miss", 620, 300, 0.9, 0.4, 8, 50),
            cv_mod.CastReticle("miss", 600, 300, 0.9, 0.4, 8, 50),
        ])
        outcome_fail = servo.try_nudge_with_rollback(
            rt,  # type: ignore[arg-type]
            cv_mod.CastReticle("hit", 600, 300, 0.95, 0.96, 0, 180),
            40,
            0,
            detect_reticle=lambda _f, _h: next(seq_fail, None),
            move_fn=lambda _c, dx, dy, **_kw: None,
        )
        self.assertIsInstance(outcome_fail, cv_mod._NudgeSlipped)
        self.assertFalse(servo.has_motion_sample(r1))

    def test_strict_mode_without_initial_target_cancels_cleanly_on_empty_scan(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        clock = [0.0]

        def _sleep(sec: float) -> None:
            clock[0] += sec

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=_sleep,
            find_text=lambda *a, **kw: None,
            log=lambda *a, **kw: None,
        )
        adapter = SimpleNamespace(release=lambda: None, check=lambda: None)
        fvision = SimpleNamespace(tool_tab_ready=False, rod_action_ready=False)
        rets = iter([
            cv_mod.CastReticle("miss", 500, 320, 0.9, 0.4, 8, 50),
            cv_mod.CastReticle("red", 900, 570, 0.2, 0.6, 0, 400),
        ])
        coastal = SimpleNamespace(detect_cast_reticle=lambda _f, **_kw: next(rets, None))

        with (
            patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
            patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: clock[0]),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            res = cv_mod.aim_and_cast_reticle(
                rt,  # type: ignore[arg-type]
                adapter,  # type: ignore[arg-type]
                coastal,  # type: ignore[arg-type]
                fvision,  # type: ignore[arg-type]
                mode="strict",
                initial_target=None,
                ocean_side="left",
                fish_detector=lambda _f: [],
            )

        self.assertEqual(res.status, "cancelled")
        self.assertEqual(res.cancel_reason, "target_lost")

    def test_gold_only_first_frame_flicker_preserves_first_live_snap_for_camera_shift_reanchor(self) -> None:
        initial_gold = cv_mod.FishShadow(
            260.0, 220.0, 420, 80.0, (240, 200, 40, 40), 380.0, is_gold=True, source="ai_gold",
        )
        nearby_ordinary = cv_mod.FishShadow(
            290.0, 235.0, 320, 50.0, (270, 220, 40, 30), 360.0, is_gold=False, source="ai_fish",
        )
        shifted_gold = cv_mod.FishShadow(
            620.0, 260.0, 430, 82.0, (600, 240, 40, 40), 260.0, is_gold=True, source="ai_gold",
        )
        ret = cv_mod.CastReticle("miss", 500, 320, 0.9, 0.4, 8, 50)
        logs: list[str] = []
        rt = SimpleNamespace(log=lambda msg, **_kw: logs.append(str(msg)))

        # Frame 1: gold fish flickers out while an ordinary fish sits within 75px of the pre-aim
        # coordinates. `preserve_metadata=True` must keep `first_live_snap=True` and
        # `first_snap_miss_streak=1` (while `live_synced` stays False).
        phase0 = cv_mod._ApproachTarget(target=cv_mod._TrackedFish.from_initial(initial_gold, 0.0))
        phase1 = cv_mod._refresh_phase_from_scan(
            phase0,
            ret,
            [nearby_ordinary],
            0.12,
            track_coastal_target=True,
            quality_policy="gold_only",
            runtime=rt,  # type: ignore[arg-type]
        )
        self.assertIsInstance(phase1, cv_mod._ApproachTarget)
        assert isinstance(phase1, cv_mod._ApproachTarget)
        self.assertTrue(phase1.target.first_live_snap)
        self.assertEqual(phase1.target.first_snap_miss_streak, 1)
        self.assertFalse(phase1.target.live_synced)
        self.assertTrue(phase1.target.is_gold)

        # Frame 2: the real gold fish appears ~331px away (>210px snap radius, <=460px re-anchor
        # radius). Because `first_live_snap` and `first_snap_miss_streak=1` were preserved, frame 2
        # hits `next_miss >= 2` and re-anchors cleanly onto the shifted gold fish.
        phase2 = cv_mod._refresh_phase_from_scan(
            phase1,
            ret,
            [shifted_gold],
            0.24,
            track_coastal_target=True,
            quality_policy="gold_only",
            runtime=rt,  # type: ignore[arg-type]
        )
        self.assertIsInstance(phase2, cv_mod._ApproachTarget)
        assert isinstance(phase2, cv_mod._ApproachTarget)
        self.assertAlmostEqual(phase2.target.x, shifted_gold.cx)
        self.assertAlmostEqual(phase2.target.y, shifted_gold.cy)
        self.assertFalse(phase2.target.first_live_snap)
        self.assertEqual(phase2.target.first_snap_miss_streak, 0)
        self.assertTrue(phase2.target.live_synced)
        self.assertTrue(any("已重锚" in m for m in logs))

    def test_awaiting_target_steering_step_cancels_when_target_is_lost(self) -> None:
        servo = cv_mod._ReticleServo(cv_mod.CoastalAdaptiveTracker(), vertical_scale=1.0)
        ret = cv_mod.CastReticle("miss", 500, 320, 0.9, 0.4, 8, 50)
        evidence = cv_mod._AimEvidence(last_frame=np.zeros((720, 1280, 3), dtype=np.uint8))
        rt = SimpleNamespace(log=lambda *_a, **_kw: None)

        strict_res = cv_mod._compute_steering_step(
            cv_mod._AwaitingTarget(),
            ret,
            servo,
            predictive_lead=False,
            evidence=evidence,
            runtime=rt,  # type: ignore[arg-type]
        )
        self.assertEqual(
            strict_res,
            cv_mod._ExitNeedCancelPull(reason="target_lost", abort_triggered=False, target=None),
        )


if __name__ == "__main__":
    unittest.main()
