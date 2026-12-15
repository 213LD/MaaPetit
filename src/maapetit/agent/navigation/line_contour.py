"""2D white-line Pure Pursuit continuous navigator for 《星布谷地》(Petit Planet).

Replaces discrete orthogonal stop-and-go steps on routes where the white line curves,
zigzags in staircases along a shoreline, or spans long straightaways suitable for
continuous walking and automatic `Shift` sprinting:

1. Segments the 耕种土路 + 绿茵场 white ribbon (`detect_route_line`), masks HUD corners
   and the player's own sprite/outfit (`build_player_sprite_mask`), and runs a fast
   quarter-resolution geodesic BFS strictly forward along the connected white ribbon
   (blocking the rear tail behind the player's feet so it never backtracks).
2. Samples a near lookahead point (~185 px) for continuous Pure Pursuit steering and a
   far preview point (~285 px) to anticipate staircases, 90° corners, and dead ends.
3. Steers smoothly while keeping `W` held down (automatically gliding diagonally across
   staircases in a single arc), enables `Shift` sprint on verified straight stretches,
   brakes before bends/fish/dead ends, and executes a smooth closed-loop 180° turnaround
   at open route ends.

Registration-free module safe to import from actions and unit tests.
"""
from __future__ import annotations

from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
import math

import cv2
import numpy as np
import numpy.typing as npt

from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation import controller as _nav_ctrl
from maapetit.agent.navigation.controller import ForegroundInput
from maapetit.agent.navigation.line_route import pitch_to_top_down
from maapetit.agent.tree_chopping_line import detect_route_line
from maapetit.agent.tree_chopping_vision import PLAYER_TILE_CENTER_XY, build_player_sprite_mask

DEFAULT_LOOKAHEAD_PX: float = 185.0
DEFAULT_PREVIEW_PX: float = 285.0
_DOWNSCALE: int = 4
_FORESHORTENING_Y: float = 0.75
_REAR_DEAD_END_MIN_PX: int = 900
_MIN_FORWARD_REACH_PX: float = 52.0
_MAX_ATTACH_DIST_PX: float = 380.0
_PIVOT_BEARING_DEG: float = 58.0
_STEER_DEADBAND_DEG: float = 4.5
_TURNAROUND_STEP_DX: int = 180
_TURNAROUND_MIN_DX: int = 1500
_TURNAROUND_MAX_DX: int = 3800
_TURNAROUND_LOCK_BEARING_DEG: float = 24.0
_TURNAROUND_LOCK_REACH_PX: float = 135.0


@dataclass(frozen=True)
class LineContour2DPlan:
    """Single-frame 2D geodesic Pure Pursuit plan along the white route line."""

    found: bool
    at_dead_end: bool
    bearing_deg: float = 0.0
    preview_bearing_deg: float = 0.0
    seed_xy: tuple[float, float] = (0.0, 0.0)
    target_xy: tuple[float, float] = (0.0, 0.0)
    preview_xy: tuple[float, float] = (0.0, 0.0)
    dist_to_line_px: float = 0.0
    reach_px: float = 0.0
    rear_px: int = 0
    mask_px: int = 0


def _mask_hud_and_player(mask: Frame) -> Frame:
    h, w = mask.shape[:2]
    clean = mask.copy()
    clean[0 : int(round(h * 115.0 / 720.0)), 0 : int(round(w * 190.0 / 1280.0))] = 0
    clean[0 : int(round(h * 110.0 / 720.0)), int(round(w * 0.58)) : w] = 0
    clean[int(round(h * 0.72)) : h, int(round(w * 0.86)) : w] = 0
    clean[int(round(h * 0.85)) : h, 0 : int(round(w * 0.17))] = 0
    clean[build_player_sprite_mask(h, w) > 0] = 0
    return clean


def _geodesic_bfs(comp_mask: npt.NDArray[np.bool_], sx: int, sy: int) -> tuple[npt.NDArray[np.float32], float]:
    sh, sw = comp_mask.shape
    dist_map = np.full((sh, sw), -1.0, dtype=np.float32)
    dist_map[sy, sx] = 0.0
    queue: deque[tuple[int, int]] = deque([(sx, sy)])
    nbrs = (
        (-1, 0, 1.0),
        (1, 0, 1.0),
        (0, -1, 1.0),
        (0, 1, 1.0),
        (-1, -1, 1.4142),
        (1, -1, 1.4142),
        (-1, 1, 1.4142),
        (1, 1, 1.4142),
    )
    max_d = 0.0
    while queue:
        cx, cy = queue.popleft()
        cd = float(dist_map[cy, cx])
        if cd > max_d:
            max_d = cd
        for dx, dy, wgt in nbrs:
            nx, ny = cx + dx, cy + dy
            if 0 <= nx < sw and 0 <= ny < sh and comp_mask[ny, nx]:
                nd = cd + wgt
                prev = float(dist_map[ny, nx])
                if prev < 0.0 or nd < prev:
                    dist_map[ny, nx] = nd
                    queue.append((nx, ny))
    return dist_map, max_d


