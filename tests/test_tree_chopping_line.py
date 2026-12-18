from __future__ import annotations

import contextlib
import math
import unittest
from unittest.mock import patch

import cv2
import numpy as np

from maapetit.agent.action.tree_chopping import TreeChoppingResult, run_tree_chopping_loop
from datetime import datetime, timedelta, timezone

from maapetit.agent.tree_chopping_line import (
    SOIL_BROWN_V_MAX,
    TASK_DAY_S,
    TASK_DAY_V_MIN,
    LineLight,
    detect_route_line,
    detect_task_tiles,
    estimate_route_yaw_deg,
    game_hour_now,
    line_light,
    model_hour,
    observe_line_route,
    parse_sun_hours,
    set_line_light,
    sun_level,
)
from maapetit.agent.tree_chopping_vision import PLAYER_TILE_CENTER_XY, TreeChoppingVision

from .test_tree_chopping import (
    _VirtualTileWorld,
    _assert_each_spur_chopped_once_facing_it,
    _install_swing_recorder,
    _road_with_a_task_tile_every_third_row,
)

OX, OY = PLAYER_TILE_CENTER_XY


def _straight(n: int = 8) -> dict[tuple[int, int], str]:
    return {(0, y): "path" for y in range(0, -n, -1)}


def _frame(cells, pos, *, lighting: str = "day", yaw: float = 0.0, canopy=(), trees=()) -> np.ndarray:
    world = _VirtualTileWorld(
        cells,
        start_xy=pos,
        axe_equipped=True,
        enable_camera_yaw=True,
        camera_yaw_deg=yaw,
        route_style="line",
        lighting=lighting,
        occluded_canopy_cells=set(canopy),
        tree_cells=set(trees),
    )
    return world.capture()


