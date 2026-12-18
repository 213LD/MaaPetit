"""统一的 `M` 星球大地图会话与安全开/关/OCR 复核/追踪原语。

收口原分散在 `beacon_nav.py`、`map_river_nav.py`、`map_player_loc.py`、
`fishing_vision.py` 与各钓鱼 action 中的重复地图操作：
- 默认关图采用 `prefer_vk_m=True`：先按 `VK_M`，仅当 OCR 明确复核仍在地图界面时
  才点击 `MAP_CLOSE_PT=(1222, 40)`，严防误点仅差 5px 的主画面右上角 `E` 背包 `(1227, 39)`。
- 关键判定均提供可选回调参数（如 `is_map_open_fn`），让既有模块的薄包装在不引入
  反向依赖的前提下继续兼容既有单测 `mock.patch` 锚点。
"""
from __future__ import annotations

from collections.abc import Callable, Generator
from contextlib import contextmanager
from typing import Any

import cv2
import numpy as np

from maapetit.agent.game_view import (
    click_hud, click_natural, horizontal_scale_of, left_scaled_roi, panel_roi,
)
from maapetit.agent.vision import anisotropic_scale
from maapetit.agent.img_types import Frame
from maapetit.agent.task_control import TaskStopped
from maapetit.agent.zh_text import normalize_zh_ocr

from .models import GameWindowClosed

# 基于 1280x720 实机《星布谷地》大地图截图校准的 ROI 常量。
MAP_HEADER_ROI = (900, 12, 260, 72)  # "区域负荷显示"
MAP_TABS_ROI = (50, 500, 440, 88)  # "友邻" | "设施" | "房屋"
MAP_PORTRAITS_ROI = (30, 570, 1020, 125)
MAP_PORTRAIT_Y = 628
MAP_PORTRAIT_XS = (107, 211, 315, 418, 521, 625, 729, 833, 937)
# 覆盖有亲密度栏的友邻（名字被顶至 y≈315..365）与无亲密度栏的功能 NPC（y≈444..482）。
MAP_SELECTED_NAME_ROI = (960, 260, 310, 240)
MAP_TRACK_BTN_ROI = (960, 475, 310, 115)
MAP_TRACK_BTN_FALLBACK = (1135, 527)
# 与主画面右上角 E 背包 (1227, 39) 仅差 5px，未通过 OCR 复核严禁直接点击。
MAP_CLOSE_PT = (1222, 40)
VK_M = ord("M")

MAP_TRACK_START_LABELS = ("寻找房屋", "寻找友邻", "寻找设施", "寻找", "追踪")
MAP_TRACK_ACTIVE_LABELS = ("取消寻找", "取消追踪")
MAP_TRACK_CONFIRM_ROI = (400, 360, 480, 200)
MAP_TRACK_CONFIRM_LABELS = ("确认", "确定", "替换")
MAP_NPC_TEMPLATES: dict[str, str] = {
    "艾莎莎尼": "nav/npc_aisashani.png",
}

_DIALOGUE_BUBBLE_ROI = (360, 535, 560, 145)
_SLOT_NAME_SKIP_KEYWORDS = ("亲密度", "每日", "寻找", "取消", "等级")


def is_map_overlay_frame(bgr: Frame) -> bool:
    """判断画面是否为打开的大地图（M）界面，避免把大地图底图或外海误当 3D 场景。

    直接内联自 `river_vision.py:23-60`，消除上游仓库无 `river_vision` 模块的断链懒导入。
    要求底栏主色紧贴游戏大地图纯深灰 UI 条（`BGR≈(59, 64, 65) ± 8` 且 `R >= B`），
    `near_ui` 占比 `>= 0.72`、区域内 V 通道标准差 `<= 3.5`、4 邻域拉普拉斯平滑占比 `>= 0.85`。
    """
    if bgr is None or getattr(bgr, "ndim", 0) != 3 or bgr.size == 0:
        return False
    fh, fw = bgr.shape[:2]
    y0, y1 = int(fh * 0.91), max(int(fh * 0.91) + 1, int(fh * 0.98))
    # 21:9 下底栏按左/右/居中三种锚点落在不同横向位置，取三者交集（画面中央 37%..63%）即可
    # 稳定采到底栏纯灰条，同时 16:9 下仍完全落在底栏内部。
    x0, x1 = int(fw * 0.37), max(int(fw * 0.37) + 1, int(fw * 0.63))
    bar = bgr[y0:y1, x0:x1]
    if bar.size == 0:
        return False
    hsv_b = cv2.cvtColor(bar, cv2.COLOR_BGR2HSV)
    dark_flat = (hsv_b[:, :, 1] <= 55) & (hsv_b[:, :, 2] >= 25) & (hsv_b[:, :, 2] <= 88)
    if float(np.mean(dark_flat)) < 0.68:
        return False
    bb = bar[:, :, 0].astype(np.int16)
    bg = bar[:, :, 1].astype(np.int16)
    br = bar[:, :, 2].astype(np.int16)
    near_ui = (
        (np.abs(bb - 59) <= 8)
        & (np.abs(bg - 64) <= 8)
        & (np.abs(br - 65) <= 8)
        & (br >= bb)
    )
    if float(np.mean(near_ui)) < 0.72:
        return False
    # 仅在 near_ui 像素内统计方差与平滑度，避免底栏白字/图标拉高整条 stdV。
    if float(np.std(hsv_b[:, :, 2][near_ui])) > 3.5:
        return False
    gray_b = cv2.cvtColor(bar, cv2.COLOR_BGR2GRAY)
    # 4 邻域 ksize=1 拉普拉斯可识别 1px 棋盘格纹理（ksize=3 对角核对其失明）。
    lap_b = np.abs(cv2.Laplacian(gray_b, cv2.CV_32F, ksize=1))
    return float(np.mean(lap_b[near_ui] <= 2.5)) >= 0.85


