"""高度阶梯过滤 + 跳跃边（`jump_edges`）与生产 A* 集成的最小闭环测试。

覆盖：0.6 m 台阶必须跳、1.2 m 台阶不可跳（保守）、抽稀不能跨台阶、
高度不可用时优雅退回纯 2D、npz 往返保留高程与跳边。
"""
from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
for p in (str(ROOT), str(ROOT / "agent")):
    if p not in sys.path:
        sys.path.insert(0, p)

from maapetit.agent.navigation.jump_edges import (  # noqa: E402
    JUMP_DOWN_MAX, JUMP_UP_MAX, WALK_STEP_TOL, HeightTerrain, build_grid_terrain, build_jump_edges,
)
from maapetit.agent.navigation.weighted_grid import (  # noqa: E402
    TERRAIN_FLAT, WeightedTraversableGrid, weighted_astar_plan,
)


def _two_level_grid(level_m: float = 0.6, gh: int = 21, gw: int = 41) -> tuple[WeightedTraversableGrid, np.ndarray]:
    """左半低地、右半一个 `level_m` 高的台地，中间一条笔直台阶（0.6 m/格）。"""
    cost = np.ones((gh, gw), dtype=np.float32)
    grid = WeightedTraversableGrid(
        cost=cost, jump_mask=np.zeros((gh, gw), dtype=np.uint8),
        terrain_code=np.full((gh, gw), TERRAIN_FLAT, dtype=np.uint8),
        resolution_px=1, pano_w=gw, pano_h=gh,
    )
    height = np.zeros((gh, gw), dtype=np.float32)
    height[:, gw // 2 :] = np.float32(level_m)
    return grid, height


def _attach(grid: WeightedTraversableGrid, height: np.ndarray) -> None:
    walk = np.isfinite(grid.cost)
    grid.terrain = build_grid_terrain(height, walkable=walk, nav_walkable=walk, grid_shape=grid.shape,
                                      cell_meters=0.6)


class JumpEdgeTests(unittest.TestCase):
    def test_single_level_step_becomes_jump(self) -> None:
        grid, height = _two_level_grid(0.6)
        _attach(grid, height)
        self.assertIsNotNone(grid.terrain)
        path = weighted_astar_plan(grid, (5.5, 10.5), (35.5, 10.5), simplify=True)
        self.assertTrue(path.reachable)
        self.assertGreaterEqual(sum(1 for wp in path.waypoints if wp.jump), 1)
        # 跳边方向：仅上跳 1 层（0.33~0.93 m）
        ups = [e for e in grid.terrain.jumps.edges
               if float(height[e[1] // grid.shape[1], e[1] % grid.shape[1]]) >
               float(height[e[0] // grid.shape[1], e[0] % grid.shape[1]])]
        self.assertGreater(len(ups), 0)
        for u, v in ups:
            dh = float(height[v // grid.shape[1], v % grid.shape[1]]) - \
                 float(height[u // grid.shape[1], u % grid.shape[1]])
            self.assertLessEqual(dh, JUMP_UP_MAX + 1e-6)

    def test_two_level_step_is_not_jumpable_up(self) -> None:
        grid, height = _two_level_grid(1.2)
        _attach(grid, height)
        path = weighted_astar_plan(grid, (5.5, 10.5), (35.5, 10.5), simplify=False)
        self.assertFalse(path.reachable, "1.2 m 台地不允许上跳（jump_up_levels=1）")

    def test_no_terrain_reproduces_2d_walk_over_step(self) -> None:
        grid, _height = _two_level_grid(0.6)
        path = weighted_astar_plan(grid, (5.5, 10.5), (35.5, 10.5), simplify=False)
        self.assertTrue(path.reachable)
        self.assertEqual(sum(1 for wp in path.waypoints if wp.jump), 0)

    def test_simplification_never_collapses_across_step(self) -> None:
        grid, height = _two_level_grid(0.6)
        _attach(grid, height)
        path = weighted_astar_plan(grid, (5.5, 8.5), (35.5, 8.5), simplify=True)
        self.assertTrue(path.reachable)
        cells = [grid.world_to_cell(wp.x, wp.y) for wp in path.waypoints]
        jumps = grid.terrain.jumps.edges
        gw = grid.shape[1]
        for a, b in zip(cells, cells[1:]):
            if (a[1] * gw + a[0], b[1] * gw + b[0]) in jumps:
                continue
            dh = float(height[b[1], b[0]]) - float(height[a[1], a[0]])
            self.assertLessEqual(abs(dh), WALK_STEP_TOL + 1e-6, f"抽稀跨台阶 {a}->{b} dh={dh}")

    def test_nan_heights_degrade_to_2d(self) -> None:
        grid, height = _two_level_grid(0.6)
        nan_h = np.full_like(height, np.nan)
        self.assertIsNone(
            build_grid_terrain(nan_h, walkable=np.isfinite(grid.cost), grid_shape=grid.shape, cell_meters=0.6)
        )
        grid.terrain = None
        self.assertTrue(weighted_astar_plan(grid, (5.5, 10.5), (35.5, 10.5)).reachable)

    def test_world_jump_edges_are_conservative(self) -> None:
        height = np.zeros((30, 30), dtype=np.float32)
        height[:, 15:] = 0.6                    # 一层台地
        height[:3, :] = 2.4                     # 北侧高崖（2 层以上，禁止上跳）
        walk = np.ones((30, 30), dtype=bool)
        walk[10, :] = False                     # 一条 1 格缝（当前 gap_max=1 不产生跨缝边）
        edges = build_jump_edges(height, walk)
        dh = height[edges.v // 30, edges.v % 30] - height[edges.u // 30, edges.u % 30]
        self.assertGreater(len(edges), 0)
        self.assertTrue(np.all(dh <= JUMP_UP_MAX + 1e-6))
        self.assertTrue(np.all(dh >= -JUMP_DOWN_MAX - 1e-6))
        # 崖顶（2 层以上）不允许作为上跳落点
        self.assertFalse(np.any((dh > WALK_STEP_TOL) & (edges.v // 30 < 3)))

    def test_npz_roundtrip_keeps_terrain(self) -> None:
        grid, height = _two_level_grid(0.6)
        _attach(grid, height)
        with tempfile.TemporaryDirectory() as td:
            p = grid.save(Path(td) / "grid.npz")
            back = WeightedTraversableGrid.load(p)
        self.assertIsNotNone(back.terrain)
        self.assertTrue(np.array_equal(back.terrain.height, grid.terrain.height, equal_nan=True))
        self.assertEqual(back.terrain.jumps.edges, grid.terrain.jumps.edges)
        self.assertAlmostEqual(back.terrain.cell_meters, 0.6, places=6)

    def test_height_terrain_step_ok(self) -> None:
        t = HeightTerrain(np.zeros((2, 2), dtype=np.float32), 0.6)
        self.assertTrue(t.step_ok(0.0, WALK_STEP_TOL))
        self.assertFalse(t.step_ok(0.0, 0.61))
        self.assertTrue(t.step_ok(0.6, 0.0))        # 下落 1 层可走
        self.assertFalse(t.step_ok(1.2, 0.0))       # 下落 2 层不可走
        self.assertTrue(t.step_ok(np.nan, 0.6))     # 未知高度不阻塞


if __name__ == "__main__":
    unittest.main()
