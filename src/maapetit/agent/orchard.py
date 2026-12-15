"""林区地图上的坐标、配准和位移估计。所有距离按 1280×720 参考视野计算。"""
from __future__ import annotations

from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
import math
from statistics import median

import cv2
import numpy as np

from .game_view import GameViewport, REFERENCE_SIZE, scale_vertical_roi
from .img_types import Frame


class OrchardError(Exception):
    """林区定位或路径检查失败，调用方须停止当前路线。"""


@dataclass(frozen=True)
class Point:
    x: float
    y: float

    def distance(self, other: Point) -> float:
        return math.hypot(self.x - other.x, self.y - other.y)

    def tree_foot(self) -> Point:
        # M 地图上树冠中心和地面投影有约 15 像素的纵向差。
        return Point(self.x, self.y + 15.)


@dataclass(frozen=True)
class Tree:
    name: str
    center: Point
    # 目标相对通道所在的方向，地图右侧为正。
    side: int
    spacing: float

    def foot(self) -> Point:
        return self.center.tree_foot()

    def stand(self) -> Point:
        return Point(self.center.x - self.side * self.spacing * .30, self.foot().y)


def map_point(view: GameViewport, x: int, y: int) -> tuple[int, int]:
    """地图拖动的起止点和地标均相对画面中心映射，Runtime 负责换算到设备像素。"""
    return view.panel_x(x), round(360 + (y - 360) * view.vertical_scale)


def reference_view(frame: Frame, view: GameViewport) -> Frame:
    """裁出以中心为锚点的 16:9 参考带。此后的名牌、树冠、遮罩和配准都在该带内计算。"""
    if frame.shape != (REFERENCE_SIZE[1], REFERENCE_SIZE[0], 3):
        raise OrchardError("请先将地图画面归一化为 1280×720 三通道截图")
    x, y = map_point(view, 0, 0)
    right, bottom = map_point(view, *REFERENCE_SIZE)
    if not x and not y and (right, bottom) == REFERENCE_SIZE:
        return frame
    return cv2.resize(frame[y:bottom, x:right], REFERENCE_SIZE)


def _letter_mask(frame: Frame) -> Frame:
    return cv2.inRange(frame, np.full(3, 167, np.uint8), np.full(3, 255, np.uint8))


def bottom_nameplate_hint(frame: Frame, expected: Point) -> bool:
    """头像栏附近的白色字带只用于决定是否试拖，不能用作角色坐标。"""
    mask = _letter_mask(frame[552:620])
    grouped = cv2.dilate(mask, np.ones((4, 8), np.uint8))
    boxes = cv2.connectedComponentsWithStats(grouped, connectivity=8)[2][1:]
    return any(45 <= w <= 120 and 9 <= h <= 30 and abs(x + w / 2 - expected.x) < 85
               for x, _, w, h, _ in boxes)


def nameplates(frame: Frame) -> list[tuple[int, int, int, int]]:
    """定位要求唯一的常规名牌，脱敏则遮挡全部疑似文字，包括窄名牌。"""
    mask = _letter_mask(frame)
    mask[:72] = mask[560:] = 0
    mask[:, :85] = mask[:, 1180:] = 0
    mask[480:, :450] = 0
    grouped = cv2.dilate(mask, np.ones((4, 8), np.uint8))
    boxes = cv2.connectedComponentsWithStats(grouped, connectivity=8)[2][1:]
    return [(int(x), int(y), int(w), int(h)) for x, y, w, h, _ in boxes if 12 <= w <= 230 and 6 <= h <= 36]


def arrow_anchor(frame: Frame) -> Point | None:
    """复用 M 地图定位器。白色箭头只指示拖图方向，不能用离屏名牌推算落点。"""
    from .navigation.map_player_locator import MapPlayerLocateState, locate_map_player

    found = locate_map_player(frame, enable_global_fallback=False)
    visible = [d for d in found.all_detections if d.state == MapPlayerLocateState.IN_VIEW]
    if len(visible) != 1:
        return None
    hit = visible[0]
    if hit.orange_arrow is None or hit.nameplate_bbox is None or hit.confidence < .55:
        return None
    x, y, w, h = hit.nameplate_bbox
    anchor = Point(x + w / 2, y + h / 2 + 37)
    return anchor if anchor.distance(Point(*hit.player_pos)) <= 15 else None