def _default_overlay_fn(frame: Any) -> bool:
    """底栏像素快检默认入口，保留单测 patch 锚点。"""
    return bool(is_map_overlay_frame(frame))


def _is_overlay_safe(frame: Any, overlay_fn: Callable[[Any], bool] | None = None) -> bool:
    """容忍底栏像素检测瞬时异常返回 False，仅透传 `TaskStopped` / `GameWindowClosed`。"""
    if frame is None:
        return False
    fn = _default_overlay_fn if overlay_fn is None else overlay_fn
    try:
        return bool(fn(frame))
    except (TaskStopped, GameWindowClosed):
        raise
    except Exception:
        return False


def _is_open_safe(
    runtime: Any,
    frame: Any,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
) -> bool:
    """容忍瞬时 OCR 异常返回 False，确保关图兜底仍按 `VK_M` 且绝不误点 `MAP_CLOSE_PT`。"""
    if frame is None:
        return False
    fn = is_map_open if is_map_open_fn is None else is_map_open_fn
    try:
        return bool(fn(runtime, frame))
    except (TaskStopped, GameWindowClosed):
        raise
    except Exception:
        return False


def _default_load_bgr(rel_path: str) -> Frame | None:
    """延迟加载 NPC 头像模板，使直接调用 `start_map_tracking`/`track_target` 也能命中模板快径。"""
    import cv2
    from maapetit.agent.daily.runtime import RESOURCE

    path = RESOURCE / "image" / rel_path
    if not path.is_file():
        return None
    raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
    return np.ascontiguousarray(raw) if raw is not None and raw.ndim == 3 else None


