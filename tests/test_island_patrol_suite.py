from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import cv2
import numpy as np

import maapetit.agent.main  # noqa: F401 - ensures @agent_action decorators execute
from maapetit.agent.action.island_forage import ForagingCoordinator
from maapetit.agent.foraging_vision import (
    TreeCandidate,
    contains_rare_flower_keyword,
    detect_swing_drop_activity,
    detect_tree_trunks,
    has_colorful_flower_at_feet,
)
from maapetit.agent.island_map import (
    IslandMemoryStore,
    RouteWaypoint,
    analyze_map_semantics,
    estimate_map_pan_offset,
    extract_walkable_grid_cells,
    plan_astar_grid_path,
    select_next_boustrophedon_cell,
)
from maapetit.agent.registration import _ACTION_TYPES
from maapetit.agent.river_bug_vision import (
    analyze_riverbank_contour,
    detect_bug_or_meteor_target,
    detect_river_fish,
    segment_inland_freshwater,
)
from maapetit.agent.tool_wheel import ToolWheelTracker, slot_xy_for_angle

ROOT = Path(__file__).resolve().parents[1]


class _FakeJob:
    succeeded = True

    def wait(self):
        return self


class _FakeController:
    def __init__(self):
        self.keys_down: list[int] = []
        self.keys_up: list[int] = []

    def post_key_down(self, vk: int):
        self.keys_down.append(vk)
        return _FakeJob()

    def post_key_up(self, vk: int):
        self.keys_up.append(vk)
        return _FakeJob()

    def post_click(self, x: int, y: int):
        return _FakeJob()

    def post_relative_move(self, dx: int, dy: int):
        return _FakeJob()


class _FakeAdapter:
    def __init__(self, controller: _FakeController):
        self.controller = controller
        self.held: set[int] = set()
        self.mouse_clicks: list[tuple[int, float]] = []
        self.wheel_moves: list[tuple[int, int]] = []

    def click_mouse(self, contact: int = 0, *, seconds: float = 0.05) -> bool:
        self.mouse_clicks.append((contact, seconds))
        return True

    def move_cursor(self, x: int, y: int) -> bool:
        self.wheel_moves.append((x, y))
        return True

    def release_key(self, vk: int) -> None:
        self.held.discard(vk)

    def release(self) -> None:
        self.held.clear()


class _FakeBind:
    kind = "key"
    code = 0x46  # F


class _FakeRuntime:
    def __init__(self, frames: list[np.ndarray]):
        self.controller = _FakeController()
        self.stopped = False
        self.game_keys = {"interact": _FakeBind(), "tool_ring": _FakeBind()}
        self._frames = list(frames)
        self._idx = 0
        self.logs: list[str] = []

    def capture(self) -> np.ndarray:
        frame = self._frames[min(self._idx, len(self._frames) - 1)]
        self._idx += 1
        return frame.copy()

    def sleep(self, _seconds: float) -> None:
        return None

    def log(self, msg: str, *, detail: bool = False) -> None:
        self.logs.append(msg)

    def press_key(self, _name: str, *, post_delay: float = 0.1) -> bool:
        return True

    def click(self, _x: int, _y: int, *, post_delay: float = 0.1) -> bool:
        return True


