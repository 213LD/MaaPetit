from __future__ import annotations

import unittest
from types import SimpleNamespace

import numpy as np

from maapetit.agent.action import coastal_fishing as cf
from maapetit.agent.coastal_vision import FishShadow


def _fish(cx: float, cy: float, dist: float = 300.0) -> FishShadow:
    return FishShadow(cx, cy, 500, 40.0, (int(cx) - 20, int(cy) - 15, 40, 30), dist)


class CoastalSprintFishHelperTests(unittest.TestCase):
    def test_sprint_blocked_by_fish_uses_approach_distance_while_sprinting(self) -> None:
        self.assertFalse(
            cf._sprint_blocked_by_fish(450.0, currently_sprinting=True, approach_px=400.0)
        )
        self.assertTrue(
            cf._sprint_blocked_by_fish(400.0, currently_sprinting=True, approach_px=400.0)
        )
        # 已经停下后保持 515 迟滞带，避免刚起步又刹。
        self.assertTrue(cf._sprint_blocked_by_fish(515.0, currently_sprinting=False))
        self.assertFalse(cf._sprint_blocked_by_fish(516.0, currently_sprinting=False))

    def test_fish_shore_target_returns_inland_point_and_skips_pier(self) -> None:
        ocean = np.zeros((720, 1280), dtype=np.uint8)
        ocean[:, :600] = 255  # 左侧海，右侧岸
        fish = _fish(300.0, 300.0, dist=300.0)
        result = cf._fish_shore_target(ocean, fish)
        self.assertIsNotNone(result)
        perp, target_x, _target_y = result
        self.assertGreater(perp, 280.0)
        self.assertLess(perp, 320.0)
        self.assertGreater(target_x, 600.0)  # 往内陆退，不是水线 600

        pier = np.zeros_like(ocean)
        pier[250:350, 590:640] = 255
        pier_result = cf._fish_shore_target(ocean, fish, pier_mask=pier)
        self.assertIsNotNone(pier_result)
        _pier_perp, pier_target_x, pier_target_y = pier_result
        self.assertEqual(int(pier[int(round(pier_target_y)), int(round(pier_target_x))]), 0)

    def test_sprint_sync_recovers_after_game_cancels_sprint(self) -> None:
        class _Adapter:
            def __init__(self) -> None:
                self.bindings = {"sprint": SimpleNamespace(kind="key", code=0xA0)}
                self.presses: list[int] = []

            def foreground(self) -> bool:
                return True

            def _down(self, binding) -> None:
                self.presses.append(int(binding.code))

            def _up(self, binding) -> None:
                return None

            def release(self) -> None:
                return None

            def release_key(self, code: int) -> None:
                return None

        adapter = _Adapter()
        runtime = SimpleNamespace(stopped=False, log=lambda *_a, **_kw: None)
        syncer = cf._PatrolSprintSync(runtime, adapter)

        def sprinting(_frame: object) -> bool:
            return False

        frames = [object() for _ in range(5)]
        self.assertTrue(
            syncer.sync(
                frames[0], 1.0, want=True, is_sprinting_fn=sprinting, sleep_fn=lambda _s: None
            )
        )
        # 游戏侧自动取消疾跑后，前两帧先观察，第三帧强制重同步。
        self.assertFalse(
            syncer.sync(
                frames[1], 4.0, want=True, is_sprinting_fn=sprinting, sleep_fn=lambda _s: None
            )
        )
        self.assertFalse(
            syncer.sync(
                frames[2], 4.1, want=True, is_sprinting_fn=sprinting, sleep_fn=lambda _s: None
            )
        )
        self.assertTrue(
            syncer.sync(
                frames[3], 5.0, want=True, is_sprinting_fn=sprinting, sleep_fn=lambda _s: None
            )
        )
        self.assertEqual(len(adapter.presses), 2)


if __name__ == "__main__":
    unittest.main()
