"""Offline regression tests for rhythm challenge vision and beat-replay timing."""
from __future__ import annotations

import unittest
from collections import deque
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import cv2
import numpy as np

from maapetit.agent import rhythm_vision as rv
from maapetit.agent.game_view import DisplayProfile, require_game_frame


def _make_samples(
    spec: list[tuple[float, str, float, float, float]],
    *,
    t0: float = 10.0,
) -> list[rv.HostSample]:
    return [
        rv.HostSample(t=t0 + dt, pose=pose, score=score, motion=mot, margin=margin)
        for dt, pose, score, mot, margin in spec
    ]


def _make_local_samples(spec: list[tuple[float, str, float, float, float]]) -> list[rv.HostSample]:
    return [
        rv.HostSample(t=t, pose=pose, score=score, motion=5.0, margin=0.25, primary_score=primary, local_motion=mot)
        for t, pose, score, primary, mot in spec
    ]


class TestRhythmHostMetrics(unittest.TestCase):
    def test_primary_score_uses_the_named_template_when_available(self) -> None:
        scores = {"host_idle_1.png": 0.30, "host_w.png": 0.71, "host_w_in.png": 0.82, "host_w_on.png": 0.96}

        def load_template(path: Path) -> np.ndarray | None:
            if path.name in scores:
                return np.full((1, 1), scores[path.name], dtype=np.float32)
            return None

        crop = np.zeros((1, 1, 3), dtype=np.uint8)
        with (
            patch.object(rv, "_load_bgr_template", side_effect=load_template),
            patch.object(rv.cv2, "matchTemplate", side_effect=lambda crop, tpl, method: tpl) as match,
        ):
            vision = rv.RhythmVision(Path("rhythm"))
            pose, score, margin, primary = vision.classify_host_crop_full(crop)
            self.assertEqual(pose, "W")
            self.assertAlmostEqual(score, 0.96)
            self.assertAlmostEqual(margin, 0.66)
            self.assertAlmostEqual(primary, 0.71)
            self.assertEqual(match.call_count, 4)
            self.assertEqual(vision.classify_host_crop_detail(crop), (pose, score, margin))

            del scores["host_w.png"]
            missing_primary = rv.RhythmVision(Path("rhythm"))
            self.assertNotIn("W", missing_primary._primary_tpls)
            self.assertEqual(missing_primary.classify_host_crop_full(crop), (pose, score, margin, score))

            scores.update({"host_w_in.png": 0.36, "host_w_on.png": 0.40})
            low_confidence = rv.RhythmVision(Path("rhythm"))
            pose, score, margin, primary = low_confidence.classify_host_crop_full(crop)
            self.assertEqual(pose, "IDLE")
            self.assertAlmostEqual(score, 0.40)
            self.assertEqual(margin, 0.0)
            self.assertAlmostEqual(primary, 0.30)

    def test_motion_metrics_select_and_normalize_the_reference(self) -> None:
        crop = np.zeros((10, 10, 3), dtype=np.uint8)
        crop[:2] = (12, 30, 48)
        ref = np.zeros_like(crop)
        history = deque([(0.0, ref)])
        self.assertEqual(rv._compute_fps_invariant_motion_metrics(history, 0.010, crop), (0.0, 0.0, False))
        self.assertEqual(rv._compute_fps_invariant_motion_metrics(history, 0.100, crop), (0.0, 0.0, False))
        mean, local, valid = rv._compute_fps_invariant_motion_metrics(history, 0.080, crop)
        self.assertTrue(valid)
        self.assertAlmostEqual(mean, 6.0 * 0.055 / 0.080)
        self.assertAlmostEqual(local, 30.0 * 0.055 / 0.080)

        history.extend([(0.067, ref), (0.076, crop.copy())])
        self.assertEqual(rv._compute_fps_invariant_motion_metrics(history, 0.100, crop), (6.0, 30.0, True))
        self.assertEqual(rv._compute_fps_invariant_motion(history, 0.100, crop), 6.0)

        rng = np.random.default_rng(7)
        rand_ref = rng.integers(0, 256, (180, 140, 3), dtype=np.uint8)
        rand_crop = rng.integers(0, 256, (180, 140, 3), dtype=np.uint8)
        diff = cv2.absdiff(rand_crop, rand_ref)
        rand_mean, rand_p90, rand_valid = rv._compute_fps_invariant_motion_metrics(deque([(0.0, rand_ref)]), 0.033, rand_crop)
        self.assertTrue(rand_valid)
        self.assertAlmostEqual(rand_mean, float(np.mean(diff)), places=5)
        self.assertAlmostEqual(rand_p90, float(np.percentile(diff.mean(axis=2), 90)), places=5)


