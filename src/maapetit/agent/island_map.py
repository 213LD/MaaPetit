"""Island Memory Map, 2D `M`-Map Semantic Parser, Coverage Grid & Route Recorder.

Provides spatial memory and path planning for autonomous 《星布谷地》(Petit Planet)
island foraging (tree chopping, weeding, wildflower picking, bug patrol) and
inland river/lake fishing patrol:

1. **Semantic `M`-Map Parsing (`analyze_map_semantics`)**:
   - Separates walkable land, exterior ocean (`touches_border=True`), and
     **inland freshwater rivers/ponds/lakes (`touches_border=False`)**;
   - Extracts inland riverbank patrol waypoints offset safely onto walkable land.
2. **Multi-Tile Translation Estimation (`estimate_map_pan_offset`)**:
   - Computes sub-viewport pixel translation `(dx, dy)` between panned `M`-map
     frames via normalized cross-correlation so player coordinates map into a
     consistent global coordinate frame.
3. **Daily `06:00` Persistent Coverage & Exclusion Store (`IslandMemoryStore`)**:
   - Persists in `config/island_memory.json` (protected across MaaPetit updates);
   - Automatically resets `visited_cells` and `chopped_trees` on each `06:00 UTC+8`
     server day rollover (`server_day_key()`), while preserving permanent
     **Flowerbed Geofence Exclusion Zones (`flowerbed_zones`)**, learned ≥2-tier
     impassable cliff edges (`cliff_edges`), and recorded patrol routes (`routes`).
4. **Boustrophedon + A* Grid Planner & Dead-Reckoning Pose Tracker**:
   - Plans shortest collision-free grid paths to unvisited land cells or riverbank
     contours, avoiding learned high-cliff air-walls, and self-calibrates walking
     speed (`map_px_per_sec`) from consecutive `M`-map fixes.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import heapq
import math
from pathlib import Path
import time as wall_time
from typing import Any, Callable

import cv2
import numpy as np

from maapetit.agent.daily.clock import server_day_key, server_now
from maapetit.agent.file_io import read_json, write_json
from maapetit.agent.jump_vision import has_jump_prompt
from maapetit.agent.navigation import beacon_nav as _bn
from maapetit.agent.navigation.controller import ForegroundInput, relative_camera
from maapetit.agent.navigation.map_return import (
    MAP_VIEWPORT_ROI,
    YAW_PX_PER_DEG,
    _close_map_safely,
    estimate_map_player_heading_deg,
    is_star_sea_island,
    locate_player_on_map_4way,
)
from maapetit.agent.navigation.smooth_turn import SmoothTurnConfig, SmoothTurnServo
from maapetit.paths import app_root

CELL_SIZE_MAP_PX = 28.0
TREE_DEDUP_RADIUS_MAP_PX = 16.0
DEFAULT_FLOWERBED_RADIUS_MAP_PX = 48.0
DEFAULT_WALK_MAP_PX_PER_SEC = 12.0
DEFAULT_SPRINT_MAP_PX_PER_SEC = 18.0
VK_W = 0x57
VK_A = 0x41
VK_S = 0x53
VK_D = 0x44
VK_LSHIFT = 0xA0


@dataclass(frozen=True)
class MapSemantics:
    """Semantic masks & riverbank contours in `1280x720` map-frame coordinates."""

    land_mask: np.ndarray  # uint8 (720, 1280), 255 = walkable land
    ocean_mask: np.ndarray  # uint8 (720, 1280), 255 = exterior sea
    inland_water_mask: np.ndarray  # uint8 (720, 1280), 255 = inland rivers / ponds / lakes
    riverbank_points: tuple[tuple[float, float], ...]  # ordered (x, y) patrol points along inland water


@dataclass
class Pose2D:
    x: float = 640.0
    y: float = 360.0
    heading_deg: float = 0.0  # North=0°, East=90°, South=180°, West=270°
    localized: bool = False
    last_fix_monotonic: float = 0.0


@dataclass
class RouteWaypoint:
    x: float
    y: float
    heading_deg: float = 0.0
    walk_sec: float = 1.2

    def to_dict(self) -> dict[str, float]:
        return {
            "x": round(float(self.x), 2),
            "y": round(float(self.y), 2),
            "heading_deg": round(float(self.heading_deg) % 360.0, 1),
            "walk_sec": round(max(0.1, float(self.walk_sec)), 2),
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> RouteWaypoint | None:
        try:
            return cls(
                x=float(raw["x"]),
                y=float(raw["y"]),
                heading_deg=float(raw.get("heading_deg", 0.0)),
                walk_sec=float(raw.get("walk_sec", 1.2)),
            )
        except (KeyError, TypeError, ValueError):
            return None


def _build_map_ui_exclusion_mask() -> np.ndarray:
    """Return bool (720, 1280) True outside `MAP_VIEWPORT_ROI` or on map HUD corners."""
    rx, ry, rw, rh = MAP_VIEWPORT_ROI
    excl = np.ones((720, 1280), dtype=bool)
    excl[ry : ry + rh, rx : rx + rw] = False
    excl[:96, :245] = True  # Top-left planet title badge
    excl[478:, :495] = True  # Bottom-left neighbor capsule bar
    excl[110:, :62] = True  # Left zoom/legend strip
    excl[:75, 1150:] = True  # Top-right close button
    return excl


def analyze_map_semantics(map_frame: np.ndarray | None) -> MapSemantics | None:
    """Segment an open `M`-map frame into walkable land, exterior ocean, and inland rivers/lakes."""
    if map_frame is None or getattr(map_frame, "ndim", 0) != 3 or map_frame.shape[2] < 3:
        return None
    if map_frame.shape[0] < 120 or map_frame.shape[1] < 160:
        return None
    img = (
        map_frame
        if map_frame.shape[:2] == (720, 1280)
        else cv2.resize(map_frame, (1280, 720), interpolation=cv2.INTER_AREA)
    )
    excl = _build_map_ui_exclusion_mask()
    valid = ~excl

    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    hh, ss, vv = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]
    b_minus_r = img[:, :, 0].astype(np.int16) - img[:, :, 2].astype(np.int16)

    # Map blue water (covers both exterior sea and interior freshwater rivers/lakes).
    blue = valid & (hh >= 84) & (hh <= 130) & (ss >= 48) & (vv >= 82) & (b_minus_r >= 15)
    kernel3 = np.ones((3, 3), dtype=np.uint8)
    blue_u8 = cv2.morphologyEx(blue.astype(np.uint8) * 255, cv2.MORPH_OPEN, kernel3)

    rx, ry, rw, rh = MAP_VIEWPORT_ROI
    n_cc, labels, stats, _ = cv2.connectedComponentsWithStats(blue_u8, connectivity=8)
    ocean = np.zeros((720, 1280), dtype=np.uint8)
    inland = np.zeros((720, 1280), dtype=np.uint8)

    for idx in range(1, n_cc):
        area = int(stats[idx, cv2.CC_STAT_AREA])
        if area < 45:
            continue
        x = int(stats[idx, cv2.CC_STAT_LEFT])
        y = int(stats[idx, cv2.CC_STAT_TOP])
        bw = int(stats[idx, cv2.CC_STAT_WIDTH])
        bh = int(stats[idx, cv2.CC_STAT_HEIGHT])
        touches_viewport_border = (
            (x <= rx + 2)
            or (y <= ry + 2)
            or ((x + bw) >= rx + rw - 2)
            or ((y + bh) >= ry + rh - 2)
        )
        # Exterior ocean always touches viewport borders with substantial area; narrow rivers
        # crossing a panned viewport edge stay narrow (`min(bw, bh)` small vs bounding box).
        is_wide_border_sea = touches_viewport_border and (
            area >= 4500 or (bw >= rw * 0.45 and bh >= 36) or (bh >= rh * 0.45 and bw >= 36)
        )
        if is_wide_border_sea:
            ocean[labels == idx] = 255
        else:
            inland[labels == idx] = 255

    # Walkable land: valid viewport pixels not in ocean/inland water and not dark grey map backdrop.
    dark_backdrop = (ss <= 32) & (vv <= 92)
    bright_orange_arrow = (hh >= 6) & (hh <= 21) & (ss >= 165) & (vv >= 175)
    land_bool = valid & (ocean == 0) & (inland == 0) & (~dark_backdrop)
    # Keep player arrow position walkable!
    land_bool = land_bool | (valid & bright_orange_arrow)
    land_u8 = cv2.morphologyEx(land_bool.astype(np.uint8) * 255, cv2.MORPH_CLOSE, kernel3)

    # Extract riverbank patrol points (~9 px inland from inland water contour, spaced ~22 px).
    riverbank_pts: list[tuple[float, float]] = []
    if int(np.count_nonzero(inland)) >= 45:
        k_outer = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19))
        k_inner = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        band = (cv2.dilate(inland, k_outer) > 0) & (cv2.dilate(inland, k_inner) == 0) & (land_u8 > 0)
        cnts, _ = cv2.findContours(band.astype(np.uint8) * 255, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
        cnts = sorted(cnts, key=cv2.contourArea, reverse=True)
        min_spacing = 22.0
        for cnt in cnts:
            pts = cnt.reshape(-1, 2)
            for px, py in pts:
                fx, fy = float(px), float(py)
                if all(math.hypot(fx - ex, fy - ey) >= min_spacing for ex, ey in riverbank_pts):
                    riverbank_pts.append((round(fx, 1), round(fy, 1)))

    return MapSemantics(
        land_mask=land_u8,
        ocean_mask=ocean,
        inland_water_mask=inland,
        riverbank_points=tuple(riverbank_pts),
    )


def estimate_map_pan_offset(prev_map: np.ndarray, curr_map: np.ndarray) -> tuple[float, float] | None:
    """Estimate global map shift `(shift_x, shift_y)` from `prev_map` to `curr_map`.

    If a landmark at `(x, y)` in `prev_map` moved to `(x - shift_x, y - shift_y)` in `curr_map`,
    then `curr_origin = prev_origin + (shift_x, shift_y)`.
    """
    if prev_map is None or curr_map is None or prev_map.ndim != 3 or curr_map.ndim != 3:
        return None
    p = prev_map if prev_map.shape[:2] == (720, 1280) else cv2.resize(prev_map, (1280, 720))
    c = curr_map if curr_map.shape[:2] == (720, 1280) else cv2.resize(curr_map, (1280, 720))
    rx, ry, rw, rh = MAP_VIEWPORT_ROI
    pg = cv2.cvtColor(p[ry : ry + rh, rx : rx + rw], cv2.COLOR_BGR2GRAY)
    cg = cv2.cvtColor(c[ry : ry + rh, rx : rx + rw], cv2.COLOR_BGR2GRAY)
    # Central template patch inside `prev` so up to ±260 px horizontal / ±140 px vertical pan stays inside `curr`.
    tx0, ty0 = int(rw * 0.30), int(rh * 0.30)
    tw, th = int(rw * 0.40), int(rh * 0.40)
    tpl = pg[ty0 : ty0 + th, tx0 : tx0 + tw]
    if tpl.size == 0 or float(np.std(tpl)) < 3.0:
        return None
    res = cv2.matchTemplate(cg, tpl, cv2.TM_CCOEFF_NORMED)
    _, max_val, _, max_loc = cv2.minMaxLoc(res)
    if not np.isfinite(max_val) or float(max_val) < 0.58:
        return None
    dx = float(tx0 - max_loc[0])
    dy = float(ty0 - max_loc[1])
    return (round(dx, 1), round(dy, 1))


def world_to_cell(x: float, y: float, *, cell_size: float = CELL_SIZE_MAP_PX) -> tuple[int, int]:
    return (int(math.floor(float(x) / cell_size)), int(math.floor(float(y) / cell_size)))


def cell_to_world_center(gx: int, gy: int, *, cell_size: float = CELL_SIZE_MAP_PX) -> tuple[float, float]:
    return ((float(gx) + 0.5) * cell_size, (float(gy) + 0.5) * cell_size)


class IslandMemoryStore:
    """Persistent daily `06:00` coverage grid, chopped-tree log, flowerbed geofences & routes."""

    def __init__(self, path: Path | None = None, *, day_key_fn: Callable[[], str] | None = None):
        self.path = Path(path) if path is not None else (app_root() / "config" / "island_memory.json")
        self._day_key_fn = day_key_fn if day_key_fn is not None else (lambda: server_day_key())
        self.day_key: str = ""
        self.visited_cells: set[tuple[int, int]] = set()
        self.chopped_trees: list[tuple[float, float]] = []
        self.cliff_edges: set[tuple[int, int, int, int]] = set()
        self.flowerbed_zones: list[dict[str, Any]] = []
        self.routes: dict[str, list[RouteWaypoint]] = {}
        self.walk_speed_map_px_s: float = DEFAULT_WALK_MAP_PX_PER_SEC
        self.load()

    def load(self) -> None:
        raw = read_json(self.path, default={})
        if not isinstance(raw, dict):
            raw = {}
        today = self._day_key_fn()
        stored_day = str(raw.get("day_key") or "")
        self.day_key = today

        # Permanent cross-day knowledge
        self.cliff_edges = set()
        for edge in raw.get("cliff_edges", []) or []:
            if isinstance(edge, (list, tuple)) and len(edge) == 4:
                try:
                    self.cliff_edges.add((int(edge[0]), int(edge[1]), int(edge[2]), int(edge[3])))
                except (TypeError, ValueError):
                    pass

        self.flowerbed_zones = []
        for zone in raw.get("flowerbed_zones", []) or []:
            if isinstance(zone, dict) and "x" in zone and "y" in zone:
                try:
                    self.flowerbed_zones.append(
                        {
                            "name": str(zone.get("name") or f"花圃保护区#{len(self.flowerbed_zones) + 1}"),
                            "x": float(zone["x"]),
                            "y": float(zone["y"]),
                            "radius": max(12.0, float(zone.get("radius", DEFAULT_FLOWERBED_RADIUS_MAP_PX))),
                        }
                    )
                except (TypeError, ValueError):
                    pass

        self.routes = {}
        raw_routes = raw.get("routes", {})
        if isinstance(raw_routes, dict):
            for rname, pts in raw_routes.items():
                if isinstance(pts, list):
                    parsed = [wp for item in pts if isinstance(item, dict) and (wp := RouteWaypoint.from_dict(item)) is not None]
                    if parsed:
                        self.routes[str(rname)] = parsed

        spd = raw.get("walk_speed_map_px_s")
        if isinstance(spd, (int, float)) and 3.0 <= float(spd) <= 45.0:
            self.walk_speed_map_px_s = float(spd)

        # Daily 06:00 state: automatically clear if stored_day != today!
        self.visited_cells = set()
        self.chopped_trees = []
        if stored_day == today:
            for cell in raw.get("visited_cells", []) or []:
                if isinstance(cell, (list, tuple)) and len(cell) == 2:
                    try:
                        self.visited_cells.add((int(cell[0]), int(cell[1])))
                    except (TypeError, ValueError):
                        pass
            for tree in raw.get("chopped_trees", []) or []:
                if isinstance(tree, (list, tuple)) and len(tree) == 2:
                    try:
                        self.chopped_trees.append((float(tree[0]), float(tree[1])))
                    except (TypeError, ValueError):
                        pass
        elif stored_day:
            self.save()

    def ensure_current_day(self) -> bool:
        """Roll over daily visited cells & chopped trees if `06:00` passed mid-session."""
        today = self._day_key_fn()
        if today != self.day_key:
            self.day_key = today
            self.visited_cells.clear()
            self.chopped_trees.clear()
            self.save()
            return True
        return False

    def reset_daily_progress(self, *, clear_cliffs: bool = False) -> None:
        self.day_key = self._day_key_fn()
        self.visited_cells.clear()
        self.chopped_trees.clear()
        if clear_cliffs:
            self.cliff_edges.clear()
        self.save()

    def save(self) -> None:
        payload = {
            "day_key": self.day_key or self._day_key_fn(),
            "updated_at": server_now().isoformat(timespec="seconds"),
            "walk_speed_map_px_s": round(self.walk_speed_map_px_s, 2),
            "visited_cells": [list(c) for c in sorted(self.visited_cells)],
            "chopped_trees": [[round(tx, 1), round(ty, 1)] for tx, ty in self.chopped_trees[-600:]],
            "cliff_edges": [list(e) for e in sorted(self.cliff_edges)],
            "flowerbed_zones": self.flowerbed_zones,
            "routes": {k: [wp.to_dict() for wp in v] for k, v in self.routes.items()},
        }
        write_json(self.path, payload)

    def mark_visited(self, x: float, y: float) -> tuple[int, int]:
        self.ensure_current_day()
        cell = world_to_cell(x, y)
        self.visited_cells.add(cell)
        return cell

    def is_cell_visited(self, gx: int, gy: int) -> bool:
        self.ensure_current_day()
        return (gx, gy) in self.visited_cells

    def is_tree_chopped(self, x: float, y: float, *, radius: float = TREE_DEDUP_RADIUS_MAP_PX) -> bool:
        self.ensure_current_day()
        return any(math.hypot(x - tx, y - ty) <= radius for tx, ty in self.chopped_trees)

    def mark_tree_chopped(self, x: float, y: float) -> None:
        self.ensure_current_day()
        if not self.is_tree_chopped(x, y, radius=TREE_DEDUP_RADIUS_MAP_PX * 0.5):
            self.chopped_trees.append((round(float(x), 1), round(float(y), 1)))

    def mark_cliff_blocked(self, from_cell: tuple[int, int], to_cell: tuple[int, int]) -> None:
        if from_cell != to_cell:
            self.cliff_edges.add((from_cell[0], from_cell[1], to_cell[0], to_cell[1]))

    def add_flowerbed_zone(
        self,
        x: float,
        y: float,
        *,
        radius: float = DEFAULT_FLOWERBED_RADIUS_MAP_PX,
        name: str | None = None,
    ) -> dict[str, Any]:
        zone = {
            "name": name or f"花圃保护区#{len(self.flowerbed_zones) + 1}",
            "x": round(float(x), 1),
            "y": round(float(y), 1),
            "radius": round(max(12.0, float(radius)), 1),
        }
        self.flowerbed_zones.append(zone)
        self.save()
        return zone

    def clear_flowerbed_zones(self) -> None:
        self.flowerbed_zones.clear()
        self.save()

    def is_in_flowerbed_zone(self, x: float, y: float) -> bool:
        return any(
            math.hypot(x - float(z["x"]), y - float(z["y"])) <= float(z.get("radius", DEFAULT_FLOWERBED_RADIUS_MAP_PX))
            for z in self.flowerbed_zones
        )

    def save_route(self, name: str, waypoints: list[RouteWaypoint]) -> None:
        key = (name or "default").strip() or "default"
        self.routes[key] = list(waypoints)
        self.save()

    def get_route(self, name: str = "default") -> list[RouteWaypoint]:
        key = (name or "default").strip() or "default"
        return list(self.routes.get(key, ()))


def plan_astar_grid_path(
    start_cell: tuple[int, int],
    goal_cell: tuple[int, int],
    walkable_cells: set[tuple[int, int]],
    blocked_edges: set[tuple[int, int, int, int]] | None = None,
    *,
    max_expansions: int = 2500,
) -> list[tuple[int, int]]:
    """Plan an 8-connected A* grid path avoiding learned `blocked_edges` (≥2-tier high cliffs)."""
    if start_cell == goal_cell:
        return [start_cell]
    blocked = blocked_edges or set()
    allowed = set(walkable_cells) | {start_cell, goal_cell}

    def _heuristic(a: tuple[int, int], b: tuple[int, int]) -> float:
        return math.hypot(a[0] - b[0], a[1] - b[1])

    open_heap: list[tuple[float, float, tuple[int, int]]] = [(_heuristic(start_cell, goal_cell), 0.0, start_cell)]
    came_from: dict[tuple[int, int], tuple[int, int]] = {}
    g_score: dict[tuple[int, int], float] = {start_cell: 0.0}
    neighbors_8 = (
        (-1, 0, 1.0),
        (1, 0, 1.0),
        (0, -1, 1.0),
        (0, 1, 1.0),
        (-1, -1, 1.4142),
        (1, -1, 1.4142),
        (-1, 1, 1.4142),
        (1, 1, 1.4142),
    )

    expansions = 0
    while open_heap and expansions < max_expansions:
        _, g_curr, curr = heapq.heappop(open_heap)
        if curr == goal_cell:
            path = [curr]
            while curr in came_from:
                curr = came_from[curr]
                path.append(curr)
            path.reverse()
            return path
        if g_curr > g_score.get(curr, float("inf")) + 1e-6:
            continue
        expansions += 1
        cx, cy = curr
        for dx, dy, step_cost in neighbors_8:
            nxt = (cx + dx, cy + dy)
            if nxt not in allowed:
                continue
            if (cx, cy, nxt[0], nxt[1]) in blocked:
                continue
            # Prevent cutting diagonal corners across blocked cardinal cliff edges.
            if dx != 0 and dy != 0:
                if (cx, cy, cx + dx, cy) in blocked or (cx, cy, cx, cy + dy) in blocked:
                    continue
            ng = g_curr + step_cost
            if ng + 1e-6 < g_score.get(nxt, float("inf")):
                g_score[nxt] = ng
                came_from[nxt] = curr
                heapq.heappush(open_heap, (ng + _heuristic(nxt, goal_cell), ng, nxt))

    return []


def select_next_boustrophedon_cell(
    current_cell: tuple[int, int],
    walkable_cells: set[tuple[int, int]],
    visited_cells: set[tuple[int, int]],
    blocked_edges: set[tuple[int, int, int, int]] | None = None,
) -> tuple[tuple[int, int], list[tuple[int, int]]] | None:
    """Pick the next unvisited walkable cell favoring lawnmower row-continuity + shortest A* reachability."""
    unvisited = walkable_cells - visited_cells
    if not unvisited:
        return None
    cx, cy = current_cell

    # Rank candidates by proximity + slight row-alignment bonus (lawnmower / 弓字形 sweep).
    ranked = sorted(
        unvisited,
        key=lambda cell: (
            math.hypot(cell[0] - cx, cell[1] - cy) + (0.0 if cell[1] == cy else 0.45) + abs(cell[1] - cy) * 0.12
        ),
    )
    for cand in ranked[:24]:
        path = plan_astar_grid_path(current_cell, cand, walkable_cells, blocked_edges)
        if path:
            return (cand, path)
    return None


def extract_walkable_grid_cells(
    semantics: MapSemantics,
    *,
    origin_xy: tuple[float, float] = (0.0, 0.0),
    cell_size: float = CELL_SIZE_MAP_PX,
    min_land_ratio: float = 0.42,
) -> set[tuple[int, int]]:
    """Convert `semantics.land_mask` into global walkable `(gx, gy)` grid cells."""
    land = semantics.land_mask
    h, w = land.shape[:2]
    ox, oy = origin_xy
    rx, ry, rw, rh = MAP_VIEWPORT_ROI
    cs = int(max(8, round(cell_size)))
    cells: set[tuple[int, int]] = set()
    for y0 in range(ry, min(h, ry + rh) - cs // 2, cs):
        for x0 in range(rx, min(w, rx + rw) - cs // 2, cs):
            patch = land[y0 : min(h, y0 + cs), x0 : min(w, x0 + cs)]
            if patch.size > 0 and float(np.mean(patch > 0)) >= min_land_ratio:
                wx = ox + x0 + cs * 0.5
                wy = oy + y0 + cs * 0.5
                cells.add(world_to_cell(wx, wy, cell_size=cell_size))
    return cells


def shortest_angle_diff_deg(current_deg: float, target_deg: float) -> float:
    """Signed angle delta in `[-180, +180]` (`>0` = clockwise / turn camera right `+dx`)."""
    return ((float(target_deg) - float(current_deg) + 180.0) % 360.0) - 180.0


def ground_motion_mad(prev_frame: np.ndarray | None, curr_frame: np.ndarray | None) -> float:
    """Measure ground-plane pixel motion (`y=260..580, x=220..1060`), ignoring character sprite center."""
    if prev_frame is None or curr_frame is None or prev_frame.shape != curr_frame.shape or prev_frame.ndim != 3:
        return 99.0
    h, w = prev_frame.shape[:2]
    y0, y1 = int(h * 0.36), int(h * 0.80)
    x0, x1 = int(w * 0.18), int(w * 0.82)
    p = cv2.cvtColor(prev_frame[y0:y1:2, x0:x1:2], cv2.COLOR_BGR2GRAY)
    c = cv2.cvtColor(curr_frame[y0:y1:2, x0:x1:2], cv2.COLOR_BGR2GRAY)
    if p.size == 0:
        return 99.0
    diff = cv2.absdiff(p, c).astype(np.float32)
    # Zero out player character sprite in center so idle breathing/axe swing doesn't mask a wall stall.
    ph, pw = diff.shape[:2]
    diff[int(ph * 0.20) : int(ph * 0.78), int(pw * 0.38) : int(pw * 0.62)] = 0.0
    return float(np.mean(diff))


@dataclass
class IslandNavigator:
    """Closed-loop `M`-map localizer, semantic atlas builder, and 3D movement controller."""

    runtime: Any
    adapter: ForegroundInput
    memory: IslandMemoryStore
    pose: Pose2D = field(default_factory=Pose2D)
    player_name: str | None = None
    origin_xy: tuple[float, float] = (0.0, 0.0)
    last_map_frame: np.ndarray | None = None
    semantics: MapSemantics | None = None
    walkable_cells: set[tuple[int, int]] = field(default_factory=set)
    riverbank_world_pts: list[tuple[float, float]] = field(default_factory=list)
    _prev_fix_xy: tuple[float, float] | None = None
    _accum_walk_since_fix_s: float = 0.0

    def push_top_down_pitch(self) -> None:
        """Tilt camera to stable oblique top-down angle for consistent tree/water/item vision."""
        for _ in range(3):
            if self.runtime.stopped:
                return
            relative_camera(self.runtime.controller, 0, -220)
            self.runtime.sleep(0.06)

    def refresh_from_map(self, *, force_open: bool = True) -> bool:
        """Open `M` map, locate `(world_x, world_y, heading_deg)`, and update semantic land/river layers."""
        pre = self.runtime.capture()
        if is_star_sea_island(pre, runtime=self.runtime):
            return False
        res = locate_player_on_map_4way(
            self.runtime,
            player_name=self.player_name,
            max_swipes=8 if force_open else 4,
            close_on_finish=False,
        )
        try:
            if not res.get("found") or res.get("xy") is None:
                return False
            self.player_name = res.get("player_name") or self.player_name
            mframe = res.get("frame")
            px, py = float(res["xy"][0]), float(res["xy"][1])

            if self.last_map_frame is not None and mframe is not None:
                pan = estimate_map_pan_offset(self.last_map_frame, mframe)
                if pan is not None:
                    self.origin_xy = (self.origin_xy[0] + pan[0], self.origin_xy[1] + pan[1])
            if mframe is not None:
                self.last_map_frame = mframe.copy()
                sem = analyze_map_semantics(mframe)
                if sem is not None:
                    self.semantics = sem
                    self.walkable_cells |= extract_walkable_grid_cells(sem, origin_xy=self.origin_xy)
                    ox, oy = self.origin_xy
                    for rx_pt, ry_pt in sem.riverbank_points:
                        wpt = (round(ox + rx_pt, 1), round(oy + ry_pt, 1))
                        if all(math.hypot(wpt[0] - ex, wpt[1] - ey) >= 18.0 for ex, ey in self.riverbank_world_pts):
                            self.riverbank_world_pts.append(wpt)

            wx = self.origin_xy[0] + px
            wy = self.origin_xy[1] + py
            heading = estimate_map_player_heading_deg(mframe, (px, py))

            # Self-calibrate `walk_speed_map_px_s` when returning from a clean straight walk!
            if self._prev_fix_xy is not None and 2.2 <= self._accum_walk_since_fix_s <= 20.0:
                moved_px = math.hypot(wx - self._prev_fix_xy[0], wy - self._prev_fix_xy[1])
                if 8.0 <= moved_px <= 360.0:
                    measured_spd = moved_px / self._accum_walk_since_fix_s
                    if 4.0 <= measured_spd <= 36.0:
                        self.memory.walk_speed_map_px_s = 0.7 * self.memory.walk_speed_map_px_s + 0.3 * measured_spd

            self.pose.x = wx
            self.pose.y = wy
            if heading is not None:
                self.pose.heading_deg = float(heading)
            self.pose.localized = True
            self.pose.last_fix_monotonic = wall_time.monotonic()
            self._prev_fix_xy = (wx, wy)
            self._accum_walk_since_fix_s = 0.0
            self.memory.mark_visited(wx, wy)
            self.walkable_cells.add(world_to_cell(wx, wy))
            return True
        finally:
            _close_map_safely(self.runtime)
            self.runtime.sleep(0.25)

    def turn_to_heading(self, target_deg: float, *, tolerance_deg: float = 7.0) -> None:
        """Smoothly rotate camera yaw from `self.pose.heading_deg` to `target_deg`."""
        diff = shortest_angle_diff_deg(self.pose.heading_deg, target_deg)
        if abs(diff) <= tolerance_deg:
            return
        total_dx = int(round(diff * YAW_PX_PER_DEG))
        servo = SmoothTurnServo(SmoothTurnConfig(total_dx=abs(total_dx), duration_s=min(0.75, max(0.18, abs(diff) / 210.0))))
        sign = 1 if total_dx >= 0 else -1
        t0 = wall_time.monotonic()
        while not self.runtime.stopped:
            step_dx, done = servo.step(wall_time.monotonic() - t0)
            if step_dx != 0:
                relative_camera(self.runtime.controller, sign * int(step_dx), 0)
            if done:
                break
            self.runtime.sleep(0.016)
        self.pose.heading_deg = float(target_deg) % 360.0

    def turn_relative(self, delta_deg: float) -> None:
        self.turn_to_heading((self.pose.heading_deg + float(delta_deg)) % 360.0, tolerance_deg=2.0)

    def step_toward(
        self,
        target_xy: tuple[float, float],
        *,
        max_walk_s: float = 3.2,
        sprint: bool = False,
        arrive_radius_px: float = 13.0,
        on_frame: Callable[[np.ndarray], str | None] | None = None,
    ) -> str:
        """Walk toward `target_xy` in map coordinates while auto-vaulting 1-tier steps.

        Returns one of: `"arrived"`, `"interrupted"`, `"cliff_blocked"`, `"stalled"`, `"step_done"`.
        """
        dx = float(target_xy[0]) - self.pose.x
        dy = float(target_xy[1]) - self.pose.y
        dist = math.hypot(dx, dy)
        if dist <= arrive_radius_px:
            self.memory.mark_visited(self.pose.x, self.pose.y)
            return "arrived"

        bearing = (math.degrees(math.atan2(dx, -dy))) % 360.0
        self.turn_to_heading(bearing)

        spd = self.memory.walk_speed_map_px_s * (1.45 if sprint else 1.0)
        planned_s = min(float(max_walk_s), max(0.35, dist / max(3.5, spd)))
        start_cell = world_to_cell(self.pose.x, self.pose.y)
        goal_cell = world_to_cell(target_xy[0], target_xy[1])

        jump_bind = self.runtime.game_keys.get("jump")
        jump_vk = int(jump_bind.code) if getattr(jump_bind, "kind", "key") == "key" else 0x20

        prev_frame = self.runtime.capture()
        stall_ticks = 0
        walked_s = 0.0
        dt = 0.22
        w_down = False
        try:
            if self.adapter.controller.post_key_down(VK_W).wait().succeeded:
                self.adapter.held.add(VK_W)
                w_down = True
            if sprint:
                self.adapter.controller.post_click_key(VK_LSHIFT).wait()

            t_start = wall_time.monotonic()
            while not self.runtime.stopped and (wall_time.monotonic() - t_start) < planned_s:
                t_tick = wall_time.monotonic()
                self.runtime.sleep(dt)
                step_dt = max(0.05, wall_time.monotonic() - t_tick)
                curr = self.runtime.capture()
                if curr is None:
                    break

                # 1. Auto-vault 1-tier cliffs & narrow streams immediately on yellow `[␣]` prompt!
                if has_jump_prompt(curr, vertical_scale=self.runtime.capture_vertical_scale):
                    self.adapter.controller.post_click_key(jump_vk).wait()
                    stall_ticks = 0

                # 2. Check motion vs air-wall stall.
                mad = ground_motion_mad(prev_frame, curr)
                prev_frame = curr
                if mad < 1.35:
                    stall_ticks += 1
                    if stall_ticks >= 2 and has_jump_prompt(curr, vertical_scale=self.runtime.capture_vertical_scale):
                        self.adapter.controller.post_click_key(jump_vk).wait()
                    if stall_ticks >= 4:
                        # Blocked by ≥2-tier high cliff air-wall or solid obstacle!
                        self.adapter.release_key(VK_W)
                        w_down = False
                        self._backoff_from_obstacle()
                        self.memory.mark_cliff_blocked(start_cell, goal_cell)
                        return "cliff_blocked"
                else:
                    stall_ticks = 0
                    rad = math.radians(self.pose.heading_deg)
                    step_px = spd * step_dt
                    self.pose.x += step_px * math.sin(rad)
                    self.pose.y -= step_px * math.cos(rad)
                    walked_s += step_dt
                    self._accum_walk_since_fix_s += step_dt
                    self.memory.mark_visited(self.pose.x, self.pose.y)

                # 3. Allow caller to interrupt immediately for trees / weeds / wildflowers / bugs!
                if on_frame is not None:
                    verdict = on_frame(curr)
                    if verdict == "interrupt":
                        return "interrupted"

                if math.hypot(float(target_xy[0]) - self.pose.x, float(target_xy[1]) - self.pose.y) <= arrive_radius_px:
                    return "arrived"
        finally:
            if w_down:
                self.adapter.release_key(VK_W)

        return "arrived" if math.hypot(float(target_xy[0]) - self.pose.x, float(target_xy[1]) - self.pose.y) <= arrive_radius_px * 1.2 else "step_done"

    def _backoff_from_obstacle(self) -> None:
        """Step backward briefly so the character clears a cliff lip or rock corner."""
        try:
            if self.adapter.controller.post_key_down(VK_S).wait().succeeded:
                self.adapter.held.add(VK_S)
            self.runtime.sleep(0.38)
        finally:
            self.adapter.release_key(VK_S)


def record_manual_route_loop(
    runtime: Any,
    memory: IslandMemoryStore,
    *,
    route_name: str = "default",
    sample_interval_s: float = 4.5,
    max_waypoints: int = 120,
) -> int:
    """Record a named patrol route while the player walks around manually until they click Stop.

    Periodically samples `M`-map coordinates (when safe/idle) or dead-reckoning steps so the
    route can be replayed anytime with zero setup.
    """
    adapter = ForegroundInput(runtime.controller, lambda: runtime.stopped, bindings=runtime.game_keys)
    nav = IslandNavigator(runtime=runtime, adapter=adapter, memory=memory)
    waypoints: list[RouteWaypoint] = []
    runtime.log(f"开始录制巡岛路线「{route_name}」：请在游戏中沿你想巡逻的路线慢跑，录制完成后点「停止」即可自动保存！")

    last_sample = 0.0
    try:
        while not runtime.stopped and len(waypoints) < max_waypoints:
            now = wall_time.monotonic()
            if (now - last_sample) >= max(2.0, float(sample_interval_s)):
                if nav.refresh_from_map(force_open=(len(waypoints) == 0)):
                    wp = RouteWaypoint(
                        x=nav.pose.x,
                        y=nav.pose.y,
                        heading_deg=nav.pose.heading_deg,
                        walk_sec=float(sample_interval_s),
                    )
                    if not waypoints or math.hypot(wp.x - waypoints[-1].x, wp.y - waypoints[-1].y) >= 10.0:
                        waypoints.append(wp)
                        memory.save_route(route_name, waypoints)
                        runtime.log(
                            f"路线「{route_name}」已记录第 {len(waypoints)} 个航点 ({wp.x:.0f}, {wp.y:.0f})，点停止即可完成保存。"
                        )
                last_sample = wall_time.monotonic()
            runtime.sleep(0.20)
    finally:
        adapter.release()
        if waypoints:
            memory.save_route(route_name, waypoints)
    return len(waypoints)
