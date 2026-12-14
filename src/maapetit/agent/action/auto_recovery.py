"""Position recovery: visit a friend, return home, and move off the arrival point."""
from __future__ import annotations

from collections.abc import Callable
import json
import re
from typing import Literal

from maa.custom_action import CustomAction

from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.daily.runtime import FULL_ROI, OCRHit, Runtime
from maapetit.agent.navigation.controller import relative_camera
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import task_time

# Coordinates in normalized 1280x720 game frames. Only scan the phone's app grid.
_PHONE_GRID_ROI = (118, 169, 367, 397)
_PHONE_APP_ANCHORS = frozenset(("奇物商城", "星海唤舟", "活动中心", "络米足迹", "星湾", "问田", "星订单", "备忘录", "小街角"))
_FRIEND_APP_LABEL = "友呼"
_FRIEND_ICON_OFFSET_Y = 48
_FRIENDS_TAB_ROI = (227, 10, 216, 69)
_ENTRY_UI_ROI = (118, 10, 367, 556)
_FRIEND_INTERACT_ROI = (1035, 628, 223, 67)
_VISIT_PLANET_ROI = (1015, 280, 260, 340)
_VISIT_REJECTIONS = (
    (re.compile("该星球正在建设中暂时无法拜访"), "星球正在建设中"),
    (re.compile("目标星球主人.{0,40}?正忙没有回应拜访请求"), "目标星球主人正忙，没有回应拜访请求"),
    (re.compile("对方已关闭访问权限"), "对方已关闭访问权限"),
)
_VISIT_REQUEST_SENT = "访问请求已发出"
_VISIT_RESULT_TIMEOUT_S = 90.0
_VISIT_WARNING_INTERVAL_S = 0.30
_VISIT_SKIP_ROI = (920, 0, 360, 180)
_VISIT_WARNING_CLEAR_CHECKS = 14
_RETURN_HOME_ROI = (740, 43, 155, 57)
_RETURN_HOME_ICON_OFFSET_Y = 30
_HOME_DIALOG_ROI = (388, 180, 504, 310)
_HOME_DIALOG_CONFIRM_ROI = (645, 420, 215, 60)
_HOME_BUTTON_TIMEOUT_S = 20.0
_HOME_DIALOG_TIMEOUT_S = 8.0
_HOME_LOAD_TIMEOUT_S = 30.0
_HOME_POLL_INTERVAL_S = 0.35
_HOME_READY_FRAMES = 2
_HOME_READY_SETTLE_S = 1.0
_DEFAULT_HOME_MOVEMENTS = (("backward", 2.0), ("right", 0.7), ("backward", 2.5), ("right", 2.0))
# Six visible friend cards, top to bottom, on the reference screen. Exclude the
# tabs and the separate "好友申请" entry directly below the list.
_FRIEND_CARD_CENTERS_Y = (135, 229, 323, 417, 511, 605)
_FRIEND_CARD_CLICK_X = 200
_FRIEND_CARD_TEXT_X = 115
_FRIEND_CARD_TEXT_WIDTH = 246
_FRIEND_CARD_HALF_HEIGHT = 39


def _no_deadline() -> bool:
    return False


def _read_labels(runtime: Runtime, roi: tuple[int, int, int, int], *, frame=None) -> list[tuple[str, OCRHit]]:
    if frame is None:
        frame = runtime.capture()
    return [
        ("".join(hit.text.split()), hit)
        for hit in runtime.ocr(roi=roi, frame=frame)
        if _hit_in_roi(hit, roi)
    ]


def _hit_in_roi(hit: OCRHit, roi: tuple[int, int, int, int]) -> bool:
    x, y, w, h = roi
    cx, cy = hit.center
    return x <= cx < x + w and y <= cy < y + h


def _phone_grid_matches(labels: list[tuple[str, OCRHit]]) -> tuple[bool, OCRHit | None]:
    labels = [(label, hit) for label, hit in labels if _hit_in_roi(hit, _PHONE_GRID_ROI)]
    phone_open = len({label for label, _ in labels} & _PHONE_APP_ANCHORS) >= 2
    matches = [hit for label, hit in labels if label == _FRIEND_APP_LABEL]
    return phone_open, matches[0] if phone_open and len(matches) == 1 else None


