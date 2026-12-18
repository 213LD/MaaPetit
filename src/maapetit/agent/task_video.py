"""Local Windows preview and bounded instant replay of the task controller cache."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, suppress
import ctypes as ct
from ctypes import wintypes as wt
from datetime import datetime
from enum import Enum, auto
from functools import cache
from itertools import chain
import json
import locale
import os
from pathlib import Path
from queue import Empty, Full, Queue
import sqlite3
import sys
from threading import Lock
from typing import BinaryIO

import cv2
import numpy as np

from maapetit.agent import video_annotations
from maapetit.agent.diagnostics import diagnostic_image
from maapetit.agent.game_keys import key_label
from maapetit.agent.game_view import parse_game_frame
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation.models import NavigationError
from maapetit.agent.video_caption import CaptionPin, api, canvas
from maapetit.paths import app_root

FPS = 6
SIZE = (960, 540)
ICON_PATH = app_root() / "resource" / "task-video.ico"
_EVENT_LOCK = Lock()


class Waiting(Enum):
    IDLE = auto()
    FIRST_FRAME = auto()


type PreviewEvent = tuple[int | None, Frame | Waiting | None] | None


def _notify(event: str) -> None:
    # The export and window threads share one line-oriented pipe.
    with _EVENT_LOCK:
        print(event, flush=True)


def render(frame, step, elapsed, marks):
    # Normalize first so the UID mask also covers letterboxed and pillarboxed frames.
    viewport, raw = parse_game_frame(frame)
    image, _ = diagnostic_image(viewport.normalize(raw))
    for x, y, w, h in marks.get("boxes", []):
        cv2.rectangle(image, (x, y), (x + w, y + h), (0, 165, 255), 3)
    path = marks.get("path", [])
    for start, end in zip(path, path[1:]):
        cv2.arrowedLine(image, start, end, (255, 230, 10), 3, cv2.LINE_AA, tipLength=0.2)
    for point in marks.get("click", []):
        cv2.circle(image, point, 16, (80, 240, 255), 3, cv2.LINE_AA)
        cv2.drawMarker(image, point, (80, 240, 255))
    cv2.rectangle(image, (0, 682), (1279, 719), (31, 22, 10), -1)
    label = f"PREVIEW     Task {step}     {int(elapsed // 60):02}:{int(elapsed % 60):02}"
    cv2.putText(image, label, (18, 709), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (255, 255, 255), 2, cv2.LINE_AA)
    if keys := marks.get("keys"):
        held = "Held  " + " + ".join(key_label("mouse" if kind else "key", code) for kind, code in keys)
        (width, _), _ = cv2.getTextSize(held, cv2.FONT_HERSHEY_SIMPLEX, 0.8, 2)
        cv2.putText(image, held, (1262 - width, 709), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (80, 240, 255), 2, cv2.LINE_AA)
    return image


def new_buffer() -> sqlite3.Connection:
    # An unnamed SQLite database spills to a temporary file and reuses deleted
    # pages. No unbounded RAM queue and no persistent raw capture after exit.
    # The reader hands a sealed buffer to the exporter and never touches it again.
    db = sqlite3.connect("", isolation_level=None, check_same_thread=False)
    db.execute("PRAGMA journal_mode=OFF")
    db.execute("CREATE TABLE frames (tick INTEGER PRIMARY KEY, meta TEXT, image BLOB)")
    return db


def append(db, image, tick, minutes, meta):
    ok, data = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 83])
    if not ok:
        return
    window = max(1, min(30, minutes)) * 60 * FPS
    db.execute("DELETE FROM frames WHERE tick <= ?", (tick - window,))
    db.execute("INSERT OR REPLACE INTO frames VALUES (?, ?, ?)", (tick, json.dumps(meta), data.tobytes()))


def export(db: sqlite3.Connection, folder: Path) -> None:
    rows = db.execute("SELECT tick, meta, image FROM frames ORDER BY tick")
    first = rows.fetchone()
    if first is None:
        return
    name = datetime.now().strftime("task-%Y%m%d-%H%M%S-%f")
    temp = folder / (name + ".partial.mp4")
    notes = temp.with_suffix(".jsonl")
    writer = cv2.VideoWriter(str(temp), cv2.VideoWriter.fourcc(*"mp4v"), FPS, SIZE)
    try:
        with ExitStack() as stack:
            stack.callback(writer.release)
            log = stack.enter_context(notes.open("x", encoding="utf-8"))
            if not writer.isOpened():
                raise OSError("Unable to create the task video")
            previous = None
            cursor = 0
            for tick, meta, jpeg in chain((first,), rows):
                index = tick - first[0]
                # Hold the previous picture across missed samples, keeping log
                # offsets and playback time aligned even if the cache was busy.
                while cursor < index and previous is not None:
                    writer.write(previous)
                    cursor += 1
                previous = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
                writer.write(previous)
                cursor += 1
                print(json.dumps({"frame": index, **json.loads(meta)}), file=log)
        check = cv2.VideoCapture(str(temp))
        try:
            if not check.read()[0]:
                raise OSError("The task video could not be decoded")
        finally:
            check.release()
        # Only final .mp4 names are discoverable by the retention/cleanup UI.
        notes.rename(folder / (name + ".jsonl"))
        temp.rename(folder / (name + ".mp4"))
    finally:
        temp.unlink(missing_ok=True)
        notes.unlink(missing_ok=True)


@cache
def _user32():
    user = ct.WinDLL("user32")
    user.SetThreadDpiAwarenessContext.argtypes = (wt.HANDLE,)
    user.SetThreadDpiAwarenessContext.restype = wt.HANDLE
    user.SetWindowPos.argtypes = (wt.HWND, wt.HWND, ct.c_int, ct.c_int, ct.c_int, ct.c_int, wt.UINT)
    user.SetWindowPos.restype = wt.BOOL
    user.GetForegroundWindow.argtypes = ()
    user.GetForegroundWindow.restype = wt.HWND
    user.SetForegroundWindow.argtypes = (wt.HWND,)
    user.SetForegroundWindow.restype = wt.BOOL
    user.FindWindowW.argtypes = (wt.LPCWSTR, wt.LPCWSTR)
    user.FindWindowW.restype = wt.HWND
    user.GetSystemMetrics.argtypes = (ct.c_int,)
    user.GetSystemMetrics.restype = ct.c_int
    user.GetDpiForWindow.argtypes = (wt.HWND,)
    user.GetDpiForWindow.restype = wt.UINT
    user.GetSystemMetricsForDpi.argtypes = (ct.c_int, wt.UINT)
    user.GetSystemMetricsForDpi.restype = ct.c_int
    user.LoadImageW.restype = wt.HANDLE
    user.LoadImageW.argtypes = (wt.HINSTANCE, wt.LPCWSTR, wt.UINT, ct.c_int, ct.c_int, wt.UINT)
    user.SendMessageW.argtypes = (wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
    user.SendMessageW.restype = ct.c_ssize_t
    user.DestroyIcon.argtypes = (wt.HICON,)
    user.DestroyIcon.restype = wt.BOOL
    return user


def _set_preview_icons(hwnd: int) -> list[int]:
    """Set the caption and taskbar icons on the top-level HighGUI window."""
    if not hwnd or not ICON_PATH.is_file():
        return []
    user = _user32()
    dpi = user.GetDpiForWindow(hwnd) or 96
    icons: list[int] = []
    # Use the native small/large icon sizes at the window's current DPI.
    for kind, metric in ((0, 49), (1, 11)):  # ICON_SMALL/SM_CXSMICON, ICON_BIG/SM_CXICON
        size = user.GetSystemMetricsForDpi(metric, dpi)
        icon = user.LoadImageW(None, str(ICON_PATH), 1, size, size, 0x10)  # IMAGE_ICON, LR_LOADFROMFILE
        if icon:
            user.SendMessageW(hwnd, 0x0080, kind, icon)  # WM_SETICON
            icons.append(icon)
    return icons


def _empty_label(state: Waiting) -> tuple[str, str]:
    language = os.getenv("MAAPETIT_VIDEO_LANGUAGE", "system")
    if language == "system" and sys.platform == "win32":
        user_language = ct.WinDLL("kernel32").GetUserDefaultUILanguage
        user_language.argtypes, user_language.restype = (), wt.WORD
        language = locale.windows_locale.get(user_language(), "en")
    language = language.replace("_", "-").lower()
    idle = state is Waiting.IDLE
    if language.startswith("zh"):
        if language in ("zh-tw", "zh-hk", "zh-mo", "zh-hant"):
            return ("目前任務尚未開始" if idle else "等待任務畫面"), "Microsoft JhengHei UI"
        return ("当前任务未开始" if idle else "等待任务画面"), "Microsoft YaHei UI"
    return {
        "ja": ("タスクはまだ開始されていません" if idle else "映像を待っています", "Yu Gothic UI"),
        "ko": ("아직 작업이 시작되지 않았습니다" if idle else "화면을 기다리는 중", "Malgun Gothic"),
        "vi": ("Tác vụ chưa bắt đầu" if idle else "Đang chờ hình ảnh", "Segoe UI"),
    }.get(language.split("-")[0], ("Task not started" if idle else "Waiting for video", "Segoe UI"))


def _draw_message(image: Frame, state: Waiting) -> None:
    # OpenCV's built-in fonts lack CJK glyphs. Use the system UI font without
    # adding a runtime image/font dependency to the portable distribution.
    gdi = ct.WinDLL("gdi32")
    select = api(gdi, "SelectObject", wt.HANDLE, wt.HDC, wt.HANDLE)
    delete = api(gdi, "DeleteObject", wt.BOOL, wt.HANDLE)
    text, family = _empty_label(state)
    height, width = image.shape[:2]
    scale = min(width / SIZE[0], height / SIZE[1])
    with canvas(width, height) as (dc, surface), ExitStack() as stack:
        font = api(gdi, "CreateFontW", wt.HFONT, *([ct.c_int] * 5), *([wt.DWORD] * 8), wt.LPCWSTR)(
            -max(10, round(30 * scale)), 0, 0, 0, 500, 0, 0, 0, 1, 0, 0, 4, 0, family)
        if not font:
            raise OSError("CreateFontW")
        stack.callback(delete, font)
        stack.callback(select, dc, select(dc, font))
        surface[:, :, :3] = image
        api(gdi, "SetBkMode", ct.c_int, wt.HDC, ct.c_int)(dc, 1)
        api(gdi, "SetTextColor", wt.COLORREF, wt.HDC, wt.COLORREF)(dc, 0xF7E7DB)
        rect = wt.RECT(0, round(height / 2 + 16 * scale), width, round(height / 2 + 72 * scale))
        draw = api(_user32(), "DrawTextW", ct.c_int, wt.HDC, wt.LPCWSTR, ct.c_int, ct.POINTER(wt.RECT), wt.UINT)
        if not draw(dc, text, -1, ct.byref(rect), 0x25):  # centered, single line
            raise OSError("DrawTextW")
        api(gdi, "GdiFlush", wt.BOOL)()
        image[:] = surface[:, :, :3]


def _waiting_surface(width: int, height: int, state: Waiting) -> Frame:
    image = np.full((height, width, 3), (40, 29, 18), np.uint8)
    scale = min(width / SIZE[0], height / SIZE[1])
    x, y = width // 2, height // 2 - round(48 * scale)
    cv2.circle(image, (x, y), round(52 * scale), (69, 47, 28), -1, cv2.LINE_AA)
    ink = (255, 194, 124)
    a, b = round(26 * scale), round(18 * scale)
    cv2.rectangle(image, (x-a, y-b), (x+a, y+b), ink, max(1, round(3 * scale)), cv2.LINE_AA)
    play = np.array([[-6, -10], [-6, 10], [10, 0]]) * scale + (x, y)
    cv2.fillConvexPoly(image, np.rint(play).astype(np.int32), ink, cv2.LINE_AA)
    if sys.platform == "win32":
        try:
            _draw_message(image, state)
            return image
        except OSError:
            pass
    label = "Task not started" if state is Waiting.IDLE else "Waiting for video"
    stroke = max(1, round(2 * scale))
    (length, _), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, scale, stroke)
    cv2.putText(image, label, (x - length // 2, height // 2 + round(54 * scale)),
                cv2.FONT_HERSHEY_SIMPLEX, scale, (247, 231, 219), stroke, cv2.LINE_AA)
    return image


def _initial_size(dpi: int) -> tuple[int, int]:
    return (560 * dpi + 48) // 96, (315 * dpi + 48) // 96


def _preview_surface(image: Frame | Waiting, width: int, height: int) -> Frame:
    """Compose the image in physical client pixels."""
    if isinstance(image, Waiting):
        return _waiting_surface(width, height, image)
    h, w = image.shape[:2]
    scale = min(width / w, height / h)
    rw, rh = max(1, round(w * scale)), max(1, round(h * scale))
    interpolation = cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR
    resized = cv2.resize(image, (rw, rh), interpolation=interpolation)
    top, left = (height - rh) // 2, (width - rw) // 2
    display = resized if (rw, rh) == (width, height) else cv2.copyMakeBorder(
        resized, top, height-rh-top, left, width-rw-left, cv2.BORDER_CONSTANT)
    return display


class Preview:
    def __init__(self):
        self.title = f"MaaPetit Preview ({os.getpid()})"
        self.visible = False
        self.dismissed = False
        self.icons: list[int] = []
        self.hwnd = 0
        self.caption: CaptionPin | None = None
        self.image: Frame | Waiting | None = None
        self.geometry = (0, 0, 96)
        self.redraw = False

    def _paint(self):
        if not self.hwnd or self.image is None:
            return
        _, _, width, height = cv2.getWindowImageRect(self.title)
        if not (1 <= width <= 8192 and 1 <= height <= 8192):
            return
        dpi = _user32().GetDpiForWindow(self.hwnd) or 96
        old_width, old_height, old_dpi = self.geometry
        if old_width and old_dpi != dpi:
            if (old_width, old_height) == (width, height):
                cv2.resizeWindow(self.title, round(width * dpi / old_dpi), round(height * dpi / old_dpi))
                _, _, width, height = cv2.getWindowImageRect(self.title)
            previous, self.icons = self.icons, _set_preview_icons(self.hwnd)
            for icon in previous:
                _user32().DestroyIcon(icon)
        if not self.redraw and self.geometry == (width, height, dpi):
            return
        self.geometry = width, height, dpi
        surface = _preview_surface(self.image, width, height)
        cv2.imshow(self.title, surface)
        self.redraw = False

    def close(self):
        if self.visible:
            with suppress(cv2.error):
                cv2.destroyWindow(self.title)
            self.visible = False
        for icon in self.icons:
            _user32().DestroyIcon(icon)
        self.icons.clear()
        self.hwnd = 0
        self.caption = None
        self.image = None
        self.geometry = (0, 0, 96)

    def pump(self):
        try:
            cv2.waitKey(1)
            if cv2.getWindowProperty(self.title, cv2.WND_PROP_VISIBLE) >= 1:
                self._paint()
                return
        except cv2.error:
            pass  # The native window may have been destroyed during waitKey.
        self.close()
        self.dismissed = True

    def show(self, image):
        if self.dismissed:
            return
        try:
            if not self.visible:
                user = _user32()
                # HighGUI uses the calling thread for its native frame and image child.
                user.SetThreadDpiAwarenessContext(-4)  # PER_MONITOR_AWARE_V2
                before = user.GetForegroundWindow()
                cv2.namedWindow(self.title, cv2.WINDOW_NORMAL)
                self.visible = True
                hwnd = user.FindWindowW(None, self.title)
                if not hwnd:
                    raise OSError("Preview window unavailable")
                self.hwnd = hwnd
                dpi = user.GetDpiForWindow(hwnd) or 96
                width, height = _initial_size(dpi)
                cv2.resizeWindow(self.title, width, height)
                cv2.moveWindow(self.title, max(0, user.GetSystemMetrics(0) - width - round(32*dpi/96)), round(24*dpi/96))
                self.caption = CaptionPin(user, hwnd)
                if before and user.GetForegroundWindow() == hwnd:
                    user.SetForegroundWindow(before)
                self.icons = _set_preview_icons(hwnd)
            self.image = image
            self.redraw = True
            self._paint()
        except (OSError, cv2.error):
            self.close()
            self.dismissed = True


def _save(db: sqlite3.Connection, folder: Path, clips: int) -> None:
    with closing(db):
        export(db, folder)
    _notify(f"recording-saved:{clips}")


def _read(stream: BinaryIO, folder: Path, frames: Queue[PreviewEvent], pool: ThreadPoolExecutor) -> None:
    """Read complete packets off the UI thread. Only preview frames may be dropped."""
    db = None
    saving = None
    clips = 5
    last_preview = None
    last_was_frame = False
    waiting = Waiting.IDLE
    try:
        while header := stream.readline(1024):
            data = json.loads(header)
            settings = data["settings"]
            clips = settings["clips"]
            if not settings["record"] and db is not None:
                # Bound outstanding exports to one while leaving the window intact.
                if saving is not None:
                    saving.result()
                saving = pool.submit(_save, db, folder, clips)
                db = None
            if not settings["preview"] and last_preview is not None:
                frames.put((None, None))
                last_preview = None
                last_was_frame = False
            if "channel" in data:
                video_annotations.select_channel(data["channel"])
                waiting = Waiting.IDLE if data["channel"] is None else Waiting.FIRST_FRAME
            if "width" not in data:
                generation = data.get("previewId", 0)
                if settings["preview"] and ("channel" in data or generation != last_preview):
                    frames.put((generation, waiting))
                    last_preview = generation
                    last_was_frame = False
                continue  # A waiting image is never passed to the recorder.
            width, height = data["width"], data["height"]
            if not (0 < width <= 8192 and 0 < height <= 8192):
                raise ValueError("Invalid frame dimensions")
            pixels = stream.read(width * height * 3)
            if len(pixels) != width * height * 3:
                break
            frame = np.frombuffer(pixels, np.uint8).reshape(height, width, 3)
            elapsed, step = data["elapsed"], data["step"]
            marks = video_annotations.snapshot()
            try:
                image = render(frame, step, elapsed, marks)
            except NavigationError:
                continue
            if settings["preview"]:
                preview_id = data.get("previewId", 0)
                item = (preview_id, image)
                # With one producer and one slot, only consecutive images from
                # the same preview can safely replace each other.
                if not last_was_frame or preview_id != last_preview:
                    frames.put(item)
                    last_preview = preview_id
                    last_was_frame = True
                else:
                    try:
                        frames.put_nowait(item)
                    except Full:
                        with suppress(Empty):
                            frames.get_nowait()
                        frames.put_nowait(item)
            if settings["record"]:
                if db is None:
                    db = new_buffer()
                meta = {"elapsed": round(elapsed, 3), "step": step, "marks": marks}
                recording = cv2.resize(image, SIZE, interpolation=cv2.INTER_AREA)
                append(db, recording, int(elapsed * FPS), settings["minutes"], meta)
    finally:
        frames.put(None)
        if saving is not None:
            saving.result()
        if db is not None:
            _save(db, folder, clips)


def run(stream: BinaryIO, folder: Path) -> None:
    preview = Preview()
    preview_id = None
    frames: Queue[PreviewEvent] = Queue(maxsize=1)
    with ThreadPoolExecutor(max_workers=2, thread_name_prefix="task-video") as pool:
        reader = pool.submit(_read, stream, folder, frames, pool)
        try:
            while True:
                if preview.visible:
                    preview.pump()
                    if preview.dismissed:
                        _notify(f"preview-closed:{preview_id}")
                try:
                    item = frames.get(timeout=0.02 if preview.visible else None)
                except Empty:
                    continue
                if item is None:
                    break
                generation, image = item
                if generation is None:
                    preview.close()
                if generation != preview_id:
                    preview_id = generation
                    preview.dismissed = False
                if image is not None and not preview.dismissed:
                    preview.show(image)
                    if preview.dismissed:
                        _notify(f"preview-closed:{preview_id}")
        finally:
            preview.close()
        reader.result()


if __name__ == "__main__":
    cv2.setNumThreads(1)
    run(sys.stdin.buffer, app_root() / "recordings" / "task-video")