class LineRouteVisionTests(unittest.TestCase):
    def test_rail_and_heading_come_from_the_line_by_day_and_night(self) -> None:
        for lighting in ("day", "night"):
            with self.subTest(lighting=lighting):
                view = observe_line_route(_frame(_straight(), (0.0, -2.0), lighting=lighting))
                self.assertEqual(view.lighting, lighting)
                self.assertAlmostEqual(view.rail_x, OX, delta=3.0)
                self.assertAlmostEqual(view.skew_deg, 0.0, delta=0.5)
                self.assertGreater(view.ahead_px, 300.0)
                self.assertTrue(view.under_feet)
                self.assertFalse(view.end_ahead or view.hidden_ahead)
                self.assertEqual(view.branches, ())

                off = observe_line_route(_frame(_straight(), (0.3, -2.0), lighting=lighting))
                self.assertAlmostEqual(off.rail_x - OX, -30.0, delta=4.0)

    def test_heading_matches_the_camera_yaw_sign_used_by_the_grid_alignment(self) -> None:
        # `estimate_grid_skew_deg` reads a `+8` deg camera yaw as about `-8`: the line must agree.
        for yaw in (8.0, -8.0, 18.0):
            view = observe_line_route(_frame(_straight(), (0.0, -2.0), yaw=yaw))
            self.assertAlmostEqual(view.skew_deg, -yaw, delta=1.0)

    def test_route_end_ahead_and_at_the_feet(self) -> None:
        ahead = observe_line_route(_frame(_straight(), (0.0, -5.0)))
        self.assertTrue(ahead.end_ahead)
        self.assertFalse(ahead.hidden_ahead)
        self.assertAlmostEqual(ahead.ahead_px, 2 * 75, delta=15)

        here = observe_line_route(_frame(_straight(), (0.0, -7.0)))
        self.assertEqual(here.ahead_px, 0.0)
        self.assertTrue(here.under_feet)

        past = observe_line_route(_frame(_straight(), (0.0, -7.8)))
        self.assertFalse(past.under_feet)
        self.assertGreater(past.behind_px, 100.0)

    def test_corner_branches_ahead_and_at_the_feet(self) -> None:
        cells = {**_straight(5), **{(x, -4): "path" for x in range(-1, -5, -1)}}
        for lighting in ("day", "night"):
            with self.subTest(lighting=lighting):
                two_ahead = observe_line_route(_frame(cells, (0.0, -2.0), lighting=lighting))
                west = two_ahead.branch("west")
                self.assertIsNotNone(west)
                self.assertAlmostEqual(west.dy, -150.0, delta=12.0)
                self.assertIsNone(two_ahead.branch("east"))
                self.assertFalse(two_ahead.end_ahead)

                at_feet = observe_line_route(_frame(cells, (0.0, -4.0), lighting=lighting))
                self.assertAlmostEqual(at_feet.branch("west").dy, 0.0, delta=12.0)
                self.assertEqual(at_feet.ahead_px, 0.0)

    def test_z_bend_is_a_jog_off_the_players_own_leg_and_a_corner_is_not(self) -> None:
        # Live 12-12 12:00: close to a one-tile Z bend the next leg, seen above the head, won the fit and read as
        # the player standing a tile off the line; the route then turned there and walked off it.
        for lighting in ("day", "night"):
            for py in (-1.0, -2.6, -3.3, -4.0):
                with self.subTest(lighting=lighting, py=py):
                    view = observe_line_route(_frame(_z_bend(), (0.0, py), lighting=lighting))
                    self.assertAlmostEqual(view.rail_x, OX, delta=15)
                    east = view.branch("east")
                    self.assertIsNotNone(east)
                    self.assertTrue(east.jog)
                    self.assertAlmostEqual(east.dy, -75.0 * (4.0 + py), delta=12.0)
        corner = {**{(0, y): "path" for y in range(0, -5, -1)}, **{(x, -4): "path" for x in range(1, 5)}}
        for py in (-1.0, -3.3):
            with self.subTest(corner=py):
                self.assertFalse(observe_line_route(_frame(corner, (0.0, py))).branch("east").jog)

    def test_line_running_into_a_tree_crown_is_hidden_not_ended(self) -> None:
        view = observe_line_route(_frame(_straight(9), (0.0, 0.0), canopy={(0, -4), (0, -5), (0, -6)}))
        self.assertTrue(view.hidden_ahead)
        self.assertFalse(view.end_ahead)

    def test_leaves_over_the_line_with_the_road_going_on_are_hidden_not_an_end(self) -> None:
        # Live 12-12 11:48: ginkgo leaves hung over the line (not the whole road) and the run stopped there as
        # if the route ended. The road's soil shows on past the leaves; a real end has grass there.
        frame = _frame(_straight(9), (0.0, -2.0))
        top = OY - 225
        soil = tuple(int(c) for c in frame[top + 20, OX - 22])
        cv2.rectangle(frame, (OX - 30, 0), (OX + 30, top), soil, -1)  # Line gone from here on, soil goes on.
        cv2.ellipse(frame, (OX - 6, top - 50), (26, 20), 0, 0, 360, (40, 200, 230), -1)  # Sunlit leaves.
        view = observe_line_route(frame)
        self.assertFalse(view.end_ahead)
        self.assertTrue(view.hidden_ahead)

    def test_task_tiles_beside_the_line_by_day_and_night(self) -> None:
        cells = {**_straight(), (1, -2): "chop", (-1, -3): "chop"}
        for lighting in ("day", "night"):
            with self.subTest(lighting=lighting):
                view = observe_line_route(_frame(cells, (0.0, -2.0), lighting=lighting))
                found = sorted((t.side, round(t.dx / 25) * 25, round(t.dy / 25) * 25) for t in view.tiles)
                self.assertEqual(found, [("east", 100, 0), ("west", -100, -75)])

    def test_a_tile_mostly_under_a_crown_still_reads_beside_the_line_as_a_piece(self) -> None:
        from maapetit.agent.tree_chopping_line import TASK_MIN_AREA_PX

        cells = {**_straight(), (-1, -3): "chop"}
        crown = tuple(int(c) for c in cv2.cvtColor(np.uint8([[[60, 160, 60]]]), cv2.COLOR_HSV2BGR)[0, 0])
        for lighting in ("day", "night"):
            with self.subTest(lighting=lighting):
                frame = _frame(cells, (0.0, -2.0), lighting=lighting)
                whole = [t for t in observe_line_route(frame).tiles if t.side == "west"]
                self.assertEqual(len(whole), 1)
                cx, cy = (int(v) for v in whole[0].center_xy)
                # 12-15 01:45: a crown leaves only a lower corner of the tile showing (~37x30 px).
                cv2.rectangle(frame, (cx - 60, cy - 50), (cx + 60, cy + 2), crown, -1)
                cv2.rectangle(frame, (cx - 5, cy + 2), (cx + 60, cy + 50), crown, -1)
                piece = [t for t in observe_line_route(frame).tiles if t.side == "west"]
                self.assertEqual(len(piece), 1)
                self.assertLess(piece[0].area_px, TASK_MIN_AREA_PX)
                self.assertAlmostEqual(piece[0].dx, whole[0].dx, delta=40.0)

    def test_the_leg_through_the_feet_beats_a_longer_one_two_tiles_aside(self) -> None:
        from maapetit.agent.tree_chopping_line import _fit_leg

        # 12-14 11:20: the own leg half hidden by the sprite and a crown, a long line past the crown 137 px
        # aside; the far one won and the corner was read the wrong way round.
        near = [(OY + dy, float(OX)) for dy in (*range(-260, -200), *range(90, 150))]
        far = [(OY + dy, float(OX + 200)) for dy in range(-360, 0)]
        fit = _fit_leg(sorted(near + far), OX, OY)
        assert fit is not None
        self.assertAlmostEqual(fit[0], OX, delta=3.0)
        # Off the line (recentering), the nearest leg still wins when it is the only one.
        alone = _fit_leg(far, OX, OY)
        assert alone is not None
        self.assertAlmostEqual(alone[0], OX + 200, delta=3.0)

    def test_a_line_on_sunlit_grey_road_counts_but_not_on_the_lavender_beach_sand(self) -> None:
        def hsv_bgr(h: int, s: int, v: int) -> tuple[int, int, int]:
            return tuple(int(c) for c in cv2.cvtColor(np.uint8([[[h, s, v]]]), cv2.COLOR_HSV2BGR)[0, 0])

        def strip_on(ground_hsv: tuple[int, int, int]) -> int:
            frame = np.full((720, 1280, 3), hsv_bgr(55, 150, 150), np.uint8)  # Grass.
            cv2.rectangle(frame, (270, 200), (330, 520), hsv_bgr(*ground_hsv), -1)
            cv2.rectangle(frame, (295, 200), (305, 520), hsv_bgr(107, 90, 240), -1)  # The pale-blue line.
            return int(np.count_nonzero(detect_route_line(frame)))

        # 12-12 00:13: in a crown's shade the line read 18 px wide with a blue glow (~7 px) along each edge,
        # so the soil started ~12 px off it on both sides (42 px from soil to soil).
        frame = np.full((720, 1280, 3), hsv_bgr(55, 150, 150), np.uint8)
        cv2.rectangle(frame, (260, 200), (340, 520), hsv_bgr(130, 40, 80), -1)
        cv2.rectangle(frame, (280, 200), (320, 520), hsv_bgr(118, 95, 110), -1)
        cv2.rectangle(frame, (291, 200), (309, 520), hsv_bgr(106, 95, 220), -1)
        self.assertGreater(int(np.count_nonzero(detect_route_line(frame))), 3000)

        self.assertGreater(strip_on((132, 30, 108)), 1000)  # 12-11 23:57: the far road in full sun.
        self.assertGreater(strip_on((10, 25, 80)), 1000)  # Shaded road.
        self.assertEqual(strip_on((149, 47, 117)), 0)  # 12-11 21:04: the night sand round the deck chair.

    def test_weaker_sun_and_crown_shade_still_show_the_line_and_the_sand(self) -> None:
        # Live 12-12 10:23: the sand read V ~150 (was >= 160 the night before) and the line in a ginkgo's
        # shadow read cyan-grey (hue ~85, V ~140): both were missed, so only 1 of the trees was chopped.
        def hsv_bgr(h: int, s: int, v: int) -> tuple[int, int, int]:
            return tuple(int(c) for c in cv2.cvtColor(np.uint8([[[h, s, v]]]), cv2.COLOR_HSV2BGR)[0, 0])

        frame = np.full((720, 1280, 3), hsv_bgr(45, 180, 85), np.uint8)  # Shaded grass.
        cv2.rectangle(frame, (OX - 30, 60), (OX + 30, 700), hsv_bgr(17, 145, 68), -1)  # Shaded soil road.
        cv2.rectangle(frame, (OX - 5, 60), (OX + 5, 700), hsv_bgr(88, 35, 140), -1)  # The line in shade.
        for cx in (OX - 100, OX + 100):  # Sand tiles beside the road in the weaker sun.
            cv2.rectangle(frame, (cx - 38, OY - 120), (cx + 38, OY - 68), hsv_bgr(19, 124, 150), -1)
        view = observe_line_route(frame)
        self.assertEqual(view.lighting, "day")
        self.assertAlmostEqual(view.rail_x, OX, delta=3.0)
        self.assertGreater(view.ahead_px, 300.0)
        self.assertEqual(sorted(t.side for t in view.side_tiles()), ["east", "west"])

        # At night the same dimness in the line's pale blue is a white lounger on the beach, not the line.
        night = np.full((720, 1280, 3), hsv_bgr(130, 40, 80), np.uint8)
        cv2.rectangle(night, (OX - 30, 60), (OX + 30, 700), hsv_bgr(130, 40, 60), -1)
        cv2.rectangle(night, (OX - 5, 60), (OX + 5, 700), hsv_bgr(108, 40, 145), -1)
        self.assertEqual(int(np.count_nonzero(detect_route_line(night))), 0)

    def test_light_follows_the_server_clock_and_only_widens_the_defaults(self) -> None:
        # Server time is UTC+8 whatever the device's zone: 12-11 22:32 at UTC-5 is 12-12 11:32 on the server.
        device = datetime(2026, 12, 11, 22, 32, tzinfo=timezone(timedelta(hours=-5)))
        self.assertAlmostEqual(game_hour_now(device), 11.0 + 32 / 60, places=3)
        self.assertEqual(sun_level(3.0), 0.0)
        self.assertEqual(sun_level(21.0), 0.0)
        self.assertEqual(sun_level(17.0), 0.0)  # The game's sun is down by 17:00...
        self.assertAlmostEqual(sun_level(11.5), 1.0)  # ...so its arc peaks at 11:30.
        self.assertEqual(line_light(None), LineLight())
        self.assertEqual(line_light(23.0).soil_brown_v_max, SOIL_BROWN_V_MAX)
        noon, morning, dusk = line_light(11.5), line_light(9.4), line_light(16.0)
        # Fitted on the sunlit soil beside the line (98th pct V): 09:24 173 ... ~11:32 189, plus a 12 margin.
        self.assertGreaterEqual(noon.soil_brown_v_max, 189 + 12)
        self.assertGreaterEqual(morning.soil_brown_v_max, 173 + 10)
        self.assertEqual(noon.task_day_v_min, TASK_DAY_V_MIN)
        self.assertLess(dusk.task_day_v_min, TASK_DAY_V_MIN)  # Sand dims toward sunset.
        self.assertEqual(noon.task_day_s_max, TASK_DAY_S[1])
        self.assertGreaterEqual(line_light(16 + 7 / 60).task_day_s_max, 172)  # ...and deepens: 16:07 S <= 174.
        self.assertFalse(line_light(16.4).dusk)
        self.assertTrue(line_light(16.5).dusk)  # A 06:00-18:00 player had dusk sand at 18:38 (16:38 here).
        self.assertTrue(line_light(17.0).dusk)  # The game's sun is down by 17:00.
        self.assertTrue(line_light(18 + 25 / 60).dusk)  # 18:25 sand still read dusk grey-pink.
        self.assertFalse(line_light(21.0).dusk)
        for hour in [h / 4 for h in range(96)]:
            light = line_light(hour)
            self.assertGreaterEqual(light.soil_brown_v_max, SOIL_BROWN_V_MAX)
            self.assertLessEqual(light.task_day_v_min, TASK_DAY_V_MIN)
            self.assertGreaterEqual(light.task_day_s_max, TASK_DAY_S[1])

    def test_another_daylight_setting_moves_the_light_onto_the_default_clock(self) -> None:
        # The light model is measured on the game's default 气象钟 setting, sunrise 07:00 and sunset 16:00.
        for hour in (0.0, 5.5, 7.0, 11.5, 16.0, 18.25, 23.75):
            self.assertAlmostEqual(model_hour(hour), hour)
        # A player on 06:00-18:00: the day stretched onto 07:00-16:00, the evening shifted with the sunset.
        self.assertAlmostEqual(model_hour(6.0, 6.0, 18.0), 7.0)
        self.assertAlmostEqual(model_hour(12.0, 6.0, 18.0), 11.5)
        self.assertAlmostEqual(model_hour(18.0, 6.0, 18.0), 16.0)
        self.assertAlmostEqual(model_hour(18 + 38 / 60, 6.0, 18.0), 16 + 38 / 60)
        self.assertAlmostEqual(model_hour(19 + 34 / 60, 6.0, 18.0), 17 + 34 / 60)
        self.assertAlmostEqual(model_hour(5.5, 6.0, 18.0), 6.5)  # Before sunrise: counted back from it.
        self.assertEqual(line_light(18 + 38 / 60, 6.0, 18.0), line_light(16 + 38 / 60))
        self.assertTrue(line_light(18 + 38 / 60, 6.0, 18.0).dusk)
        self.assertGreater(line_light(17.0, 6.0, 18.0).sun or 0.0, 0.0)  # Still day for that player at 17:00.
        self.assertEqual(line_light(17.0, 6.0, 18.0), line_light(15.25))  # 11 of its 12 hours of day.
        self.assertEqual(line_light(21.0, 6.0, 18.0).sun, 0.0)

    def test_daylight_option_reads_the_game_setting_or_falls_back_to_the_default(self) -> None:
        self.assertEqual(parse_sun_hours("07:00", "16:00"), (7.0, 16.0, True))
        self.assertEqual(parse_sun_hours("6", "18"), (6.0, 18.0, True))
        self.assertEqual(parse_sun_hours(" 05:30 ", "19:00"), (5.5, 19.0, True))
        self.assertEqual(parse_sun_hours(None, None), (7.0, 16.0, True))  # An old config: the default.
        self.assertEqual(parse_sun_hours("18:00", "06:00"), (7.0, 16.0, False))
        self.assertEqual(parse_sun_hours("abc", "16:00"), (7.0, 16.0, False))
        self.assertEqual(parse_sun_hours("07:00", "24:00"), (7.0, 16.0, False))

    def test_daylight_option_rejects_a_day_or_night_shorter_than_the_game_allows(self) -> None:
        # The game keeps day and night each at least 6 hours.
        self.assertEqual(parse_sun_hours("06:00", "12:00"), (6.0, 12.0, True))
        self.assertEqual(parse_sun_hours("03:00", "21:00"), (3.0, 21.0, True))
        self.assertEqual(parse_sun_hours("10:00", "14:00"), (7.0, 16.0, False))  # A 4-hour day.
        self.assertEqual(parse_sun_hours("02:00", "22:00"), (7.0, 16.0, False))  # A 4-hour night.
        # Had a short day got through, the small hours would wrap back into dusk: read it as the default instead.
        self.assertEqual(model_hour(23.0, 10.0, 14.0), 23.0)
        self.assertFalse(line_light(23.0, 10.0, 14.0).dusk)

    def test_daylight_option_rejects_hours_or_minutes_out_of_range(self) -> None:
        self.assertEqual(parse_sun_hours("07:90", "16:00"), (7.0, 16.0, False))
        self.assertEqual(parse_sun_hours("07:00", "16:60"), (7.0, 16.0, False))
        self.assertEqual(parse_sun_hours("25:00", "16:00"), (7.0, 16.0, False))
        self.assertEqual(parse_sun_hours("-1:00", "16:00"), (7.0, 16.0, False))
        self.assertEqual(parse_sun_hours("06:30", "17:45"), (6.5, 17.75, True))

    def test_dusk_counts_night_sand_but_not_a_crown_edge_in_the_warm_night_window(self) -> None:
        def patch_hsv(h: int, s: int, v: int) -> np.ndarray:
            hsv = np.zeros((720, 1280, 3), np.uint8)
            hsv[...] = (60, 200, 60)  # Dark grass.
            hsv[300:360, 300:400] = (h, s, v)
            return hsv

        dusk = line_light(17.5)
        grey = patch_hsv(20, 30, 120)  # Night's pale grey sand.
        shade = patch_hsv(90, 40, 70)  # Teal-grey sand under a crown.
        crown_edge = patch_hsv(14, 65, 100)  # The shaded edge of a ginkgo crown (12-12 17:22).
        for hsv in (grey, shade):
            self.assertGreater(int(np.count_nonzero(detect_task_tiles(hsv, "day", dusk)[300:360, 300:400])), 5000)
        self.assertEqual(int(np.count_nonzero(detect_task_tiles(crown_edge, "day", dusk)[300:360, 300:400])), 0)
        # At night the warm window stands (lamp-lit sand reads like that edge).
        self.assertGreater(int(np.count_nonzero(detect_task_tiles(crown_edge, "night")[300:360, 300:400])), 5000)

    def test_afternoon_sand_deepens_and_is_still_a_task_tile(self) -> None:
        # Live 12-12 16:07 (sun 0.47): the sand beside the road read S ~160 (noon: <= 149), over the noon cap of
        # 155, so not one tile was seen along the whole route. The soil beside it read S 176-197.
        def hsv_bgr(h: int, s: int, v: int) -> tuple[int, int, int]:
            return tuple(int(c) for c in cv2.cvtColor(np.uint8([[[h, s, v]]]), cv2.COLOR_HSV2BGR)[0, 0])

        frame = np.full((720, 1280, 3), hsv_bgr(56, 190, 90), np.uint8)  # Grass in the long shadows.
        cv2.rectangle(frame, (OX - 30, 60), (OX + 30, 700), hsv_bgr(13, 178, 104), -1)  # Shaded soil road.
        cv2.rectangle(frame, (OX - 5, 60), (OX + 5, 700), hsv_bgr(20, 20, 235), -1)  # The line.
        cv2.rectangle(frame, (OX + 70, OY - 120), (OX + 160, OY - 68), hsv_bgr(15, 190, 165), -1)  # Sunlit soil.
        cv2.rectangle(frame, (OX - 138, OY - 120), (OX - 62, OY - 68), hsv_bgr(17, 162, 150), -1)  # Sand.
        try:
            set_line_light(line_light(16 + 7 / 60))
            view = observe_line_route(frame)
            self.assertAlmostEqual(view.rail_x, OX, delta=3.0)
            self.assertEqual([t.side for t in view.side_tiles()], ["west"])
            set_line_light(line_light(12.0))  # At noon that deep orange is no sand.
            self.assertEqual(observe_line_route(frame).side_tiles(), [])
        finally:
            set_line_light(LineLight())

    def test_sand_at_its_deepest_half_past_four_and_no_stone_path_strip(self) -> None:
        # Live 12-13 16:32 (default 07:00-16:00 daylight): the sand read S 161-188, over the cap the afternoon
        # rows gave then (~166), so no tile was seen; while the dark middle of a stone path east of the road
        # (H 5-15, S 45-80) passed the dusk grey-pink rule as a narrow strip, and every chop went into thin air.
        def hsv_bgr(h: int, s: int, v: int) -> tuple[int, int, int]:
            return tuple(int(c) for c in cv2.cvtColor(np.uint8([[[h, s, v]]]), cv2.COLOR_HSV2BGR)[0, 0])

        def frame_with(strip: tuple[int, int, int]) -> np.ndarray:
            frame = np.full((720, 1280, 3), hsv_bgr(56, 180, 55), np.uint8)  # Grass in the long shadows.
            cv2.rectangle(frame, (OX - 30, 60), (OX + 30, 700), hsv_bgr(11, 208, 80), -1)  # Soil road.
            cv2.rectangle(frame, (OX - 5, 60), (OX + 5, 700), hsv_bgr(20, 20, 235), -1)  # The line.
            cv2.rectangle(frame, (OX - 138, OY - 120), (OX - 62, OY - 64), hsv_bgr(14, 178, 150), -1)  # Sand.
            cv2.rectangle(frame, (OX + 100, OY - 100), (OX + 126, OY - 34), hsv_bgr(*strip), -1)  # 27x67 strip.
            return frame

        try:
            set_line_light(line_light(16 + 32 / 60))
            view = observe_line_route(frame_with((9, 60, 85)))  # Stone path cobbles.
            self.assertAlmostEqual(view.rail_x, OX, delta=3.0)
            self.assertEqual([t.side for t in view.side_tiles()], ["west"])
            # A sliver of sand the sand windows take (lit dusk sand, H 6-12 S 118-160) still counts, narrow or not.
            sliver = observe_line_route(frame_with((9, 140, 150)))
            self.assertEqual(sorted(t.side for t in sliver.side_tiles()), ["east", "west"])
        finally:
            set_line_light(LineLight())

    def test_line_between_sunlit_soil_counts_at_noon_but_ginkgo_leaves_are_not_soil(self) -> None:
        # Live 12-12 11:14 / ~11:32: the soil beside the line read V 180-189 in the noon sun (over the old
        # ceiling of 170), so the line ahead was dropped: a false route end, and pacing back and forth.
        def hsv_bgr(h: int, s: int, v: int) -> tuple[int, int, int]:
            return tuple(int(c) for c in cv2.cvtColor(np.uint8([[[h, s, v]]]), cv2.COLOR_HSV2BGR)[0, 0])

        def frame_with(flank_hsv: tuple[int, int, int]) -> np.ndarray:
            frame = np.full((720, 1280, 3), hsv_bgr(45, 180, 120), np.uint8)  # Grass.
            cv2.rectangle(frame, (OX - 30, 60), (OX + 30, 700), hsv_bgr(*flank_hsv), -1)
            cv2.rectangle(frame, (OX - 5, 60), (OX + 5, 700), hsv_bgr(25, 40, 252), -1)  # The line in full sun.
            return frame

        sunlit_soil = frame_with((16, 172, 186))
        leaves = frame_with((25, 195, 190))  # A white stripe between sunlit ginkgo leaves is not the route.
        try:
            set_line_light(line_light(11.5))
            view = observe_line_route(sunlit_soil)
            self.assertAlmostEqual(view.rail_x, OX, delta=3.0)
            self.assertGreater(view.ahead_px, 300.0)
            self.assertEqual(int(np.count_nonzero(detect_route_line(leaves))), 0)
            set_line_light(LineLight())  # No time (or night): the old ceiling.
            self.assertEqual(int(np.count_nonzero(detect_route_line(sunlit_soil))), 0)
        finally:
            set_line_light(LineLight())

    def test_dusk_sand_is_pink_the_yellow_grass_is_not_sand_and_the_shaded_line_reads_blue(self) -> None:
        # Live 12-12 17:01-17:06: after the game's sun went down the sand turned pink (in shade H ~5, S ~100;
        # still lit H ~9, S ~140) and the day window caught the yellow flower grass instead (H ~18, S ~145);
        # the line in shade read pale blue and dim (V ~138), so whole legs were lost.
        def hsv_bgr(h: int, s: int, v: int) -> tuple[int, int, int]:
            return tuple(int(c) for c in cv2.cvtColor(np.uint8([[[h, s, v]]]), cv2.COLOR_HSV2BGR)[0, 0])

        frame = np.full((720, 1280, 3), hsv_bgr(59, 146, 42), np.uint8)  # Grass in the evening shade.
        cv2.rectangle(frame, (OX - 30, 60), (OX + 30, 700), hsv_bgr(5, 130, 45), -1)  # Shaded soil road.
        cv2.rectangle(frame, (OX - 5, 60), (OX + 5, 700), hsv_bgr(116, 71, 138), -1)  # The line, pale blue.
        cv2.rectangle(frame, (OX - 138, OY - 120), (OX - 62, OY - 68), hsv_bgr(5, 100, 112), -1)  # Shaded sand.
        cv2.rectangle(frame, (OX + 62, OY - 120), (OX + 138, OY - 68), hsv_bgr(18, 145, 130), -1)  # Yellow grass.
        cv2.rectangle(frame, (OX + 62, OY + 40), (OX + 138, OY + 92), hsv_bgr(9, 140, 160), -1)  # Lit sand.
        # In a crown's shadow (12-12 17:16-17:23): grey-pink, in no fixed window, but far paler than the road.
        cv2.rectangle(frame, (OX - 138, OY + 40), (OX - 62, OY + 92), hsv_bgr(4, 70, 95), -1)
        try:
            set_line_light(line_light(17 + 4 / 60))
            view = observe_line_route(frame)
            self.assertEqual(view.lighting, "dusk")
            self.assertAlmostEqual(view.rail_x, OX, delta=3.0)
            found = sorted((t.side, t.dy < 0) for t in view.side_tiles())
            self.assertEqual(found, [("east", False), ("west", False), ("west", True)])  # Not the grass.
            set_line_light(line_light(15.0))  # By day the same frame shows no line (too dim for white).
            self.assertIsNone(observe_line_route(frame).rail_x)
        finally:
            set_line_light(LineLight())

    def test_night_sand_warm_or_in_crown_shade_counts_a_lamp_lit_plaza_does_not(self) -> None:
        # Live 12-12 19:34 / 21:03: early in the night the sand kept some warmth (H ~10, S ~55) and under crowns
        # it was a dim teal-grey (V ~60): neither was pale-grey enough, so most trees were skipped. A grey plaza
        # beside the road read as pale as sand but cool, and was taken for task tiles. The line under the
        # crowns read dimmer than the night floor (V ~135) and the leg was lost.
        def hsv_bgr(h: int, s: int, v: int) -> tuple[int, int, int]:
            return tuple(int(c) for c in cv2.cvtColor(np.uint8([[[h, s, v]]]), cv2.COLOR_HSV2BGR)[0, 0])

        frame = np.full((720, 1280, 3), hsv_bgr(87, 210, 45), np.uint8)  # Night grass.
        cv2.rectangle(frame, (OX - 30, 60), (OX + 30, 700), hsv_bgr(100, 40, 35), -1)  # Night soil road.
        cv2.rectangle(frame, (OX - 5, 60), (OX + 5, 700), hsv_bgr(106, 168, 135), -1)  # The line, in shade.
        cv2.rectangle(frame, (OX - 138, OY - 120), (OX - 62, OY - 68), hsv_bgr(12, 55, 120), -1)  # Warm sand.
        cv2.rectangle(frame, (OX + 62, OY + 40), (OX + 138, OY + 92), hsv_bgr(92, 35, 62), -1)  # Shaded sand.
        cv2.rectangle(frame, (OX + 62, OY - 120), (OX + 138, OY - 68), hsv_bgr(135, 26, 150), -1)  # Plaza.
        try:
            set_line_light(line_light(21.0))
            view = observe_line_route(frame)
            self.assertEqual(view.lighting, "night")
            self.assertAlmostEqual(view.rail_x, OX, delta=3.0)
            self.assertGreater(view.ahead_px, 300.0)
            found = sorted((t.side, t.dy < 0) for t in view.side_tiles())
            self.assertEqual(found, [("east", False), ("west", True)])  # Not the plaza.
        finally:
            set_line_light(LineLight())

    def test_line_in_a_sliver_between_crowns_with_soil_on_one_side_says_the_leg_goes_on(self) -> None:
        # Live 12-12 19:34: crowns met right above the head; past them the line showed in a sliver of road with
        # leaves on its left, too little soil around it to count as the line. Nothing ahead: the run ended there.
        def hsv_bgr(h: int, s: int, v: int) -> tuple[int, int, int]:
            return tuple(int(c) for c in cv2.cvtColor(np.uint8([[[h, s, v]]]), cv2.COLOR_HSV2BGR)[0, 0])

        leaves = hsv_bgr(72, 185, 60)
        frame = np.full((720, 1280, 3), hsv_bgr(87, 210, 45), np.uint8)  # Night grass.
        cv2.rectangle(frame, (OX - 30, 100), (OX + 30, 700), hsv_bgr(100, 40, 35), -1)  # Night soil road.
        cv2.rectangle(frame, (OX - 5, 100), (OX + 5, 700), hsv_bgr(106, 168, 170), -1)  # The line.
        cv2.rectangle(frame, (OX - 120, 190), (OX + 120, OY - 140), leaves, -1)  # A crown down to the head.
        cv2.rectangle(frame, (OX - 120, 100), (OX - 6, 190), leaves, -1)  # Another, left of the line.
        try:
            set_line_light(line_light(21.0))
            view = observe_line_route(frame)
            self.assertEqual(view.ahead_px, 0.0)
            self.assertTrue(view.hidden_ahead)
            self.assertIsNotNone(view.resume_ahead_px)
        finally:
            set_line_light(LineLight())

    def test_any_angle_yaw_reads_the_grid_from_the_line_and_its_soil_squares(self) -> None:
        cells = {**_straight(6), **{(x, -5): "path" for x in range(-1, -4, -1)}}
        for yaw, want in ((5.0, -5.0), (-20.0, 20.0), (40.0, -40.0), (60.0, 30.0), (90.0, 0.0), (180.0, 0.0)):
            with self.subTest(yaw=yaw):
                got = estimate_route_yaw_deg(_frame(cells, (0.0, -2.0), yaw=yaw))
                self.assertIsNotNone(got)
                self.assertAlmostEqual(got, want, delta=1.5)
        self.assertIsNone(estimate_route_yaw_deg(_frame({(0, 0): "chop"}, (0.0, 0.0))))

    def test_road_colored_hair_and_blue_props_are_not_the_line(self) -> None:
        # Live 12-11: light-blue hair matched the night road. A blob is not a thin stripe with soil on both
        # sides; neither is a striped blue deck chair standing on the grass.
        frame = _frame(_straight(), (0.0, -2.0), lighting="night")
        cv2.ellipse(frame, (642, 352), (30, 40), 0, 0, 360, (214, 159, 105), -1)
        for x in range(200, 330, 26):  # Deck chair stripes on the grass.
            cv2.rectangle(frame, (x, 400), (x + 13, 560), (176, 103, 53), -1)
        line = detect_route_line(frame)
        self.assertEqual(int(np.count_nonzero(line[400:560, 190:340])), 0)
        view = observe_line_route(frame)
        self.assertAlmostEqual(view.rail_x, OX, delta=3.0)
        self.assertGreater(view.ahead_px, 300.0)



