from __future__ import annotations

import json
import tempfile
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

import cv2
import numpy as np

from maapetit.agent.daily.exploration import ARROW_ROI, DialogueDetector, Exploration, QUOTE_ROI
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent import fishing_vision as fv_mod
from maapetit.agent.game_view import (
    DisplayProfile,
    GameFrameSizeError,
    anchor_roi,
    click_hud,
    click_panel,
    hud_roi,
    hud_x,
    panel_roi,
    panel_x,
    parse_game_frame,
    require_game_frame,
    scale_bottom_anchored_roi,
)
from maapetit.agent.jump_vision import has_jump_prompt
from maapetit.agent.vision import anisotropic_scale, prepared_template

ROOT = Path(__file__).resolve().parents[1]


class TestDisplayProfiles(unittest.TestCase):
    def setUp(self):
        manifest = json.loads((ROOT / "options" / "Runtime.json").read_text(encoding="utf-8"))
        self.option = manifest["option"]["GameDisplayProfile"]
        self.assertIn("GameDisplayProfile", manifest["global_option"])

    def make_context(self, capture, profile):
        job = Mock(succeeded=True)
        job.wait.return_value = job
        controller = SimpleNamespace(
            post_screencap=Mock(return_value=job),
            cached_image=capture,
            post_click=Mock(return_value=job),
        )
        if profile is None:
            nodes = {}
        else:
            case = next(item for item in self.option["cases"] if item["name"] == profile)
            nodes = {
                name: {"action": {"type": "Custom", "param": override}}
                for name, override in case["pipeline_override"].items()
            }
        return SimpleNamespace(
            get_node_data=nodes.get,
            tasker=SimpleNamespace(controller=controller, stopping=False),
        )

    def test_module_click_helpers_delegate_to_runtime_when_available(self):
        runtime = SimpleNamespace(
            _click_capture=object(),
            click_panel=Mock(return_value=True),
            click_hud=Mock(return_value=True),
            click=Mock(return_value=True),
        )
        self.assertTrue(click_panel(runtime, 368, 128, post_delay=0.2))
        self.assertTrue(click_hud(runtime, 1127, 31, post_delay=0.2))
        runtime.click_panel.assert_called_once_with(368, 128, post_delay=0.2)
        runtime.click_hud.assert_called_once_with(1127, 31, post_delay=0.2)
        runtime.click.assert_not_called()

    def test_default_keeps_reference_and_auto_detects_16x10(self):
        self.assertEqual(self.option["default_case"], DisplayProfile.WINDOWED)
        frame = np.full((720, 1280, 3), 60, dtype=np.uint8)
        runtime = Runtime(self.make_context(frame, profile=None))
        self.assertIs(runtime.capture(), frame)
        runtime.click(640, 620, post_delay=0)
        runtime.controller.post_click.assert_called_once_with(640, 620)
        self.assertEqual(runtime.display_profile, DisplayProfile.WINDOWED)

        # A 16:10 capture under the default option is now classified from the frame
        # itself instead of aborting the task with a hint.
        runtime.controller.cached_image = np.full((720, 1152, 3), 60, dtype=np.uint8)
        self.assertEqual(runtime.capture().shape, (720, 1280, 3))
        # The configured option stays authoritative for the agent; only the geometry
        # inferred from this frame changes. The client writes the option at connect / flow start.
        self.assertEqual(runtime.display_profile, DisplayProfile.WINDOWED)
        self.assertEqual(runtime.frame_viewport.detected_profile, DisplayProfile.FULLSCREEN)
        self.assertAlmostEqual(runtime.capture_vertical_scale, 0.9, places=3)

    def test_fullscreen_normalizes_native_capture_and_inverse_maps_click(self):
        capture = np.full((720, 1152, 3), 60, dtype=np.uint8)
        runtime = Runtime(self.make_context(capture, profile=DisplayProfile.FULLSCREEN))
        self.assertEqual(runtime.capture().shape, (720, 1280, 3))
        self.assertAlmostEqual(runtime.capture_vertical_scale, 0.9)
        runtime.click(640, 620, post_delay=0)
        runtime.controller.post_click.assert_called_once_with(576, 620)

    def test_fullscreen_letterbox_resident_click_keeps_content_offset(self):
        capture = np.zeros((800, 1280, 3), dtype=np.uint8)
        capture[40:760] = 60
        assist = Exploration(self.make_context(capture, profile=DisplayProfile.FULLSCREEN))
        frame = assist._capture_assist()
        self.assertIsNotNone(frame)
        self.assertTrue(np.all(frame == 60))
        self.assertEqual(assist.capture_vertical_scale, 1)
        adapter = SimpleNamespace(click_window_pos=Mock(return_value=True))
        self.assertTrue(assist._click_point(adapter, (640, 620), foreground=False))
        adapter.click_window_pos.assert_called_once_with(
            640, 660, assist._assist_pause, seconds=0.05, ref_size=(1280, 800),
        )

    def test_fullscreen_letterbox_tolerates_corner_and_center_hud_overlay(self):
        for hud_slice in (slice(0, 220), slice(930, 1152), slice(450, 680)):
            capture = np.zeros((720, 1152, 3), dtype=np.uint8)
            capture[36:684] = 80
            # Simulate bright GPU/FPS HUD text drawn over part of the top letterbox bar.
            capture[4:30, hud_slice] = 220
            viewport = require_game_frame(capture, DisplayProfile.FULLSCREEN)
            self.assertEqual(viewport.top, 36)
            self.assertEqual(viewport.height, 648)
            self.assertAlmostEqual(viewport.vertical_scale, 1.0)

    def test_fullscreen_letterbox_rejects_wide_or_scattered_bright_content_in_bars(self):
        # Wide bright region (>30% width) in the top bar must stay native 16:10.
        wide_top = np.zeros((720, 1152, 3), dtype=np.uint8)
        wide_top[36:684] = 80
        wide_top[0:35, 0:460] = 180
        vp_wide = require_game_frame(wide_top, DisplayProfile.FULLSCREEN)
        self.assertEqual(vp_wide.top, 0)
        self.assertEqual(vp_wide.height, 720)
        self.assertAlmostEqual(vp_wide.vertical_scale, 0.9)

        # Scattered bright markers across the entire top bar must not pass as a letterbox bar.
        scattered = np.zeros((720, 1152, 3), dtype=np.uint8)
        scattered[36:684] = 80
        for x in range(40, 1120, 120):
            scattered[10:24, x : x + 24] = 200
        vp_scattered = require_game_frame(scattered, DisplayProfile.FULLSCREEN)
        self.assertEqual(vp_scattered.top, 0)
        self.assertEqual(vp_scattered.height, 720)
        self.assertAlmostEqual(vp_scattered.vertical_scale, 0.9)

    def test_fullscreen_accepts_reference_capture_and_rejects_unrelated_aspect(self):
        reference_frame = np.full((720, 1280, 3), 60, dtype=np.uint8)
        self.assertIs(require_game_frame(reference_frame, DisplayProfile.FULLSCREEN).normalize(reference_frame),
                      reference_frame)
        with self.assertRaises(GameFrameSizeError):
            require_game_frame(np.zeros((720, 960, 3), dtype=np.uint8), DisplayProfile.FULLSCREEN)

    def test_jump_prompt_near_bottom_of_fullscreen_search_region(self):
        frame = np.full((720, 1280, 3), (46, 92, 117), dtype=np.uint8)
        cv2.circle(frame, (1220, 502), 27, (51, 191, 242), -1)
        self.assertTrue(has_jump_prompt(frame))
        capture = cv2.warpAffine(
            frame, np.float32([[2, 0, 0], [0, 2, 160]]), (2560, 1600),
            borderMode=cv2.BORDER_REPLICATE,
        )
        viewport = require_game_frame(capture, DisplayProfile.FULLSCREEN)
        self.assertTrue(has_jump_prompt(viewport.normalize(capture), vertical_scale=viewport.vertical_scale))
        frame[:] = (46, 92, 117)
        self.assertFalse(has_jump_prompt(frame, vertical_scale=viewport.vertical_scale))

    @staticmethod
    def _compose_dialogue_16x9(
        detector: DialogueDetector,
        *,
        arrow_name: str | None = None,
        waiting_dots: bool = False,
        choice_pill: bool = False,
    ) -> np.ndarray:
        frame = np.full((720, 1280, 3), (60, 90, 70), dtype=np.uint8)
        frame[520:685, 350:938] = (212, 234, 236)
        frame[570:595, 420:760] = (55, 65, 80)

        def _paste(tpl: tuple[str, np.ndarray, np.ndarray], x: int, y: int) -> None:
            _, bgr, alpha = tpl
            th, tw = bgr.shape[:2]
            af = (alpha.astype(np.float32) / 255.0)[:, :, None]
            dst = frame[y : y + th, x : x + tw].astype(np.float32)
            frame[y : y + th, x : x + tw] = np.clip(bgr.astype(np.float32) * af + dst * (1.0 - af), 0, 255).astype(np.uint8)

        assert detector._quote_template is not None
        qx, qy, _, _ = QUOTE_ROI
        _paste(detector._quote_template, qx + 16, qy + 10)
        if arrow_name is not None:
            tpl = next(item for item in detector._arrow_templates if item[0] == arrow_name)
            ax, ay, _, _ = ARROW_ROI
            _paste(tpl, ax + 14, ay + 11)
        if waiting_dots:
            for dx in (616, 636, 656):
                frame[672:682, dx : dx + 10] = (90, 190, 235)
        if choice_pill:
            # 32px tall charcoal choice pill shrinks to ~29px in 16:10 native (0.9x).
            frame[320:352, 920:1120] = (42, 46, 53)
            frame[330:342, 950:1030] = (235, 235, 235)
        return frame

    @staticmethod
    def _to_native_16x10_capture(frame_16x9: np.ndarray) -> np.ndarray:
        """Simulate Unity MatchWidth (0.9x) bottom-anchored UI inside native 1152x720."""
        ui_h = round(frame_16x9.shape[0] * 0.9)
        ui = cv2.resize(frame_16x9, (1152, ui_h), interpolation=cv2.INTER_AREA)
        raw = np.full((720, 1152, 3), (60, 90, 70), dtype=np.uint8)
        raw[720 - ui_h : 720, :] = ui
        return raw

    def test_dialogue_detector_handles_native_16x10_fullscreen_states(self):
        detector_base = DialogueDetector()
        if not detector_base.ready or detector_base._quote_template is None:
            self.skipTest("dialogue templates missing")

        # Typing (new-fish bubble), teardrop (cream & gold), waiting dots, and choice pill.
        cases = [
            ("typing", dict()),
            ("teardrop", dict(arrow_name="continue_cream.png")),
            ("teardrop", dict(arrow_name="continue_gold.png")),
            ("waiting", dict(waiting_dots=True)),
            ("choice", dict(choice_pill=True)),
        ]
        for expected_kind, kwargs in cases:
            frame_16x9 = self._compose_dialogue_16x9(detector_base, **kwargs)
            raw_16x10 = self._to_native_16x10_capture(frame_16x9)
            runtime = Runtime(self.make_context(raw_16x10, profile=DisplayProfile.FULLSCREEN))
            norm_16x10 = runtime.capture()
            self.assertAlmostEqual(runtime.capture_vertical_scale, 0.9)

            detector = DialogueDetector(vertical_scale_fn=lambda: runtime.capture_vertical_scale)
            hit = detector.detect(norm_16x10, include_waiting=True)
            self.assertIsNotNone(hit, f"expected {expected_kind} hit in native 16:10")
            assert hit is not None
            self.assertEqual(hit.kind, expected_kind)
            if expected_kind == "waiting":
                self.assertIsNone(detector.detect(norm_16x10, include_waiting=False))

    def test_ultrawide_viewport_reports_horizontal_squeeze_only(self):
        self.assertIn("Ultrawide", [case["name"] for case in self.option["cases"]])
        for size, expected in (
            ((3440, 1440), 1280 / 3440 * 1440 / 720),
            ((2560, 1080), 1280 / 2560 * 1080 / 720),
        ):
            viewport = require_game_frame(
                np.full((size[1], size[0], 3), 60, dtype=np.uint8), DisplayProfile.ULTRAWIDE,
            )
            self.assertAlmostEqual(viewport.horizontal_scale, expected, places=3)
            self.assertAlmostEqual(viewport.vertical_scale, 1.0, places=6)
            self.assertTrue(viewport.is_ultrawide)

    def test_ultrawide_normalizes_and_keeps_edge_and_center_clicks(self):
        capture = np.full((1440, 3440, 3), 60, dtype=np.uint8)
        runtime = Runtime(self.make_context(capture, profile=DisplayProfile.ULTRAWIDE))
        self.assertEqual(runtime.capture().shape, (720, 1280, 3))
        self.assertAlmostEqual(runtime.capture_horizontal_scale, 1280 / 3440 * 1440 / 720, places=3)
        # Left edge, center and right edge all map onto the full ultrawide frame.
        runtime.click(4, 360, post_delay=0)
        runtime.click(640, 360, post_delay=0)
        runtime.click(1275, 360, post_delay=0)
        clicks = [call.args for call in runtime.controller.post_click.call_args_list]
        self.assertEqual(clicks[0], (11, 720))
        self.assertEqual(clicks[1], (1720, 720))
        self.assertEqual(clicks[2], (3427, 720))

    def test_ultrawide_round_trips_reference_coordinates(self):
        viewport = require_game_frame(
            np.full((1440, 3440, 3), 60, dtype=np.uint8), DisplayProfile.ULTRAWIDE,
        )
        for point in ((0, 0), (640, 360), (1279, 719), (1150, 24)):
            self.assertEqual(viewport.to_reference(*viewport.to_capture(*point)), point)

    def test_pillarboxed_16x9_inside_wide_window_is_cropped(self):
        capture = np.zeros((1440, 3440, 3), dtype=np.uint8)
        capture[:, 440:3000] = 60
        for profile in (DisplayProfile.WINDOWED, DisplayProfile.ULTRAWIDE):
            viewport, content = parse_game_frame(capture, profile)
            self.assertEqual(viewport.content_size, (2560, 1440))
            self.assertEqual(viewport.left, 440)
            self.assertEqual(viewport.frame_size, (3440, 1440))
            self.assertAlmostEqual(viewport.horizontal_scale, 1.0, places=6)
            # The frame is returned untouched; normalize() performs the only crop.
            self.assertEqual(content.shape, capture.shape)
            normalized = viewport.normalize(content)
            self.assertEqual(normalized.shape[:2], (720, 1280))
            np.testing.assert_array_equal(normalized[0, 0], capture[0, 440])
            np.testing.assert_array_equal(normalized[0, -1], capture[0, 2999])
            self.assertEqual(viewport.to_capture(0, 0), (440, 0))
            self.assertEqual(viewport.to_capture(1279, 719), (2998, 1438))
            self.assertEqual(viewport.to_reference(440, 0), (0, 0))
            self.assertEqual(viewport.to_reference(2998, 1438), (1279, 719))

    def test_pillarboxed_runtime_capture_uses_one_crop_and_raw_frame_size(self):
        capture = np.zeros((1440, 3440, 3), dtype=np.uint8)
        capture[:, 440:3000] = 60
        runtime = Runtime(self.make_context(capture, profile=DisplayProfile.WINDOWED))
        frame = runtime.capture()
        self.assertEqual(frame.shape, (720, 1280, 3))
        np.testing.assert_array_equal(frame, np.full((720, 1280, 3), 60, dtype=np.uint8))
        viewport = runtime.frame_viewport
        self.assertEqual(viewport.frame_size, (3440, 1440))
        self.assertEqual(viewport.to_capture(0, 0), (440, 0))
        self.assertEqual(viewport.to_capture(1279, 719), (2998, 1438))

    def test_macos_windowed_titlebar_is_cropped_and_click_mapped(self):
        # 1280x720 game client + 32pt macOS titlebar -> 1280x752, normalized to 1226x720.
        # Cover both dark and light themes with left traffic-light dots, top border
        # highlight, bottom separator, and centered "Petit Planet" title text.
        import cv2

        for bg, fg, border in ((34, 235, 90), (242, 30, 190)):
            capture = np.full((720, 1226, 3), 120, dtype=np.uint8)
            capture[:30, :] = bg
            capture[0, :] = border
            capture[29, :] = border
            # Left traffic-light buttons (red, yellow, green)
            capture[10:20, 14:24] = (60, 60, 240)
            capture[10:20, 34:44] = (60, 200, 240)
            capture[10:20, 54:64] = (80, 200, 80)
            # Centered title text inside [35%, 65%]
            cv2.putText(
                capture, "Petit Planet", (540, 21),
                cv2.FONT_HERSHEY_SIMPLEX, 0.6, (fg, fg, fg), 2, cv2.LINE_AA,
            )
            capture[30:, :] = np.arange(1226, dtype=np.uint8)[None, :, None]
            viewport, content = parse_game_frame(capture, DisplayProfile.WINDOWED)
            self.assertEqual(viewport.frame_size, (1226, 720))
            self.assertEqual(viewport.top, 30)
            self.assertEqual(viewport.content_size, (1226, 690))
            self.assertEqual(viewport.detected_profile, DisplayProfile.WINDOWED)
            normalized = viewport.normalize(content)
            self.assertEqual(normalized.shape[:2], (720, 1280))
            self.assertEqual(viewport.to_capture(0, 0), (0, 30))
            self.assertEqual(viewport.to_capture(1279, 719), (1225, 719))
            self.assertEqual(viewport.to_reference(0, 30), (0, 0))

    def test_non_uniform_top_scene_is_not_mistaken_for_titlebar(self):
        # Textured top scene in [0.96, 0.985] stays uncropped as plain 16:9.
        rng = np.random.default_rng(7)
        textured_1240 = rng.integers(0, 256, size=(720, 1240, 3), dtype=np.uint8)
        viewport, _ = parse_game_frame(textured_1240, DisplayProfile.WINDOWED)
        self.assertEqual(viewport.top, 0)
        self.assertEqual(viewport.content_size, (1240, 720))

        # Textured 1226x720 (outside 16:9 tolerance) must reject with GameFrameSizeError.
        textured_1226 = rng.integers(0, 256, size=(720, 1226, 3), dtype=np.uint8)
        with self.assertRaises(GameFrameSizeError):
            parse_game_frame(textured_1226, DisplayProfile.WINDOWED)

    def test_dark_scene_edges_are_not_mistaken_for_pillarbox(self):
        for bar in (500, 760):
            capture = np.full((1440, 3440, 3), 60, dtype=np.uint8)
            capture[:, :bar] = 0
            capture[:, 3440 - bar:] = 0
            viewport, _ = parse_game_frame(capture, DisplayProfile.ULTRAWIDE)
            self.assertEqual(viewport.left, 0)
            self.assertEqual(viewport.content_size, (3440, 1440))

    def test_one_sided_dark_region_is_scene_content_not_pillarbox(self):
        capture = np.full((1440, 3440, 3), 60, dtype=np.uint8)
        capture[:, :600] = 0
        viewport, _ = parse_game_frame(capture, DisplayProfile.ULTRAWIDE)
        self.assertEqual(viewport.left, 0)
        self.assertEqual(viewport.content_size, (3440, 1440))

    def test_ultrawide_is_auto_detected_under_windowed(self):
        """The configured option is a hint: the frame's own aspect decides the geometry."""
        viewport = require_game_frame(
            np.full((1440, 3440, 3), 60, dtype=np.uint8), DisplayProfile.WINDOWED,
        )
        self.assertTrue(viewport.is_ultrawide)
        self.assertEqual(viewport.detected_profile, DisplayProfile.ULTRAWIDE)

    def test_super_ultrawide_reports_an_actionable_message(self):
        """32:9 and wider stay unsupported, and say so instead of silently mis-clicking."""
        for size in ((5120, 1440), (3840, 1080)):
            with self.assertRaisesRegex(GameFrameSizeError, "32:9"):
                require_game_frame(
                    np.full((size[1], size[0], 3), 60, dtype=np.uint8), DisplayProfile.ULTRAWIDE,
                )

    def test_anisotropic_scale_squeezes_only_width(self):
        image = np.zeros((40, 60, 3), dtype=np.uint8)
        squashed = anisotropic_scale(image, 1.0, 0.7442)
        self.assertEqual(squashed.shape[:2], (40, round(60 * 0.7442)))
        self.assertIs(anisotropic_scale(image), image)

    def test_fishing_bite_templates_follow_horizontal_squeeze(self):
        plain = fv_mod.FishingVision()
        squeezed = fv_mod.FishingVision(horizontal_scale_fn=lambda: 0.75)
        squeezed._sync_horizontal_scale()
        self.assertTrue(plain._bite_templates)
        self.assertEqual(len(plain._bite_templates), len(squeezed._bite_templates))
        for (scale, plain_tpl), (squeezed_scale, squeezed_tpl) in zip(
            plain._bite_templates, squeezed._bite_templates
        ):
            self.assertEqual(scale, squeezed_scale)
            self.assertEqual(plain_tpl.shape[0], squeezed_tpl.shape[0])
        self.assertLess(
            max(tpl.shape[1] for _, tpl in squeezed._bite_templates),
            max(tpl.shape[1] for _, tpl in plain._bite_templates),
        )

    def test_template_scale_x_recovers_horizontally_squashed_glyph(self):
        glyph = np.zeros((40, 60, 3), dtype=np.uint8)
        glyph[:, :] = (30, 30, 30)
        cv2.rectangle(glyph, (4, 4), (55, 35), (240, 240, 240), -1)
        cv2.circle(glyph, (30, 20), 9, (30, 30, 30), -1)
        squashed = cv2.resize(glyph, (round(60 * 0.7442), 40), interpolation=cv2.INTER_AREA)
        frame = np.full((720, 1280, 3), 20, dtype=np.uint8)
        frame[300:340, 1100:1100 + squashed.shape[1]] = squashed
        crop = frame[290:350, 1090:1160]

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "glyph.png"
            self.assertTrue(cv2.imwrite(str(path), glyph))
            exact = prepared_template(path).image
            shrunk = prepared_template(path, scale_x=0.7442).image
            self.assertEqual(shrunk.shape[1], round(60 * 0.7442))
            score_exact = float(cv2.matchTemplate(crop, exact, cv2.TM_CCOEFF_NORMED).max())
            score_shrunk = float(cv2.matchTemplate(crop, shrunk, cv2.TM_CCOEFF_NORMED).max())
        self.assertGreater(score_shrunk, 0.9)
        self.assertGreater(score_shrunk, score_exact + 0.05)

    def test_recognize_catch_info_scales_dialogue_roi_only_for_non_unit_vertical_scale(self):
        seen_rois: list[tuple[int, int, int, int]] = []
        dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        def _fake_ocr(*, roi, frame=None):
            seen_rois.append(tuple(roi))
            return [SimpleNamespace(text="第一次钓到了薄荷炫彩灯鱼。", box=(400, 580, 300, 24), score=0.95)]

        rt_16x9 = SimpleNamespace(capture_vertical_scale=1.0, ocr=_fake_ocr)
        info_16x9 = fv_mod.recognize_catch_info(rt_16x9, dialogue_frame=dummy_frame, live_fallback=False)
        self.assertEqual(info_16x9.name, "薄荷炫彩灯鱼")
        self.assertEqual(seen_rois[-1], fv_mod.DIALOGUE_TEXT_ROI)

        rt_16x10 = SimpleNamespace(capture_vertical_scale=0.9, ocr=_fake_ocr)
        info_16x10 = fv_mod.recognize_catch_info(rt_16x10, dialogue_frame=dummy_frame, live_fallback=False)
        self.assertEqual(info_16x10.name, "薄荷炫彩灯鱼")
        self.assertEqual(seen_rois[-1], scale_bottom_anchored_roi(fv_mod.DIALOGUE_TEXT_ROI, 0.9, pad_y=4))
        self.assertGreater(seen_rois[-1][1], fv_mod.DIALOGUE_TEXT_ROI[1])


