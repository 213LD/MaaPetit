"""平地/木桥连通分量分区 + 真实加权 A* 代价的最近邻与开环 2-opt 砍树巡回规划。"""
from __future__ import annotations

from collections import deque
from collections.abc import Collection, Sequence
from dataclasses import dataclass
import math
from typing import Any

import cv2
import numpy as np

from maapetit.agent.img_types import Frame, U8Array
from .weighted_grid import (
    TERRAIN_BRIDGE, TERRAIN_BUILDING, TERRAIN_FLAT, TERRAIN_RIVER_NARROW,
    TERRAIN_TREE_TRUNK, TERRAIN_WATER_DEEP,
    WeightedPath, WeightedTraversableGrid, weighted_astar_plan,
)

_SQRT2 = math.sqrt(2.0)
EdgeKey = tuple[tuple[int, int], tuple[int, int]]
_DIRS_8 = ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1))


@dataclass(frozen=True)
class PlannedSegment:
    """规划路线中通往单棵目标树的加权 A* 路径段。"""

    tree_id: str
    path: WeightedPath


@dataclass(frozen=True)
class PlannedRoute:
    """完整多树 TSP 巡回规划结果。"""

    ordered_trees: tuple[Any, ...]
    segments: tuple[PlannedSegment, ...]
    unreachable_ids: tuple[str, ...]
    total_cost: float


def _tree_goal_xy(tree: Any) -> tuple[float, float]:
    ax, ay = getattr(tree, "approach_x", None), getattr(tree, "approach_y", None)
    if ax is not None and ay is not None and math.isfinite(float(ax)) and math.isfinite(float(ay)):
        return (float(ax), float(ay))
    return (float(tree.x), float(tree.y))


def _flat_zone_labels(grid: WeightedTraversableGrid) -> Frame:
    # 将含崖/水 1 格软绕行缓冲代价的 TERRAIN_FLAT / TERRAIN_BRIDGE 仍归为同一平地连通区，避免分区碎片化。
    tc = grid.terrain_code
    is_flat_tc = (tc == TERRAIN_FLAT) | (tc == TERRAIN_BRIDGE)
    flat = (np.isfinite(grid.cost) & (grid.jump_mask == 0) & ((grid.cost <= 1.5) | is_flat_tc)).astype(np.uint8)
    _, labels = cv2.connectedComponents(flat, connectivity=8)
    return labels


def _sample_zone(labels: Frame, grid: WeightedTraversableGrid, xy: tuple[float, float]) -> int:
    gh, gw = labels.shape
    gx, gy = grid.world_to_cell(xy[0], xy[1])
    if 0 <= gx < gw and 0 <= gy < gh and int(labels[gy, gx]) > 0:
        return int(labels[gy, gx])
    for r in range(1, 5):
        patch = labels[max(0, gy - r) : min(gh, gy + r + 1), max(0, gx - r) : min(gw, gx + r + 1)]
        nz = patch[patch > 0]
        if nz.size > 0:
            return int(nz[0])
    return 0


def _reachable_cell_mask(grid: WeightedTraversableGrid, start: tuple[int, int], blocked: set[EdgeKey]) -> U8Array:
    """8 邻域无切角 BFS 预筛可达格，避免对彻底隔离的树反复跑全图 A*。"""
    gh, gw = grid.shape
    vis = np.zeros((gh, gw), dtype=np.uint8)
    if not grid.is_walkable(*start):
        return vis
    walk = np.isfinite(grid.cost)
    q: deque[tuple[int, int]] = deque([start])
    vis[start[1], start[0]] = 1
    while q:
        cx, cy = q.popleft()
        for dx, dy in _DIRS_8:
            nx, ny = cx + dx, cy + dy
            if not (0 <= nx < gw and 0 <= ny < gh) or vis[ny, nx] or not walk[ny, nx]:
                continue
            if dx != 0 and dy != 0 and (not walk[cy, nx] or not walk[ny, cx]):
                continue
            if blocked and ((cx, cy), (nx, ny)) in blocked:
                continue
            vis[ny, nx] = 1
            q.append((nx, ny))
    return vis