_SPURS = {(-1, -2): (-2, -2), (1, -3): (2, -3), (-1, -5): (-2, -5), (1, -5): (2, -5), (1, -8): (2, -8)}


def _z_bend() -> dict[tuple[int, int], str]:
    """Up five tiles, one tile east, up five more."""
    return {**{(0, y): "path" for y in range(0, -5, -1)}, (1, -4): "path", **{(1, y): "path" for y in range(-5, -10, -1)}}


def _straight_route() -> dict[tuple[int, int], str]:
    return {**_straight(10), **{sp: "chop" for sp in _SPURS}}


def _line_world(cells, spur_to_tree, **kwargs) -> _VirtualTileWorld:
    kwargs.setdefault("enable_camera_yaw", True)
    return _VirtualTileWorld(
        cells, axe_equipped=True, tree_cells=set(spur_to_tree.values()), route_style="line", **kwargs
    )


@contextlib.contextmanager
def _patched_camera(world: _VirtualTileWorld):
    def _rot_cam(ctrl, dx: int, dy: int) -> bool:
        del ctrl, dy
        if dx != 0:
            world.camera_yaw_deg += float(dx) / 17.2
        return True

    # The route reads its light from the server clock: pin it to the world's own (by day, noon), or a run at
    # the real dusk would look for dusk colors in a noon frame.
    hour = 23.0 if getattr(world, "lighting", "day") == "night" else 12.0
    with (
        patch("maapetit.agent.navigation.controller.relative_camera", side_effect=_rot_cam),
        patch("maapetit.agent.action.tree_chopping.relative_camera", side_effect=_rot_cam),
        patch("maapetit.agent.action.tree_chopping_line_route.relative_camera", side_effect=_rot_cam),
        patch("maapetit.agent.action.tree_chopping_line_route.game_hour_now", return_value=hour),
    ):
        yield


