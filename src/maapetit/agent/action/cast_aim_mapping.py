"""Cast-retune calibration action for the independent cast-aim entry.

The fishing cast area is a third-person forward fan, not the full screen.  When
no explicit probe points are supplied, the calibration measures the reticle's
reachable boundary first, then samples inside that measured fan.  Unmatched
targets fall back to the actual reticle position.  This is a manual
experimental task: a valid cache is reused by default, while normal fishing
does not start calibration automatically and instead fails when the cache is
missing.  The action holds the cast button, probes the reticle, and uses the
existing land-pull cancel path before releasing.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, replace
from typing import Any, cast

from maa.custom_action import CustomAction

from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.cast_aim_calibration import (
    CAST_AIM_GAIN_MAX,
    CAST_AIM_GAIN_MIN,
    CastAimGainStore,
    normalize_cast_aim_mode,
)
from maapetit.agent.cast_aim_local_gain import CastAimLocalGainTable
from maapetit.agent.cast_aim_mapping_diagnostic import (
    MappingDiagnosticResult,
    run_input_mapping_diagnostic,
)
from maapetit.agent.coastal_vision import (
    CoastalAdaptiveTracker,
    CoastalVision,
    detect_ocean_side,
    segment_open_ocean,
)
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_vision import FishingVision, ensure_fishing_rod_equipped
from maapetit.agent.fishing_shared import FishingModeConfig, pitch_to_top_down
from maapetit.agent.game_view import DisplayProfile
from maapetit.agent.navigation.controller import ForegroundInput
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import TaskStopped


# Player screen center is ~(640, 420).  When no explicit target points are
# supplied, the diagnostic measures the reachable cast fan and samples at safe
# midpoints inside it instead of assuming a full-screen rectangle.

_CALIBRATION_VIEW_CONFIG = FishingModeConfig(mode_label="抛竿标定")


def _target_points(raw: object) -> tuple[tuple[float, float], ...] | None:
    if not isinstance(raw, (list, tuple)):
        return None
    points: list[tuple[float, float]] = []
    for item in raw:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            continue
        try:
            x, y = float(cast(Any, item[0])), float(cast(Any, item[1]))
        except (TypeError, ValueError):
            continue
        if 0.0 <= x <= 1280.0 and 0.0 <= y <= 720.0:
            points.append((x, y))
    return tuple(points) or None


@dataclass(frozen=True)
class CastAimCalibrationRun:
    skipped: bool
    succeeded: bool
    result: MappingDiagnosticResult | None = None


_CALIBRATION_FAILURE_MESSAGES: dict[str, str] = {
    "reticle_not_found": (
        "初始连续找不到抛竿准星；请站在河边/鱼塘边，选择没有红色地面、"
        "红砖等干扰的区域，并调整视角让准星清晰可见后重试。"
    ),
    "reticle_lost": (
        "扫描过程中准星持续不可见；请选择河边/鱼塘边没有红色地面、红砖等"
        "干扰的区域，保持准星清晰可见后重试。"
    ),
    "reticle_missing": (
        "回退后仍找不到准星；请选择河边/鱼塘边没有红色地面、红砖等干扰的"
        "区域后重试。"
    ),
    "input_lost": "鼠标输入发送失败，标定已取消。",
    "stopped": "标定被停止，未写入倍率。",
    "range_boundary_not_found": (
        "无法测量抛竿可达范围边界；请调整站位或视角后重试。"
    ),
    "range_return_not_converged": "准星无法回到标定起点，标定失败。",
}


def _calibration_failure_message(
    result: MappingDiagnosticResult,
    saved: bool,
) -> str:
    reason = _CALIBRATION_FAILURE_MESSAGES.get(result.reason)
    if reason is not None:
        return f"抛竿标定{'已取消' if result.cancelled else '失败'}：{reason}"
    if result.cancelled:
        return "抛竿标定已取消，未写入倍率。"
    if not result.samples:
        return "抛竿标定失败：没有采集到有效样本，请确认准星可见后重试。"
    if result.global_gain_x is None or result.global_gain_y is None:
        valid_x = sum(
            1
            for sample in result.samples
            if sample.gain_x is not None
            and CAST_AIM_GAIN_MIN <= sample.gain_x <= CAST_AIM_GAIN_MAX
        )
        valid_y = sum(
            1
            for sample in result.samples
            if sample.gain_y is not None
            and CAST_AIM_GAIN_MIN <= sample.gain_y <= CAST_AIM_GAIN_MAX
        )
        return (
            "抛竿标定失败：未获得完整的 X/Y 轴有效位移"
            f"（有效样本 X={valid_x}，Y={valid_y}），"
            "请保持最俯视视角、准星清晰可见后重试。"
        )
    if not saved:
        return "抛竿标定失败：标定缓存写入失败，请检查配置目录权限或磁盘空间。"
    return "抛竿标定失败，未写入有效倍率。"


def cast_aim_cache_ready(
    mode: str,
    content_size: tuple[int, int] | None,
) -> bool:
    """Return True only when the mode's global calibration has both axes."""
    if content_size is None or mode not in ("coastal", "pond"):
        return False
    state = CastAimGainStore(
        normalize_cast_aim_mode(mode), content_size
    ).load_state()
    return state is not None and state.complete