def _sample_frontier_point(
    dist_map: npt.NDArray[np.float32],
    max_d_cells: float,
    arc_cells: float,
    *,
    player_xy: tuple[float, float],
    scale: int,
) -> tuple[float, float, float]:
    px, py = player_xy
    target_cells = min(max_d_cells, max(0.0, arc_cells))
    band = (dist_map >= max(0.0, target_cells - 2.5)) & (dist_map <= target_cells + 2.5)
    if not np.any(band):
        band = dist_map >= max(0.0, max_d_cells - 1.5)

    # Disambiguate split wavefronts (e.g. T-junctions) by choosing the frontier cluster
    # closest to straight ahead instead of averaging two opposite arms into empty grass.
    band_u8 = band.astype(np.uint8) * 255
    n_lbl, lbls, _, centroids = cv2.connectedComponentsWithStats(band_u8, connectivity=8)
    best_xy: tuple[float, float] | None = None
    best_bearing = 0.0
    best_abs = 999.0
    for lbl in range(1, n_lbl):
        tx = float(centroids[lbl][0]) * scale
        ty = float(centroids[lbl][1]) * scale
        bearing = math.degrees(math.atan2(tx - px, max(1.0, (py - ty) / _FORESHORTENING_Y)))
        if abs(bearing) < best_abs:
            best_abs = abs(bearing)
            best_bearing = bearing
            best_xy = (tx, ty)

    if best_xy is None:
        return (px, max(0.0, py - 120.0), 0.0)
    return (best_xy[0], best_xy[1], best_bearing)


def _check_overshot_side_arm(
    ribbon: Frame,
    *,
    px_s: int,
    py_s: int,
    scale: int,
    player_xy: tuple[float, float],
    rear_px: int,
    mask_px: int,
    preferred_side_sign: int = 0,
    include_feet_row: bool = False,
) -> LineContour2DPlan | None:
    """Detect a horizontal 90° bend just behind (or beside) the player's feet after a slight overshoot."""
    sh, sw = ribbon.shape[:2]
    y0 = max(0, py_s - 10) if include_feet_row else min(sh, py_s + 3)
    y1 = min(sh, py_s + 26)
    if y1 <= y0:
        return None
    left_arm = ribbon[y0:y1, max(0, px_s - 65) : max(0, px_s - 22)]
    right_arm = ribbon[y0:y1, min(sw, px_s + 22) : min(sw, px_s + 65)]
    left_px = int(np.count_nonzero(left_arm)) * (scale * scale)
    right_px = int(np.count_nonzero(right_arm)) * (scale * scale)
    if max(left_px, right_px) < 420:
        return None
    if preferred_side_sign < 0 and left_px >= 420:
        sign = -1.0
    elif preferred_side_sign > 0 and right_px >= 420:
        sign = 1.0
    else:
        sign = -1.0 if left_px >= right_px else 1.0
    px, py = player_xy
    tx = px + sign * 180.0
    return LineContour2DPlan(
        found=True,
        at_dead_end=False,
        bearing_deg=sign * 92.0,
        preview_bearing_deg=sign * 92.0,
        seed_xy=(px + sign * 95.0, py + 24.0),
        target_xy=(tx, py + 12.0),
        preview_xy=(tx, py + 12.0),
        dist_to_line_px=95.0,
        reach_px=180.0,
        rear_px=rear_px,
        mask_px=mask_px,
    )


