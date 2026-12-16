from __future__ import annotations

import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

import numpy as np

from maapetit.agent.action import cast_aim_mapping as action_mod
from maapetit.agent.action import clear_cast_aim_cache as clear_cache_mod
from maapetit.agent import bobber_reticle_motion as bobber_mod
from maapetit.agent import cast_aim_mapping_diagnostic as diagnostic_mod
from maapetit.agent import cast_aim_entry as entry_mod
from maapetit.agent import coastal_vision as cv_mod
from maapetit.agent import fishing_vision as fv_mod
from maapetit.agent.cast_aim_calibration import CastAimGainStore
from maapetit.agent.cast_aim_local_gain import CastAimLocalGainTable, LocalGainPoint
from maapetit.paths import app_root


class CastAimGainStoreTests(TestCase):
    def test_new_cache_roundtrip_and_validation(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "coastal.json"
            store = CastAimGainStore("coastal", (1280, 720), path=path)
            self.assertIsNone(store.load())
            self.assertTrue(store.save((4.2, 4.4)))
            self.assertEqual(store.load(), (4.2, 4.4))
            self.assertEqual(store.load_seed().source, "cast_aim_v2")  # type: ignore[union-attr]
            state = store.load_state()
            self.assertTrue(state.needs_local)  # type: ignore[union-attr]
            self.assertTrue(store.save((4.2, 4.4), needs_local=False))
            self.assertFalse(store.load_state().needs_local)  # type: ignore[union-attr]
            self.assertTrue(store.save((5.0, 4.4), observed=(True, False)))
            state = store.load_state()
            self.assertIsNotNone(state)
            self.assertEqual((state.x, state.y, state.observed_x, state.observed_y), (5.0, 4.4, True, True))  # type: ignore[union-attr]
            path.write_text("{broken", encoding="utf-8")
            self.assertIsNone(store.load())
            self.assertIsNone(store._saved)

    def test_unloaded_store_merges_existing_axes(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "coastal.json"
            first = CastAimGainStore("coastal", (1280, 720), path=path)
            self.assertTrue(first.save((4.2, 4.4)))
            second = CastAimGainStore("coastal", (1280, 720), path=path)
            self.assertTrue(second.save((5.0, 5.5), observed=(True, False)))
            state = second.load_state()
            self.assertIsNotNone(state)
            self.assertEqual(
                (state.x, state.y, state.observed_x, state.observed_y),
                (5.0, 4.4, True, True),
            )

    def test_unreadable_existing_cache_is_not_clobbered_by_partial_save(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "coastal.json"
            path.write_text("{broken", encoding="utf-8")
            store = CastAimGainStore("coastal", (1280, 720), path=path)
            self.assertFalse(store.save((5.0, 5.5), observed=(True, False)))
            self.assertEqual(path.read_text(encoding="utf-8"), "{broken")

    def test_legacy_cache_is_read_only_seed(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "coastal.json"
            store = CastAimGainStore("coastal", (1280, 720), path=path)
            legacy = SimpleNamespace(
                load=lambda: (4.0, 4.5),
            )
            with patch(
                "maapetit.agent.cast_aim_calibration.FlickCalibration",
                return_value=legacy,
            ):
                seed = store.load_seed()
            self.assertIsNotNone(seed)
            self.assertEqual((seed.x, seed.y, seed.source), (4.0, 4.5, "legacy_flick_readonly"))  # type: ignore[union-attr]
            self.assertFalse(path.exists())


class CastAimLocalGainTests(TestCase):
    def test_local_table_roundtrip_and_query(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "local-coastal.json"
            table = CastAimLocalGainTable("coastal", (1280, 720), path=path)
            points = (
                LocalGainPoint(400, 320, 4.0, 4.5, 0.9, 8),
                LocalGainPoint(620, 320, 4.2, 4.6, 0.8, 7),
            )
            self.assertTrue(table.save(points))
            self.assertTrue(table.load())
            loaded = table.query(620, 320)
            self.assertIsNotNone(loaded)
            self.assertAlmostEqual(loaded[0], 4.2, delta=0.02)  # type: ignore[index]
            self.assertAlmostEqual(loaded[1], 4.6, delta=0.02)  # type: ignore[index]
            self.assertIsNone(table.query(1200, 700))

    def test_local_table_accepts_high_dpi_gain(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "local.json"
            table = CastAimLocalGainTable("coastal", (1280, 720), path=path)
            self.assertTrue(
                table.save(
                    (
                        LocalGainPoint(500, 400, 20.0, 25.0),
                        LocalGainPoint(700, 400, 22.0, 28.0),
                    )
                )
            )
            self.assertTrue(table.load())

    def test_independent_tracker_accepts_high_dpi_gain(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(20.0, 25.0, max_gain=40.0)
        self.assertEqual(tracker.reticle_gain, (20.0, 25.0))

    def test_local_table_requires_minimum_coverage(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "local.json"
            table = CastAimLocalGainTable("coastal", (1280, 720), path=path)
            self.assertFalse(table.save((LocalGainPoint(640, 420, 4.0, 4.0),)))
            self.assertFalse(table.load())

    def test_new_servo_approach_matches_legacy_without_local_gain(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(4.0, 4.5)
        new_servo = entry_mod._CastAimReticleServo(tracker, 0.9)
        legacy_servo = cv_mod._ReticleServo(tracker, 0.9)
        ret = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        for aim_x, aim_y, dist in ((700, 340, 200), (600, 340, 100), (530, 340, 30)):
            with self.subTest(aim_x=aim_x):
                self.assertEqual(
                    new_servo.approach_move(ret, aim_x, aim_y, dist),
                    legacy_servo.approach_move(ret, aim_x, aim_y, dist),
                )

    def test_new_servo_uses_local_only_for_small_corrections(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = entry_mod._CastAimReticleServo(
            tracker,
            1.0,
            local_gain=lambda _x, _y: (5.0, 5.0),
        )
        ret = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        local_delta = servo.approach_move(ret, 600, 340, 100)
        local_used = servo._used_local
        direct_delta = servo.approach_move(ret, 600, 340, 100, direct=True)
        self.assertTrue(local_used)
        self.assertGreater(abs(local_delta[0]), abs(direct_delta[0]))
        self.assertFalse(servo._used_local)

    def test_clamp_detection_uses_expected_travel_for_high_gain(self) -> None:
        high_tracker = cv_mod.CoastalAdaptiveTracker()
        high_tracker.record_reticle_gain(20.0, 20.0, max_gain=40.0)
        high_servo = entry_mod._CastAimReticleServo(high_tracker, 1.0)
        before = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        after = cv_mod.CastReticle("miss", 504, 340, 0.9, 0.4, 8, 50)
        high_servo._history.record(before, (90, 0))
        self.assertFalse(high_servo.is_clamped(after))

        low_tracker = cv_mod.CoastalAdaptiveTracker()
        low_tracker.record_reticle_gain(4.0, 4.0)
        low_servo = entry_mod._CastAimReticleServo(low_tracker, 1.0)
        low_servo._history.record(before, (90, 0))
        self.assertTrue(low_servo.is_clamped(after))

    def test_direct_fraction_cap_limits_first_move(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(4.0, 4.0)
        servo = entry_mod._CastAimReticleServo(
            tracker,
            1.0,
            direct_fraction_cap=0.80,
        )
        ret = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        delta = servo.approach_move(ret, 1000, 340, 500, direct=True)
        self.assertEqual(delta, (1600, 0))

    def test_local_and_global_y_use_vertical_scale_once(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_reticle_gain(4.0, 4.5)
        global_servo = entry_mod._CastAimReticleServo(tracker, 0.9)
        self.assertAlmostEqual(global_servo.gain_y, 5.0)
        local_servo = entry_mod._CastAimReticleServo(
            tracker, 0.9, local_gain=lambda _x, _y: (5.0, 5.0),
        )
        ret = cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
        delta = local_servo.approach_move(ret, 600, 380, 116.6)
        self.assertEqual(delta[1], 151)


class MappingDiagnosticTests(TestCase):
    def test_model_analysis_and_local_points(self) -> None:
        samples = [
            diagnostic_mod.MappingSample(500, 300, 80, 0, 20, 0, 4.0, None),
            diagnostic_mod.MappingSample(500, 300, 0, 80, 0, 20, None, 4.0),
            diagnostic_mod.MappingSample(800, 300, 80, 0, 13.333, 0, 6.0, None),
            diagnostic_mod.MappingSample(800, 300, 0, 80, 0, 13.333, None, 6.0),
        ]
        gx, gy, needs_local = diagnostic_mod.analyze_samples(samples)
        self.assertIsNotNone(gx)
        self.assertIsNotNone(gy)
        self.assertTrue(needs_local)
        points = diagnostic_mod.build_local_points(samples)
        self.assertEqual(len(points), 2)
        self.assertAlmostEqual(points[0].mouse_per_screen_px_x, 4.0)
        self.assertAlmostEqual(points[1].mouse_per_screen_px_x, 6.0)

    def test_analysis_ignores_out_of_range_gain_samples(self) -> None:
        samples = [
            diagnostic_mod.MappingSample(500, 300, 80, 0, 20, 0, 0.2, 50.0),
            diagnostic_mod.MappingSample(500, 300, 80, 0, 20, 0, 4.0, 4.0),
            diagnostic_mod.MappingSample(800, 300, 80, 0, 20, 0, 6.0, 6.0),
        ]
        gx, gy, _needs_local = diagnostic_mod.analyze_samples(samples)
        self.assertEqual(gx, 5.0)
        self.assertEqual(gy, 5.0)

    def test_analysis_accepts_high_dpi_gain_samples(self) -> None:
        samples = [
            diagnostic_mod.MappingSample(500, 300, 80, 0, 4, 0, 20.0, 20.0),
            diagnostic_mod.MappingSample(800, 300, 80, 0, 4, 0, 20.0, 20.0),
        ]
        gx, gy, _needs_local = diagnostic_mod.analyze_samples(samples)
        self.assertEqual(gx, 20.0)
        self.assertEqual(gy, 20.0)

    def test_gain_cache_accepts_high_dpi_gain(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "coastal.json"
            store = CastAimGainStore("coastal", (1280, 720), path=path)
            self.assertTrue(store.save((20.0, 30.0)))
            self.assertEqual(store.load(), (20.0, 30.0))

    def test_diagnostic_result_collects_local_points_without_writing(self) -> None:
        samples = [
            diagnostic_mod.MappingSample(500, 300, 80, 0, 20, 0, 4.0, 4.0),
            diagnostic_mod.MappingSample(800, 300, 80, 0, 20, 0, 4.0, 4.0),
            diagnostic_mod.MappingSample(800, 300, 80, 0, 13.333, 0, 6.0, 6.0),
        ]
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "local-coastal.json"
            result = diagnostic_mod._result(samples, "coastal", (1280, 720), path, False, "")
            self.assertTrue(result.needs_local)
            self.assertEqual(len(result.points), 2)
            self.assertFalse(path.exists())

    def test_cancelled_diagnostic_does_not_write_local_table(self) -> None:
        samples = [
            diagnostic_mod.MappingSample(500, 300, 80, 0, 20, 0, 4.0, 4.0),
            diagnostic_mod.MappingSample(800, 300, 80, 0, 20, 0, 4.0, 4.0),
            diagnostic_mod.MappingSample(800, 300, 80, 0, 13.333, 0, 6.0, 6.0),
        ]
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "local-coastal.json"
            result = diagnostic_mod._result(samples, "coastal", (1280, 720), path, True, "cancelled")
            self.assertTrue(result.cancelled)
            self.assertFalse(path.exists())

    def test_y_gain_is_converted_to_pre_viewport_store_units(self) -> None:
        self.assertAlmostEqual(
            diagnostic_mod._store_gain_y(80, 25.0, 0.9), 2.88,
        )
        self.assertIsNone(diagnostic_mod._store_gain_y(0, 25.0, 0.9))

    def test_local_table_rejects_out_of_bounds_points(self) -> None:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "local.json"
            table = CastAimLocalGainTable("coastal", (1280, 720), path=path)
            self.assertFalse(
                table.save(
                    (
                        LocalGainPoint(500, 400, 4.0, 4.0),
                        LocalGainPoint(1500, 400, 4.0, 4.0),
                    )
                )
            )
            path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "observer": "cast_reticle_v1",
                        "mode": "coastal",
                        "content_size": [1280, 720],
                        "points": [
                            {
                                "x": 1500,
                                "y": 400,
                                "mouse_per_screen_px_x": 4.0,
                                "mouse_per_screen_px_y": 4.0,
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            self.assertFalse(table.load())


    def test_auto_range_measures_boundaries_and_samples_inside(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x, y = 640.0, 300.0
        observer_calls: list[tuple[int, int] | None] = []

        def move(_controller, dx, dy, humanize=False):
            nonlocal x, y
            if abs(dx) > 8192 or abs(dy) > 300:
                return False
            x = max(400.0, min(880.0, x + dx / 3.2))
            y = max(180.0, min(380.0, y + dy / 3.2))
            return True

        def detect(*_args, **_kwargs):
            return cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50)

        class FakeObserverTracker:
            def __init__(self, detector, **kwargs) -> None:
                self.samples = ()

            def observe(self, frame, *, hint_xy=None):
                observer_calls.append(hint_xy)
                return None

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "BobberReticleMotionTracker", FakeObserverTracker),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                auto_range=True,
                step_px=80,
            )
        self.assertFalse(result.cancelled)
        self.assertEqual(result.range_anchor, (640.0, 300.0))
        self.assertEqual(
            {name: (round(px), round(py)) for name, px, py in result.range_endpoints},
            {
                "up": (640, 180),
                "up_right": (880, 180),
                "right": (880, 300),
                "left": (400, 300),
                "up_left": (400, 180),
            },
        )
        self.assertEqual(len(observer_calls), 12)
        self.assertTrue(all(hint is not None for hint in observer_calls))
        targets = {(round(s.target_x), round(s.target_y)) for s in result.samples}
        self.assertEqual(len(targets), 6)
        for expected in (
            (640, 300),
            (640, 234),
            (772, 234),
            (772, 300),
            (508, 300),
            (508, 234),
        ):
            self.assertTrue(
                any(
                    abs(sample_x - expected[0]) <= 6 and abs(sample_y - expected[1]) <= 6
                    for sample_x, sample_y in targets
                ),
                (expected, targets),
            )
        self.assertTrue(
            all(400 <= s.target_x <= 880 and 180 <= s.target_y <= 380 for s in result.samples)
        )

    def test_auto_range_gain_mismatch_cancels_instead_of_accepting_drifted_anchor(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x, y = 640.0, 300.0

        def move(_controller, dx, dy, humanize=False):
            nonlocal x, y
            # An inconsistent, much larger real response: the sweep reaches
            # the fake boundary, but the default navigation gain overshoots
            # and oscillates instead of returning to the anchor.
            x = max(400.0, min(880.0, x + dx / 0.2))
            y = max(180.0, min(380.0, y + dy / 0.2))
            return True

        class FakeObserverTracker:
            def __init__(self, detector, **kwargs) -> None:
                self.samples = ()

            def observe(self, frame, *, hint_xy=None):
                return None

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "BobberReticleMotionTracker", FakeObserverTracker),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(
                diagnostic_mod,
                "detect_runtime_reticle",
                side_effect=lambda *a, **kw: cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50),
            ),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: None),
                auto_range=True,
                step_px=80,
            )
        self.assertTrue(result.cancelled)
        self.assertEqual(result.reason, "range_return_not_converged")
        self.assertIsNone(result.range_anchor)
        self.assertEqual(result.samples, ())

    def test_auto_range_accepts_visible_boundary_when_top_hud_hides_reticle(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x, y = 640.0, 300.0

        def move(_controller, dx, dy, humanize=False):
            nonlocal x, y
            x = max(400.0, min(880.0, x + dx / 3.2))
            y = max(60.0, min(380.0, y + dy / 3.2))
            return True

        def detect(*_args, **_kwargs):
            if y < 90.0:
                return None
            return cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50)

        class FakeObserverTracker:
            def __init__(self, detector, **kwargs) -> None:
                self.samples = ()

            def observe(self, frame, *, hint_xy=None):
                return None

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "BobberReticleMotionTracker", FakeObserverTracker),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: None),
                auto_range=True,
                step_px=80,
            )
        self.assertFalse(result.cancelled, f"{result.reason} {result.range_endpoints}")
        self.assertTrue(result.samples)
        up = next(point for point in result.range_endpoints if point[0] == "up")
        self.assertLessEqual(up[2], 190.0)

    def test_auto_range_accepts_right_visible_edge_for_non_reference_content_sizes(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x, y = 640.0, 300.0

        def move(_controller, dx, dy, humanize=False):
            nonlocal x, y
            x = max(400.0, min(1245.0, x + dx * 145.0 / 300.0))
            y = max(180.0, min(380.0, y + dy * 145.0 / 300.0))
            return True

        def detect(*_args, **_kwargs):
            # Simulate the right HUD hiding the reticle after it reaches the
            # normalized-frame right edge.  content_size is intentionally the
            # original (pre-normalization) size.
            if y > 200.0 and x > 1240.0:
                return None
            return cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50)

        class FakeObserverTracker:
            def __init__(self, detector, **kwargs) -> None:
                self.samples = ()

            def observe(self, frame, *, hint_xy=None):
                return None

        for content_size in ((1920, 1080), (1920, 1200), (1280, 800)):
            with self.subTest(content_size=content_size):
                x, y = 640.0, 300.0

                class FakeRuntime:
                    def __init__(self) -> None:
                        self.stopped = False
                        self.controller = object()
                        self.capture_vertical_scale = 1.0
                        self.frame_viewport = None
                        self.sleep = lambda _seconds: None
                        self.log = lambda *a, **kw: None

                    def capture(self):
                        self.frame_viewport = SimpleNamespace(content_size=content_size)
                        return frame

                with (
                    patch.object(diagnostic_mod, "set_left_hold"),
                    patch.object(
                        diagnostic_mod,
                        "BobberReticleMotionTracker",
                        FakeObserverTracker,
                    ),
                    patch.object(diagnostic_mod, "relative_camera", side_effect=move),
                    patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
                    patch.object(diagnostic_mod, "_execute_cancel_pull"),
                ):
                    result = diagnostic_mod.run_input_mapping_diagnostic(
                        FakeRuntime(),
                        SimpleNamespace(release=lambda: None, check=lambda: None),
                        SimpleNamespace(detect_cast_reticle=lambda *a, **kw: None),
                        auto_range=True,
                        step_px=80,
                    )
                self.assertFalse(
                    result.cancelled,
                    f"{content_size}: {result.reason} {result.range_endpoints}",
                )
                right = next(
                    point for point in result.range_endpoints if point[0] == "right"
                )
                self.assertGreaterEqual(right[1], 1200.0)

    def test_auto_range_iteration_exhaustion_is_not_a_boundary(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x, y = 640.0, 300.0

        def move(_controller, dx, dy, humanize=False):
            nonlocal x, y
            # Extreme gain: 180 counts only moves 3.6 px, so even the extended
            # 40-iteration cap does not reach the 240 px lateral fan edge.
            x = max(400.0, min(880.0, x + dx / 50.0))
            y = max(-100000.0, min(380.0, y + dy / 50.0))
            return True

        class FakeObserverTracker:
            def __init__(self, detector, **kwargs) -> None:
                self.samples = ()

            def observe(self, frame, *, hint_xy=None):
                return None

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "BobberReticleMotionTracker", FakeObserverTracker),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(
                diagnostic_mod,
                "detect_runtime_reticle",
                side_effect=lambda *a, **kw: cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50),
            ),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: None),
                auto_range=True,
                step_px=80,
            )
        self.assertTrue(result.cancelled)
        self.assertEqual(result.reason, "range_boundary_not_found")
        self.assertIsNone(result.range_anchor)
        self.assertEqual(result.samples, ())

    def test_red_anchor_is_accepted_for_calibration(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x = 569.0
        moves: list[tuple[int, int]] = []

        def move(_controller, dx, dy, humanize=False):
            nonlocal x
            moves.append((dx, dy))
            x += dx / 3.2
            return True

        def detect(*_args, **_kwargs):
            state = "red" if x < 620.0 else "miss"
            return cv_mod.CastReticle(state, x, 300, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((640, 300),),
                ocean_side="right",
                step_px=20,
            )
        self.assertFalse(result.cancelled)
        self.assertTrue(moves)
        self.assertGreater(moves[0][0], 0)
        self.assertTrue(result.samples)

    def test_small_probe_retries_with_larger_step_for_high_gain(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x, y = 640.0, 300.0

        def move(_controller, dx, dy, humanize=False):
            nonlocal x, y
            x += dx / 40.0
            y += dy / 40.0
            return True

        def detect(*_args, **_kwargs):
            return cv_mod.CastReticle("miss", x, y, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((640, 300),),
                ocean_side="right",
                step_px=80,
            )
        self.assertFalse(result.cancelled)
        self.assertAlmostEqual(result.global_gain_x or 0.0, 40.0, places=3)
        self.assertAlmostEqual(result.global_gain_y or 0.0, 40.0, places=3)
        self.assertTrue(any(sample.sent_dx == 160 for sample in result.samples))

    def test_missing_initial_reticle_searches_toward_ocean(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x = 569.0
        moves: list[tuple[int, int]] = []

        def move(_controller, dx, dy, humanize=False):
            nonlocal x
            moves.append((dx, dy))
            x += dx / 3.2
            return True

        def detect(*_args, **_kwargs):
            if x < 620.0:
                return None
            return cv_mod.CastReticle("miss", x, 300, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((640, 300),),
                ocean_side="right",
                step_px=20,
            )
        self.assertFalse(result.cancelled)
        self.assertTrue(moves)
        self.assertGreater(moves[0][0], 0)
        self.assertTrue(result.samples)

    def test_pond_missing_initial_reticle_searches_for_visible_surface(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x = 600.0
        moves: list[tuple[int, int]] = []

        def move(_controller, dx, dy, humanize=False):
            nonlocal x
            moves.append((dx, dy))
            x += dx / 3.2
            return True

        def detect(*_args, **_kwargs):
            if x >= 400.0:
                return None
            return cv_mod.CastReticle("miss", x, 300, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((300, 300),),
                calibration_mode="pond",
                step_px=20,
            )
        self.assertFalse(result.cancelled, result.reason)
        self.assertTrue(moves)
        self.assertLess(moves[0][0], 0)
        self.assertTrue(result.samples)

    def test_recovery_search_recovers_from_camouflaged_reticle(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x = 500.0
        started = False

        def move(_controller, dx, dy, humanize=False):
            nonlocal x, started
            if dx > 0:
                started = True
            x += dx / 3.2
            return True

        def detect(*_args, **_kwargs):
            if started and x >= 400.0:
                return None
            return cv_mod.CastReticle("miss", x, 300, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((700, 300), (300, 300)),
                step_px=20,
            )
        self.assertFalse(result.cancelled, result.reason)
        self.assertTrue(result.samples)

    def test_local_points_drop_out_of_range_axes(self) -> None:
        samples = (
            diagnostic_mod.MappingSample(100, 100, 80, 0, 10.0, 0.0, 6.0, None),
            diagnostic_mod.MappingSample(100, 100, 0, 80, 0.0, 5.0, None, 60.0),
            diagnostic_mod.MappingSample(200, 200, 80, 0, 10.0, 0.0, 6.0, None),
            diagnostic_mod.MappingSample(200, 200, 0, 80, 0.0, 5.0, None, 2.0),
        )
        points = diagnostic_mod.build_local_points(samples)
        self.assertEqual([(p.x, p.y) for p in points], [(200.0, 200.0)])
        self.assertEqual((points[0].mouse_per_screen_px_y), 2.0)

    def test_transient_reticle_miss_is_retried(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x = 500.0
        missed_once = False

        def move(_controller, dx, dy, humanize=False):
            nonlocal x
            x += dx / 3.2
            return True

        def detect(*_args, **_kwargs):
            nonlocal missed_once
            if x > 550.0 and not missed_once:
                missed_once = True
                return None
            return cv_mod.CastReticle("miss", x, 300, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((640, 300),),
                step_px=20,
            )
        self.assertFalse(result.cancelled, result.reason)
        self.assertTrue(missed_once)
        self.assertTrue(result.samples)

    def test_undetectable_target_is_skipped_but_keeps_samples(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x = 500.0

        def move(_controller, dx, dy, humanize=False):
            nonlocal x
            x += dx / 3.2
            return True

        def detect(*_args, **_kwargs):
            if x > 700.0:
                return None
            return cv_mod.CastReticle("miss", x, 300, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((500, 300), (800, 300)),
                step_px=20,
            )
        self.assertFalse(result.cancelled)
        self.assertGreaterEqual(len(result.samples), 3)

    def test_recovery_input_failure_cancels_instead_of_partial_save(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x = 500.0

        def move(_controller, dx, dy, humanize=False):
            nonlocal x
            if dx < 0:
                return False
            x += dx / 3.2
            return True

        def detect(*_args, **_kwargs):
            if x > 550.0:
                return None
            return cv_mod.CastReticle("miss", x, 300, 0.9, 0.4, 8, 50)

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((640, 300),),
                step_px=20,
            )
        self.assertTrue(result.cancelled)
        self.assertEqual(result.reason, "input_lost")

    def test_stop_during_reticle_retry_cancels(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        x = 500.0
        stop_on_sleep = False

        class FakeRuntime:
            stopped = False
            controller = object()
            capture_vertical_scale = 1.0

            def capture(self):
                return frame

            def sleep(self, _seconds: float) -> None:
                if stop_on_sleep:
                    self.stopped = True

            def log(self, *args, **kwargs) -> None:
                pass

        rt = FakeRuntime()

        def move(_controller, dx, dy, humanize=False):
            nonlocal x, stop_on_sleep
            x += dx / 3.2
            if x > 550.0:
                stop_on_sleep = True
            return True

        def detect(*_args, **_kwargs):
            if x > 550.0:
                return None
            return cv_mod.CastReticle("miss", x, 300, 0.9, 0.4, 8, 50)

        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", side_effect=move),
            patch.object(diagnostic_mod, "detect_runtime_reticle", side_effect=detect),
            patch.object(diagnostic_mod, "_execute_cancel_pull") as cancel,
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: detect()),
                target_points=((640, 300),),
                step_px=20,
            )
        self.assertTrue(result.cancelled)
        self.assertEqual(result.reason, "stopped")
        cancel.assert_not_called()

    def test_focus_loss_cancels_and_skips_cancel_pull(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        checks = 0

        class FakeRuntime:
            stopped = False
            capture_vertical_scale = 1.0

            def capture(self):
                return frame

            def sleep(self, _seconds: float) -> None:
                pass

            def log(self, *args, **kwargs) -> None:
                pass

        def check() -> None:
            nonlocal checks
            checks += 1
            if checks >= 2:
                raise RuntimeError("focus lost")

        adapter = SimpleNamespace(
            release=lambda: None,
            check=check,
            buttons={0},
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold", return_value=True) as hold,
            patch.object(diagnostic_mod, "detect_runtime_reticle", return_value=None),
            patch.object(diagnostic_mod, "_execute_cancel_pull") as cancel,
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                FakeRuntime(),
                adapter,
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: None),
                target_points=((640, 300),),
            )
        self.assertTrue(result.cancelled)
        self.assertEqual(result.reason, "input_lost")
        cancel.assert_not_called()
        self.assertTrue(any(call.args[1] is False for call in hold.call_args_list))

    def test_unexpected_exception_releases_without_cancel_pull(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            stopped = False
            capture_vertical_scale = 1.0

            def capture(self):
                return frame

            def sleep(self, _seconds: float) -> None:
                pass

            def log(self, *args, **kwargs) -> None:
                pass

        adapter = SimpleNamespace(
            release=lambda: None,
            check=lambda: None,
            buttons={0},
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold", return_value=True) as hold,
            patch.object(
                diagnostic_mod,
                "detect_runtime_reticle",
                side_effect=RuntimeError("unexpected"),
            ),
            patch.object(diagnostic_mod, "_execute_cancel_pull") as cancel,
        ):
            with self.assertRaises(RuntimeError):
                diagnostic_mod.run_input_mapping_diagnostic(
                    FakeRuntime(),
                    adapter,
                    SimpleNamespace(detect_cast_reticle=lambda *a, **kw: None),
                    target_points=((640, 300),),
                )
        cancel.assert_not_called()
        self.assertTrue(any(call.args[1] is False for call in hold.call_args_list))

    def test_unconverged_target_samples_at_actual_reticle_position(self) -> None:
        ret = cv_mod.CastReticle("miss", 500, 300, 0.9, 0.4, 8, 50)
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with (
            patch.object(diagnostic_mod, "set_left_hold"),
            patch.object(diagnostic_mod, "relative_camera", return_value=True),
            patch.object(diagnostic_mod, "detect_runtime_reticle", return_value=ret),
            patch.object(diagnostic_mod, "_execute_cancel_pull"),
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: ret),
                target_points=((640, 420),),
                step_px=20,
            )
        self.assertFalse(result.cancelled)
        self.assertTrue(result.samples)
        self.assertTrue(all(s.target_x == 500 and s.target_y == 300 for s in result.samples))

    def test_diagnostic_uses_safe_cancel_and_releases_button(self) -> None:
        ret = cv_mod.CastReticle("miss", 640, 420, 0.9, 0.4, 8, 50)
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        adapter = SimpleNamespace(release=lambda: None, check=lambda: None)
        with (
            patch.object(diagnostic_mod, "set_left_hold") as hold,
            patch.object(diagnostic_mod, "relative_camera", return_value=True),
            patch.object(diagnostic_mod, "detect_runtime_reticle", return_value=ret),
            patch.object(diagnostic_mod, "_execute_cancel_pull") as cancel,
        ):
            result = diagnostic_mod.run_input_mapping_diagnostic(
                rt,
                adapter,
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: ret),
                target_points=((640, 420),),
                step_px=20,
            )
        self.assertFalse(result.cancelled)
        cancel.assert_called_once()
        self.assertEqual(hold.call_args_list[0].args[1], True)
        self.assertEqual(hold.call_args_list[-1].args[1], False)


class BobberReticleMotionTests(TestCase):
    def test_independent_detector_and_motion_tracker(self) -> None:
        import cv2

        template = cv2.imdecode(
            np.fromfile(str(app_root() / "resource" / "image" / "fishing" / "cast_bobber_miss.png"), dtype=np.uint8),
            cv2.IMREAD_GRAYSCALE,
        )
        self.assertIsNotNone(template)
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        frame[400:436, 600:630] = template[:, :, None]
        detector = bobber_mod.BobberReticleDetector()
        tracker = bobber_mod.BobberReticleMotionTracker(detector, time_fn=lambda: 1.0)
        first = tracker.observe(frame)
        self.assertIsNotNone(first)
        self.assertAlmostEqual(first.x, 615.0, delta=2.0)  # type: ignore[union-attr]
        self.assertAlmostEqual(first.y, 418.0, delta=2.0)  # type: ignore[union-attr]
        frame2 = np.zeros_like(frame)
        frame2[400:436, 625:655] = template[:, :, None]
        second = tracker.observe(frame2)
        self.assertIsNotNone(second)
        self.assertGreater(second.dx, 15.0)  # type: ignore[union-attr]
        self.assertEqual(len(tracker.samples), 2)

    def test_external_reticle_hint_is_forwarded_to_detector(self) -> None:
        calls: list[tuple[int, int] | None] = []

        class Detector:
            def detect(self, frame, *, hint_xy=None):
                calls.append(hint_xy)
                return bobber_mod.BobberReticleObservation(300.0, 200.0, 0.9, 1.0)

        tracker = bobber_mod.BobberReticleMotionTracker(
            Detector(), time_fn=lambda: 1.0,  # type: ignore[arg-type]
        )
        sample = tracker.observe(np.zeros((720, 1280, 3), dtype=np.uint8), hint_xy=(280, 190))
        self.assertIsNotNone(sample)
        self.assertEqual(calls, [(280, 190)])


class ClearCastAimCacheTests(TestCase):
    def test_clear_removes_global_and_local_but_leaves_legacy(self) -> None:
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            root = Path(tmp) / "config" / "cast_aim_v2"
            root.mkdir(parents=True)
            files = [
                root / "coastal-1280x720.json",
                root / "pond-1280x720.json",
                root / "local-coastal-1280x720.json",
                root / "local-pond-1280x720.json",
            ]
            for file in files:
                file.write_text("{}", encoding="utf-8")
            legacy_dir = Path(tmp) / "config" / "flick_calibration"
            legacy_dir.mkdir(parents=True)
            legacy = legacy_dir / "coastal-1280x720.json"
            legacy.write_text("{}", encoding="utf-8")

            removed, failed = clear_cache_mod.clear_cast_aim_cache_files()

            self.assertFalse(failed)
            self.assertEqual({path.name for path in removed}, {path.name for path in files})
            self.assertTrue(all(not path.exists() for path in files))
            self.assertTrue(legacy.exists())


class CastAimMappingActionTests(TestCase):
    def setUp(self) -> None:
        pitch = patch.object(action_mod, "pitch_to_top_down")
        self.addCleanup(pitch.stop)
        pitch.start()

    def test_calibration_locks_top_down_before_measuring(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        events: list[str] = []

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, *args, **kwargs) -> None:
                pass

        def pitch(*_args, **_kwargs) -> None:
            events.append("pitch")

        def diagnostic(*_args, **_kwargs):
            events.append("diagnostic")
            return diagnostic_mod._result(
                [],
                "coastal",
                (1280, 720),
                None,
                False,
                "",
            )

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(action_mod, "pitch_to_top_down", side_effect=pitch),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    side_effect=diagnostic,
                ),
            ):
                action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                )
        self.assertEqual(events, ["pitch", "diagnostic"])

    def test_failure_message_reports_valid_axis_counts(self) -> None:
        result = diagnostic_mod._result(
            [
                diagnostic_mod.MappingSample(500, 300, 80, 0, 20, 0, 4.0, None),
            ],
            "coastal",
            (1280, 720),
            None,
            False,
            "",
        )
        message = action_mod._calibration_failure_message(result, False)
        self.assertIn("有效样本 X=1，Y=0", message)

    def test_existing_cache_skips_calibration_and_seeds_tracker(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, *args, **kwargs) -> None:
                pass

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            self.assertTrue(store.save((4.2, 4.4)))
            tracker = cv_mod.CoastalAdaptiveTracker()
            with patch.object(action_mod, "run_input_mapping_diagnostic") as diagnostic:
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                    tracker=tracker,
                )
            self.assertTrue(run.skipped)
            self.assertTrue(run.succeeded)
            self.assertIsNone(run.result)
            diagnostic.assert_not_called()
            self.assertEqual(tracker.reticle_gain, (4.2, 4.4))

    def test_reset_reticle_gain_clears_overshoot_streak(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        tracker.record_flick_result(overshot=True)
        tracker.record_flick_result(overshot=True)
        self.assertTrue(tracker.flick_overran)
        tracker.reset_reticle_gain()
        self.assertFalse(tracker.flick_overran)
        self.assertTrue(tracker.allow_flick())

    def test_cache_ready_requires_both_axes(self) -> None:
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            self.assertTrue(store.save((5.0, 4.4), observed=(True, False)))
            self.assertFalse(action_mod.cast_aim_cache_ready("coastal", (1280, 720)))
            self.assertTrue(store.save((5.0, 4.4), observed=(True, True)))
            self.assertTrue(action_mod.cast_aim_cache_ready("coastal", (1280, 720)))

    def test_partial_cache_triggers_recalibration(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, *args, **kwargs) -> None:
                pass

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            self.assertTrue(store.save((5.0, 4.4), observed=(True, False)))
            result = diagnostic_mod.MappingDiagnosticResult(
                samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
                points=(),
                global_gain_x=5.0,
                global_gain_y=5.5,
                needs_local=False,
                cancelled=False,
            )
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ) as diagnostic,
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                )
            diagnostic.assert_called_once()
            self.assertFalse(run.skipped)
            self.assertTrue(run.succeeded)

    def test_force_recalibrates_even_when_cache_exists(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, *args, **kwargs) -> None:
                pass

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            self.assertTrue(store.save((4.2, 4.4)))
            result = diagnostic_mod.MappingDiagnosticResult(
                samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
                points=(),
                global_gain_x=5.0,
                global_gain_y=5.5,
                needs_local=False,
                cancelled=False,
            )
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ) as diagnostic,
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                    force=True,
                )
            diagnostic.assert_called_once()
            self.assertFalse(run.skipped)
            self.assertTrue(run.succeeded)
            self.assertEqual(store.load(), (5.0, 5.5))

    def test_force_recalibration_removes_stale_local_table(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, *args, **kwargs) -> None:
                pass

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            self.assertTrue(store.save((4.2, 4.4)))
            local_path = store.path.with_name(f"local-{store.path.name}")
            table = CastAimLocalGainTable("coastal", (1280, 720), path=local_path)
            self.assertTrue(
                table.save(
                    (
                        LocalGainPoint(640, 420, 4.0, 4.0),
                        LocalGainPoint(700, 420, 4.0, 4.0),
                    )
                )
            )
            result = diagnostic_mod.MappingDiagnosticResult(
                samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
                points=(),
                global_gain_x=5.0,
                global_gain_y=5.5,
                needs_local=False,
                cancelled=False,
            )
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ),
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                    force=True,
                )
            self.assertTrue(run.succeeded)
            self.assertFalse(local_path.exists())

    def test_local_cleanup_failure_disables_local_in_new_global_cache(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        logs: list[str] = []

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, message, *args, **kwargs) -> None:
                logs.append(str(message))

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            self.assertTrue(store.save((4.2, 4.4)))
            local_path = store.path.with_name(f"local-{store.path.name}")
            table = CastAimLocalGainTable("coastal", (1280, 720), path=local_path)
            self.assertTrue(
                table.save(
                    (
                        LocalGainPoint(640, 420, 4.0, 4.0),
                        LocalGainPoint(700, 420, 4.0, 4.0),
                    )
                )
            )
            result = diagnostic_mod.MappingDiagnosticResult(
                samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
                points=(),
                global_gain_x=5.0,
                global_gain_y=5.5,
                needs_local=False,
                cancelled=False,
            )
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ),
                patch.object(Path, "unlink", side_effect=OSError("locked")),
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                    force=True,
                )
            state = store.load_state()
            self.assertTrue(run.succeeded)
            self.assertTrue(local_path.exists())
            self.assertIsNotNone(state)
            self.assertFalse(state.needs_local)  # type: ignore[union-attr]
            self.assertTrue(any("已禁用局部表" in line for line in logs))

    def test_empty_cache_triggers_calibration(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, *args, **kwargs) -> None:
                pass

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            store.path.parent.mkdir(parents=True, exist_ok=True)
            store.path.write_text("", encoding="utf-8")
            result = diagnostic_mod.MappingDiagnosticResult(
                samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
                points=(),
                global_gain_x=5.0,
                global_gain_y=5.5,
                needs_local=False,
                cancelled=False,
            )
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ) as diagnostic,
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                )
            diagnostic.assert_called_once()
            self.assertFalse(run.skipped)
            self.assertTrue(run.succeeded)
            self.assertEqual(store.load(), (5.0, 5.5))

    def test_action_captures_before_viewport_and_writes_both_files(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            def __init__(self, context) -> None:
                self.frame_viewport = None
                self.stopped = False
                self.controller = object()
                self.display_profile = None
                self.capture_horizontal_scale = 1.0

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def _foreground_input(self):
                return SimpleNamespace()

            def log(self, *args, **kwargs) -> None:
                pass

        def fake_diagnostic(runtime, adapter, coastal, **kwargs):
            self.assertIsNone(kwargs["target_points"])
            self.assertTrue(kwargs["auto_range"])
            path = kwargs["local_table_path"]
            self.assertIsNotNone(path)
            table = CastAimLocalGainTable(
                kwargs["calibration_mode"], (1280, 720), path=path,
            )
            local_points = (
                LocalGainPoint(640, 420, 4.0, 4.0),
                LocalGainPoint(700, 420, 4.0, 4.0),
            )
            self.assertTrue(table.save(local_points))
            return diagnostic_mod.MappingDiagnosticResult(
                samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
                points=local_points,
                global_gain_x=4.0,
                global_gain_y=4.0,
                needs_local=True,
                cancelled=False,
                local_table_saved=True,
            )

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            with (
                patch.object(action_mod, "Runtime", FakeRuntime),
                patch.object(action_mod, "CoastalVision", return_value=object()),
                patch.object(action_mod, "FishingVision", return_value=object()),
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(action_mod, "run_input_mapping_diagnostic", side_effect=fake_diagnostic),
            ):
                ok = action_mod.CastAimMappingDiagnosticAction().run(
                    SimpleNamespace(),
                    SimpleNamespace(
                        custom_action_param={},
                        node_name="test",
                        task_detail=SimpleNamespace(task_id=0),
                    ),
                )
            root = Path(tmp) / "config" / "cast_aim_v2"
            self.assertTrue(ok)
            self.assertTrue((root / "coastal-1280x720.json").exists())
            self.assertTrue((root / "local-coastal-1280x720.json").exists())


    def test_calibration_failure_is_shown_to_user_with_reason(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        logs: list[tuple[str, bool]] = []

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, message, *args, **kwargs) -> None:
                logs.append((str(message), bool(kwargs.get("detail", False))))

        result = diagnostic_mod.MappingDiagnosticResult(
            samples=(),
            points=(),
            global_gain_x=None,
            global_gain_y=None,
            needs_local=False,
            cancelled=True,
            reason="reticle_not_found",
        )
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ),
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="pond",
                )
        self.assertFalse(run.succeeded)
        visible = [message for message, detail in logs if not detail]
        self.assertTrue(any("初始连续找不到抛竿准星" in message for message in visible))
        self.assertTrue(any("没有红色" in message for message in visible))

    def test_cancelled_calibration_does_not_save_or_log_complete(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        logs: list[str] = []

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, message, *args, **kwargs) -> None:
                logs.append(str(message))

        result = diagnostic_mod.MappingDiagnosticResult(
            samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
            points=(),
            global_gain_x=5.0,
            global_gain_y=5.5,
            needs_local=False,
            cancelled=True,
            reason="input_lost",
        )
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ),
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                )
            self.assertFalse(run.succeeded)
            cache_file = Path(tmp) / "config" / "cast_aim_v2" / "coastal-1280x720.json"
            self.assertFalse(cache_file.exists())
            self.assertTrue(any("已取消" in line for line in logs))
            self.assertFalse(any("抛竿映射标定完成" in line for line in logs))


    def test_global_cache_failure_does_not_write_local_table(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, *args, **kwargs) -> None:
                pass

        points = (
            LocalGainPoint(640, 420, 4.0, 4.0),
            LocalGainPoint(700, 420, 4.0, 4.0),
        )
        result = diagnostic_mod.MappingDiagnosticResult(
            samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
            points=points,
            global_gain_x=5.0,
            global_gain_y=5.5,
            needs_local=True,
            cancelled=False,
        )
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ),
                patch.object(
                    action_mod.CastAimGainStore,
                    "save",
                    return_value=False,
                ),
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                )
            self.assertFalse(run.succeeded)
            local_path = Path(tmp) / "config" / "cast_aim_v2" / "local-coastal-1280x720.json"
            self.assertFalse(local_path.exists())

    def test_local_table_failure_keeps_global_cache_local_disabled(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = None
                self.stopped = False

            def capture(self):
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                return frame

            def log(self, *args, **kwargs) -> None:
                pass

        points = (
            LocalGainPoint(640, 420, 4.0, 4.0),
            LocalGainPoint(700, 420, 4.0, 4.0),
        )
        result = diagnostic_mod.MappingDiagnosticResult(
            samples=(diagnostic_mod.MappingSample(640, 420, 80, 0, 20, 0, 4.0, 4.0),),
            points=points,
            global_gain_x=5.0,
            global_gain_y=5.5,
            needs_local=True,
            cancelled=False,
        )
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    return_value=result,
                ),
                patch.object(
                    action_mod.CastAimLocalGainTable,
                    "save",
                    return_value=False,
                ),
            ):
                run = action_mod.run_cast_aim_calibration(
                    FakeRuntime(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    SimpleNamespace(),
                    mode="coastal",
                )
            self.assertTrue(run.succeeded)
            state = CastAimGainStore("coastal", (1280, 720)).load_state()
            self.assertIsNotNone(state)
            self.assertFalse(state.needs_local)  # type: ignore[union-attr]
            local_path = Path(tmp) / "config" / "cast_aim_v2" / "local-coastal-1280x720.json"
            self.assertFalse(local_path.exists())


class IndependentCastAimEntryTests(TestCase):
    def test_finish_saves_only_observed_axis_to_new_cache(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        session = cv_mod.CoastalAdaptiveTracker()
        rt = SimpleNamespace(
            stopped=False,
            frame_viewport=SimpleNamespace(content_size=(1280, 720)),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            session.start_aim_session(entry_mod._CastAimFlickAdapter(store))
            session.record_reticle_gain(4.2, 3.2, observed=(True, False))
            session.finish_flick(rt, cv_mod.AimResult("hit_cast", frame))
            state = store.load_state()
        self.assertIsNotNone(state)
        self.assertEqual((state.observed_x, state.observed_y), (True, False))  # type: ignore[union-attr]
        self.assertEqual(state.x, 4.2)  # type: ignore[union-attr]
        self.assertIsNone(state.y)  # type: ignore[union-attr]

    def test_direct_first_move_path_saves_observed_cache(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        target = cv_mod.FishShadow(900, 340, 400, 82, (880, 325, 40, 30), 180, False, "ai_fish")
        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
            frame_viewport=SimpleNamespace(content_size=(1280, 720)),
        )
        session = cv_mod.CoastalAdaptiveTracker()
        session.record_reticle_gain(4.0, 4.0)
        calls = 0
        positions = iter((836, 880, 899))

        def detect(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                return cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50)
            x = next(positions, None)
            if x is not None:
                return cv_mod.CastReticle("miss", x, 340, 0.9, 0.4, 8, 50)
            return cv_mod.CastReticle("hit", 900, 340, 0.95, 0.97, 0, 195)

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            self.assertTrue(store.save((4.0, 4.0)))
            with (
                patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
                patch.object(fv_mod, "set_left_hold", return_value=True),
            ):
                result = entry_mod.aim_and_cast_reticle_v2(
                    rt,
                    SimpleNamespace(release=lambda: None, check=lambda: None),  # type: ignore[arg-type]
                    SimpleNamespace(detect_cast_reticle=detect),  # type: ignore[arg-type]
                    SimpleNamespace(tool_tab_ready=False),  # type: ignore[arg-type]
                    mode="strict",
                    initial_target=target,
                    ocean_side="right",
                    fish_detector=lambda _: [target],
                    direct_first_move=True,
                    predictive_lead=False,
                    verify_fish_before_release=False,
                    session_tracker=session,
                )
            self.assertEqual(result.status, "hit_cast")
            self.assertTrue(store.path.exists())
            self.assertIsNotNone(store.load_state())
            legacy_path = Path(tmp) / "config" / "flick_calibration" / "coastal-1280x720.json"
            self.assertFalse(legacy_path.exists())

    def test_session_tracker_has_trial_and_clears_after_cast(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        session = cv_mod.CoastalAdaptiveTracker()
        rt = SimpleNamespace(
            stopped=False,
            frame_viewport=None,
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        seen: list[bool] = []

        def fake_core(*args, tracker=None, **kwargs):
            seen.append(tracker.has_active_trial)
            return cv_mod.AimResult("hit_cast", frame)

        with patch.object(entry_mod, "_aim_and_cast_reticle_v2_core", side_effect=fake_core):
            result = entry_mod.aim_and_cast_reticle_v2(
                rt, None, None, None,  # type: ignore[arg-type]
                session_tracker=session,
            )
        self.assertEqual(result.status, "hit_cast")
        self.assertEqual(seen, [True])
        self.assertFalse(session.has_active_trial)

    def test_entry_rejects_missing_cache_for_current_resolution(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        session = cv_mod.CoastalAdaptiveTracker()
        rt = SimpleNamespace(
            stopped=False,
            frame_viewport=SimpleNamespace(content_size=(1920, 1080)),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            with patch.object(entry_mod, "_aim_and_cast_reticle_v2_core") as core:
                result = entry_mod.aim_and_cast_reticle_v2(
                    rt, None, None, None,  # type: ignore[arg-type]
                    session_tracker=session,
                )
        self.assertEqual(result.status, "calibration_missing")
        core.assert_not_called()

    def test_entry_skips_local_table_when_cache_disables_it(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = SimpleNamespace(
            stopped=False,
            frame_viewport=SimpleNamespace(content_size=(1280, 720)),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        session = cv_mod.CoastalAdaptiveTracker()
        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            store = CastAimGainStore("coastal", (1280, 720))
            self.assertTrue(store.save((4.2, 4.4), needs_local=False))
            local_path = store.path.with_name(f"local-{store.path.name}")
            self.assertTrue(
                CastAimLocalGainTable("coastal", (1280, 720), path=local_path).save(
                    (
                        LocalGainPoint(640, 420, 4.0, 4.0),
                        LocalGainPoint(700, 420, 4.0, 4.0),
                    )
                )
            )
            with (
                patch.object(
                    entry_mod,
                    "CastAimLocalGainTable",
                ) as local_table_cls,
                patch.object(
                    entry_mod,
                    "_aim_and_cast_reticle_v2_core",
                    return_value=cv_mod.AimResult("hit_cast", frame),
                ),
            ):
                result = entry_mod.aim_and_cast_reticle_v2(
                    rt, None, None, None,  # type: ignore[arg-type]
                    session_tracker=session,
                )
        self.assertEqual(result.status, "hit_cast")
        local_table_cls.assert_not_called()

    def test_entry_reloads_cache_after_resolution_change(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        session = cv_mod.CoastalAdaptiveTracker()
        rt = SimpleNamespace(
            stopped=False,
            frame_viewport=SimpleNamespace(content_size=(1280, 720)),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *a, **kw: None,
        )
        seen: list[tuple[float, float] | None] = []

        def fake_core(*args, tracker=None, **kwargs):
            seen.append(tracker.reticle_gain)
            return cv_mod.AimResult("hit_cast", frame)

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            self.assertTrue(
                CastAimGainStore("coastal", (1280, 720)).save((4.2, 4.4))
            )
            self.assertTrue(
                CastAimGainStore("coastal", (1920, 1080)).save((5.0, 5.5))
            )
            with patch.object(
                entry_mod, "_aim_and_cast_reticle_v2_core", side_effect=fake_core
            ):
                entry_mod.aim_and_cast_reticle_v2(
                    rt, None, None, None,  # type: ignore[arg-type]
                    session_tracker=session,
                )
                rt.frame_viewport = SimpleNamespace(content_size=(1920, 1080))
                entry_mod.aim_and_cast_reticle_v2(
                    rt, None, None, None,  # type: ignore[arg-type]
                    session_tracker=session,
                )
        self.assertEqual(seen, [(4.2, 4.4), (5.0, 5.5)])

    def test_entry_uses_own_tracker_and_reaches_hit(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        target = cv_mod.FishShadow(800, 340, 400, 82, (780, 325, 40, 30), 180, False, "ai_fish")
        rings = iter([
            cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50),
            cv_mod.CastReticle("hit", 900, 340, 0.95, 0.97, 0, 195),
        ])
        logs: list[tuple[object, ...]] = []
        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=lambda _seconds: None,
            log=lambda *args, **kwargs: logs.append(args),
        )
        with (
            patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            result = entry_mod.aim_and_cast_reticle_v2(
                rt,
                SimpleNamespace(release=lambda: None, check=lambda: None),  # type: ignore[arg-type]
                SimpleNamespace(detect_cast_reticle=lambda *a, **kw: next(rings)),  # type: ignore[arg-type]
                SimpleNamespace(tool_tab_ready=False),  # type: ignore[arg-type]
                mode="strict",
                initial_target=target,
                ocean_side="right",
                fish_detector=lambda _: [target],
                direct_first_move=False,
                predictive_lead=False,
                verify_fish_before_release=False,
            )
        self.assertEqual(result.status, "hit_cast")

    def test_entry_matches_legacy_baseline_without_new_cache(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        target = cv_mod.FishShadow(800, 340, 400, 82, (780, 325, 40, 30), 180, False, "ai_fish")

        def run(func):
            rings = iter([
                cv_mod.CastReticle("miss", 500, 340, 0.9, 0.4, 8, 50),
                cv_mod.CastReticle("hit", 900, 340, 0.95, 0.97, 0, 195),
            ])
            rt = SimpleNamespace(
                stopped=False,
                controller=object(),
                capture_vertical_scale=1.0,
                capture=lambda: frame,
                sleep=lambda _seconds: None,
                log=lambda *args, **kwargs: None,
            )
            adapter = SimpleNamespace(release=lambda: None, check=lambda: None)
            coastal = SimpleNamespace(detect_cast_reticle=lambda *a, **kw: next(rings))
            fishing = SimpleNamespace(tool_tab_ready=False)
            with (
                patch("maapetit.agent.navigation.controller.relative_camera", return_value=True) as move,
                patch.object(fv_mod, "set_left_hold", return_value=True),
            ):
                result = func(
                    rt, adapter, coastal, fishing,  # type: ignore[arg-type]
                    mode="strict",
                    initial_target=target,
                    ocean_side="right",
                    fish_detector=lambda _: [target],
                    direct_first_move=False,
                    predictive_lead=False,
                    verify_fish_before_release=False,
                    **({"tracker": cv_mod.CoastalAdaptiveTracker()} if func is cv_mod.aim_and_cast_reticle else {}),
                )
            return result.status, [(call.args[1], call.args[2]) for call in move.call_args_list]

        legacy_status, legacy_moves = run(cv_mod.aim_and_cast_reticle)
        new_status, new_moves = run(entry_mod.aim_and_cast_reticle_v2)
        self.assertEqual((legacy_status, new_status), ("hit_cast", "hit_cast"))
        self.assertEqual(new_moves, legacy_moves)

    def test_task_stopped_propagates_without_swallowing_in_calibration(self) -> None:
        from maapetit.agent.task_control import TaskStopped

        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        logs: list[str] = []

        class FakeRuntime:
            def __init__(self) -> None:
                self.frame_viewport = SimpleNamespace(content_size=(1280, 720))
                self.stopped = False
                self.capture_vertical_scale = 1.0
                self.controller = object()

            def capture(self):
                return frame

            def sleep(self, _seconds: float) -> None:
                pass

            def log(self, message, *args, **kwargs) -> None:
                logs.append(str(message))

        rt = FakeRuntime()

        def stop_on_cancel(*_args, **_kwargs):
            rt.stopped = True
            raise TaskStopped("user stopped")

        ret = cv_mod.CastReticle("miss", 640, 360, 0.9, 0.4, 8, 50)
        adapter = SimpleNamespace(release=lambda: None, check=lambda: None, buttons={0})
        with (
            patch.object(diagnostic_mod, "set_left_hold", return_value=True) as hold,
            patch.object(diagnostic_mod, "relative_camera", return_value=True),
            patch.object(diagnostic_mod, "detect_runtime_reticle", return_value=ret),
            patch.object(diagnostic_mod, "_execute_cancel_pull", side_effect=stop_on_cancel),
        ):
            with self.assertRaises(TaskStopped):
                diagnostic_mod.run_input_mapping_diagnostic(
                    rt,
                    adapter,
                    SimpleNamespace(detect_cast_reticle=lambda *a, **kw: ret),
                    target_points=((640, 360),),
                )
        self.assertTrue(any(call.args[1] is False for call in hold.call_args_list))

        with TemporaryDirectory() as tmp, patch.dict(os.environ, {"MAAPETIT_DATA_DIR": tmp}):
            with (
                patch.object(action_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(action_mod, "pitch_to_top_down"),
                patch.object(
                    action_mod,
                    "run_input_mapping_diagnostic",
                    side_effect=TaskStopped("user stopped"),
                ),
            ):
                with self.assertRaises(TaskStopped):
                    action_mod.run_cast_aim_calibration(
                        FakeRuntime(),
                        adapter,
                        SimpleNamespace(),
                        SimpleNamespace(),
                        mode="pond",
                    )
        self.assertFalse(any("标定执行过程中发生异常" in line for line in logs))
