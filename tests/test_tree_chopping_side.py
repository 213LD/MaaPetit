from __future__ import annotations

import contextlib
import json
import math
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from maapetit.agent import tree_chopping_side as sv
from maapetit.agent.action import tree_chopping_side as side
from maapetit.agent.action.tree_chopping import TreeChoppingAction, TreeChoppingResult, run_tree_chopping_loop
from maapetit.agent.game_keys import GameKeys
from maapetit.agent.tree_chopping_vision import TreeChoppingVision

from .test_tree_chopping import _VirtualTileWorld, _install_swing_recorder
from .test_tree_chopping_line import _line_world, _patched_camera


def _side_frame(lighting: str = "day") -> np.ndarray:
    """A horizontal white-line road through the feet, chopping spots two cells apart above it."""
    cells = {(x, 0): "path" for x in range(-8, 9)}
    spots = (-6, -4, -2, 2, 4, 6)
    cells.update({(x, -1): "chop" for x in spots})
    world = _VirtualTileWorld(cells, route_style="line", lighting=lighting, tree_cells={(x, -2) for x in spots})
    return world.capture()


def _sight(tiles=(), right=("edge", 1276.0, None, None), left=("edge", 4.0, None, None), feet=()) -> sv.SideSight:
    road = sv.SideRoad(450.0, 0.0, np.zeros((10, 2)), sv.RoadEnd(left[1], left[0], left[2], left[3]),
                       sv.RoadEnd(right[1], right[0], right[2], right[3]), list(feet))
    return sv.SideSight(road, [sv.SideTile(float(x), 383.0, 85, "full", 1) for x in tiles], 20.0)


class SideVisionTests(unittest.TestCase):
    def test_road_and_tiles_by_day_and_night(self) -> None:
        for lighting in ("day", "night"):
            with self.subTest(lighting=lighting):
                sight = sv.see(_side_frame(lighting))
                self.assertIsNotNone(sight.road)
                assert sight.road is not None
                self.assertLessEqual(abs(sight.road.dy), 6)
                self.assertLessEqual(abs(sight.road.deg), 1.0)
                self.assertEqual((sight.road.left.reason, sight.road.right.reason), ("edge", "edge"))
                whole = [round(t.x - sv.OX) for t in sight.tiles_on(1) if t.kind == "full"]
                for x in (-400, -200, 200, 400):
                    self.assertTrue(any(abs(w - x) <= 15 for w in whole), (x, whole))
                self.assertFalse(sight.tiles_on(-1))

    def test_ground_shift_follows_a_strafe(self) -> None:
        a = _side_frame()
        b = np.roll(a, -40, axis=1)  # The ground slides left: the character walked right.
        dx, _dy, r = sv.ground_shift(a, b)
        self.assertGreaterEqual(r, sv.VO_MIN_RESPONSE)
        self.assertAlmostEqual(dx, -40.0, delta=3.0)

    def test_tile_shift_matches_the_row_and_rejects_a_cell_off(self) -> None:
        prev = [(840.0, 383.0), (1027.0, 383.0)]
        cur = [(800.0, 383.0), (987.0, 383.0)]
        d = sv.tile_shift(prev, cur, direction=+1)
        self.assertIsNotNone(d)
        assert d is not None
        self.assertAlmostEqual(d, -40.0 * sv.PITCH_ROAD / sv.pitch_at(383.0), delta=1.0)
        # Walking left the ground moves right, and one cell (187 px) the other way is more than a frame's shift.
        self.assertIsNone(sv.tile_shift(prev, cur, direction=-1))