def open_recovery_friend_list(runtime: Runtime, *, expired: Callable[[], bool] = _no_deadline) -> bool:
    if expired() or runtime.stopped:
        return False
    frame = runtime.capture()
    labels = _read_labels(runtime, _ENTRY_UI_ROI, frame=frame)
    if expired() or runtime.stopped:
        return False
    if any(label == "星空好友" and _hit_in_roi(hit, _FRIENDS_TAB_ROI) for label, hit in labels):
        runtime.log("自动复位：好友栏已打开，直接继续。")
        return True
    phone_open, hit = _phone_grid_matches(labels)
    if not phone_open:
        if not runtime.ui.is_main_hud(frame=frame) or expired() or runtime.stopped:
            if not expired() and not runtime.stopped:
                runtime.log("自动复位：未确认当前界面可打开手机，未按 Esc。")
            return False
        if not runtime.press_key("Esc", post_delay=0.65):
            if not expired() and not runtime.stopped:
                runtime.log("自动复位：未能按 Esc 打开手机菜单。")
            return False

    for attempt in range(6):
        if expired() or runtime.stopped:
            return False
        if attempt > 0 or not phone_open:
            phone_open, hit = _phone_grid_matches(_read_labels(runtime, _PHONE_GRID_ROI))
        if expired() or runtime.stopped:
            return False
        if hit is not None:
            x, y = hit.center
            icon_y = y - _FRIEND_ICON_OFFSET_Y
            if icon_y >= _PHONE_GRID_ROI[1]:
                if runtime.click(x, icon_y, post_delay=0.65) and not runtime.stopped:
                    runtime.log("自动复位：已点击手机菜单中的友呼图标。")
                    return True
                if not expired() and not runtime.stopped:
                    runtime.log("自动复位：点击友呼图标失败。")
                return False
        if attempt < 5:
            runtime.sleep(0.4)

    if not expired() and not runtime.stopped:
        runtime.log("自动复位：未能确认手机菜单中的唯一友呼入口，未执行点击。")
    return False


def _click_friend_ui_label(
    runtime: Runtime, label: str, roi: tuple[int, int, int, int], *, post_delay: float = 0.65,
    expired: Callable[[], bool] = _no_deadline,
) -> bool:
    """Locate a unique, exact label before clicking; wait for the page to settle."""
    for attempt in range(6):
        if expired() or runtime.stopped:
            return False
        hits = [hit for text, hit in _read_labels(runtime, roi) if text == label]
        if expired() or runtime.stopped:
            return False
        if len(hits) == 1:
            clicked = runtime.click(*hits[0].center, post_delay=post_delay)
            if expired() or runtime.stopped:
                return False
            verb = "已点击" if clicked else "未能点击"
            runtime.log(f"自动复位：{verb}「{label}」。")
            return clicked
        if attempt < 5:
            runtime.sleep(0.4)
    if not expired() and not runtime.stopped:
        runtime.log(f"自动复位：未识别到唯一的「{label}」，停止本次操作。")
    return False


def _visit_status_text(labels: list[tuple[str, OCRHit]]) -> str:
    # Ignore punctuation and OCR line splits in the displayed toast.
    return "".join(ch for label, _ in labels for ch in label if ch.isalnum())


def _visit_rejection(text: str) -> str | None:
    return next((reason for pattern, reason in _VISIT_REJECTIONS if pattern.search(text)), None)


def _has_visit_skip_prompt(labels: list[tuple[str, OCRHit]]) -> bool:
    x, y, w, h = _VISIT_SKIP_ROI
    escape_keys = []
    skip_labels = []
    for label, hit in labels:
        cx, cy = hit.center
        if not (x <= cx < x + w and y <= cy < y + h):
            continue
        token = "".join(ch for ch in label.casefold() if ch.isalnum())
        if token == "esc跳过":
            return True
        if token == "esc":
            escape_keys.append((cx, cy))
        elif token == "跳过":
            skip_labels.append((cx, cy))
    return any(
        0 < sx - ex <= 140 and abs(sy - ey) <= 24
        for ex, ey in escape_keys for sx, sy in skip_labels
    )


