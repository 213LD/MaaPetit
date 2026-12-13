"""Shared runtime helpers for fixed-spot, coastal patrol, and bazaar bridge fishing actions.

Centralizes shared runtime mechanics across `fishing`, `coastal_fishing`, and
`bazaar_bridge_fishing` while preserving all mode-specific vision thresholds,
HSV/ROI boxes, timing constants, and public action registrations.
"""
from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Protocol, TypeVar, assert_never, cast

from maapetit.agent import debug_hud, fishing_vision as _fv, food_vision as _food_v
from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_vision import (
    BiteHit,
    CENTER_TOAST_ROI,
    CatchOcrResult,
    FishingVision,
    MAX_EAT_ATTEMPTS,
    NO_STAMINA_KEYWORDS,
    ReelNetworkStatus,
    ReelResult,
)
from maapetit.agent.food_vision import FoodVision
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation import controller as _nav_ctrl
from maapetit.agent.navigation.controller import ForegroundInput
from maapetit.agent.network_recovery import (
    NetworkFatal,
    NetworkOk,
    NetworkReconnectGuard,
    NetworkRecovered,
    NetworkRecoveryOutcome,
    NetworkStopped,
)
from maapetit.agent.task_control import task_time
from maapetit.agent.time_budget import timed

if TYPE_CHECKING:
    from maapetit.agent.coastal_vision import CastReticle
    from maapetit.agent.daily.exploration import DialogueHit
    from maapetit.agent.fishing_vision import _RetractRuntime
    from maapetit.agent.navigation.controller import ControllerProtocol


_HookT = TypeVar("_HookT")


class _FinishCatchDialogueFn(Protocol):
    def __call__(
        self,
        runtime: Runtime,
        vision: FishingVision,
        detect_dialogue: Callable[[Frame], DialogueHit | None],
        *,
        dialogue_frame: Frame | None = None,
        toast_frames: Sequence[Frame] = (),
        recognize_name: bool = False,
        detect_radiant: bool = False,
        screenshot_dir: Path | None = None,
        mask_screenshot_uid: bool = True,
    ) -> CatchOcrResult: ...


class _MakePreEatReadyFn(Protocol):
    def __call__(
        self,
        vision: FishingVision,
        *,
        dialogue_detector: DialogueDetector | None = None,
    ) -> Callable[[Frame], bool] | None: ...


class _PerformSafeEatFn(Protocol):
    def __call__(
        self,
        runtime: Runtime,
        food_vision: FoodVision,
        ref_frame: Frame,
        *,
        max_attempts: int = ...,
        stamina_toast_active_fn: Callable[[Frame], bool] | None = None,
        idle_hud_ready_fn: Callable[[Frame], bool] | None = None,
        pre_eat_ready_fn: Callable[[Frame], bool] | None = None,
        pre_eat_settle_s: float = ...,
    ) -> tuple[bool, int, Frame]: ...


class _RecognizeCatchInfoFn(Protocol):
    def __call__(
        self,
        runtime: Runtime,
        *,
        dialogue_frame: Frame | None = None,
        toast_frames: Sequence[Frame] = (),
        live_fallback: bool = True,
        screenshot_dir: Path | None = None,
        mask_screenshot_uid: bool = True,
    ) -> CatchOcrResult: ...


class _RetractIfLineActiveFn(Protocol):
    def __call__(
        self,
        runtime: Runtime,
        adapter: ForegroundInput | None,
        vision: FishingVision,
        ref_frame: Frame,
        *,
        retract_fn: Callable[[_RetractRuntime, ForegroundInput, FishingVision], bool] | None = None,
    ) -> Frame: ...


class _RunReelLoopFn(Protocol):
    def __call__(
        self,
        adapter: ForegroundInput,
        vision: FishingVision,
        *,
        capture_frame: Callable[[], Frame | None],
        sleep_fn: Callable[[float], bool | None],
        is_stopped: Callable[[], bool],
        now_fn: Callable[[], float],
        detect_dialogue: Callable[[Frame], DialogueHit | None] | None = None,
        detect_reticle: Callable[[Frame], CastReticle | None] | None = None,
        reel_timeout: float = ...,
        allow_background: bool = ...,
        red_line_bounds: tuple[int, int, int, int] = ...,
        dismiss_blocking_popup: Callable[[Frame], bool] | None = None,
        check_network_disconnect: Callable[[Frame], ReelNetworkStatus | None] | None = None,
    ) -> ReelResult: ...


def _hook_from_namespace(namespace: Mapping[str, object], name: str, default: _HookT) -> _HookT:
    if name not in namespace:
        return default
    return cast(_HookT, namespace[name])