def _check_offtrack_reacquire(
    ribbon: Frame,
    *,
    px_s: int,
    py_s: int,
    scale: int,
    player_xy: tuple[float, float],
    rear_px: int,
    mask_px: int,
    preferred_side_sign: int = 0,
) -> LineContour2DPlan | None:
    """Recover when the player overshot a corner onto grass and the entire ribbon sits behind/off-axis.

    Distinguishes a genuine straight dead-end (narrow vertical tail directly under feet, `dmin < 62 px`,
    horizontal width `< 140 px`) from an off-track / corner overshoot (`dmin >= 62 px` or wide lateral
    bend `bw >= 180 px` within `280 px` of feet).
    """
    num_lbl, labels, stats, _ = cv2.connectedComponentsWithStats(ribbon, connectivity=8)
    best_cand: tuple[float, float, float, float, float, float] | None = None
    for lbl in range(1, num_lbl):
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        bw_px = float(stats[lbl, cv2.CC_STAT_WIDTH]) * scale
        bh_px = float(stats[lbl, cv2.CC_STAT_HEIGHT]) * scale
        span_px = math.hypot(bw_px, bh_px)
        if area < 18 or span_px < 100.0:
            continue
        ys, xs = np.where(labels == lbl)
        dists = np.hypot((xs - px_s) * scale, (ys - py_s) * scale)
        idx = int(np.argmin(dists))
        dmin = float(dists[idx])
        if dmin > 280.0:
            continue
        # Reject a narrow vertical rear tail or brief forward blink on-track — only reacquire when
        # genuinely off-track onto grass with a clear lateral/corner track span in view.
        if dmin < 85.0 or bw_px < 180.0:
            continue
        # Pick the arm direction extending further sideways from the nearest point so the camera turns
        # cleanly toward the continuing corner leg rather than oscillating.
        sx_px = float(xs[idx]) * scale
        sy_px = float(ys[idx]) * scale
        left_count = int(np.count_nonzero(xs < px_s - 4))
        right_count = int(np.count_nonzero(xs > px_s + 4))
        if preferred_side_sign < 0 and left_count >= 6:
            sign = -1.0
        elif preferred_side_sign > 0 and right_count >= 6:
            sign = 1.0
        elif abs(right_count - left_count) >= 4:
            sign = 1.0 if right_count > left_count else -1.0
        else:
            sign = 1.0 if sx_px >= player_xy[0] else -1.0
        if best_cand is None or dmin < best_cand[0]:
            best_cand = (dmin, sx_px, sy_px, sign, span_px, bw_px)

    if best_cand is None:
        return None
    dmin, sx_px, sy_px, sign, span_px, _ = best_cand
    px, py = player_xy
    # Pivot strongly toward the continuing track arm so subsequent frames re-center the line ahead.
    bearing = sign * 95.0
    tx = px + sign * 180.0
    return LineContour2DPlan(
        found=True,
        at_dead_end=False,
        bearing_deg=bearing,
        preview_bearing_deg=bearing,
        seed_xy=(sx_px, sy_px),
        target_xy=(tx, sy_px),
        preview_xy=(tx, sy_px),
        dist_to_line_px=dmin,
        reach_px=min(span_px, 200.0),
        rear_px=rear_px,
        mask_px=mask_px,
    )