def _default_match_template(
    frame: Frame,
    tpl: Frame | None,
    roi: tuple[int, int, int, int],
    *,
    threshold: float,
) -> tuple[int, int, float] | None:
    import cv2

    if tpl is None or frame is None or getattr(frame, "ndim", 0) != 3:
        return None
    rx, ry, rw, rh = roi
    crop = frame[ry : ry + rh, rx : rx + rw]
    th, tw = tpl.shape[:2]
    if crop.shape[0] < th or crop.shape[1] < tw:
        return None
    res = cv2.matchTemplate(crop, tpl, cv2.TM_CCOEFF_NORMED)
    res = np.where(np.isfinite(res) & (res <= 1.01), res, 0.0)
    _, max_val, _, max_loc = cv2.minMaxLoc(res)
    if float(max_val) < threshold:
        return None
    return (rx + int(max_loc[0]) + tw // 2, ry + int(max_loc[1]) + th // 2, float(max_val))


def _default_is_dialogue_open(frame: Frame | None, *, horizontal_scale: float = 1.0) -> bool:
    """快速暖米色对话气泡检测（与 `beacon_nav._is_dialogue_open` 保持一致）。"""
    if frame is None:
        return False
    rx, ry, rw, rh = panel_roi(_DIALOGUE_BUBBLE_ROI, horizontal_scale)
    roi = frame[ry : ry + rh, rx : rx + rw]
    if roi.size == 0:
        return False
    b, g, r = roi[:, :, 0], roi[:, :, 1], roi[:, :, 2]
    cream = (r >= 220) & (g >= 210) & (b >= 175) & (r >= b)
    return float(np.mean(cream)) >= 0.55


def dedupe_target_names(target_name: str, aliases: tuple[str, ...] = ()) -> tuple[str, ...]:
    """按出现顺序去重目标名与别名，过滤空白字符串。"""
    ordered: list[str] = []
    for raw in (target_name, *aliases):
        name = str(raw or "").strip()
        if name and name not in ordered:
            ordered.append(name)
    return tuple(ordered)


def is_map_open(runtime: Any, frame: Frame | None) -> bool:
    """通过顶部标题或底部页签 OCR 明确确认当前画面处于 `M` 大地图界面。"""
    # 守卫 frame is None，避免 Runtime.ocr 在空帧时隐式触发二次 capture() 或假桩抛错。
    if frame is None:
        return False
    if runtime.find_text(("区域负荷显示", "区域负荷"), roi=MAP_HEADER_ROI, frame=frame) is not None:
        return True
    return runtime.find_text(("友邻", "设施", "房屋"), roi=MAP_TABS_ROI, frame=frame) is not None


def is_map_visible(
    runtime: Any,
    frame: Frame | None,
    *,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
    overlay_fn: Callable[[Any], bool] | None = None,
) -> bool:
    """OCR 或底栏像素任一命中即视作地图可见（用于开图动画轮询与关图后复检）。"""
    if _is_open_safe(runtime, frame, is_map_open_fn):
        return True
    return _is_overlay_safe(frame, overlay_fn)


def is_map_blocking(
    runtime: Any,
    frame: Any,
    *,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
    overlay_fn: Callable[[Any], bool] | None = None,
) -> bool:
    """只读守卫：判断 `frame` 是否为阻塞钓鱼交互的全屏 `M` 大地图遮罩。"""
    if (
        not isinstance(frame, np.ndarray)
        or frame.ndim != 3
        or frame.shape[0] < 360
        or frame.shape[1] < 640
        or int(frame.max()) <= 0
    ):
        return False
    ov_chk = _default_overlay_fn if overlay_fn is None else overlay_fn
    if not ov_chk(frame):
        return False
    if callable(getattr(runtime, "find_text", None)):
        open_chk = is_map_open if is_map_open_fn is None else is_map_open_fn
        return bool(open_chk(runtime, frame))
    return True


def slot_has_portrait(
    frame: Frame, cx: int, cy: int = MAP_PORTRAIT_Y, *, horizontal_scale: float = 1.0,
) -> bool:
    """判断地图底栏指定槽位是否包含头像，而非纯色底栏背景（21:9 下底栏左锚定）。"""
    scale = min(1.0, max(0.4, float(horizontal_scale)))
    # 纵轴不压缩，保持参考 22px；横向槽位仍按 hs 缩放。
    half_y = 22
    half_x = max(8, int(round(22 * scale)))
    bg_x0, bg_x1 = int(round(860 * scale)), max(int(round(860 * scale)) + 1, int(round(1040 * scale)))
    sx = int(round(cx * scale))
    bg = frame[675:705, bg_x0:bg_x1].mean(axis=(0, 1))
    patch = frame[cy - half_y : cy + half_y, sx - half_x : sx + half_x]
    if patch.size == 0:
        return False
    diff = np.linalg.norm(patch.astype(np.float32) - bg, axis=2)
    return float(np.mean(diff > 30.0)) >= 0.25


def is_already_tracking_on_hud(
    runtime: Any,
    frame: Frame,
    target_name: str,
    *,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
) -> bool:
    """True when the 3D HUD left banner already shows `正在寻找<target_name>`."""
    open_chk = is_map_open if is_map_open_fn is None else is_map_open_fn
    if open_chk(runtime, frame) or not target_name:
        return False
    banner_roi = (15, 130, 280, 130)
    if runtime.find_text("正在寻找", roi=banner_roi, frame=frame) is None:
        return False
    keywords: list[str] = [target_name]
    if len(target_name) >= 3:
        keywords.append(target_name[:2])
        keywords.append(target_name[-2:])
    return runtime.find_text(tuple(keywords), roi=banner_roi, frame=frame) is not None


def _settle_center_roi(runtime: Any, frame: Any, *, checks: int = 5, interval: float = 0.08, mad: float = 1.8) -> Any:
    """固定延时后按中心 640×360 帧差确认落稳（慢机 0.8~1.1s 拉远动画固定延时易截到动画中段）。"""
    prev = frame
    for _ in range(0 if runtime.stopped or not isinstance(frame, np.ndarray) else max(0, int(checks))):
        runtime.sleep(float(interval))
        cur = prev if runtime.stopped else runtime.capture()
        if not isinstance(cur, np.ndarray) or cur.shape[:2] != prev.shape[:2]:
            return prev if not isinstance(cur, np.ndarray) else cur
        ry, rx = max(0, (cur.shape[0] - 360) // 2), max(0, (cur.shape[1] - 640) // 2)
        gap = float(np.mean(np.abs(cur[ry:ry + 360, rx:rx + 640].astype(np.float32) - prev[ry:ry + 360, rx:rx + 640].astype(np.float32))))
        prev = cur
        if gap < float(mad):
            break
    return prev


def open_map(
    runtime: Any,
    *,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
    is_dialogue_open_fn: Callable[[Any], bool] | None = None,
) -> bool:
    """确保星球大地图打开（最多 4 试：前 2 次 `VK_M`，后 2 次 `ESC`+点「地图」兜底）。"""
    open_chk = is_map_open if is_map_open_fn is None else is_map_open_fn
    hs = horizontal_scale_of(runtime)
    dlg_chk = (
        (lambda fr: _default_is_dialogue_open(fr, horizontal_scale=hs))
        if is_dialogue_open_fn is None
        else is_dialogue_open_fn
    )
    for attempt in range(4):
        if runtime.stopped:
            return False
        frame = runtime.capture()
        if dlg_chk(frame):
            return False
        if open_chk(runtime, frame):
            return True
        if attempt < 2:
            runtime.press_key(VK_M, post_delay=0.9)
        else:
            runtime.press_key(27, post_delay=0.8)
            if runtime.click_text("地图", roi=(90, 140, 410, 440), post_delay=0.9) is None:
                runtime.press_key(VK_M, post_delay=0.9)
    return bool(open_chk(runtime, runtime.capture()))


def close_map_safe(
    runtime: Any,
    *,
    prefer_vk_m: bool = True,
    max_click_retries: int | None = None,
    vk_m_delay: float = 0.38,
    click_delay: float | None = None,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
    overlay_fn: Callable[[Any], bool] | None = None,
) -> bool:
    """安全关闭大地图。

    - `prefer_vk_m=True`（默认）：先按 `VK_M`，仅当 OCR 明确确认仍在地图界面时
      才点击 `MAP_CLOSE_PT=(1222, 40)`，避免像素误判误点主画面 `E` 背包 `(1227, 39)`。
    - `prefer_vk_m=False`：保留 `beacon_nav.start_map_tracking` 与 `map_river_nav._close_map_with_verify`
      原有的「先 OCR 确认再点关闭钮」调用顺序以维持零行为变更。
    """
    open_chk = is_map_open if is_map_open_fn is None else is_map_open_fn
    if prefer_vk_m:
        if runtime.stopped:
            return False
        retries = 2 if max_click_retries is None else max_click_retries
        c_delay = 0.32 if click_delay is None else click_delay
        runtime.press_key(VK_M, post_delay=vk_m_delay)
        chk = runtime.capture() if not runtime.stopped else None
        if chk is None:
            return False
        if is_map_visible(runtime, chk, is_map_open_fn=open_chk, overlay_fn=overlay_fn):
            for _ in range(retries):
                if runtime.stopped:
                    return False
                # 仅当 OCR 明确确认仍在地图界面时才点 MAP_CLOSE_PT，防误点右上角 E 背包；
                # OCR 瞬时抛错时同样禁止盲点，直接返回 False。
                try:
                    ocr_still_open = bool(open_chk(runtime, chk))
                except (TaskStopped, GameWindowClosed):
                    raise
                except Exception:
                    return False
                if not ocr_still_open:
                    return True
                click_hud(runtime, MAP_CLOSE_PT[0], MAP_CLOSE_PT[1], post_delay=c_delay)
                if runtime.stopped:
                    return False
                chk = runtime.capture()
                if chk is None:
                    return False
                if not is_map_visible(runtime, chk, is_map_open_fn=open_chk, overlay_fn=overlay_fn):
                    return True
            try:
                return not bool(open_chk(runtime, chk))
            except (TaskStopped, GameWindowClosed):
                raise
            except Exception:
                return False
        return True

    retries = 3 if max_click_retries is None else max_click_retries
    c_delay = 0.55 if click_delay is None else click_delay
    for _ in range(retries):
        if runtime.stopped:
            return False
        if not open_chk(runtime, runtime.capture()):
            return True
        click_hud(runtime, MAP_CLOSE_PT[0], MAP_CLOSE_PT[1], post_delay=c_delay)
    return not bool(open_chk(runtime, runtime.capture()))


def ensure_map_closed_if_overlay(
    runtime: Any,
    frame: Frame,
    *,
    log_message: str | None = None,
    require_overlay_before_click: bool = False,
    vk_m_delay: float = 0.38,
    click_delay: float = 0.32,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
    overlay_fn: Callable[[Any], bool] | None = None,
) -> bool:
    """若当前帧经「底栏像素 + OCR」双确认滞留在大地图，则优先按 `VK_M` 关图并返回 True。"""
    ov_chk = _default_overlay_fn if overlay_fn is None else overlay_fn
    open_chk = is_map_open if is_map_open_fn is None else is_map_open_fn
    if not (ov_chk(frame) and open_chk(runtime, frame)):
        return False
    if log_message:
        runtime.log(log_message, detail=True)
    # 优先按 VK_M 关图；仅当 OCR 明确确认仍在地图界面时才点 MAP_CLOSE_PT，防误点 E 背包。
    runtime.press_key(VK_M, post_delay=vk_m_delay)
    if not runtime.stopped:
        after_m = runtime.capture()
        still_open = (
            (ov_chk(after_m) and open_chk(runtime, after_m))
            if require_overlay_before_click
            else open_chk(runtime, after_m)
        )
        if still_open:
            click_hud(runtime, MAP_CLOSE_PT[0], MAP_CLOSE_PT[1], post_delay=click_delay)
    return True


def read_selected_slot_name(runtime: Any, frame: Frame, fallback: str) -> str:
    """读取右侧详情卡片中被选中槽位的名称（跳过亲密度/等级/按钮标签）。"""
    hits = runtime.ocr(roi=MAP_SELECTED_NAME_ROI, frame=frame)
    for hit in hits:
        txt = "".join(str(getattr(hit, "text", "")).split())
        norm_txt = normalize_zh_ocr(txt)
        if txt and not any(k in norm_txt for k in _SLOT_NAME_SKIP_KEYWORDS):
            return txt
    return fallback


def click_track_and_close(
    runtime: Any,
    category: str,
    *,
    close_fn: Callable[[Any], bool] | None = None,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
    log_prefix: str = "【河流巡逻钓鱼】",
    start_labels: tuple[str, ...] = MAP_TRACK_START_LABELS,
    active_labels: tuple[str, ...] = MAP_TRACK_ACTIVE_LABELS,
    confirm_roi: tuple[int, int, int, int] = MAP_TRACK_CONFIRM_ROI,
    confirm_labels: tuple[str, ...] = MAP_TRACK_CONFIRM_LABELS,
) -> bool:
    """点击大地图当前槽位的追踪按钮（处理二次替换确认框）并安全关闭地图。

    与 `start_map_tracking` 不同，这里**刻意禁止**匹配裸「取消」与点击空白 fallback 坐标，
    防止自家房屋等无追踪按钮槽位保留旧海边追踪横幅把寻河拉回大海。
    """
    closer = (
        (lambda rt: close_map_safe(rt, prefer_vk_m=False, click_delay=0.55, is_map_open_fn=is_map_open_fn))
        if close_fn is None
        else close_fn
    )
    btn_f = runtime.capture()
    if runtime.find_text(active_labels, roi=MAP_TRACK_BTN_ROI, frame=btn_f) is not None:
        return bool(closer(runtime))
    labels = tuple(dict.fromkeys((f"寻找{category}", *start_labels)))
    if runtime.click_text(labels, roi=MAP_TRACK_BTN_ROI, post_delay=0.85, frame=btn_f) is None:
        runtime.log(f"{log_prefix}大地图当前槽位未检测到追踪按钮，取消盲点并关闭地图。", detail=True)
        closer(runtime)
        return False
    if not runtime.stopped:
        # 兜底处理替换旧追踪目标时可能弹出的中央二次确认框（无弹窗时零操作）。
        conf_f = runtime.capture()
        runtime.click_text(confirm_labels, roi=confirm_roi, post_delay=0.5, frame=conf_f)
    return bool(closer(runtime))


def start_map_tracking(
    runtime: Any,
    target_name: str,
    *,
    category: str = "友邻",
    aliases: tuple[str, ...] = (),
    prefer_vk_m_close: bool = False,
    is_map_open_fn: Callable[[Any, Any], bool] | None = None,
    overlay_fn: Callable[[Any], bool] | None = None,
    open_map_fn: Callable[[Any], bool] | None = None,
    slot_has_portrait_fn: Callable[[Any, int], bool] | None = None,
    already_tracking_fn: Callable[[Any, Any, str], bool] | None = None,
    load_bgr_fn: Callable[[str], Frame | None] | None = None,
    match_template_fn: Callable[..., tuple[int, int, float] | None] | None = None,
    npc_templates: dict[str, str] | None = None,
    dedupe_names_fn: Callable[[str, tuple[str, ...]], tuple[str, ...]] | None = None,
) -> bool:
    """打开大地图、在 `category` 页签下选中目标（或别名）并点击追踪（绝不点击取消寻找）。"""
    deduper = dedupe_target_names if dedupe_names_fn is None else dedupe_names_fn
    names = deduper(target_name, aliases)
    if not names:
        return False

    open_chk = is_map_open if is_map_open_fn is None else is_map_open_fn
    already_chk = (
        (lambda rt, fr, nm: is_already_tracking_on_hud(rt, fr, nm, is_map_open_fn=open_chk))
        if already_tracking_fn is None
        else already_tracking_fn
    )
    opener = (lambda rt: open_map(rt, is_map_open_fn=open_chk)) if open_map_fn is None else open_map_fn
    hs = horizontal_scale_of(runtime)
    portrait_chk = (
        (lambda fr, x: slot_has_portrait(fr, x, horizontal_scale=hs))
        if slot_has_portrait_fn is None
        else slot_has_portrait_fn
    )
    tpl_map = MAP_NPC_TEMPLATES if npc_templates is None else npc_templates

    initial = runtime.capture()
    if any(already_chk(runtime, initial, n) for n in names):
        return True

    if not opener(runtime):
        runtime.log("未能打开地图界面，无法启动自动寻路。")
        return False

    frame = runtime.capture()
    if category:
        runtime.click_text(category, roi=MAP_TABS_ROI, post_delay=0.45, frame=frame)
        frame = runtime.capture()

    selected = False
    tpl_rel = next((tpl_map[n] for n in names if n in tpl_map), None)
    if tpl_rel:
        loader = _default_load_bgr if load_bgr_fn is None else load_bgr_fn
        matcher = _default_match_template if match_template_fn is None else match_template_fn
        tpl = loader(tpl_rel)
        # 21:9 下头像栏左锚定：参考 ROI 与模板都要按横向压缩比映射后再匹配。
        # matcher 返回的 hit 已是压缩帧坐标，直接 click，不能再次 click_natural。
        roi = MAP_PORTRAITS_ROI if hs >= 0.999 else left_scaled_roi(MAP_PORTRAITS_ROI, hs)
        tpl_use = anisotropic_scale(tpl, scale_x=hs) if (tpl is not None and hs < 0.999) else tpl
        hit = matcher(frame, tpl_use, roi, threshold=0.80)
        if hit is not None:
            runtime.click(hit[0], hit[1], post_delay=0.6)
            check = runtime.capture()
            if (
                runtime.find_text(names, roi=MAP_SELECTED_NAME_ROI, frame=check) is not None
                or runtime.find_text(("寻找友邻", "取消寻找", "寻找", "追踪"), roi=MAP_TRACK_BTN_ROI, frame=check) is not None
            ):
                selected = True

    if not selected:
        frame = runtime.capture()
        for sx in MAP_PORTRAIT_XS:
            if runtime.stopped:
                return False
            if not portrait_chk(frame, sx):
                continue
            click_natural(runtime, sx, MAP_PORTRAIT_Y, post_delay=0.45)
            check = runtime.capture()
            if runtime.find_text(names, roi=MAP_SELECTED_NAME_ROI, frame=check) is not None:
                selected = True
                break

    if not selected:
        runtime.log(f"未在地图「{category}」列表中找到「{target_name}」。")
        if prefer_vk_m_close:
            close_map_safe(runtime, prefer_vk_m=True, is_map_open_fn=open_chk, overlay_fn=overlay_fn)
        else:
            click_hud(runtime, MAP_CLOSE_PT[0], MAP_CLOSE_PT[1], post_delay=0.6)
        return False

    # 若目标已在追踪中，按钮文字为「取消寻找」——严禁误点取消。
    btn_frame = runtime.capture()
    if runtime.find_text(("取消寻找", "取消追踪", "取消"), roi=MAP_TRACK_BTN_ROI, frame=btn_frame) is None:
        if (
            runtime.click_text(
                ("寻找友邻", "寻找设施", "寻找房屋", "寻找", "追踪"),
                roi=MAP_TRACK_BTN_ROI,
                post_delay=0.9,
                frame=btn_frame,
            )
            is None
        ):
            click_hud(runtime, MAP_TRACK_BTN_FALLBACK[0], MAP_TRACK_BTN_FALLBACK[1], post_delay=0.9)

    return close_map_safe(
        runtime,
        prefer_vk_m=prefer_vk_m_close,
        max_click_retries=2 if prefer_vk_m_close else 3,
        click_delay=0.32 if prefer_vk_m_close else 0.6,
        is_map_open_fn=open_chk,
        overlay_fn=overlay_fn,
    )


class MapViewSession:
    """满足 `MapSession` Protocol 的大地图上下文会话管理器。

    通过 `with session.open(runtime) as map_frame:` 打开并轮询等待 3D 地图动画落稳，
    无论业务块正常返回还是抛出异常，`finally` 中必定按 `prefer_vk_m` 路径安全退图。
    """

    def __init__(
        self,
        *,
        prefer_vk_m: bool = True,
        open_delay: float = 0.60,
        poll_retries: int = 4,
        poll_interval: float = 0.28,
        settle_delay: float = 0.20,
        retry_ocr_delay: float = 0.28,
        vk_m_delay: float = 0.38,
        click_delay: float = 0.32,
        max_click_retries: int = 2,
        is_map_open_fn: Callable[[Any, Any], bool] | None = None,
        overlay_fn: Callable[[Any], bool] | None = None,
    ) -> None:
        self.prefer_vk_m = bool(prefer_vk_m)
        self.open_delay = float(open_delay)
        self.poll_retries = int(poll_retries)
        self.poll_interval = float(poll_interval)
        self.settle_delay = float(settle_delay)
        self.retry_ocr_delay = float(retry_ocr_delay)
        self.vk_m_delay = float(vk_m_delay)
        self.click_delay = float(click_delay)
        self.max_click_retries = int(max_click_retries)
        self._is_map_open_fn = is_map_open_fn
        self._overlay_fn = overlay_fn
        self._runtime: Any | None = None
        self._need_close = False
        self.last_status: str = ""
        self.last_frame: Any | None = None

    def is_visible(self, frame: Any, *, runtime: Any | None = None) -> bool:
        """检查给定帧是否仍显示大地图（OCR 或底栏像素快检）。"""
        rt = self._runtime if runtime is None else runtime
        return is_map_visible(
            rt,
            frame,
            is_map_open_fn=self._is_map_open_fn,
            overlay_fn=self._overlay_fn,
        )

    @contextmanager
    def open(
        self,
        runtime: Any,
        *,
        pre_frame: Any | None = None,
        on_before_press_m: Callable[[Any], None] | None = None,
        retry_ocr_on_new_bar: bool = True,
    ) -> Generator[Any | None]:
        """打开大地图并 yield 稳定后的地图帧；未成功打开或未通过 OCR 复核时 yield `None`。"""
        open_chk = is_map_open if self._is_map_open_fn is None else self._is_map_open_fn

        self._runtime = runtime
        self._need_close = False
        self.last_status = ""
        self.last_frame = None
        pressed_m = False
        yielded = False
        open_errored = False
        last_seen_frame: Any | None = None
        try:
            initial = runtime.capture() if pre_frame is None else pre_frame
            map_frame = initial
            # 打开前若疑似已在地图界面，必须经 OCR 明确确认后才置 _need_close，避免极端主画面帧误按 M。
            if open_chk(runtime, initial):
                self._need_close = True
                self.last_status = "already_open"
                self.last_frame = map_frame
                yield map_frame
                return

            if on_before_press_m is not None:
                on_before_press_m(initial)

            # 3D 大地图拉远动画实测约 0.9s~1.2s，轮询结合底栏像素秒检防动画未完误判导致地图滞留。
            runtime.press_key(VK_M, post_delay=self.open_delay)
            pressed_m = True
            if runtime.stopped:
                self.last_status = "stopped"
                yield None
                return

            map_frame = runtime.capture()
            last_seen_frame = map_frame
            opened = self.is_visible(map_frame, runtime=runtime)
            for _ in range(self.poll_retries):
                if opened or runtime.stopped:
                    break
                runtime.sleep(self.poll_interval)
                if runtime.stopped:
                    self.last_status = "stopped"
                    yield None
                    return
                map_frame = runtime.capture()
                last_seen_frame = map_frame
                opened = self.is_visible(map_frame, runtime=runtime)

            if not opened:
                self.last_status = "open_failed"
                yield None
                return

            pre_has_bar = _is_overlay_safe(initial, self._overlay_fn) if retry_ocr_on_new_bar else False
            runtime.sleep(self.settle_delay)
            if not runtime.stopped:
                settled = _settle_center_roi(runtime, runtime.capture())
                last_seen_frame = settled
                if self.is_visible(settled, runtime=runtime):
                    map_frame = settled

            ocr_open = bool(open_chk(runtime, map_frame))
            if (
                retry_ocr_on_new_bar
                and not ocr_open
                and not runtime.stopped
                and not pre_has_bar
                and _is_overlay_safe(map_frame, self._overlay_fn)
            ):
                # 按 M 后新出现严格纯灰底栏但文字淡入稍慢时复查一次 OCR；
                # 仍未出字也置 _need_close 仅走 VK_M 尝试退图（OCR=False 时 close_map_safe 绝不点 1222,40）。
                runtime.sleep(self.retry_ocr_delay)
                if not runtime.stopped:
                    retry_f = runtime.capture()
                    last_seen_frame = retry_f
                    if self.is_visible(retry_f, runtime=runtime):
                        map_frame = retry_f
                    ocr_open = bool(open_chk(runtime, map_frame))
                if not ocr_open and _is_overlay_safe(map_frame, self._overlay_fn):
                    self._need_close = True
                    self.last_status = "ocr_unverified_bar"
                    yield None
                    return

            if not ocr_open:
                if (not retry_ocr_on_new_bar) and _is_overlay_safe(map_frame, self._overlay_fn):
                    self._need_close = True
                self.last_status = "ocr_unverified"
                yield None
                return

            self._need_close = True
            self.last_status = "open"
            self.last_frame = map_frame
            yielded = True
            yield map_frame
        except (TaskStopped, GameWindowClosed):
            raise
        except BaseException:
            # 仅在按过 VK_M 且尚未 yield 的开图阶段抛错时标记兜底复检，
            # 避免正常 open_failed / pre_has_bar 降级或已由 track_target 关图后异常误触发截帧/按 M。
            if (not yielded) and pressed_m and (not self._need_close):
                open_errored = True
            raise
        finally:
            need_close = self._need_close
            self._need_close = False
            try:
                if (not need_close) and open_errored and pressed_m and (not runtime.stopped):
                    try:
                        chk_f = runtime.capture()
                    except (TaskStopped, GameWindowClosed):
                        raise
                    except Exception:
                        chk_f = last_seen_frame
                    if _is_open_safe(runtime, chk_f, self._is_map_open_fn) or _is_overlay_safe(chk_f, self._overlay_fn):
                        need_close = True
                if need_close and not runtime.stopped:
                    try:
                        close_map_safe(
                            runtime,
                            prefer_vk_m=self.prefer_vk_m,
                            max_click_retries=self.max_click_retries,
                            vk_m_delay=self.vk_m_delay,
                            click_delay=self.click_delay,
                            is_map_open_fn=self._is_map_open_fn,
                            overlay_fn=self._overlay_fn,
                        )
                    except (TaskStopped, GameWindowClosed):
                        raise
                    except Exception:
                        pass
            finally:
                self._runtime = None

    def drag(
        self,
        dx: int,
        dy: int,
        *,
        duration_ms: int = 340,
        post_delay: float = 0.30,
        origin: tuple[int, int] = (640, 290),
    ) -> Any:
        """在当前已打开的地图会话内相对拖拽 `(dx, dy)` 并返回最新截帧。"""
        rt = self._runtime
        if rt is None or rt.stopped:
            return None
        swipe_fn = getattr(rt, "swipe", None)
        if not callable(swipe_fn):
            return None
        hs = horizontal_scale_of(rt)
        ox, oy = int(origin[0]), int(origin[1])
        if hs < 0.999:
            # 归一化帧内地图内容横向压缩 hs 倍：同样的参考像素位移需把 x 步长乘 hs。
            ox = int(round(640 + (ox - 640) * hs))
            dx = int(round(int(dx) * hs))
        swipe_fn(ox, oy, ox + int(dx), oy + int(dy), duration_ms=duration_ms, post_delay=post_delay)
        if rt.stopped:
            return None
        frame = rt.capture()
        self.last_frame = frame
        return frame

    def track_target(
        self,
        name: str,
        *,
        aliases: tuple[str, ...] = (),
        category: str = "友邻",
    ) -> bool:
        """在当前会话内启动目标追踪，并按实际关图结果同步 `_need_close` 防退出时误按 `VK_M` 重开。"""
        rt = self._runtime
        if rt is None or rt.stopped:
            return False
        names = dedupe_target_names(name, aliases)
        ok = start_map_tracking(
            rt,
            name,
            category=category,
            aliases=aliases,
            prefer_vk_m_close=self.prefer_vk_m,
            is_map_open_fn=self._is_map_open_fn,
            overlay_fn=self._overlay_fn,
        )
        if ok:
            self._need_close = False
        elif names and not rt.stopped:
            # 未命中目标时 start_map_tracking 已主动关图；退出前复核画面，已关闭则绝不重按 M。
            self._need_close = bool(self.is_visible(rt.capture(), runtime=rt))
        return ok
