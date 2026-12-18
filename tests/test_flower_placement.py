from inspect import unwrap
from types import SimpleNamespace
from unittest.mock import Mock

import cv2
import numpy as np
import pytest

from maapetit.agent.action import flower_placement as action
from maapetit.agent.action.flower_placement import (
    MAP_CENTER, SCREEN_CENTER, FlowerPlacement, PlacementError, Target, TilePreview, align_to_corners,
    corner_indices, drag_point, inventory_counts, layout_points, parse_targets,
)
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.flower_vision import (
    DATA, FlowerVision, Grid, Stack, camera_moved, drop_visible, grid_near, preview_center,
)
from maapetit.agent.game_view import REFERENCE_VIEWPORT, GameViewport, parse_game_frame
from maapetit.agent.navigation.controller import Win32ForegroundInput, swipe_controller
from maapetit.agent.navigation.models import NavigationError
from maapetit.agent.task_control import TaskStopped


def stack(count, bud=True, name="白百合"):
    return Stack(name, bud, count, (69, 650))


def test_scan_counts_each_growth_stage_once_even_on_overlapping_pages():
    assert inventory_counts([stack(34), stack(20, False), stack(34)]) == {"白百合": 54}
    assert inventory_counts([stack(None), stack(20, False)]) == {}
    assert inventory_counts([stack(None), stack(20, False), stack(34)]) == {"白百合": 54}
    with pytest.raises(PlacementError):
        inventory_counts([stack(34), stack(33)])


def test_inventory_assets_and_card_recognition():
    vision = FlowerVision()
    assert len(vision.names) == len(set(vision.names)) == 93
    assert vision.icons.shape[0] == 186
    assert set(vision.ui["labels"]) == set(range(10))
    assert vision.stacks(np.zeros((720, 1280, 3), np.uint8)) == []


@pytest.mark.parametrize("sy", [1., .9])
def test_inventory_cards_stay_separate_across_a_thin_toolbar_edge(sy):
    vision = FlowerVision(sy)
    frame = np.zeros((720, 1280, 3), np.uint8)
    height = round(80*sy)
    y = 720 - round(110*sy)
    cards = [(30 + 87*i, y, 80, height) for i in range(12)]
    for x, top, w, h in cards:
        frame[top:top+h, x:x+w] = (75, 83, 90)
    # At 1080p the toolbar edge can join all cards after resizing to 720p.
    frame[y+round(45*sy), 30:] = (80, 86, 84)
    frame[y:y+height, -35:] = (75, 83, 90)  # Clipped card at the right edge.
    assert vision.card_boxes(frame) == cards


def test_stock_ending_in_narrow_one_on_wide_card():
    vision = FlowerVision()
    tile = np.full((80, 80, 3), (75, 83, 90), np.uint8)
    for label, x, w in [(3, 47, 7), (1, 58, 5)]:
        digit = vision.ui["digits"][vision.ui["labels"] == label][0]
        resized = cv2.resize(digit, (w, 12), interpolation=cv2.INTER_AREA)
        tile[58:70, x:x+w] = resized[:, :, None]
    assert vision._count(tile) == 31


def inventory_page(left, *, sy=1., cards=True, offset=0, icons=range(28), width=734, hover=None):
    frame = np.zeros((720, 1280, 3), np.uint8)
    if cards:
        with np.load(DATA / "flower_inventory.npz") as atlas, np.load(DATA / "flower_ui.npz") as ui:
            artwork = atlas["icons"]
            digit = ui["digits"][np.where(ui["labels"] == 2)[0][0]]
        for index, icon in enumerate(icons):
            x = 29 + index*87 - offset
            if not 0 <= x <= 1200:
                continue
            tile = frame[610:690, x:x+80]
            tile[:] = (95, 104, 112) if index == hover else (75, 83, 90)
            tile[6:75, 5:74] = cv2.resize(artwork[icon], (69, 69))
            tile[56:75, 49:73] = tile[0, 0]
            tile[58:70, 59:67] = np.stack([digit-8, digit, digit+7], axis=2)
    frame[699:709, left:left+width] = (120, 134, 140)
    # Text touching the right end of the bar must not change its measured height.
    frame[707:716, 1200:1205] = (120, 134, 140)
    if sy != 1.:
        height = round(230*sy)
        frame[-height:] = cv2.resize(frame[490:], (1280, height), interpolation=cv2.INTER_AREA)
    return frame


def inventory_runner(sy=1.):
    run = FlowerPlacement(Mock(stopped=False))
    run.vision = FlowerVision(sy)
    run.check_bar = Mock()
    return run


def scan_runner(monkeypatch):
    save = Mock()
    monkeypatch.setattr(action, "write_json", save)
    return inventory_runner(), save


@pytest.mark.parametrize("sy", [1., .9])
def test_page_progress_only_informs_horizontal_left_mouse_drags_on_cards(sy):
    run = inventory_runner(sy)
    rt = run.rt
    first, last = inventory_page(35, sy=sy), inventory_page(511, sy=sy, offset=783)
    assert run.vision.page_progress(last) == (511, 1245)
    rt.capture.side_effect = [last, last, first, first]
    assert run.turn_page(first, -1) is None
    assert run.turn_page(first, 1) is last
    assert run.turn_page(last, 1) is None
    assert run.turn_page(last, -1) is first
    assert rt.swipe.call_count == 2
    for call, start, end in zip(rt.swipe.call_args_list, [1026, 243], [240, 1040]):
        x, y, tx, ty = call.args
        assert (x, tx) == (start, end)
        assert y == ty == 720 - round(70*sy)
        assert call.kwargs["contact"] == 0


def test_page_turn_waits_for_the_bar_and_overlapping_cards_to_settle():
    run = inventory_runner()
    first = inventory_page(35)
    missing_bar = first.copy()
    missing_bar[695:] = 0
    moving = inventory_page(278, offset=400)
    last = inventory_page(511, offset=783)
    run.rt.capture.side_effect = [missing_bar, moving, last, last]
    assert run.turn_page(first, 1) is last
    run.rt.swipe.assert_called_once()


def test_missing_bar_after_a_drag_is_not_a_single_page_inventory():
    run = inventory_runner()
    no_bar = inventory_page(35)
    no_bar[695:] = 0
    assert run.turn_page(no_bar, 1) is None
    run.rt.swipe.assert_not_called()
    run.rt.capture.return_value = no_bar
    with pytest.raises(PlacementError, match="翻页"):
        run.turn_page(inventory_page(35), 1)
    run.rt.swipe.assert_called_once()


def test_page_turn_with_only_one_overlapping_card_in_either_direction():
    run = inventory_runner()
    first = inventory_page(35, width=630)
    last = inventory_page(615, width=630, offset=13*87)
    run.rt.capture.side_effect = [last, last, first, first]
    assert run.turn_page(first, 1) is last
    assert run.turn_page(last, -1) is first


def test_card_shift_uses_centers_when_resizing_trims_a_border():
    vision = FlowerVision(.9)
    first = inventory_page(35, sy=.9)
    last = inventory_page(511, sy=.9, offset=783)
    last[621:693, 29] = 0
    assert vision.card_boxes(last)[0] == (30, 621, 79, 72)
    assert vision.card_shift(last, first, -1, 476, 734) == 783


@pytest.mark.parametrize("direction", [-1, 1])
def test_delayed_drag_skipping_a_page_cannot_write_partial_counts(monkeypatch, direction):
    run, save = scan_runner(monkeypatch)
    # The two edges show 白帝王花 and 奶桃帝王花 buds with nearly identical silhouettes.
    icons = [*range(0, 26, 2), 48, 3, 28, 30, 32, 54, *range(70, 84, 2), *range(150, 162, 2)]
    first = inventory_page(35, width=532, icons=icons)
    middle = inventory_page(374, width=532, icons=icons, offset=9*87)
    last = inventory_page(713, width=532, icons=icons, offset=18*87)
    run.rt.capture.side_effect = [middle, middle, last, last]
    counts = run.read_inventory(first)
    assert (len(counts), sum(counts.values()), counts["白百合"]) == (31, 64, 4)
    if direction < 0:
        first, last = last, first
    run.rt.swipe.reset_mock()
    run.rt.capture.side_effect = lambda: first if run.rt.swipe.call_count == 1 else last
    with pytest.raises(PlacementError, match="翻页"):
        run.scan(first, "skipped")
    assert run.rt.swipe.call_count == 2
    save.assert_not_called()


def test_one_lookalike_bud_is_not_an_overlap_even_with_matching_progress():
    run = inventory_runner()
    first = inventory_page(35, width=630, icons=[*range(13), 48])
    run.rt.capture.return_value = inventory_page(615, width=630, icons=[54, *range(70, 83)])
    with pytest.raises(PlacementError, match="翻页"):
        run.turn_page(first, 1)
    run.rt.swipe.assert_called_once()


def test_disproportionate_progress_cannot_confirm_matching_cards():
    run = inventory_runner()
    run.rt.capture.return_value = inventory_page(713, width=532, offset=9*87)
    with pytest.raises(PlacementError, match="翻页"):
        run.turn_page(inventory_page(35, width=532), 1)
    run.rt.swipe.assert_called_once()


@pytest.mark.parametrize("sy", [1., .9])
def test_page_waits_for_hover_to_clear_before_counting(sy):
    run = inventory_runner(sy)
    first = inventory_page(35, sy=sy)
    last = inventory_page(511, sy=sy, offset=783)
    run.rt.capture.side_effect = [inventory_page(511, sy=sy, offset=783, hover=i) for i in (18, 19)] + [last, last]
    assert sum(run.read_inventory(first).values()) == 23*2
    run.rt.swipe.assert_called_once()


def test_bright_normal_card_and_fading_hover_are_distinct():
    vision = FlowerVision()
    frame = inventory_page(35, cards=False)
    frame[610:690, 29:109] = (86, 94, 102)
    frame[610:690, 116:196] = (86, 95, 101)
    assert vision.card_boxes(frame) == [(29, 610, 80, 80)]
    assert vision.card_boxes(frame, highlighted=True) == [(116, 610, 80, 80)]


@pytest.mark.parametrize("on_first", [True, False])
def test_persistent_hover_never_syncs_an_incomplete_page(monkeypatch, on_first):
    run, save = scan_runner(monkeypatch)
    first = inventory_page(35, hover=10 if on_first else None)
    run.rt.capture.return_value = first if on_first else inventory_page(511, offset=783, hover=19)
    with pytest.raises(PlacementError, match="高亮"):
        run.scan(first, "hover")
    save.assert_not_called()
    assert run.rt.swipe.call_count == (0 if on_first else 1)


def test_small_progress_change_needs_confirmed_card_motion():
    run = inventory_runner()
    last = inventory_page(506, offset=10)
    run.rt.capture.return_value = last
    assert run.turn_page(inventory_page(504), 1) is last
    run.rt.swipe.assert_called_once()


