"""Flower placement vision on Runtime's normalized game frames."""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache

import cv2
import numpy as np

from maapetit.paths import app_root

DATA = app_root() / "resource" / "data"
HEADER_BOTTOM = 70
BOTTOM_SHADE_Y = 600  # Inventory gradient in the normalized 720p drag view.
MIN_GRID_JUNCTIONS = 9
Point = tuple[int, int]


def over_load_meter(point: Point) -> bool:
    x, y = point
    return 900 <= x <= 1025 and y < HEADER_BOTTOM


@dataclass(frozen=True)
class Grid:
    center: Point
    right: tuple[float, float]
    down: tuple[float, float]
    perspective: float = 0.0

    def point(self, col: int, row: int) -> Point:
        scale = 1 / (1 - self.perspective*row)
        return (round(self.center[0] + (self.right[0]*col + self.down[0]*row)*scale),
                round(self.center[1] + (self.right[1]*col + self.down[1]*row)*scale))

    @property
    def pitch(self) -> float:
        return float(np.hypot(*self.right))


def _intersections(area):
    # White lines brighten all channels. The weakest channel preserves their
    # contrast on warm soil as well as grass and suppresses colored overlays.
    b, g, r = cv2.split(area)[:3]
    white = cv2.min(cv2.min(b, g), r)
    # Only coarse lines meet in a filled diamond. Thin half-grid lines lack this junction.
    y, x = np.abs(np.indices((15, 15)) - 7)
    cross = (((x+y <= 5) | (x <= 1) | (y <= 1)) * 255).astype(np.uint8)
    score = cv2.matchTemplate(white, cross, cv2.TM_CCOEFF_NORMED)
    peaks = (score > .62) & (score == cv2.dilate(score, np.ones((13, 13), np.uint8)))
    peaks &= white[7:-7, 7:-7] > 68
    row, col = np.nonzero(peaks)
    patches = np.lib.stride_tricks.sliding_window_view(white, (15, 15))[row, col].astype(np.int16)
    # White junctions on pale paving have little contrast in all three channels.
    # Keep the original cutoff on darker ground and still require a filled diamond.
    background = patches[:, 3:-3, 3:-3].min(axis=(1, 2), keepdims=True)
    pale = background >= 120
    lit = patches > background + np.where(pale, 20, 38)
    bright = lit[:, 3:-3, 3:-3]
    filled = bright.sum(axis=(1, 2))
    # A boundary can brighten a whole row without defining a grid. Always
    # include the smaller solid diamonds visible at full zoom-out.
    core = bright[:, 2:7, 2:7].sum(axis=(1, 2))
    keep = (filled >= 49) | ((filled >= 32) & (core >= 22))
    # A thick crossing can fill the core too. Outside the diamond the four
    # arms should narrow to the template's three-pixel line width or less.
    arms = lit[:, [1, -2], 3:-3].sum(axis=(1, 2)) + lit[:, 3:-3, [1, -2]].sum(axis=(1, 2))
    keep &= ~pale.ravel() | (arms <= 4*3)
    return np.column_stack((col, row))[keep] + 7


def _step(deltas, axis, scale):
    along, across = deltas[:, :, axis], deltas[:, :, 1-axis]
    lengths = np.hypot(along, across)
    # The far edge of a zoomed-out 1080p map has 37–38 px between coarse rows.
    ok = (along > 0) & (abs(across) < along*.74) & (lengths > 36*scale) & (lengths < 91)
    nearest = np.argmin(np.where(ok, lengths, np.inf), axis=1)
    vectors = deltas[np.arange(len(deltas)), nearest][ok.any(axis=1)]
    if len(vectors) < 4:
        return None
    return np.median(vectors, axis=0)