class LineRouteLoopTests(unittest.TestCase):
    """Whole white-line routes in the simulator (`route_style="line"`)."""

    def setUp(self) -> None:
        self.vision = TreeChoppingVision()

    def _run(self, world: _VirtualTileWorld, *, max_steps_without_tree: int = 200) -> TreeChoppingResult:
        with _patched_camera(world):
            return run_tree_chopping_loop(
                world,
                world,
                self.vision,
                route_style="line",
                line_detector="cv",
                chop_hits=3,
                walk_step_s=0.22,
                max_steps_without_tree=max_steps_without_tree,
            )

    def _assert_done(self, res: TreeChoppingResult, world: _VirtualTileWorld, trees: int, end_xy) -> None:
        self.assertTrue(res.succeeded, world.logs[-6:])
        self.assertEqual(res.stop_reason, "route_end")
        self.assertEqual(res.trees_chopped, trees)
        # On the last tile: a sideways offset under the recenter threshold is left for steering while walking.
        self.assertLessEqual(math.hypot(world.wx - end_xy[0], world.wy - end_xy[1]), 0.35, (world.wx, world.wy))

    def test_straight_route_chops_every_task_tile_once_and_stops_on_the_last_tile(self) -> None:
        # Task tiles on both sides, a same-row pair among them. Night run starts with the road running to the
        # screen's left.
        for lighting, yaw in (("day", 0.0), ("night", 86.0)):
            with self.subTest(lighting=lighting):
                world = _line_world(_straight_route(), _SPURS, lighting=lighting, camera_yaw_deg=yaw)
                records = _install_swing_recorder(world)
                res = self._run(world)
                self._assert_done(res, world, 5, (0, -9))
                self.assertEqual(world.swings, 15)
                _assert_each_spur_chopped_once_facing_it(self, records, _SPURS)
                self.assertTrue(any("绿茵场" in m for m in world.logs))

    def test_left_then_right_corner_and_the_task_tiles_beside_them(self) -> None:
        cells: dict[tuple[int, int], str] = {}
        cells.update({(0, y): "path" for y in range(0, -5, -1)})
        cells.update({(x, -4): "path" for x in range(-1, -5, -1)})
        cells.update({(-4, y): "path" for y in range(-5, -9, -1)})
        spurs = {(1, -2): (2, -2), (-2, -3): (-2, -2), (-3, -5): (-3, -6), (-5, -7): (-6, -7), (-3, -8): (-2, -8)}
        cells.update({sp: "chop" for sp in spurs})
        for lighting, yaw in (("day", 12.0), ("night", -20.0)):
            with self.subTest(lighting=lighting):
                world = _line_world(cells, spurs, lighting=lighting, camera_yaw_deg=yaw)
                records = _install_swing_recorder(world)
                res = self._run(world)
                self._assert_done(res, world, 5, (-4, -8))
                _assert_each_spur_chopped_once_facing_it(self, records, spurs)

    def test_inside_corner_task_tile_is_chopped_once_even_when_the_corner_starts_hidden(self) -> None:
        # (1, -3) touches both legs of the right turn. In the second run crowns hide the corner and the next
        # leg from the starting camera angle only.
        cells = {**{(0, y): "path" for y in range(0, -5, -1)}, **{(x, -4): "path" for x in range(1, 6)}}
        spurs = {(1, -3): (1, -2), (-1, -2): (-2, -2), (3, -5): (3, -6), (5, -3): (5, -2)}
        cells.update({sp: "chop" for sp in spurs})
        for hidden in (set(), {(1, -4), (2, -4), (3, -4)}):
            with self.subTest(hidden=bool(hidden)):
                world = _line_world(cells, spurs, camera_yaw_deg=-7.0, start_view_canopy_cells=hidden)
                records = _install_swing_recorder(world)
                res = self._run(world)
                self._assert_done(res, world, 4, (5, -4))
                _assert_each_spur_chopped_once_facing_it(self, records, spurs)

    def test_z_bend_is_stepped_across_without_turning_the_camera(self) -> None:
        spurs = {(-1, -2): (-2, -2), (2, -6): (3, -6), (0, -7): (-1, -7)}
        for mirror in (1, -1):
            with self.subTest(mirror=mirror):
                cells = {(mirror * x, y): v for (x, y), v in _z_bend().items()}
                cells.update({(mirror * x, y): "chop" for (x, y) in spurs})
                mirrored = {(mirror * x, y): (mirror * tx, ty) for (x, y), (tx, ty) in spurs.items()}
                world = _line_world(cells, mirrored, camera_yaw_deg=6.0)
                records = _install_swing_recorder(world)
                res = self._run(world)
                self._assert_done(res, world, 3, (mirror, -9))
                _assert_each_spur_chopped_once_facing_it(self, records, mirrored)
                self.assertTrue(any("Z 字弯" in m for m in world.logs))
                self.assertFalse(any("镜头转 90°" in m for m in world.logs), world.logs)

    def test_start_facing_away_or_at_45_degrees_turns_the_camera_onto_the_route(self) -> None:
        for start, yaw, end in (((0.0, -9.0), 183.0, (0, 0)), ((0.0, 0.0), 44.0, (0, -9))):
            with self.subTest(yaw=yaw):
                world = _line_world(_straight_route(), _SPURS, start_xy=start, camera_yaw_deg=yaw)
                records = _install_swing_recorder(world)
                res = self._run(world)
                self._assert_done(res, world, 5, end)
                _assert_each_spur_chopped_once_facing_it(self, records, _SPURS)

    def test_task_tile_without_a_tree_costs_one_swing(self) -> None:
        cells = {**_straight_route(), (1, -2): "chop"}  # Beside the first tree's row, no tree behind it.
        world = _line_world(cells, _SPURS, swing_lunge_cells=0.45, trunk_radius_cells=1.4)
        res = self._run(world)
        self._assert_done(res, world, 5, (0, -9))
        self.assertEqual(world.swings, 16)
        self.assertTrue(any("没有树" in m for m in world.logs), world.logs)

    def test_step_budget_starts_over_at_every_tree_so_a_long_route_is_walked_to_its_end(self) -> None:
        # Live 12-17 run: one 600-step budget for the whole run stopped it at its 205th tree, mid-route.
        cells, spur_to_tree = _road_with_a_task_tile_every_third_row(24)
        world = _line_world(cells, spur_to_tree)
        res = self._run(world, max_steps_without_tree=10)
        self._assert_done(res, world, 8, (0, -24))
        self.assertGreater(res.grid_steps, 30)  # Three budgets' worth of steps in all.

    def test_task_tiles_without_trees_do_not_start_the_step_budget_over(self) -> None:
        # Only a tree coming down counts: a loop road walked round again, its trees already down, has to stop.
        cells, _ = _road_with_a_task_tile_every_third_row(40)
        world = _line_world(cells, {}, swing_lunge_cells=0.45, trunk_radius_cells=1.4)
        res = self._run(world, max_steps_without_tree=10)
        self.assertEqual(
            (res.succeeded, res.stop_reason, res.trees_chopped, res.grid_steps),
            (False, "steps_without_tree", 0, 10),
        )
        self.assertGreaterEqual(sum("没有树" in m for m in world.logs), 2, world.logs)
        self.assertIn("连续 10 步没有砍到树", world.logs[-1])

    def test_camera_turning_by_itself_and_a_fast_gliding_walk_stay_on_the_line(self) -> None:
        cases = (
            {"yaw_kick_after_pickups": (2, 20.0)},
            # Live 23:48 / 00:19 runs (see the tile-route fast walker test).
            {
                "speed_cells_s": 4.0, "key_dead_s": 0.08, "lateral_gain": 0.75, "turn_dead_s": 0.07,
                "pickup_walks_onto_spur": True, "pickup_drift_y": -0.2, "lateral_glide_cells": 0.25,
                "pickup_walk_fraction": 0.4,
            },
            {"pickup_walks_onto_spur": True, "pickup_drift_y": 0.3, "turn_dead_s": 0.1, "key_dead_s": 0.08},
        )
        for kwargs in cases:
            with self.subTest(**{k: str(v) for k, v in kwargs.items()}):
                world = _line_world(_straight_route(), _SPURS, **kwargs)
                records = _install_swing_recorder(world)
                res = self._run(world)
                self._assert_done(res, world, 5, (0, -9))
                _assert_each_spur_chopped_once_facing_it(self, records, _SPURS)
                self.assertLessEqual(max(abs(y) for y in world.forward_yaws), 6.0)

    def test_crown_over_part_of_the_line_is_walked_through(self) -> None:
        world = _line_world(_straight_route(), _SPURS, occluded_canopy_cells={(0, -6), (0, -7)})
        res = self._run(world)
        self._assert_done(res, world, 5, (0, -9))

    def test_corner_turns_even_with_another_lanes_line_straight_ahead_past_a_gap(self) -> None:
        # Live 12-12 21:03: the next lane's line started two tiles past a left corner, straight ahead. Seen past
        # the sprite, it passed for this leg going on: the run walked off the corner onto it.
        cells: dict[tuple[int, int], str] = {}
        cells.update({(0, y): "path" for y in range(0, -5, -1)})
        cells.update({(x, -4): "path" for x in range(-1, -5, -1)})
        cells.update({(0, y): "path" for y in range(-7, -11, -1)})  # Another stretch, not joined to this one.
        spurs = {(1, -2): (2, -2), (-2, -3): (-2, -2)}
        cells.update({sp: "chop" for sp in spurs})
        world = _line_world(cells, spurs)
        res = self._run(world)
        self._assert_done(res, world, 2, (-4, -4))

    def test_line_lost_every_other_step_stops_instead_of_rocking_on(self) -> None:
        # Live 12-12 17:24: a crown hid the line one step ahead; every step forward lost it, every step back
        # found it, and the run rocked there until stopped by hand. Here every other look finds no line.
        import maapetit.agent.action.tree_chopping_line_route as route_mod
        from maapetit.agent.tree_chopping_line import LineRouteView

        real = route_mod.observe_line_route
        calls = [0]

        def flaky(frame):
            calls[0] += 1
            view = real(frame)
            return LineRouteView(None, None, 0.0, 0.0, (), False, False, 0) if calls[0] > 6 and calls[0] % 2 else view

        world = _line_world(_straight_route(), _SPURS)
        with patch.object(route_mod, "observe_line_route", side_effect=flaky):
            res = self._run(world)
        self.assertFalse(res.succeeded)
        self.assertEqual(res.stop_reason, "line_lost")
        self.assertLess(res.grid_steps, 30)
        self.assertTrue(any("看不到脚下的白线" in m for m in world.logs))

    def test_corner_hidden_up_close_next_leg_under_a_crown_and_a_chair_on_the_sand_ahead(self) -> None:
        # Live 12-11 21:04 night run: the right turn showed 2.4 tiles ahead, then the hood, the axe and a crown
        # hid the short stretch of turning line; the walk went straight on, read the white-and-blue deck chair
        # on the lavender beach (unsaturated, so taken for soil) as the line and left the route. The next leg
        # also runs ~3 tiles under a crown.
        cells = {**{(0, y): "path" for y in range(0, -6, -1)}, **{(x, -5): "path" for x in range(1, 7)}}
        spurs = {(1, -3): (2, -3), (5, -6): (5, -7)}
        cells.update({sp: "chop" for sp in spurs})
        world = _line_world(
            cells, spurs, lighting="night", occluded_canopy_cells={(2, -5), (3, -5), (4, -5)}
        )
        sand_bgr = tuple(int(c) for c in cv2.cvtColor(np.uint8([[[139, 57, 150]]]), cv2.COLOR_HSV2BGR)[0, 0])
        raw_capture = world.capture
        ox, oy = PLAYER_TILE_CENTER_XY

        def _screen(gx: float, gy: float) -> tuple[int, int]:
            rad = math.radians(world.camera_yaw_deg)
            rx, ry = gx - world.wx, gy - world.wy
            return (
                int(round(ox + (rx * math.cos(rad) + ry * math.sin(rad)) * 100)),
                int(round(oy + (-rx * math.sin(rad) + ry * math.cos(rad)) * 75)),
            )

        def _capture() -> np.ndarray:
            frame = raw_capture()
            # Lavender beach north of the corner, a striped deck chair on it.
            corners = np.array([_screen(-1.5, -5.6), _screen(1.5, -5.6), _screen(1.5, -11), _screen(-1.5, -11)])
            cv2.fillConvexPoly(frame, corners.astype(np.int32), sand_bgr)
            cx, cy = _screen(0.0, -8.0)
            for i in range(4):
                color = (236, 238, 240) if i % 2 == 0 else (214, 159, 105)
                cv2.rectangle(frame, (cx - 40 + 20 * i, cy - 30), (cx - 28 + 20 * i, cy + 30), color, -1)
            # Hood, axe and leaves over the start of the turning line once the corner is close.
            if world.camera_yaw_deg % 360 < 45 or world.camera_yaw_deg % 360 > 315:
                bx, by = _screen(0.0, -5.0)
                if -2.4 < world.wy + 5.0 < 2.2 and by < oy + 40:
                    cv2.rectangle(frame, (bx + 30, by - 28), (bx + 190, by + 28), (62, 122, 75), -1)
            return frame

        world.capture = _capture  # type: ignore[method-assign]
        records = _install_swing_recorder(world)
        res = self._run(world)
        self._assert_done(res, world, 2, (6, -5))
        _assert_each_spur_chopped_once_facing_it(self, records, spurs)
        self.assertLessEqual(min(world.wy for _ in [0]), -4.5)
        self.assertTrue(any("按之前看到的位置" in m for m in world.logs), [m for m in world.logs if "拐" in m])

    def test_a_pair_tile_hidden_at_the_feet_row_is_still_chopped(self) -> None:
        # Live 12-12 00:37 run: two same-row pairs; on the feet row the east tile of each vanished under its
        # tree's crown (and the sprite) after showing twice on the way, so only the west one was chopped.
        spurs = {(-1, -3): (-2, -3), (1, -3): (2, -3), (1, -6): (2, -6)}
        cells = {**_straight(10), **{sp: "chop" for sp in spurs}}
        world = _line_world(cells, spurs)
        raw_capture = world.capture
        ox, oy = PLAYER_TILE_CENTER_XY

        def _capture() -> np.ndarray:
            frame = raw_capture()
            for tx, ty in ((1, -3), (1, -6)):
                sx = int(round(ox + (tx - world.wx) * 100))
                sy = int(round(oy + (ty - world.wy) * 75))
                if -40 <= sy - oy <= 90:  # Hidden from just before the feet row on.
                    cv2.rectangle(frame, (sx - 60, sy - 45), (sx + 60, sy + 45), (62, 122, 75), -1)
            return frame

        world.capture = _capture  # type: ignore[method-assign]
        records = _install_swing_recorder(world)
        res = self._run(world)
        self._assert_done(res, world, 3, (0, -9))
        _assert_each_spur_chopped_once_facing_it(self, records, spurs)
        self.assertTrue(any("按之前看到的位置进站" in m for m in world.logs), world.logs[-10:])

    def test_a_gliding_walk_turns_on_the_corner_tile_not_past_it(self) -> None:
        # Live 12-12 00:13 run: every `W` step slid on 10-25 px past its time-based travel. The remembered
        # corner lagged behind, the turn came ~0.5 tile past the corner and the next leg started that far to
        # the side. The corner's own line is hidden up close (hood, axe, leaves) as in the 21:04 run.
        # A long first leg: the walk speed is learned on cruising steps, where the glide is a small share.
        cells = {**{(0, y): "path" for y in range(0, -12, -1)}, **{(x, -11): "path" for x in range(1, 7)}}
        spurs = {(1, -3): (2, -3), (5, -12): (5, -13)}
        cells.update({sp: "chop" for sp in spurs})
        world = _line_world(
            cells, spurs, speed_cells_s=4.0, key_dead_s=0.08, forward_glide_cells=0.3,
            occluded_canopy_cells={(2, -11), (3, -11)},
        )
        raw_capture, raw_log = world.capture, world.log
        ox, oy = PLAYER_TILE_CENTER_XY
        turns: list[float] = []

        def _capture() -> np.ndarray:
            frame = raw_capture()
            if world.camera_yaw_deg % 360 < 45 or world.camera_yaw_deg % 360 > 315:
                by = int(round(oy + (-11.0 - world.wy) * 75))
                if -2.4 < world.wy + 11.0 < 2.2 and by < oy + 40:
                    cv2.rectangle(frame, (ox + 30, by - 28), (ox + 190, by + 28), (62, 122, 75), -1)
            return frame

        def _log(msg: str, detail: bool = False, **kwargs) -> None:
            if "镜头转 90°" in msg:
                turns.append(world.wy)
            raw_log(msg, detail, **kwargs)

        world.capture = _capture  # type: ignore[method-assign]
        world.log = _log  # type: ignore[method-assign]
        res = self._run(world)
        self._assert_done(res, world, 2, (6, -11))
        self.assertEqual(len(turns), 1, turns)
        self.assertLessEqual(abs(turns[0] + 11.0), 0.3, turns)

    def _run_held(self, world: _VirtualTileWorld, **kwargs) -> TreeChoppingResult:
        kwargs.setdefault("line_detector", "cv")
        with _patched_camera(world):
            return run_tree_chopping_loop(
                world, world, self.vision, route_style="line", chop_hold_s=3.5, walk_step_s=0.22,
                max_steps_without_tree=200, **kwargs,
            )

    def test_one_long_press_gives_every_tree_four_swings(self) -> None:
        world = _line_world(_straight_route(), _SPURS)
        records = _install_swing_recorder(world)
        res = self._run_held(world)
        self._assert_done(res, world, 5, (0, -9))
        self.assertEqual(world.swings, 20)  # 3.5 s held: swings at 0 / 0.95 / 1.9 / 2.85 s.
        _assert_each_spur_chopped_once_facing_it(self, records, _SPURS, chop_hits=4)
        self.assertTrue(any("长按挥斧 3.5s" in m for m in world.logs), world.logs[:3])
        # One press per tree: the attack button went down exactly once at each.
        self.assertEqual(world.attack_presses, 5)

    def test_held_swing_out_of_stamina_eats_and_holds_the_rest(self) -> None:
        spurs = {(1, -3): (2, -3)}
        world = _line_world({**_straight(6), (1, -3): "chop"}, spurs)
        raw_click = world.click_mouse

        def _click(button: int, seconds: float = 0.05) -> bool:
            ok = raw_click(button, seconds=seconds)
            if button == 0 and world.swings == 2:
                world.toasts_queue.append("没有力气时无法使用工具")
            return ok

        def _fake_safe_eat(runtime, food_vision, frame, **kwargs):
            del runtime, food_vision, kwargs
            world.toasts_queue.clear()
            return (True, 1, frame)

        world.click_mouse = _click  # type: ignore[method-assign]
        with patch("maapetit.agent.stamina.engine.perform_safe_eat", side_effect=_fake_safe_eat):
            res = self._run_held(world, auto_eat=True)
        self._assert_done(res, world, 1, (0, -5))
        self.assertEqual(res.food_eaten, 1)
        # Let go at 1.05 s (2 swings), then 3.5 - 1.05 + 0.95 = 3.4 s more (4 swings).
        self.assertEqual(world.swings, 6)
        self.assertTrue(any("体力不足" in m for m in world.logs), world.logs)

    def test_held_swing_on_a_task_tile_without_a_tree_stops_after_one_swing(self) -> None:
        cells = {**_straight_route(), (1, -2): "chop"}
        world = _line_world(cells, _SPURS, swing_lunge_cells=0.45, trunk_radius_cells=1.4)
        res = self._run_held(world)
        self._assert_done(res, world, 5, (0, -9))
        self.assertEqual(world.swings, 21)
        self.assertTrue(any("没有树" in m for m in world.logs), world.logs)

    def test_no_line_at_the_start_stops_and_says_what_the_route_needs(self) -> None:
        world = _line_world({(0, 0): "chop"}, {})
        res = self._run(world)
        self.assertFalse(res.succeeded)
        self.assertEqual(res.stop_reason, "no_start_line")
        self.assertTrue(any("耕种土路" in m and "绿茵场" in m for m in world.logs), world.logs)