@dataclass(frozen=True)
class FishingRuntimeHooks:
    """Injectable runtime callables that preserve caller-module monkeypatching."""

    dismiss_fishing_blocking_popup: Callable[[Runtime, Frame | None], tuple[bool, Frame]] = (
        _fv.dismiss_fishing_blocking_popup
    )
    finish_catch_dialogue: _FinishCatchDialogueFn = _fv.finish_catch_dialogue
    has_fishing_blocking_popup_cue: Callable[[Frame], bool] = _fv.has_fishing_blocking_popup_cue
    inspect_catch_toast_rarity: Callable[
        [Sequence[Frame]], tuple[str | None, tuple[int, int, int] | None]
    ] = _fv.inspect_catch_toast_rarity
    is_cast_line_active: Callable[[FishingVision, Frame], bool] = _fv.is_cast_line_active
    is_idle_hud: Callable[[FishingVision, Frame], bool] = _fv.is_idle_hud
    make_idle_hud_ready_fn: Callable[[FishingVision], Callable[[Frame], bool] | None] = (
        _fv.make_idle_hud_ready_fn
    )
    make_pre_eat_ready_fn: _MakePreEatReadyFn = _fv.make_pre_eat_ready_fn
    perform_safe_eat: _PerformSafeEatFn = _food_v.perform_safe_eat
    recognize_catch_info: _RecognizeCatchInfoFn = _fv.recognize_catch_info
    relative_camera: Callable[[ControllerProtocol, int, int], object] = _nav_ctrl.relative_camera
    retract_cast_and_wait: Callable[[_RetractRuntime, ForegroundInput, FishingVision], bool] = (
        _fv.retract_cast_and_wait
    )
    retract_if_line_still_active: _RetractIfLineActiveFn = _fv.retract_if_line_still_active
    run_reel_loop: _RunReelLoopFn = _fv.run_reel_loop

    @classmethod
    def from_namespace(cls, namespace: Mapping[str, object]) -> FishingRuntimeHooks:
        return cls(
            dismiss_fishing_blocking_popup=_hook_from_namespace(
                namespace, "dismiss_fishing_blocking_popup", _fv.dismiss_fishing_blocking_popup
            ),
            finish_catch_dialogue=_hook_from_namespace(
                namespace, "finish_catch_dialogue", _fv.finish_catch_dialogue
            ),
            has_fishing_blocking_popup_cue=_hook_from_namespace(
                namespace, "has_fishing_blocking_popup_cue", _fv.has_fishing_blocking_popup_cue
            ),
            inspect_catch_toast_rarity=_hook_from_namespace(
                namespace, "inspect_catch_toast_rarity", _fv.inspect_catch_toast_rarity
            ),
            is_cast_line_active=_hook_from_namespace(
                namespace, "is_cast_line_active", _fv.is_cast_line_active
            ),
            is_idle_hud=_hook_from_namespace(namespace, "is_idle_hud", _fv.is_idle_hud),
            make_idle_hud_ready_fn=_hook_from_namespace(
                namespace, "make_idle_hud_ready_fn", _fv.make_idle_hud_ready_fn
            ),
            make_pre_eat_ready_fn=_hook_from_namespace(
                namespace, "make_pre_eat_ready_fn", _fv.make_pre_eat_ready_fn
            ),
            perform_safe_eat=_hook_from_namespace(
                namespace, "perform_safe_eat", _food_v.perform_safe_eat
            ),
            recognize_catch_info=_hook_from_namespace(
                namespace, "recognize_catch_info", _fv.recognize_catch_info
            ),
            relative_camera=_hook_from_namespace(
                namespace, "relative_camera", _nav_ctrl.relative_camera
            ),
            retract_cast_and_wait=_hook_from_namespace(
                namespace, "retract_cast_and_wait", _fv.retract_cast_and_wait
            ),
            retract_if_line_still_active=_hook_from_namespace(
                namespace, "retract_if_line_still_active", _fv.retract_if_line_still_active
            ),
            run_reel_loop=_hook_from_namespace(namespace, "run_reel_loop", _fv.run_reel_loop),
        )


DEFAULT_HOOKS = FishingRuntimeHooks()


@dataclass(frozen=True)
class FishingModeConfig:
    """Immutable per-mode configuration passed to shared fishing runtime helpers."""

    mode_label: str
    pitch_steps: int = 12
    pitch_dy: int = 240
    pitch_settle_s: float = 0.12


def _never_expired() -> bool:
    return False


def _never_escaped(_frame: Frame, _now: float, _start: float) -> bool:
    return False


def _noop() -> None:
    return None


def is_zero_hunger(food_vision: FoodVision, frame: Frame) -> bool:
    """Return True when the food HUD is visible and hunger is depleted."""
    if not food_vision.ready:
        return False
    st = food_vision.inspect(frame)
    return bool(st.hud_visible and st.hunger_zero)