class TestRhythmDisplayProfiles(unittest.TestCase):
    def test_fullscreen_banner_recognition_and_phase_switches(self) -> None:
        vision = rv.RhythmVision()
        for phase, template, roi in (
            ("LISTEN", vision._listen_tpl, rv.LISTEN_BANNER_ROI),
            ("PLAY", vision._play_tpl, rv.PLAY_BANNER_ROI),
        ):
            bgr, mask = template
            x, y = roi[:2]
            h, w = bgr.shape[:2]
            reference = np.full((720, 1280, 3), 110, dtype=np.uint8)
            patch = reference[y + 6:y + 6 + h, x + 5:x + 5 + w]
            np.copyto(patch, bgr, where=(mask > 0))
            self.assertEqual(vision.detect_banner(reference).phase, phase)
            for anchor_y in (0, 180, 360):
                with self.subTest(phase=phase, anchor_y=anchor_y):
                    frame, scale = self._normalize_fullscreen(reference, anchor_y=anchor_y)
                    fullscreen = rv.RhythmVision(vertical_scale_fn=lambda: scale)
                    strict_hit = fullscreen.detect_banner(frame)
                    self.assertIsNotNone(strict_hit)
                    self.assertEqual(strict_hit.phase, phase)
                    self.assertEqual(fullscreen.detect_banner_fast(frame), phase)
                    self.assertIsNone(fullscreen.detect_banner(np.full_like(frame, 110)))

    def test_host_crop_tolerates_wider_world_projection_and_camera_shift(self) -> None:
        vision = rv.RhythmVision()
        x, y, w, h = rv.HOST_POSE_ROI
        for pose in ("IDLE", "A", "D", "W"):
            for dx, dy in ((0, 0), (6, -7), (-6, 7)):
                reference = np.full((720, 1280, 3), 110, dtype=np.uint8)
                reference[y + dy:y + dy + h, x + dx:x + dx + w] = vision._host_tpls[pose][0]
                # The stage keeps its vertical field of view; opening a narrower viewport crops its sides.
                factor = 1600 / 720
                native = cv2.warpAffine(
                    reference,
                    np.float32([[factor, 0, 1280 - 640 * factor], [0, factor, 0]]),
                    (2560, 1600),
                    borderMode=cv2.BORDER_REPLICATE,
                )
                viewport = require_game_frame(native, DisplayProfile.FULLSCREEN)
                for frame, scale in ((reference, 1.0), (viewport.normalize(native), viewport.vertical_scale)):
                    with self.subTest(pose=pose, dx=dx, dy=dy, scale=scale):
                        detector = rv.RhythmVision(vertical_scale_fn=lambda: scale)
                        observed, confidence, _ = detector.classify_host_crop_detail(detector.extract_host_crop(frame))
                        self.assertEqual(observed, pose)
                        self.assertGreater(confidence, 0.90)

    @staticmethod
    def _normalize_fullscreen(reference: np.ndarray, *, anchor_y: int) -> tuple[np.ndarray, float]:
        capture = cv2.warpAffine(
            reference,
            np.float32([[2, 0, 0], [0, 2, anchor_y * 160 / 720]]),
            (2560, 1600),
            borderMode=cv2.BORDER_REPLICATE,
        )
        viewport = require_game_frame(capture, DisplayProfile.FULLSCREEN)
        return viewport.normalize(capture), viewport.vertical_scale