def _seed_tracker_from_store(
    tracker: CoastalAdaptiveTracker | None,
    store: CastAimGainStore,
) -> None:
    if tracker is None:
        return
    seed = store.load_seed()
    if seed is not None:
        tracker.record_reticle_gain(
            seed.x,
            seed.y,
            observed=(seed.observed_x, seed.observed_y),
            max_gain=CAST_AIM_GAIN_MAX,
        )


def run_cast_aim_calibration(
    runtime: Runtime,
    adapter: ForegroundInput,
    fishing_vision: FishingVision,
    coastal_vision: CoastalVision,
    *,
    mode: str,
    ocean_side: str | None = None,
    cancel_direction: str | None = None,
    target_points: tuple[tuple[float, float], ...] | None = None,
    step_px: int = 80,
    force: bool = False,
    tracker: CoastalAdaptiveTracker | None = None,
) -> CastAimCalibrationRun:
    """Run the independent cast calibration once, or reuse an existing cache.

    The manual calibration task uses this helper.  A missing/partial cache
    triggers the measurement; a complete cache only seeds the in-memory tracker.
    `force` and `tracker` are internal test/advanced hooks, not exposed by the
    experimental task UI.  Water/route discovery is intentionally left to the
    fishing task's startup 360-degree search; calibration only needs the rod and
    a usable reticle mapping.
    """
    if mode not in ("coastal", "pond"):
        raise ValueError(f"Unsupported calibration mode: {mode}")
    calibration_mode = normalize_cast_aim_mode(mode)
    runtime.capture()
    viewport = getattr(runtime, "frame_viewport", None)
    content_size = getattr(viewport, "content_size", None)
    if content_size is None:
        runtime.log("无法读取游戏分辨率，跳过抛竿瞄准标定。", detail=True)
        runtime.log("抛竿标定失败：无法读取游戏分辨率。")
        return CastAimCalibrationRun(False, False)
    store = CastAimGainStore(calibration_mode, content_size)
    state = store.load_state()
    if not force and state is not None and state.complete:
        _seed_tracker_from_store(tracker, store)
        runtime.log(
            f"检测到已有 cast_aim_v2 标定（{mode} {content_size[0]}x{content_size[1]}），"
            "跳过标定，直接继续后续任务。",
        )
        return CastAimCalibrationRun(True, True)
    if mode == "coastal" and ocean_side in (None, "auto"):
        side_frame = runtime.capture()
        ocean_mask = segment_open_ocean(side_frame, tracker=CoastalAdaptiveTracker())
        ocean_side = detect_ocean_side(side_frame, ocean_mask=ocean_mask) or "right"
        runtime.log(
            f"抛竿标定自动识别海洋方向：{'左' if ocean_side == 'left' else '右'}。",
            detail=True,
        )
    if ocean_side is None:
        ocean_side = "right"
    if not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
        runtime.log("抛竿瞄准标定未切换到鱼竿，任务中止。", detail=True)
        runtime.log("抛竿标定失败：未能切换到鱼竿，请确认当前可以装备鱼竿后重试。")
        return CastAimCalibrationRun(False, False)
    runtime.log(
        "请站在河边/鱼塘边，选择没有红色地面或红砖的区域进行标定；"
        "标定期间请勿移动鼠标，开始时会自动锁定最俯视视角；"
        "标定完成后将自动继续已添加的后续任务。"
    )
    # The production cast always fits in the top-down camera.  Measuring the
    # reticle in the third-person default view gives a different vertical gain
    # and a skewed reachable fan, so lock the same view before probing.
    pitch_to_top_down(runtime, adapter, _CALIBRATION_VIEW_CONFIG)
    if runtime.stopped:
        return CastAimCalibrationRun(False, False)
    runtime.log("已自动锁定最俯视视角，开始测量准星映射。", detail=True)

    seed = store.load_seed()
    navigation_gain = (seed.x, seed.y) if seed is not None else None
    table_path = store.path.with_name(f"local-{store.path.name}")
    try:
        result = run_input_mapping_diagnostic(
            runtime,
            adapter,
            coastal_vision,
            fishing_vision=fishing_vision,
            target_points=target_points,
            auto_range=target_points is None,
            ocean_side=ocean_side,
            cancel_direction=cancel_direction,
            step_px=step_px,
            calibration_mode=mode,
            local_table_path=table_path,
            navigation_gain=navigation_gain,
        )
    except TaskStopped:
        raise
    except Exception:
        runtime.log(
            "抛竿标定失败：标定执行过程中发生异常，请导出日志反馈。",
            after_stop=runtime.stopped,
        )
        raise
    saved = False
    local_table_saved = False
    if (
        not result.cancelled
        and result.global_gain_x is not None
        and result.global_gain_y is not None
    ):
        gain = (result.global_gain_x, result.global_gain_y)
        if result.needs_local and result.points:
            # First make the global cache usable with local disabled.  Only
            # after the local table is safely on disk do we flip the global
            # flag to enable it.  A failed second write leaves local ignored,
            # never a new local table paired with an old/missing global file.
            saved = store.save(gain, needs_local=False)
            if saved:
                table = CastAimLocalGainTable(
                    calibration_mode,
                    content_size,
                    path=table_path,
                )
                local_table_saved = bool(table.save(result.points))
                if local_table_saved:
                    if not store.save(gain, needs_local=True):
                        local_table_saved = False
                        try:
                            table_path.unlink(missing_ok=True)
                        except OSError:
                            runtime.log(
                                "启用局部表时全局缓存更新失败，且旧局部表清理失败；"
                                "当前全局缓存仍为禁用局部表状态。",
                                detail=True,
                            )
        else:
            saved = store.save(gain, needs_local=False)
        if saved:
            _seed_tracker_from_store(tracker, store)
            if not local_table_saved:
                try:
                    table_path.unlink(missing_ok=True)
                except OSError:
                    runtime.log(
                        "旧局部增益表清理失败；本次全局标定已禁用局部表，后续不会加载该旧文件。",
                        detail=True,
                    )
    if local_table_saved != result.local_table_saved:
        result = replace(result, local_table_saved=local_table_saved)
    succeeded = (
        bool(result.samples)
        and not result.cancelled
        and result.global_gain_x is not None
        and result.global_gain_y is not None
        and saved
    )
    if result.cancelled:
        runtime.log("抛竿映射标定已取消，未写入新倍率。", detail=True)
    elif not succeeded:
        runtime.log("抛竿映射标定未成功，未写入有效倍率。", detail=True)
    if not succeeded:
        runtime.log(
            _calibration_failure_message(result, saved),
            after_stop=result.reason == "stopped",
        )
    observer_note = ""
    if result.observer_samples:
        first = result.observer_samples[0]
        last = result.observer_samples[-1]
        observer_note = (
            f"独立观测 {len(result.observer_samples)} 条，"
            f"首末准星 ({first.x:.0f},{first.y:.0f})→({last.x:.0f},{last.y:.0f})，"
        )
    range_note = ""
    if result.range_endpoints:
        radii = [
            math.hypot(ex - 640.0, ey - 420.0)
            for _name, ex, ey in result.range_endpoints
        ]
        range_note = f"可达边界半径 {min(radii):.0f}..{max(radii):.0f}px，"
    outcome = "完成" if succeeded else ("已取消" if result.cancelled else "失败")
    runtime.log(
        f"抛竿映射标定{outcome}：样本 {len(result.samples)}，"
        f"{range_note}{observer_note}"
        f"全局倍率 ({result.global_gain_x},{result.global_gain_y})，"
        f"需要局部表={result.needs_local}，局部表写入={local_table_saved}，"
        f"缓存写入={saved}，取消={result.cancelled}，原因={result.reason or '-'}。",
        detail=True,
    )
    return CastAimCalibrationRun(False, succeeded, result)