class _PairCostCache:
    """节点间真实加权 A* 代价懒加载缓存（含基于吸附栅格的严格可采纳 8 邻接 Octile 下界）。"""

    def __init__(self, grid: WeightedTraversableGrid, points: Sequence[tuple[float, float]], blocked: set[EdgeKey], snap_radius: int) -> None:
        self.grid, self.points, self.blocked, self.snap_radius = grid, points, blocked, snap_radius
        finite = grid.cost[np.isfinite(grid.cost)]
        self._min_unit = float(np.min(finite)) if finite.size > 0 else 1.0
        # 预计算与 weighted_astar_plan 一致的吸附格，消除亚像素格内偏移与吸附半径导致的下界高估。
        self._cells: list[tuple[int, int] | None] = [
            grid.nearest_walkable_cell(*grid.world_to_cell(p[0], p[1]), max_radius=snap_radius, prefer_no_jump=False)
            for p in points
        ]
        self._cache: dict[tuple[int, int], float] = {}
        self._sym = not any((b, a) not in blocked for (a, b) in blocked)

    def euclid(self, i: int, j: int) -> float:
        return math.hypot(self.points[j][0] - self.points[i][0], self.points[j][1] - self.points[i][1])

    def _key(self, i: int, j: int) -> tuple[int, int]:
        return (i, j) if (not self._sym or i <= j) else (j, i)

    def lower_bound(self, i: int, j: int) -> float:
        if i == j:
            return 0.0
        k = self._key(i, j)
        if k in self._cache:
            return self._cache[k]
        ci, cj = self._cells[i], self._cells[j]
        if ci is None or cj is None:
            return float("inf")
        dx, dy = abs(ci[0] - cj[0]), abs(ci[1] - cj[1])
        d_min, d_max = (dx, dy) if dx <= dy else (dy, dx)
        return (d_max + (_SQRT2 - 1.0) * d_min) * self._min_unit

    def exact(self, i: int, j: int) -> float:
        if i == j:
            return 0.0
        k = self._key(i, j)
        if k in self._cache:
            return self._cache[k]
        p = weighted_astar_plan(self.grid, self.points[i], self.points[j], blocked_edges=self.blocked or None, simplify=False, snap_radius=self.snap_radius)
        c = float(p.total_cost) if p.reachable else float("inf")
        self._cache[k] = c
        return c


def _order_zone_nn(entry: int, members: list[int], costs: _PairCostCache, *, k: int, fast: bool) -> list[int]:
    rem, cur = list(members), entry
    ordered: list[int] = []
    while rem:
        if len(rem) == 1:
            ordered.append(rem.pop())
            break
        rem.sort(key=lambda idx: (costs.lower_bound(cur, idx), costs.euclid(cur, idx)))
        cands = rem[: max(1, min(k, len(rem)))] if fast else rem
        best_i, best_c = cands[0], float("inf")
        for idx in cands:
            if costs.lower_bound(cur, idx) >= best_c:
                break
            if (c := costs.exact(cur, idx)) < best_c:
                best_c, best_i = c, idx
        rem.remove(best_i)
        ordered.append(best_i)
        cur = best_i
    return ordered


def _two_opt_open(entry: int, seq: list[int], costs: _PairCostCache, *, max_passes: int = 8, euclid_only: bool = False) -> list[int]:
    """开环 2-opt 局部优化（固定入口）：消除路径交叉与双排果园锯齿折返。"""
    n = len(seq)
    if n < 3:
        return seq
    route = list(seq)
    ev = costs.euclid if euclid_only else costs.exact
    lb = costs.euclid if euclid_only else costs.lower_bound
    for _ in range(max_passes):
        improved = False
        for i in range(n - 1):
            a, b = (entry if i == 0 else route[i - 1]), route[i]
            ab = ev(a, b)
            for j in range(i + 1, n):
                c = route[j]
                if j + 1 < n:
                    d = route[j + 1]
                    old_c = ab + ev(c, d)
                    if lb(a, c) + lb(b, d) >= old_c - 1e-4:
                        continue
                    new_c = ev(a, c) + ev(b, d)
                else:
                    old_c = ab
                    if lb(a, c) >= old_c - 1e-4:
                        continue
                    new_c = ev(a, c)
                if new_c < old_c - 1e-4:
                    route[i : j + 1] = reversed(route[i : j + 1])
                    improved = True
                    ab = ev(a, route[i])
        if not improved:
            break
    return route