def _wait_for_visit_result(
    runtime: Runtime, *, expired: Callable[[], bool] = _no_deadline,
) -> tuple[Literal["arrived", "rejected", "timeout", "stopped"], str | None]:
    deadline = task_time.monotonic() + _VISIT_RESULT_TIMEOUT_S
    request_logged = False
    while not expired() and not runtime.stopped:
        labels = _read_labels(runtime, FULL_ROI)
        if expired() or runtime.stopped:
            break
        text = _visit_status_text(labels)
        rejection = _visit_rejection(text)
        if rejection is not None:
            return "rejected", rejection
        if _has_visit_skip_prompt(labels):
            return "arrived", None
        if not request_logged and _VISIT_REQUEST_SENT in text:
            request_logged = True
            runtime.log("自动复位：访问请求已发出，正在等待回应或到达提示。")
        remaining = deadline - task_time.monotonic()
        if remaining <= 0:
            return "timeout", None
        runtime.sleep(min(remaining, _VISIT_WARNING_INTERVAL_S))
    return "stopped", None


def _wait_for_visit_rejection_to_clear(runtime: Runtime, *, expired: Callable[[], bool] = _no_deadline) -> bool:
    for _ in range(_VISIT_WARNING_CLEAR_CHECKS):
        if expired() or runtime.stopped:
            return False
        runtime.sleep(_VISIT_WARNING_INTERVAL_S)
        if expired() or runtime.stopped:
            return False
        rejected = _visit_rejection(_visit_status_text(_read_labels(runtime, FULL_ROI)))
        if expired() or runtime.stopped:
            return False
        if rejected is None:
            return True
    return False


def _select_visible_friend(runtime: Runtime, center_y: int, *, expired: Callable[[], bool] = _no_deadline) -> bool:
    """Click a lower friend card only after checking that the list and row exist."""
    if expired() or runtime.stopped:
        return False
    tabs = [label for label, _ in _read_labels(runtime, _FRIENDS_TAB_ROI)]
    if expired() or runtime.stopped or tabs.count("星空好友") != 1:
        return False
    roi = (_FRIEND_CARD_TEXT_X, center_y - _FRIEND_CARD_HALF_HEIGHT,
           _FRIEND_CARD_TEXT_WIDTH, _FRIEND_CARD_HALF_HEIGHT * 2)
    texts = [label for label, _ in _read_labels(runtime, roi)]
    if expired() or runtime.stopped or not any(label and label != "好友申请" for label in texts):
        return False
    return runtime.click(_FRIEND_CARD_CLICK_X, center_y, post_delay=0.65) and not runtime.stopped


def request_recovery_planet_visit(runtime: Runtime, *, expired: Callable[[], bool] = _no_deadline) -> bool:
    if not open_recovery_friend_list(runtime, expired=expired):
        return False
    if not _click_friend_ui_label(runtime, "星空好友", _FRIENDS_TAB_ROI, expired=expired):
        return False
    for index, center_y in enumerate(_FRIEND_CARD_CENTERS_Y):
        if index > 0:
            if not _select_visible_friend(runtime, center_y, expired=expired):
                if not expired() and not runtime.stopped:
                    runtime.log("自动复位：无法确认下一个可见好友，停止本次操作。")
                return False
            runtime.log(f"自动复位：尝试拜访第 {index + 1} 位好友。")
        if not _click_friend_ui_label(runtime, "互动", _FRIEND_INTERACT_ROI, expired=expired):
            return False
        if not _click_friend_ui_label(runtime, "拜访星球", _VISIT_PLANET_ROI, post_delay=0.0, expired=expired):
            return False
        result, reason = _wait_for_visit_result(runtime, expired=expired)
        if result == "stopped" or expired() or runtime.stopped:
            return False
        if result == "arrived":
            if not runtime.press_key("Esc", post_delay=0.65) or runtime.stopped:
                if not expired() and not runtime.stopped:
                    runtime.log("自动复位：已确认拜访成功，但按 Esc 跳过失败。")
                return False
            runtime.log("自动复位：已确认拜访成功，已按 Esc 跳过。")
            return True
        if result == "timeout":
            runtime.log("自动复位：等待拜访结果超时，未确认到达，不重复发送拜访请求。")
            return False
        runtime.log(f"自动复位：拜访失败（{reason}）。")
        if index + 1 == len(_FRIEND_CARD_CENTERS_Y):
            break
        # Don't let the previous request's still-visible toast reject the next one.
        if not _wait_for_visit_rejection_to_clear(runtime, expired=expired):
            if not expired() and not runtime.stopped:
                runtime.log("自动复位：拜访失败提示持续未消失，停止本次操作。")
            return False
    if not expired() and not runtime.stopped:
        runtime.log("自动复位：已尝试当前页面的所有可见好友，未能拜访。")
    return False