def pitch_to_top_down(
    runtime: Runtime,
    adapter: ForegroundInput,
    mode: FishingModeConfig,
    *,
    steps: int | None = None,
    dy_step: int | None = None,
    settle_s: float | None = None,
    hooks: FishingRuntimeHooks = DEFAULT_HOOKS,
) -> None:
    """Push third-person camera pitch smoothly down to the maximum top-down angle."""
    resolved_steps = mode.pitch_steps if steps is None else steps
    resolved_dy = mode.pitch_dy if dy_step is None else dy_step
    resolved_settle_s = mode.pitch_settle_s if settle_s is None else settle_s
    adapter.check()
    for _ in range(resolved_steps):
        if runtime.stopped:
            return
        # Already a paced multi-step push (own `steps`/`dy_step`/sleep cadence); skip the
        # humanize sub-stepping so recalibration doesn't balloon from a few 0.03s ticks.
        if hooks.relative_camera is _nav_ctrl.relative_camera:
            _nav_ctrl.relative_camera(runtime.controller, 0, resolved_dy, humanize=False)
        else:
            hooks.relative_camera(runtime.controller, 0, resolved_dy)
        runtime.sleep(0.03)
    runtime.sleep(resolved_settle_s)


@dataclass(frozen=True)
class StaminaReady:
    frame: Frame
    eats_added: int = 0
    released: bool = False


@dataclass(frozen=True)
class StaminaExhausted:
    frame: Frame


EnsureStaminaOutcome = StaminaReady | StaminaExhausted


def ensure_stamina(
    runtime: Runtime,
    adapter: ForegroundInput,
    food_vision: FoodVision,
    frame: Frame,
    *,
    auto_eat: bool,
    mode: FishingModeConfig,
    fishing_vision: FishingVision,
    dialogue_detector: DialogueDetector | None = None,
    hooks: FishingRuntimeHooks = DEFAULT_HOOKS,
) -> EnsureStaminaOutcome:
    """Ensure character is not at 0 hunger, returning a typed stamina outcome."""
    if not food_vision.ready:
        return StaminaReady(frame=frame)
    food_st = food_vision.inspect(frame)
    if not (food_st.hud_visible and food_st.hunger_zero):
        return StaminaReady(frame=frame)
    adapter.release()
    if not auto_eat:
        runtime.log(f"检测到饥饿值为 0 且未开启自动吃食物，{mode.mode_label}安全停止。")
        return StaminaExhausted(frame=frame)
    if not food_st.food_configured:
        runtime.log(f"检测到饥饿值为 0，但快捷栏未配置食物，{mode.mode_label}安全停止。")
        return StaminaExhausted(frame=frame)
    with timed("eat"):
        ate_ok, eaten_now, latest = hooks.perform_safe_eat(
            runtime,
            food_vision,
            frame,
            max_attempts=MAX_EAT_ATTEMPTS,
            idle_hud_ready_fn=hooks.make_idle_hud_ready_fn(fishing_vision),
            pre_eat_ready_fn=hooks.make_pre_eat_ready_fn(
                fishing_vision, dialogue_detector=dialogue_detector
            ),
            pre_eat_settle_s=0.12,
        )
    if ate_ok:
        if eaten_now > 0:
            runtime.log("检测到饥饿值为 0，已自动按 Z 补充食物。", detail=True)
        return StaminaReady(frame=latest, eats_added=eaten_now, released=True)
    runtime.log(
        f"连续 2 次按 Z 后饥饿值仍为 0（餐食已耗尽或处于冷却），{mode.mode_label}安全停止。"
    )
    return StaminaExhausted(frame=latest)


@dataclass(frozen=True)
class FallbackEatRecovered:
    eaten: int
    next_recoveries: int


@dataclass(frozen=True)
class FallbackEatUnconfirmed:
    eaten: int
    next_recoveries: int


@dataclass(frozen=True)
class FallbackEatBlocked:
    next_recoveries: int


@dataclass(frozen=True)
class FallbackEatStopped:
    next_recoveries: int


FallbackEatOutcome = (
    FallbackEatRecovered
    | FallbackEatUnconfirmed
    | FallbackEatBlocked
    | FallbackEatStopped
)


def try_fallback_eat(
    runtime: Runtime,
    food_vision: FoodVision,
    ref_frame: Frame,
    *,
    auto_eat: bool,
    exhausted_recoveries: int,
    reason: str,
    mode: FishingModeConfig,
    fishing_vision: FishingVision,
    adapter: ForegroundInput | None = None,
    dialogue_detector: DialogueDetector | None = None,
    hooks: FishingRuntimeHooks = DEFAULT_HOOKS,
) -> FallbackEatOutcome:
    """Attempt one fallback `[Z]` eat after a stamina toast."""
    if adapter is not None:
        adapter.release()
    if not auto_eat or exhausted_recoveries >= MAX_EAT_ATTEMPTS:
        runtime.log(f"{reason}，{mode.mode_label}安全停止。")
        return FallbackEatBlocked(next_recoveries=exhausted_recoveries)
    st_now = food_vision.inspect(ref_frame) if food_vision.ready else None
    if st_now is not None and st_now.hud_visible and not st_now.food_configured:
        runtime.log(f"检测到角色没有力气且快捷栏未配置食物，{mode.mode_label}安全停止。")
        return FallbackEatBlocked(next_recoveries=exhausted_recoveries)
    ref_frame = hooks.retract_if_line_still_active(
        runtime, adapter, fishing_vision, ref_frame, retract_fn=hooks.retract_cast_and_wait,
    )
    if runtime.stopped:
        return FallbackEatStopped(next_recoveries=exhausted_recoveries)
    next_recoveries = exhausted_recoveries + 1
    toast_chk = (
        lambda f: runtime.find_text(
            NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=f, ignore_case=True
        )
        is not None
    )
    recovered, eaten, _ = hooks.perform_safe_eat(
        runtime,
        food_vision,
        ref_frame,
        max_attempts=1,
        stamina_toast_active_fn=toast_chk,
        idle_hud_ready_fn=hooks.make_idle_hud_ready_fn(fishing_vision),
        pre_eat_ready_fn=hooks.make_pre_eat_ready_fn(
            fishing_vision, dialogue_detector=dialogue_detector
        ),
        pre_eat_settle_s=0.12 if adapter is not None else 0.0,
    )
    if runtime.stopped:
        return FallbackEatStopped(next_recoveries=next_recoveries)
    if recovered:
        return FallbackEatRecovered(eaten=int(eaten), next_recoveries=next_recoveries)
    return FallbackEatUnconfirmed(eaten=int(eaten), next_recoveries=next_recoveries)