if __name__ == "__main__":
    unittest.main()

class TestUltrawideAnchorMapping(unittest.TestCase):
    """Panels sit in the centred 16:9 band; HUD keeps its distance to the screen edge."""

    H_SCALE = 0.7442  # 3440x1440

    def test_panel_points_move_towards_the_centre(self):
        self.assertEqual(panel_x(640, self.H_SCALE), 640)
        self.assertEqual(panel_x(830, self.H_SCALE), 781)
        self.assertEqual(panel_x(326, self.H_SCALE), 406)
        # Symmetric around the centre.
        self.assertAlmostEqual(panel_x(0, self.H_SCALE) - 640, 640 - panel_x(1280, self.H_SCALE), delta=1)

    def test_hud_points_move_towards_the_nearest_edge(self):
        self.assertEqual(hud_x(0, self.H_SCALE), 0)
        self.assertEqual(hud_x(1280, self.H_SCALE), 1280)
        self.assertEqual(hud_x(1202, self.H_SCALE), 1222)
        self.assertEqual(hud_x(1222, self.H_SCALE), 1237)

    def test_mapping_is_identity_at_16x9(self):
        for x in (0, 326, 640, 830, 1222, 1280):
            self.assertEqual(panel_x(x, 1.0), x)
            self.assertEqual(hud_x(x, 1.0), x)

    def test_anchor_roi_covers_every_interpretation(self):
        # A tight panel ROI: the raw and HUD readings both miss part of the target, so the
        # union must span from the HUD reading to the panel reading.
        left, _y, width, _h = anchor_roi((830, 340, 50, 180), self.H_SCALE)
        self.assertLessEqual(left, panel_x(830, self.H_SCALE))
        self.assertGreaterEqual(left + width, panel_x(880, self.H_SCALE))
        # A generous edge ROI stays generous.
        self.assertEqual(anchor_roi((0, 0, 1280, 720), self.H_SCALE), (0, 0, 1280, 720))

    def test_panel_and_hud_roi_disagree_but_anchor_roi_is_a_superset(self):
        roi = (1202, 640, 44, 55)
        panel = panel_roi(roi, self.H_SCALE)
        hud = hud_roi(roi, self.H_SCALE)
        self.assertNotEqual(panel[0], hud[0])
        merged = anchor_roi(roi, self.H_SCALE)
        for candidate in (roi, panel, hud):
            self.assertLessEqual(merged[0], candidate[0])
            self.assertGreaterEqual(merged[0] + merged[2], candidate[0] + candidate[2])

    def test_hardcoded_clicks_use_the_right_anchor(self):
        clicks: list[tuple[int, int]] = []

        class _Runtime:
            frame_viewport = None

            def click(self, x, y, *, post_delay=0.45):
                clicks.append((x, y))
                return True

        runtime = _Runtime()
        runtime.frame_viewport = require_game_frame(
            np.full((1440, 3440, 3), 60, dtype=np.uint8), DisplayProfile.ULTRAWIDE,
        )
        # The phone's mail icon: centred panel, so it sits at 1176 in the capture, not 989.
        self.assertTrue(click_panel(runtime, 368, 615))
        self.assertEqual(clicks[-1], (panel_x(368, runtime.frame_viewport.horizontal_scale), 615))
        # The top-right close X: edge-anchored, so it moves outwards.
        self.assertTrue(click_hud(runtime, 1222, 40))
        self.assertEqual(clicks[-1], (hud_x(1222, runtime.frame_viewport.horizontal_scale), 40))

    def test_search_roi_expands_only_on_ultrawide(self):
        runtime = Runtime.__new__(Runtime)
        runtime.frame_viewport = require_game_frame(
            np.full((1440, 3440, 3), 60, dtype=np.uint8), DisplayProfile.ULTRAWIDE,
        )
        expanded = runtime._search_roi((830, 340, 50, 180), "auto")
        self.assertLess(expanded[0], 830)
        self.assertEqual(runtime._search_roi((830, 340, 50, 180), "world"), [830, 340, 50, 180])

        runtime.frame_viewport = None
        self.assertEqual(runtime._search_roi((830, 340, 50, 180), "auto"), [830, 340, 50, 180])


