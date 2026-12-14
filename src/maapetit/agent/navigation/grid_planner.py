"""2D 全景可行走栅格构建、持久化与无切角 A* 全局粗路点规划。

坐标系与 `navigation.map_panorama.IslandPanoramaCache` 严格对齐：
- 统一采用 `north_up_pano_px`（正北朝上全景像素坐标，`scale=0.5` 默认栅格分辨率 `8 px`）。
- 栅格落盘为 `0/255` 灰度 `.png` + 同名 UTF-8 无 BOM `.json` 元数据，100% 本地且人类可直接打开审图。
- `custom_walkable_mask` 参数预留为 Phase D 4 类分割 ONNX 掩膜直插口。
- 8 邻域 A* 严格禁止对角切障碍拐角，supercover 视线抽稀与 RDP 精简均保证线段不穿障碍。
"""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
import heapq
import json
import math
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from maapetit.agent.img_types import Frame, MaskBool, U8Array

GRID_SCHEMA_VERSION: int = 1
_SQRT2: float = math.sqrt(2.0)
_MORPH_KERNEL_3 = np.ones((3, 3), dtype=np.uint8)
_NEIGHBORS_4: tuple[tuple[int, int, float], ...] = (
    (-1, 0, 1.0),
    (1, 0, 1.0),
    (0, -1, 1.0),
    (0, 1, 1.0),
)
_NEIGHBORS_8: tuple[tuple[int, int, float], ...] = _NEIGHBORS_4 + (
    (-1, -1, _SQRT2),
    (-1, 1, _SQRT2),
    (1, -1, _SQRT2),
    (1, 1, _SQRT2),
)


def _resolve_grid_paths(path: Path | str) -> tuple[Path, Path]:
    """统一解析 `.png` 掩膜与同名 `.json` 元数据路径（支持传 `.png`/`.json`/stem）。"""
    p = Path(path)
    low = p.suffix.lower()
    if low == ".png":
        return (p, p.with_suffix(".json"))
    if low == ".json":
        return (p.with_suffix(".png"), p)
    return (p.with_name(f"{p.name}.png"), p.with_name(f"{p.name}.json"))


