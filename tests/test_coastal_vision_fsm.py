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
    def test_live_velocity_seeds_without_bias_and_requires_continuity(self):
        fish = cv_mod.FishShadow(600, 340, 400, 82, (580, 325, 40, 30), 180)
        initial = cv_mod._TrackedFish.from_initial(replace(fish, cx=580), 0)
        live = initial.updated_from_match(fish, 0.25)
        self.assertEqual(live.vel_samples, 0)
        first = live.updated_from_match(replace(fish, cx=620), 0.5)
        self.assertEqual(first.vx, 80)
        self.assertFalse(first.moving)
        target = first.updated_from_match(replace(fish, cx=640), 0.75)
        self.assertEqual(target.lead_offset(enabled=True), (24, 0))
        self.assertEqual(target.lead_offset(enabled=False), (0, 0))
        self.assertFalse(target.after_scan(0.9).moving)
        crowded = cv_mod._refresh_phase_from_scan(
            cv_mod._ApproachTarget(target), cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50),
            [replace(fish, cx=660), replace(fish, cx=675)], 1, track_coastal_target=True,
            quality_policy="all", runtime=SimpleNamespace(),
        )
        assert isinstance(crowded, cv_mod._ApproachTarget)
        self.assertFalse(crowded.target.moving)
        for x in (620, 640, 642, 740):
            self.assertFalse(target.updated_from_match(replace(fish, cx=x), 1).moving)
        self.assertFalse(target.updated_from_match(replace(fish, cx=700), 1.5).moving)
        fast = target.updated_from_match(replace(fish, cx=680, cy=370), 1)
        self.assertAlmostEqual(np.hypot(*fast.lead_offset(enabled=True)), 28)

    def test_moving_fish_leaves_probe_and_first_flick_keeps_raw_target(self):
        fish = cv_mod.FishShadow(620, 340, 400, 82, (600, 325, 40, 30), 180)
        target = replace(cv_mod._TrackedFish.from_live(fish, 1), vx=80, vel_samples=2)
        ring = cv_mod.CastReticle("miss", 600, 340, 0.9, 0.4, 8, 50)
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.begin_flick(SimpleNamespace(), "coastal")
        servo = cv_mod._ReticleServo(tracker, 1, flick=True)
        trial = servo.trial
        assert trial is not None
        evidence = cv_mod._AimEvidence(np.zeros((720, 1280, 3), dtype=np.uint8))

        def steer(phase, ret, direct=False):
            step = cv_mod._compute_steering_step(
                phase, ret, servo, predictive_lead=True, evidence=evidence,
                runtime=SimpleNamespace(log=lambda *a, **kw: None), direct_first_move=direct,
            )
            assert isinstance(step, cv_mod._SteeringMove)
            return step

        probe = cv_mod._MicroProbing(target, (610, 340), 1, step=2)
        self.assertIsInstance(steer(probe, replace(ring, state="red")).phase, cv_mod._ApproachTarget)
        self.assertEqual(servo.aim_x, 620)
        self.assertIsNone(steer(probe, replace(ring, cx=644)).move)
        correction = steer(probe, ring)
        self.assertIsInstance(correction.phase, cv_mod._ApproachTarget)
        self.assertEqual(servo.aim_x, 644)
        trial.current = cv_mod.FlickObservation(1, 1, 0, (600, 340), (620, 340), "miss", True)
        assert correction.move is not None
        cv_mod._record_flick_input(trial, correction.phase, servo, correction.move, False)
        assert trial.pending is not None
        self.assertEqual(trial.pending.speed, (80, 0))
        trial.settle(cv_mod.FlickObservation(2, 1.25, 0, (630, 340), (640, 340), "miss", True))
        assert trial.best[0] is not None
        self.assertEqual(trial.best[0].d, 10)
        start = replace(ring, cx=300)
        flick = steer(cv_mod._ApproachTarget(target), start, True)
        self.assertTrue(flick.direct)
        self.assertEqual(servo.aim_x, target.x)
        assert flick.move is not None
        servo.send_split(None, start, *flick.move, move_fn=lambda *a, **kw: True)
        self.assertFalse(servo.crossed_target(replace(ring, cx=620), target))
        self.assertTrue(servo.crossed_target(replace(ring, cx=644), target))

    def test_recheck_retains_only_unambiguous_swimming_and_releases_close_without_nudge(self):
        fish = cv_mod.FishShadow(600, 340, 400, 82, (580, 325, 40, 30), 180)
        target = replace(cv_mod._TrackedFish.from_live(fish, 1), vx=80, vel_samples=1)
        # Reticle is slightly ahead of/close to the swimming fish (edge_dist=20px, aim_dist=44px).
        ring = cv_mod.CastReticle("hit", 610, 340, 0.9, 0.9, 0, 190)
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        for locked, ambiguous in [(True, False), (False, False), (False, True)]:
            fishes = [replace(fish, cx=630)]
            if ambiguous:
                fishes.append(replace(fish, cx=640))
            result = cv_mod._confirm_verified_hit(
                ret=ring, phase=cv_mod._ApproachTarget(target), now_t=1.2, aim_deadline=4,
                center_nudges_done=0, quality_policy="all", move_bg=(10, 0),
                runtime=SimpleNamespace(capture=lambda: frame, stopped=False, log=lambda *a, **kw: None),
                servo=cv_mod._ReticleServo(cv_mod.CoastalAdaptiveTracker(), 1),
                evidence=cv_mod._AimEvidence(frame),
                detect_reticle=lambda *_: ring if locked else replace(ring, state="miss"),
                scan_fish=lambda *_: fishes, abort_check=None, move_fn=lambda *_: self.fail("unexpected nudge"),
                monotonic_fn=lambda: 1.25,
            )
            if locked:
                self.assertIsInstance(result, cv_mod._ExitHitLocked)
            else:
                assert isinstance(result, cv_mod._RecheckContinue)
                resumed = cv_mod._phase_target(result.phase)
                assert resumed is not None
                self.assertEqual(resumed.vx, 0 if ambiguous else 80)
                self.assertEqual(resumed.moving, not ambiguous)

    def test_tightened_verified_center_nudge_policy(self):
        fish = cv_mod.FishShadow(600, 340, 400, 82, (580, 325, 40, 30), 180)
        stationary = cv_mod._TrackedFish.from_live(fish, 1.0)
        moving_right = replace(stationary, vx=80.0, vel_samples=2)

        # Stationary deadzone is tightened to 16px; 16..28px now triggers 80% recenter.
        vec_in, _, _ = cv_mod._plan_verified_center_nudge(14.0, 0.0, tracked=stationary, center_nudges_done=0, predictive_lead=True)
        self.assertIsNone(vec_in)
        vec_mid, _, _ = cv_mod._plan_verified_center_nudge(22.0, 0.0, tracked=stationary, center_nudges_done=0, predictive_lead=True)
        self.assertIsNotNone(vec_mid)
        assert vec_mid is not None
        self.assertAlmostEqual(vec_mid[0], 17.6, places=2)

        # Large offset (60px) uses up to 52px cap in one step (0.80 * 60 = 48px),
        # and an 82px offset caps at 52px then allows a damped 2nd nudge if still >= 18px.
        vec_big, _, _ = cv_mod._plan_verified_center_nudge(60.0, 0.0, tracked=stationary, center_nudges_done=0, predictive_lead=True)
        assert vec_big is not None
        self.assertAlmostEqual(vec_big[0], 48.0, places=2)
        vec_cap, _, _ = cv_mod._plan_verified_center_nudge(82.0, 0.0, tracked=stationary, center_nudges_done=0, predictive_lead=True)
        assert vec_cap is not None
        self.assertAlmostEqual(vec_cap[0], 52.0, places=2)
        vec_second, _, _ = cv_mod._plan_verified_center_nudge(24.0, 0.0, tracked=stationary, center_nudges_done=1, predictive_lead=True)
        assert vec_second is not None
        self.assertAlmostEqual(vec_second[0], 16.8, places=2)
        vec_second_small, _, _ = cv_mod._plan_verified_center_nudge(17.0, 0.0, tracked=stationary, center_nudges_done=1, predictive_lead=True)
        self.assertIsNone(vec_second_small)
        vec_third, _, _ = cv_mod._plan_verified_center_nudge(30.0, 0.0, tracked=stationary, center_nudges_done=2, predictive_lead=True)
        self.assertIsNone(vec_third)

        # Moving fish swimming toward reticle releases without nudge; swimming away far off-center nudges once with lead.
        vec_toward, _, skip_toward = cv_mod._plan_verified_center_nudge(-30.0, 0.0, tracked=moving_right, center_nudges_done=0, predictive_lead=True)
        self.assertIsNone(vec_toward)
        self.assertTrue(skip_toward)
        vec_away, _, skip_away = cv_mod._plan_verified_center_nudge(40.0, 0.0, tracked=moving_right, center_nudges_done=0, predictive_lead=True)
        self.assertFalse(skip_away)
        assert vec_away is not None
        self.assertAlmostEqual(vec_away[0], 51.2, places=2)  # 0.80 * (40 + 24 lead)
        vec_away_second, _, _ = cv_mod._plan_verified_center_nudge(40.0, 0.0, tracked=moving_right, center_nudges_done=1, predictive_lead=True)
        self.assertIsNone(vec_away_second)

    def test_screen_space_limits_and_boundary_jitter(self):
        servo = cv_mod._ReticleServo(cv_mod.CoastalAdaptiveTracker(), 1, flick=True)
        start = cv_mod.CastReticle("miss", 506, 296, 0.9, 0.4, 8, 50)
        for gx, gy, move, delta, bg, stuck in [
            (40, 40, (0, 160), (0, 4), (0, 0), False),
            (4.5, 5.5, (-2, 62), (0, -2), (0, 0), True),
            (4.57, 7.81, (-320, 186), (-3, -2), (5, 6), True),
            (4, 4, (0, 160), (0, 0), (0, -40), False),
        ]:
            servo.gain_x, servo.gain_y = gx, gy
            servo.send_split(None, start, *move, move_fn=lambda *a, **kw: True)
            end = replace(start, cx=start.cx + delta[0], cy=start.cy + delta[1])
            self.assertEqual(servo.is_clamped(end, bg_shift=bg), stuck)
            self.assertEqual(servo.awaiting_response(end, bg_shift=bg), stuck)
        self.assertFalse(servo.send_single(None, start, 0, 400, move_fn=lambda *a, **kw: False))
        self.assertFalse(servo.has_motion_sample(start))

    def test_verified_center_split_and_rejection(self):
        ring = cv_mod.CastReticle("hit", 640, 340, 0.9, 0.4, 8, 50)
        fish = cv_mod.FishShadow(640, 380, 400, 82, (620, 365, 40, 30), 180, False, "ai_fish")
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        for gain, accepted in [(20, True), (40, True), (40, False)]:
            servo = cv_mod._ReticleServo(cv_mod.CoastalAdaptiveTracker(), 1, flick=True)
            servo.gain_y = gain
            sent, waits = [], []

            def move(_, x, y, **kw):
                self.assertLessEqual(abs(y), 260)
                sent.append(y)
                return accepted

            outcome = cv_mod._confirm_verified_hit(
                ret=ring, phase=cv_mod._ApproachTarget(cv_mod._TrackedFish.from_live(fish, 0)),
                now_t=0, aim_deadline=1, center_nudges_done=0, quality_policy="all",
                runtime=SimpleNamespace(capture=lambda: frame, stopped=False, controller=None,
                                        sleep=waits.append, log=lambda *a, **kw: None),
                servo=servo, evidence=cv_mod._AimEvidence(frame), detect_reticle=lambda *_: ring,
                scan_fish=lambda *_: [fish], abort_check=None, move_fn=move, monotonic_fn=lambda: 0,
            )
            self.assertEqual(servo.has_motion_sample(ring), accepted)
            if accepted:
                self.assertIsInstance(outcome, cv_mod._RecheckContinue)
                self.assertGreater(sum(sent), 300)
                self.assertEqual(len(waits), len(sent) - 1)
            else:
                self.assertIsInstance(outcome, cv_mod._ExitHitLocked)
                self.assertEqual(waits, [])

    def test_stale_red_requires_recapture_even_on_partial_move(self):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        red = cv_mod.CastReticle("red", 950, 460, 0.88, 0.75, 0, 340)
        for fresh in (None, red, replace(red, state="miss")):
            servo = cv_mod._ReticleServo(cv_mod.CoastalAdaptiveTracker(), 1, flick=True)
            sends = iter([True, False])
            self.assertEqual(servo.send_split(None, red, 900, 0, move_fn=lambda *a, **kw: next(sends)), (450, 0))
            events = []
            observed = iter([fresh, red])
            plan = cv_mod._execute_cancel_pull(
                cv_mod._ExitNeedCancelPull(reason="timeout", abort_triggered=False, target=None),
                runtime=SimpleNamespace(stopped=False, controller=None, sleep=lambda _: None,
                                        capture=lambda: events.append("capture") or frame, log=lambda *a, **kw: None),
                servo=servo, evidence=cv_mod._AimEvidence(frame, last_ret=red),
                detect_reticle=lambda *_: next(observed), move_fn=lambda *a, **kw: events.append("pull"),
                ocean_side="right", cancel_direction="down", verify_fish_before_release=True,
                quality_policy="all", track_coastal_target=True,
            )
            self.assertTrue(plan.on_red)
            self.assertEqual(events, ["capture"] if fresh == red else ["capture", "pull", "capture"])

    def test_axis_budgets_follow_confidence_and_remaining_time(self):
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(4, 4, observed=(False, True))
        servo = cv_mod._ReticleServo(tracker, 1, flick=True)
        servo.gain_x = servo.gain_y = 40
        start = cv_mod.CastReticle("miss", 500, 500, 0.9, 0.4, 8, 50)
        self.assertEqual(servo.approach_move(start, 700, 500, 200)[0], 320)
        self.assertGreater(servo.approach_move(start, 500, 300, 200)[1] * -1, 210)
        self.assertGreater(-servo.approach_move(start, 500, 300, 200, direct=True)[1], 7 * 260)
        fish = cv_mod.FishShadow(500, 500, 400, 82, (480, 485, 40, 30), 180)
        phase = cv_mod._MicroProbing(cv_mod._TrackedFish.from_live(fish, 0), (500, 500), 1, step=2)
        self.assertEqual(servo.probe_move(start, phase), (320, -1280))
        servo.limit_time(0.1)
        self.assertEqual(servo.probe_move(start, phase), (320, -260))
        servo.gain_x = 0.05
        self.assertEqual(servo.approach_move(start, 511, 500, 11)[0], 1)

    def test_reveal_waits_for_fresh_frames_and_discards_pending_only(self):
        for gain in (0.5, 40):
            tracker = cv_mod.CoastalAdaptiveTracker()
            tracker.begin_flick(SimpleNamespace(), "pond")
            trial = tracker._flick_trial
            start = cv_mod.CastReticle("miss", 500, 500, 0.9, 0.4, 8, 50)
            before = cv_mod.FlickObservation(1, 1, 0, (500, 500), (800, 300), "miss", True)
            trial.pending = cv_mod.MotionContext(before, (300, 0), 300, 720, 1, (100, 0), True)
            trial.settle(replace(before, frame_id=2, captured_at=2, reticle_xy=(600, 500)))
            verified = trial.best[0]
            self.assertIsNotNone(verified)
            trial.pending = cv_mod.MotionContext(before, (300, 0), 300, 720, 1, (100, 0), True)
            servo = cv_mod._ReticleServo(tracker, 1, flick=True)
            servo.gain_y = gain
            servo.send_single(None, start, 100, 0, move_fn=lambda *a, **kw: True)
            reveal, settler = cv_mod._ReticleReveal(), cv_mod._FlickSettler()
            settler.start()
            frame = np.zeros((10, 10), dtype=np.uint8)
            rt = SimpleNamespace(controller=None, sleep=lambda _: None, log=lambda *a, **kw: None)
            moves = []

            def move(_, x, y, **kw):
                self.assertIsNone(trial.pending)
                self.assertFalse(settler.active)
                self.assertFalse(servo.has_motion_sample(start))
                self.assertLessEqual(abs(y), 260)
                moves.append(y)

            for pixel, expected in [(0, 35), (0, 0), (1, 50), (2, 70), (3, 0)]:
                frame.fill(pixel)
                moves.clear()
                reveal.advance(frame, rt, servo, settler, move)
                self.assertEqual(sum(moves), -round(expected * gain))
            self.assertIs(trial.best[0], verified)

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
            (True, False, [700], [400, 400], [65, 65]),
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
                    self.assertEqual(tracker.reticle_gain, (4.0, 4.0))

    def test_verified_flick_uses_raw_fish_before_nudge_and_skips_occlusion(self):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        fish = cv_mod.FishShadow(700, 340, 400, 82, (680, 325, 40, 30), 180, False, "ai_fish")
        for visible, offset, ambiguous in [(True, 40, False), (True, 10, False), (False, 0, False), (True, 10, True)]:
            with self.subTest(visible=visible, offset=offset, ambiguous=ambiguous):
                tracker = cv_mod.CoastalAdaptiveTracker()
                rt = SimpleNamespace(stopped=False, controller=object(), capture_vertical_scale=1.0,
                                     capture=lambda: frame, sleep=lambda _: None, log=lambda *a, **kw: None)
                tracker.begin_flick(rt, "pond")
                trial = tracker._flick_trial
                ring = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
                hit = replace(ring, state="hit", cx=700 - offset)
                rings = iter([ring, hit, hit, replace(hit, cx=700), replace(hit, cx=700)])
                detected = [fish] if visible else []
                if ambiguous:
                    detected.append(replace(fish, cx=720))
                scans = iter([[fish], detected, detected])
                sends = []

                def move(_controller, x, y, **kwargs):
                    sends.append((x, y))
                    if len(sends) == 3:
                        self.assertIsNotNone(trial.best[0])
                        self.assertEqual(trial.best[0].d, 160)
                    return True

                with (
                    patch("maapetit.agent.task_control.task_time.monotonic", side_effect=(i / 100 for i in range(100))),
                    patch("maapetit.agent.navigation.controller.relative_camera", side_effect=move),
                    patch.object(fv_mod, "set_left_hold", return_value=True),
                ):
                    result = cv_mod.aim_and_cast_reticle(
                        rt, SimpleNamespace(release=lambda: None, check=lambda: None),
                        SimpleNamespace(detect_cast_reticle=lambda *a, **kw: next(rings)),
                        SimpleNamespace(tool_tab_ready=False), initial_target=fish, tracker=tracker,
                        fish_detector=lambda _: next(scans), direct_first_move=True,
                        verify_fish_before_release=True, predictive_lead=False,
                    )
                self.assertEqual(result.status, "hit_cast")
                self.assertEqual(len(sends), 3 if offset == 40 else 2)
                if visible and not ambiguous:
                    self.assertEqual(trial.best[0].d, 200 - offset)
                    self.assertEqual(trial.best[0].u, sum(x for x, _ in sends[:2]))
                else:
                    self.assertIsNone(trial.best[0])

    def test_shifted_target_and_reanchor_are_not_motion_evidence(self):
        fish = cv_mod.FishShadow(700, 340, 400, 82, (680, 325, 40, 30), 180, False, "ai_fish")
        target = cv_mod._TrackedFish.from_live(fish, 1.0)
        self.assertIsNone(target.shifted(5, -10).detection)
        rt = SimpleNamespace(log=lambda *a, **kw: None)
        ring = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        for other in (replace(fish, is_gold=True), replace(fish, cx=1000)):
            phase = cv_mod._refresh_phase_from_scan(
                cv_mod._ApproachTarget(target), replace(ring, state="red"), [other], 1.2,
                track_coastal_target=False, quality_policy="gold_priority", runtime=rt,
            )
            self.assertIsNot(phase.target.identity, target.identity)
            trial = cv_mod.FlickModel().snapshot()
            cv_mod._observe_flick(trial, ring, fish, [fish], 1, target, (0, 0), rt)
            trial.pending = cv_mod.MotionContext(trial.current, (300, 0), 340, 720, 1, (100, 0), True)
            cv_mod._observe_flick(trial, replace(ring, cx=600), other, [other], 1.2, target, (0, 0), rt,
                                  reset=phase.target.identity is not target.identity)
            self.assertEqual(trial.epoch, 1)
            self.assertEqual(trial.best, [None, None])

    def test_interrupted_split_cannot_publish_requested_total(self):
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.begin_flick(SimpleNamespace(), "coastal")
        trial = tracker._flick_trial
        before = cv_mod.FlickObservation(1, 1.0, 0, (500, 300), (800, 300), "miss", True)
        trial.pending = cv_mod.MotionContext(before, (900, 0), 300, 720, 1, (300, 0), True)
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        result = iter([True, False])
        ring = cv_mod.CastReticle("miss", 500, 300, 0.9, 0.4, 8, 50)
        servo.send_split(None, ring, 900, 0, move_fn=lambda *a, **kw: next(result), between_chunks=lambda: None)
        self.assertIsNone(trial.pending)
        self.assertFalse(servo.has_motion_sample(ring))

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
                    reason = "out_of_range" if outcome in ("clamped_retry", "stuck") else "timeout"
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
        self.assertEqual(dy, dx)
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
                self.assertIsNone(tracker.reticle_gain)
                target = ring(400)
                delta = servo.approach_move(ring(200), target.cx, target.cy, 200, direct=True)
                self.assertEqual(abs(delta[axis]), round(200 * 4.32 * 0.78))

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

    def test_flick_does_not_pair_background_corrections_across_casts(self) -> None:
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
        self.assertIsNone(tracker.reticle_gain)

    def test_flick_preserves_first_move_candidate_through_tiny_adjustment(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        start = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        for sent, travel in [(400, 200), (-40, -20), (-160, -80)]:
            servo.send_split(None, start, sent, 0, move_fn=lambda *a, **kw: True)
            servo.calibrate(replace(start, cx=start.cx + travel), direct=sent == 400)
        self.assertAlmostEqual(servo.gain_x, 2.06)

    def test_camera_shift_cannot_write_long_term_flick_gain(self) -> None:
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
        self.assertEqual(fresh.gain_x, 3.2)
        self.assertEqual(fresh.gain_y, 3.2)
        dx, dy = fresh.approach_move(ring(624, 235), 1024, 246, 400, direct=True)
        self.assertEqual(dx, 998)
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

    def test_flick_recovers_from_red_shore_deflection_instead_of_cancelling(self) -> None:
        fish = cv_mod.FishShadow(760, 340, 400, 82, (740, 325, 40, 30), 180, False, "ai_fish")
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        now = [0.0]
        moves: list[tuple[int, int]] = []
        # 1) Start on miss(500,340), flick overshoots onto shore red(920,340).
        # 2) Settling confirms red(920,340), then closed-loop pulls left toward fish(760,340).
        # 3) Due to cliff deflection/camera shift, red moves sideways/backwards to (932,350)
        #    until past response.deadline — must NOT cancel, must clear history and keep steering back!
        # 4) Next step pulls reticle back onto water miss(810,340) -> hit(760,340).
        stage = [0]
        commands = set()

        def sleep(seconds: float) -> None:
            now[0] += seconds

        def detect(*_args, **_kwargs):
            frame[0, 0, 0] = (int(frame[0, 0, 0]) + 1) % 250
            m = len(commands)
            if m == 0:
                return cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
            if m == 1:
                # After first flick (which may split into chunks, recorded as 1 or 2 moves)
                return cv_mod.CastReticle("red", 920, 340, 0.85, 0.7, 0, 320)
            if m == 2:
                # Deflected backwards/sideways while red -> negative progress past 0.45s deadline!
                stage[0] += 1
                return cv_mod.CastReticle("red", 934, 352, 0.85, 0.7, 0, 320)
            if m == 3:
                return cv_mod.CastReticle("miss", 810, 340, 0.9, 0.4, 8, 50)
            return cv_mod.CastReticle("hit", 760, 340, 0.96, 0.95, 0, 180)

        def send(_ctrl, dx: int, dy: int, **_kw):
            commands.add(int(frame[0, 0, 0]))
            moves.append((dx, dy))
            return True

        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(3.5, 3.5)
        rt = SimpleNamespace(
            stopped=False, controller=object(), capture_vertical_scale=1.0,
            capture=lambda: frame, sleep=sleep, log=lambda *a, **kw: None,
        )
        with (
            patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: now[0]),
            patch("maapetit.agent.navigation.controller.relative_camera", side_effect=send),
            patch.object(fv_mod, "set_left_hold", return_value=True),
            patch.object(cv_mod, "_execute_cancel_pull") as cancel,
        ):
            result = cv_mod.aim_and_cast_reticle(
                rt, SimpleNamespace(release=lambda: None, check=lambda: None),  # type: ignore[arg-type]
                SimpleNamespace(detect_cast_reticle=detect),  # type: ignore[arg-type]
                SimpleNamespace(tool_tab_ready=False, rod_action_ready=False),  # type: ignore[arg-type]
                ocean_side="right", initial_target=fish, tracker=tracker,
                fish_detector=lambda _: [fish], direct_first_move=True,
            )
        self.assertEqual(result.status, "hit_cast")
        cancel.assert_not_called()
        self.assertGreaterEqual(stage[0], 2)

    def test_red_cancel_releases_immediately_without_dragging_into_water(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        red_ret = cv_mod.CastReticle("red", 950, 460, 0.88, 0.75, 0, 340)
        evidence = cv_mod._AimEvidence(last_frame=frame, last_ret=red_ret)
        servo = cv_mod._ReticleServo(cv_mod.CoastalAdaptiveTracker(), 1.0, flick=True)
        rt = SimpleNamespace(stopped=False, controller=object(), sleep=lambda _: None, capture=lambda: frame, log=lambda *a, **kw: None)
        moves: list[tuple[int, int]] = []
        plan = cv_mod._execute_cancel_pull(
            cv_mod._ExitNeedCancelPull(reason="out_of_range", abort_triggered=False, target=None),
            runtime=rt,  # type: ignore[arg-type]
            servo=servo,
            evidence=evidence,
            detect_reticle=lambda _f, _h: None,
            move_fn=lambda _c, dx, dy, **_kw: moves.append((dx, dy)),
            ocean_side="right",
            cancel_direction="down",
            verify_fish_before_release=True,
            quality_policy="all",
            track_coastal_target=True,
        )
        self.assertEqual(plan, cv_mod._ReleaseCancelled(reason="out_of_range", on_red=True, target=None))
        self.assertEqual(moves, [])
        self.assertEqual(evidence.last_red_xy, (950, 460))

    def test_red_reticle_close_to_target_probes_outward_and_moves_briskly(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(4.0, 4.0)
        servo = cv_mod._ReticleServo(tracker, 1.0, flick=True)
        red_mid = cv_mod.CastReticle("red", 600, 340, 0.85, 0.7, 0, 300)
        miss_mid = cv_mod.CastReticle("miss", 600, 340, 0.9, 0.4, 8, 50)
        dx_red, _ = servo.approach_move(red_mid, 690, 340, 90.0)
        dx_miss, _ = servo.approach_move(miss_mid, 690, 340, 90.0)
        self.assertGreater(dx_red, dx_miss)

        # Within 34px on red: immediately enter hex micro-probe at step=1 with 1.35x scale (never stall at step=0).
        fish = cv_mod.FishShadow(604, 342, 220, 75.0, (584, 327, 40, 30), 180.0, False, "ai_fish")
        phase = cv_mod._ApproachTarget(target=cv_mod._TrackedFish.from_live(fish, 0.0))
        evidence = cv_mod._AimEvidence(last_frame=np.zeros((720, 1280, 3), dtype=np.uint8))
        rt = SimpleNamespace(log=lambda *_a, **_kw: None)
        step = cv_mod._compute_steering_step(
            phase, red_mid, servo, predictive_lead=False, evidence=evidence, runtime=rt,  # type: ignore[arg-type]
        )
        self.assertIsInstance(step, cv_mod._SteeringMove)
        assert isinstance(step, cv_mod._SteeringMove)
        self.assertIsInstance(step.phase, cv_mod._MicroProbing)
        assert isinstance(step.phase, cv_mod._MicroProbing)
        self.assertEqual(step.phase.step, 1)
        self.assertAlmostEqual(step.phase.scale, 1.35)

    def test_camera_motion_tracker_compensates_elevation_drop_for_gain_and_fish_tracking(self) -> None:
        import cv2 as _cv2

        rng = np.random.default_rng(7)
        base = _cv2.GaussianBlur(rng.integers(20, 235, (720, 1280, 3), dtype=np.uint8), (5, 5), 1.5)
        shifted = _cv2.warpAffine(base, np.float32([[1, 0, -40], [0, 1, -80]]), (1280, 720))
        tracker_cam = cv_mod._AimCameraMotionTracker()
        self.assertEqual(tracker_cam.observe(base), (0.0, 0.0))
        dx, dy = tracker_cam.observe(shifted)
        self.assertAlmostEqual(dx, -40.0, delta=2.0)
        self.assertAlmostEqual(dy, -80.0, delta=2.0)

        # World-space calibration: reticle moved +100px on screen while camera panned -100px
        # => true world travel = +200px, so 800 mouse counts yields world gain ~4.0 (not 8.0!).
        adapt = cv_mod.CoastalAdaptiveTracker()
        adapt.record_reticle_gain(4.0, 4.0)
        servo = cv_mod._ReticleServo(adapt, 1.0, flick=True)
        start = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        servo.send_split(None, start, 800, 0, move_fn=lambda *a, **kw: True)
        end = cv_mod.CastReticle("miss", 600, 340, 0.9, 0.4, 8, 50)
        self.assertFalse(servo.awaiting_response(end, bg_shift=(-100.0, 0.0)))
        servo.calibrate(end, direct=True, bg_shift=(-100.0, 0.0))
        self.assertAlmostEqual(servo.gain_x, 4.0, delta=0.05)

        # Elevation drop (-80px): reticle commanded downward (+160 counts -> +40px) lands at screen -40px,
        # which is +40px in world space -> NOT awaiting response!
        servo.send_split(None, start, 0, 160, move_fn=lambda *a, **kw: True)
        after_drop = cv_mod.CastReticle("miss", 500, 300, 0.9, 0.4, 8, 50)
        self.assertTrue(servo.awaiting_response(after_drop, bg_shift=(0.0, 0.0)))
        self.assertFalse(servo.awaiting_response(after_drop, bg_shift=(0.0, -80.0)))

        # Fish tracking across -80px elevation jump re-matches the shifted fish seamlessly.
        fish_before = cv_mod.FishShadow(700.0, 360.0, 300, 80.0, (680, 345, 40, 30), 200.0, False, "ai_fish")
        fish_after = cv_mod.FishShadow(704.0, 282.0, 300, 80.0, (684, 267, 40, 30), 200.0, False, "ai_fish")
        phase0 = cv_mod._ApproachTarget(target=cv_mod._TrackedFish.from_live(fish_before, 0.0))
        phase1 = cv_mod._refresh_phase_from_scan(
            phase0,
            after_drop,
            [fish_after],
            0.12,
            track_coastal_target=True,
            quality_policy="all",
            runtime=SimpleNamespace(log=lambda *_a, **_kw: None),  # type: ignore[arg-type]
            bg_shift=(0.0, -80.0),
        )
        self.assertIsInstance(phase1, cv_mod._ApproachTarget)
        assert isinstance(phase1, cv_mod._ApproachTarget)
        self.assertAlmostEqual(phase1.target.y, 282.0)

    def test_red_reticle_history_predicts_hint_for_local_fast_path(self) -> None:
        import cv2 as _cv2

        hist = cv_mod._ReticleHistory()
        red = cv_mod.CastReticle("red", 800, 400, 0.85, 0.7, 0, 300)
        hist.record(red, (-200, 80))
        self.assertEqual(hist.predict_hint(4.0, 4.0), (750, 420))

        # Verify CoastalVision.detect_cast_reticle finds a hollow red ring via the local hint crop.
        img = np.full((720, 1280, 3), (80, 130, 70), dtype=np.uint8)
        _cv2.ellipse(img, (750, 420), (34, 26), 0, 0, 360, (25, 25, 240), 3)
        _cv2.circle(img, (750, 420), 4, (25, 25, 240), -1)
        vision = cv_mod.CoastalVision()
        with patch.object(cv_mod, "get_reticle_classifier", return_value=None):
            hit = vision.detect_cast_reticle(img, hint_xy=(760, 415))
        self.assertIsNotNone(hit)
        assert hit is not None
        self.assertEqual(hit.state, "red")
        self.assertAlmostEqual(hit.cx, 750, delta=4)
        self.assertAlmostEqual(hit.cy, 420, delta=4)

    def test_first_live_snap_large_camera_shift_starts_valid_flick_observation(self) -> None:
        from maapetit.agent.flick_calibration import FlickModel

        pre_aim = cv_mod.FishShadow(782.0, 321.0, 300, 80.0, (762, 306, 40, 30), 172.0, False, "ai_fish")
        live_aim = cv_mod.FishShadow(728.0, 200.0, 300, 80.0, (708, 185, 40, 30), 200.0, False, "ai_fish")
        cur_target = cv_mod._TrackedFish.from_initial(pre_aim, 0.0)
        ret = cv_mod.CastReticle("miss", 928, 458, 0.9, 0.4, 8, 50)
        rt = SimpleNamespace(log=lambda *_a, **_kw: None)

        phase1 = cv_mod._refresh_phase_from_scan(
            cv_mod._ApproachTarget(target=cur_target),
            ret,
            [live_aim],
            0.12,
            track_coastal_target=True,
            quality_policy="all",
            runtime=rt,  # type: ignore[arg-type]
        )
        live = cv_mod._phase_target(phase1)
        self.assertIsNotNone(live)
        assert live is not None
        self.assertTrue(live.live_synced)
        trial = FlickModel().snapshot()
        cv_mod._observe_flick(
            trial,
            ret,
            live.detection,
            [live_aim],
            0.12,
            cur_target,
            (0.0, 0.0),
            rt,  # type: ignore[arg-type]
            reset=(cur_target is None or not cur_target.live_synced or live.identity is not cur_target.identity),
        )
        self.assertIsNotNone(trial.current)
        assert trial.current is not None
        self.assertTrue(trial.current.association_valid)
        self.assertEqual(trial.current.fish_xy, (728.0, 200.0))


if __name__ == "__main__":
    unittest.main()