class CornerTrackingTests(unittest.TestCase):
    """12-11 22:00 live run: a tile cut off by the screen's bottom edge doubled one step's measured travel (176 px
    for 88), the corner seen ahead no longer matched its prediction and was dropped as a misread while still in
    view; the walk ran on to the line's end and stopped there instead of turning."""

    @staticmethod
    def _view(tiles=(), branches=(), ahead=300.0, rail=640.0):
        from maapetit.agent.tree_chopping_line import LineRouteView
        from maapetit.agent.tree_chopping_vision import ForwardChopTile

        tile_objs = tuple(
            ForwardChopTile((rail + dx, 450.0 + dy), dx, dy, "east", 3000, int(rail + dx - 40), int(rail + dx + 40))
            for dx, dy in tiles
        )
        return LineRouteView(rail, 0.0, ahead, 200.0, tuple(branches), False, False, 5000, tiles=tile_objs)

    def test_a_tile_cut_off_at_the_bottom_edge_never_measures_travel(self) -> None:
        from maapetit.agent.action.tree_chopping_line_route import _landmark_progress
        from maapetit.agent.tree_chopping_line import LineBranch

        before = self._view(tiles=[(130, 72)], branches=[LineBranch("east", -292, 88)], ahead=296)
        after = self._view(tiles=[(121, -83), (133, 248)], branches=[LineBranch("east", -204, 88)], ahead=208)
        self.assertAlmostEqual(_landmark_progress(before, after, 90.0, 0.0), 88.0, delta=2.0)

    def test_a_corner_still_in_view_is_kept_after_a_misjudged_step(self) -> None:
        from maapetit.agent.action.tree_chopping_line_route import _track_corner
        from maapetit.agent.tree_chopping_line import LineBranch

        predicted = LineBranch("east", -292 + 176, 88)
        seen = self._view(branches=[LineBranch("east", -204, 88)], ahead=208)
        kept = _track_corner(predicted, seen)
        self.assertIsNotNone(kept)
        self.assertAlmostEqual(kept.dy, -204, delta=1)
        # Not in view any more (a crown over the junction): followed by the distance walked.
        hidden = self._view(ahead=149)
        self.assertEqual(_track_corner(LineBranch("east", -124, 88), hidden), LineBranch("east", -124, 88))