class TestRhythmNoteParsing(unittest.TestCase):
    def test_fast_w_repeat_with_flat_onset_template_score(self) -> None:
        # host_w_in masks the wind-up dip in the best score, while host_w still sees it.
        samples = _make_local_samples([
            (0.100, "IDLE", 0.88, 0.88, 8.0),
            (0.400, "W", 0.91, 0.74, 45.0),
            (0.430, "W", 0.92, 0.90, 34.0),
            (0.465, "W", 0.95, 0.95, 14.0),
            (0.515, "W", 0.94, 0.89, 19.0),
            (0.550, "W", 0.93, 0.80, 21.0),
            (0.576, "W", 0.94, 0.78, 42.0),
            (0.607, "W", 0.95, 0.90, 31.0),
            (0.640, "W", 0.96, 0.95, 18.0),
        ])
        notes = rv.parse_listen_notes(samples, 0.0, 1.412)
        self.assertEqual(notes, [rv.RhythmNote(0.400, "W", "POSE"), rv.RhythmNote(0.576, "W", "RETRIG")])

    def test_single_w_hold_ignores_onset_template_rebound(self) -> None:
        samples = _make_local_samples([
            (0.100, "IDLE", 0.88, 0.88, 8.0),
            (0.400, "W", 0.95, 0.92, 45.0),
            (0.430, "W", 0.95, 0.91, 35.0),
            (0.465, "W", 0.94, 0.90, 14.0),
            (0.515, "W", 0.91, 0.87, 19.0),
            (0.550, "W", 0.85, 0.81, 21.0),
            (0.576, "W", 0.81, 0.78, 42.0),
            (0.607, "W", 0.94, 0.77, 31.0),
            (0.640, "W", 0.95, 0.75, 18.0),
        ])
        self.assertEqual(rv.parse_listen_notes(samples, 0.0, 1.412), [rv.RhythmNote(0.400, "W", "POSE")])

    def test_fast_d_repeat_preserves_trough_when_snap_exceeds_peak(self) -> None:
        samples = _make_local_samples([
            (0.100, "IDLE", 0.88, 0.88, 8.0),
            (0.400, "D", 0.79, 0.79, 46.0),
            (0.427, "D", 0.89, 0.89, 35.0),
            (0.456, "D", 0.912, 0.912, 14.0),
            (0.510, "D", 0.900, 0.900, 20.0),
            (0.543, "D", 0.825, 0.825, 21.0),
            (0.575, "D", 0.951, 0.951, 33.0),
            (0.605, "D", 0.952, 0.952, 20.0),
            (0.635, "D", 0.949, 0.949, 18.0),
        ])
        notes = rv.parse_listen_notes(samples, 0.0, 1.412)
        self.assertEqual(notes, [rv.RhythmNote(0.400, "D", "POSE"), rv.RhythmNote(0.575, "D", "RETRIG")])

    def test_duplicate_frames_during_a_entry_do_not_arm_retrigger(self) -> None:
        # Video 1 R07: the capture stalls mid-entry, then sees a large motion spike as A settles.
        samples = [
            rv.HostSample(
                t=t, pose=pose, score=score, motion=0.0, margin=0.25, local_motion=mot,
                is_duplicate=duplicate, motion_valid=not duplicate,
            )
            for t, pose, score, mot, duplicate in [
                (0.100, "IDLE", 0.88, 8.0, False),
                (0.400, "A", 0.77, 45.0, False),
                (0.430, "A", 0.89, 41.0, False),
                (0.462, "A", 0.86, 33.0, False),
                (0.478, "A", 0.86, 0.0, True),
                (0.494, "A", 0.86, 0.0, True),
                (0.510, "A", 0.86, 0.0, True),
                (0.528, "A", 0.91, 48.0, False),
                (0.560, "A", 0.94, 32.0, False),
                (0.592, "A", 0.95, 28.0, False),
                (0.624, "A", 0.96, 16.0, False),
            ]
        ]
        self.assertEqual(rv.parse_listen_notes(samples, 0.0, 1.600), [rv.RhythmNote(0.400, "A", "POSE")])

    def test_a_reset_retrigger_anchors_on_onset_impulse_not_late_trough(self) -> None:
        # Reproduces V3-S3 R06: A-A reset spikes on the beat (+1.09s/+1.12s) well before the trough (+1.18s).
        samples = _make_local_samples([
            (0.100, "IDLE", 0.88, 0.88, 10.0),
            (0.720, "IDLE", 0.72, 0.72, 18.0),
            (0.757, "A", 0.714, 0.710, 70.7),
            (0.788, "A", 0.729, 0.705, 47.7),
            (0.939, "A", 0.897, 0.837, 20.3),
            (1.030, "A", 0.974, 0.948, 16.0),
            (1.060, "A", 0.950, 0.944, 19.3),
            (1.090, "A", 0.880, 0.835, 40.0),
            (1.121, "A", 0.818, 0.781, 25.0),
            (1.151, "A", 0.763, 0.723, 26.7),
            (1.181, "A", 0.766, 0.721, 18.3),
            (1.242, "A", 0.816, 0.763, 16.3),
            (1.333, "A", 0.943, 0.887, 20.0),
            (1.363, "A", 0.968, 0.941, 20.0),
        ])
        notes = rv.parse_listen_notes(samples, 0.0, 2.847)
        self.assertEqual([n.key for n in notes], ["A", "A"])
        self.assertEqual(notes[1].kind, "RETRIG")
        self.assertLess(notes[1].offset, 1.135)
        self.assertGreaterEqual(notes[1].offset, 1.085)

    def test_one_beat_w_hold_decay_anchors_on_snap_up_not_early_decay(self) -> None:
        # Reproduces V3-S6 R02: 1-beat W-W must anchor on the snap-up (~0.939s), not the early hold decay (~0.848s).
        samples = _make_local_samples([
            (0.100, "IDLE", 0.88, 0.88, 10.0),
            (0.454, "W", 0.681, 0.620, 63.0),
            (0.485, "W", 0.723, 0.723, 61.0),
            (0.575, "W", 0.968, 0.968, 10.7),
            (0.697, "W", 0.897, 0.860, 11.7),
            (0.757, "W", 0.863, 0.756, 23.3),
            (0.818, "W", 0.813, 0.663, 18.7),
            (0.848, "W", 0.833, 0.643, 19.3),
            (0.878, "W", 0.820, 0.650, 9.3),
            (0.909, "W", 0.858, 0.687, 20.0),
            (0.939, "W", 0.968, 0.758, 38.7),
            (0.969, "W", 0.894, 0.894, 49.3),
            (1.030, "W", 0.967, 0.967, 9.3),
            (1.060, "W", 0.972, 0.972, 12.7),
        ])
        notes = rv.parse_listen_notes(samples, 0.0, 1.817)
        self.assertEqual([n.key for n in notes], ["W", "W"])
        self.assertEqual(notes[1].kind, "RETRIG")
        self.assertAlmostEqual(notes[1].offset, 0.939, delta=0.015)

    def test_end_of_bar_truncated_a_retrigger_is_detected(self) -> None:
        # Reproduces V3-S6 R07: 3rd A at +1.605s is cut off by bar end (1.817s) before full +0.055 rebound.
        samples = _make_local_samples([
            (0.100, "IDLE", 0.88, 0.88, 10.0),
            (0.666, "IDLE", 0.640, 0.640, 63.3),
            (0.697, "A", 0.645, 0.644, 67.3),
            (0.727, "A", 0.700, 0.675, 65.0),
            (0.999, "A", 0.916, 0.913, 17.7),
            (1.030, "A", 0.914, 0.914, 11.7),
            (1.090, "A", 0.875, 0.875, 14.7),
            (1.121, "A", 0.868, 0.853, 25.7),
            (1.151, "A", 0.865, 0.807, 45.0),
            (1.181, "A", 0.778, 0.720, 41.3),
            (1.212, "A", 0.773, 0.719, 13.0),
            (1.302, "A", 0.815, 0.764, 17.3),
            (1.363, "A", 0.910, 0.858, 19.0),
            (1.393, "A", 0.936, 0.886, 10.7),
            (1.454, "A", 0.979, 0.979, 17.3),
            (1.545, "A", 0.919, 0.919, 15.7),
            (1.575, "A", 0.882, 0.882, 19.3),
            (1.605, "A", 0.887, 0.859, 37.0),
            (1.636, "A", 0.819, 0.760, 43.3),
            (1.666, "A", 0.768, 0.718, 22.7),
            (1.696, "A", 0.765, 0.722, 17.0),
            (1.726, "A", 0.779, 0.739, 14.7),
            (1.757, "A", 0.809, 0.765, 15.3),
        ])
        notes = rv.parse_listen_notes(samples, 0.0, 1.817)
        self.assertEqual([n.key for n in notes], ["A", "A", "A"])
        self.assertEqual([n.kind for n in notes], ["POSE", "RETRIG", "RETRIG"])
        self.assertAlmostEqual(notes[2].offset, 1.605, delta=0.035)

    def test_fast_170bpm_alternating_burst_detected(self) -> None:
        # 170 BPM bar (~1.41s), 5 consecutive 8th notes (~176ms apart): W-D-W-D-W.
        t0 = 10.0
        bar_dur = 1.412
        beat_notes = [
            (0.353, "W"),
            (0.529, "D"),
            (0.706, "W"),
            (0.882, "D"),
            (1.059, "W"),
        ]
        # 60 FPS samples (16.7ms step)
        samples: list[rv.HostSample] = []
        t = 0.0
        while t <= bar_dur:
            pose = "IDLE"
            score = 0.85
            mot = 4.0
            for idx, (nt, nk) in enumerate(beat_notes):
                next_nt = beat_notes[idx + 1][0] if idx + 1 < len(beat_notes) else bar_dur - 0.12
                if nt <= t < next_nt:
                    pose = nk
                    age = t - nt
                    score = 0.76 if age < 0.03 else 0.94
                    mot = 17.5 if age < 0.04 else 5.0
                    break
            samples.append(rv.HostSample(t=t0 + t, pose=pose, score=score, motion=mot, margin=0.25))
            t += 0.017

        notes = rv.parse_listen_notes(samples, t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["W", "D", "W", "D", "W"])
        for got, (exp_off, _) in zip(notes, beat_notes):
            self.assertAlmostEqual(got.offset, exp_off, delta=0.035)

    def test_fast_same_key_retrigger_followed_by_different_pose(self) -> None:
        # Hard pattern A-A-D at ~200ms spacing: the 2nd A is followed quickly by D (NOT IDLE).
        t0 = 20.0
        bar_dur = 1.60
        spec = [
            (0.05, "IDLE", 0.88, 4.0, 0.25),
            (0.20, "IDLE", 0.86, 4.2, 0.25),
            # 1st A at +0.40s
            (0.40, "A", 0.78, 18.0, 0.22),
            (0.42, "A", 0.90, 14.0, 0.30),
            (0.45, "A", 0.96, 6.2, 0.35),
            (0.48, "A", 0.96, 5.1, 0.35),
            (0.51, "A", 0.92, 5.8, 0.32),
            # Wind-up dip + snap for 2nd A around +0.58..0.60s
            (0.54, "A", 0.80, 9.2, 0.20),
            (0.57, "A", 0.71, 13.4, 0.15),
            (0.59, "A", 0.85, 16.5, 0.28),
            (0.62, "A", 0.93, 10.2, 0.33),
            (0.65, "A", 0.91, 6.4, 0.30),
            # Rapid switch to D at +0.76s (within old confirm_win if 2nd A triggered late)
            (0.76, "D", 0.79, 17.8, 0.22),
            (0.79, "D", 0.92, 13.0, 0.32),
            (0.83, "D", 0.95, 5.5, 0.35),
            (0.95, "IDLE", 0.82, 11.0, 0.20),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["A", "A", "D"])
        self.assertEqual([n.kind for n in notes], ["POSE", "RETRIG", "POSE"])

    def test_exit_to_idle_and_hold_sway_produce_no_false_retrigger(self) -> None:
        # Single W followed by gentle hold sway (0.96 -> 0.87 -> 0.90) and exit-to-idle tail.
        t0 = 30.0
        bar_dur = 2.18
        spec = [
            (0.10, "IDLE", 0.88, 4.0, 0.25),
            (0.55, "W", 0.75, 18.0, 0.20),
            (0.58, "W", 0.91, 16.0, 0.32),
            (0.62, "W", 0.96, 5.2, 0.36),
            (0.68, "W", 0.95, 4.8, 0.35),
            # Gentle hold sway (motion spike ~11.2, shallow dip only -0.09, small rebound +0.03)
            (0.75, "W", 0.87, 11.2, 0.28),
            (0.79, "W", 0.90, 8.0, 0.30),
            (0.83, "W", 0.89, 6.0, 0.29),
            # Monotonically decaying exit into IDLE
            (1.05, "W", 0.74, 13.5, 0.16),
            (1.09, "W", 0.67, 14.2, 0.08),
            (1.13, "IDLE", 0.74, 12.0, 0.12),
            (1.18, "IDLE", 0.84, 7.0, 0.24),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["W"])

    def test_end_of_bar_monotone_decay_rejected(self) -> None:
        # Single A decaying into end-of-bar PLAY without ever rebounding.
        t0 = 40.0
        bar_dur = 2.18
        spec = [
            (0.55, "A", 0.78, 19.0, 0.24),
            (0.58, "A", 0.95, 7.0, 0.38),
            (0.80, "A", 0.96, 4.8, 0.40),
            (1.90, "A", 0.82, 8.5, 0.26),
            (1.94, "A", 0.73, 13.3, 0.18),
            (1.98, "A", 0.69, 15.3, 0.13),
            (2.02, "A", 0.66, 12.1, 0.10),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["A"])

    def test_slow_fps_single_crisp_peak_survives(self) -> None:
        # At ~22 FPS (45ms/frame), a fast 16th-note peak may only appear on 1 clean frame.
        t0 = 50.0
        bar_dur = 1.60
        spec = [
            (0.10, "IDLE", 0.88, 4.0, 0.25),
            (0.40, "W", 0.85, 16.0, 0.24),
            (0.445, "W", 0.93, 6.0, 0.30),
            # Fast single-frame D between W and A
            (0.56, "D", 0.84, 17.5, 0.22),
            (0.69, "A", 0.82, 18.0, 0.20),
            (0.735, "A", 0.94, 6.5, 0.32),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["W", "D", "A"])

    def test_27fps_rapid_same_key_repeat_with_prior_trough(self) -> None:
        # Reproduces Hard 8th-note (272ms) consecutive identical notes at ~27 FPS (37ms/frame),
        # where the wind-up dip occurs at j-1 (before min_retrig_gap) and the motion spike lands
        # on the snap frame j.
        t0 = 60.0
        bar_dur = 2.18
        spec = [
            (0.11, "IDLE", 0.88, 4.0, 0.25),
            (0.50, "IDLE", 0.86, 4.5, 0.25),
            # 1st W at +0.55s
            (0.55, "W", 0.76, 18.0, 0.20),
            (0.587, "W", 0.91, 17.5, 0.30),
            (0.624, "W", 0.95, 6.8, 0.35),   # single settled frame at +74ms!
            # Rapid wind-up dip at +111..+148ms (before min_retrig_gap = 152ms)
            (0.661, "W", 0.84, 9.0, 0.24),
            (0.698, "W", 0.74, 10.1, 0.16),  # dip trough at j-1!
            # Snap frame at +185ms (score already jumped back up to 0.88!)
            (0.735, "W", 0.88, 15.8, 0.28),
            (0.772, "W", 0.94, 8.2, 0.34),
            (0.809, "W", 0.93, 5.5, 0.33),
            # Followed quickly by D at +1.09s
            (1.09, "D", 0.82, 17.0, 0.25),
            (1.127, "D", 0.94, 7.0, 0.34),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["W", "W", "D"])
        self.assertEqual([n.kind for n in notes], ["POSE", "RETRIG", "POSE"])

    def test_27fps_rapid_same_key_repeat_straddling_dip(self) -> None:
        # Even if 37ms sampling straddles the wind-up dip trough so score stays >=0.80,
        # a sharp snap impulse (>=12.5, prominence >=4.8) holding strong without IDLE triggers.
        t0 = 70.0
        bar_dur = 2.18
        spec = [
            (0.11, "IDLE", 0.88, 4.0, 0.25),
            (0.55, "A", 0.78, 19.0, 0.24),
            (0.587, "A", 0.93, 15.0, 0.34),
            (0.624, "A", 0.95, 6.2, 0.36),
            (0.661, "A", 0.91, 7.0, 0.32),
            # Trough fell between 0.698 and 0.735; 0.735 catches sharp snap impulse
            (0.698, "A", 0.86, 9.0, 0.27),
            (0.735, "A", 0.87, 13.8, 0.28),
            (0.772, "A", 0.94, 7.5, 0.34),
            (0.809, "A", 0.95, 5.2, 0.35),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["A", "A"])
        self.assertEqual([n.kind for n in notes], ["POSE", "RETRIG"])

    def test_bar_start_carryover_pose_suppressed_without_clipping_early_note(self) -> None:
        # Host still holding previous PLAY bar's beat-3.5 pose D through +0.19s must NOT emit
        # a fake D@0.19, while a genuine beat-0.5 pose A@0.28s after returning to IDLE IS detected.
        t0 = 80.0
        bar_dur = 2.18
        spec = [
            (0.11, "D", 0.85, 6.5, 0.25),
            (0.15, "D", 0.80, 7.2, 0.20),
            (0.19, "D", 0.72, 10.5, 0.12),
            (0.23, "IDLE", 0.78, 11.0, 0.16),
            (0.28, "A", 0.79, 18.0, 0.22),
            (0.32, "A", 0.93, 12.0, 0.33),
            (0.36, "A", 0.96, 5.5, 0.36),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["A"])
        self.assertAlmostEqual(notes[0].offset, 0.28, delta=0.01)

    def test_idle_sway_low_confidence_flicker_does_not_emit_phantom_pose(self) -> None:
        # Reproduces Hard Round 11: during IDLE sway before D-W-D-W, W briefly edges out IDLE
        # at score ~0.60, margin ~0.02 for 3 frames without ever forming a real W pose.
        t0 = 90.0
        bar_dur = 2.19
        spec = [
            (0.45, "IDLE", 0.97, 6.0, 0.35),
            (0.76, "IDLE", 0.67, 7.6, 0.05),
            (0.79, "IDLE", 0.62, 8.3, 0.01),
            (0.83, "W", 0.60, 8.5, 0.017),
            (0.86, "W", 0.595, 7.1, 0.028),
            (0.90, "W", 0.584, 6.2, 0.011),
            (0.93, "IDLE", 0.584, 6.2, 0.003),
            (1.03, "IDLE", 0.70, 8.0, 0.10),
            (1.10, "D", 0.74, 15.9, 0.082),
            (1.14, "D", 0.90, 15.2, 0.28),
            (1.24, "D", 0.98, 5.5, 0.38),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["D"])
        self.assertAlmostEqual(notes[0].offset, 1.10, delta=0.02)

    def test_smooth_same_key_retrigger_with_slow_rebound_and_beat_aligned_trough(self) -> None:
        # Reproduces Hard Rounds 3/8/13: smooth A->A / D->D retrigger with moderate motion (~9.9)
        # and ~0.22s rebound from trough to peak; must trigger once near trough (not late peak)
        # and never double-fire while climbing out of the trough.
        t0 = 110.0
        bar_dur = 2.19
        spec = [
            (0.11, "IDLE", 0.88, 4.0, 0.25),
            (1.34, "IDLE", 0.62, 22.4, 0.05),
            # 1st A at +1.38s
            (1.38, "A", 0.63, 21.7, 0.07),
            (1.41, "A", 0.72, 21.7, 0.17),
            (1.48, "A", 0.76, 5.8, 0.23),
            (1.55, "A", 0.84, 5.4, 0.30),
            (1.62, "A", 0.916, 5.8, 0.37),
            # 2nd A wind-up dip (~9.96 motion, trough at +1.69s, full rebound by +1.93s)
            (1.65, "A", 0.811, 9.96, 0.27),
            (1.69, "A", 0.734, 9.41, 0.20),
            (1.72, "A", 0.753, 5.78, 0.22),
            (1.79, "A", 0.825, 6.64, 0.28),
            (1.86, "A", 0.926, 13.2, 0.39),  # climbing motion spike must NOT double-trigger!
            (1.93, "A", 0.973, 5.52, 0.43),
            (2.00, "A", 0.937, 4.80, 0.40),
        ]
        notes = rv.parse_listen_notes(_make_samples(spec, t0=t0), t0, t0 + bar_dur)
        self.assertEqual([n.key for n in notes], ["A", "A"])
        self.assertEqual([n.kind for n in notes], ["POSE", "RETRIG"])
        # Timestamp must anchor near wind-up trough (~1.69s), NOT the late rebound peak (~1.93s).
        self.assertAlmostEqual(notes[1].offset, 1.69, delta=0.04)

    def test_fast_132bpm_deep_dip_three_frame_rebound_and_flat_trough_anchor(self) -> None:
        # Reproduces 132 BPM WADD tail: deep dip (~0.116) from 0.961 peak down to a flat bottom
        # (0.845268 -> 0.845254) followed by 3 monotonic rising frames peaking at 0.891 (+0.046 gain).
        spec = [
            (1.088, "IDLE", 0.870, 0.870, 14.3),
            (1.118, "IDLE", 0.629, 0.618, 69.7),
            (1.149, "IDLE", 0.609, 0.601, 59.0),
            (1.179, "D", 0.737, 0.723, 65.7),
            (1.209, "D", 0.860, 0.860, 57.7),
            (1.239, "D", 0.918, 0.918, 27.3),
            (1.269, "D", 0.961, 0.961, 19.0),
            (1.300, "D", 0.952, 0.952, 10.3),
            (1.330, "D", 0.880, 0.880, 27.0),
            (1.360, "D", 0.845268, 0.845268, 19.0),
            (1.390, "D", 0.845254, 0.845254, 27.33),
            (1.421, "D", 0.853, 0.853, 16.0),
            (1.451, "D", 0.878, 0.878, 17.0),
            (1.481, "D", 0.891, 0.891, 16.7),
            (1.511, "D", 0.887, 0.887, 15.0),
        ]
        notes = rv.parse_listen_notes(_make_local_samples(spec), 0.0, 1.814)
        self.assertEqual([n.key for n in notes], ["D", "D"])
        self.assertEqual([n.kind for n in notes], ["POSE", "RETRIG"])
        self.assertAlmostEqual(notes[1].offset, 1.390, delta=0.015)

    def test_end_of_bar_tail_lookahead_recovers_late_retrigger(self) -> None:
        # Reproduces 132 BPM WDAA (`bar=1.783s`): 2nd A impulse at +1.632s only finishes its
        # 3rd rising rebound frame at +1.753s (inside the final `end_margin` 0.045s before `t_play`).
        spec = [
            (1.330, "IDLE", 0.694, 0.684, 69.7),
            (1.360, "IDLE", 0.643, 0.643, 66.7),
            (1.390, "A", 0.701, 0.683, 72.7),
            (1.421, "A", 0.715, 0.689, 16.0),
            (1.451, "A", 0.744, 0.709, 22.3),
            (1.481, "A", 0.784, 0.741, 18.0),
            (1.511, "A", 0.827, 0.776, 18.3),
            (1.541, "A", 0.891, 0.839, 24.0),
            (1.572, "A", 0.882, 0.826, 16.7),
            (1.602, "A", 0.834, 0.783, 18.3),
            (1.632, "A", 0.760, 0.715, 29.33),
            (1.662, "A", 0.754, 0.712, 19.7),
            (1.693, "A", 0.770, 0.723, 15.7),
            (1.723, "A", 0.797, 0.746, 14.3),
            (1.753, "A", 0.814, 0.762, 9.0),
        ]
        notes = rv.parse_listen_notes(_make_local_samples(spec), 0.0, 1.783)
        self.assertEqual([n.key for n in notes], ["A", "A"])
        self.assertEqual([n.kind for n in notes], ["POSE", "RETRIG"])
        self.assertAlmostEqual(notes[1].offset, 1.632, delta=0.025)