@pytest.mark.parametrize("direction", [-1, 1])
def test_stalled_page_retries_on_different_cards_and_slows_down(direction):
    run = inventory_runner(.9)
    first = inventory_page(35, sy=.9)
    last = inventory_page(511, sy=.9, offset=783)
    if direction < 0:
        first, last = last, first
    run.rt.capture.side_effect = lambda: last if run.rt.swipe.call_count == 3 else first
    assert run.turn_page(first, direction) is last
    calls = run.rt.swipe.call_args_list
    assert len(calls) == len({c.args[0] for c in calls}) == 3
    assert calls[0].kwargs["duration_ms"] < calls[1].kwargs["duration_ms"] < calls[2].kwargs["duration_ms"]
    centers = {(x+w//2, y+h//2) for x, y, w, h in run.vision.card_boxes(first)}
    for call in calls:
        x, y, tx, ty = call.args
        assert (x, y) in centers and y == ty
        assert (x-tx)*direction >= 400 and call.kwargs["contact"] == 0


@pytest.mark.parametrize(("left", "offset"), [(35, 783), (511, 0), (36, 0), (35, -87)])
def test_conflicting_page_evidence_never_triggers_another_drag(left, offset):
    run = inventory_runner()
    run.rt.capture.return_value = inventory_page(left, offset=offset)
    with pytest.raises(PlacementError, match="翻页"):
        run.turn_page(inventory_page(35), 1)
    run.rt.swipe.assert_called_once()


def test_failed_page_turn_does_not_sync_partial_counts(monkeypatch):
    run, save = scan_runner(monkeypatch)
    run.vision.stacks = Mock(return_value=[stack(6)])
    first = inventory_page(35)
    run.rt.capture.return_value = first
    with pytest.raises(PlacementError, match="进度变化"):
        run.scan(first, "scan")
    save.assert_not_called()
    assert run.rt.swipe.call_count == 3


def test_recovered_page_is_counted_once_despite_obscured_neighbor(monkeypatch):
    run, save = scan_runner(monkeypatch)
    first, last = inventory_page(35), inventory_page(511, offset=783)
    first[610:690, 1073:1153] = 0
    run.vision.stacks = Mock(side_effect=[[stack(6)], [stack(6), stack(3, False)]])
    run.rt.capture.side_effect = lambda: first if run.rt.swipe.call_count == 1 else last
    run.scan(first, "scan")
    assert run.rt.swipe.call_count == 2
    save.assert_called_once()
    assert save.call_args.args[1] == {"id": "scan", "counts": {"白百合": 9}}


def test_stopped_during_page_check_never_retries_or_writes(monkeypatch):
    run, save = scan_runner(monkeypatch)
    first = inventory_page(35)
    run.rt.capture.side_effect = [first, TaskStopped("stop")]
    with pytest.raises(TaskStopped):
        run.scan(first, "scan")
    run.rt.swipe.assert_called_once()
    save.assert_not_called()


def test_page_limit_cannot_finish_a_partial_scan(monkeypatch):
    run, save = scan_runner(monkeypatch)
    run.vision.stacks = Mock(return_value=[stack(6)])
    middle = inventory_page(240)
    run.turn_page = Mock(return_value=middle)
    with pytest.raises(PlacementError, match="边界"):
        run.scan(middle, "scan")
    save.assert_not_called()


def test_page_turn_never_drags_indicator_when_cards_are_missing():
    run = inventory_runner()
    with pytest.raises(PlacementError, match="花卡"):
        run.turn_page(inventory_page(35, cards=False), 1)
    run.rt.swipe.assert_not_called()


@pytest.mark.parametrize(("rows", "cols"), [(16, 9), (9, 16), (16, 16)])
def test_oversized_layout_stops_before_game_capture_or_input(monkeypatch, rows, cols):
    monkeypatch.setattr(action, "sys", SimpleNamespace(platform="win32"))
    rt = Mock(stopped=False)
    with pytest.raises(PlacementError, match=f"{rows}×{cols}.*15×15"):
        FlowerPlacement(rt).run(dict(mode="place", rows=rows, cols=cols, cells=["白百合"] * (rows*cols)))
    assert not rt.method_calls


def test_placement_preserves_empty_first_row_and_obstacles():
    params = dict(rows=2, cols=2, cells=[None, None, "白百合", None])
    assert parse_targets(params, ["白百合"]) == [Target("白百合", 0, 1)]
    with pytest.raises(PlacementError):
        parse_targets(params, ["红冰凌花"])
    with pytest.raises(PlacementError):
        parse_targets({**params, "rows": 3}, ["白百合"])


def lattice(step, rotation, vertical, radius=6, *, ground=(90, 95, 16),
            major=(183, 171, 164), minor=(125, 122, 66)):
    img = np.full((720, 1280, 3), ground, np.uint8)
    cx, cy = 640, 360
    for j in range(-4, 5):
        for k in range(-4, 5):
            x, y = int(cx+(j-.5)*step), int(cy+(k-.5)*step)
            for dx, color in [(0, major), (step//2, minor)]:
                cv2.line(img, (x+dx, y), (x+dx, y+step), color, 1)
                cv2.line(img, (x, y+dx), (x+step, y+dx), color, 1)
            pts = np.int32([[x-radius, y], [x, y+radius], [x+radius, y], [x, y-radius]])
            cv2.fillConvexPoly(img, pts, major)
    matrix = cv2.getRotationMatrix2D((cx, cy), rotation, 1.)
    matrix[1] *= vertical
    matrix[1, 2] += cy*(1-vertical)
    return cv2.warpAffine(img, matrix, (1280, 720))


@pytest.mark.parametrize("step,rotation,sy", [(52, 0, 1.), (52, 7, .90), (76, -6, 1.)])
def test_coarse_grid_rejects_half_steps_and_tracks_rotation(step, rotation, sy):
    origin = (640, 360)
    grid = grid_near(lattice(step, rotation, sy), origin, sy)
    assert grid is not None
    assert grid.center == pytest.approx(origin, abs=2)
    assert grid.pitch == pytest.approx(step, abs=2)
    assert grid.point(2, 0)[1] == pytest.approx(360-2*step*np.sin(np.radians(rotation))*sy, abs=3)


@pytest.mark.parametrize(("step", "sy"), [(40, 1.), (40, .90), (45, .90)])
def test_zoomed_out_grid_accepts_small_diamonds_but_not_plain_crossings(step, sy):
    # At full zoom-out each diamond can fill fewer than 49 of 81 pixels.
    frame = cv2.GaussianBlur(lattice(step, 0, sy, radius=4), (3, 3), .45)
    grid = grid_near(frame, SCREEN_CENTER, sy)
    assert grid is not None
    assert grid.center == pytest.approx(SCREEN_CENTER, abs=1)
    assert grid.pitch == pytest.approx(step, abs=1)
    assert grid.down[1] == pytest.approx(step*sy, abs=1)
    assert grid_near(lattice(step, 0, sy, radius=0), SCREEN_CENTER, sy) is None


def test_dirt_boundary_does_not_hide_smaller_grid_junctions():
    # The boundary strengthens nine junctions along one row. The smaller
    # diamonds above and below it are needed to measure the vertical step.
    frame = lattice(42, 0, 1., radius=4, ground=(58, 63, 58))
    cv2.line(frame, (440, 339), (800, 339), (157, 179, 168), 4)
    frame = cv2.GaussianBlur(frame, (3, 3), .45)
    grid = grid_near(frame, SCREEN_CENTER)
    assert grid is not None
    assert grid.center == pytest.approx(SCREEN_CENTER, abs=1)
    assert grid.point(-4, -3) == pytest.approx((472, 234), abs=1)


@pytest.mark.parametrize("sy", [1., .9])
def test_pale_ground_recovers_faint_diamonds_but_not_plain_crossings(sy):
    def pale(radius):
        frame = lattice(40, 0, sy, radius=radius, ground=(159, 162, 166),
                        major=(196, 193, 190), minor=(172, 174, 177))
        return cv2.GaussianBlur(frame, (3, 3), .45)

    grid = grid_near(pale(4), SCREEN_CENTER, sy)
    assert grid is not None
    assert grid.center == pytest.approx(SCREEN_CENTER, abs=1)
    assert grid.pitch == pytest.approx(40, abs=1)
    assert grid.down[1] == pytest.approx(40*sy, abs=1)
    assert grid_near(pale(0), SCREEN_CENTER, sy) is None


@pytest.mark.parametrize("step_y", [40, 36])
def test_pale_ground_rejects_uniform_thick_crossings(step_y):
    frame = np.full((720, 1280, 3), (159, 162, 166), np.uint8)
    color = (196, 193, 190)
    for i in range(-4, 6):
        x, y = 620 + 40*i, 360 - step_y//2 + step_y*i
        cv2.line(frame, (x, 150), (x, 570), color, 3)
        cv2.line(frame, (430, y), (850, y), color, 3)
    assert grid_near(frame, SCREEN_CENTER, step_y/40) is None


@pytest.mark.parametrize("sy", [1., .9])
def test_warm_soil_grid_with_low_red_contrast_needs_real_diamonds(sy):
    # Soil and the overlay have similar red values. The other channels
    # still distinguish the white grid from the ground.
    def soil(radius):
        frame = lattice(42, 0, sy, radius=radius, ground=(68, 136, 151))
        return cv2.GaussianBlur(frame, (3, 3), .45)

    grid = grid_near(soil(4), SCREEN_CENTER, sy)
    assert grid is not None
    assert grid.center == pytest.approx(SCREEN_CENTER, abs=1)
    assert grid.pitch == pytest.approx(42, abs=.5)
    assert grid.down[1] == pytest.approx(42*sy, abs=.5)
    assert grid_near(soil(0), SCREEN_CENTER, sy) is None


def test_missing_or_oblique_grid_not_accepted():
    assert grid_near(np.zeros((720, 1280, 3), np.uint8), (640, 360)) is None
    assert grid_near(lattice(76, 0, .65), (640, 360)) is None


def test_pointer_on_a_coarse_junction_still_locates_the_grid():
    grid = grid_near(lattice(52, 0, 1.), (666, 334))
    assert grid is not None
    assert grid.pitch == pytest.approx(52, abs=1)
    assert abs(grid.center[0]-666) == pytest.approx(26, abs=1)
    assert abs(grid.center[1]-334) == pytest.approx(26, abs=1)


def test_1080p_far_corner_grid_has_shorter_rows_than_the_center():
    frame = lattice(40, 0, .94, radius=4)
    frame = cv2.warpAffine(frame, np.float64([[1, 0, 406-640], [0, 1, 70-360]]), (1280, 720))
    grid = grid_near(frame, (397, 59))
    assert grid is not None and grid.center == pytest.approx((406, 70), abs=1)
    assert grid.down[1] == pytest.approx(37.6, abs=.5)


def test_1080p_projects_the_outer_rows_from_a_foreshortened_grid(monkeypatch):
    # Geometry measured with the 15 x 13 layout, zoomed out on a 1080p map.
    cols, rows = np.meshgrid(np.arange(-3.5, 4), np.arange(-3.5, 4))
    factor = 1 / (1 - .0055*rows)
    points = np.column_stack(((41.4*cols*factor).ravel(), (40.8*rows*factor).ravel()))
    monkeypatch.setattr("maapetit.agent.flower_vision._intersections", lambda _: np.rint(points + 210).astype(int))
    grid = grid_near(np.zeros((720, 1280, 3), np.uint8), (646, 345))
    assert grid is not None
    assert grid.point(-6, -7) == pytest.approx((406, 70), abs=3)
    assert grid.point(6, 7) == pytest.approx((905, 641), abs=3)
    assert len(layout_points(grid, 15, 13, 67, 653)) == 195


def test_preview_half_step_cannot_replace_the_coarse_grid():
    frame = lattice(52, 0, 1.)
    # The held flower adds a diamond where its top edge meets the thin line.
    frame[326:343, 632:649] = frame[326:343, 658:675]
    grid = grid_near(frame, SCREEN_CENTER)
    assert grid is not None
    assert grid.center == pytest.approx(SCREEN_CENTER, abs=1)
    assert grid.pitch == pytest.approx(52, abs=1)


def test_only_scan_skips_site_search_and_camera_and_writes_one_snapshot(monkeypatch):
    monkeypatch.setattr(action, "sys", SimpleNamespace(platform="win32"))
    save = Mock()
    monkeypatch.setattr(action, "write_json", save)
    rt = Mock(stopped=False, capture_vertical_scale=1., capture_horizontal_scale=1.)
    run = FlowerPlacement(rt)
    run.park = Mock(return_value="first")
    run.reset_heading = Mock()
    run.prepare_camera = Mock()
    run.find_site = Mock()
    run.pages = Mock(return_value=["first", "second"])
    vision = Mock()
    vision.menu_stage.return_value = "flowers"
    vision.stacks.side_effect = [[stack(20, False)], [stack(20, False), stack(34)]]
    monkeypatch.setattr(action, "vision_for", lambda *_: vision)
    run.run({"mode": "scan", "scan_id": "test"})
    run.reset_heading.assert_not_called()
    rt.click.assert_not_called()
    run.prepare_camera.assert_not_called()
    assert save.call_args.args[1] == {"id": "test", "counts": {"白百合": 54}}
    rt.swipe.assert_not_called()
    rt.scroll.assert_not_called()
    rt.scroll_in_place.assert_not_called()
    rt.cursor_position.assert_not_called()
    run.find_site.assert_not_called()


def layout_with_inventory(monkeypatch, pages):
    monkeypatch.setattr(action, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(action, "write_json", Mock())
    vision = Mock(names=["白百合", "黄百合", "青百合"])
    vision.stacks.side_effect = pages
    monkeypatch.setattr(action, "vision_for", lambda *_: vision)
    run = FlowerPlacement(Mock(stopped=False, capture_vertical_scale=1., capture_horizontal_scale=1.))
    run.rt.controller.resolution = (2560, 1440)
    run.rt.viewport = REFERENCE_VIEWPORT
    run.open_flowers = Mock(return_value="flowers")
    run.pages = Mock(return_value=range(len(pages)))
    run.prepare_camera = Mock()
    run.find_site = Mock(return_value=[(100 + i*52, 200) for i in range(6)])
    run.preview_grid = CENTER_GRID
    run.place = Mock()
    return run


def test_shortage_in_later_cells_blocks_whole_layout_and_reports_each_color(monkeypatch):
    run = layout_with_inventory(monkeypatch, [
        [stack(8), stack(1, name="黄百合")], [stack(1, name="黄百合")],
    ])
    with pytest.raises(PlacementError) as error:
        run.run(dict(mode="place", rows=2, cols=3,
                     cells=["白百合", None, "黄百合", "白百合", "黄百合", "青百合"]))
    assert "黄百合需 2 株，识别到 1 株，缺 1 株" in str(error.value)
    assert "青百合需 1 株，识别到 0 株，缺 1 株" in str(error.value)
    assert "白百合" not in str(error.value)
    run.prepare_camera.assert_not_called()
    run.rt.scroll.assert_not_called()
    run.rt.scroll_in_place.assert_not_called()
    run.find_site.assert_not_called()
    run.place.assert_not_called()
    action.write_json.assert_not_called()


@pytest.mark.parametrize(("pages", "message"), [
    ([[]], "未识别到花卡"),
    ([[], []], "未识别到花卡"),
    ([[], [stack(1, name="黄百合")]], "白百合需 1 株，识别到 0 株，缺 1 株"),
    ([[stack(None)]], "白百合需 1 株，库存数量未读清"),
    ([[stack(1)], [stack(2)]], "白百合的两次库存读数不一致"),
])
def test_unconfirmed_stock_never_starts_placement(monkeypatch, pages, message):
    run = layout_with_inventory(monkeypatch, pages)
    with pytest.raises(PlacementError, match=message):
        run.run(dict(mode="place", rows=1, cols=1, cells=["白百合"]))
    run.prepare_camera.assert_not_called()
    run.place.assert_not_called()
    run.find_site.assert_not_called()
    action.write_json.assert_not_called()


def test_exact_combined_stock_allows_placement_without_changing_board(monkeypatch):
    run = layout_with_inventory(monkeypatch, [
        [stack(1), stack(2, name="青百合")],
        [stack(1), stack(1, False), stack(1, name="黄百合"), stack(3, name="青百合")],
    ])
    run.run(dict(mode="place", rows=1, cols=4,
                 cells=["白百合", None, "黄百合", "白百合"]))
    run.prepare_camera.assert_called_once()
    run.find_site.assert_called_once_with(1, 4, [], preferred_names={"白百合", "黄百合"})
    assert [call.args[0].name for call in run.place.call_args_list] == ["白百合", "黄百合", "白百合"]
    action.write_json.assert_not_called()


@pytest.mark.parametrize(("start", "key_presses", "clicks"), [
    ("hud", 1, [(800, 560), (265, 578)]),
    ("items", 0, [(800, 560), (265, 578)]),
    ("plants", 0, [(265, 578)]),
    ("flowers", 0, []),
])
def test_resume_at_visible_menu_without_toggling_completed_steps(start, key_presses, clicks):
    rt = Mock(stopped=False)
    rt.ui.is_main_hud.side_effect = lambda frame: frame == "hud"
    run = FlowerPlacement(rt)
    run.vision = Mock()
    run.vision.button.side_effect = lambda frame, name: None if frame == "hud" else (
        (800, 560) if name == "plant" else (265, 578))
    run.vision.menu_stage.side_effect = lambda frame: frame
    stages = ["items", "plants", "flowers"]
    run.park = Mock(side_effect=stages if start == "hud" else stages[stages.index(start):])
    assert run.open_flowers(start) == "flowers"
    assert rt.press_key.call_count == key_presses
    assert [call.args for call in rt.click.call_args_list] == clicks
    rt.swipe.assert_not_called()


def test_unrecognized_screen_never_toggles_construction():
    rt = Mock(stopped=False)
    rt.ui.is_main_hud.return_value = False
    run = FlowerPlacement(rt)
    run.vision = FlowerVision()
    with pytest.raises(PlacementError, match="主界面"):
        run.open_flowers(np.zeros((720, 1280, 3), np.uint8))
    rt.press_key.assert_not_called()
    rt.click.assert_not_called()
    rt.swipe.assert_not_called()


@pytest.mark.parametrize("sy", [1., .9])
@pytest.mark.parametrize(("icon", "x"), [("brush", 155), ("moon", 62), ("items", 69)])
def test_camera_icon_matches_only_in_the_toolbar(icon, x, sy):
    vision = FlowerVision(sy)
    frame = np.zeros((720, 1280, 3), np.uint8)
    tile = cv2.resize(vision.ui[icon], None, fx=1., fy=sy, interpolation=cv2.INTER_AREA)
    h, w = tile.shape[:2]
    frame[250:250+h, x:x+w] = tile
    assert vision.button(frame, icon) is None
    frame[20:20+h, x:x+w] = tile
    assert vision.button(frame, icon) == (x+w//2, 20+h//2)
    assert vision.button(frame, "moon" if icon == "brush" else "brush") is None


def test_items_category_needs_no_return_click():
    rt = Mock(stopped=False)
    run = FlowerPlacement(rt)
    run.vision = Mock()
    run.vision.button.side_effect = lambda _, name: {"items": (87, 37), "brush": (175, 37)}.get(name)
    assert run.return_to_items("items") == "items"
    rt.click.assert_not_called()
    rt.capture.assert_not_called()


def test_road_category_clicks_moon_to_return_to_items():
    rt = Mock(stopped=False)
    run = FlowerPlacement(rt)
    frames = {
        "road": {"selector": (1230, 131), "moon": (87, 35)},
        "loading": {"selector": (1230, 131), "moon": (87, 35)},
        "items": {"selector": (1230, 131), "items": (87, 37), "brush": (175, 37), "plant": (797, 516)},
    }
    run.vision = Mock()
    run.vision.button.side_effect = lambda frame, name: frames[frame].get(name)
    rt.capture.side_effect = ["loading", "items"]
    assert run.return_to_items("road") == "items"
    assert rt.click.call_args.args == (87, 35)
    assert rt.click.call_count == 1


def test_open_flowers_from_road_category_returns_to_items_then_resets():
    rt = Mock(stopped=False)
    run = FlowerPlacement(rt)
    frames = {
        "road": {"selector": (1230, 131), "moon": (87, 35)},
        "items": {"selector": (1230, 131), "items": (87, 37), "brush": (175, 37), "plant": (797, 516)},
        "paint": {"selector": (1230, 131), "brush": (175, 37), "plant": (797, 516)},
        "moon": {"selector": (1230, 131), "brush": (175, 37), "plant": (797, 516), "moon": (80, 39)},
        "menu_items": {"selector": (1230, 131), "plant": (797, 516), "flower": (265, 578)},
        "menu_plants": {"selector": (1230, 131), "flower": (265, 578)},
        "menu_flowers": {"selector": (1230, 131), "flower": (265, 578), "plant": (797, 516)},
    }
    stages = {"menu_items": "items", "menu_plants": "plants", "menu_flowers": "flowers"}
    run.vision = Mock()
    run.vision.button.side_effect = lambda frame, name: frames[frame].get(name)
    run.vision.menu_stage.side_effect = stages.get
    rt.capture.side_effect = ["items", "paint", "moon", "menu_items", "menu_plants", "menu_flowers"]
    assert run.open_flowers("road", reset_heading=True) == "menu_flowers"
    assert [call.args for call in rt.click.call_args_list] == [
        (87, 35), (175, 37), (80, 39), (797, 516), (265, 578)]
    rt.press_key.assert_not_called()


@pytest.mark.parametrize("start", ["hud", "items", "plants", "flowers"])
@pytest.mark.parametrize(("returned", "remaining"), [
    ("items", [(800, 560), (265, 578)]),
    ("plants", [(265, 578)]),
    ("flowers", []),
])
def test_place_resets_heading_before_selecting_tabs_and_counting(monkeypatch, start, returned, remaining):
    monkeypatch.setattr(action, "sys", SimpleNamespace(platform="win32"))
    vision = Mock(names=["白百合"])
    monkeypatch.setattr(action, "vision_for", lambda *_: vision)
    rt = Mock(stopped=False)
    rt.controller.resolution = (1920, 1080)
    rt.viewport = REFERENCE_VIEWPORT
    run = FlowerPlacement(rt)
    rt.ui.is_main_hud.side_effect = lambda frame: frame == "hud"
    rt.capture.side_effect = [start, "sliding", "before", "animating", "paint"]
    buttons = {"brush": (175, 37), "moon": (80, 39), "plant": (800, 560), "flower": (265, 578)}
    vision.button.side_effect = lambda frame, name: (
        None if frame in ("hud", "sliding", "animating") else buttons.get(name)
    )
    vision.flowers_open.return_value = False  # The brush is available before opening Flowers.
    stages = ["items", "plants", "flowers"]
    run.park = Mock(side_effect=stages[stages.index(returned):])
    vision.menu_stage.side_effect = lambda frame: frame
    events = []
    rt.press_key.side_effect = lambda key, **_: events.append(key) or True
    rt.click.side_effect = lambda x, y, **_: events.append((x, y)) or True
    run.read_inventory = Mock(side_effect=lambda frame, required: events.append(("stock", frame)))
    run.prepare_camera = Mock(side_effect=lambda *_: events.append("zoom"))
    run.find_site = Mock(return_value=[(640, 360)])
    run.preview_grid = CENTER_GRID
    run.place = Mock()
    run.run(dict(mode="place", rows=1, cols=1, cells=["白百合"]))
    entry = ["construction"] if start == "hud" else []
    assert events == [*entry, (175, 37), (80, 39), *remaining, ("stock", "flowers"), "zoom"]
    assert run.drag_top == 67
    run.place.assert_called_once()


@pytest.mark.parametrize(("missing", "message", "clicks"), [
    ("brush", "画笔", 0), ("plant", "物品", 0), ("moon", "月亮", 1), ("items", "无法确认当前步骤", 2),
])
def test_unconfirmed_reset_stops_before_camera_drag_or_placement(missing, message, clicks):
    run = FlowerPlacement(Mock(stopped=False))
    run.vision = Mock()
    run.vision.button.side_effect = lambda _, name: None if name == missing else (175, 37)
    run.vision.menu_stage.return_value = None
    run.grid = Mock()
    with pytest.raises(PlacementError, match=message):
        run.open_flowers("start", reset_heading=True)
    assert run.rt.click.call_count == clicks
    run.rt.press_key.assert_not_called()
    run.rt.swipe.assert_not_called()
    run.grid.assert_not_called()


def test_stop_while_waiting_for_moon_never_clicks_again():
    run = FlowerPlacement(Mock(stopped=False))
    run.vision = Mock()
    run.vision.button.return_value = (175, 37)
    run.rt.capture.side_effect = ["before", TaskStopped("stop")]
    with pytest.raises(TaskStopped):
        run.reset_heading()
    run.rt.click.assert_called_once()


@pytest.mark.parametrize("at_ten", [True, False])
@pytest.mark.parametrize("rows", [9, 15])
def test_camera_tilts_twice_after_zoom_before_any_grid_measurement(at_ten, rows):
    run = FlowerPlacement(Mock(stopped=False))
    run.vision = Mock()
    run.reset_heading = Mock()
    run.hover_grid = Mock(return_value=Grid((640, 360), (41., 0.), (0., 41.)))
    run.rt.attach_mock(run.hover_grid, "hover_grid")
    run.park = Mock(side_effect=["initial", "level_ten"])
    run.vision.button.side_effect = lambda frame, name: (
        None if name == "ten" and frame == "initial" and not at_ten else (1230, 130)
    )
    run.prepare_camera(rows, 9)
    run.reset_heading.assert_not_called()
    run.rt.hold_key.assert_not_called()
    assert run.rt.click.call_count == int(not at_ten)
    steps = [c[0] for c in run.rt.method_calls if c[0] in ("swipe", "scroll_in_place", "hover_grid")]
    expected = ["scroll_in_place", "swipe", "swipe"]
    if not at_ten:
        expected.insert(0, "swipe")
        assert run.rt.swipe.call_args_list[0].kwargs.get("contact", 0) == 0
    if rows == 15:
        expected.append("hover_grid")
    assert steps == expected
    run.rt.scroll_in_place.assert_called_once_with(*SCREEN_CENTER, dy=-120, steps=12)
    for tilt in run.rt.swipe.call_args_list[-2:]:
        assert tilt.kwargs["contact"] == 1
        x1, y1, x2, y2 = tilt.args
        assert x1 == x2 and y2 > y1


def test_wheel_keeps_pointer_over_map_without_controller_scroll(monkeypatch):
    rt = Mock(stopped=False)
    rt.cursor_position.return_value = SCREEN_CENTER
    adapter = Mock(spec=Win32ForegroundInput)
    adapter.user32 = object()
    adapter.wheel_tick.side_effect = Win32ForegroundInput.wheel_tick.__get__(adapter)
    rt._foreground_input.return_value = adapter
    send = Mock(return_value=True)
    monkeypatch.setattr("maapetit.agent.navigation.controller.send_mouse", send)
    assert Runtime.scroll_in_place(rt, *SCREEN_CENTER, dy=-120, steps=12)
    rt.move.assert_called_once_with(*SCREEN_CENTER)
    rt.controller.post_scroll.assert_not_called()
    assert send.call_count == 12
    for tick in send.call_args_list:
        assert tick.args == (adapter.user32, 0x0800)
        assert tick.kwargs == {"data": -120}


@pytest.mark.parametrize("interruption", ["focus", "pointer", "stop", "input"])
def test_wheel_interrupts_before_further_ticks(monkeypatch, interruption):
    rt = Mock(stopped=False)
    rt.cursor_position.return_value = SCREEN_CENTER
    adapter = Mock(spec=Win32ForegroundInput)
    adapter.user32 = object()
    adapter.wheel_tick.side_effect = Win32ForegroundInput.wheel_tick.__get__(adapter)
    rt._foreground_input.return_value = adapter

    def first_tick(*args, **kwargs):
        if interruption == "focus":
            adapter.poll_input_focus.return_value = False
        if interruption == "pointer":
            rt.cursor_position.return_value = (0, 0)
        if interruption == "stop":
            rt.stopped = True
        return interruption != "input"

    send = Mock(side_effect=first_tick)
    monkeypatch.setattr("maapetit.agent.navigation.controller.send_mouse", send)
    assert not Runtime.scroll_in_place(rt, *SCREEN_CENTER, dy=-120, steps=12)
    send.assert_called_once()


def test_failed_wheel_zoom_stops_before_dragging():
    run = preview_fixture()
    run.hover_grid = Mock(return_value=CENTER_GRID)
    run.rt.scroll_in_place.return_value = False
    with pytest.raises(PlacementError, match="拉远镜头"):
        run.prepare_camera(15, 15)
    run.rt.swipe.assert_not_called()
    run.hover_grid.assert_not_called()
    run.rt.drag_with_preview.assert_not_called()
    run.rt.hold_key.assert_not_called()


@pytest.mark.parametrize("failed_drag", [1, 2])
def test_failed_tilt_stops_before_next_drag_or_grid_measurement(failed_drag):
    run = preview_fixture()
    run.hover_grid = Mock(return_value=CENTER_GRID)
    run.rt.swipe.side_effect = [True] * (failed_drag - 1) + [False]
    with pytest.raises(PlacementError, match="俯视"):
        run.prepare_camera(15, 15)
    assert run.rt.swipe.call_count == failed_drag
    run.rt.scroll_in_place.assert_called_once()
    run.hover_grid.assert_not_called()
    run.rt.drag_with_preview.assert_not_called()
    run.rt.hold_key.assert_not_called()


@pytest.mark.parametrize(("y", "key"), [(332, "backward"), (335, "forward")])
def test_clipped_rows_nudge_towards_the_nearest_row_then_measure_again_while_held(y, key):
    run = preview_fixture(mock_grid=False)
    clipped = Grid((666, y), (52.63, 0.), (0., 52.5))
    assert not layout_points(clipped, 13, 13)
    actual = Grid((666, 360), (52.7, 0.), (0., 52.5))
    run.grid = Mock(side_effect=[clipped, Grid((666, 355), clipped.right, clipped.down), actual])
    run.prepare_camera(13, 13)
    run.rt.hold_key.assert_called_once_with(key, .065)
    run.rt.drag_with_preview.assert_not_called()
    run.preview_tile = Mock(side_effect=TilePreview)
    site = run.find_site(13, 13, [])
    assert run.preview_grid == actual
    assert len(set(site)) == 169
    assert run.preview_tile.call_count == 4
    assert run.rt.drag_with_preview.call_count == 1
    run.rt.hold_key.assert_called_once()


@pytest.mark.parametrize("grid", [
    None,
    Grid((649, 361), (52.53, 0.), (0., 52.51)),
    Grid((658, 332), (53., 0.), (0., 53.)),
])
def test_missing_grid_fitting_grid_or_horizontal_obstruction_does_not_pan(grid):
    run = preview_fixture(mock_grid=False)
    run.grid = Mock(return_value=grid)
    run.prepare_camera(13, 13)
    run.rt.hold_key.assert_not_called()


def test_nudge_rechecks_before_a_second_tap_and_never_chases_the_grid():
    run = preview_fixture()
    grid = Grid((666, 332), (52.63, 0.), (0., 52.5))
    run.hover_grid = Mock(return_value=Grid((666, 335), grid.right, grid.down))
    run.align_rows(grid, 13, 13)
    assert [c.args for c in run.rt.hold_key.call_args_list] == [("backward", .065), ("forward", .065)]
    run.hover_grid.assert_called_once()
    run.rt.drag_with_preview.assert_not_called()


def test_alignment_remeasures_after_level_change_zoom_and_tilt():
    run = preview_fixture(mock_grid=False)
    run.vision.selector_open.return_value = True
    run.rt.capture.side_effect = None
    run.park.side_effect = ["initial", "level_ten"]
    run.vision.button.side_effect = lambda frame, name: (
        None if name == "ten" and frame == "initial" else (1230, 130)
    )
    run.hover_grid = Mock(side_effect=[
        Grid((666, 332), (52.63, 0.), (0., 52.5)),
        Grid((666, 355), (52.63, 0.), (0., 52.5)),
    ])
    run.prepare_camera(13, 13)
    assert run.hover_grid.call_count == 2
    run.rt.hold_key.assert_called_once_with("backward", .065)


def test_wheel_zoom_remeasures_at_level_ten_and_centers_even_rows_on_a_grid_line():
    run = preview_fixture()
    run.drag_top = 70
    clipped = Grid((638, 327), (46.5, 0.), (0., 46.5))
    aligned = Grid((638, 347), clipped.right, clipped.down)
    assert not layout_points(clipped, 14, 15, run.drag_top)
    assert len(layout_points(aligned, 14, 15, run.drag_top)) == 210
    run.hover_grid = Mock(side_effect=[clipped, aligned])
    run.prepare_camera(14, 15)
    run.rt.scroll_in_place.assert_called_once()
    assert run.rt.swipe.call_count == 2
    run.rt.hold_key.assert_called_once()
    assert run.rt.hold_key.call_args.args[0] == "forward"
    assert run.hover_grid.call_count == 2


def test_unconfirmed_camera_stops_before_site_search(monkeypatch):
    run = layout_with_inventory(monkeypatch, [[stack(1)]])
    run.prepare_camera.side_effect = PlacementError("未确认已切到 10 层")
    with pytest.raises(PlacementError, match="10 层"):
        run.run(dict(mode="place", rows=1, cols=1, cells=["白百合"]))
    run.find_site.assert_not_called()
    run.place.assert_not_called()
    action.write_json.assert_not_called()


def test_failed_or_stopped_scan_never_writes(monkeypatch):
    save = Mock()
    monkeypatch.setattr(action, "write_json", save)
    run = FlowerPlacement(Mock(stopped=False))
    run.vision = Mock()
    run.pages = Mock(return_value=["page"])
    run.vision.stacks.return_value = []
    with pytest.raises(PlacementError, match="未识别到花卡"):
        run.scan("page", "test")
    run.vision.stacks.return_value = [stack(None)]
    with pytest.raises(PlacementError, match="没有识别到可靠的花卉数量"):
        run.scan("page", "test")
    run.rt.stopped = True
    run.vision.stacks.return_value = [stack(9)]
    with pytest.raises(TaskStopped):
        run.scan("page", "test")
    save.assert_not_called()


def drop_frames():
    before = np.full((720, 1280, 3), (100, 110, 20), np.uint8)
    after = before.copy()
    after[133:147, 493:507] = (45, 160, 112)
    return before, after


def test_drop_confirmation_rejects_thin_grid_lines_and_adjacent_flowers():
    before, after = drop_frames()
    after[139:141] = 128
    after[:, 551:553] = 128
    assert drop_visible(before, after, (500, 140))
    assert not drop_visible(before, after, (552, 140))


def drop_fixture():
    run = FlowerPlacement(Mock(stopped=False))
    run.preview_grid = Grid((500, 140), (52., 0.), (0., 52.))
    run.preview_tile = Mock(side_effect=TilePreview)
    run.rt.drag_with_preview.side_effect = lambda start, check, **kwargs: check()
    return run


def test_successful_drop_checks_correct_stack_without_hovering_back_on_flower():
    run = drop_fixture()
    run.park = Mock(side_effect=drop_frames())
    run.check_bar = Mock()
    run.find_stack = Mock(return_value=stack(32, name="黄百合"))
    run.vision = Mock()
    run.vision.stacks.return_value = [stack(6, False, "黄百合"), stack(31, name="黄百合")]
    run.place(Target("黄百合", 1, 0), (500, 140))
    run.preview_tile.assert_called_once_with((500, 140))
    run.rt.drag_with_preview.assert_called_once()
    assert run.placed == 1


def test_temporary_unreadable_count_only_rechecks_screenshot():
    run = drop_fixture()
    before, after = drop_frames()
    run.park = Mock(side_effect=[before, after])
    run.rt.capture.return_value = after
    run.check_bar = Mock()
    run.find_stack = Mock(return_value=stack(32))
    run.vision = Mock()
    run.vision.stacks.side_effect = [[stack(None)], [stack(31)]]
    run.place(Target("白百合", 1, 0), (500, 140))
    assert run.placed == 1
    run.preview_tile.assert_called_once_with((500, 140))
    run.rt.drag_with_preview.assert_called_once()


def test_stop_if_stock_changes_after_the_initial_check():
    run = drop_fixture()
    before, after = drop_frames()
    run.park = Mock(side_effect=[before, after, after])
    run.check_bar = Mock()
    run.pages = Mock(return_value=["page"])
    run.vision = Mock()
    run.vision.stacks.side_effect = [[stack(1)], [], []]
    run.place(Target("白百合", 0, 0), (500, 140))
    with pytest.raises(PlacementError, match="第 1 行第 2 列.*白百合"):
        run.place(Target("白百合", 1, 0), (552, 140))
    assert run.placed == 1
    run.rt.drag_with_preview.assert_called_once()
    assert run.rt.drag_with_preview.call_args.args[0] == (69, 650)


@pytest.mark.parametrize(("visible", "count", "details"), [
    (True, 2, "目标格已变化，花苞库存 2 → 2"),
    (True, None, "目标格已变化，花苞库存 2 → 未读到"),
    (False, 1, "未见目标格变化，花苞库存 2 → 1"),
])
def test_conflict_or_unverified_drop_does_not_retry(visible, count, details):
    run = drop_fixture()
    before, after = drop_frames()
    run.park = Mock(side_effect=[before, after if visible else before])
    run.rt.capture.return_value = after if visible else before
    run.check_bar = Mock()
    run.find_stack = Mock(return_value=stack(2))
    run.vision = Mock()
    run.vision.stacks.return_value = [stack(count)]
    with pytest.raises(PlacementError, match=details + "。未重试"):
        run.place(Target("白百合", 2, 1), (500, 140))
    run.rt.drag_with_preview.assert_called_once()
    run.preview_tile.assert_called_once_with((500, 140))


def test_locate_grid_moves_mouse_automatically_and_stops_if_no_grid():
    run = preview_fixture(mock_grid=False)
    rt = run.rt
    run.grid = Mock(return_value=None)
    with pytest.raises(PlacementError, match="粗网格"):
        run.locate_grid()
    assert rt.move.call_args_list[0].args == SCREEN_CENTER
    rt.swipe.assert_not_called()


CENTER_GRID = Grid((655, 353), (50.14, .16), (-.41, 49.65))


def test_grid_detection_starts_at_screen_center_and_can_use_a_nearby_grid():
    run = preview_fixture(mock_grid=False)
    rt = run.rt
    run.grid = Mock(side_effect=[None, CENTER_GRID])
    assert run.locate_grid() == CENTER_GRID
    assert [call.args for call in rt.move.call_args_list] == [(640, 360), MAP_CENTER]


@pytest.mark.parametrize("rows,cols", [(9, 9), (10, 9), (9, 10), (13, 13)])
def test_layout_position_is_independent_of_where_the_grid_was_read(rows, cols):
    grid = Grid((650, 350), (50., 0.), (0., 50.))
    nearby = Grid(grid.point(-1, -2), grid.right, grid.down)
    assert layout_points(grid, rows, cols) == layout_points(nearby, rows, cols)


def test_top_left_tile_can_be_reached_from_beside_the_name():
    grid = Grid((666, 360), (52.7, 0.), (0., 52.5))
    site = layout_points(grid, 13, 13)
    assert len(set(site)) == 169
    assert site[0] == (244, 45)
    assert drag_point(site[0]) == (248, 50)
    assert action.reachable(site[0], drag_point(site[0]), grid)


@pytest.mark.parametrize(("height", "limit"), [
    (0, 67), (720, 100), (900, 80), (1080, 67), (1200, 60), (1440, 50), (2160, 50),
])
def test_drag_top_reserves_at_least_100_client_pixels(height, limit):
    assert action.drag_top_limit(height) == limit
    assert drag_point((300, 30), limit) == (300, limit)
    assert drag_point((300, 690), limit) == (300, 670)
    if height:
        assert limit * height // 720 >= 100


def test_1080p_nudges_before_picking_up_if_top_row_cannot_be_reached_safely():
    run = preview_fixture()
    run.drag_top = action.drag_top_limit(1080)
    grid = Grid((666, 360), (52.7, 0.), (0., 52.5))
    assert layout_points(grid, 13, 13)[0] == (244, 45)
    assert not layout_points(grid, 13, 13, run.drag_top)
    run.preview_grid = grid
    assert run.preview_tile((244, 45)) is None
    run.rt.move.assert_not_called()
    aligned = Grid((666, 368), grid.right, grid.down)
    run.hover_grid = Mock(return_value=aligned)
    run.align_rows(grid, 13, 13)
    run.rt.hold_key.assert_called_once()
    key, duration = run.rt.hold_key.call_args.args
    assert key == "forward" and 0 < duration < .065
    run.hover_grid.assert_called_once()
    run.rt.drag_with_preview.assert_not_called()
    assert len(layout_points(aligned, 13, 13, run.drag_top)) == 169


def test_1080p_top_corners_and_actual_drop_use_the_same_safe_pointer():
    run = preview_fixture()
    run.drag_top = action.drag_top_limit(1080)
    grid = Grid((663, 367), (52.66, 0.), (-.03, 52.67))
    run.locate_grid.return_value = grid
    points = layout_points(grid, 13, 13, run.drag_top)
    corners = [points[i] for i in corner_indices(13, 13)]
    run.rt.capture.side_effect = [preview_frame(p) for p in corners]
    site = run.find_site(13, 13, [])
    assert len(set(site)) == 169 and site[0] == (242, 51)
    moves = [c.args for c in run.rt.move.call_args_list[-4:]]
    assert moves == [(248, 67), (874, 67), (873, 670), (242, 670)]
    assert all(action.can_preview(p, grid, run.drag_top) for p in site)
    run.rt.hold_key.assert_not_called()
    run.rt.capture.side_effect = lambda: preview_frame(site[0])
    run.find_stack = Mock(return_value=stack(7))
    run.vision.stacks.return_value = [stack(6)]
    assert run.place(Target("白百合", 0, 0), site[0])
    run.rt.move.assert_called_with(248, 67)
    assert run.occupied == (248, 67)


def test_1080p_inward_probe_rejects_next_row_and_recall_stays_in_bounds():
    run = preview_fixture()
    run.drag_top = action.drag_top_limit(1080)
    run.preview_grid = Grid((663, 367), (52.66, 0.), (-.03, 52.67))
    point = (874, 51)
    run.rt.capture.side_effect = lambda: preview_frame((874, 104))
    assert run.preview_tile(point) is None
    run.rt.capture.side_effect = lambda: blocked_frame(point)
    run.rt.cursor_position.side_effect = lambda: (874, 66)
    assert run.preview_tile(point) == TilePreview(point, True)
    run.vision.flowers_open.side_effect = [False, True]
    run.confirm_cancel()
    assert all(m.args == (874, 67) for m in run.rt.move.call_args_list)


def test_letterboxed_16_10_uses_the_height_of_the_16_9_game_area():
    frame = np.zeros((800, 1280, 3), np.uint8)
    frame[40:760] = 128
    viewport, _ = parse_game_frame(frame)
    assert viewport.height == 720 and viewport.vertical_scale == 1.
    assert action.drag_top_limit(1200, viewport) == 67
    assert action.drag_top_limit(1600, viewport) == 50


@pytest.mark.parametrize("size", [(1280, 800), (1152, 720)])
def test_native_16_10_probes_below_the_load_meter_in_the_same_column(size):
    viewport = GameViewport(size, 0, size[1])
    run = preview_fixture()
    run.drag_top = action.drag_top_limit(1600, viewport)
    assert run.drag_top == action.drag_top_limit(1200, viewport) == 70
    # Measured at 2560×1600. The top-right tile sits under the load meter.
    grid = Grid((633, 298), (58.486, -.046), (-.048, 52.749))
    aligned = Grid((633, 317), grid.right, grid.down)
    assert not layout_points(grid, 13, 13, run.drag_top)
    run.hover_grid = Mock(return_value=aligned)
    run.align_rows(grid, 13, 13)
    run.rt.hold_key.assert_called_once()
    key, duration = run.rt.hold_key.call_args.args
    assert key == "forward" and .04 < duration < .065
    run.locate_grid.return_value = aligned
    points = layout_points(aligned, 13, 13, run.drag_top)
    corners = [points[i] for i in corner_indices(13, 13)]
    assert action.over_load_meter(corners[1])
    run.rt.capture.side_effect = [preview_frame(p) for p in corners]
    site = run.find_site(13, 13, [])
    assert len(set(site)) == 169 and site[12] == corners[1]
    moves = [m.args for m in run.rt.move.call_args_list[-4:]]
    assert moves == [(282, 70), (984, 71), (984, 670), (282, 670)]
    for point in points:
        cursor = action.drag_point(point, run.drag_top)
        mapped = viewport.to_reference(*viewport.to_capture(*cursor))
        assert action.reachable(point, mapped, aligned)


def test_obscured_load_meter_corner_needs_two_grid_readings_for_alignment_only():
    run = preview_fixture()
    run.drag_top = 70
    grid = Grid((633, 317), (58.486, -.046), (-.048, 52.749))
    run.locate_grid.return_value = grid
    points = layout_points(grid, 13, 13, run.drag_top)
    run.preview_tile = Mock(side_effect=[
        TilePreview(points[0]), None, TilePreview(points[-1]), TilePreview(points[-13]),
    ])
    run.held_frame = Mock(return_value=(None, (984, 70)))
    run.grid = Mock(return_value=Grid(points[12], grid.right, grid.down))
    site = run.find_site(13, 13, [])
    assert site[12] == points[12] and run.held_frame.call_count == 2
    assert not run.placed


def test_large_layout_stops_when_no_position_clears_both_remaining_controls():
    # In this view every 13x13 layout intersects either the item name or the load meter.
    grid = Grid((658, 360), (53., 0.), (0., 53.))
    assert len(layout_points(grid, 10, 9)) == 90
    assert not layout_points(grid, 13, 13)


def preview_frame(center, *, height=50, color=(50, 218, 109)):
    frame = np.full((720, 1280, 3), (48, 151, 71), np.uint8)
    x, y = center
    cv2.rectangle(frame, (x-24, y-height//2+1), (x+24, y+height//2-1), color, 2)
    return frame


@pytest.mark.parametrize("height", [40, 36])
def test_pale_ground_requires_a_green_outline_at_the_expected_tile(height):
    point = (671, 361)
    grid = Grid(point, (40., 0.), (0., float(height)))
    ground = (162, 166, 170)
    frame = np.full((720, 1280, 3), ground, np.uint8)
    top, bottom = point[1]-height//2, point[1]+height//2
    assert preview_center(frame, point, grid) is None
    cv2.rectangle(frame, (651, top), (691, bottom), (94, 225, 145), 2)
    assert preview_center(frame, point, grid) == point
    assert preview_center(frame, point, grid, blocked=True) is None
    assert preview_center(frame, grid.point(1, 0), grid) is None
    frame[bottom-2:] = ground
    assert preview_center(frame, point, grid) is None


def test_pale_ground_preview_does_not_accept_yellow_marks_or_grass():
    point = SCREEN_CENTER
    grid = Grid(point, (50., 0.), (0., 50.))
    assert preview_center(preview_frame(point, color=(94, 225, 145)), point, grid) is None
    frame = np.full((720, 1280, 3), (160, 165, 168), np.uint8)
    cv2.rectangle(frame, (615, 335), (665, 385), (94, 225, 222), 2)
    assert preview_center(frame, point, grid) is None


@pytest.mark.parametrize("shape", ["circle", "striped_circle", "solid_square", "missing_corners"])
def test_pale_ground_green_patches_do_not_authorize_a_drop(shape):
    frame = np.full((720, 1280, 3), (162, 166, 170), np.uint8)
    color = (94, 225, 145)
    if shape == "solid_square":
        cv2.rectangle(frame, (620, 340), (660, 380), color, -1)
    elif shape == "missing_corners":
        frame[351:370, [620, 660]] = color
        frame[[340, 380], 631:650] = color
    else:
        cv2.circle(frame, SCREEN_CENTER, 21, color, -1)
        if shape == "striped_circle":
            # A partial conflict overlay falls short of a confirmed red tile.
            stripes = np.indices((40, 40)).sum(axis=0) % 12 < 4
            frame[340:380, 620:660][stripes] = (50, 73, 206)
    run = preview_fixture()
    run.preview_grid = Grid(SCREEN_CENTER, (40., 0.), (0., 40.))
    run.rt.capture.side_effect = lambda: frame
    assert run.preview_tile(SCREEN_CENTER) is None


@pytest.mark.parametrize("height", [50, 45])
def test_drag_preview_requires_four_green_edges_at_the_expected_tile(height):
    grid = Grid((405, 54), (50., 0.), (0., float(height)))
    point = grid.point(12, 12)
    x, y = point
    frame = preview_frame(point, height=height)
    assert preview_center(frame, (x-6, y-8), grid) == point
    assert not preview_center(frame, (x-25, y), grid)
    assert not preview_center(preview_frame(point, color=(45, 60, 243)), point, grid)
    frame[y-6:y+6, x-5:x+5] = (50, 218, 109)
    frame[y+height//2-4:] = 0
    assert not preview_center(frame, point, grid)
    assert not preview_center(np.full_like(frame, (50, 218, 109)), point, grid)


def blocked_frame(point, height=50):
    x, y = point
    frame = preview_frame(point, height=height, color=(50, 73, 206))
    cv2.rectangle(frame, (x-23, y-height//2+2), (x+23, y+height//2-2), (89, 117, 205), -1)
    for d in (-16, 0, 16):
        cv2.line(frame, (x-20, y-20+d), (x+20, y+20+d), (50, 73, 206), 4)
    return frame


@pytest.mark.parametrize("height", [50, 45])
def test_only_a_full_red_tile_is_classified_as_blocked(height):
    grid = Grid((640, 360), (50., 0.), (0., float(height)))
    point = grid.center
    red = blocked_frame(point, height)
    assert preview_center(red, point, grid, blocked=True) == point
    assert preview_center(red, point, grid) is None
    assert preview_center(red, grid.point(1, 0), grid, blocked=True) is None
    for frame in (preview_frame(point, height=height),
                  preview_frame(point, height=height, color=(50, 73, 206)),
                  np.full_like(red, (50, 73, 206))):
        assert preview_center(frame, point, grid, blocked=True) is None


def test_top_row_ground_marking_cannot_pull_preview_away_from_its_grid():
    # At 16:10 the yellow marking above the top-left tile and its faint
    # lower edge combined into a plausible outline 13 pixels too high.
    grid = Grid((283, 52), (58., 0.), (0., 52.))
    expected = (282, 51)
    frame = np.zeros((720, 1280, 3), np.uint8)
    color = (31, 192, 110)
    frame[10:15, 266:308] = color
    frame[27:68, 255:312] = color
    frame[68:78, 291:312] = color
    assert preview_center(frame, expected, CENTER_GRID) is None
    assert preview_center(frame, expected, grid) == grid.center
    assert preview_center(frame, expected, grid, blocked=True) is None
    frame[68:78] = 0
    assert preview_center(frame, expected, grid) is None


def test_ground_marking_at_middle_height_requires_the_local_grid_and_color():
    # The lower-left corner of a 7x8 layout sits well above the inventory shade.
    point = (452, 525)
    grid = Grid(point, (52., 0.), (0., 52.))
    frame = np.zeros((720, 1280, 3), np.uint8)
    frame[500:538, 427:478] = (32, 195, 110)
    frame[538:551, 427:446] = (32, 195, 110)
    assert preview_center(frame, point, CENTER_GRID) is None
    assert preview_center(frame, point, grid) == point
    assert preview_center(frame, point, grid, blocked=True) is None
    assert preview_center(frame, grid.point(-1, 0), grid) is None
    frame[538:551] = 0
    assert preview_center(frame, point, grid) is None


def test_partial_name_overlay_requires_local_grid_and_all_four_edges():
    # In the recorded 13x13 top-left cell, the name covers 16 px of the
    # left side except for a narrow strip near the bottom.
    grid = Grid((244, 52), (52., 0.), (0., 52.))
    expected = (242, 51)
    frame = np.zeros((720, 1280, 3), np.uint8)
    frame[27:78, 219:270] = (31, 192, 110)
    frame[27:61, 219:235] = (33, 41, 44)
    assert preview_center(frame, expected, CENTER_GRID) is None
    assert preview_center(frame, expected, grid) == grid.center
    assert preview_center(frame, grid.point(1, 0), grid) is None
    frame[61:78, 219:235] = 0
    assert preview_center(frame, expected, grid) is None


@pytest.mark.parametrize(("color", "blocked"), [((31, 192, 110), False), ((50, 73, 206), True)])
def test_load_meter_can_hide_part_of_one_edge_only_on_a_confirmed_local_grid(color, blocked):
    grid = Grid((984, 56), (58., 0.), (0., 52.))
    frame = np.zeros((720, 1280, 3), np.uint8)
    frame[31:82, 956:1013] = color
    frame[31:46, 974:1013] = 0  # Only the left part of the top edge remains.
    assert preview_center(frame, grid.center, CENTER_GRID, blocked=blocked) is None
    assert preview_center(frame, grid.center, grid, blocked=blocked) == grid.center
    assert preview_center(frame, grid.center, grid, blocked=not blocked) is None
    assert preview_center(frame, grid.point(-1, 0), grid, blocked=blocked) is None
    frame[46:63, 1006:1013] = 0  # A second weak edge is insufficient.
    assert preview_center(frame, grid.center, grid, blocked=blocked) is None
    frame[46:63, 1006:1013] = color
    frame[31:46, 956:974] = 0  # No top edge at all.
    assert preview_center(frame, grid.center, grid, blocked=blocked) is None


@pytest.mark.parametrize(("color", "blocked"), [((22, 92, 55), False), ((39, 60, 110), True)])
def test_bottom_shading_needs_a_filled_preview_on_the_local_grid(color, blocked):
    point = (875, 685)
    grid = Grid(point, (52., 0.), (0., 52.))
    expected = (873, 683)
    frame = np.full((720, 1280, 3), (29, 95, 38), np.uint8)
    frame[660:711, 850:901] = color
    assert preview_center(frame, expected, CENTER_GRID, blocked=blocked) is None
    assert preview_center(frame, expected, grid, blocked=blocked) == point
    assert preview_center(frame, expected, grid, blocked=not blocked) is None
    assert preview_center(frame, grid.point(-1, 0), grid, blocked=blocked) is None
    frame[660:666] = 0
    assert preview_center(frame, expected, grid, blocked=blocked) is None
    frame[:] = color
    assert preview_center(frame, expected, grid, blocked=blocked) is None


def test_1080p_bottom_preview_uses_the_bright_outline_before_shaded_grass():
    # A dim strip of grass next to the bottom right preview also passes the
    # lower threshold. The four bright edges still identify the correct cell.
    frame = np.full((720, 1280, 3), (28, 104, 55), np.uint8)
    grid = Grid((646, 345), (41.4, 0.), (0., 40.8))
    expected = (895, 630)
    assert preview_center(frame, expected, grid) is None
    cv2.rectangle(frame, (885, 621), (925, 661), (22, 146, 84), 2)
    assert preview_center(frame, expected, grid) == (905, 641)
    assert preview_center(frame, (854, 630), grid) is None


def test_shaded_lily_needs_a_visible_bottom_edge_and_three_strong_edges():
    grid = Grid((875, 685), (52., 0.), (0., 52.))
    frame = np.zeros((720, 1280, 3), np.uint8)
    color = (22, 92, 55)
    frame[660:705, 850:901] = color
    frame[705:711, 850:864] = color
    assert preview_center(frame, grid.center, grid) == grid.center
    frame[705:711, 850:864] = 0
    assert preview_center(frame, grid.center, grid) is None
    frame[705:711, 850:864] = color
    frame[685:705, 895:901] = 0
    assert preview_center(frame, grid.center, grid) is None


def preview_fixture(*, mock_grid=True):
    rt = Mock(stopped=False)
    rt.controller.resolution = (2560, 1440)
    rt.viewport = REFERENCE_VIEWPORT
    run = FlowerPlacement(rt)
    run.vision = Mock(sx=1., sy=1.)
    run.vision.stacks.return_value = [stack(7)]
    run.vision.flowers_open.return_value = False
    run.park = Mock(return_value=drop_frames()[0])
    run.check_bar = Mock()
    if mock_grid:
        run.locate_grid = Mock(return_value=CENTER_GRID)
    rt.cursor_position.side_effect = lambda: rt.move.call_args.args
    rt.capture.side_effect = lambda: preview_frame(rt.cursor_position())
    rt.drag_with_preview.side_effect = lambda start, check, **kwargs: check()
    return run


@pytest.mark.parametrize(("preferred", "expected"), [
    ({"白冰凌花", "橙冰凌花", "奶黄冰凌花"}, (591, 650)),
    ({"白冰凌花"}, (765, 650)),
    ({"奶黄冰凌花"}, (678, 650)),
])
def test_site_preview_prefers_a_visible_recipe_stack_without_paging(preferred, expected):
    run = preview_fixture()
    run.vision.stacks.return_value = [
        Stack("橙冰凌花", False, 11, (591, 650)),
        Stack("红冰凌花", False, 13, (678, 650)),
        Stack("白冰凌花", False, 47, (765, 650)),
        Stack("奶黄冰凌花", True, None, (620, 650)),
    ]
    run.find_site(3, 3, [], preferred_names=preferred)
    assert run.rt.drag_with_preview.call_args.args[0] == expected
    assert run.rt.drag_with_preview.call_args.kwargs["cancel_key"] == "stow_tool"
    run.rt.swipe.assert_not_called()
    assert run.placed == 0


def test_drag_precedes_grid_read_and_only_the_four_corners_are_probed():
    run = preview_fixture(mock_grid=False)
    held = False

    def drag(start, check, *, cancel_key, confirm_cancel):
        nonlocal held
        held = True
        assert check() is False
        held = False
        return False

    def grid(frame, cursor):
        assert held and cursor == SCREEN_CENTER
        return Grid((649, 361), (52.529, -.007), (.026, 52.515))

    run.grid = Mock(side_effect=grid)
    run.rt.drag_with_preview.side_effect = drag
    run.preview_tile = Mock(side_effect=TilePreview)
    site = run.find_site(13, 13, [])
    assert len(set(site)) == 169
    assert [c.args[0] for c in run.preview_tile.call_args_list] == [
        (281, 46), (911, 46), (912, 676), (281, 676),
    ]
    assert drag_point(site[12]) == (895, 50)
    assert all(action.can_preview(p, run.preview_grid) for p in site)
    run.rt.drag_with_preview.assert_called_once()


@pytest.mark.parametrize(("width", "height"), [(1920, 1080), (2560, 1440), (1920, 1200), (2560, 1600)])
def test_full_width_zoomed_out_placement_stays_in_bounds(monkeypatch, width, height):
    monkeypatch.setattr(action, "sys", SimpleNamespace(platform="win32"))
    run = preview_fixture()
    rt = run.rt
    rt.controller.resolution = (width, height)
    viewport = GameViewport((width, height), 0, height)
    rt.viewport = viewport
    run.vision.names = ["白百合"]
    monkeypatch.setattr(action, "vision_for", lambda *_: run.vision)
    run.open_flowers = Mock()
    run.read_inventory = Mock()
    # Full zoom-out at 1080p. Native 16:10 compresses the y axis relative to x.
    grid = Grid((636, 352), (41.7 / viewport.vertical_scale, -.05), (.06, 41.7))
    run.hover_grid = Mock(return_value=grid)
    run.locate_grid.return_value = grid
    top = action.drag_top_limit(height, viewport)
    bottom = 720 - action.drag_margin(height, viewport)
    points = layout_points(grid, 15, 15, top, bottom)
    if (width, height) == (1920, 1080):
        # Keep the rightmost column clear of the load meter on the 1080p map.
        assert points[14][0] < 900
    assert len(set(points)) == 225
    corners = [points[i] for i in corner_indices(15, 15)]

    def green(p):
        x, y = p
        frame = np.full((720, 1280, 3), (48, 151, 71), np.uint8)
        w = round(grid.right[0]/2) - 1
        cv2.rectangle(frame, (x-w, y-19), (x+w, y+19), (50, 218, 109), 2)
        return frame

    rt.capture.side_effect = [green(SCREEN_CENTER), *(green(p) for p in corners)]
    run.place = Mock(return_value=True)
    run.run(dict(mode="place", rows=15, cols=15, cells=["白百合"] + [None]*223 + ["白百合"]))
    assert [call.args[1] for call in run.place.call_args_list] == [points[0], points[-1]]
    assert run.drag_bottom == {1080: 653, 1200: 660, 1440: 670, 1600: 670}[height]
    assert [c.args for c in rt.move.call_args_list[-4:]] == [
        drag_point(p, run.drag_top, run.drag_bottom) for p in corners
    ]
    for point in points:
        cursor = drag_point(point, run.drag_top, run.drag_bottom)
        assert cursor[1] * height / 720 >= 100
        assert (720-cursor[1]) * height / 720 >= 100
        assert action.reachable(point, viewport.to_reference(*viewport.to_capture(*cursor)), grid)


def test_grid_is_not_read_with_inventory_still_visible():
    run = preview_fixture(mock_grid=False)
    run.vision.flowers_open.return_value = True
    run.grid = Mock()
    with pytest.raises(PlacementError, match="拖动预览已中断"):
        run.find_site(13, 13, [])
    run.grid.assert_not_called()


def test_top_edge_is_probed_inward_but_must_confirm_the_same_tile():
    run = preview_fixture()
    run.preview_grid = Grid((614, 342), (52.664, -.065), (.059, 52.423))
    site = layout_points(run.preview_grid, 13, 13)
    assert site[0] == (245, 28) and site[12] == (877, 27)
    run.rt.capture.side_effect = lambda: preview_frame((874, 31))
    assert run.preview_tile(site[12]) == TilePreview((874, 31))
    run.rt.move.assert_called_once_with(877, 50)
    run.rt.capture.side_effect = lambda: preview_frame((874, 83))
    assert run.preview_tile(site[12]) is None


def test_full_layout_fits_below_name_and_right_of_shortcuts():
    # Measured drag view. The last row needs an inward pointer near the bottom edge.
    run = preview_fixture()
    run.locate_grid.return_value = Grid((642, 369), (53.96, -1.37), (-.30, 50.62))
    corners = [(212, 76), (860, 60), (856, 667), (209, 684)]
    run.rt.capture.side_effect = [preview_frame(point) for point in corners]
    site = run.find_site(13, 13, [])
    assert len(set(site)) == 169
    assert [site[i] for i in corner_indices(13, 13)] == corners
    assert [c.args for c in run.rt.move.call_args_list[-4:]] == [*corners[:3], (209, 670)]
    run.rt.drag_with_preview.assert_called_once()


@pytest.mark.parametrize("point", [(205, 44), (90, 79), (90, 108), (917, 45), (996, 45)])
def test_drag_never_moves_onto_name_shortcuts_or_load_meter(point):
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    assert run.preview_tile(point) is None
    run.rt.move.assert_not_called()
    run.rt.capture.assert_not_called()


def test_drag_can_use_space_below_load_meter():
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    assert run.preview_tile((930, 76)) == TilePreview((930, 76))


@pytest.mark.parametrize(("rows", "cols", "start", "end"), [
    (9, 9, (456, 154), (854, 552)),
    (10, 9, (456, 154), (854, 602)),
    (9, 10, (406, 154), (854, 552)),
    (13, 13, (256, 54), (853, 652)),  # Shift left of the persistent load indicator.
])
def test_only_four_corners_are_previewed_in_one_drag(rows, cols, start, end):
    run = preview_fixture()
    run.preview_tile = Mock(wraps=run.preview_tile)
    site = run.find_site(rows, cols, [])
    run.locate_grid.assert_called_once_with()
    run.vision.button.assert_not_called()
    assert site[0] == start and site[-1] == end
    assert len(set(site)) == rows*cols
    assert [c.args[0] for c in run.preview_tile.call_args_list] == [
        start, site[cols-1], end, site[-cols],
    ]
    run.rt.drag_with_preview.assert_called_once()
    assert run.rt.drag_with_preview.call_args.kwargs == {
        "cancel_key": "stow_tool", "confirm_cancel": run.confirm_cancel,
    }
    assert run.vision.stacks.call_count == 2
    assert run.placed == 0
    run.rt.swipe.assert_not_called()


@pytest.mark.parametrize(("rows", "cols", "corners"), [
    (9, 9, [0, 8, 80, 72]), (3, 4, [0, 3, 11, 8]), (1, 4, [0, 3]),
    (4, 1, [0, 3]), (1, 1, [0]), (10, 9, [0, 8, 89, 81]),
])
def test_only_distinct_corners_are_checked(rows, cols, corners):
    run = preview_fixture()
    run.preview_tile = Mock(side_effect=TilePreview)
    site = run.find_site(rows, cols, [])
    run.locate_grid.assert_called_once_with()
    assert corner_indices(rows, cols) == corners
    assert [c.args[0] for c in run.preview_tile.call_args_list] == [site[i] for i in corners]


def test_user_marked_obstacle_is_never_probed_or_planted():
    run = preview_fixture()
    run.preview_tile = Mock(side_effect=TilePreview)
    obstacles = [True, False, False, False, True, False, False, False, False]
    site = run.find_site(3, 3, obstacles)
    assert [c.args[0] for c in run.preview_tile.call_args_list] == [site[2], site[8], site[6]]
    params = dict(rows=3, cols=3, obstacles=obstacles, cells=["白百合"]*9)
    targets = parse_targets(params, ["白百合"])
    assert len(targets) == 7 and all(not obstacles[t.row*3+t.col] for t in targets)


def zoomed_preview(center, width=40, height=40):
    frame = np.full((720, 1280, 3), (48, 151, 71), np.uint8)
    x, y = center
    cv2.rectangle(frame, (x-width//2, y-height//2), (x+width//2, y+height//2), (50, 218, 109), -1)
    return frame


def test_clipped_corners_cannot_move_a_narrow_layout_onto_the_next_row():
    run = preview_fixture()
    run.drag_top, run.drag_bottom = 67, 653
    grid = Grid((646, 345), (41.4, 0.), (0., 40.8), .0055)
    run.locate_grid.return_value = grid
    # Clipping changes the apparent width of this 3-column layout from
    # 80/86 to 86/76 px. The ground still recedes towards the top.
    run.rt.capture.side_effect = [
        zoomed_preview((603, 70), 34, 38), zoomed_preview((689, 70), 34, 38),
        zoomed_preview((684, 642), 34, 44), zoomed_preview((608, 642), 34, 44),
    ]
    site = run.find_site(15, 3, [])
    middle = site[7*3+1]
    assert middle == grid.center
    assert all(action.same_tile(grid.point(i % 3 - 1, i // 3 - 7), p, grid)
               for i, p in enumerate(site))
    # A green preview on row 9 must never release the flower intended for row 8.
    run.rt.capture.side_effect = lambda: zoomed_preview(grid.point(0, 1))
    assert run.preview_tile(middle) is None
    run.rt.capture.side_effect = lambda: zoomed_preview(grid.center)
    assert run.preview_tile(middle) == TilePreview(grid.center)


@pytest.mark.parametrize("missing", [(0,), (0, 14, 210, 224)])
def test_masked_corners_keep_the_projected_middle_rows(missing):
    run = preview_fixture()
    run.drag_top, run.drag_bottom = 67, 653
    grid = Grid((636, 351), (41.35, 0.), (0., 40.), .00725)
    run.locate_grid.return_value = grid
    points = layout_points(grid, 15, 15, 67, 653)
    run.rt.capture.side_effect = [
        zoomed_preview(points[i]) for i in corner_indices(15, 15) if i not in missing
    ]
    site = run.find_site(15, 15, [i in missing for i in range(225)])
    assert run.rt.capture.call_count == 4 - len(missing)
    for row in range(5, 10):
        center = grid.point(0, row-7)
        run.rt.capture.side_effect = [zoomed_preview(center)] * 2
        assert run.preview_tile(site[row*15+7]) == TilePreview(center)


def test_calibrated_corner_can_still_be_planted_below_load_meter():
    run = preview_fixture()
    run.drag_top, run.drag_bottom = 67, 653
    grid = Grid((646, 345), (41.4, 0.), (0., 40.8), .0055)
    run.locate_grid.return_value = grid
    # The right corner projects to y=70. The real preview sits one pixel higher.
    points = layout_points(grid, 15, 15, 67, 653)
    assert points[14] == (925, 70)
    run.rt.capture.side_effect = [
        zoomed_preview((points[i][0], points[i][1]-1)) for i in corner_indices(15, 15)
    ]
    site = run.find_site(15, 15, [])
    assert site[14] == (925, 69)
    run.rt.capture.side_effect = lambda: zoomed_preview(site[14])
    run.find_stack = Mock(return_value=stack(7))
    run.vision.stacks.return_value = [stack(6)]
    assert run.place(Target("白百合", 14, 0), site[14])
    run.rt.move.assert_called_with(925, 71)
    assert run.occupied == (925, 71)


def test_unreachable_calibrated_target_stops_before_first_plant(monkeypatch):
    run = layout_with_inventory(monkeypatch, [[stack(3)]])
    run.find_site.return_value = [(640, 360), (690, 360), (996, 45)]
    with pytest.raises(PlacementError, match="第 1 行第 3 列.*尚未摆放"):
        run.run(dict(mode="place", rows=1, cols=3, cells=["白百合", None, "白百合"]))
    run.place.assert_not_called()


def test_calibration_check_ignores_empty_and_obstructed_cells(monkeypatch):
    run = layout_with_inventory(monkeypatch, [[stack(3)]])
    run.find_site.return_value = [(640, 360), (996, 45), (996, 45), None]
    run.run(dict(mode="place", rows=1, cols=4, cells=["白百合", None, "白百合", "白百合"],
                 obstacles=[False, False, True, False]))
    run.place.assert_called_once_with(Target("白百合", 0, 0), (640, 360))
    assert run.skipped == [Target("白百合", 3, 0)]


def test_actual_corner_positions_correct_accumulated_pitch_error():
    points = [(400+50*c, 38+50*r) for r in range(3) for c in range(3)]
    measured = {0: (400, 38), 2: (500, 36), 8: (504, 140), 6: (400, 142)}
    calibrated = align_to_corners(points, 3, 3, measured)
    assert calibrated[4] == (451, 89)
    assert all(calibrated[i] == p for i, p in measured.items())


def test_1080p_corner_calibration_preserves_center_under_perspective():
    # 15 x 13, zoomed out. Linear interpolation puts the middle row 11 px too low.
    grid = Grid((646, 345), (41.4, 0.), (0., 40.8), .0055)
    points = layout_points(grid, 15, 13, 67, 653)
    measured = {0: (406, 70), 12: (885, 70), 194: (905, 641), 182: (386, 641)}
    calibrated = align_to_corners(points, 15, 13, measured)
    assert calibrated[7*13+6] == pytest.approx((646, 345), abs=2)
    assert len(set(calibrated)) == 15*13
    assert all(calibrated[i] == p for i, p in measured.items())


@pytest.mark.parametrize("point, pointer, local", [
    ((397, 59), (397, 67), (405, 70)),
    ((895, 630), (895, 629), (904, 641)),
])
def test_1080p_corner_drift_needs_two_consistent_local_readings(point, pointer, local):
    run = preview_fixture()
    run.drag_top = 67
    run.preview_grid = Grid((646, 345), (41.4, 0.), (0., 40.8))
    run.held_frame = Mock(return_value=(None, pointer))
    run.grid = Mock(return_value=Grid(local, (40., 0.), (0., 38.)))
    assert run.measure_covered_corner(point) == local
    assert run.held_frame.call_count == 2
    run.grid.return_value = Grid((point[0]+21, point[1]), (40., 0.), (0., 38.))
    assert run.measure_covered_corner(point) is None
    run.rt.drag_with_preview.assert_not_called()


def test_failed_corner_stops_without_trying_another_area():
    run = preview_fixture()
    site = layout_points(CENTER_GRID, 10, 9)
    blank = np.zeros((720, 1280, 3), np.uint8)
    run.rt.capture.side_effect = lambda: (
        preview_frame(site[0]) if run.rt.cursor_position() == site[0] else blank
    )
    run.preview_tile = Mock(wraps=run.preview_tile)
    with pytest.raises(PlacementError, match="第 1 行第 9 列.*尚未摆放"):
        run.find_site(10, 9, [])
    assert run.preview_tile.call_count == 2
    run.rt.drag_with_preview.assert_called_once()
    assert not run.placed


def corner_grid_only(point):
    x, y = point
    return cv2.warpAffine(lattice(50, 0, 1.), np.float64([[1, 0, x-640], [0, 1, y-360]]), (1280, 720))


@pytest.mark.parametrize(("rows", "cols", "index"), [
    (13, 13, 168), (13, 13, 156), (7, 8, 0), (7, 8, 7), (7, 8, 55), (7, 8, 48),
])
def test_any_corner_can_use_two_local_grids_only_for_alignment(rows, cols, index):
    run = preview_fixture()
    if rows == 7:
        run.drag_top = action.drag_top_limit(1080)
    points = layout_points(CENTER_GRID, rows, cols, run.drag_top)
    x, y = points[index]
    measured = (x+3, y+2)
    faint = corner_grid_only(measured)
    run.rt.capture.side_effect = lambda: (
        faint if run.rt.cursor_position() == (x, y) else preview_frame(run.rt.cursor_position())
    )
    aligned = run.find_site(rows, cols, [])
    assert aligned[index] == measured and len(set(aligned)) == rows * cols
    assert [m.args for m in run.rt.move.call_args_list[-4:]] == [points[i] for i in corner_indices(rows, cols)]
    run.rt.drag_with_preview.assert_called_once()
    assert not run.placed

    # A stable grid alone still cannot release the flower during actual placement.
    run.rt.capture.side_effect = lambda: faint
    run.find_stack = Mock(return_value=stack(7))
    decisions = []

    def drag(start, confirm, **kwargs):
        decisions.append(confirm())
        return decisions[-1]

    run.rt.drag_with_preview.side_effect = drag
    with pytest.raises(PlacementError, match="无法确认红框或绿框"):
        run.place(Target("白百合", index % cols, index // cols), measured)
    assert decisions == [False] and run.placed == 0


@pytest.mark.parametrize("blocked", [False, True])
def test_bottom_corner_uses_late_color_before_any_grid_fallback(blocked):
    run = preview_fixture()
    points = layout_points(CENTER_GRID, 13, 13)
    br = points[-1]
    faint = corner_grid_only(br)
    late = blocked_frame(br) if blocked else preview_frame(br)
    run.rt.capture.side_effect = [
        preview_frame(points[0]), preview_frame(points[12]), faint, faint, late, preview_frame(points[156]),
    ]
    run.measure_covered_corner = Mock()
    aligned = run.find_site(13, 13, [])
    assert aligned[-1] == (None if blocked else br)
    run.measure_covered_corner.assert_not_called()
    run.rt.drag_with_preview.assert_called_once()


@pytest.mark.parametrize("second", [
    None,  # Missing grid.
    Grid((803, 652), (50., 0.), (0., 50.)),  # Adjacent column.
    Grid((857, 652), (50., 0.), (0., 50.)),  # Unstable center.
    Grid((853, 652), (62., 0.), (0., 62.)),  # Wrong pitch.
])
def test_grid_fallback_rejects_unconfirmed_bottom_right(second):
    run = preview_fixture()
    points = layout_points(CENTER_GRID, 13, 13)
    x, y = points[-1]
    local = Grid((x, y), (50., 0.), (0., 50.))
    run.preview_tile = Mock(side_effect=[TilePreview(points[0]), TilePreview(points[12]), None])
    run.held_frame = Mock(return_value=(None, (x, y)))
    run.grid = Mock(side_effect=[local, second])
    with pytest.raises(PlacementError, match="第 13 行第 13 列.*尚未摆放"):
        run.find_site(13, 13, [])
    assert run.held_frame.call_count == 2 and not run.placed
    run.rt.drag_with_preview.assert_called_once()


def test_bottom_corner_out_of_reach_does_not_move_closer_to_scroll_zone():
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    run.grid = Mock(return_value=Grid((875, 692), (50., 0.), (0., 50.)))
    run.rt.cursor_position.side_effect = lambda: (875, 670)
    assert run.measure_covered_corner((875, 685)) is None
    run.rt.move.assert_not_called()


def test_unreadable_interior_tile_still_stops_the_layout(monkeypatch):
    run = preview_fixture()
    monkeypatch.setattr(action, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(action, "vision_for", lambda *_: run.vision)
    run.vision.names = ["白百合"]
    run.prepare_camera = Mock()
    run.open_flowers = Mock()
    run.read_inventory = Mock()
    run.find_stack = Mock(side_effect=[stack(7), stack(6)])
    grid = Grid((640, 360), (50., 0.), (0., 50.))
    run.locate_grid.return_value = grid
    site = layout_points(grid, 3, 3)
    before = drop_frames()[0]
    after = before.copy()
    after[303:317, 583:597] = (45, 160, 112)
    run.rt.capture.side_effect = [before, after]
    run.park.side_effect = [before, before, before, after, after, after]
    run.vision.stacks.side_effect = [[stack(7)], [stack(7)], [stack(6)], [stack(6)]]
    run.preview_tile = Mock(side_effect=lambda p: None if p == site[4] else TilePreview(p))
    commits = []

    def drag(start, confirm, *, cancel_key, confirm_cancel):
        assert cancel_key == "stow_tool"
        commits.append(confirm())
        return commits[-1]

    run.rt.drag_with_preview.side_effect = drag
    cells = ["白百合" if i in (0, 4, 8) else None for i in range(9)]
    with pytest.raises(PlacementError, match="第 2 行第 2 列.*无法确认.*白百合"):
        run.run(dict(mode="place", rows=3, cols=3, cells=cells))
    assert commits == [False, True, False]
    assert [c.args[0] for c in run.preview_tile.call_args_list] == [
        site[0], site[2], site[8], site[6], site[0], site[4],
    ]
    assert run.placed == 1
    assert run.find_stack.call_count == 2
    run.rt.swipe.assert_not_called()


def test_blocked_corner_and_consecutive_obstacles_skip_only_those_targets(monkeypatch):
    run = preview_fixture()
    monkeypatch.setattr(action, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(action, "vision_for", lambda *_: run.vision)
    run.vision.names = ["白百合"]
    run.prepare_camera = Mock()
    run.open_flowers = Mock()
    run.read_inventory = Mock()
    grid = Grid((640, 360), (50., 0.), (0., 50.))
    run.locate_grid.return_value = grid
    site = layout_points(grid, 3, 3)
    board = drop_frames()[0]
    count = 7
    decisions = []
    visited = []

    def preview(point):
        visited.append(site.index(point))
        frame = blocked_frame(point) if visited[-1] in (0, 3, 4) else preview_frame(point)
        run.rt.capture.side_effect = lambda: frame
        return FlowerPlacement.preview_tile(run, point)

    def drag(start, confirm, *, cancel_key, confirm_cancel):
        nonlocal count
        assert cancel_key == "stow_tool"
        commit = confirm()
        decisions.append(commit)
        if commit:
            count -= 1
            x, y = site[visited[-1]]
            board[y-7:y+7, x-7:x+7] = (45, 160, 112)
        run.rt.capture.side_effect = lambda: board.copy()
        return commit

    run.park.side_effect = lambda **kwargs: board.copy()
    run.vision.stacks.side_effect = lambda frame: [stack(count)]
    run.find_stack = Mock(side_effect=lambda *_: stack(count))
    run.preview_tile = Mock(side_effect=preview)
    run.rt.capture.side_effect = lambda: board.copy()
    run.rt.drag_with_preview.side_effect = drag
    cells = ["白百合" if i in (0, 2, 3, 4, 8) else None for i in range(9)]
    run.run(dict(mode="place", rows=3, cols=3, cells=cells))
    assert visited == [0, 2, 8, 6, 2, 3, 4, 8]
    assert decisions == [False, True, False, False, True]
    assert run.placed == 2 and count == 5
    assert [(t.row, t.col) for t in run.skipped] == [(0, 0), (1, 0), (1, 1)]
    message = run.rt.log.call_args.args[0]
    assert "完成，已摆放 2 株，跳过 3 个障碍格" in message
    assert all(t.label in message for t in run.skipped)
    run.rt.swipe.assert_not_called()


def test_red_tile_with_failed_recall_is_not_counted_as_skipped():
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    run.find_stack = Mock(return_value=stack(7))
    run.vision.stacks.return_value = [stack(6)]
    run.rt.capture.side_effect = lambda: blocked_frame(CENTER_GRID.center)
    with pytest.raises(PlacementError, match="收回"):
        run.place(Target("白百合", 0, 0), CENTER_GRID.center)
    assert not run.placed and not run.skipped


def test_all_corners_blocked_keeps_inner_targets_and_never_retries_corners():
    run = preview_fixture()
    run.preview_tile = Mock(side_effect=lambda p: TilePreview(p, blocked=True))
    site = run.find_site(3, 3, [])
    assert [i for i, p in enumerate(site) if p is None] == [0, 2, 6, 8]
    assert site[4] == CENTER_GRID.center
    assert run.preview_tile.call_count == 4
    run.rt.drag_with_preview.assert_called_once()


def test_missing_space_or_failed_recall_never_starts_placement():
    run = preview_fixture()
    run.rt.capture.side_effect = lambda: np.zeros((720, 1280, 3), np.uint8)
    with pytest.raises(PlacementError, match="尚未摆放"):
        run.find_site(10, 10, [])
    run.rt.drag_with_preview.assert_called_once()
    run.rt.swipe.assert_not_called()
    run = preview_fixture()
    run.preview_tile = Mock()
    with pytest.raises(PlacementError, match="拖花后.*尚未摆放"):
        run.find_site(15, 13, [])
    run.rt.drag_with_preview.assert_called_once()
    run.preview_tile.assert_not_called()
    assert run.vision.stacks.call_count == 2
    run.vision.stacks.side_effect = [[stack(7)], [stack(6)]]
    run.preview_tile = Mock(side_effect=TilePreview)
    with pytest.raises(PlacementError, match="收回"):
        run.find_site(13, 13, [])
    assert run.placed == 0


@pytest.mark.parametrize(("green", "count", "ok"), [(True, 6, True), (True, 7, False), (False, 6, False)])
def test_covered_tile_needs_both_live_preview_and_count_decrease(green, count, ok):
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    run.find_stack = Mock(return_value=stack(7))
    run.vision.stacks.return_value = [stack(count)]
    pos = layout_points(CENTER_GRID, 13, 13)[-1]
    if not green:
        run.rt.capture.side_effect = lambda: preview_frame(pos, color=(40, 55, 235))
    target = Target("白百合", 12, 12)
    if ok:
        run.place(target, pos)
        assert run.placed == 1
    else:
        with pytest.raises(PlacementError, match="未重试" if green else "未确认预览花卉已收回"):
            run.place(target, pos)
        assert run.placed == 0
    run.rt.drag_with_preview.assert_called_once()


@pytest.mark.parametrize("states", [
    [True], [False, True], [False, False, True], [False, False, False, True], [False]*4,
])
def test_confirm_recall_before_releasing_left_button(states):
    run = preview_fixture()
    rt = run.rt
    rt.cursor_position.side_effect = None
    rt.cursor_position.return_value = (630, 650)
    rt.game_keys.get.return_value.code = 82
    events = []
    rt.controller.post_click_key.side_effect = lambda key: events.append(key) or Mock()
    rt._foreground_input.return_value.release_mouse.side_effect = lambda _: events.append("up")
    rt.hold_key.side_effect = lambda key, seconds: events.append(key)
    frames = iter(states)
    run.vision.flowers_open.side_effect = lambda _: events.append("check") or next(frames)

    def recall():
        return Runtime.drag_with_preview(rt, (630, 650), lambda: False,
                                         cancel_key="stow_tool", confirm_cancel=run.confirm_cancel)

    if states[-1]:
        assert not recall()
    else:
        with pytest.raises(PlacementError, match="可能已落位"):
            recall()
    retry = ["check"] + ["stow_tool", "check"] * (len(states)-2) if len(states) > 1 else []
    assert events == [82, "check", *retry, "up"]
    if len(states) > 1:
        rt.move.assert_called_with(*SCREEN_CENTER)


def test_missed_recall_returns_to_a_confirmed_red_tile_before_retrying():
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    red = CENTER_GRID.point(-2, -1)
    run.rt.capture.side_effect = [blocked_frame(red), preview_frame(CENTER_GRID.center)]
    assert run.preview_tile(red) == TilePreview(red, True)
    assert run.preview_tile(CENTER_GRID.center) == TilePreview(CENTER_GRID.center)
    run.rt.capture.side_effect = None
    run.vision.flowers_open.side_effect = [False, False, True]
    run.rt.hold_key.side_effect = lambda *_: run.rt.move.assert_called_with(*red)
    run.confirm_cancel()
    run.rt.hold_key.assert_called_once_with("stow_tool", .16)


@pytest.mark.parametrize("error", [PlacementError, NavigationError, RuntimeError, TaskStopped])
def test_placement_action_reports_failures_with_progress_but_propagates_stop(monkeypatch, error):
    rt = Mock(stopped=False)
    monkeypatch.setattr(action, "Runtime", lambda context: rt)

    def fail(placement, params):
        placement.placed = 1
        raise error("无法继续。")

    monkeypatch.setattr(FlowerPlacement, "run", fail)
    run = unwrap(action.FlowerPlacementAction.run)
    argv = SimpleNamespace(custom_action_param="{}")
    if error is TaskStopped:
        with pytest.raises(TaskStopped):
            run(None, None, argv)
        rt.log.assert_not_called()
    else:
        assert run(None, None, argv) is False
        rt.log.assert_called_once_with("【自动摆阵】已停止。无法继续。 已摆放 1 株。")


def test_swipe_without_end_hold_preserves_contact():
    controller = Mock()
    assert swipe_controller(controller, (20, 60), (30, 120), contact=1)
    controller.post_swipe.assert_called_once_with(20, 60, 30, 120, 160, contact=1)


@pytest.mark.parametrize("result", ["drop", "recall", "stop"])
def test_drag_recall_precedes_mouse_release_even_on_stop(result):
    rt = Mock(stopped=False)
    rt.game_keys.get.return_value.code = 82
    rt.cursor_position.return_value = (630, 650)
    events = []
    adapter = rt._foreground_input.return_value

    def press(button, *, verify_position):
        verify_position()
        events.append("down")

    adapter.mouse_down.side_effect = press
    adapter.release_mouse.side_effect = lambda _: events.append("up")
    rt.controller.post_click_key.side_effect = lambda key: events.append(key) or Mock()

    def inspect():
        events.append("preview")
        if result == "stop":
            rt.stopped = True
            raise TaskStopped("stop")
        return result == "drop"

    if result == "stop":
        with pytest.raises(TaskStopped):
            Runtime.drag_with_preview(rt, (630, 650), inspect, cancel_key="stow_tool")
    else:
        assert Runtime.drag_with_preview(rt, (630, 650), inspect, cancel_key="stow_tool") == (result == "drop")
    assert events == (["down", "preview", "up"] if result == "drop" else ["down", "preview", 82, "up"])


@pytest.mark.parametrize("pointer", [None, (620, 650)])
def test_drag_checks_pointer_after_regaining_focus_before_pressing(pointer, monkeypatch):
    rt = Mock(stopped=False)
    rt.cursor_position.return_value = (630, 650)
    adapter = rt._foreground_input.return_value
    adapter.buttons = set()
    adapter.check.side_effect = lambda: setattr(rt.cursor_position, "return_value", pointer)
    adapter.mouse_down.side_effect = Win32ForegroundInput.mouse_down.__get__(adapter)
    send = Mock()
    monkeypatch.setattr("maapetit.agent.navigation.controller.send_mouse", send)
    with pytest.raises(RuntimeError, match="起点"):
        Runtime.drag_with_preview(rt, (630, 650), Mock(), cancel_key="stow_tool")
    adapter.check.assert_called_once()
    assert not adapter.buttons
    send.assert_not_called()


@pytest.mark.parametrize("center", [(408, 38), (53, 341), (1232, 315), (408, 683)])
def test_inward_pointer_keeps_the_original_preview_center(center):
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    run.rt.capture.side_effect = lambda: preview_frame(center)
    assert run.preview_tile(center) == TilePreview(center)
    cursor = drag_point(center)
    assert cursor != center
    run.rt.move.assert_called_once_with(*cursor)
    assert 60 <= cursor[0] <= 1220 and 50 <= cursor[1] <= 670


def test_too_little_room_to_move_inward_never_probes_an_adjacent_square():
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    assert run.preview_tile((640, 25)) is None
    run.rt.move.assert_not_called()
    run.rt.capture.assert_not_called()


def test_small_layout_drag_stays_inside_both_card_and_target():
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    before, after = drop_frames()
    after[31:45, 400:414] = (45, 160, 112)
    run.park = Mock(side_effect=[before, after])
    run.find_stack = Mock(return_value=Stack("白百合", True, 7, (1240, 650)))
    run.vision.stacks.return_value = [stack(6)]
    run.rt.capture.side_effect = lambda: preview_frame((407, 38))
    run.place(Target("白百合", 0, 0), (407, 38))
    assert run.rt.drag_with_preview.call_args.args[0] == (1220, 650)
    run.rt.move.assert_called_with(407, 50)
    assert run.placed == 1


@pytest.mark.parametrize("color", [(16, 150, 82), (41, 221, 190), (31, 192, 110), (19, 108, 49)])
def test_green_preview_on_shaded_and_yellow_ground(color):
    point = (509, 645)
    frame = preview_frame(point, color=color)
    cv2.rectangle(frame, (487, 623), (531, 667), color, -1)
    assert preview_center(frame, (505, 636), CENTER_GRID) == point


def test_full_cell_pan_cancels_despite_matching_green_box():
    run = preview_fixture()
    run.preview_grid = CENTER_GRID
    point = (560, 337)
    ground = np.random.default_rng(42).integers(40, 120, (720, 1280, 3), dtype=np.uint8)
    run.map_frame = ground
    shifted = np.roll(ground, 50, axis=1)
    cv2.rectangle(shifted, (536, 313), (584, 361), (50, 218, 109), 2)
    assert preview_center(shifted, point, CENTER_GRID) == point
    assert camera_moved(ground, shifted)
    run.rt.capture.side_effect = lambda: shifted
    with pytest.raises(PlacementError, match="镜头移动"):
        run.preview_tile(point)
    stationary = ground.copy()
    stationary[270:400, 500:630] = shifted[270:400, 500:630]
    stationary[500:] = 0
    assert not camera_moved(ground, stationary)