def plan_white_line_contour_2d(
    frame: Frame,
    *,
    lookahead_px: float = DEFAULT_LOOKAHEAD_PX,
    preview_px: float = DEFAULT_PREVIEW_PX,
    player_xy: tuple[float, float] | None = None,
    line_mask: Frame | None = None,
    seg_white_line_mask: Frame | None = None,
    preferred_side_sign: int = 0,
    fuse_cv_white_line: bool = False,
) -> LineContour2DPlan:
    """Compute a 2D Pure Pursuit steering plan from the white-line ribbon in `frame`."""
    if frame.ndim < 2 or frame.size == 0:
        return LineContour2DPlan(found=False, at_dead_end=False)
    h, w = frame.shape[:2]
    px, py = (
        (float(PLAYER_TILE_CENTER_XY[0]), float(PLAYER_TILE_CENTER_XY[1]))
        if player_xy is None
        else (float(player_xy[0]), float(player_xy[1]))
    )

    if line_mask is not None:
        raw_mask = line_mask
    elif seg_white_line_mask is not None and seg_white_line_mask.shape[:2] == (h, w):
        raw_mask = (
            cv2.bitwise_or(detect_route_line(frame), seg_white_line_mask)
            if fuse_cv_white_line
            else seg_white_line_mask
        )
    else:
        raw_mask = detect_route_line(frame)
    clean = _mask_hud_and_player(raw_mask)
    mask_px = int(np.count_nonzero(clean))
    if mask_px < 120:
        return LineContour2DPlan(found=False, at_dead_end=False, mask_px=mask_px)

    scale = _DOWNSCALE
    sh, sw = max(1, h // scale), max(1, w // scale)
    small = (cv2.resize(clean, (sw, sh), interpolation=cv2.INTER_AREA) > 0).astype(np.uint8) * 255
    k5 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    ribbon = cv2.morphologyEx(small, cv2.MORPH_CLOSE, k5)

    px_s = int(round(px / scale))
    py_s = int(round(py / scale))
    rear_y = min(sh, py_s + 6)  # ~24 px behind player feet

    rear_strip = ribbon[min(sh, py_s + 4) : min(sh, py_s + 60), max(0, px_s - 50) : min(sw, px_s + 50)]
    rear_px = int(np.count_nonzero(rear_strip)) * (scale * scale)

    fwd = ribbon.copy()
    fwd[rear_y:, :] = 0
    # Clear tiny disconnected under-shoe stub right beneath feet so we always lock the true forward ribbon.
    fwd[max(0, py_s - 2) : rear_y, max(0, px_s - 12) : min(sw, px_s + 12)] = 0
    num_lbl, labels, stats, _ = cv2.connectedComponentsWithStats(fwd, connectivity=8)

    best_comp: int | None = None
    best_score = 1e9
    best_seed: tuple[int, int] | None = None
    best_seed_dist = 1e9
    anchor_y_s = py_s - 6
    for lbl in range(1, num_lbl):
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        span = math.hypot(bw, bh) * scale
        if area < 8 or span < 44.0:
            continue
        ys, xs = np.where(labels == lbl)
        dists = np.hypot((xs - px_s) * scale, (ys - anchor_y_s) * scale)
        idx = int(np.argmin(dists))
        dmin = float(dists[idx])
        if dmin > _MAX_ATTACH_DIST_PX:
            continue
        score = dmin + (120.0 if span < 100.0 else 0.0)
        if preferred_side_sign != 0:
            seed_dx = (float(xs[idx]) - px_s) * scale
            comp_dx = (float(np.mean(xs)) - px_s) * scale
            if seed_dx * preferred_side_sign < -18.0 and comp_dx * preferred_side_sign < -35.0:
                score += 95.0
        if score < best_score:
            best_score = score
            best_comp = lbl
            best_seed = (int(xs[idx]), int(ys[idx]))
            best_seed_dist = dmin

    if best_comp is None or best_seed is None:
        overshot = _check_overshot_side_arm(
            ribbon,
            px_s=px_s,
            py_s=py_s,
            scale=scale,
            player_xy=(px, py),
            rear_px=rear_px,
            mask_px=mask_px,
            preferred_side_sign=preferred_side_sign,
        )
        if overshot is not None:
            return overshot
        reacquire = _check_offtrack_reacquire(
            ribbon,
            px_s=px_s,
            py_s=py_s,
            scale=scale,
            player_xy=(px, py),
            rear_px=rear_px,
            mask_px=mask_px,
            preferred_side_sign=preferred_side_sign,
        )
        if reacquire is not None:
            return reacquire
        return LineContour2DPlan(
            found=False,
            at_dead_end=(rear_px >= _REAR_DEAD_END_MIN_PX),
            rear_px=rear_px,
            mask_px=mask_px,
        )

    comp_mask = labels == best_comp
    sx, sy = best_seed
    dist_map, max_d_cells = _geodesic_bfs(comp_mask, sx, sy)
    raw_reach_px = max_d_cells * scale
    seed_x = float(sx * scale)
    seed_y = float(sy * scale)

    # Discount vertical torso-occlusion gap when the line runs straight through the player.
    torso_inline = seed_y <= py - 40.0 and abs(seed_x - px) <= 95.0
    if torso_inline:
        dist_to_line = abs(seed_x - px)
        gap_credit = min(best_seed_dist, 140.0)
    else:
        dist_to_line = math.hypot(seed_x - px, max(0.0, seed_y - (py - 80.0)))
        gap_credit = min(best_seed_dist, 90.0)

    # Total forward reach from the player's feet (counting the player-body occluded straight span).
    reach_px = raw_reach_px + (gap_credit if raw_reach_px >= 40.0 else 0.0)

    near_cells = max(28.0, float(lookahead_px) - gap_credit) / scale
    far_cells = max(48.0, float(preview_px) - gap_credit) / scale
    tx, ty, b_near = _sample_frontier_point(dist_map, max_d_cells, near_cells, player_xy=(px, py), scale=scale)
    ptx, pty, b_far = _sample_frontier_point(dist_map, max_d_cells, far_cells, player_xy=(px, py), scale=scale)

    at_dead_end = raw_reach_px < _MIN_FORWARD_REACH_PX and rear_px >= _REAR_DEAD_END_MIN_PX
    if at_dead_end:
        # Even when a tiny (<52 px) corner stub remains ahead of the feet (e.g. after returning from
        # shore-approach fishing right at a 90° bend), check for a continuing lateral side arm before
        # declaring a dead-end and triggering a false 180° turnaround.
        side_arm = _check_overshot_side_arm(
            ribbon,
            px_s=px_s,
            py_s=py_s,
            scale=scale,
            player_xy=(px, py),
            rear_px=rear_px,
            mask_px=mask_px,
            preferred_side_sign=preferred_side_sign,
            include_feet_row=True,
        )
        if side_arm is not None:
            return side_arm
    return LineContour2DPlan(
        found=True,
        at_dead_end=at_dead_end,
        bearing_deg=b_near,
        preview_bearing_deg=b_far,
        seed_xy=(seed_x, seed_y),
        target_xy=(tx, ty),
        preview_xy=(ptx, pty),
        dist_to_line_px=dist_to_line,
        reach_px=reach_px,
        rear_px=rear_px,
        mask_px=mask_px,
    )


def white_line_steer_step(bearing_deg: float, last_bearing_deg: float) -> tuple[bool, int]:
    """Pure Pursuit yaw steering law for white-line patrol: returns `(need_pivot, dx)`."""
    b = float(bearing_deg)
    prev = float(last_bearing_deg)
    if abs(b) > _PIVOT_BEARING_DEG:
        dx = int(max(-260, min(260, round(b * 4.5))))
        return (True, dx)
    if abs(b) <= _STEER_DEADBAND_DEG:
        return (False, 0)
    if prev * b < 0.0 and abs(prev) < 35.0:
        gain, cap = 2.0, 150
    elif abs(b) >= 16.0 and prev * b > 0.0:
        gain, cap = 3.5, 195
    else:
        gain, cap = 2.5, 150
    dx = int(max(-cap, min(cap, round(b * gain))))
    return (False, dx if abs(dx) >= 12 else 0)


def should_white_line_sprint(
    *,
    walking: bool,
    plan: LineContour2DPlan | None,
    has_fish_candidate: bool = False,
    fish_confirm_streak: int = 0,
    turn_in_place: bool = False,
    stall_ticks: int = 0,
    currently_sprinting: bool = False,
    straight_ticks: int = 3,
) -> bool:
    """Decide whether white-line patrol should hold Shift sprint (auto-brakes on bends/fish/ends)."""
    if (
        (not walking)
        or plan is None
        or (not plan.found)
        or plan.at_dead_end
        or has_fish_candidate
        or fish_confirm_streak > 0
        or turn_in_place
        or stall_ticks > 0
    ):
        return False
    min_reach = 195.0 if currently_sprinting else 235.0
    if float(plan.reach_px) < min_reach:
        return False
    max_dist = 110.0 if currently_sprinting else 75.0
    if float(plan.dist_to_line_px) > max_dist:
        return False
    max_bearing = 15.0 if currently_sprinting else 10.0
    max_preview = 22.0 if currently_sprinting else 16.0
    if abs(float(plan.bearing_deg)) > max_bearing or abs(float(plan.preview_bearing_deg)) > max_preview:
        return False
    if (not currently_sprinting) and int(straight_ticks) < 3:
        return False
    return True


def smooth_white_line_turnaround(
    runtime: Runtime,
    adapter: ForegroundInput,
    *,
    plan_fn: Callable[[Frame], LineContour2DPlan] = plan_white_line_contour_2d,
    camera_move_fn: Callable[..., object] | None = None,
    turn_sign: int = 1,
) -> bool:
    """Smoothly rotate ~180° until the reverse white line locks straight ahead."""
    move_fn = _nav_ctrl.relative_camera if camera_move_fn is None else camera_move_fn
    sign = 1 if turn_sign >= 0 else -1
    total_dx = 0
    adapter.check()
    while total_dx < _TURNAROUND_MAX_DX and not runtime.stopped:
        step_dx = sign * _TURNAROUND_STEP_DX
        move_fn(runtime.controller, step_dx, 0)
        total_dx += abs(step_dx)
        runtime.sleep(0.055)
        if total_dx < _TURNAROUND_MIN_DX:
            continue
        frame = runtime.capture()
        if frame is None:
            continue
        plan = plan_fn(frame)
        if (
            plan.found
            and not plan.at_dead_end
            and plan.reach_px >= _TURNAROUND_LOCK_REACH_PX
            and abs(plan.bearing_deg) <= _TURNAROUND_LOCK_BEARING_DEG
        ):
            pitch_to_top_down(runtime, adapter, steps=2, dy_step=160, camera_move_fn=move_fn)
            return True
    pitch_to_top_down(runtime, adapter, steps=2, dy_step=160, camera_move_fn=move_fn)
    return not runtime.stopped