class ChopHoldOptionTests(unittest.TestCase):
    def test_hold_seconds_from_the_task_option(self) -> None:
        from maapetit.agent.action.tree_chopping import DEFAULT_CHOP_HOLD_S, _parse_chop_hold_s

        self.assertEqual(_parse_chop_hold_s("3.5"), 3.5)
        self.assertEqual(_parse_chop_hold_s(6), 6.0)
        self.assertEqual(_parse_chop_hold_s("0.3"), 1.0)  # Clamped to 1-15.
        self.assertEqual(_parse_chop_hold_s("99"), 15.0)
        self.assertEqual(_parse_chop_hold_s("abc"), DEFAULT_CHOP_HOLD_S)
        self.assertEqual(_parse_chop_hold_s(None), 0.0)  # No option: the old tap mode.
        self.assertEqual(_parse_chop_hold_s(""), 0.0)


class SunHoursOptionTests(unittest.TestCase):
    def test_line_route_option_carries_the_game_daylight_setting(self) -> None:
        import json
        from pathlib import Path

        root = Path(__file__).resolve().parents[1]
        task_cfg = json.loads((root / "tasks" / "TreeChopping.json").read_text(encoding="utf-8"))
        cases = {c["name"]: c for c in task_cfg["option"]["TreeChopping_Route"]["cases"]}
        self.assertEqual(
            cases["line"]["option"],
            ["TreeChopping_LineWalk", "TreeChopping_ChopHold", "TreeChopping_AutoEat"],
        )
        # The daylight hours only apply to the forward walk.
        walk = {c["name"]: c for c in task_cfg["option"]["TreeChopping_LineWalk"]["cases"]}
        self.assertEqual(walk["forward"]["option"], ["TreeChopping_SunHours"])
        self.assertNotIn("option", walk["side_left"])
        opt = task_cfg["option"]["TreeChopping_SunHours"]
        defaults = [(i["name"], i["default"]) for i in opt["inputs"]]
        self.assertEqual(defaults, [("sunrise", "07:00"), ("sunset", "16:00")])
        override = opt["pipeline_override"]["MaaPetit_TreeChopping"]["custom_action_param"]
        self.assertEqual(override, {"sunrise": "{sunrise}", "sunset": "{sunset}"})
        common = json.loads((root / "resource" / "pipeline" / "common.json").read_text(encoding="utf-8-sig"))
        param = common["MaaPetit_TreeChopping"]["custom_action_param"]
        self.assertEqual((param["sunrise"], param["sunset"]), ("07:00", "16:00"))
        self.assertEqual(param["line_detector"], "ai")
        for lang in ("zh_cn", "en_us"):
            i18n = json.loads((root / "resource" / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
            for key in ("label", "description", "input.sunrise.label", "input.sunset.label", "pattern_msg"):
                self.assertIn(f"option.TreeChopping_SunHours.{key}", i18n)


class AiLineDetectorOptionTests(unittest.TestCase):
    def test_line_detector_defaults_to_ai_without_ui_toggle(self) -> None:
        import json
        from pathlib import Path

        root = Path(__file__).resolve().parents[1]
        task_cfg = json.loads((root / "tasks" / "TreeChopping.json").read_text(encoding="utf-8"))
        self.assertNotIn("TreeChopping_LineDetector", task_cfg["option"])
        common = json.loads((root / "resource" / "pipeline" / "common.json").read_text(encoding="utf-8-sig"))
        self.assertEqual(common["MaaPetit_TreeChopping"]["custom_action_param"]["line_detector"], "ai")
        for lang in ("zh_cn", "en_us", "vi_vn"):
            i18n = json.loads((root / "resource" / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
            for key in ("label", "description", "case.cv", "case.ai"):
                self.assertNotIn(f"option.TreeChopping_LineDetector.{key}", i18n)

    def test_ai_line_segmenter_isolated_from_cv_cache_and_resets_cleanly(self) -> None:
        from maapetit.agent.inland_ai import InlandSegResult
        from maapetit.agent.tree_chopping_line import (
            observe_line_route,
            segment_line_route,
            set_line_segmenter,
        )

        # Dark solid frame where classic CV finds zero white line.
        frame = np.full((720, 1280, 3), 24, dtype=np.uint8)
        cv_view = observe_line_route(frame)
        self.assertIsNone(cv_view.rail_x)
        self.assertEqual(cv_view.line_px, 0)

        wl = np.zeros((720, 1280), dtype=np.uint8)
        wl[140:680, 632:648] = 255
        soil = np.zeros((720, 1280), dtype=np.uint8)
        soil[120:700, 600:680] = 255

        class _FakeSeg:
            backend = "dml"

            def __init__(self, result):
                self._result = result
                self.calls = 0

            def segment(self, _bgr):
                self.calls += 1
                return self._result

        seg = _FakeSeg(
            InlandSegResult(
                white_line_mask=wl,
                water_mask=np.zeros((720, 1280), dtype=np.uint8),
                white_line_px=int(np.count_nonzero(wl)),
                water_px=0,
                soil_mask=soil,
                soil_px=int(np.count_nonzero(soil)),
            )
        )
        try:
            set_line_segmenter(seg)
            ai_view = observe_line_route(frame)
            self.assertIsNotNone(ai_view.rail_x)
            self.assertAlmostEqual(float(ai_view.rail_x or 0.0), 639.5, delta=2.0)
            self.assertGreater(ai_view.line_px, 4000)
            # Second call on the same frame must hit cache without re-running ONNX.
            segment_line_route(frame)
            self.assertEqual(seg.calls, 1)
            # If segment() returns None, gracefully falls back to classic CV.
            set_line_segmenter(_FakeSeg(None))
            fb_view = observe_line_route(frame)
            self.assertEqual(fb_view.line_px, 0)
        finally:
            set_line_segmenter(None)

        # After reset, classic CV cache still returns 0.
        self.assertEqual(observe_line_route(frame).line_px, 0)

    def test_run_line_route_ai_mode_records_telemetry_and_fallback(self) -> None:
        from types import SimpleNamespace
        from unittest.mock import patch
        from maapetit.agent import tree_chopping_line as tcl
        from maapetit.agent.action.tree_chopping_line_route import run_line_route
        from maapetit.agent.inland_ai import InlandSegResult
        from maapetit.agent.telemetry import telemetry_scope

        fake_vision = SimpleNamespace(tool_tab_ready=False)

        # 1) AI mode with injected segmenter -> records line_detector="ai", seg_backend="dml", observe_ms_p50
        world = _line_world({(0, 0): "chop"}, {})
        empty_mask = np.zeros((720, 1280), dtype=np.uint8)

        class _FakeEmptySeg:
            backend = "dml"

            def segment(self, _bgr):
                return InlandSegResult(
                    white_line_mask=empty_mask,
                    water_mask=empty_mask,
                    white_line_px=0,
                    water_px=0,
                    soil_mask=empty_mask,
                    soil_px=0,
                )

        from maapetit.agent.chop_tile_ai import ChopTileSegResult

        class _FakeEmptyTileSeg:
            backend = "onnxruntime"

            def segment(self, _bgr):
                return ChopTileSegResult(tile_mask=empty_mask, tile_px=0)

        with (
            telemetry_scope() as metrics,
            patch("maapetit.agent.action.tree_chopping_line_route.ensure_axe_equipped", return_value=True),
        ):
            res = run_line_route(
                world,
                world,
                fake_vision,  # type: ignore[arg-type]
                align_camera=False,
                auto_eat=False,
                line_detector="ai",
                line_segmenter=_FakeEmptySeg(),
                tile_segmenter=_FakeEmptyTileSeg(),
            )
        self.assertFalse(res.succeeded)
        self.assertEqual(res.stop_reason, "no_start_line")
        self.assertEqual(metrics.get("line_detector"), "ai")
        self.assertEqual(metrics.get("seg_backend"), "dml")
        self.assertIsNotNone(metrics.get("observe_ms_p50"))
        self.assertIsNone(tcl._ai_segmenter)
        self.assertIsNone(tcl._ai_tile_segmenter)

        # 2) AI mode when models unavailable -> records seg_backend="ai_fallback_cv" and logs fallback
        world2 = _line_world({(0, 0): "chop"}, {})
        with (
            telemetry_scope() as metrics2,
            patch("maapetit.agent.action.tree_chopping_line_route.ensure_axe_equipped", return_value=True),
            patch("maapetit.agent.inland_ai.get_inland_segmenter", return_value=None),
            patch("maapetit.agent.chop_tile_ai.get_chop_tile_segmenter", return_value=None),
        ):
            run_line_route(
                world2,
                world2,
                fake_vision,  # type: ignore[arg-type]
                align_camera=False,
                auto_eat=False,
                line_detector="ai",
            )
        self.assertEqual(metrics2.get("line_detector"), "ai")
        self.assertEqual(metrics2.get("seg_backend"), "ai_fallback_cv")
        self.assertTrue(any("白线识别已自动回退" in m for m in world2.logs), world2.logs)
        self.assertTrue(any("砍树点识别已自动回退" in m for m in world2.logs), world2.logs)
        self.assertIsNone(tcl._ai_segmenter)
        self.assertIsNone(tcl._ai_tile_segmenter)

    def test_ai_tile_segmenter_cache_hud_dusk_partial_and_fallback(self) -> None:
        from maapetit.agent.chop_tile_ai import ChopTileSegResult
        from maapetit.agent.inland_ai import InlandSegResult
        from maapetit.agent.tree_chopping_line import (
            LineLight,
            observe_line_route,
            set_line_light,
            set_line_segmenter,
            set_tile_segmenter,
        )

        # Solid dark frame (classic CV sees zero line and zero sand tiles).
        frame = np.full((720, 1280, 3), 24, dtype=np.uint8)
        line_mask = np.zeros((720, 1280), dtype=np.uint8)
        line_mask[100:680, 632:648] = 255
        empty_mask = np.zeros((720, 1280), dtype=np.uint8)

        # AI chop-tile mask puts:
        # 1) a dusk partial tile (~720 px, 24x30) on the west side within TASK_SIDE_DX
        # 2) a whole tile (~2400 px, 60x40) on the east side within TASK_SIDE_DX
        # 3) a fake blob inside the top-left HUD (must be stripped)
        # 4) a fake blob far right at x=1000..1060 (outside TASK_SIDE_DX, must be ignored)
        tile_mask = np.zeros((720, 1280), dtype=np.uint8)
        tile_mask[380:410, 530:554] = 255  # west partial (720 px, dy < 80)
        tile_mask[440:480, 710:770] = 255  # east whole (2400 px)
        tile_mask[20:70, 20:90] = 255  # HUD region
        tile_mask[420:460, 1000:1060] = 255  # parallel lane outside TASK_SIDE_DX

        class _FakeLineSeg:
            def __init__(self, mask):
                self._mask = mask

            def segment(self, _bgr):
                return InlandSegResult(
                    white_line_mask=self._mask,
                    water_mask=empty_mask,
                    white_line_px=int(np.count_nonzero(self._mask)),
                    water_px=0,
                    soil_mask=empty_mask,
                    soil_px=0,
                )

        class _FakeTileSeg:
            def __init__(self, mask):
                self._mask = mask
                self.calls = 0

            def segment(self, _bgr):
                self.calls += 1
                if self._mask is None:
                    return None
                return ChopTileSegResult(tile_mask=self._mask, tile_px=int(np.count_nonzero(self._mask)))

        prev_light = LineLight()
        try:
            # 1) When no line is found, tile segmenter must not be invoked.
            tile_seg_empty = _FakeTileSeg(tile_mask)
            set_line_segmenter(_FakeLineSeg(empty_mask))
            set_tile_segmenter(tile_seg_empty)
            self.assertEqual(observe_line_route(frame).line_px, 0)
            self.assertEqual(tile_seg_empty.calls, 0)

            # 2) At dusk, AI accepts both the dusk partial tile (west) and whole tile (east),
            #    while filtering HUD and out-of-corridor blobs.
            set_line_light(LineLight(sun=0.0, dusk=True))
            tile_seg = _FakeTileSeg(tile_mask)
            set_line_segmenter(_FakeLineSeg(line_mask))
            set_tile_segmenter(tile_seg)
            view = observe_line_route(frame)
            self.assertEqual(tile_seg.calls, 1)
            self.assertEqual(sorted(t.side for t in view.tiles), ["east", "west"])
            # Second call hits scene cache without re-running tile segmenter.
            observe_line_route(frame)
            self.assertEqual(tile_seg.calls, 1)

            # 3) If segment() returns None, falls back cleanly to classic CV (0 tiles on dark frame).
            set_tile_segmenter(_FakeTileSeg(None))
            self.assertEqual(observe_line_route(frame).tiles, ())
        finally:
            set_line_light(prev_light)
            set_line_segmenter(None)
            set_tile_segmenter(None)


if __name__ == "__main__":
    unittest.main()


class PartialTileTrustTests(unittest.TestCase):
    def test_a_tile_piece_needs_a_second_sight_before_it_can_start_a_chop(self) -> None:
        from maapetit.agent.action.tree_chopping_line_route import _SeenTile, _track_seen_tiles, _trusted_tiles
        from maapetit.agent.tree_chopping_line import TASK_MIN_AREA_PX
        from maapetit.agent.tree_chopping_vision import ForwardChopTile

        def tile(dy: float, area: int) -> ForwardChopTile:
            return ForwardChopTile((OX - 90.0, OY + dy), -90.0, dy, "west", area, OX - 120, OX - 60)

        whole = tile(-10.0, TASK_MIN_AREA_PX + 500)
        self.assertEqual(_trusted_tiles([whole], []), [whole])

        seen: list[_SeenTile] = []
        first = tile(-110.0, 700)
        _track_seen_tiles(seen, [first], 0.0, [])
        self.assertEqual(_trusted_tiles([first], seen), [])  # Once: a sand-coloured scrap as like as not.
        second = tile(-10.0, 800)
        _track_seen_tiles(seen, [second], 100.0, [])  # Walked 100 px: the same piece, now on the feet row.
        self.assertEqual(_trusted_tiles([second], seen), [second])
