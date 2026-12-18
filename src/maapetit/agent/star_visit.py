"""Open the multiplayer Star Code panel and submit exactly one requested visit."""
from __future__ import annotations

from collections.abc import Callable
from functools import lru_cache
import re
import sys
import unicodedata

import cv2
import numpy as np

from maapetit.agent.daily.runtime import Runtime, RESOURCE
from maapetit.agent.game_view import GameViewport, hud_point
from maapetit.agent.img_types import Frame
from maapetit.agent.mac.controller import MacController
from maapetit.agent.ort_ctypes import create_ort_session
from maapetit.agent.star_clipboard import ClipboardNotice
from maapetit.agent.task_control import active_session, task_time
from maapetit.agent.visit_status import has_visit_skip_prompt, star_visit_rejection, visit_status_text
from maapetit.agent.zh_text import normalize_zh_ocr

if sys.platform == "darwin":
    from maapetit.agent.mac.star_clipboard import MacTextClipboard as TextClipboard
else:
    from maapetit.agent.star_clipboard import TextClipboard

type Point = tuple[int, int]

_RETURN_HOME_ROI = (740, 43, 155, 57)


def _home_roi(rt: Runtime) -> tuple[int, int, int, int]:
    viewport = getattr(rt, "frame_viewport", None)
    if isinstance(viewport, GameViewport):
        return viewport.anchor_roi(_RETURN_HOME_ROI)
    return _RETURN_HOME_ROI


def normalize_code(value: object) -> str:
    if not isinstance(value, str):
        return ""
    code = unicodedata.normalize("NFKC", value).strip()
    if not re.fullmatch(r"[a-zA-Z0-9]{8}", code) or code.isdigit():
        return ""
    return code.upper()


@lru_cache(maxsize=4)
def _template(name: str) -> Frame:
    path = RESOURCE / "image/ui" / (name + ".png")
    return cv2.imdecode(np.fromfile(str(path), np.uint8), cv2.IMREAD_GRAYSCALE)