class TestDisplayConfigIsReadOnly(unittest.TestCase):
    """The agent reads the option the app saved; it never rewrites it during recognition."""

    def test_capture_does_not_adopt_or_persist_a_different_profile(self):
        manifest = json.loads((ROOT / "options" / "Runtime.json").read_text(encoding="utf-8"))
        option = manifest["option"]["GameDisplayProfile"]
        case = next(item for item in option["cases"] if item["name"] == DisplayProfile.WINDOWED)
        nodes = {
            name: {"action": {"type": "Custom", "param": override}}
            for name, override in case["pipeline_override"].items()
        }
        capture = np.full((1440, 3440, 3), 60, dtype=np.uint8)
        job = Mock(succeeded=True)
        job.wait.return_value = job
        context = SimpleNamespace(
            get_node_data=nodes.get,
            tasker=SimpleNamespace(
                controller=SimpleNamespace(
                    post_screencap=Mock(return_value=job),
                    cached_image=capture,
                    post_click=Mock(return_value=job),
                ),
                stopping=False,
            ),
        )
        runtime = Runtime(context)
        runtime.capture()
        self.assertEqual(runtime.display_profile, DisplayProfile.WINDOWED)
        self.assertEqual(runtime.frame_viewport.detected_profile, DisplayProfile.ULTRAWIDE)
        self.assertFalse(hasattr(runtime, "_sync_display_profile"))