class LegTrackTests(unittest.TestCase):
    def test_tiles_scale_to_the_road_row_and_correct_the_position(self) -> None:
        tr = sv.LegTrack(+1)
        for st in (1, 2):
            tr.observe(_sight([840, 1027, 1214]), st)
        self.assertEqual([round(t.u) for t in tr.tiles], [214, 414, 614])
        tr.moved(212.0)  # Walked 200, the shift measured 12 too many.
        info = tr.observe(_sight([653, 840, 1027]), 3)
        self.assertAlmostEqual(tr.s, 200.0, delta=2.0)
        self.assertAlmostEqual(info.get("fix", 0.0), -12.0, delta=2.0)
        first = tr.target(None, 70.0)
        assert first is not None
        self.assertAlmostEqual(first.u, 214.0, delta=3.0)
        first.chopped = True
        second = tr.target(None, 70.0)
        assert second is not None
        self.assertAlmostEqual(second.u, 414.0, delta=3.0)

    def test_corner_needs_two_sightings_and_drops_once_the_road_runs_past(self) -> None:
        tr = sv.LegTrack(+1)
        tr.observe(_sight(right=("hidden", 1000.0, "down", 1010.0)), 1)
        self.assertIsNone(tr.stop_at())
        tr.observe(_sight(right=("hidden", 1004.0, "down", 1012.0)), 2)
        corner = tr.stop_at()
        assert corner is not None
        self.assertEqual(corner.kind, "down")
        self.assertAlmostEqual(corner.u, 371.0, delta=4.0)
        for st in (3, 4, 5):
            tr.observe(_sight(), st)
        self.assertIsNone(tr.stop_at())

    def test_tiles_past_the_corner_belong_to_the_next_leg(self) -> None:
        tr = sv.LegTrack(+1)
        for st in (1, 2):
            tr.observe(_sight([840, 1214], right=("stop", 1000.0, "up", 1000.0)), st)
        corner = tr.stop_at()
        tile = tr.target(corner, 70.0)
        assert corner is not None and tile is not None
        self.assertAlmostEqual(tile.u, 214.0, delta=3.0)

    def test_vertical_road_at_the_leg_start_is_the_one_just_come_along(self) -> None:
        tr = sv.LegTrack(+1)
        for st in (1, 2, 3):
            tr.observe(_sight(right=("hidden", 700.0, None, None), feet=("down",)), st)
        self.assertIsNone(tr.stop_at())

    def test_corner_at_the_feet_replaces_the_same_corner_measured_from_afar(self) -> None:
        tr = sv.LegTrack(+1)
        for st in (1, 2):
            tr.observe(_sight(right=("hidden", 900.0, "down", 960.0)), st)
        tr.moved(250.0)
        for st in (3, 4):
            tr.observe(_sight(right=("none", None, None, None), feet=("down",)), st)
        corner = tr.stop_at()
        assert corner is not None
        self.assertAlmostEqual(corner.u, 250.0, delta=5.0)
        self.assertEqual(len(tr.ends), 1)

    def test_overshot_corner_is_walked_back_to(self) -> None:
        tr = sv.LegTrack(+1)
        for st in (1, 2):
            tr.observe(_sight(right=("hidden", 900.0, "down", 940.0)), st)
        tr.moved(450.0)
        tr.observe(_sight(right=("none", None, None, None)), 3)
        corner = tr.stop_at()
        assert corner is not None
        self.assertEqual(corner.kind, "down")
        self.assertLess(tr.fwd(corner.u), -100.0)

    def test_tile_hidden_under_the_character_at_the_start_is_chopped_after_passing_it(self) -> None:
        tr = sv.LegTrack(+1)
        tr.observe(_sight([1027]), 1)
        tr.moved(250.0)
        for st in (2, 3):
            tr.observe(_sight([500, 840]), st)
        tile = tr.target(None, 70.0)
        assert tile is not None
        self.assertAlmostEqual(tile.u, 100.0, delta=10.0)
        # Tiles already behind on the very first frame lie before the start and are not walked back to.
        tr = sv.LegTrack(+1)
        for st in (0, 1):
            tr.observe(_sight([306, 480, 856, 1040]), st)
        tile = tr.target(None, 70.0)
        assert tile is not None
        self.assertGreater(tr.fwd(tile.u), 0.0)

    def test_walking_left_looks_to_the_left(self) -> None:
        tr = sv.LegTrack(-1)
        for st in (1, 2):
            tr.observe(_sight([440, 253], left=("stop", 200.0, "up", 200.0)), st)
        corner = tr.stop_at()
        tile = tr.target(corner, 70.0)
        assert corner is not None and tile is not None
        self.assertLess(corner.u, 0.0)
        self.assertTrue(-250.0 < tile.u < 0.0)