def _find_home_button(runtime: Runtime) -> tuple[int, int] | None:
    hits = [hit for label, hit in _read_labels(runtime, _RETURN_HOME_ROI) if label == "回家"]
    if len(hits) != 1:
        return None
    x, y = hits[0].center
    # The HUD label sits below the door icon in normalized game coordinates.
    return x, y - _RETURN_HOME_ICON_OFFSET_Y


def _find_home_confirmation(runtime: Runtime) -> tuple[int, int] | None:
    labels = _read_labels(runtime, _HOME_DIALOG_ROI)
    # Require the question and an exact Confirm button in the same frame.
    # Never act on a generic Confirm button in a different modal.
    if not _has_home_confirmation(labels):
        return None
    x, y, w, h = _HOME_DIALOG_CONFIRM_ROI
    matches = [hit.center for label, hit in labels if label == "确认"
               and x <= hit.center[0] < x + w and y <= hit.center[1] < y + h]
    return matches[0] if len(matches) == 1 else None


def _has_home_confirmation(labels: list[tuple[str, OCRHit]]) -> bool:
    return any(label.rstrip("?？") == "确认回家吗" for label, _ in labels)


def _click_return_step(
    runtime: Runtime,
    locate: Callable[[Runtime], tuple[int, int] | None],
    label: str,
    *,
    timeout: float,
    hold_alt: bool = False,
    expired: Callable[[], bool] = _no_deadline,
) -> bool:
    deadline = task_time.monotonic() + timeout
    while not expired() and not runtime.stopped:
        point = locate(runtime)
        if expired() or runtime.stopped:
            return False
        if point is not None:
            if runtime.click(*point, post_delay=0.65, hold_alt=hold_alt) and not runtime.stopped:
                return True
            if not expired() and not runtime.stopped:
                runtime.log(f"自动复位：未能点击「{label}」。")
            return False
        remaining = deadline - task_time.monotonic()
        if remaining <= 0:
            runtime.log(f"自动复位：等待「{label}」超时，未执行点击。")
            return False
        runtime.sleep(min(remaining, _HOME_POLL_INTERVAL_S))
    return False


def return_to_own_planet(runtime: Runtime, *, expired: Callable[[], bool] = _no_deadline) -> bool:
    if not _click_return_step(runtime, _find_home_button, "回家", timeout=_HOME_BUTTON_TIMEOUT_S, hold_alt=True, expired=expired):
        return False
    if not _click_return_step(runtime, _find_home_confirmation, "确认回家", timeout=_HOME_DIALOG_TIMEOUT_S, expired=expired):
        return False
    runtime.log("自动复位：已点击确认回家，等待加载完成。")
    return _wait_for_home_loaded(runtime, expired=expired)


def _wait_for_home_loaded(runtime: Runtime, *, expired: Callable[[], bool] = _no_deadline) -> bool:
    deadline = task_time.monotonic() + _HOME_LOAD_TIMEOUT_S
    ready_frames = 0
    ready_since: float | None = None
    while not expired() and not runtime.stopped and task_time.monotonic() < deadline:
        frame = runtime.capture()
        # The old planet has a main HUD too, while a loading screen can hide
        # the Return Home label without restoring the playable HUD.
        ready = (
            frame is not None
            and not runtime.stopped
            and runtime.ui.is_main_hud(frame=frame)
            and not runtime.stopped
            and not _has_home_confirmation(_read_labels(runtime, _HOME_DIALOG_ROI, frame=frame))
            and not runtime.stopped
            and not any(label == "回家" for label, _ in _read_labels(runtime, _RETURN_HOME_ROI, frame=frame))
        )
        if expired() or runtime.stopped:
            return False
        now = task_time.monotonic()
        remaining = deadline - now
        if remaining <= 0:
            break
        if not ready:
            ready_since = None
            ready_frames = 0
        else:
            if ready_since is None:
                ready_since = now
            ready_frames += 1
            if ready_frames >= _HOME_READY_FRAMES and now - ready_since >= _HOME_READY_SETTLE_S:
                runtime.log("自动复位：回家后的主界面已稳定。")
                return True
        runtime.sleep(min(remaining, _HOME_POLL_INTERVAL_S))
    if not expired() and not runtime.stopped:
        runtime.log("自动复位：未确认回家加载完成，停止任务。")
    return False


