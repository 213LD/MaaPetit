"""Fill empty map squares from a snapshot of the workbench layout."""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, replace
from math import ceil, dist, remainder
import sys

from maa.custom_action import CustomAction

from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.file_io import write_json
from maapetit.agent.flower_vision import (
    BOTTOM_SHADE_Y, HEADER_BOTTOM, Grid, Point, Stack, camera_moved, drop_visible, grid_near,
    over_load_meter, preview_center, vision_for,
)
from maapetit.agent.game_view import REFERENCE_VIEWPORT, DisplayProfile, GameViewport
from maapetit.agent.navigation.models import NavigationError
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import TaskStopped
from maapetit.paths import app_root


class PlacementError(Exception):
    """A visual check failed. Leave the construction screen to the player."""


@dataclass(frozen=True)
class TilePreview:
    center: Point
    blocked: bool = False


@dataclass(frozen=True)
class Target:
    name: str
    col: int
    row: int

    @property
    def label(self):
        return f"第 {self.row+1} 行第 {self.col+1} 列"


def inventory_counts(stacks, required: Counter[str] | None = None):
    """Overlapping pages repeat cards. A bud and a flowering plant are distinct stacks."""
    seen = {}
    uncertain = set()
    for stack in stacks:
        if required is not None and stack.name not in required:
            continue
        key = stack.name, stack.bud
        if not stack.count:
            uncertain.add(key)
        elif key in seen and seen[key] != stack.count:
            raise PlacementError(f"{stack.name}的两次库存读数不一致，请重新检测。")
        else:
            seen[key] = stack.count
    incomplete = {key[0] for key in uncertain if key not in seen}
    totals = Counter()
    for (name, _), count in seen.items():
        if name not in incomplete:
            totals[name] += count
    if required is not None:
        problems = []
        for name, need in required.items():
            have = totals[name]
            if name in incomplete:
                problems.append(f"{name}需 {need} 株，库存数量未读清")
            elif have < need:
                problems.append(f"{name}需 {need} 株，识别到 {have} 株，缺 {need-have} 株")
        if problems:
            raise PlacementError("库存核对未通过，整阵未摆放。" + "；".join(problems) + "。")
    return dict(totals)


