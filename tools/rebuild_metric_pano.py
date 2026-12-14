"""P5 离线工具：把 island 缓存的拼接 pano 重建为“Sim(2) 平差 + 方位等距”度规底图。

只读 `cache_dir/pano_rect.png` 与 `cache_dir/pano_meta.json`，输出**新文件**
`pano_metric.png` / `pano_metric_meta.json`；绝不覆盖 `pano_rect.png` / `pano_meta.json`。
这是 opt-in 的离线原型，不接入默认导航链路。用法：

    uv run python tools/rebuild_metric_pano.py --cache "cache/islands/<island_id>"

假设与局限见 `agent/navigation/_panorama_sim2.py` 模块 docstring。
"""
from __future__ import annotations

import argparse
from datetime import datetime
import hashlib
import json
import math
from pathlib import Path
import sys
import time
from typing import Any, Sequence

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
for _p in (str(ROOT), str(ROOT / "agent")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from maapetit.agent.img_types import Frame  # noqa: E402
from maapetit.agent.navigation._panorama_sim2 import (  # noqa: E402
    AEProjectionInfo,
    ae_pixel_to_pano,
    ae_to_world,
    detect_tile_overlaps,
    pano_to_ae_pixel,
    refine_tile_sim2,
    resample_pano_to_ae,
    world_to_ae,
)

DEFAULT_PANO = "pano_rect.png"
DEFAULT_META = "pano_meta.json"
DEFAULT_OUT_PANO = "pano_metric.png"
DEFAULT_OUT_META = "pano_metric_meta.json"
# 明确禁止的输出名：即使调用方误写 --out-pano 也不允许覆盖原始缓存。
FORBIDDEN_NAMES = {DEFAULT_PANO, DEFAULT_META, "pano_metric.png.tmp", "pano_metric_meta.json.tmp"}

ASSUMPTIONS = (
    "meta.unwarp 的等距圆柱参数被提升为全图 model chart；逐块独立展平残余不由本投影修复。",
    "Sim(2) 平差固定根瓦片 (θ,s,t)，只恢复每块相似变换；6-DOF 剪切被投影到最近相似变换。",
    "AE 以 walkable_bounds 中点为岛心，ρ=Rσ；σ≤25° 内径向精确、切向误差约 3.24%。",
    "pano_metric.png 是 pano_rect.png 的 AE 重采样；Sim(2) 变换写入 meta 供下游重新拼接用。",
)


def _read_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8-sig") as fp:
        data = json.load(fp)
    if not isinstance(data, dict):
        raise ValueError(f"meta must be a JSON object: {path}")
    return data


def _write_json(path: Path, data: Any) -> None:
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    path.write_text(text, encoding="utf-8", newline="\n")


def imread_bgr(path: Path) -> Frame:
    """OpenCV 的 `imread` 在 Windows 中文路径会失败，统一走 `imdecode`。"""
    import cv2

    raw = np.frombuffer(path.read_bytes(), dtype=np.uint8)
    img = cv2.imdecode(raw, cv2.IMREAD_COLOR)
    if img is None or getattr(img, "size", 0) == 0:
        raise ValueError(f"cannot decode image: {path}")
    return img


def imwrite_png(path: Path, img: Frame) -> None:
    import cv2

    ok, enc = cv2.imencode(".png", img)
    if not ok or enc is None:
        raise ValueError(f"cannot encode png: {path}")
    path.write_bytes(enc.tobytes())


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]


def parse_tile_transforms(meta: dict[str, Any]) -> dict[int, Frame]:
    raw = meta.get("tile_transforms")
    if not isinstance(raw, dict) or len(raw) < 2:
        raise ValueError("pano_meta.json 缺少 tile_transforms（至少 2 块）")
    out: dict[int, Frame] = {}
    for key, val in raw.items():
        arr = np.asarray(val, dtype=np.float64)
        if arr.shape not in ((2, 3), (3, 3)):
            raise ValueError(f"tile {key}: expected 2x3/3x3 transform, got {arr.shape}")
        out[int(key)] = arr
    return out