def plan_tree_route(
    grid: WeightedTraversableGrid, start_xy: tuple[float, float], trees: Sequence[Any], *,
    blocked_edges: Collection[EdgeKey] | None = None, max_trees: int = 0, use_2opt: bool = True, snap_radius: int = 6,
) -> PlannedRoute:
    """按平地连通分量分区 + 最近邻 + 2-opt 规划多树巡回顺序与逐段保跳跃 A* 路径。"""
    if not trees:
        return PlannedRoute((), (), (), 0.0)
    blocked: set[EdgeKey] = set(blocked_edges) if blocked_edges else set()
    sx_c, sy_c = grid.world_to_cell(*start_xy)
    sc = grid.nearest_walkable_cell(sx_c, sy_c, max_radius=snap_radius, prefer_no_jump=False)
    snapped_start = False
    if sc is None:
        gh, gw = grid.shape
        in_b = 0 <= sx_c < gw and 0 <= sy_c < gh
        cur_tc = int(grid.terrain_code[sy_c, sx_c]) if in_b else -1
        # 玩家涉入浅海、站在广场建筑/树干膨胀框内或贴边越界时，仅对起点放宽一次吸附半径（96px），严保树目标与内陆隔离墙规则不变。
        if (not in_b) or cur_tc in (TERRAIN_WATER_DEEP, TERRAIN_RIVER_NARROW, TERRAIN_BUILDING, TERRAIN_TREE_TRUNK):
            sc = grid.nearest_walkable_cell(sx_c, sy_c, max_radius=max(snap_radius, 16), prefer_no_jump=False)
            snapped_start = sc is not None
    if sc is None:
        return PlannedRoute((), (), tuple(str(t.id) for t in trees), 0.0)
    eff_start = grid.cell_to_world(*sc) if snapped_start else (float(start_xy[0]), float(start_xy[1]))

    rmask = _reachable_cell_mask(grid, sc, blocked)
    reach, unreach = [], []
    for t in trees:
        gc = grid.nearest_walkable_cell(*grid.world_to_cell(*_tree_goal_xy(t)), max_radius=snap_radius, prefer_no_jump=False)
        (unreach if (gc is None or rmask[gc[1], gc[0]] == 0) else reach).append(str(t.id) if (gc is None or rmask[gc[1], gc[0]] == 0) else t)
    if not reach:
        return PlannedRoute((), (), tuple(unreach), 0.0)

    pts = [eff_start, *(_tree_goal_xy(t) for t in reach)]
    costs = _PairCostCache(grid, pts, blocked, snap_radius)
    labels = _flat_zone_labels(grid)
    start_z = _sample_zone(labels, grid, pts[0])
    zones: dict[int, list[int]] = {}
    for idx in range(1, len(pts)):
        zones.setdefault(_sample_zone(labels, grid, pts[idx]), []).append(idx)

    n = len(reach)
    k_nn = 4 if n > 35 else (6 if n > 18 else n)
    ordered_idx: list[int] = []
    pending, cur = set(zones.keys()), 0
    while pending:
        if cur == 0 and start_z in pending:
            nz = start_z
        else:
            reps = sorted((costs.lower_bound(cur, r := min(zones[z], key=lambda i: (costs.lower_bound(cur, i), costs.euclid(cur, i)))), costs.euclid(cur, r), z, r) for z in pending)
            nz, bc = reps[0][2], float("inf")
            for _, _, z, rep in reps[:6]:
                if costs.lower_bound(cur, rep) >= bc:
                    break
                if (c := costs.exact(cur, rep)) < bc:
                    bc, nz = c, z
        pending.remove(nz)
        seq = _order_zone_nn(cur, zones[nz], costs, k=k_nn, fast=(n > 16))
        if use_2opt and len(seq) >= 3:
            seq = _two_opt_open(cur, seq, costs, euclid_only=(n > 28))
        ordered_idx.extend(seq)
        cur = seq[-1]

    if max_trees > 0:
        ordered_idx = ordered_idx[: int(max_trees)]

    final_trees, segs, total, cur_xy = [], [], 0.0, pts[0]
    for idx in ordered_idx:
        tree, gxy = reach[idx - 1], pts[idx]
        sp = weighted_astar_plan(grid, cur_xy, gxy, blocked_edges=blocked or None, simplify=True, snap_radius=snap_radius)
        if not sp.reachable:
            unreach.append(str(tree.id))
            continue
        final_trees.append(tree)
        segs.append(PlannedSegment(str(tree.id), sp))
        total += float(sp.total_cost)
        cur_xy = gxy
    return PlannedRoute(tuple(final_trees), tuple(segs), tuple(unreach), round(total, 3))


__all__ = ["EdgeKey", "PlannedRoute", "PlannedSegment", "plan_tree_route"]
