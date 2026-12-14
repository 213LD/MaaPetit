"""把游戏缓存（B）附加到平面 M 图（A）上，提供确定的世界栅格与米制尺度。

为什么不做成独立底图：BTID/NVDB 只有地形/导航，没有树木与可识别地标；单独用它
替换截图底图会让砍树识别失去目标。这里保留 A 的图像，只把 B 的 208×144、0.6m
世界栅格写进 meta，用于速度换算、地形校验和后续 A* 的精确不可通行区。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

import cv2
import numpy as np

from maapetit.agent.img_types import Frame
from .flat_map import (
    ChunkGrid, FlatMapBundle, _MAX_CHUNK_PERIOD_PX, _fit_axis_lattice,
    materialize_lattice_lines, rectify_to_square_chunks,
)
from .game_cache import (
    GameCacheSet, GameCacheWorld, WorldGrid, default_game_cache_root,
    discover_game_cache,
)

_WORLD_CHUNK_SIZE = 16
_DEFAULT_SCENE = 2


def _nav_mtime_ns(cache_set: GameCacheSet) -> int:
    if cache_set.nav_path is None:
        return 0
    try:
        return int(cache_set.nav_path.stat().st_mtime_ns)
    except OSError:
        return 0


def select_cache_set(
    root: Path | str | None = None,
    *,
    uid: str = "",
    scene: int | None = _DEFAULT_SCENE,
    map_id: int | None = None,
) -> GameCacheSet | None:
    """按显式 uid/scene/map 或“图层完整度 + 最新 navmesh 修改时间 + 文件体积”选一个缓存集。"""
    sets = discover_game_cache(default_game_cache_root() if root is None else root)
    candidates = [s for s in sets if s.nav_path is not None and s.btid_paths]
    if uid:
        candidates = [s for s in candidates if s.uid == str(uid)]
    if scene is not None:
        candidates = [s for s in candidates if s.scene == int(scene)]
    if map_id is not None:
        candidates = [s for s in candidates if s.map_id == int(map_id)]
    if not candidates:
        return None
    return max(
        candidates,
        key=lambda s: (len(s.btid_paths), _nav_mtime_ns(s), s.summarize()["btid_bytes"], s.map_id),
    )


def align_chunk_grid_to_world(
    bgr: Frame,
    base_grid: ChunkGrid,
    world: GameCacheWorld,
    *,
    valid_mask: Frame | None = None,
) -> tuple[ChunkGrid, tuple[int, int], float]:
    """把 M 图实测 16×16 区块晶格与完整 `GameCacheWorld`（含北部扩建区块）做逐区块锁定 + 逐格（0.6 m）核验。

    返回 `(aligned_grid, (residual_col_cells, residual_row_cells), best_score)`：
    - 锁定后的 `aligned_grid` 区块数恒等于 `(world.grid.width // 16, world.grid.height // 16)`，绝不遗漏北部/东部/南部边缘区块；
    - 画布内已实测到的绿线保留亚像素峰值，相机止点外侧用晶格线性回归严丝合缝补齐。
    """
    cs = int(base_grid.chunk_size)
    target_cx = int(world.grid.width // cs)
    target_cy = int(world.grid.height // cs)
    if target_cx < 2 or target_cy < 2 or bgr is None or bgr.size == 0:
        return base_grid, (0, 0), 0.0

    h, w = bgr.shape[:2]
    period_min = min(220.0, max(110.0, min(h, w) / 14.0))
    img_f = bgr.astype(np.float32)
    b, g, r = img_f[:, :, 0], img_f[:, :, 1], img_f[:, :, 2]
    green = g + 0.45 * r - 1.45 * b
    blurred = cv2.GaussianBlur(green, (0, 0), 9.0)
    gmask = ((green - blurred) > 10.0) & (g > b + 8.0) & (g > r + 6.0)
    fit_x = _fit_axis_lattice(gmask.mean(axis=0), period_min, _MAX_CHUNK_PERIOD_PX)
    fit_y = _fit_axis_lattice(gmask.mean(axis=1), period_min, _MAX_CHUNK_PERIOD_PX)
    if fit_x is None or fit_y is None:
        return base_grid, (0, 0), 0.0

    idx_x, dx, ix0 = fit_x
    idx_y, dy, iy0 = fit_y
    k_ref = int(round((base_grid.x_lines[0] - ix0) / dx))
    m_ref = int(round((base_grid.y_lines[0] - iy0) / dy))

    pad_c = 2
    wide_xs = materialize_lattice_lines(idx_x, dx, ix0, k_ref - pad_c, k_ref + target_cx + pad_c)
    wide_ys = materialize_lattice_lines(idx_y, dy, iy0, m_ref - pad_c, m_ref + target_cy + pad_c)
    wide_cg = ChunkGrid(tuple(wide_xs), tuple(wide_ys), dx, dy, cs)

    # 先中值滤除 16×16 荧光绿区块线，防止网格线伪梯度干扰海面采样与结构边互相关。
    gmask_dil = cv2.dilate(gmask.astype(np.uint8), np.ones((3, 3), dtype=np.uint8)) > 0
    bgr_clean = np.where(gmask_dil[:, :, None], cv2.medianBlur(bgr, 5), bgr)
    rect4, val4 = rectify_to_square_chunks(bgr_clean, wide_cg, cell_px=4, valid_mask=valid_mask)
    cell_bgr = cv2.resize(rect4, (wide_cg.cells_x, wide_cg.cells_y), interpolation=cv2.INTER_AREA)
    cell_val = cv2.resize(val4, (wide_cg.cells_x, wide_cg.cells_y), interpolation=cv2.INTER_NEAREST) > 0

    gray4 = cv2.cvtColor(rect4, cv2.COLOR_BGR2GRAY).astype(np.float32)
    grad4 = np.hypot(cv2.Sobel(gray4, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(gray4, cv2.CV_32F, 0, 1, ksize=3))
    grad_cell = cv2.resize(grad4, (wide_cg.cells_x, wide_cg.cells_y), interpolation=cv2.INTER_AREA)
    p95 = float(np.percentile(grad_cell[cell_val], 95)) if np.any(cell_val) else 1.0
    grad_norm = np.where(cell_val, np.clip(grad_cell / max(1e-6, p95), 0.0, 1.5), 0.0)

    # 光照无关的自适应海面分割：从有效画布外围低梯度海面环带提取当前时段（正午/黄昏/夜晚）真实海面 Lab 色。
    inner_val = cv2.erode(cell_val.astype(np.uint8), np.ones((13, 13), dtype=np.uint8)) > 0
    rim_mask = cell_val & (~inner_val)
    if np.any(rim_mask):
        rim_grad_q65 = float(np.percentile(grad_norm[rim_mask], 65))
        flat_rim = rim_mask & (grad_norm <= max(0.18, rim_grad_q65))
        if not np.any(flat_rim):
            flat_rim = rim_mask
        cell_lab = cv2.cvtColor(cell_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
        sea_lab = np.median(cell_lab[flat_rim], axis=0)
        lab_dist = np.linalg.norm(cell_lab - sea_lab[None, None, :], axis=2)
        rim_d75 = float(np.percentile(lab_dist[flat_rim], 75))
        sea_thr = max(14.0, min(30.0, rim_d75 * 1.45 + 6.0))
        vis_water = (lab_dist <= sea_thr) & (grad_norm <= 0.35)
    else:
        hsv = cv2.cvtColor(cell_bgr, cv2.COLOR_BGR2HSV)
        vis_water = (hsv[:, :, 0] >= 60) & (hsv[:, :, 0] <= 132) & (hsv[:, :, 1] >= 40) & (grad_norm <= 0.35)
    vis_land = cell_val & (~vis_water)

    # 构建缓存世界栅格的陆地轮廓与悬崖/河岸/海岸结构边。
    layers = world.layers
    raw_beach = layers["Beach"].mask if "Beach" in layers else np.zeros((world.grid.height, world.grid.width), dtype=bool)
    catching = layers["SeaCatchingArea"].mask if "SeaCatchingArea" in layers else np.zeros_like(raw_beach)
    nav_h = np.asarray(world.nav.height, dtype=np.float32)
    nav_cov = np.asarray(world.nav.coverage, dtype=np.float32)
    beach = raw_beach & (~(catching & np.isfinite(nav_h) & (nav_h < -0.22)))
    coast = beach | catching
    ev = np.zeros_like(raw_beach)
    for lname in ("OpenArea", "RiverBank", "Cliff", "Farmland", "Fishing"):
        if lname in layers:
            ev |= layers[lname].mask
    gt_land = beach | ((((nav_cov >= 0.35) & np.isfinite(nav_h) & (nav_h >= -0.05)) | ev) & (~coast))
    pad_gt = np.ones((world.grid.height + 2, world.grid.width + 2), dtype=np.uint8)
    pad_gt[1:-1, 1:-1] = (~gt_land).astype(np.uint8)
    cv2.floodFill(pad_gt, np.zeros((world.grid.height + 4, world.grid.width + 4), dtype=np.uint8), (0, 0), (2,))
    gt_island = pad_gt[1:-1, 1:-1] != 2
    coast_edge = cv2.morphologyEx(gt_island.astype(np.uint8), cv2.MORPH_GRADIENT, np.ones((3, 3), dtype=np.uint8)) > 0
    gt_struct = coast_edge.copy()
    for lname in ("Cliff", "RiverBank", "Fishing", "Farmland"):
        if lname in layers:
            gt_struct |= layers[lname].mask
    non_struct = ~gt_struct

    def _window_alignment_score(r0: int, c0: int) -> float:
        v_sub = cell_val[r0 : r0 + gh, c0 : c0 + gw]
        cov = float(np.mean(v_sub))
        if cov < 0.45:
            return -1.0
        l_sub = vis_land[r0 : r0 + gh, c0 : c0 + gw]
        # 严格对完整 gt_island 计算全岛 IoU（禁止用 `& v_sub` 截断真值，防止靠越界裁掉海面作弊偏移）。
        inter = int(np.logical_and(l_sub, gt_island).sum())
        union = int(np.logical_or(l_sub, gt_island).sum())
        iou = inter / max(1, union)
        g_sub = grad_norm[r0 : r0 + gh, c0 : c0 + gw]
        edge_pos = float(g_sub[gt_struct].mean()) if np.any(gt_struct) else 0.0
        edge_neg = float(g_sub[non_struct].mean()) if np.any(non_struct) else 0.0
        return iou + 0.35 * (edge_pos - edge_neg) + 0.15 * cov

    gh, gw = world.grid.height, world.grid.width
    best_score = -1.0
    best_dk, best_dm = 0, 0
    for dk in range(-pad_c, pad_c + 1):
        c0 = (pad_c + dk) * cs
        if c0 < 0 or c0 + gw > wide_cg.cells_x:
            continue
        for dm in range(-pad_c, pad_c + 1):
            r0 = (pad_c + dm) * cs
            if r0 < 0 or r0 + gh > wide_cg.cells_y:
                continue
            score = _window_alignment_score(r0, c0)
            if score > best_score:
                best_score = score
                best_dk, best_dm = dk, dm

    if best_score < 0.0:
        return base_grid, (0, 0), 0.0

    # 在最优区块位置周围 ±4 格做逐格（0.6 m）微移核验，确认 0 格残差。
    win_c0 = (pad_c + best_dk) * cs
    win_r0 = (pad_c + best_dm) * cs
    best_sub_score = -1.0
    res_dc, res_dr = 0, 0
    for dc in range(-4, 5):
        c0 = win_c0 + dc
        if c0 < 0 or c0 + gw > wide_cg.cells_x:
            continue
        for dr in range(-4, 5):
            r0 = win_r0 + dr
            if r0 < 0 or r0 + gh > wide_cg.cells_y:
                continue
            sc = _window_alignment_score(r0, c0)
            if sc > best_sub_score:
                best_sub_score = sc
                res_dc, res_dr = dc, dr

    aligned_xs = materialize_lattice_lines(idx_x, dx, ix0, k_ref + best_dk, k_ref + best_dk + target_cx)
    aligned_ys = materialize_lattice_lines(idx_y, dy, iy0, m_ref + best_dm, m_ref + best_dm + target_cy)
    return ChunkGrid(tuple(aligned_xs), tuple(aligned_ys), dx, dy, cs), (res_dc, res_dr), round(best_score, 5)


def world_grid_meta(grid: WorldGrid) -> dict[str, Any]:
    return {
        "gx_min": int(grid.gx_min),
        "gz_min": int(grid.gz_min),
        "width": int(grid.width),
        "height": int(grid.height),
        "meters_per_cell": float(grid.meters_per_cell),
        "origin_gx": float(grid.origin_gx),
        "origin_gz": float(grid.origin_gz),
        "chunk_size": _WORLD_CHUNK_SIZE,
        "chunks_x": int(grid.width // _WORLD_CHUNK_SIZE),
        "chunks_y": int(grid.height // _WORLD_CHUNK_SIZE),
    }


def attach_game_cache(
    bundle: FlatMapBundle,
    root: Path | str | None = None,
    *,
    uid: str = "",
    scene: int | None = _DEFAULT_SCENE,
    map_id: int | None = None,
    grid: WorldGrid | None = None,
) -> tuple[FlatMapBundle, GameCacheWorld, GameCacheSet]:
    """读取缓存并附加到 bundle；网格 chunk 数不匹配时拒绝，避免错位。"""
    chosen = select_cache_set(root, uid=uid, scene=scene, map_id=map_id)
    if chosen is None:
        raise FileNotFoundError(f"未找到可用的 BTID/NVDB 缓存：{root or default_game_cache_root()}")
    world = chosen.to_world_grid(grid=grid, samples=1)
    expected_x = world.grid.width // _WORLD_CHUNK_SIZE
    expected_y = world.grid.height // _WORLD_CHUNK_SIZE
    if bundle.grid is None:
        raise ValueError("平面图缺少区块网格，无法附加游戏缓存。")
    got_x, got_y = bundle.grid.chunks_x, bundle.grid.chunks_y
    if (got_x, got_y) != (expected_x, expected_y):
        raise ValueError(
            f"平面图区块 {got_x}×{got_y} 与缓存世界栅格 {expected_x}×{expected_y} 不一致；"
            "请确认扫描的是整岛且未裁掉边缘。"
        )
    bundle.cell_meters = float(world.grid.meters_per_cell)
    meta = world_grid_meta(world.grid)
    meta.update({
        "uid": chosen.uid,
        "scene": chosen.scene,
        "map_id": chosen.map_id,
        "prefix": chosen.prefix,
        "layers": sorted(world.layers),
        "polygons": world.polygon_count,
        "nav_coverage": round(world.nav_coverage, 6),
    })
    bundle.registration["world_grid"] = meta
    bundle.registration["game_cache"] = {
        "root": str(chosen.root), "uid": chosen.uid,
        "scene": chosen.scene, "map_id": chosen.map_id,
        "layers": sorted(world.layers),
    }
    mpp = float(world.grid.meters_per_cell) / max(bundle.grid.cell_width_px, 1e-6)
    bundle.registration["meters_per_pixel"] = mpp
    return bundle, world, chosen


def flat_cell_to_world(
    cell_x: float,
    cell_y: float,
    grid: WorldGrid,
    *,
    chunk_size: int = _WORLD_CHUNK_SIZE,
) -> tuple[float, float]:
    """平面图连续 cell → 世界米制 `(x, z)`；y 轴按 WorldGrid 的南向翻转。"""
    col = float(cell_x)
    row = float(cell_y)
    gx = float(grid.gx_min) + col
    gz = float(grid.gz_min + grid.height - 1) - row
    x = (gx - float(grid.origin_gx)) * float(grid.meters_per_cell)
    z = (gz - float(grid.origin_gz)) * float(grid.meters_per_cell)
    return x, z


def build_cache_bundle(
    root: Path | str | None = None,
    *,
    uid: str = "",
    scene: int | None = _DEFAULT_SCENE,
    map_id: int | None = None,
    cell_px: int = 16,
    grid: WorldGrid | None = None,
) -> tuple[FlatMapBundle, GameCacheWorld, GameCacheSet]:
    """仅用游戏缓存渲染一张世界栅格底图（B 的独立地图源）。

    缓存没有树木/地标，所以这张图只承担地形、不可通行区与米制坐标；树木识别
    仍由 A（截图平面图）负责。网格线按 16 cell 画，保持与 A 的 ChunkGrid 同构。
    """
    chosen = select_cache_set(root, uid=uid, scene=scene, map_id=map_id)
    if chosen is None:
        raise FileNotFoundError(f"未找到可用的 BTID/NVDB 缓存：{root or default_game_cache_root()}")
    world = chosen.to_world_grid(grid=grid, samples=1)
    px = max(1, int(cell_px))
    height, width = world.grid.height * px, world.grid.width * px
    image = np.full((height, width, 3), (62, 58, 50), dtype=np.uint8)
    # 图层按从大到小覆盖：先铺大区域，再用窄条带覆盖边缘。
    palette = {
        "OpenArea": (86, 138, 86),
        "Beach": (150, 205, 225),
        "Cliff": (112, 112, 122),
        "RiverBank": (166, 142, 102),
        "Fishing": (150, 130, 90),
        "SeaCatchingArea": (180, 190, 126),
    }
    for name, color in palette.items():
        layer = world.layers.get(name)
        if layer is None or not layer.mask.size:
            continue
        mask = np.repeat(np.repeat(layer.mask, px, axis=0), px, axis=1)
        image[mask] = color
    # 导航覆盖用一层很淡的提亮，便于区分“有地形但不可走”。
    cov = world.nav.coverage
    if cov.size and cov.shape == (world.grid.height, world.grid.width):
        cov_big = np.repeat(np.repeat(cov > 0.0, px, axis=0), px, axis=1)
        image[cov_big] = np.clip(image[cov_big].astype(np.int16) + 18, 0, 255).astype(np.uint8)
    xs = tuple(float(i * _WORLD_CHUNK_SIZE * px) for i in range(grid_count_x(world.grid) + 1))
    ys = tuple(float(i * _WORLD_CHUNK_SIZE * px) for i in range(grid_count_y(world.grid) + 1))
    _draw_grid(image, xs, ys)
    chunk_grid = ChunkGrid(xs, ys, _WORLD_CHUNK_SIZE * px, _WORLD_CHUNK_SIZE * px, _WORLD_CHUNK_SIZE)
    meta = world_grid_meta(world.grid)
    meta.update({
        "uid": chosen.uid, "scene": chosen.scene, "map_id": chosen.map_id,
        "prefix": chosen.prefix, "layers": sorted(world.layers),
        "polygons": world.polygon_count, "nav_coverage": round(world.nav_coverage, 6),
    })
    bundle = FlatMapBundle(
        image, chunk_grid, float(world.grid.meters_per_cell),
        registration={
            "map_source": "game_cache", "world_grid": meta,
            "game_cache": {"root": str(chosen.root), "uid": chosen.uid,
                            "scene": chosen.scene, "map_id": chosen.map_id,
                            "layers": sorted(world.layers)},
            "meters_per_pixel": float(world.grid.meters_per_cell) / (chunk_grid.cell_width_px),
        },
        source=f"game_cache:{chosen.prefix}",
    )
    return bundle, world, chosen


def grid_count_x(grid: WorldGrid) -> int:
    return int(grid.width // _WORLD_CHUNK_SIZE)


def grid_count_y(grid: WorldGrid) -> int:
    return int(grid.height // _WORLD_CHUNK_SIZE)


def _draw_grid(image: Frame, xs: tuple[float, ...], ys: tuple[float, ...]) -> None:
    h, w = image.shape[:2]
    for x in xs:
        cv2.line(image, (int(round(x)), 0), (int(round(x)), h - 1), (0, 210, 0), 1)
    for y in ys:
        cv2.line(image, (0, int(round(y))), (w - 1, int(round(y))), (0, 210, 0), 1)


__all__ = [
    "align_chunk_grid_to_world", "attach_game_cache", "build_cache_bundle",
    "flat_cell_to_world", "select_cache_set", "world_grid_meta",
]