class TestUltrawideEndToEnd(unittest.TestCase):
    """Render reference UI into a 21:9 capture using its real anchor.

    The bottom-right cooking controls are pinned to the right screen edge, not to a
    centred 16:9 band. A detector that maps them as a centred panel looks ~160px too
    far left and never sees the button.
    """

    UI_SCALE = 2.0  # 3440x1440
    WIDTH = 3440

    def _capture_from_reference(self, reference: np.ndarray) -> np.ndarray:
        """World/centre content test helper: paste the reference into the centred band."""
        band = round(1280 * self.UI_SCALE)
        left = (self.WIDTH - band) // 2
        capture = np.full((1440, self.WIDTH, 3), (40, 44, 48), dtype=np.uint8)
        capture[:, left:left + band] = cv2.resize(
            reference, (band, 1440), interpolation=cv2.INTER_CUBIC
        )
        return capture

    def _capture_right_edge(self, reference_patch: np.ndarray, x0: int, y0: int) -> np.ndarray:
        """Paste a reference patch at its distance from the right edge, scaled by height."""
        capture = np.full((1440, self.WIDTH, 3), (40, 44, 48), dtype=np.uint8)
        patch = cv2.resize(
            reference_patch,
            (round(reference_patch.shape[1] * self.UI_SCALE),
             round(reference_patch.shape[0] * self.UI_SCALE)),
            interpolation=cv2.INTER_CUBIC,
        )
        right = round(self.WIDTH - (1280 - (x0 + reference_patch.shape[1])) * self.UI_SCALE)
        left = right - patch.shape[1]
        top = round(y0 * self.UI_SCALE)
        capture[top:top + patch.shape[0], left:right] = patch
        return capture

    def test_cook_start_button_is_detected_and_clicked_at_the_right_pixel(self):
        from maapetit.agent.cooking_vision import COOK_START_BTN_ROI, CookingVision

        template = cv2.imdecode(
            np.fromfile(str(ROOT / "resource" / "image" / "exploration" / "cook_start_btn.png"), np.uint8),
            cv2.IMREAD_COLOR,
        )
        self.assertIsNotNone(template)
        bx, by, bw, bh = COOK_START_BTN_ROI
        x0 = bx + (bw - template.shape[1]) // 2
        y0 = by + (bh - template.shape[0]) // 2
        true_centre = (x0 + template.shape[1] // 2, y0 + template.shape[0] // 2)

        capture = self._capture_right_edge(template, x0, y0)
        viewport, _ = parse_game_frame(capture, DisplayProfile.ULTRAWIDE)
        normalized = viewport.normalize(capture)

        # Without squeeze compensation the squeezed glyph no longer matches.
        self.assertIsNone(CookingVision(horizontal_scale_fn=lambda: 1.0).detect_cook_button(normalized))

        hit = CookingVision(
            horizontal_scale_fn=lambda: viewport.horizontal_scale
        ).detect_cook_button(normalized)
        self.assertIsNotNone(hit)
        self.assertEqual(hit.kind, "start")
        self.assertTrue(hit.enabled)
        self.assertGreater(hit.score, 0.9)
        # The click maps back onto the button in the real capture, to the pixel.
        expected = (
            self.WIDTH - (1280 - true_centre[0]) * self.UI_SCALE,
            true_centre[1] * self.UI_SCALE,
        )
        clicked = viewport.to_capture(*hit.click_point)
        self.assertAlmostEqual(clicked[0], expected[0], delta=2)
        self.assertAlmostEqual(clicked[1], expected[1], delta=2)

    def test_idle_rod_icon_is_matched_inside_the_mapped_hud_roi(self):
        from maapetit.agent.fishing_vision import (
            FishingVision, ROD_ACTION_CC_THRESHOLD, ROD_ACTION_ROI,
        )

        icon = cv2.imdecode(
            np.fromfile(str(ROOT / "resource" / "image" / "fishing" / "rod_action_icon.png"), np.uint8),
            cv2.IMREAD_GRAYSCALE,
        )
        self.assertIsNotNone(icon)
        rx, ry, rw, rh = ROD_ACTION_ROI
        x0 = rx + (rw - icon.shape[1]) // 2
        y0 = ry + (rh - icon.shape[0]) // 2
        capture = self._capture_right_edge(np.repeat(icon[:, :, None], 3, axis=2), x0, y0)
        viewport, _ = parse_game_frame(capture, DisplayProfile.ULTRAWIDE)
        normalized = viewport.normalize(capture)

        scaled = FishingVision(horizontal_scale_fn=lambda: viewport.horizontal_scale)
        self.assertGreaterEqual(scaled.rod_action_score(normalized), ROD_ACTION_CC_THRESHOLD)
        # Without the ROI/ template squeeze the icon sits outside the raw 16:9 ROI.
        unscaled = FishingVision(horizontal_scale_fn=lambda: 1.0)
        self.assertLess(unscaled.rod_action_score(normalized), ROD_ACTION_CC_THRESHOLD)

    def test_pickup_prompt_is_found_in_the_centred_band(self):
        from maapetit.agent.daily.exploration import INTERACT_F_ROI, PICKUP_PILL_X, PICKUP_PILL_W, PickupDetector

        f_tpl = cv2.imdecode(
            np.fromfile(str(ROOT / "resource" / "image" / "exploration" / "interact_f.png"), np.uint8),
            cv2.IMREAD_COLOR,
        )
        pill_tpl = cv2.imdecode(
            np.fromfile(str(ROOT / "resource" / "image" / "exploration" / "pickup_text.png"), np.uint8),
            cv2.IMREAD_COLOR,
        )
        self.assertIsNotNone(f_tpl)
        self.assertIsNotNone(pill_tpl)
        reference = np.full((720, 1280, 3), (46, 92, 117), dtype=np.uint8)
        fx, fy0, _fw, _fh = INTERACT_F_ROI
        reference[360:360 + f_tpl.shape[0], fx:fx + f_tpl.shape[1]] = f_tpl
        # The pill is matched in a band around the `[F]` badge's detected centre.
        pill_y = fy0 + 20 + f_tpl.shape[0] // 2 - 17
        reference[pill_y:pill_y + pill_tpl.shape[0], PICKUP_PILL_X:PICKUP_PILL_X + pill_tpl.shape[1]] = pill_tpl
        del PICKUP_PILL_W

        baseline = PickupDetector(horizontal_scale_fn=lambda: 1.0)
        self.assertIsNotNone(baseline.detect(reference))

        capture = self._capture_from_reference(reference)
        viewport, _ = parse_game_frame(capture, DisplayProfile.ULTRAWIDE)
        normalized = viewport.normalize(capture)
        squeezed = PickupDetector(horizontal_scale_fn=lambda: viewport.horizontal_scale)
        hit = squeezed.detect(normalized)
        self.assertIsNotNone(hit)
        self.assertEqual(hit.label, "拾取")