def _home_movements(params: dict[str, object]) -> tuple[tuple[str, float], ...]:
    enabled = params.get("custom_movement", True)
    if not isinstance(enabled, bool):
        raise ValueError("回家后自定义移动开关无效。")
    if not enabled:
        return ()
    if "movements" not in params:
        return _DEFAULT_HOME_MOVEMENTS
    route = params["movements"]
    if isinstance(route, str):
        try:
            route = json.loads(route)
        except json.JSONDecodeError as error:
            raise ValueError("移动步骤必须是 JSON 列表。") from error
    if not isinstance(route, list):
        raise ValueError("移动步骤必须是列表。")
    steps = []
    for index, step in enumerate(route, 1):
        if not isinstance(step, list) or len(step) != 2:
            raise ValueError(f"第 {index} 步格式无效。")
        direction, duration = step
        if not isinstance(direction, str) or not isinstance(duration, (str, int, float)):
            raise ValueError(f"第 {index} 步格式无效。")
        if direction == "off":
            continue
        if direction not in ("forward", "backward", "left", "right", "wait"):
            raise ValueError(f"第 {index} 步方向无效。")
        raw = str(duration).strip()
        if not re.fullmatch(r"(?:0|[1-9][0-9]?)(?:[.][0-9]{1,2})?", raw) or not 0.01 <= float(raw) <= 30:
            raise ValueError(f"第 {index} 步时长应为 0.01 到 30 秒，最多两位小数。")
        steps.append((direction, float(raw)))
    return tuple(steps)


def _move_after_return(
    runtime: Runtime, steps: tuple[tuple[str, float], ...], *, expired: Callable[[], bool] = _no_deadline,
) -> bool:
    for direction, seconds in steps:
        if expired() or runtime.stopped:
            return False
        if direction == "wait":
            runtime.sleep(seconds)
        elif not runtime.hold_key(direction, seconds):
            if not expired() and not runtime.stopped:
                runtime.log("自动复位：回家后移动失败，停止任务。")
            return False
    if expired() or runtime.stopped:
        return False
    runtime.log("自动复位：已完成回家后的移动。" if steps else "自动复位：已回家，留在落地点。")
    return True


def _face_coast(runtime: Runtime, expired: Callable[[], bool]) -> bool:
    # 离开码头后沿画面正前方再走一步，仅在钓鱼联动时调整站位和视角。
    if expired() or runtime.stopped or not runtime.hold_key("forward", 1.0):
        return False
    # 与海岸巡逻的 12 步环视一致，正向 3 步约为向右 90°。
    for _ in range(3):
        if expired() or runtime.stopped:
            return False
        if not relative_camera(runtime.controller, 240, 0):
            if not expired() and not runtime.stopped:
                runtime.log("自动复位：向右转动视角失败，停止任务。")
            return False
        runtime.sleep(0.06)
    if expired() or runtime.stopped:
        return False
    runtime.log("自动复位：已向前走 1 秒，视角右转约 90°。")
    return True


def recover_position(
    runtime: Runtime, *, expired: Callable[[], bool] = _no_deadline, for_fishing: bool = False,
) -> bool:
    return (
        request_recovery_planet_visit(runtime, expired=expired)
        and return_to_own_planet(runtime, expired=expired)
        and _move_after_return(runtime, _DEFAULT_HOME_MOVEMENTS, expired=expired)
        and (not for_fishing or _face_coast(runtime, expired))
    )


@agent_action("maapetit.auto_recovery")
class AutoRecoveryAction(CustomAction):
    def run(self, context, argv):
        from maapetit.agent.telemetry import record_task_metrics

        runtime = Runtime(context)
        try:
            params = parse_custom_param(getattr(argv, "custom_action_param", None), "自动复位参数")
            steps = _home_movements(params)
        except ValueError as error:
            runtime.log(f"自动复位：{error}")
            record_task_metrics(for_fishing=False, step_count=0, failed_stage="invalid_params")
            return False

        step_count = len(steps)
        if not request_recovery_planet_visit(runtime):
            record_task_metrics(for_fishing=False, step_count=step_count, failed_stage="visit_request")
            return False
        if not return_to_own_planet(runtime):
            record_task_metrics(for_fishing=False, step_count=step_count, failed_stage="return_home")
            return False
        if not _move_after_return(runtime, steps):
            record_task_metrics(for_fishing=False, step_count=step_count, failed_stage="post_move")
            return False
        record_task_metrics(for_fishing=False, step_count=step_count, failed_stage="none")
        return True