class NoStepLimitTests(unittest.TestCase):
    """A route has no step limit; only a long run of steps without chopping stops it as stuck."""

    def _route(self, chop_every: int | None, **options: int) -> side._SideRoute:
        route = object.__new__(side._SideRoute)
        route.logs = []
        route.runtime = SimpleNamespace(stopped=False, log=route.logs.append)
        route.opt = side.SideRouteOptions(**options)
        route.ahead = 1
        route.trees = route.eaten = route.steps = route.chop_step = 0
        route.mover = SimpleNamespace(lat_speed=100.0)
        route.log = lambda text, show=False: None
        route.startup = lambda: None

        def step() -> None:
            route.steps += 1
            if chop_every and route.steps % chop_every == 0:
                route.trees += 1
                route.chop_step = route.steps
            if route.trees >= 600:
                raise side._Stop(True, "route_end", "")

        route.step = step
        return route

    def test_long_route_is_not_cut_short(self) -> None:
        with patch.object(side.tc, "_reset_trace_sequence"):
            result = self._route(chop_every=4).run()
        self.assertEqual((result.stop_reason, result.trees_chopped), ("route_end", 600))
        self.assertGreater(result.grid_steps, 1500)

    def test_steps_without_chopping_stop_like_the_forward_walk(self) -> None:
        with patch.object(side.tc, "_reset_trace_sequence"):
            route = self._route(chop_every=None)
            result = route.run()
        budget = side.tc.DEFAULT_MAX_STEPS_WITHOUT_TREE
        self.assertEqual((result.stop_reason, result.grid_steps), ("steps_without_tree", budget))
        self.assertFalse(result.succeeded)
        self.assertTrue(any(f"连续 {budget} 步没有砍到树" in m for m in route.logs))

    def test_step_budget_comes_from_the_action_params(self) -> None:
        with patch.object(side.tc, "_reset_trace_sequence"):
            result = self._route(chop_every=None, max_steps_without_tree=30).run()
        self.assertEqual((result.stop_reason, result.grid_steps), ("steps_without_tree", 30))


class StepOntoTileTests(unittest.TestCase):
    """Chopping first steps onto the tile with a short press whatever the facing (the game turns in place first), then
    checked corrections; a correction that did not move the character is pressed longer."""

    def _route(self, offs: list[float]) -> tuple[side._SideRoute, list[tuple[str, float]], list[str]]:
        it = iter(offs)
        keys: list[tuple[str, float]] = []
        route = object.__new__(side._SideRoute)

        def hold(key: str, seconds: float) -> float:
            keys.append((key, seconds))
            mover.facing = key
            return seconds

        def vertical(px: float, lo: float = 0.06, hi: float = 0.7) -> tuple[float, bool]:
            return hold("forward" if px >= 0 else "backward", max(lo, 0.3)), False

        mover = SimpleNamespace(facing="right", settle=lambda s: None, face_tree=lambda: False, hold=hold,
                                vertical=vertical)
        route.mover = mover
        route.opt = side.SideRouteOptions(chop_hold_s=2.0)
        route.runtime = route.adapter = route.vision = route.food_vision = None
        route.pickup_detector = route.dialogue_detector = None
        route.trees = route.eaten = route.stuck = route.steps = route.chop_step = 0
        logs: list[str] = []
        route.log = lambda text, show=False: logs.append(text)
        route.capture = lambda: np.zeros((720, 1280, 3), np.uint8)
        route.break_vo = lambda: None
        route.return_to_road = lambda: True
        self._see = patch.object(sv, "see", side_effect=lambda f: SimpleNamespace(road=SimpleNamespace(dy=next(it))))
        return route, keys, logs

    def _chop(self, route: side._SideRoute) -> SimpleNamespace:
        tile = SimpleNamespace(chopped=False)
        with (
            self._see,
            patch.object(side.tc, "_execute_chop_and_pickup", return_value=("ok", 0, "north")),
            patch.object(side.tc, "_save_trace_snapshot"),
        ):
            route.chop(tile, 0.0)
        return tile

    def test_first_press_is_short_whatever_the_facing(self) -> None:
        route, keys, _ = self._route([50.0])
        self.assertTrue(self._chop(route).chopped)
        self.assertEqual(keys, [("forward", side.STEP_FIRST_S)])

    def test_correction_that_did_not_move_is_pressed_longer_and_checked(self) -> None:
        route, keys, logs = self._route([8.0, 8.0, 52.0])  # Turned only, then a correction that did not move.
        self.assertTrue(self._chop(route).chopped)
        self.assertEqual(len(keys), 3, keys)  # The step and two corrections.
        self.assertGreaterEqual(keys[1][1], side.STEP_FIX_MIN_S)
        self.assertGreaterEqual(keys[2][1], side.STEP_FIX_MIN_S + side.STEP_FIX_MORE_S - 1e-9)
        self.assertIn("离路52", next(t for t in logs if t.startswith("砍树")))