def make_overlay_dismisser(
    runtime: Runtime, *, hooks: FishingRuntimeHooks = DEFAULT_HOOKS
) -> Callable[[Frame], bool]:
    """Build a single-arg overlay dismisser for `NetworkReconnectGuard` and `run_reel_loop`."""
    return lambda img: hooks.dismiss_fishing_blocking_popup(runtime, img)[0]


def check_network_guard(
    network_guard: NetworkReconnectGuard,
    runtime: Runtime,
    frame: Frame,
    vision: FishingVision,
    adapter: ForegroundInput,
    *,
    require_visual_hint: bool = True,
    dismiss_overlay_fn: Callable[[Frame], bool] | None = None,
    hooks: FishingRuntimeHooks = DEFAULT_HOOKS,
) -> NetworkRecoveryOutcome:
    """Run `network_guard.check_and_recover` with the standard fishing overlay dismisser."""
    overlay_fn = (
        dismiss_overlay_fn
        if dismiss_overlay_fn is not None
        else make_overlay_dismisser(runtime, hooks=hooks)
    )
    return network_guard.check_and_recover(
        runtime,
        frame,
        fishing_vision=vision,
        adapter=adapter,
        require_visual_hint=require_visual_hint,
        dismiss_overlay_fn=overlay_fn,
    )


def make_reel_network_checker(
    runtime: Runtime,
    adapter: ForegroundInput,
    vision: FishingVision,
    network_guard: NetworkReconnectGuard | None,
    *,
    on_fatal: Callable[[str], None] | None = None,
    dismiss_overlay_fn: Callable[[Frame], bool] | None = None,
    hooks: FishingRuntimeHooks = DEFAULT_HOOKS,
) -> Callable[[Frame], ReelNetworkStatus | None] | None:
    """Build the `check_network_disconnect` callback passed to `run_reel_loop`."""
    if network_guard is None:
        return None
    overlay_fn = (
        dismiss_overlay_fn
        if dismiss_overlay_fn is not None
        else make_overlay_dismisser(runtime, hooks=hooks)
    )

    def _check(img: Frame) -> ReelNetworkStatus | None:
        net_res = check_network_guard(
            network_guard,
            runtime,
            img,
            vision,
            adapter,
            require_visual_hint=True,
            dismiss_overlay_fn=overlay_fn,
            hooks=hooks,
        )
        match net_res:
            case NetworkFatal(message=msg):
                if on_fatal is not None:
                    on_fatal(msg)
                return "failed"
            case NetworkRecovered():
                return "recovered"
            case NetworkStopped():
                return "stopped"
            case NetworkOk():
                return None
            case _ as unreachable:
                assert_never(unreachable)

    return _check


@dataclass(frozen=True)
class CastConfirmed:
    frame: Frame


@dataclass(frozen=True)
class CastConfirmStamina:
    frame: Frame


@dataclass(frozen=True)
class CastUnconfirmed:
    frame: Frame


@dataclass(frozen=True)
class CastConfirmStopped:
    pass


CastConfirmOutcome = (
    CastConfirmed | CastConfirmStamina | CastUnconfirmed | CastConfirmStopped
)


