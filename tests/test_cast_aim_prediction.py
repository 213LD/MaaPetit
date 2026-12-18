from __future__ import annotations

from dataclasses import replace
import math
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

from maapetit.agent import coastal_vision as cv_mod
from maapetit.agent import cast_aim_entry as entry_mod
from maapetit.agent import fishing_vision as fv_mod
from maapetit.agent.cast_aim_defaults import (
    DEFAULT_SPEED_SNAPSHOT,
    default_speed_ceilings,
)
from maapetit.agent.cast_aim_prediction import (
    INITIAL_DIRECT_SPEED_MAX_PX_S,
    INITIAL_SPEED_MAX_PX_S,
    MAX_LEAD_PX,
    MAX_LEAD_S,
    MIN_SPEED_RANGE_PX_S,
    SPEED_TIGHTEN_STEP_PX_S,
    MovingSpeedRange,
    MovingSpeedStore,
)


class MovingSpeedRangeTests(unittest.TestCase):
    def test_default_speed_bounds_use_latest_snapshot_with_five_percent_shrink(self) -> None:
        expected = {
            "left": (38.0, 95.0),
            "up": (38.0, 95.0),
            "up_right": (38.0, 95.0),
            "up_left": (20.4809, 20.4809),
        }
        for (mode, size, name), _raw in DEFAULT_SPEED_SNAPSHOT.items():
            self.assertEqual(mode, "pond")
            self.assertEqual(size, (1280, 720))
            self.assertIn(name, expected)
        for sector, bounds in expected.items():
            self.assertEqual(default_speed_ceilings("pond", (1280, 720), sector), bounds)
        self.assertEqual(default_speed_ceilings("coastal", (1280, 720), "left"), (38.0, 95.0))
        self.assertEqual(default_speed_ceilings("pond", (1280, 720), "right"), (38.0, 95.0))
        self.assertEqual(default_speed_ceilings("pond", (1920, 1080), "left"), (38.0, 95.0))

    def test_missing_or_invalid_speed_store_starts_from_view_default_without_saving(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            for sector, bounds in {
                "left": (38.0, 95.0),
                "up": (38.0, 95.0),
                "up_right": (38.0, 95.0),
                "up_left": (20.4809, 20.4809),
            }.items():
                file = path / f"speed-pond-1280x720-{sector}.json"
                store = MovingSpeedStore("pond", (1280, 720), sector=sector, path=file)
                state = store.load_or_default()
                self.assertEqual(
                    (state.direct_max_speed_px_s, state.predict_max_speed_px_s), bounds
                )
                self.assertEqual(state.direct_accepted + state.predict_accepted, 0)
                self.assertEqual(state.direct_escapes + state.predict_escapes, 0)
                self.assertFalse(file.exists())
                file.write_text("{}", encoding="utf-8")
                self.assertEqual(
                    store.load_or_default().direct_max_speed_px_s, bounds[0]
                )

            custom = MovingSpeedRange(direct_max_speed_px_s=34.0, predict_max_speed_px_s=82.0)
            custom.record_caught(33.0, 0.0)
            file = path / "speed-pond-1280x720-left.json"
            store = MovingSpeedStore("pond", (1280, 720), sector="left", path=file)
            self.assertTrue(store.save(custom))
            self.assertEqual(store.load_or_default(), custom)

    def test_two_bands_are_distinct_and_optional_lead_only_applies_to_the_faster_band(self) -> None:
        state = MovingSpeedRange()
        self.assertEqual(state.direct_max_speed_px_s, INITIAL_DIRECT_SPEED_MAX_PX_S)
        self.assertEqual(state.predict_max_speed_px_s, INITIAL_SPEED_MAX_PX_S)
        self.assertEqual(state.band(30.0, 0.0, lead_enabled=True), "direct")
        self.assertEqual(state.band(30.0, 0.0, lead_enabled=False), "direct")
        self.assertEqual(state.band(80.0, 0.0, lead_enabled=True), "predict")
        self.assertEqual(state.band(80.0, 0.0, lead_enabled=False), "follow")
        self.assertEqual(state.band(95.0, 0.0, lead_enabled=True), "predict")
        self.assertEqual(state.band(96.0, 0.0, lead_enabled=True), "follow")
        self.assertEqual(state.band(float("nan"), 0.0, lead_enabled=True), "unknown")
        self.assertEqual(state.band(float("inf"), 0.0, lead_enabled=True), "unknown")
        self.assertTrue(state.within_range(80.0, 0.0, lead_enabled=True))
        self.assertFalse(state.within_range(80.0, 0.0, lead_enabled=False))

    def test_lead_duration_and_offset_are_derived_from_the_learned_band_span(self) -> None:
        state = MovingSpeedRange()
        self.assertAlmostEqual(state.lead_s, MAX_LEAD_S * 57.0 / 182.0)
        dx, dy = state.offset(70.0, 50.0)
        self.assertAlmostEqual(dx, 70.0 * state.lead_s)
        self.assertAlmostEqual(dy, 50.0 * state.lead_s)
        self.assertAlmostEqual(state.lead_px(70.0, 50.0), math.hypot(dx, dy))
        self.assertEqual(state.offset(30.0, 0.0), (0.0, 0.0))
        self.assertEqual(state.offset(120.0, 0.0), (0.0, 0.0))
        self.assertEqual(state.offset(70.0, 50.0, lead_enabled=False), (0.0, 0.0))
        self.assertLessEqual(state.lead_px(220.0, 0.0), MAX_LEAD_PX)

        state = MovingSpeedRange(
            direct_max_speed_px_s=60.0, predict_max_speed_px_s=100.0
        )
        self.assertAlmostEqual(state.lead_s, MAX_LEAD_S * 40.0 / 160.0)
        self.assertAlmostEqual(state.offset(80.0, 0.0)[0], 80.0 * state.lead_s)

        state = MovingSpeedRange(
            direct_max_speed_px_s=60.0, predict_max_speed_px_s=60.0
        )
        self.assertEqual(state.lead_s, 0.0)
        self.assertEqual(state.offset(55.0, 0.0), (0.0, 0.0))

    def test_only_verified_releases_inside_the_used_band_are_counted(self) -> None:
        state = MovingSpeedRange()
        self.assertEqual(state.record_solid(30.0, 0.0, lead_enabled=True), "direct")
        self.assertEqual(state.record_solid(80.0, 0.0, lead_enabled=True), "predict")
        self.assertEqual(state.record_solid(80.0, 0.0, lead_enabled=False), "follow")
        self.assertEqual(state.record_solid(120.0, 0.0, lead_enabled=True), "follow")
        self.assertEqual(state.record_solid(float("nan"), 0.0), "unknown")
        self.assertEqual(state.direct_accepted, 1)
        self.assertEqual(state.predict_accepted, 1)
        self.assertAlmostEqual(state.last_direct_speed_px_s or 0.0, 30.0)
        self.assertAlmostEqual(state.last_predict_speed_px_s or 0.0, 80.0)

    def test_clean_catches_promote_each_band_by_a_small_step_only_when_the_sample_is_near_its_ceiling(self) -> None:
        state = MovingSpeedRange()
        self.assertEqual(state.record_caught(80.0, 0.0), state.predict_max_speed_px_s)
        self.assertEqual(state.predict_near_successes, 0)

        self.assertEqual(state.record_caught(95.0, 0.0), INITIAL_SPEED_MAX_PX_S)
        self.assertEqual(state.predict_max_speed_px_s, INITIAL_SPEED_MAX_PX_S)
        self.assertEqual(state.predict_near_successes, 1)
        self.assertEqual(state.record_caught(95.0, 0.0), 99.0)
        self.assertEqual(state.predict_max_speed_px_s, 99.0)
        self.assertEqual(state.predict_near_successes, 0)

        self.assertEqual(state.record_caught(35.0, 0.0), state.direct_max_speed_px_s)
        self.assertEqual(state.record_caught(35.0, 0.0), 42.0)
        self.assertEqual(state.direct_max_speed_px_s, 42.0)
        self.assertLessEqual(
            state.direct_max_speed_px_s, state.predict_max_speed_px_s
        )

    def test_a_failed_recheck_tightens_only_the_band_that_was_used(self) -> None:
        state = MovingSpeedRange()
        self.assertTrue(state.tighten(35.0, 0.0, band="direct"))
        self.assertEqual(state.direct_escapes, 1)
        self.assertEqual(state.direct_max_speed_px_s, 29.0)
        self.assertEqual(state.predict_max_speed_px_s, INITIAL_SPEED_MAX_PX_S)
        self.assertEqual(state.last_rejected_speed_px_s, 35.0)
        direct_floor = state.direct_max_speed_px_s
        for _ in range(6):
            state.tighten(35.0, 0.0, band="direct", lead_enabled=True)
        self.assertEqual(state.direct_max_speed_px_s, MIN_SPEED_RANGE_PX_S)
        self.assertLessEqual(state.direct_max_speed_px_s, direct_floor)
        self.assertEqual(state.predict_max_speed_px_s, INITIAL_SPEED_MAX_PX_S)

        predict = MovingSpeedRange()
        self.assertTrue(predict.tighten(80.0, 0.0, band="predict"))
        self.assertEqual(predict.direct_max_speed_px_s, INITIAL_DIRECT_SPEED_MAX_PX_S)
        self.assertEqual(predict.predict_max_speed_px_s, 74.0)
        self.assertEqual(predict.predict_escapes, 1)
        for _ in range(20):
            predict.tighten(200.0, 0.0, band="predict")
        self.assertEqual(predict.predict_max_speed_px_s, predict.direct_max_speed_px_s)
        self.assertGreaterEqual(
            predict.predict_max_speed_px_s, predict.direct_max_speed_px_s
        )

    def test_invalid_or_follow_samples_do_not_change_the_tiers(self) -> None:
        state = MovingSpeedRange()
        self.assertFalse(state.tighten(float("nan"), 0.0, band="predict"))
        self.assertFalse(state.tighten(100.0, 0.0, band="follow"))
        self.assertEqual(state.direct_escapes, 0)
        self.assertEqual(state.predict_escapes, 0)
        self.assertEqual(state.predict_max_speed_px_s, INITIAL_SPEED_MAX_PX_S)

    def test_state_round_trips_and_invalid_payloads_are_ignored(self) -> None:
        state = MovingSpeedRange(
            direct_max_speed_px_s=34.0, predict_max_speed_px_s=82.0
        )
        state.record_solid(30.0, 0.0)
        state.record_solid(70.0, 0.0)
        state.tighten(70.0, 0.0, band="predict")
        self.assertEqual(MovingSpeedRange.from_dict(state.to_dict()), state)
        self.assertIsNone(MovingSpeedRange.from_dict({"version": 99}))
        self.assertIsNone(
            MovingSpeedRange.from_dict(
                {
                    "version": 1,
                    "direct_max_speed_px_s": 90.0,
                    "predict_max_speed_px_s": 80.0,
                }
            )
        )

    def test_store_saves_and_loads_both_tiers_per_view(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            pond_store = MovingSpeedStore("pond", (1280, 720), sector="left", path=path / "speed-pond-1280x720-left.json")
            pond_store.load()
            state = MovingSpeedRange(direct_max_speed_px_s=34.0, predict_max_speed_px_s=82.0)
            state.record_solid(30.0, 0.0)
            state.record_solid(70.0, 0.0)
            self.assertTrue(pond_store.save(state))
            loaded = MovingSpeedStore("pond", (1280, 720), sector="left", path=path / "speed-pond-1280x720-left.json").load()
            self.assertEqual(loaded, state)
            self.assertNotEqual(pond_store.path.name, "speed-pond-1280x720-right.json")
            other = MovingSpeedStore("coastal", (1280, 720), path=path / "speed-coastal-1280x720.json")
            self.assertIsNone(other.load())
            pond_store.path.write_text("{}", encoding="utf-8")
            self.assertIsNone(pond_store.load())


class AdaptiveSteeringTests(unittest.TestCase):
    class _Servo:
        _last_route_detoured = False

        def __init__(self) -> None:
            self.calls: list[tuple[float, float, float, bool]] = []

        def approach_move(
            self,
            _ret: cv_mod.CastReticle,
            x: float,
            y: float,
            dist: float,
            *,
            direct: bool = False,
            center: bool = False,
        ) -> tuple[int, int]:
            self.calls.append((x, y, dist, direct))
            return (3, -1)

        def probe_move(
            self, _ret: cv_mod.CastReticle, _phase: cv_mod._MicroProbing
        ) -> tuple[int, int]:
            raise AssertionError("adaptive lead must not start the legacy six-way micro-probe")

    def _target(self) -> cv_mod._TrackedFish:
        fish = cv_mod.FishShadow(
            500.0, 320.0, 300, 40.0, (480, 300, 40, 40), 80.0, False, "ai_fish"
        )
        return cv_mod._TrackedFish.from_live(fish, 0.0)

    def _runtime(self) -> SimpleNamespace:
        return SimpleNamespace(log=lambda *a, **kw: None)

    def test_adaptive_lead_replaces_legacy_velocity_lead_and_suppresses_micro_probe(self) -> None:
        servo = self._Servo()
        target = self._target()
        ret = cv_mod.CastReticle("miss", 500, 320, 0.9, 0.4, 8, 50)
        evidence = cv_mod._AimEvidence(last_frame=np.zeros((720, 1280, 3), dtype=np.uint8))

        result = cv_mod._compute_steering_step(
            cv_mod._ApproachTarget(target=target),
            ret,
            servo,  # type: ignore[arg-type]
            predictive_lead=True,
            evidence=evidence,
            runtime=self._runtime(),  # type: ignore[arg-type]
            adaptive_lead=(10.0, 0.0),
            suppress_micro_probe=True,
        )
        self.assertIsInstance(result, cv_mod._SteeringMove)
        assert isinstance(result, cv_mod._SteeringMove)
        self.assertEqual(result.move, (3, -1))
        self.assertIsInstance(result.phase, cv_mod._ApproachTarget)
        self.assertEqual(servo.calls, [(510.0, 320.0, 10.0, False)])

    def test_adaptive_lead_exits_an_existing_micro_probe(self) -> None:
        servo = self._Servo()
        target = self._target()
        ret = cv_mod.CastReticle("miss", 505, 320, 0.9, 0.4, 8, 50)
        evidence = cv_mod._AimEvidence(last_frame=np.zeros((720, 1280, 3), dtype=np.uint8))
        probing = cv_mod._MicroProbing(target=target, anchor=(500.0, 320.0), scale=1.0, step=3)

        result = cv_mod._compute_steering_step(
            probing,
            ret,
            servo,  # type: ignore[arg-type]
            predictive_lead=False,
            evidence=evidence,
            runtime=self._runtime(),  # type: ignore[arg-type]
            adaptive_lead=(10.0, 0.0),
            suppress_micro_probe=True,
        )
        self.assertIsInstance(result, cv_mod._SteeringMove)
        assert isinstance(result, cv_mod._SteeringMove)
        self.assertIsInstance(result.phase, cv_mod._ApproachTarget)
        self.assertEqual(servo.calls, [(510.0, 320.0, 5.0, False)])


class AdaptiveVerifiedHitTests(unittest.TestCase):
    class _Servo:
        gain_x = 4.0
        gain_y = 4.0

        def __init__(self) -> None:
            self.send_calls: list[tuple[int, int]] = []

        def send_single(
            self,
            _controller: object,
            _ret: cv_mod.CastReticle,
            dx: int,
            dy: int,
            **_kwargs: object,
        ) -> None:
            self.send_calls.append((dx, dy))

    def _confirm(self, *, skip_center_nudge: bool) -> tuple[object, _Servo]:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        fish = cv_mod.FishShadow(
            130.0, 100.0, 300, 40.0, (110, 80, 40, 40), 80.0, False, "ai_fish"
        )
        ret = cv_mod.CastReticle("hit", 100, 100, 0.95, 0.99, 0, 200)
        current = cv_mod._TrackedFish.from_live(fish, 0.0)
        runtime = SimpleNamespace(
            controller=object(),
            capture=lambda: frame,
            stopped=False,
            log=lambda *a, **kw: None,
        )
        servo = self._Servo()
        evidence = cv_mod._AimEvidence(last_frame=frame)
        result = cv_mod._confirm_verified_hit(
            ret=ret,
            phase=cv_mod._ApproachTarget(target=current),
            now_t=10.0,
            aim_deadline=20.0,
            center_nudges_done=0,
            quality_policy="all",
            runtime=runtime,  # type: ignore[arg-type]
            servo=servo,  # type: ignore[arg-type]
            evidence=evidence,
            detect_reticle=lambda _frame, _hint: ret,
            scan_fish=lambda _frame, _hint, _first: [fish],
            abort_check=None,
            move_fn=lambda *a, **kw: None,
            monotonic_fn=lambda: 10.0,
            skip_center_nudge=skip_center_nudge,
        )
        return result, servo

    def test_moving_prediction_skips_the_centroid_nudge_and_releases_on_solid(self) -> None:
        result, servo = self._confirm(skip_center_nudge=True)
        self.assertIsInstance(result, cv_mod._ExitHitLocked)
        self.assertEqual(servo.send_calls, [])

    def test_legacy_off_center_lock_can_still_use_one_center_nudge(self) -> None:
        result, servo = self._confirm(skip_center_nudge=False)
        self.assertIsInstance(result, cv_mod._RecheckContinue)
        assert isinstance(result, cv_mod._RecheckContinue)
        self.assertTrue(result.center_nudge_used)
        self.assertEqual(len(servo.send_calls), 1)


class MovingSpeedGateCoreTests(unittest.TestCase):
    def _run(
        self,
        *,
        vx: float = 80.0,
        adaptive_predict: bool = True,
        ret_state: str = "hit",
        tracker: cv_mod.CoastalAdaptiveTracker | None = None,
        confirm_effect=None,
        refresh_speeds: list[float] | None = None,
        steering_effect=None,
    ):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        fish = cv_mod.FishShadow(
            500.0, 300.0, 300, 80.0, (460, 260, 80, 80), 400.0, False, "ai_fish"
        )
        moving = replace(
            cv_mod._TrackedFish.from_live(fish, 0.0),
            vx=vx,
            vy=0.0,
            vel_samples=2,
        )
        ret = cv_mod.CastReticle(ret_state, 510, 300, 0.96, 0.96, 0, 180)
        clock = [0.0]
        logs: list[str] = []

        def sleep(seconds: float) -> None:
            clock[0] += max(0.0, float(seconds))

        runtime = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=sleep,
            find_text=lambda *a, **kw: None,
            log=lambda message, **kw: logs.append(str(message)),
        )
        adapter = SimpleNamespace(release=lambda: None, check=lambda: None)
        coastal = SimpleNamespace(detect_cast_reticle=lambda _frame, **_kw: ret)
        fishing = SimpleNamespace(tool_tab_ready=False, rod_action_ready=False)
        active_tracker = tracker or cv_mod.CoastalAdaptiveTracker()
        active_tracker.moving_speed_range = MovingSpeedRange()
        confirm_calls: list[tuple[object, cv_mod.CastReticle]] = []
        refresh_calls: list[float] = []
        steering_calls: list[dict[str, object]] = []
        speeds = list(refresh_speeds or [])

        def confirm(*, ret: cv_mod.CastReticle, phase: cv_mod._ApproachTarget, **kwargs: object):
            confirm_calls.append((phase, ret))
            if confirm_effect is not None:
                return confirm_effect(len(confirm_calls), phase, ret, kwargs)
            return cv_mod._ExitHitLocked(ret=ret, aim_frame=frame, target=phase.target)

        def refresh(phase, _ret, _fishes, now_t, **_kwargs):
            refresh_calls.append(now_t)
            speed = speeds[min(len(refresh_calls) - 1, len(speeds) - 1)] if speeds else vx
            return cv_mod._ApproachTarget(
                target=replace(moving, vx=speed, vy=0.0, vel_samples=2)
            )

        def steering(phase, ret, _servo, **kwargs):
            steering_calls.append({"phase": phase, "ret": ret, **kwargs})
            if steering_effect is not None:
                return steering_effect(phase, ret, kwargs)
            return cv_mod._SteeringMove(phase=phase, move=None, direct=False)

        with (
            patch.object(entry_mod._TrackedFish, "from_initial", return_value=moving),
            patch.object(entry_mod, "_confirm_verified_hit", side_effect=confirm),
            patch.object(entry_mod, "_refresh_phase_from_scan", side_effect=refresh),
            patch.object(entry_mod, "_compute_steering_step", side_effect=steering),
            patch.object(entry_mod._CastAimReticleServo, "calibrate"),
            patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
            patch.object(fv_mod, "set_left_hold", return_value=True),
            patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: clock[0]),
        ):
            result = entry_mod._aim_and_cast_reticle_v2_core(
                runtime,  # type: ignore[arg-type]
                adapter,  # type: ignore[arg-type]
                coastal,  # type: ignore[arg-type]
                fishing,  # type: ignore[arg-type]
                mode="strict",
                initial_target=fish,
                ocean_side="left",
                timeout_s=2.0,
                verify_fish_before_release=True,
                predictive_lead=True,
                tracker=active_tracker,
                adaptive_predict=adaptive_predict,
            )
        return result, active_tracker, confirm_calls, refresh_calls, steering_calls, logs, clock[0]

    def test_direct_band_releases_without_lead_and_records_a_direct_attempt(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        result, tracker, confirm, refresh, steering, logs, _elapsed = self._run(
            vx=30.0, tracker=tracker
        )
        self.assertEqual(getattr(result, "status", None), "hit_cast")
        self.assertEqual(len(confirm), 1)
        self.assertEqual(refresh, [])
        self.assertEqual(steering, [])
        self.assertEqual(tracker.moving_speed_range.direct_accepted, 1)
        self.assertEqual(tracker.moving_speed_range.predict_accepted, 0)
        self.assertAlmostEqual(tracker.moving_speed_range.last_direct_speed_px_s or 0.0, 30.0)
        self.assertIsNotNone(tracker._last_release_attempt)  # noqa: SLF001
        self.assertTrue(any("直接抛竿档，不使用提前量" in message for message in logs))

    def test_prediction_band_applies_the_learned_lead_only_when_the_switch_is_on(self) -> None:
        def steering_effect(phase, ret, _kwargs):
            return cv_mod._ExitHitLocked(
                ret=ret,
                aim_frame=np.zeros((720, 1280, 3), dtype=np.uint8),
                target=phase.target,
            )

        tracker = cv_mod.CoastalAdaptiveTracker()
        _result, tracker, confirm, refresh, steering, _logs, _elapsed = self._run(
            vx=80.0,
            adaptive_predict=True,
            ret_state="miss",
            refresh_speeds=[80.0],
            steering_effect=steering_effect,
            tracker=tracker,
        )
        self.assertEqual(confirm, [])
        self.assertEqual(len(refresh), 1)
        self.assertEqual(len(steering), 1)
        lead = steering[0]["adaptive_lead"]
        self.assertIsInstance(lead, tuple)
        assert isinstance(lead, tuple)
        self.assertAlmostEqual(
            float(lead[0]), 80.0 * tracker.moving_speed_range.lead_s
        )
        self.assertEqual(float(lead[1]), 0.0)
        self.assertTrue(steering[0]["suppress_micro_probe"])
        self.assertEqual(tracker.moving_speed_range.direct_accepted, 0)
        self.assertEqual(tracker.moving_speed_range.predict_accepted, 0)

        tracker_off = cv_mod.CoastalAdaptiveTracker()
        _result, tracker_off, confirm_off, _refresh_off, steering_off, _logs_off, _elapsed_off = self._run(
            vx=80.0,
            adaptive_predict=False,
            ret_state="miss",
            refresh_speeds=[80.0],
            steering_effect=steering_effect,
            tracker=tracker_off,
        )
        self.assertEqual(confirm_off, [])
        self.assertEqual(len(steering_off), 1)
        self.assertEqual(steering_off[0]["adaptive_lead"], (0.0, 0.0))
        self.assertTrue(steering_off[0]["suppress_micro_probe"])
        self.assertEqual(tracker_off.moving_speed_range.predict_accepted, 0)

    def test_too_fast_shadow_is_followed_while_keeping_solid_then_rechecked_after_it_slows(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        result, tracker, confirm, refresh, steering, logs, _elapsed = self._run(
            vx=150.0,
            tracker=tracker,
            ret_state="hit",
            refresh_speeds=[180.0, 80.0],
        )
        self.assertEqual(getattr(result, "status", None), "hit_cast")
        self.assertEqual(len(refresh), 2)
        self.assertEqual(len(confirm), 1)
        self.assertEqual(len(steering), 1)
        self.assertEqual(steering[0]["adaptive_lead"], (0.0, 0.0))
        self.assertTrue(steering[0]["suppress_micro_probe"])
        fast_phase = steering[0]["phase"]
        self.assertIsInstance(fast_phase, cv_mod._ApproachTarget)
        assert isinstance(fast_phase, cv_mod._ApproachTarget)
        self.assertAlmostEqual(fast_phase.target.vx, 180.0)
        self.assertEqual(tracker.moving_speed_range.predict_accepted, 1)
        self.assertAlmostEqual(tracker.moving_speed_range.last_predict_speed_px_s or 0.0, 80.0)
        self.assertTrue(any("超过当前可预判上限" in message for message in logs))
        self.assertTrue(any("保持实线锁定并跟随鱼影" in message for message in logs))
        self.assertTrue(any("鱼影已减速到可放行范围" in message for message in logs))

    def test_unmeasurable_fast_frame_stays_in_follow_mode_without_micro_probe(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        result, tracker, confirm, refresh, steering, logs, _elapsed = self._run(
            vx=300.0,
            tracker=tracker,
            refresh_speeds=[float("nan"), 90.0],
        )
        self.assertEqual(getattr(result, "status", None), "hit_cast")
        self.assertEqual(len(refresh), 2)
        self.assertEqual(len(confirm), 1)
        self.assertEqual(len(steering), 1)
        self.assertEqual(steering[0]["adaptive_lead"], (0.0, 0.0))
        self.assertTrue(steering[0]["suppress_micro_probe"])
        unmeasured_phase = steering[0]["phase"]
        self.assertIsInstance(unmeasured_phase, cv_mod._ApproachTarget)
        assert isinstance(unmeasured_phase, cv_mod._ApproachTarget)
        self.assertFalse(np.isfinite(unmeasured_phase.target.vx))
        self.assertEqual(tracker.moving_speed_range.predict_accepted, 1)
        self.assertTrue(any("暂时测不到它的完整速度" in message for message in logs))

    def test_failed_prediction_recheck_tightens_predict_ceiling_and_waits_for_a_new_slower_sample(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()

        def confirm_effect(call: int, phase, ret, kwargs):
            if call == 1:
                cleared = replace(phase.target, vx=0.0, vy=0.0, vel_samples=0)
                return cv_mod._RecheckContinue(
                    phase=cv_mod._ApproachTarget(target=cleared),
                    ret=ret,
                    now_t=float(kwargs["now_t"]),
                    sleep_s=None,
                    center_nudge_used=False,
                )
            return cv_mod._ExitHitLocked(
                ret=ret,
                aim_frame=np.zeros((720, 1280, 3), dtype=np.uint8),
                target=phase.target,
            )

        result, tracker, confirm, refresh, steering, logs, _elapsed = self._run(
            vx=80.0,
            tracker=tracker,
            confirm_effect=confirm_effect,
            refresh_speeds=[70.0],
        )
        self.assertEqual(getattr(result, "status", None), "hit_cast")
        self.assertEqual(len(confirm), 2)
        self.assertEqual(len(refresh), 1)
        self.assertEqual(len(steering), 1)
        self.assertEqual(
            tracker.moving_speed_range.direct_max_speed_px_s,
            INITIAL_DIRECT_SPEED_MAX_PX_S,
        )
        self.assertEqual(tracker.moving_speed_range.predict_max_speed_px_s, 74.0)
        self.assertEqual(tracker.moving_speed_range.predict_escapes, 1)
        self.assertEqual(tracker.moving_speed_range.predict_accepted, 1)
        self.assertAlmostEqual(tracker.moving_speed_range.last_predict_speed_px_s or 0.0, 70.0)
        carried = steering[0]["phase"]
        assert isinstance(carried, cv_mod._ApproachTarget)
        self.assertAlmostEqual(carried.target.vx, 80.0)
        self.assertEqual(carried.target.vel_samples, 2)
        self.assertEqual(steering[0]["adaptive_lead"], (0.0, 0.0))
        self.assertTrue(steering[0]["suppress_micro_probe"])
        self.assertTrue(any("对应速度档收紧" in message for message in logs))

    def test_failed_direct_recheck_tightens_only_direct_then_uses_prediction_if_still_in_the_faster_band(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()

        def confirm_effect(call: int, phase, ret, kwargs):
            if call == 1:
                cleared = replace(phase.target, vx=0.0, vy=0.0, vel_samples=0)
                return cv_mod._RecheckContinue(
                    phase=cv_mod._ApproachTarget(target=cleared),
                    ret=ret,
                    now_t=float(kwargs["now_t"]),
                    sleep_s=None,
                    center_nudge_used=False,
                )
            return cv_mod._ExitHitLocked(
                ret=ret,
                aim_frame=np.zeros((720, 1280, 3), dtype=np.uint8),
                target=phase.target,
            )

        result, tracker, confirm, refresh, steering, _logs, _elapsed = self._run(
            vx=35.0,
            tracker=tracker,
            confirm_effect=confirm_effect,
        )
        self.assertEqual(getattr(result, "status", None), "hit_cast")
        self.assertEqual(len(confirm), 2)
        self.assertEqual(refresh, [])
        self.assertEqual(len(steering), 1)
        self.assertEqual(tracker.moving_speed_range.direct_max_speed_px_s, 29.0)
        self.assertEqual(
            tracker.moving_speed_range.predict_max_speed_px_s, INITIAL_SPEED_MAX_PX_S
        )
        self.assertEqual(tracker.moving_speed_range.direct_escapes, 1)
        self.assertEqual(tracker.moving_speed_range.direct_accepted, 0)
        self.assertEqual(tracker.moving_speed_range.predict_accepted, 1)
        lead = steering[0]["adaptive_lead"]
        self.assertIsInstance(lead, tuple)
        assert isinstance(lead, tuple)
        self.assertGreater(float(lead[0]), 0.0)

    def test_tracker_two_tier_learning_survives_reload_and_failed_attempt_is_cleared(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "speed-pond-1280x720-left.json"
            store = MovingSpeedStore(
                "pond", (1280, 720), sector="left", path=path
            )
            tracker = cv_mod.CoastalAdaptiveTracker()
            self.assertTrue(tracker.attach_moving_speed_store(store))
            tracker.moving_speed_range = MovingSpeedRange()
            tracker.note_release_attempt(35.0, 0.0, "direct")
            self.assertEqual(tracker.confirm_cast_caught(), tracker.moving_speed_range.direct_max_speed_px_s)
            tracker.note_release_attempt(35.0, 0.0, "direct")
            self.assertEqual(tracker.confirm_cast_caught(), 42.0)
            self.assertEqual(tracker.moving_speed_range.direct_max_speed_px_s, 42.0)

            tracker.note_release_attempt(80.0, 0.0, "predict")
            before = tracker.confirm_cast_miss()
            self.assertIsNotNone(before)
            assert before is not None
            self.assertTrue(before[2])
            self.assertEqual(tracker.moving_speed_range.predict_max_speed_px_s, 74.0)
            self.assertIsNone(tracker.confirm_cast_miss())

            loaded = MovingSpeedStore(
                "pond", (1280, 720), sector="left", path=path
            ).load()
            assert loaded is not None
            self.assertEqual(loaded.direct_max_speed_px_s, 42.0)
            self.assertEqual(loaded.predict_max_speed_px_s, 74.0)
            self.assertEqual(loaded.direct_accepted, 0)
            self.assertEqual(loaded.direct_escapes, 0)
            self.assertEqual(loaded.predict_escapes, 1)


if __name__ == "__main__":
    unittest.main()