def grid_near(frame, cursor: Point, vertical_scale=1.0, horizontal_scale=1.0) -> Grid | None:
    """Fit the local lattice around the pointer, rejecting perspective views and off-grid UI."""
    x, y = cursor
    left, top = max(0, x-210), max(0, y-210)
    area = frame[top:min(y+211, frame.shape[0]), left:x+211]
    if min(area.shape[:2]) < 50:
        return None
    points = _intersections(area) + [left, top]
    if not MIN_GRID_JUNCTIONS <= len(points) <= 150:
        return None
    deltas = points[None, :, :] - points[:, None, :]
    right, down = _step(deltas, 0, horizontal_scale), _step(deltas, 1, vertical_scale)
    if right is None or down is None:
        return None
    basis = np.array([right, down], dtype=float)
    # The preview outline can create a false junction on a half-step right
    # beside the pointer. Use the phase supported by the most intersections.
    steps = np.rint(deltas @ np.linalg.inv(basis))
    matches = np.linalg.norm(steps @ basis - deltas, axis=2) < 5
    anchor = matches.sum(axis=1).argmax()
    offsets, keep = steps[anchor], matches[anchor]
    if keep.sum() < MIN_GRID_JUNCTIONS:
        return None
    fit, _, rank, _ = np.linalg.lstsq(np.column_stack((offsets[keep], np.ones(keep.sum()))),
                                     points[keep], rcond=None)
    if rank < 3:
        return None
    basis = fit[:2]
    u, v = basis / [horizontal_scale, vertical_scale]
    if not (.90 < np.linalg.norm(u)/np.linalg.norm(v) < 1.11 and
            abs(u @ v) < .08*np.linalg.norm(u)*np.linalg.norm(v)):
        return None
    # At a junction all four neighboring centers are valid lattice anchors.
    # Landing on a particular tile is checked separately by its preview box.
    offset = (cursor-fit[2]) @ np.linalg.inv(basis)
    tile = np.floor(offset)+.5
    center = tile @ basis + fit[2]
    # Even the overhead view foreshortens distant rows. Estimate the vertical
    # perspective from the same inliers; small local patches still use the affine fit.
    perspective = 0.
    if np.ptp(offsets[keep, 1]) >= 4:
        warp, _ = cv2.findHomography(offsets[keep] - tile, points[keep])
        if warp is not None and 0 < -warp[2, 1] < .01:
            perspective = float(-warp[2, 1])
    return Grid((round(float(center[0])), round(float(center[1]))),
                (float(basis[0, 0]), float(basis[0, 1])),
                (float(basis[1, 0]), float(basis[1, 1])), perspective)


def camera_moved(before, current) -> bool:
    """Measure ground translation away from the toolbar and the inventory.

    A full-cell pan can leave a valid green outline at exactly the old screen
    position. Use independent ground patches, ignoring the moving preview.
    """
    shifts = []
    for y in (208, 380):
        for x in (220, 430, 640, 850, 1060):
            patch = before[y-60:y+60:2, x-60:x+60:2, 1]
            if patch.std() < 3:
                continue
            area = current[y-136:y+136:2, x-136:x+136:2, 1]
            scores = cv2.matchTemplate(area, patch, cv2.TM_CCOEFF_NORMED)
            _, score, _, (dx, dy) = cv2.minMaxLoc(scores)
            if score > .66:
                shifts.append(((dx-38)*2, (dy-38)*2))
    return len(shifts) >= 3 and bool(np.abs(np.median(shifts, axis=0)).max() >= 4)


def _preview_span(mask, width: float, height: float, left: int, top: int, *,
                  require_outline=False) -> Point | None:
    # Require both pairs of opposing edges to span a full coarse square.
    bounds: list[tuple[int, int]] = []
    for axis, length, span in ((0, width, height), (1, height, width)):
        edges = np.flatnonzero(mask.sum(axis=axis) >= .42*span)
        if len(edges) < 2 or not .82*length <= edges[-1]-edges[0] <= 1.12*length:
            return None
        bounds.append((int(edges[0]), int(edges[-1])))
    (x0, x1), (y0, y1) = bounds
    if require_outline:
        # The relaxed green mask can also match foliage. Require a hollow
        # square with at least one edge's worth of pixels in each corner.
        tile = mask[y0:y1+1, x0:x1+1]
        size = round(min(tile.shape)/8)
        ends = (slice(size), slice(-size, None))
        if tile.mean() > .5 or any(tile[y, x].sum() < size for x in ends for y in ends):
            return None
    return left+(x0+x1+1)//2, top+(y0+y1+1)//2