def confirm_cast_entered(
    runtime: Runtime,
    vision: FishingVision,
    *,
    initial_frame: Frame | None = None,
    timeout_s: float = 2.2,
    poll_s: float = 0.12,
) -> CastConfirmOutcome:
    """Confirm that a cast entered the fishing state (bottom-right Tab disappears)."""
    check_frame = initial_frame if initial_frame is not None else runtime.capture()
    if runtime.stopped:
        return CastConfirmStopped()
    if not vision.tool_tab_ready:
        return CastConfirmed(frame=check_frame)
    cast_confirm_deadline = task_time.monotonic() + timeout_s
    while task_time.monotonic() < cast_confirm_deadline and not runtime.stopped:
        runtime.sleep(poll_s)
        check_frame = runtime.capture()
        if not vision.is_tool_visible(check_frame):
            has_stamina_toast = (
                runtime.find_text(
                    NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=check_frame, ignore_case=True
                )
                is not None
            )
            if runtime.stopped:
                return CastConfirmStopped()
            if has_stamina_toast:
                return CastConfirmStamina(frame=check_frame)
            return CastConfirmed(frame=check_frame)
    if runtime.stopped:
        return CastConfirmStopped()
    check_frame = runtime.capture()
    if (
        runtime.find_text(
            NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=check_frame, ignore_case=True
        )
        is not None
    ):
        return CastConfirmStamina(frame=check_frame)
    return CastUnconfirmed(frame=check_frame)


@dataclass(frozen=True)
class BiteDetected:
    hit: BiteHit
    frame: Frame


@dataclass(frozen=True)
class BiteEarlyDialogue:
    frame: Frame


@dataclass(frozen=True)
class BiteTimeout:
    frame: Frame | None


@dataclass(frozen=True)
class BiteEscaped:
    frame: Frame | None


@dataclass(frozen=True)
class BiteCancelled:
    frame: Frame


@dataclass(frozen=True)
class BiteStamina:
    frame: Frame


@dataclass(frozen=True)
class BiteDurationReached:
    frame: Frame | None
    cast_cancelled: bool = False


@dataclass(frozen=True)
class BiteNetworkRecovered:
    frame: Frame | None


@dataclass(frozen=True)
class BiteNetworkFailed:
    message: str
    frame: Frame


@dataclass(frozen=True)
class BiteStopped:
    pass


BiteWaitOutcome = (
    BiteDetected
    | BiteEarlyDialogue
    | BiteTimeout
    | BiteEscaped
    | BiteCancelled
    | BiteStamina
    | BiteDurationReached
    | BiteNetworkRecovered
    | BiteNetworkFailed
    | BiteStopped
)