def _assert_each_spot_chopped_once_facing_up(
    test: unittest.TestCase, records, spot_to_tree: dict[tuple[int, int], tuple[int, int]], chop_hits: int = 3
) -> None:
    """Each tree chopped once, standing on its chopping spot, the trunk straight up the screen, facing it (`W`)."""
    hit: list[tuple[int, int]] = []
    for idx in range(0, len(records), chop_hits):
        wx, wy, yaw, code = records[idx]
        rad = math.radians(yaw)
        right = (math.cos(rad), math.sin(rad))
        up = (math.sin(rad), -math.cos(rad))
        best = min(spot_to_tree, key=lambda c: math.hypot(c[0] - wx, c[1] - wy))
        tree = spot_to_tree[best]
        rel = (tree[0] - wx, tree[1] - wy)
        where = f"swing group #{idx // chop_hits + 1} at ({wx:.2f},{wy:.2f}) spot={best} tree={tree}"
        test.assertLessEqual(math.hypot(best[0] - wx, best[1] - wy), 0.5, f"not on the chopping spot: {where}")
        test.assertLessEqual(abs(rel[0] * right[0] + rel[1] * right[1]), 0.5, where)
        test.assertGreater(rel[0] * up[0] + rel[1] * up[1], 0.5, where)
        test.assertEqual(code, ord("W"), f"not facing the trunk: {where}")
        hit.append(best)
    test.assertEqual(len(set(hit)), len(hit), f"duplicate chop: {hit}")


@contextlib.contextmanager
def _side_sim(world: _VirtualTileWorld):
    """The simulator has no clock of its own: a held key moves it by the time waited, so the hold that captures
    frames while walking is played in 0.1 s slices; its capture takes no keyword arguments."""

    def _capture(*_args, **_kwargs):
        return _VirtualTileWorld.capture(world)

    def _hold_watch(adapter, key, seconds, poll):
        left = float(seconds)
        with adapter.pressed(key):
            while left > 1e-9:
                d = min(side.WATCH_INTERVAL_S, left)
                adapter.wait(d, restore=False)
                left -= d
                if left > side.WATCH_MIN_LEFT_S:
                    poll()
        return float(seconds), False

    with (
        _patched_camera(world),
        patch.object(world, "capture", side_effect=_capture),
        patch.object(side, "_hold_watch", side_effect=_hold_watch),
    ):
        yield