def player(frame: Frame, *, near: Point | None = None) -> Point:
    choices: list[Point] = []
    uncertain: list[tuple[Point, bool]] = []
    for x, y, w, h in nameplates(frame):
        if 21 <= w <= 190 and 9 <= h <= 30:
            p = Point(float(x + w / 2), float(y + h / 2 + 37))
            if near is None or near.distance(p) < 85:
                # 离屏时被固定在边缘的名牌也可能宽度正常。
                inner = 175 < p.x < 1080 and 150 < p.y < 530
                if inner and 45 <= w <= 120:
                    choices.append(p)
                else:
                    uncertain.append((p, x <= 85 or x + w >= 1180))
    if uncertain:
        anchor = arrow_anchor(frame)
        if anchor is not None and (near is None or near.distance(anchor) < 85):
            for p, clipped in uncertain:
                if clipped and abs(p.y - anchor.y) < 5 and abs(p.x - anchor.x) < 20:
                    choices.append(anchor)
                elif p.distance(anchor) < 5:
                    choices.append(p)
    if len(choices) != 1:
        raise OrchardError("地图上的角色标记不唯一，请移开遮挡或调整地图范围")
    return choices[0]


def map_open(frame: Frame, view: GameViewport) -> bool:
    """底栏和关闭图标使用两个独立的边缘锚点，在裁取地图参考带前检查。"""
    def crop(roi: tuple[int, int, int, int], anchor: int) -> Frame:
        x, y, w, h = view.hud_roi(scale_vertical_roi(roi, view.vertical_scale, anchor_y=anchor))
        return frame[y:y+h, x:x+w]

    badge = crop((50, 609, 330, 45), 720)
    close = crop((1180, 10, 70, 62), 0)
    orange = (badge[:, :, 2] > 180) & (badge[:, :, 1] > 110) & (badge[:, :, 0] < 150)
    return bool(orange.mean() > .04 and (close.min(axis=2) > 200).mean() > .016)


def locate(base: Frame, current: Frame, goal: Point | None,
           refine: Callable[[Frame, Frame, Point, Frame], Point] | None = None) -> Point:
    """地图平移后用分散的地标配准，排除固定按钮与重复树冠造成的伪匹配。"""
    center = base[200:360, 531:794]
    _, score, _, (x, y) = cv2.minMaxLoc(cv2.matchTemplate(current, center, cv2.TM_CCOEFF_NORMED))
    if score >= .88 and center.std() > 10 and abs(x - 531) <= 8 and abs(y - 200) <= 8:
        mark = player(current, near=goal)
        return Point(mark.x - x + 531, mark.y - y + 200)
    mat = register(base, current)
    mark = player(current)
    result = project(mat, mark)
    if refine is not None and result.distance(mark) > 45:
        result = refine(base, current, mark, mat)
    if goal is not None and result.distance(goal) > 85:
        raise OrchardError("地图位置变化过大")
    return result


def mask_map_ui(frame: Frame) -> None:
    """裁掉固定界面。拼图和地标提取均使用同一参考带。"""
    frame[:78] = frame[560:] = 0
    frame[:, :84] = frame[:, 1172:] = 0
    frame[475:, :470] = 0


def registration_mask(gray: Frame) -> Frame:
    # 不让特征中心贴着固定遮罩、名牌补洞或拼接边缘。
    mask = (gray > 0).astype(np.uint8) * 255
    mask_map_ui(mask)
    return cv2.erode(mask, np.ones((33, 33), np.uint8))


def register(base: Frame, current: Frame) -> Frame:
    sift = cv2.SIFT.create(nfeatures=3500)
    live = cv2.cvtColor(current, cv2.COLOR_BGR2GRAY)
    ref = cv2.cvtColor(base, cv2.COLOR_BGR2GRAY)
    src, u = sift.detectAndCompute(live, registration_mask(live))
    dst, v = sift.detectAndCompute(ref, registration_mask(ref))
    if u is None or v is None or min(len(u), len(v)) < 24:
        raise OrchardError("地图参照物不足")
    pairs = [a for a, b in cv2.BFMatcher().knnMatch(u, v, k=2) if a.distance < .75 * b.distance]
    if len(pairs) < 24:
        raise OrchardError("地图匹配不稳定")
    a = np.array([src[m.queryIdx].pt for m in pairs], np.float32)
    b = np.array([dst[m.trainIdx].pt for m in pairs], np.float32)
    mat, ok = cv2.findHomography(a, b, cv2.RANSAC, 3.)
    if mat is None or ok is None or ok.sum() < 24 or ok.mean() < .21:
        raise OrchardError("地图拖动后无法对齐")
    landmarks = b[ok.ravel() > 0]
    if np.any(np.ptp(landmarks, axis=0) < (235, 150)) or cv2.contourArea(cv2.convexHull(landmarks)) < 18000:
        raise OrchardError("地图特征过于集中")
    return mat


def project(mat: Frame, mark: Point) -> Point:
    coords = np.array([[[mark.x, mark.y], [mark.x + 15, mark.y], [mark.x, mark.y + 15]]], np.float64)
    projected = cv2.perspectiveTransform(coords, mat)[0]
    result = Point(float(projected[0, 0]), float(projected[0, 1]))
    if np.any(np.abs(projected[1:] - projected[0] - 15 * np.eye(2)) > 5):
        raise OrchardError("地图比例或位置变化过大")
    return result