def wait_for_bite(
    runtime: Runtime,
    adapter: ForegroundInput,
    vision: FishingVision,
    detector: DialogueDetector,
    food_vision: FoodVision,
    *,
    initial_frame: Frame | None,
    bite_timeout: float,
    duration_expired_fn: Callable[[], bool] = _never_expired,
    network_guard: NetworkReconnectGuard | None = None,
    check_escape: Callable[[Frame, float, float], bool] = _never_escaped,
    reset_escape: Callable[[], None] = _noop,
    hooks: FishingRuntimeHooks = DEFAULT_HOOKS,
) -> BiteWaitOutcome:
    """Wait for the golden hook bite icon while monitoring popups, network disconnects, and escape."""
    bite_deadline = task_time.monotonic() + bite_timeout
    bite_start = task_time.monotonic()
    tab_return_streak = occluded_hud_streak = 0
    last_popup_check_at = last_net_check_at = bite_start
    frame = initial_frame
    dismiss_overlay = make_overlay_dismisser(runtime, hooks=hooks)

    def _map_network_outcome(
        outcome: NetworkRecoveryOutcome,
        current_frame: Frame,
    ) -> BiteWaitOutcome | None:
        match outcome:
            case NetworkFatal(message=msg):
                return BiteNetworkFailed(message=msg, frame=current_frame)
            case NetworkStopped():
                return BiteStopped()
            case NetworkRecovered(frame=rec_frame):
                return BiteNetworkRecovered(frame=rec_frame)
            case NetworkOk():
                return None
            case _ as unreachable:
                assert_never(unreachable)

    while task_time.monotonic() < bite_deadline and not runtime.stopped:
        if duration_expired_fn():
            return BiteStopped() if runtime.stopped else BiteDurationReached(frame=frame)
        frame = runtime.capture()
        now_b = task_time.monotonic()
        if network_guard is not None and (now_b - last_net_check_at) >= 1.0:
            last_net_check_at = now_b
            net_res = check_network_guard(
                network_guard, runtime, frame, vision, adapter, dismiss_overlay_fn=dismiss_overlay,
                hooks=hooks,
            )
            early_net = _map_network_outcome(net_res, frame)
            if early_net is not None:
                return early_net

        hit = vision.detect_bite(frame)
        if hit is not None:
            if debug_hud.is_active():
                cc_v = float(getattr(hit, "cc_score", 0.0) or 0.0)
                sq_v = float(getattr(hit, "sq_score", 0.0) or 0.0)
                sc_v = float(getattr(hit, "scale", 1.0) or 1.0)
                debug_hud.update_fishing(
                    phase="bite_detected",
                    phase_label="检测到咬钩",
                    detail=f"咬钩命中 (cc={cc_v:.2f}, sq={sq_v:.2f}, scale={sc_v:.2f})",
                    bite={
                        "elapsed_s": max(0.0, now_b - bite_start),
                        "timeout_s": bite_timeout,
                        "cc_score": cc_v,
                        "sq_score": sq_v,
                        "scale": sc_v,
                        "hit": True,
                        "fish_present": True,
                    },
                    force=True,
                )
            return BiteStopped() if runtime.stopped else BiteDetected(hit=hit, frame=frame)
        if detector.detect(frame) is not None:
            return BiteStopped() if runtime.stopped else BiteEarlyDialogue(frame=frame)

        if (now_b - last_popup_check_at) >= 1.2:
            last_popup_check_at = now_b
            popup_hit = hooks.has_fishing_blocking_popup_cue(frame)
            rod_occluded = False
            if (
                not popup_hit
                and vision.rod_action_ready
                and not hooks.is_idle_hud(vision, frame)
                and not hooks.is_cast_line_active(vision, frame)
            ):
                occluded_hud_streak += 1
                rod_occluded = occluded_hud_streak >= 2
            else:
                occluded_hud_streak = 0
            if popup_hit or rod_occluded:
                cleared, after_pop = hooks.dismiss_fishing_blocking_popup(runtime, frame)
                occluded_hud_streak = 0
                if cleared:
                    tab_return_streak = 0
                    reset_escape()
                    frame = after_pop
                    continue
                last_popup_check_at = now_b + 3.8

        if vision.tool_tab_ready and (now_b - bite_start) >= 1.8:
            if vision.is_tool_visible(frame):
                tab_return_streak += 1
                if tab_return_streak >= 3:
                    if network_guard is not None:
                        tab_net = check_network_guard(
                            network_guard,
                            runtime,
                            frame,
                            vision,
                            adapter,
                            dismiss_overlay_fn=dismiss_overlay,
                            hooks=hooks,
                        )
                        early_tab = _map_network_outcome(tab_net, frame)
                        if early_tab is not None:
                            return early_tab
                    if vision.rod_action_ready and not vision.is_fishing_rod_equipped(frame):
                        cleared_tab, _ = hooks.dismiss_fishing_blocking_popup(runtime, frame)
                        if cleared_tab:
                            tab_return_streak = occluded_hud_streak = 0
                            continue
                    cancelled_by_stamina = (
                        is_zero_hunger(food_vision, frame)
                        or runtime.find_text(
                            NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame, ignore_case=True
                        )
                        is not None
                    )
                    if runtime.stopped:
                        return BiteStopped()
                    if duration_expired_fn():
                        return BiteDurationReached(frame=frame, cast_cancelled=True)
                    if cancelled_by_stamina:
                        return BiteStamina(frame=frame)
                    return BiteCancelled(frame=frame)
            else:
                tab_return_streak = 0

        if check_escape(frame, now_b, bite_start):
            if debug_hud.is_active():
                debug_hud.update_fishing(
                    phase="retreating",
                    phase_label="丢失鱼影回退",
                    detail="落点附近鱼影已游走，提前收竿重寻",
                    clear_timer=True,
                    fish_shadow={"state": "retreating", "retreat_reason": "鱼影游走"},
                    force=True,
                )
            if runtime.stopped:
                return BiteStopped()
            if duration_expired_fn():
                return BiteDurationReached(frame=frame)
            return BiteEscaped(frame=frame)

        if debug_hud.is_active():
            debug_hud.update_fishing(
                phase="waiting_bite",
                phase_label="等待咬钩中",
                detail="监控咬钩图标与落点鱼影中",
                timer_label="等咬钩超时",
                elapsed_s=max(0.0, now_b - bite_start),
                timeout_s=bite_timeout,
                bite={
                    "elapsed_s": max(0.0, now_b - bite_start),
                    "timeout_s": bite_timeout,
                    "tab_streak": tab_return_streak,
                    "hit": False,
                },
            )
        runtime.sleep(0.06)

    if runtime.stopped:
        return BiteStopped()
    if duration_expired_fn():
        return BiteDurationReached(frame=frame)
    if debug_hud.is_active():
        debug_hud.update_fishing(
            phase="bite_timeout",
            phase_label="等咬钩超时",
            detail=f"等待 {bite_timeout:.0f}s 未咬钩，收竿重寻",
            clear_timer=True,
            fish_shadow={"state": "retreating", "retreat_reason": "等咬钩超时"},
            force=True,
        )
    return BiteTimeout(frame=frame)


@dataclass(frozen=True)
class CastReelPolicy:
    unconfirmed_cast_log_fmt: str
    escaped_retract_log_fmt: str
    incomplete_reel_log_fmt: str
    red_line_bounds: tuple[int, int, int, int]


@dataclass(frozen=True)
class CastCaught:
    name: str | None = None
    rarity: str | None = None
    badge_bgr: tuple[int, int, int] | None = None
    is_radiant: bool = False
    is_new: bool = False
    stopped: bool = False


@dataclass(frozen=True)
class CastMiss:
    frame: Frame | None = None
    stopped: bool = False


@dataclass(frozen=True)
class CastEscaped:
    frame: Frame | None = None


@dataclass(frozen=True)
class CastStamina:
    frame: Frame | None


@dataclass(frozen=True)
class CastDurationReached:
    pass


