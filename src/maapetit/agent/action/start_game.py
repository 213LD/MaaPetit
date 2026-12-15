"""In-game launch progression for 《星布谷地》(Petit Planet).

Handles the full sequence from the title screen into the playable 3D world:
1. Title screen step 1: click `• 开始游戏 •` (bottom center `(639, 590)`).
2. Title screen step 2: click `• 进入游戏 •` (bottom center `(639, 590)`).
3. Hot-update / restart dialogs (sets `restart_requested` for `start_game.py` bootstrap).
4. Post-entry reward / announcement popups until main 3D HUD is ready.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import os
import time as wall_time
from typing import assert_never

from maa.custom_action import CustomAction

from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.game_view import GameFrameSizeError, parse_game_frame
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation.models import GameWindowClosed
from maapetit.agent.network_recovery import (
    NetworkFatal,
    NetworkHandback,
    NetworkOk,
    NetworkReconnectGuard,
    NetworkRecovered,
    NetworkStopped,
)
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import TaskStopped, active_session, task_time as time


TITLE_BTN_ROI = (480, 545, 320, 95)
TOP_RIGHT_HUD_ROI = (860, 0, 420, 120)
BOTTOM_LEFT_HUD_ROI = (0, 610, 220, 110)
PHONE_APPS_ROI = (90, 140, 410, 440)
CENTER_DIALOG_ROI = (320, 180, 640, 380)
LOGIN_TOAST_ROI = (380, 70, 520, 140)
POPUP_DISMISS_ROI = (380, 520, 520, 170)

MAIN_HUD_KEYWORDS = ("活动中心", "星海唤舟", "星湾", "络米足迹", "背包", "街市导览")
PHONE_APP_KEYWORDS = ("奇物商城", "星海唤舟", "络米足迹", "万象收藏", "星订单", "小栖地")
START_KEYWORDS = ("开始游戏",)
ENTER_KEYWORDS = ("进入游戏", "点击进入")
RESTART_KEYWORDS = ("重新启动", "重启游戏", "需要重启", "请重启")
UPDATE_KEYWORDS = ("发现新版本", "资源更新", "需要更新", "下载更新", "更新资源")
CONFIRM_KEYWORDS = ("确认", "确定", "立即更新", "开始下载", "重启")
CONTINUE_KEYWORDS = (
    "点击任意处领取奖励",
    "点击任意位置领取奖励",
    "点击任意区域领取奖励",
    "点击空白处领取奖励",
    "点击屏幕领取奖励",
    "点击任意处领取",
    "点击空白处领取",
    "点击屏幕领取",
    "点击屏幕继续",
    "点击空白处继续",
    "点击任意位置继续",
    "点击任意处继续",
    "点击继续",
    "跳过",
)


def _is_in_game_ready(runtime: Runtime, frame: Frame) -> bool:
    if runtime.find_text(MAIN_HUD_KEYWORDS, roi=TOP_RIGHT_HUD_ROI, frame=frame) is not None:
        return True
    if runtime.find_text("显示鼠标", roi=BOTTOM_LEFT_HUD_ROI, frame=frame) is not None:
        return True
    if runtime.find_text(PHONE_APP_KEYWORDS, roi=PHONE_APPS_ROI, frame=frame) is not None:
        return True
    return False


def _is_hwnd_alive(runtime: Runtime) -> bool:
    from maapetit.agent.mac.controller import MacController
    if isinstance(runtime.controller, MacController):
        return runtime.controller.window_alive()
    if os.name != "nt":
        return bool(runtime.controller.connected)
    try:
        info = runtime.controller.info
    except Exception:
        return True
    from maapetit.agent.navigation.controller import is_win32_controller_info

    if not is_win32_controller_info(info):
        return True
    hwnd = info["hwnd"]
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.IsWindow.argtypes = [wintypes.HWND]
    user32.IsWindow.restype = wintypes.BOOL
    return bool(user32.IsWindow(hwnd))


def _wait_window_closed_stoppable(runtime: Runtime, seconds: float) -> bool:
    deadline = wall_time.monotonic() + max(0.0, float(seconds))
    while True:
        if not _is_hwnd_alive(runtime):
            return True
        if runtime.stopped:
            raise TaskStopped("任务已停止。")
        remaining = deadline - wall_time.monotonic()
        if remaining <= 0:
            return not _is_hwnd_alive(runtime)
        wall_time.sleep(min(0.05, remaining))


@agent_action("maapetit.start_game", stop_on_failure=True)
class StartGameAction(CustomAction):
    def __init__(self):
        super().__init__()
        self.elapsed_seconds = 0.0
        self.restart_requested = False

    def run(self, context, argv):
        self.elapsed_seconds = 0.0
        self.restart_requested = False
        session = active_session()
        started_wall = wall_time.monotonic()
        started_paused = session.paused_seconds if session is not None else 0.0

        def _active_elapsed() -> float:
            paused = (session.paused_seconds - started_paused) if session is not None else 0.0
            return max(0.0, wall_time.monotonic() - started_wall - paused)

        options = parse_custom_param(argv.custom_action_param)
        timeout = max(30, min(int(options.get("timeout", 900)), 900))
        allow_restart = bool(options.get("allow_restart", False))
        # Keep foreground during title-screen clicks; startup pauses cleanly when unfocused.
        runtime = Runtime(context, allow_background=False)
        network_guard = NetworkReconnectGuard.from_context(context, params=options)

        try:
            started = time.monotonic()
            runtime.log(f"正在检测《星布谷地》启动与主页状态（超时上限 {timeout} 秒）……")
            deadline = started + timeout
            clicked_start = False
            clicked_enter = False
            last_action_at = 0.0
            login_hint_logged = False

            while time.monotonic() < deadline and not runtime.stopped:
                try:
                    frame = runtime.capture(stop_on_bad_frame=(_active_elapsed() >= 25.0))
                except GameFrameSizeError:
                    time.sleep(1.0)
                    continue
                except (TaskStopped, GameWindowClosed):
                    raise
                except Exception:
                    if runtime.stopped:
                        return False
                    time.sleep(1.0)
                    continue

                # 0. In-game network disconnect / fluctuation modal guard.
                remaining_s = max(1.0, deadline - time.monotonic())
                net_res = network_guard.check_and_recover_or_handback(
                    runtime,
                    frame,
                    require_visual_hint=True,
                    max_wait_override=remaining_s,
                )
                match net_res:
                    case NetworkFatal():
                        context.tasker.post_stop()
                        return False
                    case NetworkStopped():
                        return False
                    case NetworkRecovered():
                        runtime.log("已进入《星布谷地》游戏主页。")
                        return True
                    case NetworkHandback(frame=hb_frame):
                        frame = hb_frame
                    case NetworkOk():
                        pass
                    case _ as unreachable:
                        assert_never(unreachable)

                # 1. Already inside the 3D world / playable HUD -> done!
                if _is_in_game_ready(runtime, frame):
                    runtime.log("已进入《星布谷地》游戏主页。")
                    return True

                now = time.monotonic()

                # 2. Title screen step 1: `• 开始游戏 •`
                start_hit = runtime.find_text(START_KEYWORDS, roi=TITLE_BTN_ROI, frame=frame)
                if start_hit is not None:
                    if now - last_action_at >= 2.2:
                        if not clicked_start:
                            runtime.log("检测到标题界面「开始游戏」，正在点击……")
                        clicked_start = True
                        runtime.click_box(start_hit.box, post_delay=1.6)
                        last_action_at = time.monotonic()
                    else:
                        time.sleep(0.5)
                    continue

                # 3. Title screen step 2: `• 进入游戏 •`
                enter_hit = runtime.find_text(ENTER_KEYWORDS, roi=TITLE_BTN_ROI, frame=frame)
                if enter_hit is not None:
                    if now - last_action_at >= 2.2:
                        if not clicked_enter:
                            runtime.log("检测到「进入游戏」，正在进入游戏主页……")
                        clicked_enter = True
                        runtime.click_box(enter_hit.box, post_delay=2.0)
                        last_action_at = time.monotonic()
                    else:
                        time.sleep(0.5)
                    continue

                # 4. In-game hot-update / restart confirmation dialogs.
                if runtime.find_text(RESTART_KEYWORDS, roi=CENTER_DIALOG_ROI, frame=frame) is not None:
                    btn = runtime.find_text(CONFIRM_KEYWORDS, roi=CENTER_DIALOG_ROI, frame=frame)
                    if btn is not None and now - last_action_at >= 2.0:
                        if allow_restart:
                            if not _is_hwnd_alive(runtime):
                                self.restart_requested = True
                                context.tasker.post_stop()
                                return False
                            runtime.log("检测到资源更新完成重启提示，已点击确认。")
                            clicked = runtime.click_box(btn.box, post_delay=0.0)
                            if not clicked:
                                last_action_at = time.monotonic()
                                continue
                            if not _wait_window_closed_stoppable(runtime, 2.5) and _is_hwnd_alive(runtime):
                                # Check without session.wait() whether fade-in swallowed the click;
                                # if the dialog is already gone, hand off to prepare_game()'s 15s HWND teardown wait.
                                try:
                                    cap_job = runtime.controller.post_screencap().wait()
                                    if not cap_job.succeeded:
                                        raise RuntimeError("screencap failed")
                                    viewport, valid_frame = parse_game_frame(
                                        runtime.controller.cached_image, runtime.display_profile
                                    )
                                    check_frame = viewport.normalize(valid_frame)
                                except Exception:
                                    pass
                                else:
                                    if (
                                        _is_hwnd_alive(runtime)
                                        and runtime.find_text(RESTART_KEYWORDS, roi=CENTER_DIALOG_ROI, frame=check_frame) is not None
                                    ):
                                        retry_btn = runtime.find_text(CONFIRM_KEYWORDS, roi=CENTER_DIALOG_ROI, frame=check_frame) or btn
                                        rx, ry, rw, rh = retry_btn.box
                                        runtime.controller.post_click(
                                            *viewport.to_capture(rx + rw // 2, ry + rh // 2)
                                        ).wait()
                                        _wait_window_closed_stoppable(runtime, 2.0)
                            self.restart_requested = True
                            context.tasker.post_stop()
                            return False
                        runtime.log("检测到资源更新完成重启提示，已点击确认。")
                        runtime.click_box(btn.box, post_delay=1.0)
                        last_action_at = time.monotonic()
                    time.sleep(1.0)
                    continue

                if runtime.find_text(UPDATE_KEYWORDS, roi=CENTER_DIALOG_ROI, frame=frame) is not None:
                    btn = runtime.find_text(CONFIRM_KEYWORDS, roi=CENTER_DIALOG_ROI, frame=frame)
                    if btn is not None and now - last_action_at >= 3.0:
                        runtime.log("检测到游戏内资源更新提示，已点击确认更新。")
                        runtime.click_box(btn.box, post_delay=1.5)
                        last_action_at = time.monotonic()
                    else:
                        time.sleep(1.5)
                    continue

                # 4.5 Fallback OCR check for network disconnect dialogs if visual layout differed.
                net_ocr = network_guard.check_and_recover_or_handback(
                    runtime,
                    frame,
                    force_ocr=True,
                    max_wait_override=max(1.0, deadline - time.monotonic()),
                )
                match net_ocr:
                    case NetworkFatal():
                        context.tasker.post_stop()
                        return False
                    case NetworkStopped():
                        return False
                    case NetworkRecovered():
                        runtime.log("已进入《星布谷地》游戏主页。")
                        return True
                    case NetworkHandback():
                        continue
                    case NetworkOk():
                        pass
                    case _ as unreachable:
                        assert_never(unreachable)

                # 5. Post-entry continue/skip overlays (only after clicking 进入游戏).
                if clicked_enter:
                    cont = runtime.find_text(CONTINUE_KEYWORDS, roi=POPUP_DISMISS_ROI, frame=frame)
                    if cont is not None and now - last_action_at >= 1.2:
                        runtime.click_box(cont.box, post_delay=0.8)
                        last_action_at = time.monotonic()
                        continue

                # 6. Manual login modal guard (do not click blindly on password/SMS screens).
                if (
                    not login_hint_logged
                    and runtime.find_text(("验证码", "密码登录", "扫码登录"), roi=CENTER_DIALOG_ROI, frame=frame) is not None
                    and runtime.find_text("欢迎进入游戏", roi=LOGIN_TOAST_ROI, frame=frame) is None
                ):
                    login_hint_logged = True
                    runtime.log("检测到账号登录弹窗，请手动完成登录后程序将继续自动进入游戏。")

                time.sleep(1.0)

            runtime.log("等待《星布谷地》进入游戏主页超时，请检查登录或更新提示。")
            context.tasker.post_stop()
            return False
        finally:
            self.elapsed_seconds = _active_elapsed()