@dataclass
class TraversableGrid:
    """2D 可行走占用栅格（`walkable`: `uint8`, `0=blocked`, `1=walkable`, shape `(gh, gw)`）。"""

    walkable: U8Array
    resolution_px: int = 8
    pano_w: int = 0
    pano_h: int = 0
    origin_px: tuple[float, float] = (0.0, 0.0)
    inflate_radius_px: int = 10
    coord_frame: str = "north_up_pano_px"
    meta: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        arr = np.asarray(self.walkable)
        if arr.ndim != 2:
            raise ValueError(f"walkable must be 2D, got shape {arr.shape}")
        self.walkable = (arr > 0).astype(np.uint8)
        self.resolution_px = max(1, int(self.resolution_px))
        gh, gw = self.walkable.shape
        if int(self.pano_w) <= 0:
            self.pano_w = int(gw * self.resolution_px)
        else:
            self.pano_w = int(self.pano_w)
        if int(self.pano_h) <= 0:
            self.pano_h = int(gh * self.resolution_px)
        else:
            self.pano_h = int(self.pano_h)
        self.origin_px = (float(self.origin_px[0]), float(self.origin_px[1]))
        self.inflate_radius_px = max(0, int(self.inflate_radius_px))
        self.coord_frame = str(self.coord_frame or "north_up_pano_px")

    @property
    def shape(self) -> tuple[int, int]:
        return (int(self.walkable.shape[0]), int(self.walkable.shape[1]))

    @property
    def walkable_ratio(self) -> float:
        return float(np.mean(self.walkable > 0)) if self.walkable.size > 0 else 0.0

    def px_to_cell(self, x: float, y: float, *, clamp: bool = True) -> tuple[int, int]:
        """将 `north_up_pano_px` `(x, y)` 映射为栅格索引 `(row, col)`。"""
        gh, gw = self.walkable.shape
        res = float(self.resolution_px)
        col = int(math.floor(float(x) / res))
        row = int(math.floor(float(y) / res))
        if clamp and gh > 0 and gw > 0:
            row = max(0, min(gh - 1, row))
            col = max(0, min(gw - 1, col))
        return (row, col)

    def cell_to_px(self, row: int, col: int) -> tuple[float, float]:
        """将栅格索引 `(row, col)` 映射回单元格中心 `north_up_pano_px` `(x, y)`。"""
        res = float(self.resolution_px)
        x = (float(col) + 0.5) * res
        y = (float(row) + 0.5) * res
        if self.pano_w > 0:
            x = min(float(self.pano_w) - 0.5, max(0.0, x))
        if self.pano_h > 0:
            y = min(float(self.pano_h) - 0.5, max(0.0, y))
        return (float(x), float(y))

    def is_walkable_cell(self, row: int, col: int) -> bool:
        gh, gw = self.walkable.shape
        return 0 <= row < gh and 0 <= col < gw and int(self.walkable[row, col]) != 0

    def is_walkable_px(self, x: float, y: float) -> bool:
        """查询全景像素坐标是否可行走（越界直接返回 `False`）。"""
        if not (math.isfinite(float(x)) and math.isfinite(float(y))):
            return False
        if x < 0.0 or y < 0.0 or x >= float(self.pano_w) or y >= float(self.pano_h):
            return False
        row, col = self.px_to_cell(x, y, clamp=False)
        return self.is_walkable_cell(row, col)

    def save(self, path: Path | str) -> tuple[Path, Path]:
        """保存 `.png`（0/255 人类可读灰度图）与同名 `.json` 元数据（UTF-8 无 BOM，兼容中文路径）。"""
        png_path, json_path = _resolve_grid_paths(path)
        png_path.parent.mkdir(parents=True, exist_ok=True)
        img = (self.walkable > 0).astype(np.uint8) * 255
        ok, enc = cv2.imencode(".png", img)
        if not ok or enc is None:
            raise OSError(f"Failed to encode traversable grid PNG: {png_path}")
        gh, gw = self.walkable.shape
        payload: dict[str, Any] = {
            "version": GRID_SCHEMA_VERSION,
            "coord_frame": self.coord_frame,
            "resolution_px": int(self.resolution_px),
            "grid_w": int(gw),
            "grid_h": int(gh),
            "pano_w": int(self.pano_w),
            "pano_h": int(self.pano_h),
            "origin_px": [round(self.origin_px[0], 2) + 0.0, round(self.origin_px[1], 2) + 0.0],
            "inflate_radius_px": int(self.inflate_radius_px),
            "walkable_ratio": round(self.walkable_ratio, 4),
            "meta": dict(self.meta),
        }
        png_path.write_bytes(enc.tobytes())
        json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        return (png_path, json_path)

    @classmethod
    def load(cls, path: Path | str) -> "TraversableGrid":
        """从 `.png` + 同名 `.json` 加载 `TraversableGrid`（兼容中文路径）。"""
        png_path, json_path = _resolve_grid_paths(path)
        if not png_path.is_file():
            raise FileNotFoundError(f"Grid PNG not found: {png_path}")
        if not json_path.is_file():
            raise FileNotFoundError(f"Grid JSON metadata not found: {json_path}")
        data = json.loads(json_path.read_text(encoding="utf-8"))
        if int(data.get("version", 0)) != GRID_SCHEMA_VERSION:
            raise ValueError(f"Unsupported grid schema version: {data.get('version')!r}")
        raw = cv2.imdecode(np.frombuffer(png_path.read_bytes(), dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
        if raw is None or raw.size == 0:
            raise ValueError(f"Failed to decode grid PNG: {png_path}")
        walk = (raw >= 128).astype(np.uint8)
        exp_w = int(data.get("grid_w", walk.shape[1]))
        exp_h = int(data.get("grid_h", walk.shape[0]))
        if walk.shape != (exp_h, exp_w):
            raise ValueError(f"Grid PNG shape {walk.shape} does not match JSON {(exp_h, exp_w)}")
        origin_raw = data.get("origin_px", [0.0, 0.0])
        origin = (
            (float(origin_raw[0]), float(origin_raw[1]))
            if isinstance(origin_raw, (list, tuple)) and len(origin_raw) == 2
            else (0.0, 0.0)
        )
        return cls(
            walkable=walk,
            resolution_px=int(data.get("resolution_px", 8)),
            pano_w=int(data.get("pano_w", walk.shape[1] * int(data.get("resolution_px", 8)))),
            pano_h=int(data.get("pano_h", walk.shape[0] * int(data.get("resolution_px", 8)))),
            origin_px=origin,
            inflate_radius_px=int(data.get("inflate_radius_px", 10)),
            coord_frame=str(data.get("coord_frame", "north_up_pano_px")),
            meta=dict(data.get("meta") or {}),
        )


def _local_relative_luminance(l_chan: Frame, valid: MaskBool) -> Frame:
    """归一化卷积估算局部背景亮度比，抑制实机径向暗角并防止未填黑边拉低边缘参考亮度。"""
    h, w = l_chan.shape[:2]
    sigma = max(11.0, min(48.0, float(min(h, w)) * 0.14))
    lf = l_chan.astype(np.float32)
    vf = valid.astype(np.float32)
    num = cv2.GaussianBlur(lf * vf, (0, 0), sigmaX=sigma, borderType=cv2.BORDER_REPLICATE)
    den = cv2.GaussianBlur(vf, (0, 0), sigmaX=sigma, borderType=cv2.BORDER_REPLICATE)
    bg = np.where(den > 1e-3, num / np.maximum(den, 1e-3), lf)
    return lf / np.maximum(bg, 28.0)


def _heuristic_walkable_mask(pano_bgr: Frame) -> MaskBool:
    """经典 HSV/LAB + 局部亮度归一化启发式分割《星布谷地》`M` 地图可行走像素（`bool`）。"""
    hsv = cv2.cvtColor(pano_bgr, cv2.COLOR_BGR2HSV)
    lab = cv2.cvtColor(pano_bgr, cv2.COLOR_BGR2LAB)
    hh, ss, vv = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]
    ll, lab_b = lab[:, :, 0], lab[:, :, 2]
    b_ch = pano_bgr[:, :, 0].astype(np.int16)
    g_ch = pano_bgr[:, :, 1].astype(np.int16)
    r_ch = pano_bgr[:, :, 2].astype(np.int16)

    # 1. 剔除全景拼接外围未填黑边。
    unfilled = vv < 14
    valid = ~unfilled
    if not np.any(valid):
        return np.zeros(pano_bgr.shape[:2], dtype=bool)

    # 2. 剔除深蓝/青绿海水与内陆河流（避开 H∈[35, 74] 黄绿/翠绿草地）。
    sea_hsv = (hh >= 78) & (hh <= 128) & (ss >= 65) & (vv >= 22)
    water_cool = (b_ch - r_ch >= 22) & (b_ch >= g_ch - 14) & (lab_b <= 118) & (ss >= 45)
    water = sea_hsv | water_cool

    # 3. 结合局部相对亮度剔除暗礁、悬崖阴影、深暗树冠与灰暗高对比岩墙（抗暗角/黄昏/冷夜）。
    l_rel = _local_relative_luminance(ll, valid & (~water))
    too_dark = (vv < 42) | ((l_rel < 0.56) & (vv < 96))
    dark_canopy = (hh >= 42) & (hh <= 84) & (ss >= 95) & (vv < 72)

    gx = cv2.Sobel(ll, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(ll, cv2.CV_32F, 0, 1, ksize=3)
    grad_local = cv2.GaussianBlur(cv2.magnitude(gx, gy), (5, 5), sigmaX=1.2)
    rough_rock = (grad_local >= 88.0) & (ss <= 72) & (vv <= 125) & (l_rel < 0.88)

    walk = valid & (~water) & (~too_dark) & (~dark_canopy) & (~rough_rock)
    walk_u8 = walk.astype(np.uint8)
    # 仅用 3×3 轻量形态学去噪，避免腐蚀掉窄木栈桥或细道路通道。
    walk_u8 = cv2.morphologyEx(walk_u8, cv2.MORPH_OPEN, _MORPH_KERNEL_3, iterations=1)
    walk_u8 = cv2.morphologyEx(walk_u8, cv2.MORPH_CLOSE, _MORPH_KERNEL_3, iterations=1)
    return walk_u8 > 0


def _downsample_walkable_conservative(
    walk_px: MaskBool,
    resolution_px: int,
    *,
    cell_walk_thresh: float = 0.80,
) -> U8Array:
    """按 `floor(x / res)` 精确对齐块均值下采样；格内障碍占比超 20% 即保守封堵以防漏穿细墙。"""
    ph, pw = walk_px.shape[:2]
    res = max(1, int(resolution_px))
    gh = max(1, int(math.ceil(ph / float(res))))
    gw = max(1, int(math.ceil(pw / float(res))))
    pad_h = gh * res - ph
    pad_w = gw * res - pw
    u8 = walk_px.astype(np.uint8)
    if pad_h > 0 or pad_w > 0:
        # 边缘补齐沿用边界可行走状态，避免画布非整倍尺寸时人为制造虚假封边。
        u8 = np.pad(u8, ((0, pad_h), (0, pad_w)), mode="edge")
    blocks = u8.reshape(gh, res, gw, res)
    ratios = blocks.mean(axis=(1, 3))
    return (ratios >= float(cell_walk_thresh)).astype(np.uint8)


def build_traversable_grid_from_panorama(
    pano_bgr: Frame,
    *,
    resolution_px: int = 8,
    inflate_radius_px: int = 10,
    walkable_bounds: tuple[float, float, float, float] | None = None,
    custom_walkable_mask: MaskBool | Frame | None = None,
    origin_px: tuple[float, float] = (0.0, 0.0),
    coord_frame: str = "north_up_pano_px",
    cell_walk_thresh: float = 0.80,
) -> TraversableGrid:
    """从正北全景图（或外部 ONNX 4 类分割掩膜）构建膨胀后的 2D `TraversableGrid`。"""
    if pano_bgr is None or not isinstance(pano_bgr, np.ndarray) or pano_bgr.size == 0 or pano_bgr.ndim < 2:
        raise ValueError("pano_bgr must be a non-empty 2D/3D image")
    ph, pw = pano_bgr.shape[:2]
    res = max(1, int(resolution_px))
    inflate = max(0, int(inflate_radius_px))

    if custom_walkable_mask is not None:
        cm = np.asarray(custom_walkable_mask)
        if cm.ndim == 3:
            cm = cm[:, :, 0]
        if cm.shape[:2] != (ph, pw):
            cm = cv2.resize((cm > 0).astype(np.uint8), (pw, ph), interpolation=cv2.INTER_NEAREST)
        walk_px = cm > 0
        source = "custom_mask"
    else:
        if pano_bgr.ndim != 3 or pano_bgr.shape[2] < 3:
            bgr = cv2.cvtColor(pano_bgr, cv2.COLOR_GRAY2BGR)
        else:
            bgr = pano_bgr
        walk_px = _heuristic_walkable_mask(bgr)
        source = "hsv_lab_heuristic"

    if walkable_bounds is not None and len(walkable_bounds) == 4:
        bx0 = max(0, int(math.floor(float(walkable_bounds[0]))))
        by0 = max(0, int(math.floor(float(walkable_bounds[1]))))
        bx1 = min(pw, int(math.ceil(float(walkable_bounds[2]))))
        by1 = min(ph, int(math.ceil(float(walkable_bounds[3]))))
        clipped = np.zeros((ph, pw), dtype=bool)
        if bx1 > bx0 and by1 > by0:
            clipped[by0:by1, bx0:bx1] = walk_px[by0:by1, bx0:bx1]
        walk_px = clipped

    if inflate > 0 and np.any(walk_px) and not np.all(walk_px):
        # 用欧氏距离变换做精确圆盘障碍膨胀，避免方形 erode 在对角线上过度收窄通道。
        dist = cv2.distanceTransform(walk_px.astype(np.uint8), cv2.DIST_L2, 5)
        walk_inflated = dist > float(inflate)
    else:
        walk_inflated = walk_px

    grid_u8 = _downsample_walkable_conservative(walk_inflated, res, cell_walk_thresh=cell_walk_thresh)
    return TraversableGrid(
        walkable=grid_u8,
        resolution_px=res,
        pano_w=pw,
        pano_h=ph,
        origin_px=origin_px,
        inflate_radius_px=inflate,
        coord_frame=coord_frame,
        meta={"source": source},
    )


def _snap_to_walkable(
    walkable: U8Array,
    row: int,
    col: int,
    radius: int,
) -> tuple[int, int] | None:
    """在 `radius` 格内按欧氏距离由近到远吸附到最近可行走格（用于起终点落入膨胀边距时）。"""
    gh, gw = walkable.shape
    if 0 <= row < gh and 0 <= col < gw and walkable[row, col] != 0:
        return (row, col)
    rad = max(0, int(radius))
    if rad == 0:
        return None
    best: tuple[int, int] | None = None
    best_d2 = rad * rad * 2 + 1
    r0, r1 = max(0, row - rad), min(gh - 1, row + rad)
    c0, c1 = max(0, col - rad), min(gw - 1, col + rad)
    for nr in range(r0, r1 + 1):
        dr = nr - row
        for nc in range(c0, c1 + 1):
            if walkable[nr, nc] == 0:
                continue
            dc = nc - col
            d2 = dr * dr + dc * dc
            if d2 <= rad * rad and (d2 < best_d2 or (d2 == best_d2 and (best is None or (nr, nc) < best))):
                best_d2 = d2
                best = (nr, nc)
    return best


def _has_supercover_los(walkable: U8Array, a: tuple[int, int], b: tuple[int, int]) -> bool:
    """Supercover 栅格视线检测：检查线段触碰的全部格子，对角穿角点时强制双侧邻格均可走。"""
    r0, c0 = a
    r1, c1 = b
    gh, gw = walkable.shape
    if not (0 <= r0 < gh and 0 <= c0 < gw and 0 <= r1 < gh and 0 <= c1 < gw):
        return False
    if walkable[r0, c0] == 0 or walkable[r1, c1] == 0:
        return False
    if a == b:
        return True

    dr = r1 - r0
    dc = c1 - c0
    sr = 1 if dr > 0 else (-1 if dr < 0 else 0)
    sc = 1 if dc > 0 else (-1 if dc < 0 else 0)
    adr, adc = abs(dr), abs(dc)

    # 放大 2 倍整数步进（从格中心 (0.5, 0.5) 出发），避免浮点误差漏判对角穿角点。
    if adr == 0:
        for step in range(1, adc + 1):
            if walkable[r0, c0 + sc * step] == 0:
                return False
        return True
    if adc == 0:
        for step in range(1, adr + 1):
            if walkable[r0 + sr * step, c0] == 0:
                return False
        return True

    r, c = r0, c0
    # 沿参数 t ∈ [0, 1] 逐次跨越网格线：t_r = (2*k+1)/(2*adr), t_c = (2*m+1)/(2*adc)。
    # 交叉乘去分母：比较 (2*kr + 1) * adc 与 (2*kc + 1) * adr。
    t_r = adc
    t_c = adr
    dt_r = 2 * adc
    dt_c = 2 * adr
    while r != r1 or c != c1:
        if t_r < t_c:
            r += sr
            t_r += dt_r
            if walkable[r, c] == 0:
                return False
        elif t_c < t_r:
            c += sc
            t_c += dt_c
            if walkable[r, c] == 0:
                return False
        else:
            # 恰好穿过格角点：禁止对角切障碍拐角，要求两侧正交邻格与目标格同时可行走。
            if walkable[r + sr, c] == 0 or walkable[r, c + sc] == 0 or walkable[r + sr, c + sc] == 0:
                return False
            r += sr
            c += sc
            t_r += dt_r
            t_c += dt_c
    return True


def _simplify_cells_los(walkable: U8Array, cells: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """贪心 supercover 视线抽稀，消除锯齿格步且严格保证连线不穿障碍/不切拐角。"""
    n = len(cells)
    if n <= 2:
        return list(cells)
    out: list[tuple[int, int]] = [cells[0]]
    anchor = 0
    while anchor < n - 1:
        chosen = anchor + 1
        for probe in range(n - 1, anchor + 1, -1):
            if _has_supercover_los(walkable, cells[anchor], cells[probe]):
                chosen = probe
                break
        out.append(cells[chosen])
        anchor = chosen
    return out


def _point_to_segment_dist(
    p: tuple[float, float],
    a: tuple[float, float],
    b: tuple[float, float],
) -> float:
    vx, vy = b[0] - a[0], b[1] - a[1]
    wx, wy = p[0] - a[0], p[1] - a[1]
    seg_len2 = vx * vx + vy * vy
    if seg_len2 <= 1e-9:
        return float(math.hypot(wx, wy))
    t = max(0.0, min(1.0, (wx * vx + wy * vy) / seg_len2))
    return float(math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy)))


def _simplify_cells_rdp_safe(
    grid: TraversableGrid,
    cells: list[tuple[int, int]],
    epsilon_px: float,
) -> list[tuple[int, int]]:
    """带 supercover LOS 守卫的 RDP 抽稀：仅当首尾直线安全无遮挡时才允许合并中间点。"""
    if len(cells) <= 2 or epsilon_px <= 0.0:
        return list(cells)
    a_px = grid.cell_to_px(*cells[0])
    b_px = grid.cell_to_px(*cells[-1])
    max_d = -1.0
    split_i = -1
    for i in range(1, len(cells) - 1):
        d = _point_to_segment_dist(grid.cell_to_px(*cells[i]), a_px, b_px)
        if d > max_d:
            max_d = d
            split_i = i
    if max_d <= epsilon_px and _has_supercover_los(grid.walkable, cells[0], cells[-1]):
        return [cells[0], cells[-1]]
    if split_i <= 0:
        return list(cells)
    left = _simplify_cells_rdp_safe(grid, cells[: split_i + 1], epsilon_px)
    right = _simplify_cells_rdp_safe(grid, cells[split_i:], epsilon_px)
    return left[:-1] + right


def astar_plan(
    grid: TraversableGrid | None,
    start_xy: tuple[float, float],
    goal_xy: tuple[float, float],
    *,
    allow_diagonal: bool = True,
    snap_radius_cells: int = 4,
    clearance_weight: float = 0.35,
    simplify_los: bool = True,
    rdp_epsilon_px: float = 6.0,
) -> list[tuple[float, float]]:
    """在 `TraversableGrid` 上执行无切角 A* 全局规划，返回 `north_up_pano_px` 粗路点列表。

    不可达、`grid is None` 或起终点无法在 `snap_radius_cells` 内吸附到可行走格时返回 `[]`。
    """
    if grid is None or grid.walkable.size == 0:
        return []
    walk = grid.walkable
    gh, gw = walk.shape
    sr_raw, sc_raw = grid.px_to_cell(start_xy[0], start_xy[1], clamp=False)
    gr_raw, gc_raw = grid.px_to_cell(goal_xy[0], goal_xy[1], clamp=False)
    start = _snap_to_walkable(walk, sr_raw, sc_raw, snap_radius_cells)
    goal = _snap_to_walkable(walk, gr_raw, gc_raw, snap_radius_cells)
    if start is None or goal is None:
        return []
    if start == goal:
        return [grid.cell_to_px(*goal)]

    cw = max(0.0, float(clearance_weight))
    penalty: Frame | None = None
    if cw > 0.0 and not np.all(walk):
        # 附加代价严格非负，保持 Octile/Manhattan 启发式可采纳（admissible），轻微偏好宽敞中轴线。
        dist_cells = cv2.distanceTransform(walk, cv2.DIST_L2, 3)
        penalty = (cw / (dist_cells + 0.5)).astype(np.float32)

    neighbors = _NEIGHBORS_8 if allow_diagonal else _NEIGHBORS_4
    gr, gc = goal

    def _heur(r: int, c: int) -> float:
        dr, dc = abs(r - gr), abs(c - gc)
        if allow_diagonal:
            lo, hi = (dr, dc) if dr < dc else (dc, dr)
            return float(hi) + (_SQRT2 - 1.0) * float(lo)
        return float(dr + dc)

    g_score: dict[tuple[int, int], float] = {start: 0.0}
    came_from: dict[tuple[int, int], tuple[int, int]] = {}
    heap: list[tuple[float, float, int, int]] = [(_heur(*start), 0.0, start[0], start[1])]
    closed: set[tuple[int, int]] = set()

    found = False
    while heap:
        _, cur_g, r, c = heapq.heappop(heap)
        node = (r, c)
        if node in closed:
            continue
        if node == goal:
            found = True
            break
        closed.add(node)
        for dr, dc, step_cost in neighbors:
            nr, nc = r + dr, c + dc
            if not (0 <= nr < gh and 0 <= nc < gw) or walk[nr, nc] == 0:
                continue
            # 严格禁止对角切障碍拐角：走 (dr, dc) 必须两个正交邻格同时可行走。
            if dr != 0 and dc != 0 and (walk[r + dr, c] == 0 or walk[r, c + dc] == 0):
                continue
            nb = (nr, nc)
            if nb in closed:
                continue
            extra = float(penalty[nr, nc]) if penalty is not None else 0.0
            ng = cur_g + step_cost + extra
            prev_g = g_score.get(nb)
            if prev_g is None or ng < prev_g:
                g_score[nb] = ng
                came_from[nb] = node
                heapq.heappush(heap, (ng + _heur(nr, nc), ng, nr, nc))

    if not found:
        return []

    cells: list[tuple[int, int]] = [goal]
    cur = goal
    while cur != start:
        cur = came_from[cur]
        cells.append(cur)
    cells.reverse()

    if simplify_los:
        cells = _simplify_cells_los(walk, cells)
    if rdp_epsilon_px > 0.0 and len(cells) > 2:
        cells = _simplify_cells_rdp_safe(grid, cells, float(rdp_epsilon_px))
    return [grid.cell_to_px(r, c) for r, c in cells]


def _min_dist_to_polyline(pos_xy: tuple[float, float], path: Sequence[tuple[float, float]]) -> float:
    if not path:
        return float("inf")
    if len(path) == 1:
        return float(math.hypot(pos_xy[0] - path[0][0], pos_xy[1] - path[0][1]))
    best = float("inf")
    for i in range(len(path) - 1):
        d = _point_to_segment_dist(pos_xy, path[i], path[i + 1])
        if d < best:
            best = d
    return best


class GridPlanner:
    """2D 全景可行走栅格全局规划器（支持偏航重规划与全景缓存元数据联动）。"""

    def __init__(self, grid: TraversableGrid | None = None) -> None:
        self.grid = grid

    @property
    def ready(self) -> bool:
        return self.grid is not None and self.grid.walkable.size > 0

    def plan(
        self,
        start_xy: tuple[float, float],
        goal_xy: tuple[float, float],
        *,
        allow_diagonal: bool = True,
        snap_radius_cells: int = 4,
        clearance_weight: float = 0.35,
        simplify_los: bool = True,
        rdp_epsilon_px: float = 6.0,
    ) -> list[tuple[float, float]]:
        """规划从 `start_xy` 到 `goal_xy` 的全局粗路点（`grid is None` 时返回 `[]`）。"""
        return astar_plan(
            self.grid,
            start_xy,
            goal_xy,
            allow_diagonal=allow_diagonal,
            snap_radius_cells=snap_radius_cells,
            clearance_weight=clearance_weight,
            simplify_los=simplify_los,
            rdp_epsilon_px=rdp_epsilon_px,
        )

    def replan_if_deviated(
        self,
        pos_xy: tuple[float, float],
        goal_xy: tuple[float, float],
        current_path: Sequence[tuple[float, float]],
        *,
        max_deviation_px: float = 36.0,
        allow_diagonal: bool = True,
        snap_radius_cells: int = 4,
        clearance_weight: float = 0.35,
        simplify_los: bool = True,
        rdp_epsilon_px: float = 6.0,
    ) -> tuple[bool, list[tuple[float, float]]]:
        """当当前位置偏离现有路径超过 `max_deviation_px` 或终点变化时触发重规划。"""
        if self.grid is None or self.grid.walkable.size == 0:
            return (False, [])
        res = float(self.grid.resolution_px)
        base_goal_tol = max(float(max_deviation_px), res * 2.0)
        goal_changed = False
        if len(current_path) > 0:
            if self.grid.is_walkable_px(goal_xy[0], goal_xy[1]):
                goal_changed = math.hypot(current_path[-1][0] - goal_xy[0], current_path[-1][1] - goal_xy[1]) > base_goal_tol
            else:
                # 终点落在膨胀边距/障碍内时按吸附后的可行走格中心比对，避免吸附距离 > base_goal_tol 引发每帧误重规划。
                gr_raw, gc_raw = self.grid.px_to_cell(goal_xy[0], goal_xy[1], clamp=False)
                snapped = _snap_to_walkable(self.grid.walkable, gr_raw, gc_raw, snap_radius_cells)
                if snapped is None:
                    goal_changed = True
                else:
                    sx, sy = self.grid.cell_to_px(*snapped)
                    goal_changed = math.hypot(current_path[-1][0] - sx, current_path[-1][1] - sy) > base_goal_tol
        need_replan = (
            len(current_path) == 0
            or _min_dist_to_polyline(pos_xy, current_path) > float(max_deviation_px)
            or goal_changed
        )
        if not need_replan:
            return (False, [(float(x), float(y)) for x, y in current_path])
        new_path = self.plan(
            pos_xy,
            goal_xy,
            allow_diagonal=allow_diagonal,
            snap_radius_cells=snap_radius_cells,
            clearance_weight=clearance_weight,
            simplify_los=simplify_los,
            rdp_epsilon_px=rdp_epsilon_px,
        )
        return (True, new_path)

    @staticmethod
    def save_for_panorama(
        pano_cache: Any,
        grid: TraversableGrid,
        *,
        filename: str | None = None,
    ) -> Path:
        """保存栅格到全景缓存目录，并写回 `traversable_grid_path` 与 `grid_resolution_px`。"""
        cache_dir = Path(pano_cache.cache_dir)
        stem = str(getattr(getattr(pano_cache, "config", None), "cache_stem", "pano"))
        target = cache_dir / (filename if filename else f"{stem}_grid.png")
        png_path, _ = grid.save(target)
        # 优先存相对 cache_dir 的文件名，保证整个 cache 目录拷贝/热部署后路径依然有效。
        try:
            rel_str = png_path.relative_to(cache_dir).as_posix()
        except ValueError:
            rel_str = str(png_path)
        meta = getattr(pano_cache, "meta", None)
        if isinstance(meta, dict):
            meta["traversable_grid_path"] = rel_str
            meta["grid_resolution_px"] = int(grid.resolution_px)
            meta_path = getattr(pano_cache, "meta_path", None)
            if meta_path is not None and meta:
                mp = Path(meta_path)
                mp.parent.mkdir(parents=True, exist_ok=True)
                mp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        return png_path

    @staticmethod
    def load_for_panorama(pano_cache: Any) -> TraversableGrid | None:
        """按 `pano_cache.meta["traversable_grid_path"]` 加载对应 `TraversableGrid`，缺失返回 `None`。"""
        meta = getattr(pano_cache, "meta", None)
        if not isinstance(meta, dict):
            return None
        raw_path = meta.get("traversable_grid_path")
        if not raw_path:
            return None
        p = Path(str(raw_path))
        if not p.is_absolute():
            p = Path(pano_cache.cache_dir) / p
        try:
            return TraversableGrid.load(p)
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            return None


__all__ = [
    "GRID_SCHEMA_VERSION",
    "GridPlanner",
    "TraversableGrid",
    "astar_plan",
    "build_traversable_grid_from_panorama",
]