class SideRouteLoopTests(unittest.TestCase):
    """Whole white-line routes walked sideways in the simulator (`line_walk="side"`)."""

    def setUp(self) -> None:
        self.vision = TreeChoppingVision()

    def _run(self, world: _VirtualTileWorld, tree_side: str) -> TreeChoppingResult:
        with _side_sim(world):
            return run_tree_chopping_loop(
                world,
                world,
                self.vision,
                route_style="line",
                line_walk="side",
                tree_side=tree_side,
                line_detector="cv",
                chop_hits=3,
                max_steps_without_tree=200,
            )

    def test_straight_route_by_day_and_night_trees_on_either_side(self) -> None:
        for lighting in ("day", "night"):
            for tree_side, sx in (("left", -1), ("right", 1)):
                with self.subTest(lighting=lighting, tree_side=tree_side):
                    cells = {(0, y): "path" for y in range(0, -12, -1)}
                    spurs = {(sx, y): (2 * sx, y) for y in (-2, -4, -6, -8, -10)}
                    cells.update({sp: "chop" for sp in spurs})
                    world = _line_world(cells, spurs, lighting=lighting)
                    records = _install_swing_recorder(world)
                    res = self._run(world, tree_side)
                    self.assertTrue(res.succeeded, world.logs[-8:])
                    self.assertEqual(res.stop_reason, "route_end")
                    self.assertEqual(res.trees_chopped, 5)
                    _assert_each_spot_chopped_once_facing_up(self, records, spurs)
                    self.assertTrue(any("镜头向" in m and "转 90°" in m for m in world.logs))

    def test_right_angle_corner_starts_a_new_leg(self) -> None:
        # North five cells, then east; trees on the walker's left: west of the first leg, north of the second.
        cells = {**{(0, y): "path" for y in range(0, -7, -1)}, **{(x, -6): "path" for x in range(1, 8)}}
        spurs = {(-1, -2): (-2, -2), (-1, -4): (-2, -4), (3, -7): (3, -8), (5, -7): (5, -8), (7, -7): (7, -8)}
        cells.update({sp: "chop" for sp in spurs})
        world = _line_world(cells, spurs)
        records = _install_swing_recorder(world)
        res = self._run(world, "left")
        self.assertTrue(res.succeeded, world.logs[-8:])
        self.assertEqual(res.stop_reason, "route_end")
        self.assertEqual(res.trees_chopped, 5)
        _assert_each_spot_chopped_once_facing_up(self, records, spurs)
        self.assertTrue(any("第 1 个拐角" in m for m in world.logs))

    def test_ultrawide_capture_is_refused(self) -> None:
        cells = {(0, y): "path" for y in range(0, -6, -1)}
        world = _line_world(cells, {})
        world.viewport = SimpleNamespace(aspect_dev=21 / 9 / (16 / 9))
        res = self._run(world, "left")
        self.assertFalse(res.succeeded)
        self.assertEqual(res.stop_reason, "unsupported_aspect")

    def test_no_road_under_the_feet_stops_without_moving_off(self) -> None:
        world = _line_world({(5, 5): "path"}, {})
        res = self._run(world, "left")
        self.assertFalse(res.succeeded)
        self.assertEqual(res.trees_chopped, 0)
        self.assertIn(res.stop_reason, ("no_start_line", "nothing_ahead"))


if __name__ == "__main__":
    unittest.main()


def _decider(track: sv.LegTrack, sight: sv.SideSight) -> tuple[side._SideRoute, list[float]]:
    """A route that only decides: walks are recorded, nothing is pressed."""
    route = object.__new__(side._SideRoute)
    walks: list[float] = []
    route.ahead = track.ahead
    route.track = track
    route.sight = sight
    route.mover = SimpleNamespace(settle=lambda s=0.0: None, lat_speed=300.0)
    route.walk = walks.append
    route.log = lambda text, show=False: None
    route.trees = route.steps = 0
    route.no_road = route.yaw_flips = route.stuck = route.align_tries = route.corner_tries = route.end_waits = 0
    route.last_skew = None
    route.last_rail = 0.0
    route.pending_turn = None
    route.end_wait_kept = False
    return route, walks


class CornerSeenOnceTests(unittest.TestCase):
    """A corner seen only once is walked to and looked at again, but never one the road was seen running on past
    (it would be walked back to and waited at until the step budget ran out), and only for a few frames."""

    def test_overruled_corner_is_not_walked_back_to(self) -> None:
        tr = sv.LegTrack(+1)
        tr.s = 500.0
        tr.ends.append(sv.EndRec(480.0, "up", seen=1, passes=2))  # Just walked past; the road runs on beyond it.
        route, walks = _decider(tr, _sight())
        decision = route.decide()
        self.assertNotIn("只看到一次", decision)
        self.assertEqual(walks, [side.CRUISE_PX])

    def test_a_corner_just_walked_past_can_still_be_overruled(self) -> None:
        tr = sv.LegTrack(+1)
        tr.s = 500.0
        rec = sv.EndRec(480.0, "up")
        tr.ends.append(rec)
        for _ in range(2):
            tr._passes(tr.s + 300.0)
        self.assertTrue(rec.overruled)
        self.assertFalse(rec.unsure)

    def test_waits_on_a_corner_seen_once_a_few_frames_then_walks_on(self) -> None:
        tr = sv.LegTrack(+1)
        tr.s = 500.0
        tr.ends.append(sv.EndRec(505.0, "down"))
        route, walks = _decider(tr, _sight())
        decisions = [route.decide() for _ in range(side.UNSURE_LOOKS + 1)]
        self.assertTrue(all("停一下再看" in d for d in decisions[:-1]), decisions)
        self.assertEqual(walks, [side.CRUISE_PX])
        self.assertNotIn("只看到一次", decisions[-1])

    def test_end_wait_counter_survives_only_end_waits(self) -> None:
        tr = sv.LegTrack(+1)
        tr.s = 500.0
        route, _ = _decider(tr, _sight())
        route.end_waits = 2
        route.decide()  # Walks on: not a wait at the end.
        self.assertEqual(route.end_waits, 0)