def _resolve_output(out_dir: Path, name: str) -> Path:
    p = Path(name)
    return p if p.is_absolute() else (out_dir / p)


def _assert_safe_target(target: Path, inputs: Sequence[Path], *, force: bool) -> None:
    tgt = target.resolve()
    for src in inputs:
        if tgt == src.resolve():
            raise ValueError(f"拒绝覆盖原始缓存文件: {target}")
    if tgt.name in FORBIDDEN_NAMES:
        raise ValueError(f"输出名与原始/临时文件冲突: {tgt.name}")
    if tgt.exists() and not force:
        raise FileExistsError(f"输出已存在（用 --force 覆盖派生文件）: {target}")


def _roundtrip_error_px(info: Any, pano_w: int, pano_h: int) -> float:
    pts = [(0.0, 0.0), (pano_w - 1.0, 0.0), (0.0, pano_h - 1.0),
           (pano_w - 1.0, pano_h - 1.0), (pano_w * 0.5, pano_h * 0.5)]
    worst = 0.0
    for x, y in pts:
        col, row = pano_to_ae_pixel(x, y, info)
        x2, y2 = ae_pixel_to_pano(col, row, info)
        worst = max(worst, math.hypot(x2 - x, y2 - y))
    return worst


def island_center_pano(meta: dict[str, Any]) -> tuple[float, float]:
    """岛心优先取 `walkable_bounds` 中点（陆地），否则退化为画布中心。"""
    wb = meta.get("walkable_bounds")
    try:
        if wb is not None and len(wb) >= 4:
            x0, y0, x1, y1 = (float(wb[k]) for k in range(4))
            if x1 > x0 + 10.0 and y1 > y0 + 10.0:
                return ((x0 + x1) * 0.5, (y0 + y1) * 0.5)
    except Exception:
        pass
    return (float(meta.get("canvas_w") or 0.0) * 0.5, float(meta.get("canvas_h") or 0.0) * 0.5)


def summarize_sim2_jacobian(
    transforms: dict[int, Frame], meta: dict[str, Any], *, grid_w: int = 24, grid_h: int = 16,
    y_speed_scale: float = 1.0,
) -> dict[str, Any]:
    """`J_grid` 摘要（契约 §2.2）：按最近瓦片中心取 `A_i @ diag(1, y_speed_scale)` 的奇异值。"""
    cw, ch = int(meta.get("canvas_w") or 1), int(meta.get("canvas_h") or 1)
    tw, th = float(meta.get("tile_w") or 1120.0), float(meta.get("tile_h") or 535.0)
    nodes = sorted(int(k) for k in transforms)
    if not nodes or cw <= 1 or ch <= 1:
        return {"grid_w": 0, "grid_h": 0, "tiles": len(nodes), "note": "empty transforms or canvas"}
    centers = np.asarray([np.asarray(transforms[n])[:2, :2] @ np.array([tw * 0.5, th * 0.5])
                          + np.asarray(transforms[n])[:2, 2] for n in nodes])
    gw, gh = max(2, int(grid_w)), max(2, int(grid_h))
    aniso, scales = [], []
    for gy in range(gh):
        for gx in range(gw):
            x, y = (gx + 0.5) * cw / gw, (gy + 0.5) * ch / gh
            n = int(np.argmin(np.hypot(centers[:, 0] - x, centers[:, 1] - y)))
            sv = np.linalg.svd(np.asarray(transforms[nodes[n]])[:2, :2] @ np.diag([1.0, y_speed_scale]),
                               compute_uv=False)
            hi, lo = float(max(sv)), float(max(1e-9, min(sv)))
            aniso.append(hi / lo)
            scales.append(math.sqrt(hi * lo))
    a_arr, s_arr = np.asarray(aniso), np.asarray(scales)
    return {
        "grid_w": gw, "grid_h": gh, "tiles": len(nodes), "y_speed_scale": round(float(y_speed_scale), 6),
        "anisotropy_p50": round(float(np.percentile(a_arr, 50)), 6),
        "anisotropy_p95": round(float(np.percentile(a_arr, 95)), 6),
        "anisotropy_max": round(float(np.max(a_arr)), 6),
        "scale_p50": round(float(np.percentile(s_arr, 50)), 6),
        "scale_p95": round(float(np.percentile(s_arr, 95)), 6),
        "note": "J = A_i[:2,:2] @ diag(1, y_speed_scale)，按最近瓦片中心取主导块",
    }