def parse_targets(params, names) -> list[Target]:
    rows, cols, cells = (params.get(k) for k in ("rows", "cols", "cells"))
    if (type(rows) is not int or type(cols) is not int or min(rows, cols) < 1
            or not isinstance(cells, list) or len(cells) != rows * cols
            or any(c is not None and (not isinstance(c, str) or c not in names) for c in cells)):
        raise PlacementError("排阵数据或花色无效，请重新计算。")
    obstacles = params.get("obstacles", [])
    if not isinstance(obstacles, list) or (obstacles and len(obstacles) != len(cells)):
        raise PlacementError("地形数据与阵型尺寸不一致，请重新计算。")
    targets = [Target(c, i % cols, i // cols) for i, c in enumerate(cells)
               if isinstance(c, str) and not (obstacles and obstacles[i])]
    if not targets:
        raise PlacementError("当前阵型没有需要摆放的花。")
    return targets


MAX_PLACEMENT_SIDE = 15
DRAG_TOP = 50
DRAG_BOTTOM = 670
SCREEN_CENTER = (640, 360)  # The inventory and toolbar disappear while dragging.
MAP_CENTER = (640, 256)  # Between the construction toolbar and inventory, in 1280×720.


def drag_margin(client_height: int, viewport: GameViewport = REFERENCE_VIEWPORT) -> int:
    # At 1080p the old 50 px margin only clears 75 client pixels. Both edges pan.
    height = round(client_height * viewport.height / viewport.frame_size[1])
    return max(DRAG_TOP, ceil(100 * 720 / (height or 1080)))


def drag_top_limit(client_height: int, viewport: GameViewport = REFERENCE_VIEWPORT) -> int:
    # At native 16:10, wide layouts can span the load meter. Pass below it
    # within the same tile. A letterboxed viewport still has 16:9 geometry.
    top = HEADER_BOTTOM if viewport.detected_profile == DisplayProfile.FULLSCREEN else DRAG_TOP
    return max(top, drag_margin(client_height, viewport))


def drag_point(point: Point, drag_top: int = DRAG_TOP, drag_bottom: int = DRAG_BOTTOM) -> Point:
    """Keep a held flower away from the camera scroll zones in 1280×720."""
    x, y = point
    y = max(drag_top, min(drag_bottom, y))
    # Move inward past either label only if reachable() confirms the same tile.
    if over_load_meter((x, y-1)):
        # Choose the nearer edge. At 1080p y=70 can round back into the meter.
        if HEADER_BOTTOM + 1 - y <= x - 895:
            y = HEADER_BOTTOM + 1
        else:
            x = 895
    elif y < HEADER_BOTTOM and 240 <= x < 248:
        x = 248  # Allow 5 px of grid fit error at the name boundary (245).
    return max(60, min(1220, x)), y


def same_tile(center: Point, point: Point, grid: Grid) -> bool:
    # Leave room for cursor rounding and slight perspective at the map edges.
    return (abs(center[0]-point[0]) <= .38*grid.right[0]
            and abs(center[1]-point[1]) <= .38*grid.down[1])


def reachable(center: Point, pointer: Point, grid: Grid) -> bool:
    # In the 1280×720 drag view, only the E/R hints extend below the item name.
    x, y = pointer
    name = x < 245 and y < HEADER_BOTTOM
    shortcuts = x < 120 and y < 130
    if name or shortcuts or over_load_meter(pointer):
        return False
    return same_tile(center, pointer, grid)


def can_preview(point: Point, grid: Grid, drag_top: int = DRAG_TOP, drag_bottom: int = DRAG_BOTTOM) -> bool:
    cursor = drag_point(point, drag_top, drag_bottom)
    # The central pitch can overestimate the distance to the top row. With
    # extra clearance on smaller windows, reserve the full tolerance for
    # pointer rounding and nudge before dragging instead of probing farther.
    x, y = point
    if drag_top == DRAG_TOP and cursor[1] == drag_top and y < drag_top and drag_top-y <= .44*grid.down[1]:
        return reachable((x, drag_top), cursor, grid)
    return reachable(point, cursor, grid)


def clear_of_controls(point: Point, pitch: float) -> bool:
    x, y = point
    top = max(24, round(pitch * .45)) if 390 <= x <= 875 else 110
    return 45 <= x <= 1160 and top <= y <= 488


def layout_points(grid: Grid, rows: int, cols: int, drag_top: int = DRAG_TOP, drag_bottom: int = DRAG_BOTTOM) -> list[Point]:
    """Fit the layout as close as possible to the center of the drag view."""
    pitch = grid.pitch
    radius = ceil(1280 / min(pitch, grid.down[1]))
    margin = round(grid.down[1] * .5)
    visible: dict[Point, Point] = {}
    for row in range(-radius, radius + 1):
        for col in range(-radius, radius + 1):
            x, y = grid.point(col, row)
            if not can_preview((x, y), grid, drag_top, drag_bottom):
                continue
            if margin <= y < 720-margin:
                visible[col, row] = (x, y)

    def distance_to_center(origin):
        x, y = visible[origin]
        u, v = grid.point(origin[0] + cols - 1, origin[1] + rows - 1)
        return dist(((x + u) / 2, (y + v) / 2), SCREEN_CENTER)

    if rows * cols > len(visible):
        return []
    fallback = []
    for left, top in sorted(visible, key=distance_to_center):
        if (left + cols - 1, top + rows - 1) not in visible:
            continue
        keys = [(left + c, top + r) for r in range(rows) for c in range(cols)]
        if all(k in visible for k in keys):
            points = [visible[k] for k in keys]
            if drag_top >= HEADER_BOTTOM or not any(over_load_meter(p) for p in points):
                return points
            if not fallback:
                fallback = points
    return fallback


def corner_indices(rows: int, cols: int) -> list[int]:
    # Clockwise, counting coincident corners of a single row/column only once.
    return list(dict.fromkeys((0, cols-1, rows*cols-1, (rows-1)*cols)))


def align_to_corners(points: list[Point], rows: int, cols: int, measured: dict[int, Point]) -> list[Point]:
    """Keep the projected lattice and interpolate only the measured corner offsets."""
    def offset(i: int) -> Point:
        x, y = points[i]
        u, v = measured.get(i, points[i])
        return u-x, v-y

    def blend(a: tuple[float, float], b: tuple[float, float], fraction: float) -> tuple[float, float]:
        return (a[0]+(b[0]-a[0])*fraction, a[1]+(b[1]-a[1])*fraction)

    # A clipped preview can reverse the apparent perspective on a narrow plot.
    # Bilinear offsets cannot amplify the corner errors. Masked corners add zero.
    tl, tr = offset(0), offset(cols-1)
    bl, br = offset((rows-1)*cols), offset(rows*cols-1)
    aligned: list[Point] = []
    for row in range(rows):
        v = row / max(1, rows-1)
        left, right = blend(tl, bl, v), blend(tr, br, v)
        for col in range(cols):
            u = col / max(1, cols-1)
            dx, dy = blend(left, right, u)
            x, y = points[row*cols+col]
            aligned.append((x+round(dx), y+round(dy)))
    return aligned


class FlowerPlacement:
    def __init__(self, rt: Runtime):
        self.rt = rt
        self.placed = 0
        self.skipped: list[Target] = []
        self.preview_grid: Grid | None = None
        self.drag_top = DRAG_TOP
        self.drag_bottom = DRAG_BOTTOM
        self.occupied: Point | None = None
        self.map_frame = None

    def log(self, message):
        self.rt.log(f"【自动摆阵】{message}")

    def capture(self):
        if self.rt.stopped:
            raise TaskStopped("已停止摆阵。")
        return self.rt.capture()

    def move(self, point, delay=.18):
        if not self.rt.move(*point):
            raise PlacementError("无法移动鼠标，请检查游戏窗口。")
        self.rt.sleep(delay)

    def click(self, point):
        if not self.rt.click(*point, post_delay=.55):
            raise PlacementError("点击失败，已停止操作。")

    def park(self, *, clear_grid=False):
        # The transparent area above the cards can still show grid lines. Hover below
        # the cards for an unobstructed comparison frame during map checks.
        self.move((640, 704) if clear_grid else (650, 580), .3)
        return self.capture()

    def grid(self, frame, cursor) -> Grid | None:
        return grid_near(frame, cursor, self.vision.sy, self.vision.sx)

    def wait_camera_icon(self, name, error):
        # The toolbar slides into view after the bottom bar. Retry recognition only.
        for attempt in range(6):
            if attempt:
                self.rt.sleep(.2)
            frame = self.capture()
            point = self.vision.button(frame, name)
            if point and (name != "brush" or self.vision.button(frame, "plant")):
                return point
        raise PlacementError(error)

    def reset_heading(self):
        self.log("正在通过画笔回正镜头。")
        brush = self.wait_camera_icon("brush", "未识别到左上角的画笔或「物品」底栏，无法回正镜头。")
        self.click(brush)
        moon = self.wait_camera_icon("moon", "未识别到月亮图标，请返回「物品」后重试。")
        self.click(moon)

    def hover_grid(self) -> Grid | None:
        for point in ((640, 320), MAP_CENTER):
            self.move(point, .25)
            if grid := self.grid(self.capture(), point):
                return grid
        return None

    def align_rows(self, grid: Grid | None, rows: int, cols: int):
        # A junction at screen center splits the spare row across both edges.
        # Key movement accelerates. Recheck between short taps, before dragging.
        for attempt in range(2):
            if not grid or layout_points(grid, rows, cols, self.drag_top, self.drag_bottom):
                return
            x, y = grid.center
            # An even number of rows centers on a grid line, an odd number on a tile.
            middle = (self.drag_top + self.drag_bottom) / 2
            phase = grid.down[1] / 2 if rows % 2 == 0 else 0
            shift = round(remainder(middle - y - phase, grid.down[1]))
            if grid.perspective:
                first = round((middle-y)/grid.down[1] - (rows-1)/2)
                edges = (grid.point(0, first)[1], grid.point(0, first+rows-1)[1])
                shift = round(middle - sum(edges)/2)
            centered = replace(grid, center=(x, y + shift))
            if not shift or not layout_points(centered, rows, cols, self.drag_top, self.drag_bottom):
                return
            self.log("正在微调镜头，让上下边缘的格子完整显示。")
            duration = .065
            if self.drag_top > DRAG_TOP:
                # Only a narrow band fits the largest layouts. Scale down a half-tile
                # tap for smaller corrections, then measure again.
                duration = max(.04, duration * abs(shift) / (grid.down[1] / 2))
            self.rt.hold_key("forward" if shift > 0 else "backward", duration)
            self.rt.sleep(.55)
            if attempt == 0:
                grid = self.hover_grid()

    def prepare_camera(self, rows: int, cols: int):
        self.log("正在检查镜头层数，请暂时松开鼠标。")
        frame = self.park()
        selector = self.vision.button(frame, "selector")
        if not selector or not self.vision.button(frame, "plant"):
            raise PlacementError("无法识别右侧层数控件，请检查控件是否被遮挡后重试。")
        if not self.vision.button(frame, "ten"):
            self.log("正在调整到 10 层。")
            self.click(selector)
            x, y = selector
            if not self.vision.selector_open(self.capture(), selector):
                raise PlacementError("没有识别到层数选单，已停止。")
            if not self.rt.swipe(x-44, y, x-44, y+410, duration_ms=590, post_delay=.65):
                raise PlacementError("调整镜头远近失败。")
            frame = self.park()
            if not self.vision.button(frame, "ten"):
                raise PlacementError("未确认已切到 10 层，请检查右侧层数后重试。")
        # The wheel zoom is independent of the level selector and persists between runs.
        self.log("正在将镜头拉到最远。")
        if not self.rt.scroll_in_place(*SCREEN_CENTER, dy=-120, steps=12):
            raise PlacementError("未能拉远镜头，请保持游戏在前台并松开鼠标后重试。")
        self.rt.sleep(.6)
        # A single drag can stop short of overhead even when the grid is visible.
        tilts = 2
        for i in range(tilts):
            self.log(f"正在将镜头调到俯视，右键下拖 {i+1}/{tilts}。")
            if not self.rt.swipe(640, 160, 640, 596, duration_ms=550, contact=1):
                raise PlacementError("未能调到俯视，请保持游戏在前台并松开鼠标后重试。")
        if rows >= 13:
            # Use the final view for row alignment. Only the held view decides placement.
            self.align_rows(self.hover_grid(), rows, cols)

    def current_menu(self):
        # Moving away clears hover tooltips. Wait for the tab transition before deciding.
        frame = self.park()
        stage = self.vision.menu_stage(frame)
        if not stage:
            self.rt.sleep(.45)
            frame = self.capture()
            stage = self.vision.menu_stage(frame)
        if not stage:
            raise PlacementError("无法确认当前步骤，请展开星球建设的「物品」底栏。")
        return stage, frame

    def return_to_items(self, frame):
        """Leave another construction category (e.g. Road) for the Items category."""
        def in_items(current):
            return bool(self.vision.button(current, "items")
                        or self.vision.button(current, "brush")
                        or self.vision.button(current, "plant"))

        if in_items(frame):
            return frame
        # Categories such as Road replace the brush and Plants tab but keep the
        # Moon back button that returns to Items. Click it before resetting heading.
        if not self.vision.button(frame, "selector"):
            return frame
        moon = self.vision.button(frame, "moon")
        if not moon:
            return frame
        self.log("当前不是「物品」分类，正在切回「物品」。")
        self.click(moon)
        for _ in range(6):
            self.rt.sleep(.2)
            frame = self.capture()
            if in_items(frame):
                return frame
        return frame

    def open_flowers(self, frame, *, reset_heading=False):
        if not self.vision.button(frame, "plant") and not self.vision.button(frame, "selector"):
            if not self.rt.ui.is_main_hud(frame):
                raise PlacementError("未识别到游戏主界面或星球建设，已停止操作。")
            self.log("已在主界面，正在进入星球建设。")
            if not self.rt.press_key("construction", post_delay=1.4):
                raise PlacementError("无法打开星球建设。")
            frame = self.capture()
        frame = self.return_to_items(frame)
        # Returning from the brush can reset the bottom tabs. Select them only
        # after returning to Items. Inventory-only scans leave the camera alone.
        if reset_heading:
            self.reset_heading()
        stage, frame = self.current_menu()
        if stage == "items":
            self.log("已在星球建设，正在打开「植物」。")
            self.click(self.vision.button(frame, "plant"))
            stage, frame = self.current_menu()
        if stage == "plants":
            self.log("已在「植物」，正在打开花卉栏。")
            self.click(self.vision.button(frame, "flower"))
            stage, frame = self.current_menu()
        if stage != "flowers":
            raise PlacementError("没有进入花卉栏，请检查游戏界面。")
        self.log("已确认花卉栏。")
        return frame

    def check_bar(self, frame):
        if not self.vision.flowers_open(frame) or not self.vision.button(frame, "plant"):
            raise PlacementError("未确认花卉栏，可能有拖放冲突。请检查游戏画面，未继续操作。")

    def check_camera(self, frame):
        if self.map_frame is not None and camera_moved(self.map_frame, frame):
            raise PlacementError("检测到镜头移动，原格位已失效。请重新定位后再摆放。")

    def held_frame(self, cursor: Point):
        frame = self.capture()
        pointer = self.rt.cursor_position()
        if not pointer or dist(pointer, cursor) > 5:
            raise PlacementError("鼠标偏离预览格，请保持游戏在前台。")
        if self.vision.flowers_open(frame):
            raise PlacementError("拖动预览已中断，请检查花卉栏。")
        self.check_camera(frame)
        return frame, pointer

    def locate_grid(self) -> Grid:
        # A junction or a tall plant can obscure the first view of the grid.
        for point in (SCREEN_CENTER, MAP_CENTER, (662, 278), (586, 308)):
            self.move(point, .3)
            frame, _ = self.held_frame(point)
            grid = self.grid(frame, point)
            if grid:
                return grid
        raise PlacementError("拖花时未识别到俯视粗网格，请检查镜头和物品栏。")

    def lift(self, source: Stack):
        # Start vertically even if the destination is on the inventory row.
        x, y = drag_point(source.center)
        self.move((x, y-24), .06)
        self.move((x, y-120), .3)

    def preview_tile(self, point: Point) -> TilePreview | None:
        assert self.preview_grid is not None
        cursor = drag_point(point, self.drag_top, self.drag_bottom)
        if not can_preview(point, self.preview_grid, self.drag_top, self.drag_bottom):
            return None
        self.move(cursor, .2)
        # Give the shaded bottom row one more frame, still holding the same flower.
        for attempt in range(3 if point[1] >= BOTTOM_SHADE_Y else 2):
            if attempt:
                self.rt.sleep(.15)
            frame, pointer = self.held_frame(cursor)
            grid = self.preview_grid
            if attempt:
                # A partly covered corner can have a different local pitch.
                grid = self.grid(frame, point) or grid
            for blocked in (True, False):
                center = preview_center(frame, point, grid, blocked=blocked)
                if center and reachable(center, pointer, self.preview_grid):
                    if blocked:
                        self.occupied = cursor
                    return TilePreview(center, blocked)
        return None

    def measure_covered_corner(self, point: Point) -> Point | None:
        """Measure position only. A grid must never authorize a drop."""
        assert self.preview_grid is not None
        cursor = drag_point(point, self.drag_top, self.drag_bottom)
        centers: list[Point] = []
        for _ in range(2):
            self.rt.sleep(.10)
            frame, pointer = self.held_frame(cursor)
            local = self.grid(frame, point)
            if local is None:
                self.log(f"角格 {point} 未识别到局部粗网格。")
                return None
            if abs(local.pitch-self.preview_grid.pitch) > .10*self.preview_grid.pitch:
                self.log(f"角格 {point} 的格距 {local.pitch:.1f} 与中央格距 {self.preview_grid.pitch:.1f} 不符。")
                return None
            if (not same_tile(local.center, point, self.preview_grid)
                    or not reachable(local.center, pointer, self.preview_grid)):
                self.log(f"角格 {point} 与局部格心 {local.center} 或鼠标 {pointer} 未对齐。")
                return None
            centers.append(local.center)
        if dist(centers[0], centers[1]) > 2:
            self.log(f"角格 {point} 测得的格心从 {centers[0]} 移至 {centers[1]}，未能确认位置。")
            return None
        return centers[-1]

    def confirm_cancel(self):
        # Keep LMB held during the inventory animation. R can be ignored near
        # the name overlay; don't keep retrying at the same active green cell.
        self.rt.sleep(.30)
        if self.vision.flowers_open(self.capture()):
            return
        self.move(self.occupied or SCREEN_CENTER, .2)
        for _ in range(2):
            if self.vision.flowers_open(self.capture()):
                return
            self.rt.hold_key("stow_tool", .16)
            self.rt.sleep(.60)
        if self.vision.flowers_open(self.capture()):
            return
        raise PlacementError("未确认拖花预览已取消，花株可能已落位，请核对地图和库存。")

    def check_recall(self, source: Stack):
        frame = self.park(clear_grid=True)
        self.check_bar(frame)
        self.check_camera(frame)
        if not any((s.name, s.bud, s.count) == (source.name, source.bud, source.count)
                   for s in self.vision.stacks(frame)):
            raise PlacementError("未确认预览花卉已收回，请核对仓库和地图。")

    def find_site(self, rows, cols, obstacles, *, preferred_names=()) -> list[Point | None]:
        base = self.park(clear_grid=True)
        self.check_bar(base)
        self.map_frame = base
        corners = [i for i in corner_indices(rows, cols) if not obstacles or not obstacles[i]]
        site: list[Point] = []
        measured: dict[int, Point] = {}
        stacks = [s for s in self.vision.stacks(base) if s.count]
        if not stacks:
            raise PlacementError("没有可用于检查四角的花卉卡片。")
        # Use a visible parent when possible. The preview is recalled without paging.
        source = min(stacks, key=lambda s: (s.name not in preferred_names, abs(s.center[0]-640)))
        self.log(f"正在用{source.name}预览 {rows}×{cols} 阵型，检查四角后收回。请松开鼠标。")
        blocked: set[int] = set()
        unreadable: int | None = None

        def inspect_corners():
            nonlocal unreadable
            self.lift(source)
            self.preview_grid = self.locate_grid()
            site.extend(layout_points(self.preview_grid, rows, cols, self.drag_top, self.drag_bottom))
            if not site:
                return False
            for i in corners:
                point = site[i]
                preview = self.preview_tile(point)
                if preview is not None:
                    measured[i] = preview.center
                    if preview.blocked:
                        blocked.add(i)
                    continue
                # Only calibration can use grid geometry. place() still checks
                # the actual flower's preview before releasing the mouse.
                center = self.measure_covered_corner(point)
                if center is None:
                    unreadable = i
                    break
                measured[i] = center
                row, col = divmod(i, cols)
                self.log(f"第 {row+1} 行第 {col+1} 列已用两帧粗网格定位，放花前仍需确认绿框。")
            return False  # Always recall the preview before planting.

        self.rt.drag_with_preview(drag_point(source.center), inspect_corners,
                                  cancel_key="stow_tool", confirm_cancel=self.confirm_cancel)
        self.check_recall(source)
        if not site:
            raise PlacementError(f"拖花后，避开屏幕边缘的区域放不下 {rows}×{cols} 阵型，请调整视角或缩小阵型。尚未摆放。")
        if unreadable is not None:
            row, col = divmod(unreadable, cols)
            raise PlacementError(f"第 {row+1} 行第 {col+1} 列无法确认角格位置。尚未摆放。")
        aligned = align_to_corners(site, rows, cols, measured)
        return [None if i in blocked else p for i, p in enumerate(aligned)]

    def _wait_for_unhighlighted_cards(self, frame):
        # A hovered card has a brighter background and disappears from normal
        # card detection even when the row and the thumb have already stopped.
        for attempt in range(4):
            if attempt:
                self.rt.sleep(.15)
                frame = self.capture()
            self.check_bar(frame)
            if not self.vision.card_boxes(frame, highlighted=True):
                return frame
        raise PlacementError("花卡仍在高亮，请将鼠标移出花卉栏后重试。")

    def _wait_for_page(self, frame, initial_progress, direction):
        """Return a settled page, or None only if the drag left the row in place."""
        left, right = initial_progress
        previous = None
        for attempt in range(4):
            if attempt:
                self.rt.sleep(.15)
                page = self.capture()
            else:
                page = self.park()
            page = self._wait_for_unhighlighted_cards(page)
            progress = self.vision.page_progress(page)
            if not progress:
                previous = None
                continue
            advance = (progress[0]-left)*direction
            shift = self.vision.card_shift(frame, page, direction, advance, right-left)
            if shift is None:
                previous = None
                continue
            if previous and abs(advance-previous[0]) <= 1 and abs(shift-previous[1]) <= 2:
                if advance > 0 and shift >= 4:
                    return page
                # Give delayed motion the full wait before sending another drag.
                if attempt == 3 and advance == 0 and abs(shift) <= 1:
                    return None
            previous = advance, shift
        raise PlacementError("花卉栏翻页后无法确认进度条和花卡位置，已停止扫描。")

    @staticmethod
    def _page_end(progress, direction):
        left, right = progress
        return left <= 39 if direction < 0 else right >= 1240

    def turn_page(self, frame, direction):
        self.check_bar(frame)
        progress = self.vision.page_progress(frame)
        if not progress or self._page_end(progress, direction):
            return None
        # Only the flower row scrolls. Drag left to reveal later cards, right to rewind.
        # Keep both endpoints at the same height and leave several cards in common.
        centers = [(x+w//2, y+h//2) for x, y, w, h in self.vision.card_boxes(frame)]
        if not centers:
            raise PlacementError("未识别到完整花卡，无法翻页。")
        end = 640 - direction*400
        candidates = [p for p in centers if 400 <= (p[0]-end)*direction <= 900]
        if not candidates:
            raise PlacementError("花卡位置无法确认，已停止翻页。")
        candidates.sort(key=lambda p: abs(p[0] - (640 + direction*400)))
        for attempt, center in enumerate(candidates[:3]):
            if self.rt.stopped:
                raise TaskStopped("已停止扫描。")
            if attempt:
                self.log(f"花卉栏未移动，换一张花卡慢速重试（{attempt}/2）。")
            start, y = drag_point(center)
            if not self.rt.swipe(start, y, end, y, contact=0, duration_ms=460+200*attempt,
                                 end_hold_ms=240, post_delay=.36):
                raise PlacementError("花卉栏翻页失败。")
            page = self._wait_for_page(frame, progress, direction)
            if page is not None:
                return page
        raise PlacementError("花卉栏翻页后未检测到进度变化，请检查游戏画面。")

    def pages(self, frame):
        # Start at the visible page, rewind, then sweep with overlap for clipped cards.
        frame = self._wait_for_unhighlighted_cards(frame)
        yield frame
        for direction in (-1, 1):
            for _ in range(22):
                page = self.turn_page(frame, direction)
                if page is None:
                    break
                yield page
                frame = page
            else:
                progress = self.vision.page_progress(frame)
                if not progress or not self._page_end(progress, direction):
                    raise PlacementError("未能确认花卉栏已翻到边界，已停止扫描。")

    def read_inventory(self, frame, required: Counter[str] | None = None):
        def stacks():
            found = False
            for page in self.pages(frame):
                for stack in self.vision.stacks(page):
                    found = True
                    yield stack
            if self.rt.stopped:
                raise TaskStopped("已停止扫描。")
            if not found:
                raise PlacementError("未识别到花卡，无法确认库存。请确认花卉栏中有花苞或花株后重试。")

        return inventory_counts(stacks(), required)

    def scan(self, frame, scan_id):
        self.log("正在扫描花卉栏，合计各花色的花苞与花株。")
        stock = self.read_inventory(frame)
        if not stock:
            raise PlacementError("没有识别到可靠的花卉数量，未更新看板。")
        from maapetit.agent.runtime_paths import data_directory

        write_json(data_directory(app_root()) / "config" / "flower_scan.json", {"id": scan_id, "counts": stock})
        self.log(f"已识别 {len(stock)} 种花色，共 {sum(stock.values())} 株。")

    def find_stack(self, target, frame) -> Stack:
        for page in self.pages(frame):
            for stack in self.vision.stacks(page):
                if stack.name == target.name and stack.count:
                    return stack
        raise PlacementError(f"摆到{target.label}时未找到可用的{target.name}，请检查仓库数量。")

    def place(self, target: Target, pos: Point) -> bool:
        """Return False only for a confirmed obstacle after recalling the flower."""
        base = self.park(clear_grid=True)
        self.check_camera(base)
        self.map_frame = base
        source = self.find_stack(target, base)
        preview: TilePreview | None = None

        def confirm():
            nonlocal preview
            self.lift(source)
            preview = self.preview_tile(pos)
            return preview is not None and not preview.blocked

        dropped = self.rt.drag_with_preview(drag_point(source.center), confirm,
                                            cancel_key="stow_tool", confirm_cancel=self.confirm_cancel)
        if preview is None:
            self.check_recall(source)
            raise PlacementError(f"{target.label}无法确认红框或绿框，已取消拖动{target.name}。")
        if preview.blocked:
            self.check_recall(source)
            return False
        if not dropped:
            raise PlacementError(f"{target.label}已取消拖动{target.name}。")
        center = preview.center
        self.check_bar(self.capture())
        # A new flower does not always highlight on hover. Keep the cursor off the
        # map and check the tile against its pre-drag image plus the same stack.
        covered = self.preview_grid is not None and not clear_of_controls(center, self.preview_grid.pitch)
        after = self.park(clear_grid=True)
        for attempt in range(2):
            if attempt:
                self.rt.sleep(.3)
                after = self.capture()
            self.check_bar(after)
            self.check_camera(after)
            current = next((s for s in self.vision.stacks(after)
                            if (s.name, s.bud) == (source.name, source.bud)), None)
            count = current.count if current else (0 if source.count == 1 else None)
            # When the HUD returns it can completely cover the target. In that
            # case the live green outline and a one-unit decrease must agree.
            visible = covered or drop_visible(base, after, center)
            if visible and source.count and count == source.count-1:
                self.occupied = drag_point(center, self.drag_top, self.drag_bottom)
                self.placed += 1
                self.log(f"已摆放 {self.placed} 株，{target.label}放入{target.name}。")
                return True
        tile = "已确认绿色可放框" if covered else "目标格已变化" if visible else "未见目标格变化"
        qty = count if count is not None else "未读到"
        kind = "花苞" if source.bud else "花株"
        raise PlacementError(f"{target.label}的{target.name}落位未确认，{tile}，"
                             f"{kind}库存 {source.count} → {qty}。未重试拖放，请核对该格。")

    def progress(self) -> str:
        result = f"已摆放 {self.placed} 株"
        if self.skipped:
            positions = "、".join(t.label for t in self.skipped)
            result += f"，跳过 {len(self.skipped)} 个障碍格（{positions}）"
        return result + "。"

    def run(self, params):
        if sys.platform != "win32":
            raise PlacementError("请在 Windows 客户端运行。")
        if params.get("mode") == "place":
            rows, cols = params.get("rows"), params.get("cols")
            if type(rows) is int and type(cols) is int and max(rows, cols) > MAX_PLACEMENT_SIDE:
                raise PlacementError(
                    f"当前阵型为 {rows}×{cols}，自动摆阵最多支持 {MAX_PLACEMENT_SIDE}×{MAX_PLACEMENT_SIDE}。"
                    f"请将行数和列数都调到 {MAX_PLACEMENT_SIDE} 以内。"
                )
        frame = self.capture()
        self.vision = vision_for(self.rt.capture_vertical_scale, self.rt.capture_horizontal_scale)
        if params.get("mode") == "scan":
            self.scan(self.open_flowers(frame), params["scan_id"])
            return
        if params.get("mode") != "place":
            raise PlacementError("请从花朵工作台启动。")
        targets = parse_targets(params, self.vision.names)
        flowers = self.open_flowers(frame, reset_heading=True)
        required = Counter(t.name for t in targets)
        self.log(f"正在核对整阵所需的 {len(required)} 种花色，共 {len(targets)} 株。")
        self.read_inventory(flowers, required)
        self.log("整阵库存充足。")
        self.drag_top = drag_top_limit(self.rt.controller.resolution[1], self.rt.viewport)
        self.drag_bottom = 720 - drag_margin(self.rt.controller.resolution[1], self.rt.viewport)
        self.prepare_camera(params["rows"], params["cols"])
        sites = self.find_site(params["rows"], params["cols"], params.get("obstacles", []),
                               preferred_names=required.keys())
        # Recheck the calibrated targets in memory before the first drop. A
        # one-pixel adjustment can change which side of a HUD label is closer.
        assert self.preview_grid is not None
        for target in targets:
            pos = sites[target.row * params["cols"] + target.col]
            if pos is not None and not can_preview(pos, self.preview_grid, self.drag_top, self.drag_bottom):
                raise PlacementError(f"{target.label}校准后无法安全拖入，请调整视角。尚未摆放。")
        self.log("定位完成，开始逐株摆放。请保持镜头不动。")
        for target in targets:
            pos = sites[target.row * params["cols"] + target.col]
            if pos is None or not self.place(target, pos):
                self.skipped.append(target)
                self.log(f"{target.label}有障碍物，跳过{target.name}。")
        self.log(f"完成，{self.progress()}")


@agent_action("maapetit.flower_placement")
class FlowerPlacementAction(CustomAction):
    def run(self, context, argv) -> bool:
        placement = FlowerPlacement(Runtime(context))
        params = parse_custom_param(argv.custom_action_param)
        try:
            placement.run(params)
        except TaskStopped:
            raise
        except (PlacementError, NavigationError, RuntimeError) as error:
            progress = f" {placement.progress()}" if placement.placed or placement.skipped else ""
            placement.log(f"已停止。{error}{progress}")
            return False
        return True