def aligned(at: Point, tree: Tree, route: list[Tree]) -> bool:
    along = tree.side * (tree.center.x - at.x)
    cross = abs(tree.foot().y - at.y)
    return (2 <= along <= min(17., tree.spacing * .46) and cross <= min(7., 3. + .32 * along)
            and all(other.center == tree.center or at.distance(other.foot()) > at.distance(tree.foot()) + 2
                    for other in route))


@dataclass(frozen=True)
class Pulse:
    right_ms: int = 0
    forward_ms: int = 0
    dx: int = 0
    dy: int = 0
    duration_ms: int = 0

    def __post_init__(self) -> None:
        if (not 1 <= self.duration_ms <= 200 or abs(self.dx) > 260 or abs(self.dy) > 180
                or max(abs(self.right_ms), abs(self.forward_ms)) > self.duration_ms):
            raise OrchardError("动作超出微调范围")


def movement(at: Point, target: Point, heading: int, interval: int) -> list[Pulse]:
    """两个有符号按键时长。对角移动按单位速度归一，余量由主轴完成。"""
    dx = (target.x - at.x) * heading
    dy = (at.y - target.y) * heading
    if abs(dx) > 40 or abs(dy) > 54 or heading not in (-1, 1) or not 40 <= interval <= 200:
        raise OrchardError("偏离相邻树位，暂停重新定位")
    common = min(abs(dx), abs(dy))
    def duration(v: float) -> int:
        if abs(v) < 1.5:
            return 0
        return round(math.copysign((abs(v) + (math.sqrt(2.) - 1.) * common) * 25, v))
    x, y = duration(dx), duration(dy)
    total = max(abs(x), abs(y))
    n = max(1, math.ceil(total / interval))
    if not total:
        return []
    edges = [round(i * total / n) for i in range(n + 1)]
    def part(ms: int, start: int, end: int) -> int:
        return round(end * ms / total) - round(start * ms / total)
    return [Pulse(part(x, a, b), part(y, a, b), duration_ms=b - a) for a, b in zip(edges, edges[1:])]


@dataclass(frozen=True)
class MotionSample:
    tree: str
    start: Point
    end: Point
    commands: tuple[Pulse, ...]
    angle: float
    gain: float


class MotionHistory:
    """由最近实际执行的短步和地图位移估计偏航与步速，碰撞或转镜时不学习。"""
    def __init__(self) -> None:
        self.history: deque[MotionSample] = deque(maxlen=6)

    def _axis_gain(self, horizontal: bool) -> float:
        # 只从主方向明确的行程学习该轴。两个独立落点不一致时先保留标称速度。
        samples = []
        for step in reversed(self.history):
            dx, dy = abs(step.end.x - step.start.x), abs(step.end.y - step.start.y)
            main, cross = (dx, dy) if horizontal else (dy, dx)
            if main >= 15 and main >= 2 * cross:
                samples.append(step.gain)
                if len(samples) == 2:
                    break
        if len(samples) < 2 or max(samples) > 1.18 * min(samples):
            return 1.
        return min(1.2, max(.86, median(samples)))

    def record(self, tree: Tree, start: Point, end: Point,
               commands: tuple[Pulse, ...], heading: int) -> None:
        if not commands or any(p.dx or p.dy for p in commands):
            return
        x = y = 0.
        for p in commands:
            diagonal = min(abs(p.right_ms), abs(p.forward_ms)) * (1 - math.sqrt(.5))
            x += p.right_ms - math.copysign(diagonal, p.right_ms)
            y -= p.forward_ms - math.copysign(diagonal, p.forward_ms)
        nominal = complex(x, y) * heading / 25.
        measured = complex(end.x - start.x, end.y - start.y)
        if abs(nominal) < 15 or abs(measured) < 12:
            return
        ratio = measured / nominal
        yaw = math.atan2(ratio.imag, ratio.real)
        if .65 <= abs(ratio) <= 1.45 and abs(yaw) <= math.radians(24):
            self.history.append(MotionSample(tree.name, start, end, commands, yaw, abs(ratio)))

    def correct(self, at: Point, destination: Point) -> Point:
        if not self.history or at.distance(destination) < 8:
            return destination
        # 切勿用一次起步迟滞来放大后续操作。前两次只做部分角度修正。
        blend = min(1., len(self.history) / 3.)
        yaw = median(s.angle for s in self.history) * blend
        delta = complex(destination.x - at.x, destination.y - at.y)
        rotated = delta * complex(math.cos(yaw), -math.sin(yaw))
        corrected = complex(rotated.real / self._axis_gain(True), rotated.imag / self._axis_gain(False))
        if abs(corrected.real) > 40 or abs(corrected.imag) > 54:
            return destination
        return Point(at.x + corrected.real, at.y + corrected.imag)