def summarize_ae_metric(info: AEProjectionInfo, *, grid: int = 16, sigma_max_deg: float = 25.0) -> dict[str, Any]:
    """抽样验证 AE 输出图的局部度规各向异性（`σ≤25°` 应 <1.035；理论值 σ/sinσ=1.0324）。"""
    w, h, n = int(info.width), int(info.height), max(2, int(grid))
    x0, y0, radius, clat, clon = info.x0_east_px, info.y0_north_px, info.radius_px, info.center_lat_deg, info.center_lon_deg
    aniso, sigmas, scales, eps_deg = [], [], [], 1e-4
    eps = math.radians(eps_deg)
    for gy in range(n):
        for gx in range(n):
            xe, yn = x0 + (gx + 0.5) * w / n, y0 - (gy + 0.5) * h / n
            sigma_deg = math.degrees(math.hypot(xe, yn) / radius)
            if sigma_deg > float(sigma_max_deg):
                continue
            lat, lon = ae_to_world(xe, yn, center_lat_deg=clat, center_lon_deg=clon, radius_px=radius)
            cos_lat = math.cos(math.radians(lat))
            if cos_lat < 1e-6:
                continue
            x_e, y_e = world_to_ae(lat, lon + eps_deg, center_lat_deg=clat, center_lon_deg=clon, radius_px=radius)
            x_w, y_w = world_to_ae(lat, lon - eps_deg, center_lat_deg=clat, center_lon_deg=clon, radius_px=radius)
            x_n, y_n = world_to_ae(lat + eps_deg, lon, center_lat_deg=clat, center_lon_deg=clon, radius_px=radius)
            x_s, y_s = world_to_ae(lat - eps_deg, lon, center_lat_deg=clat, center_lon_deg=clon, radius_px=radius)
            jac = np.array([[(x_e - x_w) / (2.0 * eps * cos_lat), (x_n - x_s) / (2.0 * eps)],
                            [(y_e - y_w) / (2.0 * eps * cos_lat), (y_n - y_s) / (2.0 * eps)]])
            sv = np.linalg.svd(jac, compute_uv=False)
            hi, lo = float(max(sv)), float(max(1e-9, min(sv)))
            aniso.append(hi / lo)
            scales.append(math.sqrt(hi * lo))
            sigmas.append(sigma_deg)
    if not aniso:
        return {"samples": 0, "sigma_limit_deg": round(float(sigma_max_deg), 3)}
    a_arr, s_arr, sg = np.asarray(aniso), np.asarray(scales), np.asarray(sigmas)
    return {
        "samples": int(a_arr.size), "sigma_max_deg": round(float(sg.max()), 4),
        "sigma_limit_deg": round(float(sigma_max_deg), 3),
        "anisotropy_p50": round(float(np.percentile(a_arr, 50)), 6),
        "anisotropy_p95": round(float(np.percentile(a_arr, 95)), 6),
        "anisotropy_max": round(float(np.max(a_arr)), 6),
        "scale_p50_px_per_rad": round(float(np.percentile(s_arr, 50)), 4),
        "note": "AE 切向/径向 = σ/sinσ；σ≤25° 时理论 1.0324",
    }