def _edge_preview(mask, grid: Grid, left: int, top: int) -> bool:
    """Check all four edges when the HUD or ground markings obscure a tile."""
    x, y = grid.center
    w, h = round(grid.right[0]/2), round(grid.down[1]/2)
    cx, cy = x-left, y-top
    tile = mask[cy-h:cy+h+1, cx-w:cx+w+1]
    if tile.shape != (2*h+1, 2*w+1):
        return False
    # Reject isolated petals, the neighboring preview and broad patches of grass.
    filled = tile.sum()
    if filled < .4*tile.size or mask.sum()-filled > .22*tile.size:
        return False
    cols, rows = tile.mean(axis=0), tile.mean(axis=1)
    west, east = cols[:5].max(), cols[-5:].max()
    north, south = rows[:5].max(), rows[-5:].max()
    if over_load_meter(grid.center):
        # The load meter can mask the top or one side, never the bottom.
        # All four edges must remain visible, with at most one weak edge.
        weak, middle, _ = sorted((west, east, north))
        return bool(south >= .60 and middle >= .50 and weak >= .25)
    # Shading at the bottom or a yellow ground marking anywhere can
    # obscure the lower edge. Require strong support on the other three.
    if min(west, east, north) >= .60:
        return bool(south >= (.22 if y >= BOTTOM_SHADE_Y else .32))
    # At the top a long item label can hide most of the left edge.
    return bool(west >= (.22 if x <= 275 and y < 100 else .42) and min(east, north, south) >= .42)


def preview_center(frame, expected: Point, grid: Grid, *, blocked=False) -> Point | None:
    """Locate the green outline or the red striped square for a blocked drop."""
    x, y = expected
    width, height = grid.right[0], grid.down[1]
    radius = round(max(width, height) * .9)
    left, top = max(0, x-radius), max(0, y-radius)
    crop = frame[top:y+radius+1, left:x+radius+1]
    b, g, r = crop.astype(np.int16).transpose(2, 0, 1)
    at_bottom = y >= BOTTOM_SHADE_Y
    if blocked:
        # The conflict overlay fills the square. A few red petals or a thin line do not.
        mask = (r >= 128) & (r-g >= 52) & (r-b >= 60)
    else:
        # The bottom is shaded and the outline can blend with yellow ground markings.
        # The inventory gradient remains at the bottom even with the bar hidden.
        green = (10*b <= 3*g) & (r <= g) & (5*r >= 2*g)
        mask = green & (g >= 128)
    center = None if blocked and mask.sum() < .4*width*height else _preview_span(mask, width, height, left, top)
    if center is None and at_bottom and not blocked:
        # Only relax the threshold if the bright outline is incomplete. Otherwise
        # shaded grass around a small preview can merge into the square.
        center = _preview_span(green & (g >= 104), width, height, left, top)
    if center is None and not blocked:
        # Pale ground shows through the translucent outline, raising its blue
        # component. Only accept a full green outline against a neutral background.
        pale = (b >= 96) & (abs(g-b) <= 24) & (abs(r-b) <= 24)
        if pale.mean() >= .35:
            outline = (g >= 128) & (20*b <= 9*g) & (g-r >= 35) & (5*r >= 2*g)
            center = _preview_span(outline, width, height, left, top, require_outline=True)
    # A yellow patch above the top row can pull the measured outline up
    # even when its overall span looks plausible. Recheck on the local grid.
    if center and not (y < 100 and abs(center[1]-y) > .20*height):
        return center if abs(center[0]-x) <= .32*width and abs(center[1]-y) <= .32*height else None
    # On the second look preview_tile fits a fresh grid at the target. Never
    # infer a partial outline from a distant grid projected across the map.
    if abs(grid.center[0]-x) > .32*width or abs(grid.center[1]-y) > .32*height:
        return None
    if at_bottom:
        mask = ((r >= 96) & (r-g >= 39) & (r-b >= 45)) if blocked else green & (g >= 80)
    return grid.center if _edge_preview(mask, grid, left, top) else None


def drop_visible(before, after, center: Point) -> bool:
    """Compare the same target with the pointer off the map in both frames."""
    x, y = center
    # Stay within the center of one coarse square. Suppress thin grid lines and
    # isolated speckles, leaving the solid part of a new plant or bud.
    area = np.s_[y-16:y+16, x-16:x+16]
    diff = cv2.absdiff(before[area], after[area]).max(axis=2)
    solid = cv2.erode(diff, np.ones((3, 3), np.uint8))
    return bool((solid > 25).mean() >= .05)


@dataclass(frozen=True)
class Stack:
    name: str
    bud: bool
    count: int | None
    center: Point