class TestRhythmSessionScheduler(unittest.TestCase):
    def test_initial_ts_and_fast_split_key_execution(self) -> None:
        # Deterministic virtual clock verifying:
        # 1. `initial_ts` anchors Round 1 `t_listen` cleanly (zero startup drift).
        # 2. Split `post_key_down` / `post_key_up` fires key-down right on scheduled target.
        # 3. Screencap is locked out while notes are queued during PLAY.
        clock = [100.0]
        key_events: list[tuple[str, int, float]] = []
        capture_times_in_play: list[float] = []

        class FakeJob:
            def __init__(self, succeeded: bool = True):
                self.succeeded = succeeded

            def wait(self):
                return self

        class FakeController:
            def post_key_down(self, vk: int):
                key_events.append(("down", vk, clock[0]))
                return FakeJob(True)

            def post_key_up(self, vk: int):
                key_events.append(("up", vk, clock[0]))
                return FakeJob(True)

        class FakeAdapter:
            capture_requires_foreground = False

            def window_alive(self) -> bool:
                return True

            def foreground(self) -> bool:
                return True

            def capturable(self) -> bool:
                return True

        class FakeVision:
            def detect_banner_fast(self, frame):
                return frame["phase"]

            def extract_host_crop(self, frame):
                self.sample = frame["crop"]
                return np.zeros((198, 158, 3), dtype=np.uint8)

            def classify_host_crop_detail(self, crop):
                return self.sample["pose"], self.sample["score"], self.sample["margin"]

        # Schedule:
        # LISTEN: 100.00 .. 101.60 (bar = 1.60s), notes W@+0.40s and D@+0.60s
        # PLAY:   101.60 .. 103.20
        # NONE:   >= 103.20 (exits after 4.2s)
        def fake_capture():
            clock[0] += 0.016
            t = clock[0]
            if t < 101.60:
                off = t - 100.0
                if 0.40 <= off < 0.60:
                    crop = {"pose": "W", "score": 0.92, "margin": 0.30}
                elif 0.60 <= off < 0.90:
                    crop = {"pose": "D", "score": 0.93, "margin": 0.31}
                else:
                    crop = {"pose": "IDLE", "score": 0.88, "margin": 0.25}
                return {"phase": "LISTEN", "crop": crop}
            if t < 103.20:
                capture_times_in_play.append(t)
                return {"phase": "PLAY", "crop": {"pose": "IDLE", "score": 0.88, "margin": 0.25}}
            return {"phase": None, "crop": {"pose": "IDLE", "score": 0.88, "margin": 0.25}}

        def fake_sleep(sec: float) -> bool:
            clock[0] += max(0.0, float(sec))
            return True

        orig_motion = rv._compute_fps_invariant_motion
        rv._compute_fps_invariant_motion = lambda hist, ts, crop: 5.0
        try:
            res = rv.run_rhythm_session(
                FakeAdapter(),
                FakeController(),
                FakeVision(),
                capture_frame=fake_capture,
                sleep_fn=fake_sleep,
                is_stopped=lambda: False,
                now_fn=lambda: clock[0],
                initial_phase="LISTEN",
                initial_frame={"phase": "LISTEN", "crop": {"pose": "IDLE", "score": 0.88, "margin": 0.25}},
                initial_ts=100.0,
                replay_bias=-0.015,
            )
        finally:
            rv._compute_fps_invariant_motion = orig_motion

        self.assertEqual(res.outcome, "completed")
        self.assertEqual(res.rounds, 1)
        self.assertEqual(res.notes_played, 2)
        downs = [(vk, ts) for kind, vk, ts in key_events if kind == "down"]
        ups = [(vk, ts) for kind, vk, ts in key_events if kind == "up"]
        self.assertEqual([vk for vk, _ in downs], [ord("W"), ord("D")])
        self.assertEqual([vk for vk, _ in ups], [ord("W"), ord("D")])
        # Verify hold duration is crisp (~22ms), NOT 65ms!
        for (_, t_d), (_, t_u) in zip(downs, ups):
            self.assertAlmostEqual(t_u - t_d, rv.RHYTHM_KEY_HOLD_SEC, delta=0.005)
        # Verify both notes fired with ~200ms spacing and zero screencap happened right before either note.
        self.assertAlmostEqual(downs[1][1] - downs[0][1], 0.20, delta=0.025)
        for _, t_d in downs:
            for cap_t in capture_times_in_play:
                self.assertFalse(0.0 < (t_d - cap_t) < rv.PLAY_CAPTURE_LOCKOUT_SEC)

    def test_slow_round1_truncation_calibration_unit_cases(self) -> None:
        # Positive: real 75 BPM (V1, V3-S4) and 85 BPM (V3-S3) Round 1 observations
        positive_cases = [
            ("V1 75 BPM", 2.817, [("W", 0.454), ("D", 1.212), ("D", 1.636), ("W", 2.060)], 0.402, 3.219),
            ("V3-S4 75 BPM", 2.847, [("W", 0.454), ("A", 1.272), ("A", 1.666), ("W", 2.060)], 0.382, 3.229),
            ("V3-S3 85 BPM", 2.514, [("W", 0.394), ("W", 1.090), ("D", 1.787), ("A", 2.211)], 0.359, 2.873),
            # Simulated +100ms entry polling lag on V1 (observed bar shrinks to 2.717s)
            ("V1 +100ms poll lag", 2.717, [("W", 0.354), ("D", 1.112), ("D", 1.536), ("W", 1.960)], 0.473, 3.190),
        ]
        for label, bar_dur, spec, exp_delta, exp_bar in positive_cases:
            with self.subTest(label=label):
                notes = [rv.RhythmNote(key=k, offset=off, kind="POSE") for k, off in spec]
                cal_notes, cal_bar = rv._calibrate_initial_listen_notes(notes, bar_dur)
                self.assertAlmostEqual(cal_bar, exp_bar, delta=0.015)
                self.assertAlmostEqual(cal_notes[0].offset - spec[0][1], exp_delta, delta=0.015)

        # Negative: fast songs, single-note bars, untruncated slow bars, and mixed 8th+16th patterns
        negative_cases = [
            ("Fast 132 BPM", 1.817, [("W", 0.485), ("A", 0.757), ("D", 1.151)]),
            ("Fast 124 BPM", 1.938, [("D", 0.757), ("A", 1.121), ("W", 1.514)]),
            ("Single note", 2.820, [("W", 0.450)]),
            ("Slow Beat-1 start", 3.200, [("W", 0.830), ("A", 1.630), ("D", 2.030), ("W", 2.430)]),
            ("Slow full 0.5+1.5+2.5", 3.200, [("W", 0.430), ("A", 1.230), ("D", 2.030)]),
            ("Mixed 8th+16th 3.20s", 3.200, [("W", 0.430), ("A", 1.430), ("D", 1.830)]),
            ("Mixed 8th+16th 2.80s", 2.800, [("W", 0.380), ("A", 1.255), ("D", 1.605)]),
        ]
        for label, bar_dur, spec in negative_cases:
            with self.subTest(label=label):
                notes = [rv.RhythmNote(key=k, offset=off, kind="POSE") for k, off in spec]
                cal_notes, cal_bar = rv._calibrate_initial_listen_notes(notes, bar_dur)
                self.assertEqual(cal_bar, bar_dur)
                self.assertEqual(cal_notes, notes)

    def _run_scheduler_scenario(
        self,
        *,
        initial_phase: str,
        listen_start: float,
        listen_end: float,
        play_end: float,
        note_windows: list[tuple[float, float, str]],
    ) -> tuple[rv.RhythmSessionResult, list[tuple[str, int, float]]]:
        clock = [100.0]
        key_events: list[tuple[str, int, float]] = []

        class FakeJob:
            def __init__(self, succeeded: bool = True):
                self.succeeded = succeeded

            def wait(self):
                return self

        class FakeController:
            def post_key_down(self, vk: int):
                key_events.append(("down", vk, clock[0]))
                return FakeJob(True)

            def post_key_up(self, vk: int):
                key_events.append(("up", vk, clock[0]))
                return FakeJob(True)

        class FakeAdapter:
            capture_requires_foreground = False

            def window_alive(self) -> bool:
                return True

            def foreground(self) -> bool:
                return True

            def capturable(self) -> bool:
                return True

        class FakeVision:
            def __init__(self) -> None:
                self._idx = 0
                self.sample: dict[str, object] = {}

            def detect_banner_fast(self, frame):
                return frame["phase"]

            def extract_host_crop(self, frame):
                self._idx += 1
                self.sample = frame["crop"]
                return np.full((198, 158, 3), (self._idx * 7) % 256, dtype=np.uint8)

            def classify_host_crop_detail(self, crop):
                return self.sample["pose"], self.sample["score"], self.sample["margin"]

        def fake_capture():
            clock[0] += 0.016
            t = clock[0]
            if initial_phase == "PLAY" and t < listen_start:
                return {"phase": "PLAY", "crop": {"pose": "IDLE", "score": 0.88, "margin": 0.25}}
            if listen_start <= t < listen_end:
                off = t - listen_start
                crop = {"pose": "IDLE", "score": 0.88, "margin": 0.25}
                for start_off, end_off, key in note_windows:
                    if start_off <= off < end_off:
                        crop = {"pose": key, "score": 0.93, "margin": 0.32}
                        break
                return {"phase": "LISTEN", "crop": crop}
            if listen_end <= t < play_end:
                return {"phase": "PLAY", "crop": {"pose": "IDLE", "score": 0.88, "margin": 0.25}}
            return {"phase": None, "crop": {"pose": "IDLE", "score": 0.88, "margin": 0.25}}

        def fake_sleep(sec: float) -> bool:
            clock[0] += max(0.0, float(sec))
            return True

        orig_metrics = rv._compute_fps_invariant_motion_metrics
        rv._compute_fps_invariant_motion_metrics = lambda hist, ts, crop: (5.0, 12.0, True)
        try:
            init_frame = {
                "phase": initial_phase,
                "crop": {"pose": "IDLE", "score": 0.88, "margin": 0.25},
            }
            res = rv.run_rhythm_session(
                FakeAdapter(),
                FakeController(),
                FakeVision(),
                capture_frame=fake_capture,
                sleep_fn=fake_sleep,
                is_stopped=lambda: False,
                now_fn=lambda: clock[0],
                initial_phase=initial_phase,
                initial_frame=init_frame,
                initial_ts=100.0,
                replay_bias=-0.055,
            )
        finally:
            rv._compute_fps_invariant_motion_metrics = orig_metrics
        return res, key_events

    def test_slow_round1_scheduler_calibrates_keydown_and_bar_duration(self) -> None:
        # 75 BPM Round 1 truncated to 7/8 (bar_r1 = 2.80s, true bar = 3.20s):
        # true beats 1.0, 2.0, 2.5, 3.0 -> observed offsets 0.43, 1.23, 1.63, 2.03s.
        res, events = self._run_scheduler_scenario(
            initial_phase="LISTEN",
            listen_start=100.0,
            listen_end=102.80,
            play_end=106.00,
            note_windows=[
                (0.43, 0.70, "W"),
                (1.23, 1.50, "D"),
                (1.63, 1.90, "A"),
                (2.03, 2.30, "W"),
            ],
        )
        self.assertEqual(res.rounds, 1)
        self.assertEqual(res.notes_played, 4)
        self.assertAlmostEqual(res.avg_bar_sec, 3.20, delta=0.04)
        downs = [(vk, ts) for kind, vk, ts in events if kind == "down"]
        self.assertEqual([vk for vk, _ in downs], [ord("W"), ord("D"), ord("A"), ord("W")])
        # t_play is ~102.808, calibrated delta is +0.40s, replay_bias=-0.055s -> 1st key ~103.58s (NOT 103.18s)
        self.assertAlmostEqual(downs[0][1] - 102.808, 0.775, delta=0.03)
        self.assertAlmostEqual(downs[3][1] - 102.808, 2.375, delta=0.03)

    def test_mid_song_play_entry_never_calibrates_first_observed_listen(self) -> None:
        # Entering mid-song on PLAY: subsequent LISTEN round has rounds == 0 when finishing,
        # yet must NOT be treated as a truncated countdown Round 1 even if offsets look shifted.
        res, events = self._run_scheduler_scenario(
            initial_phase="PLAY",
            listen_start=101.50,
            listen_end=104.30,
            play_end=107.10,
            note_windows=[
                (0.43, 0.70, "W"),
                (1.23, 1.50, "D"),
                (1.63, 1.90, "A"),
                (2.03, 2.30, "W"),
            ],
        )
        self.assertEqual(res.rounds, 1)
        self.assertEqual(res.notes_played, 4)
        self.assertAlmostEqual(res.avg_bar_sec, 2.80, delta=0.04)
        downs = [(vk, ts) for kind, vk, ts in events if kind == "down"]
        self.assertAlmostEqual(downs[0][1] - 104.31, 0.375, delta=0.04)


if __name__ == "__main__":
    unittest.main()