def run_rebuild(
    cache_dir: Path | str,
    *,
    out_dir: Path | str | None = None,
    pano_name: str = DEFAULT_PANO,
    meta_name: str = DEFAULT_META,
    out_pano_name: str = DEFAULT_OUT_PANO,
    out_meta_name: str = DEFAULT_OUT_META,
    ae_radius_px: float | None = None,
    max_side: int = 4096,
    max_sigma_deg: float = 60.0,
    max_iterations: int = 40,
    min_overlap_ratio: float = 0.02,
    y_speed_scale: float = 1.0,
    force: bool = False,
) -> dict[str, Any]:
    """执行一次重建并返回写入的 meta；测试与 CLI 共用同一入口。"""
    t_start = time.time()
    cache = Path(cache_dir).expanduser().resolve()
    pano_path, meta_path = cache / pano_name, cache / meta_name
    if not pano_path.is_file():
        raise FileNotFoundError(f"找不到 pano: {pano_path}")
    if not meta_path.is_file():
        raise FileNotFoundError(f"找不到 meta: {meta_path}")
    out_root = Path(out_dir).expanduser().resolve() if out_dir is not None else cache
    out_pano = _resolve_output(out_root, out_pano_name)
    out_meta = _resolve_output(out_root, out_meta_name)
    if out_pano.resolve() == out_meta.resolve():
        raise ValueError("输出 pano 与 meta 不能是同一个文件")
    _assert_safe_target(out_pano, (pano_path, meta_path), force=force)
    _assert_safe_target(out_meta, (pano_path, meta_path), force=force)

    meta = _read_json(meta_path)
    pano = imread_bgr(pano_path)
    pano_h, pano_w = int(pano.shape[0]), int(pano.shape[1])
    transforms = parse_tile_transforms(meta)
    tile_w = float(meta.get("tile_w") or 1120.0)
    tile_h = float(meta.get("tile_h") or 535.0)
    center_xy = island_center_pano(meta)

    overlaps = detect_tile_overlaps(transforms, tile_w, tile_h, min_overlap_ratio=min_overlap_ratio)
    if not overlaps:
        raise ValueError("没有检测到瓦片重叠，无法做 Sim(2) 平差")
    sim2 = refine_tile_sim2(
        transforms, tile_w=tile_w, tile_h=tile_h, overlaps=overlaps, center_xy=center_xy,
        max_iterations=int(max_iterations),
    )
    ae_img, info = resample_pano_to_ae(
        pano, meta, center_xy=center_xy, radius_px=ae_radius_px,
        max_side=int(max_side), max_sigma_deg=float(max_sigma_deg),
    )
    roundtrip_px = _roundtrip_error_px(info, pano_w, pano_h)

    out_root.mkdir(parents=True, exist_ok=True)
    imwrite_png(out_pano, ae_img)
    tiles_sim2: dict[str, Any] = {}
    for node in sorted(sim2.transforms):
        m = sim2.transforms[node]
        theta = sim2.params[node][0]
        scale = math.exp(sim2.params[node][1])
        tiles_sim2[str(node)] = {
            "theta_deg": round(math.degrees(theta), 6),
            "scale": round(float(scale), 8),
            "tx": round(float(m[0, 2]), 4),
            "ty": round(float(m[1, 2]), 4),
            "matrix": [[round(float(v), 8) for v in row] for row in m[:2, :3]],
        }
    payload: dict[str, Any] = {
        "version": 1,
        "kind": "p5_metric_pano_ae_sim2",
        "generated_by": "tools/rebuild_metric_pano.py",
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "source": {
            "cache_dir": str(cache), "pano": pano_name, "meta": meta_name,
            "pano_size": [pano_w, pano_h],
            "pano_sha256_16": _sha256_bytes(pano_path.read_bytes()),
            "updated_at": meta.get("updated_at"), "island_id": meta.get("island_id"),
            "planet_name": meta.get("planet_name"), "stitch_mode": meta.get("stitch_mode"),
            "unwarp_model": (meta.get("unwarp") or {}).get("model"),
        },
        "projection": {**info.to_dict(), "roundtrip_max_err_px": round(float(roundtrip_px), 9)},
        "tiles": {
            "count": len(transforms), "root": int(sim2.root), "gauge": sim2.gauge,
            "overlap_edges": len(overlaps),
            "tile_size_px": [round(tile_w, 3), round(tile_h, 3)],
            "sim2_stats": {
                "iterations": int(sim2.iterations), "converged": bool(sim2.converged),
                "cost_initial": round(float(sim2.cost_initial), 6),
                "cost_final": round(float(sim2.cost_final), 6),
                "rms_px": round(float(sim2.rms_px), 6),
                "rms_rot_deg": round(float(sim2.rms_rot_deg), 6),
                "rms_scale_rel": round(float(sim2.rms_scale_rel), 8),
                "max_px": round(float(sim2.max_px), 6),
                "notes": list(sim2.notes),
            },
            "sim2": tiles_sim2,
        },
        "j_grid_summary": summarize_sim2_jacobian(sim2.transforms, meta, y_speed_scale=y_speed_scale),
        "ae_metric_summary": summarize_ae_metric(info, sigma_max_deg=25.0),
        "assumptions": list(ASSUMPTIONS),
        "elapsed_sec": round(float(time.time() - t_start), 3),
    }
    _write_json(out_meta, payload)
    payload["_outputs"] = {"pano": str(out_pano), "meta": str(out_meta)}
    return payload


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="P5：Sim(2) 平差 + 方位等距度规底图重建（离线 opt-in）",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--cache", required=True, help="island 缓存目录（含 pano_rect.png + pano_meta.json）")
    p.add_argument("--out-dir", default=None, help="输出目录；默认与缓存同目录（只写新文件名）")
    p.add_argument("--pano", default=DEFAULT_PANO, help="输入 pano 文件名")
    p.add_argument("--meta", default=DEFAULT_META, help="输入 meta 文件名")
    p.add_argument("--out-pano", default=DEFAULT_OUT_PANO, help="输出 pano 文件名")
    p.add_argument("--out-meta", default=DEFAULT_OUT_META, help="输出 meta 文件名")
    p.add_argument("--ae-radius-px", type=float, default=None, help="AE 平面 R（px/rad）；默认取 unwarp.R_px")
    p.add_argument("--max-side", type=int, default=4096, help="AE 输出最长边上限")
    p.add_argument("--max-sigma-deg", type=float, default=60.0, help="AE 采样最大角距")
    p.add_argument("--max-iterations", type=int, default=40, help="Sim(2) 最大迭代次数")
    p.add_argument("--min-overlap-ratio", type=float, default=0.02, help="瓦片重叠面积阈值（占单块比例）")
    p.add_argument("--y-speed-scale", type=float, default=1.0, help="J_grid 摘要叠加的全局南北速度比")
    p.add_argument("--force", action="store_true", help="允许覆盖已存在的派生输出（绝不覆盖原始缓存）")
    p.add_argument("--quiet", action="store_true", help="只打印最终输出路径")
    return p