def _features(tiles):
    # Ignore the quantity overlay, emphasize chroma for the near-identical bud silhouettes.
    f = tiles[:, 3:26, 4:28].astype(np.float32) - np.array([75, 83, 90], np.float32)
    f += 1.2 * (f - f.mean(axis=-1, keepdims=True))
    return f.reshape(len(f), -1)


def _mask(area, low, high):
    return cv2.inRange(area, np.array(low, np.uint8), np.array(high, np.uint8))


def _rects(mask):
    return sorted(tuple(cv2.boundingRect(c)) for c in
                  cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0])


class FlowerVision:
    def __init__(self, vertical_scale=1., horizontal_scale=1.):
        self.sy = vertical_scale
        self.sx = horizontal_scale
        with np.load(DATA / "flower_ui.npz") as ui:
            self.ui = dict(ui)
        with np.load(DATA / "flower_inventory.npz") as atlas:
            self.names = atlas["names"].tolist()
            self.icons = _features(atlas["icons"])
            self.energy = np.square(self.icons).sum(axis=1)

    def button(self, frame, name: str) -> Point | None:
        # The construction HUD follows the screen edges, independently of map scale.
        if name in ("brush", "moon", "items"):
            # Toolbar icons are full color and change slots when the category or tool changes.
            return self._match(frame[:110, :275], name)
        x1, y1, x2, y2 = {
            "plant": (410, 472, 1100, 590), "flower": (25, 536, 495, 610),
            "ten": (1070, 75, 1210, 200), "selector": (1160, 75, 1275, 200),
        }[name]
        roi = frame[y1:y2, x1:x2]
        if name == "flower":
            # Selected tab has a dark brown silhouette on a yellow disk.
            dark = _mask(roi, (30, 50, 67), (75, 92, 112))
            yellow = _mask(roi, (50, 190, 215), (150, 255, 255))
            for x, y, w, h in _rects(yellow):
                if 39*self.sx <= w <= 56*self.sx and 39*self.sy <= h <= 56*self.sy:
                    # The other selected subcategories are also yellow, so match the glyph.
                    roi_mask = dark[y:y+h, x:x+w]
                    p = self._match(roi_mask, name)
                    if p:
                        return int(x1+x+p[0]), int(y1+y+p[1])
        mask = _mask(roi, (160, 200, 210), (255, 255, 255))
        p = self._match(mask, name)
        return (x1+p[0], y1+p[1]) if p else None

    def _match(self, image, name) -> Point | None:
        target = cv2.resize(self.ui[name], None, fx=self.sx, fy=self.sy, interpolation=cv2.INTER_AREA)
        h, w = target.shape[:2]
        if image.shape[0] < h or image.shape[1] < w:
            return None
        _, score, _, (x, y) = cv2.minMaxLoc(cv2.matchTemplate(image, target, cv2.TM_CCOEFF_NORMED))
        return (int(x+w//2), int(y+h//2)) if score >= .74 else None

    def flowers_open(self, frame) -> bool:
        pos = self.button(frame, "flower")
        if not pos:
            return False
        x, y = pos
        area = frame[y-18:y+18, x-18:x+18]
        return bool(_mask(area, (50, 190, 215), (150, 255, 255)).mean() > 95)

    def menu_stage(self, frame) -> str | None:
        """Recognize construction, Plants and Flowers from their selected controls."""
        plant = self.button(frame, "plant")
        if not plant or not self.button(frame, "selector"):
            return None
        x, y = plant
        # The selected Plants tab is underlined even when a tooltip obscures the flower.
        underline = frame[y+round(14*self.sy):y+round(23*self.sy), x-13:x+13]
        if _mask(underline, (50, 190, 215), (150, 255, 255)).mean() < 65:
            return "items"
        if not self.button(frame, "flower"):
            return None
        return "flowers" if self.flowers_open(frame) else "plants"

    def selector_open(self, frame, point: Point) -> bool:
        x, y = point
        area = frame[y-10:y+10, x-90:x-10]
        return bool(_mask(area, (50, 185, 212), (158, 255, 255)).mean() > 95)

    def page_progress(self, frame) -> tuple[int, int] | None:
        """Left and right edges of the read-only inventory progress indicator."""
        area = frame[692:715]
        mask = _mask(area, (110, 122, 125), (135, 148, 153))
        # At the right end the UID text can touch the bar. Keep long horizontal runs.
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((1, 35), np.uint8))
        bars = [(x, x+w) for x, _, w, h in _rects(mask) if w > 60 and 5 <= h <= 15]
        return max(bars, key=lambda bar: bar[1]-bar[0], default=None)

    def card_shift(self, before, after, direction: int, advance: int, thumb_width: int) -> int | None:
        """Measure the displacement of an identified stack shared by the two pages."""
        # The thumb spans the visible fraction of the inventory. Its track has
        # a 35 px inset on each side. Allow less than half a card for rounding.
        expected = advance * (1280 - 70*self.sx) / thumb_width
        edge = sorted(self.card_boxes(before), reverse=direction > 0)
        current = self.card_boxes(after)
        for source in edge[:3]:
            center = source[0] + source[2]//2
            for target in current:
                shift = (center - (target[0] + target[2]//2))*direction
                if abs(shift-expected) >= source[2]/2:
                    continue
                # Even different buds can have nearly identical silhouettes.
                # The atlas index identifies both flower color and growth stage.
                icon = self._identify(self._card_tile(before, source))
                if icon is not None and icon == self._identify(self._card_tile(after, target)):
                    return shift
        return None

    def card_boxes(self, frame, *, highlighted=False) -> list[tuple[int, int, int, int]]:
        """Full cards only, including flowers whose name or count is unreadable."""
        bounds = ((84, 95, 99), (105, 118, 129)) if highlighted else ((64, 73, 80), (86, 94, 102))
        mask = _mask(frame[594:], *bounds)
        # A thin horizontal toolbar edge can join adjacent cards after resizing.
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 1), np.uint8))
        return [(x, y+594, w, h) for x, y, w, h in _rects(mask)
                if 75*self.sx <= w <= 83*self.sx and 76*self.sy <= h <= 84*self.sy]

    @staticmethod
    def _card_tile(frame, box):
        x, y, w, h = box
        return cv2.resize(frame[y:y+h, x:x+w], (80, 80), interpolation=cv2.INTER_LINEAR)

    def stacks(self, frame) -> list[Stack]:
        result = []
        for box in self.card_boxes(frame):
            tile = self._card_tile(frame, box)
            match = self._identify(tile)
            if match is not None:
                x, y, w, h = box
                result.append(Stack(self.names[match//2], match % 2 == 0,
                                    self._count(tile), (x+w//2, y+h//2)))
        return result

    def _identify(self, tile):
        # The artwork is offset by a few pixels inside each card, differently per species.
        crops = [cv2.resize(tile[y:y+69, x:x+69], (32, 32), interpolation=cv2.INTER_AREA)
                 for y in range(2, 10) for x in range(1, 11)]
        candidates = _features(np.stack(crops))
        dot = cv2.gemm(candidates, self.icons, 2, np.empty((0, 0), np.float32), 0, flags=cv2.GEMM_2_T)
        score = (dot / (np.square(candidates).sum(1)[:, None] + self.energy)).max(axis=0)
        second, best = np.argsort(score)[-2:]
        if score[best] >= .90 and score[best] - score[second] >= .012:
            return int(best)
        return None

    def _count(self, tile) -> int | None:
        roi = tile[55:73, 34:73]
        mask = _mask(roi, (126, 143, 149), (186, 206, 215))
        boxes = [(x, y, w, h) for x, y, w, h in _rects(mask) if 9 <= h <= 15]
        # A 1 is narrower and can sit half a pixel left of 27 on wide cards (e.g. 31).
        if not boxes or not 26 <= boxes[-1][0]+boxes[-1][2]/2 <= 32:
            return None
        number = 0
        for x, y, w, h in boxes:
            digit = cv2.resize(roi[y:y+h, x:x+w, 1], (8, 12), interpolation=cv2.INTER_AREA)
            errors = np.abs(self.ui["digits"].astype(np.int16) - digit).mean(axis=(1, 2))
            idx = int(errors.argmin())
            other = errors[self.ui["labels"] != self.ui["labels"][idx]]
            if errors[idx] > 22 or other.min() - errors[idx] < 2:
                return None
            number = number * 10 + int(self.ui["labels"][idx])
        return number or None


@lru_cache(maxsize=2)
def vision_for(vertical_scale: float, horizontal_scale: float) -> FlowerVision:
    return FlowerVision(vertical_scale, horizontal_scale)