class IslandPatrolSuiteTests(unittest.TestCase):
    def test_actions_pipeline_and_presets_wired_cleanly(self):
        expected_actions = {
            "maapetit.island_forage",
            "maapetit.river_fishing",
            "maapetit.bug_patrol",
            "maapetit.record_island_route",
            "maapetit.manage_island_memory",
        }
        self.assertTrue(expected_actions.issubset(set(_ACTION_TYPES.keys())))

        pipeline = json.loads((ROOT / "resource/pipeline/common.json").read_text(encoding="utf-8"))
        patrol_tasks = json.loads((ROOT / "tasks/IslandPatrol.json").read_text(encoding="utf-8"))
        presets = json.loads((ROOT / "tasks/Presets.json").read_text(encoding="utf-8"))

        for task in patrol_tasks["task"]:
            entry = task["entry"]
            self.assertIn(entry, pipeline)
            self.assertIn(pipeline[entry]["custom_action"], expected_actions)

        all_task_names: set[str] = set()
        interface = json.loads((ROOT / "interface.json").read_text(encoding="utf-8"))
        for rel in interface["import"]:
            doc = json.loads((ROOT / rel).read_text(encoding="utf-8"))
            for t in doc.get("task", []):
                all_task_names.add(t["name"])

        daily_suite = next((p for p in presets["preset"] if p["name"] == "DailyFullSuite"), None)
        self.assertIsNotNone(daily_suite, "DailyFullSuite preset must exist for 06:00 scheduling")
        for item in daily_suite["task"]:
            self.assertIn(item["name"], all_task_names)

    def test_tool_wheel_geometry_and_custom_slot_ocr_discovery(self):
        # 0° = 12 o'clock (640, 206), 90° = 3 o'clock (794, 360), 180° = 6 o'clock (640, 514)
        self.assertEqual(slot_xy_for_angle(0.0), (640, 206))
        self.assertEqual(slot_xy_for_angle(90.0), (794, 360))
        self.assertEqual(slot_xy_for_angle(180.0), (640, 514))

        # Suppose user moved `捕虫网` (`bug_net`) from default 45° to custom 270° (9 o'clock: x=486, y=360)
        custom_xy = slot_xy_for_angle(270.0)
        wheel_frame = np.full((720, 1280, 3), 40, dtype=np.uint8)

        class _WheelRuntime(_FakeRuntime):
            def find_text(self, keywords, *, roi=None, frame=None):
                if "工具焕新" in keywords:
                    return (640, 620)
                if "捕虫网" in keywords and roi is not None:
                    rx, ry, rw, rh = roi
                    if rx <= custom_xy[0] <= rx + rw and ry <= custom_xy[1] <= ry + rh:
                        return custom_xy
                return None

        rt = _WheelRuntime([wheel_frame])
        ad = _FakeAdapter(rt.controller)
        tracker = ToolWheelTracker(fishing_vision=None)
        with mock.patch("maapetit.agent.tool_wheel.relative_camera", return_value=True):
            ok = tracker.ensure_equipped(rt, ad, "bug_net", frame=wheel_frame)
        self.assertTrue(ok)
        self.assertEqual(tracker.current_tool, "bug_net")
        self.assertEqual(tracker.learned_angles.get("bug_net"), 270.0)

    def test_map_semantics_separates_exterior_ocean_from_inland_river(self):
        # Build synthetic M-map: exterior deep-blue ocean touching all borders, green/tan island in center,
        # and an interior blue river winding across the island without touching the viewport border.
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        frame[:, :] = (175, 110, 35)  # BGR ocean blue touching borders
        cv2.rectangle(frame, (310, 130), (980, 560), (95, 175, 125), thickness=-1)  # Walkable green land
        cv2.rectangle(frame, (540, 210), (610, 470), (185, 130, 45), thickness=-1)  # Inland freshwater river

        sem = analyze_map_semantics(frame)
        # Ocean point near border (280, 200) -> ocean_mask > 0, inland_water_mask == 0
        self.assertGreater(int(sem.ocean_mask[200, 280]), 0)
        self.assertEqual(int(sem.inland_water_mask[200, 280]), 0)
        # River center (575, 320) -> inland_water_mask > 0, ocean_mask == 0, land_mask == 0
        self.assertGreater(int(sem.inland_water_mask[320, 575]), 0)
        self.assertEqual(int(sem.ocean_mask[320, 575]), 0)
        self.assertEqual(int(sem.land_mask[320, 575]), 0)
        # Land point (430, 320) -> land_mask > 0
        self.assertGreater(int(sem.land_mask[320, 430]), 0)
        self.assertGreater(len(sem.riverbank_points), 3)

        cells = extract_walkable_grid_cells(sem)
        self.assertGreater(len(cells), 20)

    def test_map_pan_offset_and_astar_cliff_avoidance(self):
        rng = np.random.default_rng(42)
        world_canvas = rng.integers(50, 210, size=(900, 1500, 3), dtype=np.uint8)
        world_canvas = cv2.GaussianBlur(world_canvas, (9, 9), 2.0)

        frame_a = world_canvas[60 : 60 + 720, 80 : 80 + 1280].copy()
        # Pan map viewport right by +44 px and down by +28 px
        frame_b = world_canvas[88 : 88 + 720, 124 : 124 + 1280].copy()
        offset = estimate_map_pan_offset(frame_a, frame_b)
        self.assertIsNotNone(offset)
        dx, dy = offset
        self.assertAlmostEqual(dx, 44.0, delta=4.0)
        self.assertAlmostEqual(dy, 28.0, delta=4.0)

        # A* pathfinding around a learned 2-tier cliff wall separating x=1 from x=2 at y=0..1
        walkable = {(x, y) for x in range(4) for y in range(3)}
        cliff_edges = {(1, 0, 2, 0), (1, 1, 2, 1)}
        path = plan_astar_grid_path((0, 0), (3, 0), walkable, cliff_edges)
        self.assertTrue(path)
        self.assertEqual(path[0], (0, 0))
        self.assertEqual(path[-1], (3, 0))
        # Path must detour via row y=2!
        self.assertTrue(any(cell[1] == 2 for cell in path))

        nxt = select_next_boustrophedon_cell((0, 0), walkable, {(0, 0)}, cliff_edges)
        self.assertIsNotNone(nxt)
        self.assertEqual(nxt[0][1], 0)  # Prefers sweeping along current row y=0

    def test_island_memory_0600_rollover_preserves_flowerbeds_and_routes(self):
        with tempfile.TemporaryDirectory() as tmp:
            mem_path = Path(tmp) / "island_memory.json"
            with mock.patch("maapetit.agent.island_map.server_day_key", return_value="2026-12-10"):
                store = IslandMemoryStore(path=mem_path)
                store.mark_visited(400.0, 300.0)
                store.mark_tree_chopped(420.0, 315.0)
                store.add_flowerbed_zone(500.0, 500.0, radius=45.0, name="HybridGarden")
                store.mark_cliff_blocked((3, 4), (4, 4))
                store.save_route("morning_loop", [RouteWaypoint(350.0, 280.0, 90.0, 1.5)])
                store.save()

                self.assertTrue(store.is_tree_chopped(422.0, 316.0))
                self.assertTrue(store.is_in_flowerbed_zone(515.0, 510.0))

            # Advance past 06:00 to next server day: daily visited cells & chopped trees reset,
            # while flowerbed geofences, learned cliffs, and recorded routes remain intact!
            with mock.patch("maapetit.agent.island_map.server_day_key", return_value="2026-12-11"):
                reloaded = IslandMemoryStore(path=mem_path)
                self.assertEqual(len(reloaded.visited_cells), 0)
                self.assertFalse(reloaded.is_tree_chopped(422.0, 316.0))
                self.assertTrue(reloaded.is_in_flowerbed_zone(515.0, 510.0))
                self.assertIn((3, 4, 4, 4), reloaded.cliff_edges)
                self.assertEqual(len(reloaded.get_route("morning_loop")), 1)

    def test_tree_trunk_detection_and_flowerbed_protection_filters(self):
        frame = np.full((720, 1280, 3), (75, 150, 90), dtype=np.uint8)  # Grass field
        # 1. Vertical brown tree trunk at x=410..446, y=250..390 with lush green canopy at y=165..255
        cv2.rectangle(frame, (365, 165), (490, 255), (45, 135, 55), thickness=-1)
        cv2.rectangle(frame, (412, 250), (446, 390), (45, 78, 118), thickness=-1)
        # 2. Wide horizontal brown cliff dirt wall at x=760..980, y=310..342 (must NOT be detected as tree!)
        cv2.rectangle(frame, (760, 310), (980, 342), (48, 82, 120), thickness=-1)

        trunks = detect_tree_trunks(frame)
        self.assertEqual(len(trunks), 1)
        self.assertAlmostEqual(trunks[0].cx, 429.0, delta=10.0)

        # Feet flora test: pure green weeds -> False; vivid pink/violet flower petals -> True
        self.assertFalse(has_colorful_flower_at_feet(frame))
        flower_frame = frame.copy()
        cv2.circle(flower_frame, (635, 455), 22, (195, 55, 235), thickness=-1)
        self.assertTrue(has_colorful_flower_at_feet(flower_frame))

        self.assertTrue(contains_rare_flower_keyword("拾取 紫霞百合"))
        self.assertTrue(contains_rare_flower_keyword("拾取 蓝玫瑰", extra_blacklist=("蓝玫瑰",)))
        self.assertFalse(contains_rare_flower_keyword("拾取 杂草"))

    def test_chop_tree_skips_after_1st_empty_swing_and_caps_at_3_swings(self):
        still_frame = np.full((720, 1280, 3), (75, 150, 90), dtype=np.uint8)
        drop_frame = still_frame.copy()
        # Simulate canopy shake above player + falling wood/fruit chips landing to left/right of player sprite
        cv2.circle(drop_frame, (640, 190), 34, (35, 110, 45), thickness=-1)
        cv2.circle(drop_frame, (495, 390), 28, (50, 190, 240), thickness=-1)
        cv2.circle(drop_frame, (785, 405), 28, (45, 145, 225), thickness=-1)
        self.assertGreaterEqual(detect_swing_drop_activity(still_frame, drop_frame), 0.012)

        cand = TreeCandidate(cx=640.0, bottom_y=450.0, box=(625, 310, 30, 140), area=4200, kind="trunk")

        with tempfile.TemporaryDirectory() as tmp:
            mem = IslandMemoryStore(path=Path(tmp) / "mem.json")
            # Case A: Tree already chopped earlier today -> static post-swing frame -> stops after 1 click!
            rt_empty = _FakeRuntime([still_frame] * 10)
            ad_empty = _FakeAdapter(rt_empty.controller)
            coord_empty = ForagingCoordinator(rt_empty, ad_empty, mem, {"auto_eat": False})
            coord_empty.tool_wheel.ensure_equipped = mock.Mock(return_value=True)
            coord_empty.pickup_detector.detect = mock.Mock(return_value=None)

            res_empty = coord_empty.approach_and_chop_tree(cand, (500.0, 400.0))
            self.assertFalse(res_empty)
            self.assertEqual(len(ad_empty.mouse_clicks), 1, "Depleted tree must stop after 1st test swing")
            self.assertEqual(coord_empty.trees_skipped_empty, 1)

            # Case B: Fresh unchopped tree -> alternating pre/post drop frames -> strictly 3 axe swings + orbit pickup!
            mem2 = IslandMemoryStore(path=Path(tmp) / "mem2.json")
            swing_frames = [still_frame, still_frame, drop_frame, still_frame, drop_frame, still_frame, drop_frame] + [still_frame] * 8
            rt_fresh = _FakeRuntime(swing_frames)
            ad_fresh = _FakeAdapter(rt_fresh.controller)
            coord_fresh = ForagingCoordinator(rt_fresh, ad_fresh, mem2, {"auto_eat": False})
            coord_fresh.tool_wheel.ensure_equipped = mock.Mock(return_value=True)
            coord_fresh.pickup_detector.detect = mock.Mock(return_value=None)

            res_fresh = coord_fresh.approach_and_chop_tree(cand, (610.0, 420.0))
            self.assertTrue(res_fresh)
            self.assertEqual(len(ad_fresh.mouse_clicks), 3, "Fresh tree must cap strictly at 3 axe swings")
            self.assertEqual(coord_fresh.trees_chopped, 1)
            self.assertGreaterEqual(coord_fresh.ground_pickups, 1)

    def test_inland_river_vision_and_stealth_bug_meteor_detection(self):
        # River on left x=0..460, green riverbank on right x=460..1280
        river_frame = np.full((720, 1280, 3), (70, 155, 85), dtype=np.uint8)
        river_frame[150:, :460] = (185, 140, 40)  # Turquoise/cobalt freshwater
        # Dark fish silhouette + gold-rimmed fish inside the river
        cv2.ellipse(river_frame, (280, 360), (20, 10), 15, 0, 360, (60, 45, 15), thickness=-1)
        cv2.ellipse(river_frame, (210, 440), (18, 10), -10, 0, 360, (30, 195, 245), thickness=-1)

        wmask = segment_inland_freshwater(river_frame)
        state = analyze_riverbank_contour(wmask)
        self.assertTrue(state.water_visible)
        self.assertEqual(state.water_side, "left")
        self.assertIsNotNone(state.shore_edge_x)

        fishes = detect_river_fish(river_frame, water_mask=wmask, target_quality="gold_only")
        self.assertTrue(any(f.is_gold for f in fishes))

        # Bug & Flying Meteor (`飞流星`) detection vs camera pan rejection
        grass_a = np.full((720, 1280, 3), (72, 148, 86), dtype=np.uint8)
        grass_b = grass_a.copy()
        cv2.circle(grass_b, (470, 350), 10, (210, 225, 240), thickness=-1)  # Fluttering butterfly wing
        bug_hit = detect_bug_or_meteor_target(grass_a, grass_b)
        self.assertIsNotNone(bug_hit)
        self.assertFalse(bug_hit.is_meteor)

        meteor_frame = grass_a.copy()
        cv2.circle(meteor_frame, (820, 330), 14, (220, 235, 45), thickness=-1)  # Glowing cyan-gold halo
        cv2.circle(meteor_frame, (820, 330), 6, (250, 252, 255), thickness=-1)  # White-hot meteor core
        meteor_hit = detect_bug_or_meteor_target(grass_a, meteor_frame)
        self.assertIsNotNone(meteor_hit)
        self.assertTrue(meteor_hit.is_meteor)

        # Global camera pan (high background MAD) must NOT false-trigger stealth sneak
        panned = np.clip(grass_a.astype(np.int16) + 25, 0, 255).astype(np.uint8)
        self.assertIsNone(detect_bug_or_meteor_target(grass_a, panned))


if __name__ == "__main__":
    unittest.main()