def main(argv: Sequence[str] | None = None) -> int:
    args = _build_parser().parse_args(list(argv) if argv is not None else None)
    try:
        meta = run_rebuild(
            args.cache, out_dir=args.out_dir, pano_name=args.pano, meta_name=args.meta,
            out_pano_name=args.out_pano, out_meta_name=args.out_meta, ae_radius_px=args.ae_radius_px,
            max_side=args.max_side, max_sigma_deg=args.max_sigma_deg, max_iterations=args.max_iterations,
            min_overlap_ratio=args.min_overlap_ratio, y_speed_scale=args.y_speed_scale, force=args.force,
        )
    except (OSError, ValueError) as exc:
        print(f"[rebuild_metric_pano] 失败: {exc}", file=sys.stderr)
        return 1
    projection = meta["projection"]
    stats = meta["tiles"]["sim2_stats"]
    if not args.quiet:
        print(f"[rebuild_metric_pano] pano  {meta['source']['pano_size'][0]}x{meta['source']['pano_size'][1]}"
              f" -> AE {projection['width']}x{projection['height']}"
              f"  σmax={meta['ae_metric_summary'].get('sigma_max_deg', 0):.2f}°")
        print(f"[rebuild_metric_pano] tiles={meta['tiles']['count']} edges={meta['tiles']['overlap_edges']}"
              f"  Sim(2) rms={stats['rms_px']:.3f}px rot={stats['rms_rot_deg']:.4f}°"
              f"  gauge={meta['tiles']['gauge']} root={meta['tiles']['root']}")
    print(f"[rebuild_metric_pano] wrote {meta['_outputs']['pano']}")
    print(f"[rebuild_metric_pano] wrote {meta['_outputs']['meta']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