class _PauseAdapter:
    """A foreground input on a fake task clock; `pause_after` polls the session bumps the generation (a pause)."""

    def __init__(self, clock: list[float], pause_after: int | None) -> None:
        self.clock = clock
        self.pause_after = pause_after
        self.generation = 0
        self.polls = 0
        self.waits: list[float] = []

    @contextmanager
    def pressed(self, key: str):
        yield

    def check(self) -> None:
        pass

    def wait(self, seconds: float, *, restore: bool = True) -> None:
        self.waits.append(seconds)
        self.clock[0] += seconds

    def poll(self) -> None:
        self.polls += 1
        self.clock[0] += 0.03
        if self.pause_after is not None and self.polls >= self.pause_after:
            self.generation += 1


class PausedPressTests(unittest.TestCase):
    """A pause (game window left the front) mid-press: the task clock stops, the session releases the key; the press
    ends there and its travel is neither filled in nor used to calibrate the walking speed."""

    def _hold(self, pause_after: int | None) -> tuple[float, bool, _PauseAdapter]:
        clock = [0.0]
        adapter = _PauseAdapter(clock, pause_after)
        with patch.object(side, "task_time", SimpleNamespace(monotonic=lambda: clock[0])):
            held, cut = side._hold_watch(adapter, "right", 0.6, adapter.poll)  # type: ignore[arg-type]
        return held, cut, adapter

    def test_uninterrupted_press_runs_its_length(self) -> None:
        held, cut, adapter = self._hold(None)
        self.assertFalse(cut)
        self.assertAlmostEqual(held, 0.6, delta=0.05)
        self.assertGreater(adapter.polls, 2)

    def test_pause_ends_the_press(self) -> None:
        held, cut, adapter = self._hold(1)
        self.assertTrue(cut)
        self.assertLess(held, 0.1)
        self.assertEqual(adapter.waits, [])  # The rest of the press is not waited out.

    def test_cut_press_adds_no_overrun_travel(self) -> None:
        for cut, extra in ((False, True), (True, False)):
            with self.subTest(cut=cut):
                mover = side._Mover(SimpleNamespace(), SimpleNamespace(), +1)  # type: ignore[arg-type]
                mover.watch = lambda: None
                with patch.object(side, "_hold_watch", side_effect=lambda a, k, s, p: (s + 3.0, cut)):
                    moved = mover.walk(400.0)
                self.assertEqual(moved > 400.0, extra)
                self.assertIs(mover.interrupted, cut)

    def test_plain_press_cut_by_a_pause_is_flagged(self) -> None:
        adapter = SimpleNamespace(generation=0)
        mover = side._Mover(SimpleNamespace(), adapter, +1)  # type: ignore[arg-type]

        def paused(a, key, seconds):
            adapter.generation += 1
            return seconds

        with patch.object(side, "_hold", side_effect=paused):
            mover.vertical(80.0)
        self.assertTrue(mover.interrupted)
        with patch.object(side, "_hold", side_effect=lambda a, k, s: s):
            mover.vertical(80.0)
        self.assertFalse(mover.interrupted)

    def test_route_drops_a_cut_walk(self) -> None:
        tr = sv.LegTrack(+1)
        route, _ = _decider(tr, _sight())
        broke: list[bool] = []
        route.walk = side._SideRoute.walk.__get__(route)
        route.tiles = []
        route.vo_bad = route.vo_good = route.vo_tile = 0
        route.vo_good_px = 0.0
        route.break_vo = lambda: broke.append(True)
        logs: list[str] = []
        route.log = lambda text, show=False: logs.append(text)

        def walk(px: float) -> float:
            route.mover.interrupted = True
            route.mover.last = side._LastMove(px, 9.0, False)
            return px

        route.mover = SimpleNamespace(fwd_key="right", back_key="left", turn_cost=lambda k: 0.0, walk=walk,
                                      settle=lambda s=0.0: None, interrupted=False, last=None)
        route.walk_from = None
        route.walk(300.0)
        self.assertEqual(broke, [True])
        self.assertIsNone(route.walk_from)
        self.assertTrue(any("暂停" in t for t in logs))


