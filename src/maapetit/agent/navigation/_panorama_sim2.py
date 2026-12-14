"""P5 离线原型：Sim(2) 位姿图/Bundle Adjustment + 方位等距（AE）度规底图。

本模块**只**服务于离线工具 `tools/rebuild_metric_pano.py` 与单测，不接入默认导航链路。
数学与工程假设（出处：`docs/analysis/map-metric-review.md` §2.2/§3.2/§4/§6 P5、
`docs/analysis/maapetit_pr54_comprehensive_review.md` §4.3/§4.4）：

- 现有 `pano_rect.png` 是“逐块独立球面展平 + 全局 `y_stretch`”的图：`meta.unwarp`
  的 `(λ, φ)` 闭式只在**单块局部坐标**内严格成立。P5 把它提升为全图等距圆柱 chart，
  作为重建的 model 基准；逐块透视残余无法由全局投影修复。
- Sim(2) 图优化只恢复每块 `(θ, s, tx, ty)`：SE(2) 不允许尺度变量，会把 ±4% 的
  非均匀缩放摊进平移与闭环残差；Sim(2) 让尺度显式参与平差。
- 相似变换的 gauge 不可辨识（Triggs 2000 §9）：根瓦片固定 `(θ, s, t)` 即固定全局
  尺度/旋转/平移；`gauge="mean"` 时改为固定 `mean(log s)=0`。
- AE 投影（Snyder 1987 §25）：`ρ = Rσ`，径向精确、切向 `σ/sinσ`，`σ≤25°` 时
  切向误差约 3.24%，远小于等距圆柱的逐行各向异性。
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any, Iterable, Mapping, Sequence

import numpy as np
from numpy.typing import NDArray

from maapetit.agent.img_types import Frame

__all__ = [
    "AEProjectionInfo", "PanoChart", "Sim2Measurement", "Sim2Result", "TileOverlap",
    "ae_pixel_to_pano", "ae_to_world", "bundle_adjust_sim2", "build_sim2_measurements",
    "choose_root_tile", "decompose_sim2", "detect_tile_overlaps", "pano_to_ae_pixel",
    "project_sim2", "refine_tile_sim2", "resample_pano_to_ae", "sim2_matrix",
    "tile_polygon", "world_to_ae",
]

_EPS = 1e-12
_DEFAULT_VIEWPORT = (90.0, 72.0, 1120.0, 398.0)

# ---------------------------------------------------------------- Sim(2) 基础
def sim2_matrix(theta_rad: float, scale: float, tx: float, ty: float) -> Frame:
    """构造 3x3 相似变换 `[sR | t]`（图像坐标 y 向下，θ 逆时针为正）。"""
    c, s = math.cos(float(theta_rad)), math.sin(float(theta_rad))
    sc, ss = float(scale) * c, float(scale) * s
    return np.array([[sc, -ss, float(tx)], [ss, sc, float(ty)], [0.0, 0.0, 1.0]], dtype=np.float64)


def decompose_sim2(mat: Frame | Sequence[Sequence[float]]) -> tuple[float, float, float, float]:
    """把 2x3/3x3 矩阵拆成 `(θ, s, tx, ty)`；对含轻微剪切的输入取最优旋转与平均尺度。"""
    m = np.asarray(mat, dtype=np.float64)
    a = m[:2, :2]
    det = float(a[0, 0] * a[1, 1] - a[0, 1] * a[1, 0])
    scale = math.sqrt(max(abs(det), _EPS))
    theta = math.atan2(float(a[1, 0] - a[0, 1]), float(a[0, 0] + a[1, 1]))
    if abs(a[0, 0] + a[1, 1]) < 1e-9 and abs(a[1, 0] - a[0, 1]) < 1e-9:
        theta = math.atan2(float(a[1, 0]), float(a[0, 0]))
    return (theta, scale, float(m[0, 2]), float(m[1, 2]))


def project_sim2(mat: Frame | Sequence[Sequence[float]]) -> Frame:
    """把任意 2x3 仿射投影到最近相似变换（极分解），用于 6-DOF → Sim(2) 测量。"""
    m = np.asarray(mat, dtype=np.float64)
    a = m[:2, :2]
    u, sv, vt = np.linalg.svd(a)
    r = u @ vt
    if float(np.linalg.det(r)) < 0.0:
        u = u.copy()
        u[:, -1] *= -1.0
        r = u @ vt
        sv = sv.copy()
        sv[-1] *= -1.0
    scale = float(np.mean(np.abs(sv)))
    theta = math.atan2(float(r[1, 0]), float(r[0, 0]))
    return sim2_matrix(theta, scale, float(m[0, 2]), float(m[1, 2]))


def _as_3x3(mat: Frame | Sequence[Sequence[float]]) -> Frame:
    m = np.asarray(mat, dtype=np.float64)
    if m.ndim != 2 or m.shape[0] < 2 or m.shape[1] < 3:
        raise ValueError("expected a 2x3 or 3x3 transform")
    if m.shape[0] >= 3 and m.shape[1] >= 3:
        return m[:3, :3].copy()
    out = np.eye(3, dtype=np.float64)
    out[:2, :3] = m[:2, :3]
    return out


def _sim2_inv(m: Frame) -> Frame:
    m = _as_3x3(m)
    a = m[:2, :2]
    det = float(a[0, 0] * a[1, 1] - a[0, 1] * a[1, 0])
    det = det if abs(det) > _EPS else _EPS
    inv_a = np.array([[a[1, 1], -a[0, 1]], [-a[1, 0], a[0, 0]]], dtype=np.float64) / det
    t = -inv_a @ m[:2, 2]
    return np.array([[inv_a[0, 0], inv_a[0, 1], t[0]],
                     [inv_a[1, 0], inv_a[1, 1], t[1]],
                     [0.0, 0.0, 1.0]], dtype=np.float64)


def _params_to_matrix(p: Frame) -> Frame:
    return sim2_matrix(float(p[0]), math.exp(float(p[1])), float(p[2]), float(p[3]))


def _matrices_to_params(transforms: Mapping[int, Frame]) -> tuple[NDArray[np.float64], list[int]]:
    nodes = sorted(int(k) for k in transforms)
    x = np.zeros((len(nodes) * 4,), dtype=np.float64)
    for idx, node in enumerate(nodes):
        theta, scale, tx, ty = decompose_sim2(transforms[node])
        x[idx * 4: idx * 4 + 4] = (theta, math.log(max(scale, 1e-6)), tx, ty)
    return x, nodes


# ---------------------------------------------------------------- 重叠关系
def _transform_corners(m: Frame, tile_w: float, tile_h: float) -> Frame:
    corners = np.array([[0.0, 0.0], [tile_w, 0.0], [tile_w, tile_h], [0.0, tile_h]], dtype=np.float64)
    return corners @ m[:, :2].T + m[:, 2]


def tile_polygon(mat: Frame | Sequence[Sequence[float]], tile_w: float, tile_h: float) -> Frame:
    """瓦片四角在 canvas 坐标下的凸多边形（顺序与角点一致）。"""
    return _transform_corners(np.asarray(mat, dtype=np.float64)[:2, :3], tile_w, tile_h)


def _signed_area(poly: Frame) -> float:
    if len(poly) < 3:
        return 0.0
    x, y = poly[:, 0], poly[:, 1]
    return 0.5 * float(np.sum(x * np.roll(y, -1) - y * np.roll(x, -1)))


def _clip_convex_polygon(subject: Frame, clip: Frame) -> Frame:
    """Sutherland–Hodgman 凸多边形裁剪（Sutherland & Hodgman 1974）。"""
    if len(subject) < 3 or len(clip) < 3:
        return np.zeros((0, 2), dtype=np.float64)
    sign = 1.0 if _signed_area(clip) >= 0.0 else -1.0
    out = [np.asarray(p, dtype=np.float64) for p in subject]
    for k in range(len(clip)):
        a, b = clip[k], clip[(k + 1) % len(clip)]
        edge = b - a
        inp, out = out, []

        def _inside(p: Frame) -> bool:
            return sign * float(edge[0] * (p[1] - a[1]) - edge[1] * (p[0] - a[0])) >= -1e-9

        if not inp:
            break
        prev = inp[-1]
        for cur in inp:
            cin, pin = _inside(cur), _inside(prev)
            if cin and pin:
                out.append(cur)
            elif cin and not pin:
                out.append(_segment_intersect(prev, cur, a, b))
                out.append(cur)
            elif pin and not cin:
                out.append(_segment_intersect(prev, cur, a, b))
            prev = cur
    return np.asarray(out, dtype=np.float64) if out else np.zeros((0, 2), dtype=np.float64)


def _segment_intersect(p: Frame, q: Frame, a: Frame, b: Frame) -> Frame:
    d1, d2 = q - p, b - a
    den = d1[0] * d2[1] - d1[1] * d2[0]
    if abs(den) < 1e-12:
        return (p + q) * 0.5
    t = ((a[0] - p[0]) * d2[1] - (a[1] - p[1]) * d2[0]) / den
    return p + t * d1


def _polygon_area_centroid(poly: Frame) -> tuple[float, Frame]:
    if len(poly) < 3:
        return (0.0, np.zeros(2, dtype=np.float64))
    x, y = poly[:, 0], poly[:, 1]
    cross = x * np.roll(y, -1) - y * np.roll(x, -1)
    area = 0.5 * float(np.sum(cross))
    if abs(area) < 1e-9:
        return (0.0, poly.mean(axis=0))
    cx = float(np.sum((x + np.roll(x, -1)) * cross)) / (6.0 * area)
    cy = float(np.sum((y + np.roll(y, -1)) * cross)) / (6.0 * area)
    return (abs(area), np.array([cx, cy], dtype=np.float64))


@dataclass(frozen=True)
class TileOverlap:
    """一对瓦片的重叠观测；`center_i/center_j` 是重叠质心各自局部坐标。"""

    i: int
    j: int
    area_px: float
    ratio: float
    center_i: tuple[float, float]
    center_j: tuple[float, float]
    weight: float = 1.0


def detect_tile_overlaps(
    transforms: Mapping[int, Frame], tile_w: float, tile_h: float, *,
    min_overlap_ratio: float = 0.02, min_overlap_px: float = 1024.0, max_edges: int | None = None,
) -> list[TileOverlap]:
    """用瓦片凸多边形相交检测重叠（比 bbox 近似更稳），按重叠面积给权重。"""
    nodes = sorted(int(k) for k in transforms)
    if len(nodes) < 2:
        return []
    tile_area = max(1.0, float(tile_w) * float(tile_h))
    polys = {n: tile_polygon(transforms[n], tile_w, tile_h) for n in nodes}
    out: list[TileOverlap] = []
    for ai, i in enumerate(nodes):
        for j in nodes[ai + 1:]:
            inter = _clip_convex_polygon(polys[i], polys[j])
            if len(inter) < 3:
                continue
            area, centroid = _polygon_area_centroid(inter)
            ratio = area / tile_area
            if area < min_overlap_px or ratio < min_overlap_ratio:
                continue
            inv_i = _sim2_inv(transforms[i])
            inv_j = _sim2_inv(transforms[j])
            ci = inv_i[:2, :2] @ centroid + inv_i[:2, 2]
            cj = inv_j[:2, :2] @ centroid + inv_j[:2, 2]
            out.append(TileOverlap(i, j, float(area), float(ratio), (float(ci[0]), float(ci[1])),
                                   (float(cj[0]), float(cj[1])), float(math.sqrt(max(ratio, 1e-6)))))
    out.sort(key=lambda e: (-e.area_px, e.i, e.j))
    if max_edges is not None and len(out) > int(max_edges):
        out = out[: int(max_edges)]
    out.sort(key=lambda e: (e.i, e.j))
    return out


# ---------------------------------------------------------------- Sim(2) 平差
@dataclass(frozen=True)
class Sim2Measurement:
    """有向相对观测：`T_j^{-1} T_i ≈ M`（i 局部坐标 → j 局部坐标）。"""

    i: int
    j: int
    theta_rad: float
    log_scale: float
    tx: float
    ty: float
    weight: float = 1.0

    def matrix(self) -> Frame:
        return sim2_matrix(self.theta_rad, math.exp(self.log_scale), self.tx, self.ty)


@dataclass
class Sim2Result:
    transforms: dict[int, Frame]
    params: dict[int, tuple[float, float, float, float]]  # (θ, log s, tx, ty)
    gauge: str
    root: int
    iterations: int
    converged: bool
    cost_initial: float
    cost_final: float
    rms_px: float
    rms_rot_deg: float
    rms_scale_rel: float
    max_px: float
    edge_count: int
    notes: tuple[str, ...] = ()


def build_sim2_measurements(
    transforms: Mapping[int, Frame], overlaps: Sequence[TileOverlap], *, min_weight: float = 0.05
) -> list[Sim2Measurement]:
    """把每对重叠瓦片的相对 6-DOF 仿射投影成相对 Sim(2)，并用重叠质心锚定平移。

    投影保留相对旋转与 `sqrt(det)` 尺度（几何平均），平移取“把 i 的重叠质心送到 j 的
    重叠质心”的相似变换，避免剪切直接污染平移。这样平差的输入是**相对**观测，
    绝对位置/尺度由根瓦片 gauge 固定。
    """
    mats = {int(k): _as_3x3(v) for k, v in transforms.items()}
    out: list[Sim2Measurement] = []
    for ov in overlaps:
        if ov.i not in mats or ov.j not in mats:
            continue
        t_i, t_j = mats[ov.i], mats[ov.j]
        rel = _sim2_inv(t_j) @ t_i
        proj = project_sim2(rel)
        theta, scale, _, _ = decompose_sim2(proj)
        c_i = np.array(ov.center_i, dtype=np.float64)
        c_j = np.array(ov.center_j, dtype=np.float64)
        c, s = math.cos(theta), math.sin(theta)
        # 注：`sim2_matrix` 的 y 轴向下，旋转阵列为 [[c,-s],[s,c]]。
        t = c_j - scale * np.array([[c, -s], [s, c]], dtype=np.float64) @ c_i
        out.append(Sim2Measurement(ov.i, ov.j, theta, math.log(max(scale, 1e-6)),
                                   float(t[0]), float(t[1]), max(float(ov.weight), float(min_weight))))
    return out


def _measurement_residual(
    ti: Frame, tj: Frame, meas: Sim2Measurement, sigmas: tuple[float, float, float]
) -> Frame:
    m = meas.matrix()
    e = _sim2_inv(tj) @ ti @ _sim2_inv(m)
    lin = e[:2, :2]
    det = float(lin[0, 0] * lin[1, 1] - lin[0, 1] * lin[1, 0])
    log_s = 0.5 * math.log(max(det, 1e-12))
    theta = math.atan2(float(lin[1, 0]), float(lin[0, 0]))
    sig_rot, sig_scale, sig_px = sigmas
    return np.array([theta / sig_rot, log_s / sig_scale, e[0, 2] / sig_px, e[1, 2] / sig_px], dtype=np.float64)


def _jacobian_block(
    xi: Frame, xj: Frame, meas: Sim2Measurement, sigmas: tuple[float, float, float]
) -> Frame:
    """对 (i, j) 各 4 个参数做中心差分，返回 4x8 归一化残差雅可比。"""
    steps = np.array([1e-5, 1e-5, 1e-2, 1e-2], dtype=np.float64)
    jac = np.zeros((4, 8), dtype=np.float64)
    for block, base in ((0, xi), (1, xj)):
        for k in range(4):
            plus, minus = base.copy(), base.copy()
            plus[k] += steps[k]
            minus[k] -= steps[k]
            if block == 0:
                rp = _measurement_residual(_params_to_matrix(plus), _params_to_matrix(xj), meas, sigmas)
                rm = _measurement_residual(_params_to_matrix(minus), _params_to_matrix(xj), meas, sigmas)
            else:
                rp = _measurement_residual(_params_to_matrix(xi), _params_to_matrix(plus), meas, sigmas)
                rm = _measurement_residual(_params_to_matrix(xi), _params_to_matrix(minus), meas, sigmas)
            jac[:, block * 4 + k] = (rp - rm) / (2.0 * steps[k])
    return jac


def _huber_cost(norm: float) -> float:
    return 0.5 * norm * norm if norm <= 1.0 else norm - 0.5


def _measurement_stats(
    x: Frame, nodes: list[int], measurements: Sequence[Sim2Measurement],
    sigmas: tuple[float, float, float],
) -> tuple[float, float, float, float, float]:
    rms_t, rms_r, rms_s, max_px, total = 0.0, 0.0, 0.0, 0.0, 0.0
    index = {n: k for k, n in enumerate(nodes)}
    for meas in measurements:
        ti = _params_to_matrix(x[index[meas.i] * 4: index[meas.i] * 4 + 4])
        tj = _params_to_matrix(x[index[meas.j] * 4: index[meas.j] * 4 + 4])
        e = _sim2_inv(tj) @ ti @ _sim2_inv(meas.matrix())
        tx, ty = float(e[0, 2]), float(e[1, 2])
        px = math.hypot(tx, ty)
        theta = math.atan2(float(e[1, 0]), float(e[0, 0]))
        det = float(e[0, 0] * e[1, 1] - e[0, 1] * e[1, 0])
        scale_err = 0.5 * math.log(max(det, 1e-12))
        rms_t += px * px
        rms_r += theta * theta
        rms_s += scale_err * scale_err
        max_px = max(max_px, px)
        total += 1.0
    if total <= 0.0:
        return (0.0, 0.0, 0.0, 0.0, 0.0)
    return (math.sqrt(rms_t / total), math.degrees(math.sqrt(rms_r / total)),
            math.sqrt(rms_s / total), max_px, total)


def bundle_adjust_sim2(
    initial: Mapping[int, Frame], measurements: Sequence[Sim2Measurement], *, root: int | None = None,
    gauge: str = "root", max_iterations: int = 40, rot_sigma_deg: float = 0.25,
    scale_sigma: float = 0.004, translation_sigma_px: float = 2.0,
    tolerance: float = 1e-10, damping: float = 1e-3, gauge_weight: float = 1e6,
) -> Sim2Result:
    """Huber-IRLS + Levenberg–Marquardt 求解 Sim(2) 位姿图。

    - `gauge="root"`：根瓦片 `(θ, s, t)` 全部固定，等价于固定全局旋转/尺度/平移；
    - `gauge="mean"`：根瓦片只固定 `θ, t`，另加强约束 `mean(log s)=0` 固定尺度规范。
    """
    if gauge not in ("root", "mean"):
        raise ValueError(f"unknown gauge: {gauge!r}")
    nodes = sorted(int(k) for k in initial)
    if not nodes:
        raise ValueError("initial transforms must be non-empty")
    if root is None:
        root = nodes[0]
    root = int(root)
    if root not in nodes:
        raise ValueError(f"root tile {root} not in transforms")
    x, nodes = _matrices_to_params({n: initial[n] for n in nodes})
    index = {n: k for k, n in enumerate(nodes)}
    sigmas = (math.radians(max(0.01, float(rot_sigma_deg))), max(1e-5, float(scale_sigma)),
              max(1e-3, float(translation_sigma_px)))
    fixed = {root * 4 + k for k in range(4)} if gauge == "root" else {root * 4, root * 4 + 2, root * 4 + 3}
    free = np.array([k for k in range(len(x)) if k not in fixed], dtype=np.int64)
    col_of = {int(param): pos for pos, param in enumerate(free)}

    def _cost(vec: Frame) -> float:
        cost = 0.0
        for meas in measurements:
            bi, bj = index[meas.i] * 4, index[meas.j] * 4
            r = _measurement_residual(_params_to_matrix(vec[bi:bi + 4]), _params_to_matrix(vec[bj:bj + 4]),
                                      meas, sigmas)
            cost += float(meas.weight) * _huber_cost(float(np.linalg.norm(r)))
        if gauge == "mean" and len(nodes) > 0:
            mean_log_s = float(np.mean(vec[1::4]))
            cost += 0.5 * float(gauge_weight) * mean_log_s * mean_log_s
        return cost

    cost0 = _cost(x)
    cost = cost0
    converged = False
    it_done = 0
    lam = max(1e-9, float(damping))
    for it in range(max(1, int(max_iterations))):
        it_done = it
        nf = len(free)
        h = np.zeros((nf, nf), dtype=np.float64)
        g = np.zeros((nf,), dtype=np.float64)
        for meas in measurements:
            bi, bj = index[meas.i] * 4, index[meas.j] * 4
            ti = _params_to_matrix(x[bi:bi + 4])
            tj = _params_to_matrix(x[bj:bj + 4])
            r = _measurement_residual(ti, tj, meas, sigmas)
            norm = float(np.linalg.norm(r))
            w = float(meas.weight) * (1.0 if norm <= 1.0 else 1.0 / norm)
            jac = _jacobian_block(x[bi:bi + 4], x[bj:bj + 4], meas, sigmas)
            cols = [col_of[c] for c in (bi + 0, bi + 1, bi + 2, bi + 3, bj + 0, bj + 1, bj + 2, bj + 3)
                    if c in col_of]
            rows = [k for k, c in enumerate((bi + 0, bi + 1, bi + 2, bi + 3, bj + 0, bj + 1, bj + 2, bj + 3))
                    if c in col_of]
            jf = jac[:, rows]
            h[np.ix_(cols, cols)] += w * (jf.T @ jf)
            g[cols] += w * (jf.T @ r)
        if gauge == "mean":
            coeff = np.zeros((nf,), dtype=np.float64)
            for node in nodes:
                col = col_of.get(index[node] * 4 + 1)
                if col is not None:
                    coeff[col] = 1.0 / len(nodes)
            mean_log_s = float(np.mean(x[1::4]))
            h += float(gauge_weight) * np.outer(coeff, coeff)
            g += float(gauge_weight) * mean_log_s * coeff
        diag = np.maximum(np.diag(h), 1e-9)
        improved = False
        for _ in range(10):
            try:
                delta = np.linalg.solve(h + lam * np.diag(diag), -g)
            except np.linalg.LinAlgError:
                lam *= 10.0
                continue
            trial = x.copy()
            trial[free] += delta
            new_cost = _cost(trial)
            if math.isfinite(new_cost) and new_cost <= cost:
                x = trial
                lam = max(1e-9, lam * 0.3)
                improved = True
                break
            lam *= 10.0
        prev_cost = cost
        cost = _cost(x)
        if not improved or abs(prev_cost - cost) <= tolerance * max(1.0, abs(prev_cost)):
            converged = True
            break

    transforms = {n: _params_to_matrix(x[index[n] * 4: index[n] * 4 + 4]) for n in nodes}
    rms_px, rms_rot, rms_scale, max_px, _ = _measurement_stats(x, nodes, measurements, sigmas)
    params = {n: (float(x[index[n] * 4]), float(x[index[n] * 4 + 1]),
                  float(x[index[n] * 4 + 2]), float(x[index[n] * 4 + 3])) for n in nodes}
    notes = []
    if gauge == "mean":
        notes.append("scale gauge: mean(log s)=0")
    if measurements:
        mean_s = float(np.mean([math.exp(p[1]) for p in params.values()]))
        notes.append(f"mean scale={mean_s:.6f}")
    return Sim2Result(transforms, params, gauge, root, it_done + 1, bool(converged), float(cost0),
                      float(cost), float(rms_px), float(rms_rot), float(rms_scale), float(max_px),
                      len(measurements), tuple(notes))


def choose_root_tile(
    transforms: Mapping[int, Frame], tile_w: float, tile_h: float,
    center_xy: tuple[float, float] | None,
) -> int:
    """选最靠近岛心的瓦片作根：根固定时全局平移/尺度误差在岛心附近最小。"""
    nodes = sorted(int(k) for k in transforms)
    if not nodes:
        raise ValueError("transforms must be non-empty")
    if center_xy is None:
        return nodes[0]
    cx, cy = float(center_xy[0]), float(center_xy[1])
    best, best_d = nodes[0], float("inf")
    for n in nodes:
        m = np.asarray(transforms[n], dtype=np.float64)
        c = m[:2, :2] @ np.array([float(tile_w) * 0.5, float(tile_h) * 0.5]) + m[:2, 2]
        d = math.hypot(float(c[0]) - cx, float(c[1]) - cy)
        if d < best_d:
            best, best_d = n, d
    return best


def refine_tile_sim2(
    transforms: Mapping[int, Frame],
    *,
    tile_w: float,
    tile_h: float,
    overlaps: Sequence[TileOverlap] | None = None,
    root: int | None = None,
    center_xy: tuple[float, float] | None = None,
    gauge: str = "root",
    min_overlap_ratio: float = 0.02,
    min_overlap_px: float = 1024.0,
    **kwargs: Any,
) -> Sim2Result:
    """端到端：重叠检测 → 相对 Sim(2) 观测 → Huber BA；返回 refine 后的变换。"""
    mats = {int(k): _as_3x3(v) for k, v in transforms.items()}
    ov = list(overlaps) if overlaps is not None else detect_tile_overlaps(
        mats, tile_w, tile_h, min_overlap_ratio=min_overlap_ratio, min_overlap_px=min_overlap_px)
    if root is None:
        root = choose_root_tile(mats, tile_w, tile_h, center_xy)
    measurements = build_sim2_measurements(mats, ov)
    result = bundle_adjust_sim2(mats, measurements, root=root, gauge=gauge, **kwargs)
    result.notes = result.notes + (f"overlap_edges={len(ov)}",)
    return result


# ---------------------------------------------------------------- 等距圆柱 chart
@dataclass(frozen=True)
class PanoChart:
    """`meta.unwarp` 提升为全图等距圆柱 chart 后的正反投影（canvas 坐标直接套用单块 `unwarp` 闭式，假设 A1）。"""
    R_px: float = 3450.0
    phi0_deg: float = -40.0
    y_stretch: float = 1.0
    cx: float = 640.0
    cy: float = 360.0
    viewport_roi: tuple[float, float, float, float] = _DEFAULT_VIEWPORT
    model: str = "spherical_pinhole_v2"

    @classmethod
    def from_meta(cls, meta: Mapping[str, Any] | None) -> "PanoChart":
        md = dict(meta or {})
        u = md.get("unwarp")
        u = u if isinstance(u, Mapping) else {}
        try:
            roi = tuple(float(v) for v in list(md.get("viewport_roi") or u.get("viewport_roi") or _DEFAULT_VIEWPORT)[:4])
        except Exception:
            roi = _DEFAULT_VIEWPORT
        if len(roi) != 4 or roi[2] <= 1.0 or roi[3] <= 1.0:
            roi = _DEFAULT_VIEWPORT
        return cls(max(200.0, float(u.get("R_px", 3450.0))), float(u.get("phi0_deg", -40.0)),
                   max(0.5, min(2.5, float(u.get("y_stretch", 1.0)))), float(u.get("cx", 640.0)),
                   float(u.get("cy", 360.0)), roi, str(u.get("model", "spherical_pinhole_v2")))

    @property
    def cos_phi0(self) -> float:
        return max(1e-6, math.cos(math.radians(self.phi0_deg)))

    @property
    def px_per_rad_lon(self) -> float:
        """pano x 的角分辨率（px/rad）；等价于 `R cosφ0`。"""
        return self.R_px * self.cos_phi0

    def to_dict(self) -> dict[str, Any]:
        return {
            "model": self.model, "R_px": round(float(self.R_px), 4),
            "phi0_deg": round(float(self.phi0_deg), 4), "y_stretch": round(float(self.y_stretch), 6),
            "cx": round(float(self.cx), 4), "cy": round(float(self.cy), 4),
            "viewport_roi": [round(float(v), 4) for v in self.viewport_roi],
            "px_per_rad_lon": round(float(self.px_per_rad_lon), 6),
            "px_per_rad_lat": round(float(self.R_px * self.y_stretch), 6),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "PanoChart":
        rx, ry, rw, rh = (float(v) for v in (data.get("viewport_roi") or _DEFAULT_VIEWPORT))
        return cls(max(200.0, float(data.get("R_px", 3450.0))), float(data.get("phi0_deg", -40.0)),
                   max(0.5, min(2.5, float(data.get("y_stretch", 1.0)))), float(data.get("cx", 640.0)),
                   float(data.get("cy", 360.0)), (rx, ry, rw, rh),
                   str(data.get("model", "spherical_pinhole_v2")))

    def pano_to_lonlat(self, x: float | Frame, y: float | Frame) -> tuple[Any, Any]:
        rx, ry, _, _ = self.viewport_roi
        xa = np.asarray(x, dtype=np.float64)
        ya = np.asarray(y, dtype=np.float64)
        lon = np.degrees((xa + rx - self.cx) / max(1e-6, self.px_per_rad_lon))
        lat = np.degrees(math.radians(self.phi0_deg) - ((ya / self.y_stretch + ry) - self.cy) / self.R_px)
        if np.ndim(lon) == 0:
            return (float(lon), float(lat))
        return (lon, lat)

    def lonlat_to_pano(self, lon_deg: float | Frame, lat_deg: float | Frame) -> tuple[Any, Any]:
        rx, ry, _, _ = self.viewport_roi
        lon = np.asarray(lon_deg, dtype=np.float64)
        lat = np.asarray(lat_deg, dtype=np.float64)
        x = np.radians(lon) * self.px_per_rad_lon + self.cx - rx
        y = self.y_stretch * ((math.radians(self.phi0_deg) - np.radians(lat)) * self.R_px + self.cy - ry)
        if np.ndim(x) == 0:
            return (float(x), float(y))
        return (x, y)


# ---------------------------------------------------------------- 方位等距投影
def world_to_ae(
    lat_deg: Any, lon_deg: Any, *, center_lat_deg: float, center_lon_deg: float, radius_px: float
) -> tuple[Any, Any]:
    """(lat, lon)° → 方位等距平面 `(x_east, y_north)`（px，北为正，Snyder §25）。"""
    radius = float(radius_px)
    if not math.isfinite(radius) or radius <= 0.0:
        raise ValueError("radius_px must be positive")
    lat = np.radians(np.asarray(lat_deg, dtype=np.float64))
    lon = np.radians(np.asarray(lon_deg, dtype=np.float64))
    p0, l0 = math.radians(float(center_lat_deg)), math.radians(float(center_lon_deg))
    dlon = lon - l0
    cos_sigma = np.sin(p0) * np.sin(lat) + np.cos(p0) * np.cos(lat) * np.cos(dlon)
    cos_sigma = np.clip(cos_sigma, -1.0, 1.0)
    sigma = np.arccos(cos_sigma)
    az = np.arctan2(np.cos(lat) * np.sin(dlon),
                    np.cos(p0) * np.sin(lat) - np.sin(p0) * np.cos(lat) * np.cos(dlon))
    rho = radius * sigma
    x = rho * np.sin(az)
    y = rho * np.cos(az)
    near = sigma < 1e-12
    anti = sigma > math.pi - 1e-9
    x = np.where(near | anti, 0.0, x)
    y = np.where(near, 0.0, np.where(anti, -rho, y))
    if np.ndim(x) == 0:
        return (float(x), float(y))
    return (x, y)


def ae_to_world(
    x: Any, y: Any, *, center_lat_deg: float, center_lon_deg: float, radius_px: float
) -> tuple[Any, Any]:
    """方位等距平面 `(x_east, y_north)` → (lat, lon)°；`world_to_ae` 的严格逆。"""
    xa = np.asarray(x, dtype=np.float64)
    ya = np.asarray(y, dtype=np.float64)
    if not math.isfinite(float(radius_px)) or float(radius_px) <= 0.0:
        raise ValueError("radius_px must be positive")
    radius = float(radius_px)
    p0 = math.radians(float(center_lat_deg))
    l0 = math.radians(float(center_lon_deg))
    rho = np.hypot(xa, ya)
    sigma = np.minimum(rho / radius, math.pi)
    sin_s, cos_s = np.sin(sigma), np.cos(sigma)
    safe_rho = np.where(rho < 1e-12, 1.0, rho)
    lat = np.arcsin(np.clip(cos_s * math.sin(p0) + (ya * sin_s * math.cos(p0)) / safe_rho, -1.0, 1.0))
    lon = l0 + np.arctan2(xa * sin_s, rho * math.cos(p0) * cos_s - ya * math.sin(p0) * sin_s)
    lat = np.where(rho < 1e-12, p0, lat)
    lon = np.where(rho < 1e-12, l0, lon)
    lat_deg = np.degrees(lat)
    lon_deg = (np.degrees(lon) + 180.0) % 360.0 - 180.0
    if np.ndim(lat_deg) == 0:
        return (float(lat_deg), float(lon_deg))
    return (lat_deg, lon_deg)


@dataclass
class AEProjectionInfo:
    """AE 输出图与 pano 之间的双向换算参数（可直接序列化进 `*_meta.json`）。"""

    chart: PanoChart
    center_pixel_pano: tuple[float, float]
    center_lat_deg: float
    center_lon_deg: float
    radius_px: float
    width: int
    height: int
    x0_east_px: float
    y0_north_px: float
    max_sigma_deg: float
    pano_size: tuple[int, int]
    clipped_by_max_side: bool = False

    @property
    def center_pixel_ae(self) -> tuple[float, float]:
        return (-float(self.x0_east_px), float(self.y0_north_px))

    def to_dict(self) -> dict[str, Any]:
        return {
            "model": "azimuthal_equidistant", "north_up": True, "chart": self.chart.to_dict(),
            "center_pixel_pano": [round(float(v), 3) for v in self.center_pixel_pano],
            "center_lat_deg": round(float(self.center_lat_deg), 6),
            "center_lon_deg": round(float(self.center_lon_deg), 6),
            "radius_px": round(float(self.radius_px), 4), "pixels_per_rad": round(float(self.radius_px), 4),
            "width": int(self.width), "height": int(self.height),
            "x0_east_px": round(float(self.x0_east_px), 4), "y0_north_px": round(float(self.y0_north_px), 4),
            "center_pixel_ae": [round(float(v), 3) for v in self.center_pixel_ae],
            "max_sigma_deg": round(float(self.max_sigma_deg), 4),
            "pano_size": [int(self.pano_size[0]), int(self.pano_size[1])],
            "clipped_by_max_side": bool(self.clipped_by_max_side),
        }


def _ae_world(args: Mapping[str, Any], x: Any, y: Any) -> tuple[Any, Any]:
    return ae_to_world(x, y, center_lat_deg=float(args["center_lat_deg"]),
                       center_lon_deg=float(args["center_lon_deg"]), radius_px=float(args["radius_px"]))


def _ae_project(args: Mapping[str, Any], lat: Any, lon: Any) -> tuple[Any, Any]:
    return world_to_ae(lat, lon, center_lat_deg=float(args["center_lat_deg"]),
                       center_lon_deg=float(args["center_lon_deg"]), radius_px=float(args["radius_px"]))




def _ae_fields(info: AEProjectionInfo | Mapping[str, Any]) -> dict[str, Any]:
    """取未舍入的投影参数，避免 round-trip 被 JSON 小数位截断。"""
    if isinstance(info, AEProjectionInfo):
        return {
            "center_lat_deg": info.center_lat_deg, "center_lon_deg": info.center_lon_deg,
            "radius_px": info.radius_px, "x0_east_px": info.x0_east_px,
            "y0_north_px": info.y0_north_px, "width": info.width, "height": info.height,
        }
    return {k: info[k] for k in ("center_lat_deg", "center_lon_deg", "radius_px",
                                 "x0_east_px", "y0_north_px", "width", "height")}


def _info_chart(info: AEProjectionInfo | Mapping[str, Any], chart: PanoChart | None) -> PanoChart:
    if chart is not None:
        return chart
    if isinstance(info, AEProjectionInfo):
        return info.chart
    return PanoChart.from_dict(info.get("chart") or {})


def pano_to_ae_pixel(x: float, y: float, info: AEProjectionInfo | Mapping[str, Any], *, chart: PanoChart | None = None) -> tuple[float, float]:
    """pano 像素 → AE 输出像素 `(col, row)`。"""
    data = _ae_fields(info)
    lon, lat = _info_chart(info, chart).pano_to_lonlat(float(x), float(y))
    ax, ay = _ae_project(data, lat, lon)
    return (float(ax - float(data["x0_east_px"])), float(float(data["y0_north_px"]) - ay))


def ae_pixel_to_pano(col: float, row: float, info: AEProjectionInfo | Mapping[str, Any], *, chart: PanoChart | None = None) -> tuple[float, float]:
    """AE 输出像素 `(col, row)` → pano 像素；`pano_to_ae_pixel` 的严格逆。"""
    data = _ae_fields(info)
    xe = float(data["x0_east_px"]) + float(col)
    yn = float(data["y0_north_px"]) - float(row)
    lat, lon = _ae_world(data, xe, yn)
    px, py = _info_chart(info, chart).lonlat_to_pano(lon, lat)
    return float(px), float(py)


def _pano_border_points(w: int, h: int, samples: int = 64) -> tuple[Frame, Frame]:
    ts = np.linspace(0.0, 1.0, max(8, int(samples)))
    return (np.concatenate([ts * w, np.full_like(ts, w), (1.0 - ts) * w, np.zeros_like(ts)]),
            np.concatenate([np.zeros_like(ts), ts * h, np.full_like(ts, h), (1.0 - ts) * h]))


def resample_pano_to_ae(
    pano: Frame, meta: Mapping[str, Any], *, center_xy: tuple[float, float] | None = None,
    radius_px: float | None = None, max_side: int = 4096, max_sigma_deg: float = 60.0,
    margin_px: float = 12.0,
) -> tuple[Frame, AEProjectionInfo]:
    """把拼接 pano 重采样到以岛心为中心的方位等距图（输出 `(H, W, 3) uint8`）。"""
    if pano is None or getattr(pano, "size", 0) == 0 or pano.ndim < 2:
        raise ValueError("pano must be a non-empty 2D/3D image")
    chart = PanoChart.from_meta(meta)
    ph, pw = int(pano.shape[0]), int(pano.shape[1])
    if center_xy is None:
        center_xy = (float(meta.get("canvas_w") or pw) * 0.5, float(meta.get("canvas_h") or ph) * 0.5)
    cx, cy = float(center_xy[0]), float(center_xy[1])
    clon, clat = chart.pano_to_lonlat(cx, cy)
    radius = float(radius_px if radius_px is not None else chart.R_px)
    if radius <= 0.0:
        raise ValueError("radius_px must be positive")
    bx, by = _pano_border_points(pw, ph)
    blon, blat = chart.pano_to_lonlat(bx, by)
    ax, ay = world_to_ae(blat, blon, center_lat_deg=clat, center_lon_deg=clon, radius_px=radius)
    x_min, x_max = float(np.min(ax)) - float(margin_px), float(np.max(ax)) + float(margin_px)
    y_min, y_max = float(np.min(ay)) - float(margin_px), float(np.max(ay)) + float(margin_px)
    width, height = max(16, int(math.ceil(x_max - x_min))), max(16, int(math.ceil(y_max - y_min)))
    clipped = False
    longest = max(width, height)
    if int(max_side) > 0 and longest > int(max_side):
        factor = float(max_side) / float(longest)
        radius *= factor
        x_min, x_max = x_min * factor, x_max * factor
        y_min, y_max = y_min * factor, y_max * factor
        width, height = max(16, int(math.ceil(x_max - x_min))), max(16, int(math.ceil(y_max - y_min)))
        clipped = True

    channels = int(pano.shape[2]) if pano.ndim == 3 else 1
    out = (np.zeros((height, width, channels), dtype=np.uint8) if pano.ndim == 3
           else np.zeros((height, width), dtype=np.uint8))
    xs = x_min + np.arange(width, dtype=np.float64)
    sigma_limit = math.radians(min(180.0, max(0.5, float(max_sigma_deg))))
    for r0 in range(0, height, 192):
        r1 = min(height, r0 + 192)
        yn = (y_max - np.arange(r0, r1, dtype=np.float64))[:, None]
        xe = xs[None, :]
        lat, lon = ae_to_world(xe, yn, center_lat_deg=clat, center_lon_deg=clon, radius_px=radius)
        px, py = chart.lonlat_to_pano(lon, lat)
        sigma = np.hypot(xe, yn) / radius
        valid = (sigma <= sigma_limit) & (px >= 0.0) & (px <= pw - 1.0) & (py >= 0.0) & (py <= ph - 1.0)
        valid &= np.isfinite(px) & np.isfinite(py)
        map_x = np.where(valid, px, -1.0).astype(np.float32)
        map_y = np.where(valid, py, -1.0).astype(np.float32)
        out[r0:r1] = cv2_remap(pano, map_x, map_y)
    info = AEProjectionInfo(
        chart=chart, center_pixel_pano=(cx, cy), center_lat_deg=float(clat), center_lon_deg=float(clon),
        radius_px=float(radius), width=int(width), height=int(height), x0_east_px=float(x_min),
        y0_north_px=float(y_max), max_sigma_deg=float(max_sigma_deg), pano_size=(pw, ph),
        clipped_by_max_side=bool(clipped),
    )
    return (out, info)


def cv2_remap(pano: Frame, map_x: Frame, map_y: Frame) -> Frame:
    """延迟导入 OpenCV，避免仅用 Sim(2)/投影数学时也必须加载 cv2。"""
    import cv2

    return cv2.remap(pano, map_x, map_y, interpolation=cv2.INTER_LINEAR,
                     borderMode=cv2.BORDER_CONSTANT)
