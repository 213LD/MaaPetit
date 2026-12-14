"""Offline regression tests for rhythm challenge vision and beat-replay timing."""
from __future__ import annotations

import unittest
from types import SimpleNamespace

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


if __name__ == "__main__":
    unittest.main()