class MeasuredTravelTests(unittest.TestCase):
    def test_no_tile_count_follows_measured_travel(self) -> None:
        route = object.__new__(side._SideRoute)
        route.track = sv.LegTrack(+1)
        route.no_tile_px = 0.0
        route.walk_mark = (None, 0.0)
        route.track.moved(150.0)
        route._count_walked()
        route._count_walked()  # Blocked: nothing measured, nothing added.
        self.assertEqual(route.no_tile_px, 150.0)
        route.track = sv.LegTrack(+1)  # A new leg after a turn.
        route.walk_mark = (route.track, 0.0)
        route.track.moved(-40.0)
        route._count_walked()
        self.assertEqual(route.no_tile_px, 190.0)

    def test_walking_speed_calibration_stays_in_range(self) -> None:
        route = object.__new__(side._SideRoute)
        route.ahead = 1
        route.track = sv.LegTrack(+1)
        route.track.moved(1500.0)
        route.mover = SimpleNamespace(lat_speed=490.0)
        route.walk_from = (0.0, side._LastMove(1500.0, 1.0, False))
        route.vo_bad = route.vo_good = route.stuck = 0
        route.vo_good_px = 0.0
        route.walk_turn_s = 0.0
        route._learn_speed()
        self.assertEqual(route.mover.lat_speed, side.LAT_SPEED_RANGE[1])


class ForwardViewTests(unittest.TestCase):
    def test_forward_view_is_told_from_the_side_view_by_day_and_night(self) -> None:
        cells = {(0, y): "path" for y in range(0, -12, -1)}
        spurs = {(-1, y): (-2, y) for y in (-2, -4, -6)}
        cells.update({sp: "chop" for sp in spurs})
        for lighting in ("day", "night"):
            for yaw, forward in ((0.0, True), (90.0, False), (-90.0, False), (30.0, False)):
                with self.subTest(lighting=lighting, yaw=yaw):
                    world = _line_world(cells, spurs, lighting=lighting)
                    world.camera_yaw_deg = yaw
                    self.assertIs(sv.forward_road(world.capture()), forward)


class SunHoursWarningTests(unittest.TestCase):
    """The sideways walk reads the light off the white line: a leftover invalid daylight setting is not warned about."""

    def _run(self, line_walk: str) -> tuple[list[str], dict[str, object]]:
        captured: dict[str, object] = {}
        logs: list[str] = []
        ctx = SimpleNamespace(
            tasker=SimpleNamespace(controller=SimpleNamespace(info={"type": "linux"})),
            get_node_data=lambda name: {},
        )
        argv = SimpleNamespace(node_name="MaaPetit_TreeChopping", custom_action_param=json.dumps(
            {"route_style": "line", "line_walk": line_walk, "sunrise": "18:00", "sunset": "06:00"}))
        runtime = SimpleNamespace(
            log=lambda msg, *a, **k: logs.append(msg), context=ctx, controller=SimpleNamespace(info={"type": "linux"}),
            stopped=False, capture_vertical_scale=1.0, game_keys=GameKeys(), _foreground_input=lambda: SimpleNamespace(),
        )

        def loop(runtime, adapter, vision, **kwargs):
            captured.update(kwargs)
            return SimpleNamespace(succeeded=True)

        with (
            patch("maapetit.agent.action.tree_chopping.Runtime", return_value=runtime),
            patch("maapetit.agent.action.tree_chopping.run_tree_chopping_loop", side_effect=loop),
        ):
            TreeChoppingAction.run.__wrapped__(TreeChoppingAction(), ctx, argv)
        return logs, captured

    def test_only_the_forward_walk_warns(self) -> None:
        for line_walk, warned in (("side", False), ("forward", True)):
            with self.subTest(line_walk=line_walk):
                logs, captured = self._run(line_walk)
                self.assertEqual(captured["line_walk"], line_walk)
                self.assertIs(any("日照设置无效" in m for m in logs), warned)