@dataclass(frozen=True)
class CastNetworkRecovered:
    frame: Frame | None = None


@dataclass(frozen=True)
class CastNetworkFailed:
    message: str
    frame: Frame | None = None


@dataclass(frozen=True)
class CastStopped:
    pass


SettleCatchOutcome = CastCaught | CastMiss

CastReelOutcome = (
    CastCaught
    | CastMiss
    | CastEscaped
    | CastStamina
    | CastDurationReached
    | CastNetworkRecovered
    | CastNetworkFailed
    | CastStopped
)


def settle_catch_outcome(
    runtime: Runtime,
    vision: FishingVision,
    detector: DialogueDetector,
    *,
    reel_outcome: str,
    cast_idx: int,
    red_pauses: int,
    record_harvest: bool,
    detect_radiant: bool = False,
    dialogue_frame: Frame | None = None,
    toast_frames: Sequence[Frame] = (),
    new_catch_log_suffix: str = "",
    screenshot_dir: Path | None = None,
    mask_screenshot_uid: bool = True,
    incomplete_reel_log_fmt: str | None = None,
    hooks: FishingRuntimeHooks = DEFAULT_HOOKS,
) -> SettleCatchOutcome:
    """Settle a completed reel (`new_catch` / `caught` / incomplete) without mutating harvest counters."""
    if reel_outcome == "new_catch":
        catch_rarity, catch_badge_bgr = hooks.inspect_catch_toast_rarity(toast_frames)
        catch_info = hooks.finish_catch_dialogue(
            runtime,
            vision,
            detector.detect,
            dialogue_frame=dialogue_frame,
            toast_frames=toast_frames,
            recognize_name=record_harvest,
            detect_radiant=detect_radiant,
            screenshot_dir=screenshot_dir,
            mask_screenshot_uid=mask_screenshot_uid,
        )
        caught_name, caught_radiant = catch_info.name, catch_info.is_radiant
        name_tag = f"「{caught_name}」" if caught_name else ""
        radiant_tag = "【焕彩】" if caught_radiant else ""
        runtime.log(
            f"第 {cast_idx} 竿触发新图鉴/渔获气泡{name_tag}{radiant_tag}（红线控线 {red_pauses} 次）{new_catch_log_suffix}。",
            detail=True,
        )
        return CastCaught(
            name=caught_name,
            rarity=catch_rarity,
            badge_bgr=catch_badge_bgr,
            is_radiant=caught_radiant,
            is_new=True,
            stopped=bool(runtime.stopped),
        )

    if reel_outcome == "caught":
        catch_rarity, catch_badge_bgr = hooks.inspect_catch_toast_rarity(toast_frames)
        caught_name, caught_radiant = None, False
        if record_harvest or screenshot_dir is not None or detect_radiant:
            if not toast_frames:
                runtime.sleep(0.25)
            catch_info = hooks.recognize_catch_info(
                runtime,
                toast_frames=toast_frames,
                live_fallback=not bool(toast_frames),
                screenshot_dir=screenshot_dir,
                mask_screenshot_uid=mask_screenshot_uid,
            )
            caught_name = catch_info.name if record_harvest else None
            caught_radiant = catch_info.is_radiant
        name_tag = f"（{caught_name}）" if caught_name else ""
        radiant_tag = "【焕彩】" if caught_radiant else ""
        runtime.log(
            f"第 {cast_idx} 竿成功收竿{name_tag}{radiant_tag}（红线控线 {red_pauses} 次）。",
            detail=True,
        )
        return CastCaught(
            name=caught_name,
            rarity=catch_rarity,
            badge_bgr=catch_badge_bgr,
            is_radiant=caught_radiant,
            is_new=False,
            stopped=bool(runtime.stopped),
        )

    if incomplete_reel_log_fmt is not None:
        runtime.log(
            incomplete_reel_log_fmt.format(cast_idx=cast_idx, reel_outcome=reel_outcome),
            detail=True,
        )
    return CastMiss(stopped=bool(runtime.stopped))


