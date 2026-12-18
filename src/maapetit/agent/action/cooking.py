"""Standalone auto-cooking task for 《星布谷地》(Petit Planet).

Starts from the in-game cooking screen after the user has selected a recipe.
When `auto_max_batch` is enabled (default), each round first raises the cooking
quantity to the maximum available (up to 5x) by dragging the orange slider knob
to the right end of the track (and falling back to cursor-safe `+` clicks until
`+` dims), handling cases where the game resets the quantity back to 1
(e.g. recipes using purple-quality ingredients) while still continuing cleanly
when fewer than 5 portions remain.

Configurable ingredient quality cap (`white` / `blue` / `purple` / `gold`, default `blue`):
1. Pre-click slot background verification: scans all visible right-column
   ingredient slots and requires two consecutive settled frames where every
   slot's outer ring falls within the selected quality range (`normal` only,
   `normal`/`blue`, up to `purple`, or up to `gold`, fail-closed on
   unknown/missing slots). When `auto_max_batch` adjusts the quantity, slots
   are re-verified after maximizing before clicking `开始烹饪`.
2. Post-click confirmation modal handling: watches for the game's
   `本次烹饪会使用高品质的食材，是否确认？` dialog. Under `white`/`blue`,
   immediately clicks `取消` and stops (also catching mixed stacks). Under
   `purple` or `gold`, automatically clicks `开始烹饪` inside the modal to
   continue cooking.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from uuid import uuid4

from maa.custom_action import CustomAction

from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.cooking_vision import (
    DEFAULT_COOK_MAX_QUALITY,
    SAFE_CONTINUE_CLICK,
    CookingSkipController,
    CookingVision,
    CookStartButton,
    HighQualityWarningHit,
    normalize_cook_max_quality,
)
from maapetit.agent.daily.runtime import Runtime, capture_original_frame
from maapetit.agent.diagnostics import save_image
from maapetit.agent.game_view import click_panel
from maapetit.agent.img_types import Frame
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import TaskStopped, task_time
from maapetit.paths import app_root

VK_ESCAPE = 27

POST_RETURN_SETTLE_SEC = 0.35
DOUBLE_CHECK_INTERVAL_SEC = 0.14
SLOT_MAX_RETRIES = 2
SLOT_ROW_TOLERANCE = 12  # 720p coordinates; adjacent ingredient rows are ~93 px apart.
POST_CLICK_POLL_INTERVAL_SEC = 0.10
STAGE2_POLL_INTERVAL_SEC = 0.05
POST_CLICK_MODAL_WAIT_SEC = 4.5
POST_CLICK_RETRY_AFTER_SEC = 1.8
POST_CLICK_INSUFFICIENT_CONFIRM_FRAMES = 2
POST_CLICK_DISABLED_CONFIRM_FRAMES = 3
POST_CLICK_DISABLED_CONFIRM_SEC = 0.80
HQ_CONFIRM_RETRY_SEC = 0.50
HQ_CONFIRM_MAX_ATTEMPTS = 2
ROUND_CLEAR_TIMEOUT_SEC = 22.0
START_UI_WAIT_TIMEOUT_SEC = 3.0
SKIP_COOLDOWN_SEC = 0.18
REWARD_COOLDOWN_SEC = 0.40
STAGE2_COOLDOWN_SEC = 0.06
RESULT_REVEAL_TIMEOUT_SEC = 1.0
MIRACLE_FEAST_PAUSE_SEC = 1.5
QUANTITY_MAX_PLUS_CLICKS = 6
QUANTITY_PLUS_CLICK_DELAY_SEC = 0.12
QUANTITY_PLUS_CURSOR_PARK_DX = 84
QUANTITY_SLIDER_DRAG_DURATION_MS = 180
QUANTITY_SLIDER_DRAG_END_HOLD_MS = 80
QUANTITY_SLIDER_MIN_DRAG_PX = 12
DEFAULT_MIRACLE_FEAST_SCREENSHOT_DIR = Path("config/cooking_screenshots/miracle_feast")

_QUALITY_SHORT_LABEL: dict[str, str] = {
    "white": "仅白色（普通）",
    "blue": "蓝色及以下",
    "purple": "紫色及以下",
    "gold": "金色及以下",
}

_QUALITY_DETAIL_LABEL: dict[str, str] = {
    "white": "仅普通（白色）",
    "blue": "普通/蓝色",
    "purple": "普通/蓝/紫色",
    "gold": "普通/蓝/紫/金色",
}


# Short upper-centre toast, visible during the animation even when the menu is gone.
BACKPACK_TOAST_ROI = (365, 115, 550, 135)
BACKPACK_POLL_SEC = 0.25
BACKPACK_WATCH_SEC = 2.0


def _backpack_full(runtime: Runtime, frame: Frame) -> bool:
    hits = runtime.ocr(roi=BACKPACK_TOAST_ROI, frame=frame)
    text = "".join("".join(hit.text for hit in hits).split()).casefold()
    return any(phrase in text for phrase in (
        "背包已满", "背包已滿", "请先清理背包", "請先清理背包",
        "inventoryisfull", "backpackisfull", "inventoryfull", "backpackfull",
    ))


@dataclass(frozen=True)
class AutoCookResult:
    succeeded: bool
    rounds: int
    stop_reason: str
    hq_cancels: int
    esc_presses: int
    hq_confirms: int = 0
    quantity_clicks: int = 0


def _slot_block_message(reason: str, max_quality: str = DEFAULT_COOK_MAX_QUALITY) -> str:
    tier = normalize_cook_max_quality(max_quality)
    scope_short = _QUALITY_SHORT_LABEL[tier]
    scope_detail = _QUALITY_DETAIL_LABEL[tier]
    messages = {
        "blue_slot": f"检测到蓝色（优质）食材已进入右侧槽位，超出所选品质范围（{scope_short}），已自动停机。",
        "purple_slot": f"检测到紫色（特优）食材已进入右侧槽位，超出所选品质范围（{scope_short}），已自动停机。",
        "gold_slot": f"检测到金色（顶级）食材已进入右侧槽位，超出所选品质范围（{scope_short}），已自动停机。",
        "no_slots": "未检测到右侧食材槽位，已自动停机。",
        "unknown_slot": f"右侧食材槽位底色未能确认为允许的品质（{scope_detail}，可能材料不足或槽位遮挡），已自动停机。",
    }
    return messages.get(reason, f"右侧食材槽位未通过品质校验（{scope_short}），已自动停机。")


@dataclass(frozen=True)
class _MenuFrame:
    frame: Frame
    button: CookStartButton


def _settled_menu(
    runtime: Runtime, vision: CookingVision, delay: float,
) -> _MenuFrame | HighQualityWarningHit | None:
    """A redraw can hide the button once, then leave it dim for one more frame."""
    def read() -> _MenuFrame | HighQualityWarningHit | None:
        frame = runtime.capture()
        warning = vision.detect_high_quality_warning(frame)
        if warning is not None:
            return warning
        button = vision.detect_cook_button(frame)
        return _MenuFrame(frame, button) if button is not None else None

    menu = read()
    if menu is None:
        runtime.sleep(delay)
        if runtime.stopped:
            return None
        menu = read()
    if isinstance(menu, _MenuFrame) and menu.button.dimmed:
        runtime.sleep(delay)
        if runtime.stopped:
            return None
        return read()
    return menu


def _dismiss_hq_warning(
    runtime: Runtime,
    vision: CookingVision,
    cancel_point: tuple[int, int],
) -> None:
    """Click `取消` on the high-quality ingredient warning modal and verify dismissal."""
    runtime.click(cancel_point[0], cancel_point[1], post_delay=0.35)
    if runtime.stopped:
        return
    check_frame = runtime.capture()
    still_open = vision.detect_high_quality_warning(check_frame, allow_structural_fallback=True)
    if still_open is not None and not runtime.stopped:
        runtime.click(still_open.cancel_point[0], still_open.cancel_point[1], post_delay=0.35)


def _park_cursor_away_from_plus(
    runtime: Runtime,
    plus_point: tuple[int, int],
    *,
    horizontal_scale: float = 1.0,
) -> bool:
    """Move the foreground cursor off `+` without clicking so hover/cursor never hides `+`."""
    move_fn = getattr(runtime, "move", None)
    if not callable(move_fn) or getattr(runtime, "allow_background", False) or runtime.stopped:
        return False
    scale = min(1.0, max(0.4, float(horizontal_scale)))
    park_x = max(0, plus_point[0] - int(round(QUANTITY_PLUS_CURSOR_PARK_DX * scale)))
    park_y = plus_point[1]
    return bool(move_fn(park_x, park_y))


def _maximize_batch_quantity(
    runtime: Runtime,
    vision: CookingVision,
    frame: Frame,
    cook_btn: CookStartButton,
    *,
    max_clicks: int = QUANTITY_MAX_PLUS_CLICKS,
    click_delay_sec: float = QUANTITY_PLUS_CLICK_DELAY_SEC,
) -> tuple[Frame, CookStartButton | None, int, HighQualityWarningHit | None]:
    """Raise cooking quantity to MAX via one slider drag, falling back to cursor-safe `+` clicks."""
    cur_frame = frame
    cur_btn: CookStartButton | None = cook_btn
    actions_done = 0
    budget = max(0, max_clicks)
    delay = max(0.0, click_delay_sec)
    if budget == 0 or runtime.stopped or cur_btn is None or not cur_btn.enabled:
        return (cur_frame, cur_btn, 0, None)

    plus_btn = vision.detect_quantity_plus_button(cur_frame, cur_btn)
    if plus_btn is None:
        return (cur_frame, cur_btn, 0, None)

    # Fast path: drag the orange slider knob straight to the right end of the track,
    # then park the foreground cursor well left of `+` before capturing so a down-right
    # cursor sprite tail never clips `+` if the drag stops short of MAX.
    can_park = callable(getattr(runtime, "move", None)) and not getattr(runtime, "allow_background", False)
    pre_park_delay = min(0.03, delay) if can_park else delay
    remaining_delay = delay - pre_park_delay

    swipe_fn = getattr(runtime, "swipe", None)
    if callable(swipe_fn):
        knob = vision.detect_quantity_slider_knob(cur_frame, cur_btn, plus_btn)
        if knob is not None and (knob.drag_end[0] - knob.center[0]) >= QUANTITY_SLIDER_MIN_DRAG_PX:
            dragged = bool(
                swipe_fn(
                    knob.center[0],
                    knob.center[1],
                    knob.drag_end[0],
                    knob.drag_end[1],
                    duration_ms=QUANTITY_SLIDER_DRAG_DURATION_MS,
                    end_hold_ms=QUANTITY_SLIDER_DRAG_END_HOLD_MS,
                    post_delay=pre_park_delay,
                )
            )
            if runtime.stopped:
                return (cur_frame, cur_btn, actions_done + int(dragged), None)
            if dragged:
                actions_done += 1
                if can_park:
                    _park_cursor_away_from_plus(
                        runtime,
                        plus_btn.click_point,
                        horizontal_scale=vision.horizontal_scale(),
                    )
                    if remaining_delay > 0:
                        runtime.sleep(remaining_delay)
                    if runtime.stopped:
                        return (cur_frame, cur_btn, actions_done, None)
                cur_frame = runtime.capture()
                hq = vision.detect_high_quality_warning(cur_frame, allow_structural_fallback=False)
                if hq is not None:
                    return (cur_frame, None, actions_done, hq)
                cur_btn = vision.detect_cook_button(cur_frame)
                if cur_btn is None or not cur_btn.enabled:
                    return (cur_frame, cur_btn, actions_done, None)
                plus_btn = vision.detect_quantity_plus_button(cur_frame, cur_btn)

    # Fallback / verification loop: click `+` if slider drag was unavailable or stopped short
    # of MAX, moving the cursor off `+` before capturing the next frame.
    while actions_done < budget and plus_btn is not None:
        if runtime.stopped or cur_btn is None or not cur_btn.enabled:
            break
        runtime.click(
            plus_btn.click_point[0],
            plus_btn.click_point[1],
            post_delay=pre_park_delay,
        )
        actions_done += 1
        if runtime.stopped:
            break
        if can_park:
            _park_cursor_away_from_plus(
                runtime,
                plus_btn.click_point,
                horizontal_scale=vision.horizontal_scale(),
            )
            if remaining_delay > 0:
                runtime.sleep(remaining_delay)
            if runtime.stopped:
                break
        cur_frame = runtime.capture()
        hq = vision.detect_high_quality_warning(cur_frame, allow_structural_fallback=False)
        if hq is not None:
            return (cur_frame, None, actions_done, hq)
        cur_btn = vision.detect_cook_button(cur_frame)
        if cur_btn is None or not cur_btn.enabled:
            break
        plus_btn = vision.detect_quantity_plus_button(cur_frame, cur_btn)
    return (cur_frame, cur_btn, actions_done, None)


@dataclass
class _MiracleFeastScreenshot:
    directory: Path | None
    mask_uid: bool = True
    handled: bool = False
    reveal_deadline: float | None = None

    def try_capture(self, runtime: Runtime, frame: Frame, vision: CookingVision) -> bool:
        """Return true while waiting for the banner or capturing the settled result."""
        if self.directory is None or self.handled or runtime.stopped:
            return False
        title = vision.detect_result_title(frame)
        if title is None:
            # The first few frames after skip can still show the transition.
            now = task_time.monotonic()
            if self.reveal_deadline is None:
                self.reveal_deadline = now + RESULT_REVEAL_TIMEOUT_SEC
            if now < self.reveal_deadline:
                runtime.sleep(STAGE2_POLL_INTERVAL_SEC)
                return True
        self.handled = True
        if title != "miracle_feast" or runtime.stopped:
            return False
        runtime.sleep(MIRACLE_FEAST_PAUSE_SEC)
        if runtime.stopped:
            return True
        # The detection frame predates the settlement animation. Even the fallback
        # must be a fresh capture after the pause.
        screenshot = capture_original_frame(getattr(runtime, "controller", None), frame)
        if screenshot is None and not runtime.stopped:
            screenshot = runtime.capture()
        if runtime.stopped:
            return True
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        path = self.directory / f"{stamp}-{uuid4().hex[:8]}.png"
        try:
            save_image(path, screenshot, full_frame=self.mask_uid)
        except TaskStopped:
            raise
        except Exception as exc:
            runtime.log(f"奇迹盛宴截图保存失败，继续烹饪（{type(exc).__name__}）。")
        else:
            runtime.log(f"已保存奇迹盛宴截图：{path.name}")
        return True


def run_auto_cook_loop(
    runtime: Runtime,
    vision: CookingVision,
    *,
    max_rounds: int = 0,
    max_quality: str = DEFAULT_COOK_MAX_QUALITY,
    auto_max_batch: bool = True,
    miracle_feast_screenshot_dir: Path | None = None,
    miracle_feast_screenshot_mask_uid: bool = True,
    settle_sec: float = POST_RETURN_SETTLE_SEC,
    double_check_sec: float = DOUBLE_CHECK_INTERVAL_SEC,
    poll_sec: float = POST_CLICK_POLL_INTERVAL_SEC,
    start_wait_sec: float = START_UI_WAIT_TIMEOUT_SEC,
    post_click_timeout_sec: float = POST_CLICK_MODAL_WAIT_SEC,
    retry_after_sec: float = POST_CLICK_RETRY_AFTER_SEC,
    disabled_confirm_sec: float = POST_CLICK_DISABLED_CONFIRM_SEC,
    hq_confirm_retry_sec: float = HQ_CONFIRM_RETRY_SEC,
    round_clear_timeout_sec: float = ROUND_CLEAR_TIMEOUT_SEC,
    quantity_click_delay_sec: float = QUANTITY_PLUS_CLICK_DELAY_SEC,
) -> AutoCookResult:
    """Execute the auto-cooking state machine on an active `Runtime`."""
    if not vision.auto_cook_ready:
        runtime.log("缺少自动做菜识别模板（resource/image/cooking/cook_*.png），任务无法启动。")
        return AutoCookResult(False, 0, "missing_templates", 0, 0)

    tier = normalize_cook_max_quality(max_quality)
    allow_hq_modal = tier in ("purple", "gold")

    rounds = 0
    unconfirmed_rounds = 0
    hq_cancels = 0
    hq_confirms = 0
    esc_presses = 0
    quantity_clicks = 0
    stop_reason = ""
    limit_desc = f"上限 {max_rounds} 轮" if max_rounds > 0 else "不限轮数"
    batch_desc = "每轮自动拉满数量" if auto_max_batch else "保持当前数量"
    if tier == "white":
        quality_desc = "品质范围：仅白色（普通）（仅普通放行，遇蓝/紫/金槽位或高品质弹窗自动取消并停机）"
    elif tier == "blue":
        quality_desc = "品质范围：蓝色及以下（普通/蓝色放行，高品质弹窗自动取消并停机）"
    elif tier == "purple":
        quality_desc = "品质范围：紫色及以下（普通/蓝/紫色放行并自动确认高品质弹窗，遇金色槽位停机）"
    else:
        quality_desc = "品质范围：金色及以下（全部品质放行并自动确认高品质弹窗）"
    runtime.log(f"自动做菜已启动（{limit_desc}；{batch_desc}；{quality_desc}）。")

    # Wait briefly for the cooking screen (or clear a leftover cutscene/reward if started mid-cook).
    start_deadline = task_time.monotonic() + max(0.2, start_wait_sec)
    hard_start_deadline = start_deadline + 12.0
    # The skip icon may linger while the result opens. A second Esc can
    # dismiss the showcase before its fork has appeared.
    skip_cooldown = 0.60 if miracle_feast_screenshot_dir is not None else SKIP_COOLDOWN_SEC
    preflight_ctrl = CookingSkipController(
        vision,
        require_menu_gate=False,
        skip_cooldown=skip_cooldown,
        stage2_cooldown=STAGE2_COOLDOWN_SEC,
        reward_cooldown=REWARD_COOLDOWN_SEC,
    )
    next_esc_at = 0.0
    preflight_screenshot = _MiracleFeastScreenshot(miracle_feast_screenshot_dir, mask_uid=miracle_feast_screenshot_mask_uid)
    while not runtime.stopped:
        frame = runtime.capture()
        hq = vision.detect_high_quality_warning(frame, allow_structural_fallback=False)
        if hq is not None:
            hq_cancels += 1
            runtime.log("当前已弹出高品质食材确认提醒，正在点击「取消」并安全停机。")
            _dismiss_hq_warning(runtime, vision, hq.cancel_point)
            return AutoCookResult(True, rounds, "hq_warning_modal", hq_cancels, esc_presses)

        btn = vision.detect_cook_button(frame)
        if btn is not None:
            break

        now = task_time.monotonic()
        decision = preflight_ctrl.step(
            frame,
            now,
            tab_visible=False,
            foreground=True,
            allow_standalone_reward=True,
            check_menu_guards=False,
        )
        step_sleep = poll_sec
        deadline_now = now
        if decision.action == "esc":
            if now >= next_esc_at:
                if decision.kind == "stage2" and preflight_screenshot.try_capture(runtime, frame, vision):
                    start_deadline = max(start_deadline, task_time.monotonic() + 4.0)
                    hard_start_deadline = max(hard_start_deadline, start_deadline + 12.0)
                    continue
                if decision.kind == "skip":
                    runtime.press_key(VK_ESCAPE, post_delay=0.08)
                else:
                    post_delay = 0.02 if decision.kind == "stage2" else 0.08
                    click_panel(runtime, *SAFE_CONTINUE_CLICK, post_delay=post_delay)
                esc_presses += 1
                now_done = task_time.monotonic()
                preflight_ctrl.on_acted(decision, now_done)
                next_esc_at = now_done + decision.cooldown
                if decision.kind != "stage2":
                    start_deadline = min(hard_start_deadline, max(start_deadline, now_done + 4.0))
                deadline_now = now_done
            step_sleep = min(poll_sec, STAGE2_POLL_INTERVAL_SEC) if preflight_ctrl.phase == "stage2" else poll_sec
        elif decision.kind in ("reward_fade", "reward_closing"):
            step_sleep = min(poll_sec, STAGE2_POLL_INTERVAL_SEC) if decision.kind == "reward_fade" else poll_sec

        if deadline_now >= start_deadline:
            runtime.log("未检测到烹饪界面与「开始烹饪」按钮，请先在灶台打开烹饪界面并选好菜谱后再启动。")
            return AutoCookResult(False, rounds, "cooking_ui_not_found", hq_cancels, esc_presses)
        runtime.sleep(step_sleep)

    while not runtime.stopped:
        if max_rounds > 0 and rounds >= max_rounds:
            stop_reason = "max_rounds_reached"
            runtime.log(f"已完成设定的 {rounds} 轮自动做菜，任务安全结束。")
            break

        menu = _settled_menu(runtime, vision, double_check_sec)
        if runtime.stopped:
            break
        if isinstance(menu, HighQualityWarningHit):
            hq_cancels += 1
            runtime.log("检测到高品质食材确认弹窗，正在点击「取消」并安全停机。")
            _dismiss_hq_warning(runtime, vision, menu.cancel_point)
            stop_reason = "hq_warning_modal"
            break
        if menu is None:
            stop_reason = "cooking_ui_closed"
            runtime.log(f"烹饪界面已关闭或离开（已完成 {rounds} 轮），自动做菜安全停止。")
            break
        frame1, btn1 = menu.frame, menu.button
        if not btn1.enabled:
            stop_reason = "ingredients_exhausted"
            runtime.log(f"「开始烹饪」按钮当前不可用（材料已耗尽或未满足配方，共完成 {rounds} 轮），自动做菜安全停止。")
            break

        # A redraw can leave the rim visible before the ingredient background settles.
        # Count consecutive clear frames only after the last quantity change. Remember
        # observed rows so a disappearing unknown slot cannot turn a retry into a pass.
        expected_rows: list[int] = []
        retries = 0
        clear_frames = 0
        adjust_batch = auto_max_batch
        phase = "初检"
        while not runtime.stopped:
            report = vision.inspect_slots(frame1, max_quality=tier)
            rows = [slot.center[1] for slot in report.slots]
            for y in rows:
                if not any(abs(y - prev) <= SLOT_ROW_TOLERANCE for prev in expected_rows):
                    expected_rows.append(y)
            reason = report.blocked_reason
            if report.allowed and len(rows) != len(expected_rows):
                reason = "unknown_slot"
            if reason:
                if reason not in ("unknown_slot", "no_slots") or retries >= SLOT_MAX_RETRIES:
                    stop_reason = reason
                    if reason in ("unknown_slot", "no_slots"):
                        runtime.diagnostic("cooking_slots", reason, image=frame1, details={
                            "phase": phase, "rounds": rounds, "max_quality": tier,
                            "retries": retries, "expected_rows": expected_rows,
                            "slots": [(slot.center, slot.rarity) for slot in report.slots],
                        })
                    runtime.log(f"{_slot_block_message(reason, tier)}（已完成 {rounds} 轮）")
                    break
                clear_frames = 0
                retries += 1
                runtime.log(f"食材槽位{phase}未确认（{reason}），复核 {retries}/{SLOT_MAX_RETRIES}。", detail=True)
            else:
                if adjust_batch:
                    adjust_batch = False
                    frame1, btn1, clicks, hq_qty = _maximize_batch_quantity(
                        runtime, vision, frame1, btn1, click_delay_sec=quantity_click_delay_sec,
                    )
                    quantity_clicks += clicks
                    if runtime.stopped:
                        break
                    if hq_qty is not None:
                        hq_cancels += 1
                        runtime.log("调整数量时检测到高品质食材确认弹窗，正在点击「取消」并安全停机。")
                        _dismiss_hq_warning(runtime, vision, hq_qty.cancel_point)
                        stop_reason = "hq_warning_modal"
                        break
                    if btn1 is None or not btn1.enabled:
                        stop_reason = "ingredients_exhausted" if btn1 is not None else "cooking_ui_closed"
                        runtime.log(f"调整数量后烹饪按钮不可用或界面关闭（已完成 {rounds} 轮），自动做菜安全停止。")
                        break
                    if clicks:
                        runtime.log(f"本轮已自动拉满烹饪数量（执行 {clicks} 次调量操作）。", detail=True)
                        phase = "调量后"
                        continue
                clear_frames += 1
                if clear_frames == 2:
                    break
                phase = "开火前确认"

            if double_check_sec > 0:
                runtime.sleep(double_check_sec)
            if runtime.stopped:
                break
            frame1 = runtime.capture()
            warning = vision.detect_high_quality_warning(frame1, allow_structural_fallback=False)
            if warning is not None:
                hq_cancels += 1
                runtime.log("检测到高品质食材确认弹窗，正在点击「取消」并安全停机。")
                _dismiss_hq_warning(runtime, vision, warning.cancel_point)
                stop_reason = "hq_warning_modal"
                break
            btn1 = vision.detect_cook_button(frame1)
            if btn1 is None or not btn1.enabled:
                stop_reason = "ingredients_exhausted" if btn1 is not None else "cooking_ui_closed"
                runtime.log(f"确认帧检测到烹饪按钮不可用或界面关闭（已完成 {rounds} 轮），自动做菜安全停止。")
                break

        if clear_frames != 2 or runtime.stopped or btn1 is None:
            break

        # ---- Click `开始烹饪` ----
        click_pt = btn1.click_point
        runtime.click(click_pt[0], click_pt[1], post_delay=0.18)

        # ---- Layer 2: Post-click HQ warning modal handling & round progression ----
        click_started = task_time.monotonic()
        round_budget_sec = max(post_click_timeout_sec, round_clear_timeout_sec)
        round_deadline = click_started + round_budget_sec
        hard_round_deadline = round_deadline + 12.0
        click_retries = 0
        hq_confirm_attempts = 0
        next_hq_confirm_at = 0.0
        disabled_streak = 0
        disabled_since: float | None = None
        left_main_screen = False
        reward_seen = False
        next_backpack_check = click_started
        # AutoCook already clicked `开始烹饪` on a verified cooking screen and is bounded
        # by `round_deadline`, so keep Stage 1/3 detection armed for the full round instead
        # of expiring after the resident-assist 8s menu gate window.
        skip_ctrl = CookingSkipController(
            vision,
            require_menu_gate=False,
            skip_cooldown=skip_cooldown,
            stage2_cooldown=STAGE2_COOLDOWN_SEC,
            reward_cooldown=REWARD_COOLDOWN_SEC,
        )
        next_esc_at = 0.0
        round_screenshot = _MiracleFeastScreenshot(miracle_feast_screenshot_dir, mask_uid=miracle_feast_screenshot_mask_uid)
        returned_to_menu = False
        aborted = False

        while not runtime.stopped:
            now = task_time.monotonic()
            frame = runtime.capture()

            # Priority 1: Always handle the high-quality confirmation popup before anything else.
            hq = vision.detect_high_quality_warning(frame, allow_structural_fallback=True)
            if hq is not None:
                disabled_streak = 0
                disabled_since = None
                if not allow_hq_modal:
                    hq_cancels += 1
                    runtime.log(
                        f"触发高品质食材确认弹窗拦截（共完成 {rounds} 轮），正在点击「取消」并停机。"
                    )
                    _dismiss_hq_warning(runtime, vision, hq.cancel_point)
                    stop_reason = "hq_warning_modal"
                    aborted = True
                    break
                if now < next_hq_confirm_at:
                    runtime.sleep(poll_sec)
                    continue
                if hq_confirm_attempts < HQ_CONFIRM_MAX_ATTEMPTS:
                    hq_confirm_attempts += 1
                    hq_confirms += 1
                    runtime.log(
                        "检测到高品质食材确认弹窗，当前品质范围允许使用，已自动点击「开始烹饪」确认。",
                        detail=(hq_confirms > 1),
                    )
                    runtime.click(hq.confirm_point[0], hq.confirm_point[1], post_delay=0.25)
                    now_done = task_time.monotonic()
                    click_started = now_done
                    next_backpack_check = now_done
                    round_deadline = max(
                        round_deadline,
                        now_done + round_budget_sec,
                    )
                    hard_round_deadline = max(hard_round_deadline, round_deadline + 12.0)
                    next_hq_confirm_at = now_done + max(0.0, hq_confirm_retry_sec)
                    continue
                hq_cancels += 1
                runtime.log(
                    f"点击高品质弹窗「开始烹饪」后未进入烹饪（共完成 {rounds} 轮），正在点击「取消」并停机。"
                )
                _dismiss_hq_warning(runtime, vision, hq.cancel_point)
                stop_reason = "hq_confirm_no_response"
                aborted = True
                break

            btn = vision.detect_cook_button(frame)

            # A full backpack still plays the cutscene, but never grants the items.
            # Read the short toast before sending Skip, not on every rapid stage-2 poll.
            returned = btn is not None and left_main_screen
            check_due = now >= next_backpack_check and now - click_started <= BACKPACK_WATCH_SEC
            if not reward_seen and (returned or check_due):
                full = _backpack_full(runtime, frame)
                if runtime.stopped:
                    break
                next_backpack_check = now + BACKPACK_POLL_SEC
                if full:
                    stop_reason = "backpack_full"
                    runtime.log(f"背包已满，请先清理背包。自动做菜已停止（已完成 {rounds} 轮，本轮未计入）。")
                    aborted = True
                    break

            if returned:
                if reward_seen:
                    unconfirmed_rounds = 0
                    rounds += 1
                    runtime.log(f"已完成第 {rounds} 轮烹饪。", detail=(rounds > 1 and rounds % 5 != 0))
                else:
                    # A missed reward may still have consumed ingredients. Never make an
                    # extra batch for a fixed target. Unlimited runs tolerate one gap and
                    # re-enter the normal menu, quantity and quality checks before retrying.
                    unconfirmed_rounds += 1
                    if max_rounds > 0 or unconfirmed_rounds >= 2:
                        stop_reason = "reward_unconfirmed"
                        missed = "本轮" if max_rounds > 0 else "连续两轮"
                        runtime.log(
                            f"{missed}未确认「获得物品」，为避免重复烹饪已停止（已确认 {rounds} 轮）。"
                            "请检查背包是否已满或结算界面是否被遮挡。"
                        )
                        aborted = True
                        break
                    runtime.log("本轮未确认「获得物品」，不计入完成轮数。不限轮数模式将重新检查食材后再尝试一次。")
                if settle_sec > 0:
                    runtime.sleep(settle_sec)
                returned_to_menu = True
                break

            step_sleep = poll_sec
            deadline_now = now
            # Stage 1 Esc skip -> Stage 2 rapid clicks -> Stage 3 reward dismissal.
            if btn is None:
                disabled_streak = 0
                disabled_since = None
                left_main_screen = True
                decision = skip_ctrl.step(
                    frame,
                    now,
                    tab_visible=False,
                    foreground=True,
                    allow_standalone_reward=True,
                    check_menu_guards=False,
                )
                if decision.kind in ("reward", "reward_fade"):
                    reward_seen = True
                if decision.action == "esc":
                    if now >= next_esc_at:
                        if decision.kind == "stage2" and round_screenshot.try_capture(runtime, frame, vision):
                            screenshot_deadline = task_time.monotonic() + 10.0
                            round_deadline = max(round_deadline, screenshot_deadline)
                            hard_round_deadline = max(hard_round_deadline, round_deadline + 12.0)
                            continue
                        if decision.kind == "skip":
                            runtime.press_key(VK_ESCAPE, post_delay=0.08)
                        else:
                            post_delay = 0.02 if decision.kind == "stage2" else 0.08
                            click_panel(
                                runtime,
                                *SAFE_CONTINUE_CLICK,
                                post_delay=post_delay,
                            )
                        esc_presses += 1
                        now_done = task_time.monotonic()
                        skip_ctrl.on_acted(decision, now_done)
                        next_esc_at = now_done + decision.cooldown
                        if decision.kind != "stage2":
                            round_deadline = min(hard_round_deadline, max(round_deadline, now_done + 10.0))
                        deadline_now = now_done
                    step_sleep = (
                        min(poll_sec, STAGE2_POLL_INTERVAL_SEC)
                        if skip_ctrl.phase == "stage2"
                        else poll_sec
                    )
                elif decision.kind in ("reward_fade", "reward_closing"):
                    step_sleep = (
                        min(poll_sec, STAGE2_POLL_INTERVAL_SEC)
                        if decision.kind == "reward_fade"
                        else poll_sec
                    )
            else:
                # Still sitting on the main screen without leaving.
                if not btn.enabled:
                    if btn.dimmed:
                        # Active yellow `开始烹饪` button darkened by a modal backdrop scrim
                        # (e.g., HQ warning fading in/out) or cutscene transition fade.
                        # Never abort as `ingredients_exhausted` while dimmed; let Priority 1
                        # HQ detection or cutscene entry resolve within `post_click_timeout_sec`.
                        disabled_streak = 0
                        disabled_since = None
                    else:
                        disabled_streak += 1
                        if disabled_since is None:
                            disabled_since = now
                        need_frames = (
                            POST_CLICK_INSUFFICIENT_CONFIRM_FRAMES
                            if btn.kind == "insufficient"
                            else POST_CLICK_DISABLED_CONFIRM_FRAMES
                        )
                        need_sec = 0.0 if btn.kind == "insufficient" else max(0.0, disabled_confirm_sec)
                        if disabled_streak >= need_frames and (now - disabled_since) >= need_sec:
                            stop_reason = "ingredients_exhausted"
                            runtime.log(f"「开始烹饪」按钮变为不可用（已完成 {rounds} 轮），自动做菜安全停止。")
                            aborted = True
                            break
                else:
                    disabled_streak = 0
                    disabled_since = None
                    if now - click_started >= retry_after_sec:
                        if click_retries < 1:
                            # Re-verify slots are still within `max_quality` before retrying the click!
                            recheck = vision.inspect_slots(frame, max_quality=tier)
                            if not recheck.allowed:
                                stop_reason = recheck.blocked_reason
                                runtime.log(f"{_slot_block_message(recheck.blocked_reason, tier)}（已完成 {rounds} 轮）")
                                aborted = True
                                break
                            click_retries += 1
                            click_started = now
                            next_backpack_check = now
                            runtime.click(btn.click_point[0], btn.click_point[1], post_delay=0.18)
                            continue
                        stop_reason = "cook_start_no_response"
                        runtime.log(
                            f"点击「开始烹饪」后未进入烹饪（可能背包已满或配方不可制作，已完成 {rounds} 轮），自动做菜安全停止。"
                        )
                        aborted = True
                        break

            if deadline_now >= round_deadline:
                stop_reason = "round_timeout"
                runtime.log(f"等待本轮烹饪结算超时（已完成 {rounds} 轮），自动做菜安全停止。")
                aborted = True
                break

            if not left_main_screen and now - click_started >= post_click_timeout_sec:
                stop_reason = "cook_start_no_response"
                runtime.log(f"等待进入烹饪超时（已完成 {rounds} 轮），自动做菜安全停止。")
                aborted = True
                break

            runtime.sleep(step_sleep)

        if aborted or not returned_to_menu:
            break

    if runtime.stopped and not stop_reason:
        stop_reason = "manual_stop"
        runtime.log(f"自动做菜已手动停止（共完成 {rounds} 轮）。")

    return AutoCookResult(
        succeeded=True,
        rounds=rounds,
        stop_reason=stop_reason,
        hq_cancels=hq_cancels,
        esc_presses=esc_presses,
        hq_confirms=hq_confirms,
        quantity_clicks=quantity_clicks,
    )


@agent_action("maapetit.auto_cook")
class AutoCookAction(CustomAction):
    """Standalone auto-cooking loop for 《星布谷地》."""

    def run(self, context, argv):
        params = parse_custom_param(argv.custom_action_param, "自动做菜参数")
        max_rounds = max(0, int(params.get("max_rounds", 0) or 0))
        max_quality = normalize_cook_max_quality(params.get("max_quality", DEFAULT_COOK_MAX_QUALITY))
        auto_max_batch = params.get("auto_max_batch") is not False
        runtime = Runtime(context)
        screenshot_dir = None
        if params.get("auto_miracle_feast_screenshot") is True:
            raw = params.get("miracle_feast_screenshot_dir")
            configured = raw.strip() if isinstance(raw, str) else ""
            try:
                from maapetit.agent.runtime_paths import data_directory

                directory = Path(configured).expanduser() if configured else DEFAULT_MIRACLE_FEAST_SCREENSHOT_DIR
                screenshot_dir = directory if directory.is_absolute() else data_directory(app_root()) / directory
            except (ValueError, RuntimeError) as exc:
                runtime.log(f"奇迹盛宴截图目录无效，继续烹饪（{type(exc).__name__}）。")
        vision = CookingVision(
            horizontal_scale_fn=lambda: runtime.capture_horizontal_scale,
            vertical_scale_fn=lambda: runtime.capture_vertical_scale,
        )
        result = run_auto_cook_loop(
            runtime,
            vision,
            max_rounds=max_rounds,
            max_quality=max_quality,
            auto_max_batch=auto_max_batch,
            miracle_feast_screenshot_dir=screenshot_dir,
            miracle_feast_screenshot_mask_uid=params.get("miracle_feast_screenshot_mask_uid") is not False,
        )

        from maapetit.agent.telemetry import record_task_metrics

        record_task_metrics(
            rounds=result.rounds,
            stop_reason=result.stop_reason,
            hq_cancels=result.hq_cancels,
            hq_confirms=result.hq_confirms,
            esc_presses=result.esc_presses,
            quantity_clicks=result.quantity_clicks,
            max_rounds=max_rounds,
            max_quality=max_quality,
            auto_max_batch=auto_max_batch,
        )
        return result.succeeded
