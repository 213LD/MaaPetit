"""Follow the grass island inside a ring of ponds. No input or inference here."""

from __future__ import annotations

import math
from dataclasses import dataclass

import cv2
import numpy as np

from maapetit.agent.img_types import Frame, U8Array
from maapetit.agent.navigation.line_contour import LineContour2DPlan


# Runtime.capture normalizes both 16:9 and 16:10 to 1280x720. Geometry below
# uses quarter resolution, with water mirrored to the left for either winding.
_SCALE = 4
_X, _Y = 160, 105
_FEET = 112
_OFFSET = 13
_LOST = LineContour2DPlan(False, False)


@dataclass(frozen=True)
class _Divider:
    top: int
    bottom: int
    upper_lip: int
    lower_lip: int

    def edge(self, row: int) -> int:
        t = min(1.0, max(0.0, (row - self.top) / (self.bottom - self.top)))
        return round(self.upper_lip + t * (self.lower_lip - self.upper_lip))

    def bridge(self, mask: U8Array) -> None:
        # Only the navigation copy spans the mouth. The cast still sees dry land.
        for y in range(max(0, self.top - 4), min(len(mask), self.bottom + 5)):
            mask[y, :self.edge(y) + 1] = 1


def _divider(labels: Frame, stats: Frame) -> _Divider | None:
    """Find two pools with overlapping columns and a narrow strip between their near lips."""
    pools = [
        i for i, (x, _, width, height, area) in enumerate(stats)
        if i and x <= 205 and x + width >= 86 and width >= 24 and height >= 8 and area >= 180
    ]
    for i in pools:
        if stats[i, 1] > 90 or stats[i, 4] < 900:
            continue
        above = labels == i
        upper = len(labels) - 1 - np.argmax(above[::-1], axis=0)
        for j in pools:
            if i == j or stats[j, 1] + stats[j, 3] < 95:
                continue
            below = labels == j
            lower = np.argmax(below, axis=0)
            gap = lower - upper
            cols = np.flatnonzero((gap >= 12) & (gap <= 88) & (upper >= 22) & (lower >= 48))
            if cols.size < 18 or cols[-1] < 85 or cols[0] > 205:
                continue
            near = cols[np.argsort(np.abs(cols - _X))[:40]]
            top, bottom = int(np.median(upper[near])), int(np.median(lower[near]))
            if top > 138:
                continue
            front = np.nonzero(above[max(0, top - 30):top + 8])[1]
            rear = np.nonzero(below[bottom - 8:bottom + 30])[1]
            if not front.size or not rear.size:
                continue
            x1, x2 = int(front.max()), int(rear.max())
            # A perpendicular bank above the gap can reach the screen edge.
            # Measure its last rows next to the strip, not the entire far arm.
            if x1 >= 315 and x2 < 200:
                x1 = max(x2, int(cols[-1]))
            if min(x1, x2) < 85 or abs(x1 - x2) > min(80, bottom - top + 20):
                continue
            return _Divider(top, bottom, x1, x2)
    return None


def _follow(mask: U8Array, inward: int) -> LineContour2DPlan:
    """Trace the land-side distance contour and sample two points along its arc."""
    distance = cv2.distanceTransform(1 - mask, cv2.DIST_L2, 5)
    land = (distance >= _OFFSET).astype(np.uint8)
    contours, _ = cv2.findContours(land, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
    closest = math.inf
    path = None
    for contour in contours:
        if len(contour) < 24:
            continue
        # OpenCV traces foreground on the left. Reverse to keep land on the right.
        points = contour[::-1, 0, :]
        ds = np.hypot(points[:, 0] - _X, points[:, 1] - _Y)
        start = int(ds.argmin())
        if ds[start] >= closest or ds[start] > 55:
            continue
        arc = np.roll(points, -start, axis=0)
        x, y = arc[:, 0], arc[:, 1]
        border = np.flatnonzero((x < 3) | (x >= 317) | (y < 3) | (y >= 177))
        if border.size:
            arc = arc[:border[0]]
        if len(arc) < 12:
            continue
        # Never attach to the opposite shore through water.
        xs, ys = np.linspace((_X, _Y), arc[0], 57).round().astype(int).T
        if np.any(mask[ys[4:], xs[4:]]):
            continue
        path, closest = arc, float(ds[start])
    if path is None:
        return _LOST

    lengths = np.cumsum(np.hypot(*np.diff(path, axis=0).T)) * _SCALE

    def sample(lookahead: float) -> tuple[float, float]:
        x, y = path[min(int(lengths.searchsorted(lookahead)) + 1, len(path) - 1)]
        return float((_X + inward * (x - _X)) * _SCALE), float(y * _SCALE)

    def bearing(point: tuple[float, float]) -> float:
        return math.degrees(math.atan2(point[0] - _X * _SCALE, _Y * _SCALE - point[1]))

    near, far = sample(138), sample(295)
    angle = bearing(near)
    # Reject a sharp turn out onto a spur. A lost bank is never a white-line endpoint.
    if angle * inward < -62 or abs(angle) > 141:
        return _LOST
    return LineContour2DPlan(
        found=True, at_dead_end=False, bearing_deg=angle, preview_bearing_deg=bearing(far),
        seed_xy=(float((_X + inward * (path[0, 0] - _X)) * _SCALE), float(path[0, 1] * _SCALE)),
        target_xy=near, preview_xy=far, reach_px=float(lengths[-1]),
        dist_to_line_px=closest * _SCALE,
    )


@dataclass
class InnerBankRoute:
    """Direction is latched only after a usable plan, for one task run."""

    inward: int = 0  # +1: water left (clockwise), -1: water right
    rejoin_dx: int = 0
    attempts: int = 0

    def plan(self, water: Frame | None) -> LineContour2DPlan:
        self.rejoin_dx = 0
        if water is None or water.ndim != 2 or not water.size:
            return _LOST
        small = cv2.resize(water, (320, 180), interpolation=cv2.INTER_NEAREST)
        small = (small != 0).astype(np.uint8)
        small[:14] = 0
        small[:26, :48] = small[:26, 188:] = 0
        small[149:, :60] = small[134:, 276:] = 0
        inward = self.inward
        if not inward:
            left = np.count_nonzero(small[71:150, 67:156])
            right = np.count_nonzero(small[71:150, 164:253])
            if max(left, right) < 400 or abs(left - right) < .15 * max(left, right):
                return _LOST
            inward = 1 if left > right else -1
        if inward < 0:
            small = small[:, ::-1].copy()

        _, labels, stats, _ = cv2.connectedComponentsWithStats(small)
        keep = stats[:, cv2.CC_STAT_AREA] >= 180
        keep[0] = False
        steering = keep[labels].astype(np.uint8)
        if np.count_nonzero(steering) < 950:
            return _LOST
        divider = _divider(labels, stats)
        if divider is not None:
            offset = divider.edge(_FEET) - _X
            if divider.top < _FEET < divider.bottom and offset > 13:
                # Recover sideways, re-checking the *actual* strip on each frame.
                step = min(36, offset + 10)
                if not np.any(small[_FEET - 2:_FEET + 3, _X:_X + step + 1]):
                    self.inward = inward
                    self.rejoin_dx = inward * step * _SCALE
                return _LOST
            divider.bridge(steering)
        plan = _follow(steering, inward)
        if plan.found:
            self.inward = inward
            self.attempts = 0
        return plan