def finish_cast_and_reel(
    runtime: Runtime,
    adapter: ForegroundInput,
    vision: FishingVision,
    detector: DialogueDetector,
    food_vision: FoodVision,
    *,
    policy: CastReelPolicy,
    bite_timeout: float,
    reel_timeout: float,
    record_harvest: bool,
    cast_idx: int,
    detect_radiant: bool = False,
    detect_reticle: Callable[[Frame], CastReticle | None] | None = None,
    duration_expired_fn: Callable[[], bool] = _never_expired,
    screenshot_dir: Path | None = None,
    mask_screenshot_uid: bool = True,
    network_guard: NetworkReconnectGuard | None = None,
    check_escape: Callable[[Frame, float, float], bool] = _never_escaped,
    reset_escape: Callable[[], None] = _noop,
    hooks: FishingRuntimeHooks = DEFAULT_HOOKS,
) -> CastReelOutcome:
    """Confirm cast, wait for bite, reel in with red-line guard, and settle catch dialogue/OCR."""
    with timed("cast"):
        confirm = confirm_cast_entered(runtime, vision)
    if isinstance(confirm, CastConfirmStopped):
        return CastStopped()
    if isinstance(confirm, CastConfirmStamina):
        return CastStamina(frame=confirm.frame)
    if isinstance(confirm, CastUnconfirmed):
        runtime.log(policy.unconfirmed_cast_log_fmt.format(cast_idx=cast_idx), detail=True)
        runtime.sleep(0.45)
        return CastMiss()

    with timed("bite_wait"):
        bite_res = wait_for_bite(
            runtime,
            adapter,
            vision,
            detector,
            food_vision,
            initial_frame=confirm.frame,
            bite_timeout=bite_timeout,
            duration_expired_fn=duration_expired_fn,
            network_guard=network_guard,
            check_escape=check_escape,
            reset_escape=reset_escape,
            hooks=hooks,
        )
    if isinstance(bite_res, BiteStopped):
        return CastStopped()
    if isinstance(bite_res, BiteNetworkFailed):
        return CastNetworkFailed(message=bite_res.message, frame=bite_res.frame)
    if isinstance(bite_res, BiteNetworkRecovered):
        return CastNetworkRecovered(frame=bite_res.frame)
    if isinstance(bite_res, BiteStamina):
        return CastStamina(frame=bite_res.frame)
    if isinstance(bite_res, BiteCancelled):
        return CastMiss()
    if isinstance(bite_res, BiteDurationReached):
        if not bite_res.cast_cancelled:
            hooks.retract_cast_and_wait(runtime, adapter, vision)
        return CastDurationReached()
    if isinstance(bite_res, (BiteEscaped, BiteTimeout)):
        escaped_retract = isinstance(bite_res, BiteEscaped)
        runtime.log(
            policy.escaped_retract_log_fmt.format(cast_idx=cast_idx)
            if escaped_retract
            else f"第 {cast_idx} 竿等待 {bite_timeout:.0f}s 未咬钩，收竿重寻。",
            detail=True,
        )
        idle_frame: Frame | None = None
        if hooks.retract_cast_and_wait(runtime, adapter, vision) and not runtime.stopped:
            captured = runtime.capture()
            if hooks.is_idle_hud(vision, captured):
                idle_frame = captured
        return CastEscaped(frame=idle_frame) if escaped_retract else CastMiss(frame=idle_frame)

    reel_outcome: str
    red_pauses = 0
    dialogue_catch_frame: Frame | None = None
    toast_catch_frames: Sequence[Frame] = ()
    network_error = ""

    if isinstance(bite_res, BiteEarlyDialogue):
        reel_outcome = "new_catch"
        dialogue_catch_frame = bite_res.frame
    else:
        bite_hit = bite_res.hit
        runtime.log(
            f"第 {cast_idx} 竿检测到咬钩图标（scale={bite_hit.scale:.2f}），自动收线。",
            detail=True,
        )
        dismiss_overlay = make_overlay_dismisser(runtime, hooks=hooks)

        def _on_fatal(msg: str) -> None:
            nonlocal network_error
            network_error = msg

        with timed("reel"):
            reel_result = hooks.run_reel_loop(
                adapter,
                vision,
                capture_frame=runtime.capture,
                sleep_fn=runtime.sleep,
                is_stopped=lambda: runtime.stopped,
                now_fn=task_time.monotonic,
                detect_dialogue=detector.detect,
                detect_reticle=detect_reticle,
                reel_timeout=reel_timeout,
                allow_background=False,
                red_line_bounds=policy.red_line_bounds,
                dismiss_blocking_popup=dismiss_overlay,
                check_network_disconnect=make_reel_network_checker(
                    runtime,
                    adapter,
                    vision,
                    network_guard,
                    on_fatal=_on_fatal,
                    dismiss_overlay_fn=dismiss_overlay,
                    hooks=hooks,
                ),
            )
        reel_outcome = reel_result.outcome
        red_pauses = reel_result.red_events
        if reel_result.dialogue_frame is not None:
            dialogue_catch_frame = reel_result.dialogue_frame
        toast_catch_frames = reel_result.catch_toast_frames

    if runtime.stopped or reel_outcome == "stopped":
        return CastStopped()
    if reel_outcome == "network_failed":
        return CastNetworkFailed(message=network_error)
    if reel_outcome == "network_recovered":
        return CastNetworkRecovered()

    return settle_catch_outcome(
        runtime,
        vision,
        detector,
        reel_outcome=reel_outcome,
        cast_idx=cast_idx,
        red_pauses=red_pauses,
        record_harvest=record_harvest,
        detect_radiant=detect_radiant,
        dialogue_frame=dialogue_catch_frame,
        toast_frames=toast_catch_frames,
        screenshot_dir=screenshot_dir,
        mask_screenshot_uid=mask_screenshot_uid,
        incomplete_reel_log_fmt=policy.incomplete_reel_log_fmt,
        hooks=hooks,
    )
