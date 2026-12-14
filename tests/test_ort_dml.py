"""DirectML 可选开关的离线单测（不依赖真实显卡/DLL）。"""

import json
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from maapetit.agent import ort_ctypes


class TestDmlGating(unittest.TestCase):
    def test_dml_disabled_by_default(self):
        with patch.dict(os.environ, {"MAAPETIT_ORT_DML": ""}):
            os.environ.pop("MAAPETIT_ORT_DML", None)
            self.assertFalse(ort_ctypes._dml_enabled())

    def test_dml_enabled_by_env(self):
        with patch.dict(os.environ, {"MAAPETIT_ORT_DML": "1"}):
            self.assertTrue(ort_ctypes._dml_enabled())

    def test_dml_explicit_disable(self):
        with patch.dict(os.environ, {"MAAPETIT_ORT_DML": "0"}):
            self.assertFalse(ort_ctypes._dml_enabled())

    def test_ui_switch_supplies_task_setting_and_env_can_override(self):
        root = Path(__file__).resolve().parents[1]
        config = json.loads((root / "options/Runtime.json").read_text(encoding="utf-8"))
        self.assertIn("DirectMLAcceleration", config["global_option"])
        self.assertIn("DirectMLAcceleration", config["setting"][0]["option"])
        option = config["option"]["DirectMLAcceleration"]
        self.assertEqual(option["default_case"], "No")
        from maapetit.agent import task_control

        carriers = json.loads((root / "resource/pipeline/runtime_options.json").read_text(encoding="utf-8"))
        self.assertFalse(carriers["MaaPetit_DirectMLAcceleration"]["custom_action_param"]["enabled"])
        for case in option["cases"]:
            params = case["pipeline_override"]["MaaPetit_DirectMLAcceleration"]["custom_action_param"]
            context = SimpleNamespace(get_node_data=lambda _name: {"action": {"param": {"custom_action_param": params}}})
            foreground = task_control.ForegroundSession(context)
            with patch.object(task_control, "active_session", return_value=foreground), patch.dict(os.environ, {"MAAPETIT_ORT_DML": ""}):
                self.assertEqual(ort_ctypes._dml_enabled(), case["name"] == "Yes")
                with patch.dict(os.environ, {"MAAPETIT_ORT_DML": "0"}):
                    self.assertFalse(ort_ctypes._dml_enabled())

    def test_switch_does_not_reuse_model_from_other_backend(self):
        from maapetit.agent import coastal_ai

        cpu = SimpleNamespace(ready=True)
        gpu = SimpleNamespace(ready=True)
        with patch.object(coastal_ai, "_FISH_DETECTORS", {}), patch.object(
            coastal_ai, "FishDetectorAI", side_effect=(cpu, gpu),
        ) as load, patch.object(coastal_ai, "_dml_enabled", side_effect=(False, True, False)):
            self.assertIs(coastal_ai.get_fish_detector(), cpu)
            self.assertIs(coastal_ai.get_fish_detector(), gpu)
            self.assertIs(coastal_ai.get_fish_detector(), cpu)
            self.assertEqual(load.call_count, 2)

    def test_device_candidates_default_zero_first(self):
        with patch.dict(os.environ, {"MAAPETIT_DML_DEVICE": ""}):
            os.environ.pop("MAAPETIT_DML_DEVICE", None)
            cands = ort_ctypes._dml_device_candidates()
        self.assertEqual(cands[0], 0)
        self.assertEqual(len(cands), len(set(cands)))

    def test_device_candidates_respects_env(self):
        with patch.dict(os.environ, {"MAAPETIT_DML_DEVICE": "2"}):
            cands = ort_ctypes._dml_device_candidates()
        self.assertEqual(cands[0], 2)

    def test_device_candidates_excludes_software_fallback_when_dxgi_succeeds(self):
        with (
            patch.dict(os.environ, {"MAAPETIT_DML_DEVICE": ""}),
            patch.object(ort_ctypes, "_dxgi_hardware_adapters", return_value=[0]),
        ):
            os.environ.pop("MAAPETIT_DML_DEVICE", None)
            self.assertEqual(ort_ctypes._dml_device_candidates(), [0])


if __name__ == "__main__":
    unittest.main()