@agent_action("maapetit.cast_aim_mapping_diagnostic")
class CastAimMappingDiagnosticAction(CustomAction):
    """Hold LMB, calibrate reticle input mapping, then safely cancel."""

    def run(self, context, argv):
        runtime = Runtime(context)
        params = parse_custom_param(getattr(argv, "custom_action_param", None), "抛竿瞄准标定参数")
        adapter = runtime._foreground_input()
        fishing_vision = FishingVision(
            fullscreen=runtime.display_profile == DisplayProfile.FULLSCREEN,
            horizontal_scale_fn=lambda: runtime.capture_horizontal_scale,
        )
        calibration_mode = str(params.get("calibration_mode") or "coastal").strip().lower()
        if calibration_mode not in ("coastal", "pond"):
            calibration_mode = "coastal"
        try:
            step_px = max(20, min(240, int(params.get("step_px", 80))))
        except (TypeError, ValueError):
            step_px = 80
        run = run_cast_aim_calibration(
            runtime,
            adapter,
            fishing_vision,
            CoastalVision(),
            mode=calibration_mode,
            ocean_side=(
                str(params["ocean_side"])
                if params.get("ocean_side") is not None
                else None
            ),
            cancel_direction=(
                str(params["cancel_direction"])
                if params.get("cancel_direction") is not None
                else None
            ),
            target_points=_target_points(params.get("target_points")),
            step_px=step_px,
            force=bool(params.get("force", False)),
        )
        return bool(run.succeeded)
