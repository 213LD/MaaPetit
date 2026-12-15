"""各砍树路线共用的输入释放、步行模式与安全进食。"""
from __future__ import annotations

from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_vision import (
    CENTER_TOAST_ROI,
    MAX_EAT_ATTEMPTS,
    NO_STAMINA_KEYWORDS,
    detect_incoming_call_popup,
    has_fishing_blocking_popup_cue,
    is_map_overlay_frame,
)
from maapetit.agent.food_vision import FoodVision, perform_safe_eat
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation.beacon_nav import _is_sprinting
from maapetit.agent.navigation.controller import ForegroundInput
from maapetit.agent.tree_chopping_vision import TreeChoppingVision


def hold_binding_timed(adapter: ForegroundInput, binding_name: str, seconds: float) -> None:
    """Hold a single logical `GameKeys` key or mouse button for `seconds`, always releasing it."""
    dur = float(seconds)
    if dur <= 0.0:
        return
    adapter.check()
    with adapter.pressed(binding_name):
        adapter.wait(dur, restore=False)


def ensure_walk_mode(runtime: Runtime, adapter: ForegroundInput, frame: Frame | None) -> None:
    """Disable sprint if active so grid-cell micro-steps never overshoot corners."""
    if frame is None or not _is_sprinting(
        frame,
        vertical_scale=getattr(runtime, "capture_vertical_scale", 1.0),
        horizontal_scale=getattr(runtime, "capture_horizontal_scale", 1.0),
    ):
        return
    hold_binding_timed(adapter, "toggle_run", .04)
    runtime.sleep(0.08)


def _stamina_toast_visible(runtime: Runtime, food_vision: FoodVision, frame: Frame | None) -> bool:
    """Whether the centre "没力气" toast is still on screen (template or OCR), for `perform_safe_eat`."""
    if frame is None:
        return False
    if food_vision.toast_ready and food_vision.inspect(frame).low_stamina_toast:
        return True
    if callable(getattr(runtime, "find_text", None)):
        return runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame) is not None
    return False


def _make_axe_idle_ready_fn(
    runtime: Runtime,
    vision: TreeChoppingVision,
    dialogue_detector: DialogueDetector | None = None,
):
    """Build the single-argument `ready(frame)` callback expected by `perform_safe_eat`.

    The same blocker checks as the fishing pre-eat guard (map overlay, incoming-call / blocking popups,
    dialogue), without its fishing-rod HUD part, plus the axe HUD check: the bottom-right `Tab` tool badge
    must be visible (idle, not mid-swing or in a menu).
    """

    def _ready(frame: Frame | None) -> bool:
        if frame is None:
            return False
        if is_map_overlay_frame(frame):
            return False
        if detect_incoming_call_popup(frame) is not None or has_fishing_blocking_popup_cue(frame):
            return False
        if dialogue_detector is not None and dialogue_detector.detect(frame) is not None:
            return False
        return not vision.tool_tab_ready or vision.is_tool_visible(frame, runtime=runtime)

    return _ready


def ensure_stamina(
    runtime: Runtime,
    adapter: ForegroundInput,
    vision: TreeChoppingVision,
    food_vision: FoodVision,
    frame: Frame | None,
    *,
    auto_eat: bool,
    force_eat: bool = False,
    dialogue_detector: DialogueDetector | None = None,
) -> tuple[bool, int, Frame | None]:
    """Check zero-hunger HUD (or forced low-stamina toast) and safely press `Z` to eat if enabled."""
    if frame is None:
        return (True, 0, frame)
    food_st = food_vision.inspect(frame) if food_vision.ready else None
    if not force_eat and (food_st is None or not (food_st.hud_visible and food_st.hunger_zero)):
        return (True, 0, frame)

    adapter.release()
    if not auto_eat:
        runtime.log("检测到角色没有力气且未开启自动吃食物，自动砍树安全停止。")
        return (False, 0, frame)
    if food_st is not None and food_st.hud_visible and not food_st.food_configured:
        runtime.log("检测到角色没有力气，但快捷栏未配置便携食物，自动砍树安全停止。")
        return (False, 0, frame)

    ready_fn = _make_axe_idle_ready_fn(runtime, vision, dialogue_detector=dialogue_detector)
    # A swing can hit "没力气" while the hunger bar is not at 0 yet, with only the OCR toast as evidence.
    # Then `perform_safe_eat` would read the first idle frame as recovered unless it also waits for the
    # toast to go, so `Z` actually has to land before chopping resumes.
    toast_fn = (lambda f: _stamina_toast_visible(runtime, food_vision, f)) if force_eat else None
    ate_ok, eaten_now, latest = perform_safe_eat(
        runtime,
        food_vision,
        frame,
        max_attempts=MAX_EAT_ATTEMPTS,
        stamina_toast_active_fn=toast_fn,
        idle_hud_ready_fn=ready_fn,
        pre_eat_ready_fn=ready_fn,
        pre_eat_settle_s=0.12,
    )
    if ate_ok:
        if eaten_now > 0:
            runtime.log("检测到体力不足，已自动按 Z 补充食物。", detail=True)
        return (True, eaten_now, latest)

    runtime.log("连续按 Z 后仍未能恢复体力（便携食物已耗尽或处于冷却），自动砍树安全停止。")
    return (False, 0, latest)