def match(gray: Frame, name: str, roi: tuple[int, int, int, int], *, invert: bool = False) -> Point | None:
    x, y, w, h = roi
    crop = gray[y:y+h, x:x+w]
    best, point = .76, None
    for sy in (1., .90):
        for sx in ((1., .76) if sy == 1. else (1.,)):
            pattern = cv2.resize(_template(name), None, fx=sx, fy=sy)
            ph, pw = pattern.shape
            if h < ph or w < pw:
                continue
            scores = cv2.matchTemplate(crop, pattern, cv2.TM_CCOEFF_NORMED)
            _, score, _, (dx, dy) = cv2.minMaxLoc(np.abs(scores) if invert else scores)
            if score > best:
                best, point = score, (x + dx + pw // 2, y + dy + ph // 2)
    return point


def panel(frame: Frame) -> tuple[Point, Point] | None:
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    paste = match(gray, "star_code_paste", (745, 277, 207, 125))
    visit = match(gray, "star_code_visit", (535, 427, 210, 115), invert=True)
    if paste and visit and abs(visit[0] - 656) < 14 and match(gray, "star_code_use", (424, 115, 227, 126)):
        return paste, (640, visit[1])
    return None


def _cell_ink(frame: Frame, paste: Point, visit: Point) -> list[Frame]:
    # Eight evenly spaced slots relative to the paste icon, with a wider centre gap.
    # Inspect ink, not text: never forward the entered code to framework OCR/logs.
    sx = (paste[0] - visit[0]) / 220
    sy = (visit[1] - paste[1]) / 148
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    cells: list[Frame] = []
    for dx in (-135, -98, -62, -25, 19, 55, 92, 128):
        x, y = visit[0] + round(dx * sx), paste[1]
        w, h = round(14 * sx), round(17 * sy)
        tile = gray[y-h:y+h, x-w:x+w]
        cells.append(cv2.resize(tile, (28, 34), interpolation=cv2.INTER_NEAREST))
    return cells


def _filled(tile: Frame) -> bool:
    # A blinking caret is a single thin upright stroke (3 x 23 at 720p).
    ink = (tile < 145).astype(np.uint8)
    _, _, w, h = cv2.boundingRect(ink)
    return bool(cv2.countNonZero(ink) > 12 and not (w <= 4 and h >= 18))


def filled_cells(frame: Frame, paste: Point, visit: Point) -> int:
    return sum(_filled(tile) for tile in _cell_ink(frame, paste, visit))


@lru_cache(maxsize=1)
def _local_ocr():
    folder = RESOURCE / "model/ocr"
    keys = [""] + (folder / "keys.txt").read_text(encoding="utf8").splitlines() + [" "]
    return create_ort_session(
        (folder / "rec.onnx").read_bytes(),
        intra_op_threads=2,
        model_id="ocr/rec",
    ), keys


def _matches_target(cells: list[Frame], code: str) -> bool:
    """Verify an unchanged row locally; no code, crop or OCR text goes to Maa."""
    glyphs = []
    for cell in cells:
        x, y, w, h = cv2.boundingRect((cell < 145).astype(np.uint8))
        if not w or not h:
            return False
        glyph = cv2.resize(cell[y:y+h, x:x+w], (w, 18))
        glyphs.append(cv2.copyMakeBorder(glyph, 0, 0, 1, 1, cv2.BORDER_CONSTANT, value=(205,)))
    try:
        model, keys = _local_ocr()
        if model is None:
            return False
        line = cv2.copyMakeBorder(np.hstack(glyphs), 5, 5, 0, 0, cv2.BORDER_CONSTANT, value=(205,))
        width = round(line.shape[1] * 48 / line.shape[0])
        image = cv2.resize(line, (width, 48))
        blob = np.zeros((1, 3, 48, max(width, 320)), np.float32)
        blob[0, :, :, :width] = image.astype(np.float32) / 127.5 - 1
        scores = model.run(blob)[0]
    except (OSError, RuntimeError, ValueError):
        return False
    if scores.ndim != 2 or scores.shape[1] != len(keys):
        return False
    # CTC: collapse consecutive equal classes, then remove blank tokens.
    last = 0
    chars: list[str] = []
    for row in scores:
        k = int(row.argmax())
        if k and k != last:
            if not float(row[k]) >= .85:
                return False
            chars.append(keys[k])
        last = k
    return normalize_code("".join(chars)) == code


def _paste_ready(frame: Frame, controls: tuple[Point, Point], previous: list[Frame], *, verify: str = "") -> bool:
    cells = _cell_ink(frame, *controls)
    if not all(_filled(tile) for tile in cells):
        return False
    # The button may already be enabled for an old code. Compare against the
    # disabled reference rather than requiring a change since the last click.
    paste, (x, y) = controls
    sx, sy = (paste[0] - x) / 220, (y - paste[1]) / 148
    left, right = x - round(32 * sx), x + round(64 * sx)
    dy = round(15 * sy)
    label = cv2.resize(frame[y-dy:y+dy, left:right], (96, 30))
    gray = cv2.cvtColor(label, cv2.COLOR_BGR2GRAY)
    if np.mean(cv2.absdiff(gray, _template("star_code_visit"))) <= 18:
        return False
    # Re-pasting the same code has no visual delta. Verify rather than trusting a missed click.
    return not all(_filled(tile) for tile in previous) or any(
        np.count_nonzero((old < 145) != (new < 145)) >= 32
        for old, new in zip(previous, cells, strict=True)
    ) or (bool(verify) and _matches_target(cells, verify))


def _no_deadline() -> bool:
    return False


def _multiplayer_entry(rt: Runtime, frame: Frame, gray: Frame) -> Point | None:
    icon = match(gray, "multiplayer_entry", (0, 0, 300, 155))
    if icon:
        return icon
    # A host's planet replaces the icon, but the button stays beside the phone.
    # Reuse _RETURN_HOME_ROI so layouts without an F1 event slot or 16:10 scaling still match.
    home = rt.find_text("回家", roi=_RETURN_HOME_ROI, anchor="hud", frame=frame, exact=True)
    if home and home.score >= .80:
        return hud_point(rt, 130, 40)
    # Esc alone is also present on menus. Require the phone's latency readout.
    hits = rt.ocr(roi=(0, 0, 300, 155), anchor="hud", frame=frame)
    labels = {"".join(hit.text.lower().split()) for hit in hits if hit.score >= .80}
    if "esc" in labels and any(re.fullmatch(r"\d+ms", label) for label in labels):
        return hud_point(rt, 130, 40)
    return None


def open_panel(rt: Runtime, *, expired: Callable[[], bool] = _no_deadline) -> Frame | None:
    # Glen Shop's multiplayer path, but never select My Star Code or change access.
    stage = 0
    escapes = 0
    for _ in range(13):
        if expired() or rt.stopped:
            return None
        frame = rt.capture()
        if panel(frame):
            return frame
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        tab = match(gray, "star_code_use", (424, 115, 227, 126), invert=True)
        if tab and stage < 3:
            if expired() or not rt.click(*tab):
                return None
            stage = 3
            continue
        if stage < 2:
            entry = rt.find_text(("星空码", "星旅码"), roi=(0, 400, 490, 320), frame=frame, exact=True)
            if entry and entry.score >= .80:
                if expired() or not rt.click_box(entry.box):
                    return None
                stage = 2
                continue
            if stage == 0:
                icon = _multiplayer_entry(rt, frame, gray)
                if icon:
                    if expired() or rt.stopped or not rt.click(*icon, hold_alt=True):
                        return None
                    stage = 1
                    continue
                # Recheck every layer after Esc. Never back out once navigation starts.
                if escapes < 3:
                    if expired() or rt.stopped or not rt.press_key("menu", post_delay=.65):
                        return None
                    escapes += 1
                    continue
        rt.sleep(.25)
    return None


def visit_by_star_code(runtime: Runtime, star_code: str, *, expired: Callable[[], bool] = _no_deadline) -> bool:
    """Submit a single visit from the world, multiplayer menu or code panel.

    True means the arrival animation was detected and skipped or the return
    HUD was observed twice. It does not guarantee the world has finished loading.
    TaskStopped propagates after clipboard and foreground state cleanup.
    """
    background = runtime.allow_background
    session = active_session()
    runtime.allow_background = False
    try:
        success = _submit_visit(runtime, star_code, expired=expired)
        if not success and isinstance(runtime.controller, MacController) and not runtime.stopped and not expired():
            _close_failed_panel(runtime, expired)
        return success
    finally:
        runtime.allow_background = background
        if session is not None:
            # A failed caller must not attach the private panel to diagnostics.
            session.evidence.release_frame()
            session.set_allow_background(background)


def _close_failed_panel(rt: Runtime, expired: Callable[[], bool]) -> None:
    """Only dismiss UI we can still identify. Esc can first blur a focused field."""
    for _ in range(3):
        if rt.stopped or expired():
            return
        frame = rt.capture()
        if panel(frame) is None:
            entry = rt.find_text(("星空码", "星旅码"), roi=(0, 400, 490, 320), frame=frame, exact=True)
            if entry and entry.score >= .80 and not rt.stopped and not expired():
                rt.press_key("Esc", post_delay=.45)
            return
        if rt.stopped or expired() or not rt.press_key("Esc", post_delay=.45):
            return


type Controls = tuple[Point, Point]


def _same_panel(found: Controls | None, initial: Controls) -> bool:
    # Both anchors must remain within four pixels of the original normalized frame.
    return found is not None and all(
        abs(a - b) <= 4 for point, reference in zip(found, initial, strict=True)
        for a, b in zip(point, reference, strict=True)
    )


def _type_empty_row(rt: Runtime, code: str, controls: Controls, expired: Callable[[], bool]) -> bool:
    """Focus the first slot and confirm each prefix before sending another key."""
    paste, visit = controls
    first_x = visit[0] - round(135 * (paste[0] - visit[0]) / 220)
    rt.log("星空码：输入框为空，优先使用键盘逐位输入。")
    if rt.stopped or expired() or not rt.click(first_x, paste[1], post_delay=.22):
        return False
    for index, char in enumerate(code):
        for _ in range(4):
            if rt.stopped or expired():
                return False
            frame = rt.capture()
            found = panel(frame)
            if found is None or not _same_panel(found, controls):
                rt.log("星空码：输入面板消失或位置变化，停止按键。")
                return False
            occupied = [_filled(tile) for tile in _cell_ink(frame, *found)]
            if occupied == [True] * index + [False] * (8 - index):
                break
            if any(occupied[index:]):
                rt.log("星空码：出现预期外的已填格，停止按键。")
                return False
            rt.sleep(.1)
        else:
            rt.log(f"星空码：键盘已发送 {index} 位，画面识别到 {sum(occupied)} 格。")
            return False
        if rt.stopped or expired() or not rt.press_key(ord(char), post_delay=.12):
            return False
    return True


def _mac_keyboard(rt: Runtime, code: str, buttons: Controls, previous: list[Frame],
                  expired: Callable[[], bool]) -> Controls | None:
    sent = _type_empty_row(rt, code, buttons, expired)
    if rt.stopped or expired():
        return None
    rt.sleep(.32)
    for _ in range(3):
        if rt.stopped or expired():
            return None
        frame = rt.capture()
        found = panel(frame)
        if found is None or not _same_panel(found, buttons):
            rt.log("星空码：未确认原面板，取消拜访。")
            return None
        count = filled_cells(frame, *found)
        if sent and count == 8 and _paste_ready(frame, found, previous):
            if _matches_target(_cell_ink(frame, *found), code):
                rt.log("星空码：键盘输入已核对，准备拜访。")
                return found
        rt.sleep(.15)
    rt.log(f"星空码：键盘输入未通过核对，已填 {count}/8 格。")
    return None


def _submit_visit(rt: Runtime, value: str, *, expired: Callable[[], bool]) -> bool:
    code = normalize_code(value)
    if not code:
        rt.log("请填写 8 位星空码（仅字母和数字，至少一个字母）。")
        return False
    frame = open_panel(rt, expired=expired)
    if expired() or rt.stopped:
        return False
    buttons = panel(frame) if frame is not None else None
    if buttons is None or frame is None:
        rt.log("未找到「使用星空码」，请打开该面板后重试。")
        return False
    paste, target = buttons
    # The game replaces the whole row when its paste button is clicked.
    previous = _cell_ink(frame, paste, target)
    native_mac = isinstance(rt.controller, MacController)
    if native_mac:
        count = sum(_filled(tile) for tile in previous)
        rt.log(f"星空码：已识别面板，已填 {count}/8 格。")
        if count == 0:
            typed = _mac_keyboard(rt, code, buttons, previous, expired)
            if rt.stopped or expired():
                return False
            if typed is not None:
                if not rt.click(*typed[1], post_delay=0.0):
                    return False
                return _wait_for_arrival(rt, expired=expired)
            # Never append to or replace an uncertain partial keyboard entry.
            retry = rt.capture()
            found = panel(retry)
            if found is None or not _same_panel(found, buttons) or filled_cells(retry, *found):
                rt.log("星空码：未确认空输入框，取消粘贴和拜访。")
                return False
        rt.log("星空码：尝试游戏内粘贴。")
    try:
        clipboard = TextClipboard()
        with clipboard.borrow(code):
            if native_mac:
                # Allow Wine to import the pasteboard before the in-game paste click.
                rt.sleep(.55)
                if expired() or rt.stopped:
                    return False
                check = rt.capture()
                found = panel(check)
                if found is None or not _same_panel(found, buttons) or filled_cells(check, *found) != count:
                    rt.log("星空码：粘贴前面板或输入内容发生变化。")
                    return False
                paste = found[0]
            if expired() or rt.stopped or not rt.click(*paste, post_delay=.32):
                return False
            for attempt in range(7):
                if expired() or rt.stopped:
                    return False
                current = rt.capture()
                controls = panel(current)
                if controls and _paste_ready(current, controls, previous, verify=code if attempt >= 3 else ""):
                    break
                rt.sleep(.16)
            else:
                if controls is None:
                    rt.log("星空码：粘贴后未识别到面板。")
                else:
                    rt.log(f"星空码：粘贴后已填 {filled_cells(current, *controls)}/8 格，未确认可拜访。")
                return False
            with clipboard.opened():
                # Ownership controls restoration, not whether the game pasted the
                # requested text. A format change can bump the sequence by itself.
                same_text = clipboard.snapshot(expected=code) == code
            if not same_text:
                rt.log("粘贴期间剪贴板文本已改变，已取消拜访。")
                return False
    except ClipboardNotice as notice:
        rt.log(f"星空码拜访：{notice}")
        return False
    except OSError:
        rt.log("星空码拜访：无法安全读写或恢复剪贴板，请检查剪贴板后重试。")
        return False
    if expired() or rt.stopped:
        return False
    final = rt.capture()
    latest = panel(final)
    if (controls is None or latest is None or not (_same_panel(latest, controls) if native_mac else latest == controls)
            or not _paste_ready(final, latest, previous, verify=code) or rt.stopped):
        rt.log("拜访面板已变化，未发起拜访。")
        return False
    if expired() or rt.stopped or not rt.click(*latest[1], post_delay=0.0):
        return False
    return _wait_for_arrival(rt, expired=expired)


def _wait_for_arrival(rt: Runtime, *, timeout: float = 90.0, expired: Callable[[], bool] = _no_deadline) -> bool:
    """Observe the one submitted request. Never resend or confirm unknown dialogs."""
    deadline = task_time.monotonic() + timeout
    pending = False
    home_frames = 0
    while not expired() and not rt.stopped:
        frame = rt.capture()
        # Mask the full code row (including scaled layouts) before invoking Maa OCR.
        # Toasts, the skip prompt and the return-home HUD are above this band.
        safe = frame.copy()
        safe[280:406, 365:930] = 0
        labels = [("".join(normalize_zh_ocr(hit.text).split()), hit) for hit in rt.ocr(frame=safe) if hit.score >= .65]
        if expired() or rt.stopped:
            return False
        text = visit_status_text(labels)
        reason = star_visit_rejection(text)
        if reason:
            rt.log(f"星空码拜访失败：{reason}，不重复请求。")
            return False
        if not pending and re.search(r"(?:访问|拜访)请求已(?:发出|发送)|已发送(?:访问|拜访)请求", text):
            pending = True
            rt.log("星空码拜访：请求已发出，等待对方回应。")
        if panel(frame) is None:
            if has_visit_skip_prompt(labels):
                if not rt.press_key("Esc", post_delay=.65) or rt.stopped:
                    return False
                rt.log("星空码拜访：已识别到达动画并跳过。")
                return True
            # Some visits may go straight to the destination without a visible cutscene.
            hx, hy, hw, hh = _home_roi(rt)
            home = any(label == "回家" and hx <= hit.center[0] < hx + hw and hy <= hit.center[1] < hy + hh
                       for label, hit in labels)
            home_frames = home_frames + 1 if home else 0
            if home_frames >= 2:
                rt.log("星空码拜访：已连续识别到回家入口。")
                return True
        else:
            home_frames = 0
        remaining = deadline - task_time.monotonic()
        if remaining <= 0:
            rt.log("星空码拜访：等待结果超时，未确认到达。请检查游戏提示，不重复请求。")
            return False
        rt.sleep(min(.30, remaining))
    return False
