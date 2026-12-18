"""Borrow the Win32 clipboard for one in-game paste; never replace non-text data."""
from __future__ import annotations

import ctypes as ct
from ctypes import wintypes as wt
from contextlib import contextmanager
from collections.abc import Generator
import sys
import time

_OPEN_RETRIES = 5
_OPEN_RETRY_DELAY = 0.03
_COPY_HINT = "聚合站用户可先复制目标星空码，再点「一键前往」。"
_HISTORY_EXCLUSION_FORMATS = (
    "CanIncludeInClipboardHistory",
    "CanUploadToCloudClipboard",
)


class ClipboardNotice(OSError):
    """A fixed, user-facing message. Never include clipboard contents."""


def _check_formats(formats: set[int], ignore_formats: frozenset[int] = frozenset()) -> None:
    # CF_HDROP takes priority over file preview bitmaps. CF_BITMAP, CF_DIB
    # and CF_DIBV5 are the standard Windows screenshot formats.
    if 15 in formats:
        raise ClipboardNotice("剪贴板中有文件。请先完成文件粘贴，再复制一段纯文本后重试。" + _COPY_HINT)
    if formats & {2, 8, 17}:
        raise ClipboardNotice("剪贴板中有图片。请先保存图片，再复制一段纯文本后重试。" + _COPY_HINT)
    remaining = formats - ignore_formats
    if remaining and (13 not in remaining or not remaining <= {1, 7, 13, 16}):
        raise ClipboardNotice("剪贴板含非纯文本内容。请先保存所需内容，再复制一段纯文本后重试。" + _COPY_HINT)


class TextClipboard:
    """Adapted from Glen Shop's clipboard guard. The window owns EmptyClipboard."""

    _history_formats: tuple[int, ...] = ()

    def __init__(self) -> None:
        if sys.platform != "win32":
            raise OSError("Windows only")
        u = self.user = ct.WinDLL("user32", use_last_error=True)
        k = self.kernel = ct.WinDLL("kernel32", use_last_error=True)
        u.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD, ct.c_int, ct.c_int,
                                      ct.c_int, ct.c_int, wt.HWND, wt.HMENU, wt.HINSTANCE, ct.c_void_p]
        u.CreateWindowExW.restype = wt.HWND
        u.DestroyWindow.argtypes = [wt.HWND]
        u.OpenClipboard.argtypes = [wt.HWND]
        u.GetClipboardSequenceNumber.restype = wt.DWORD
        u.GetClipboardOwner.restype = wt.HWND
        u.EnumClipboardFormats.argtypes = [wt.UINT]
        u.EnumClipboardFormats.restype = wt.UINT
        u.GetClipboardData.argtypes = [wt.UINT]
        u.GetClipboardData.restype = wt.HANDLE
        u.SetClipboardData.argtypes = [wt.UINT, wt.HANDLE]
        u.SetClipboardData.restype = wt.HANDLE
        u.RegisterClipboardFormatW.argtypes = [wt.LPCWSTR]
        u.RegisterClipboardFormatW.restype = wt.UINT
        k.GlobalAlloc.argtypes = [wt.UINT, ct.c_size_t]
        k.GlobalAlloc.restype = wt.HGLOBAL
        k.GlobalLock.argtypes = [wt.HGLOBAL]
        k.GlobalLock.restype = ct.c_void_p
        k.GlobalUnlock.argtypes = [wt.HGLOBAL]
        k.GlobalFree.argtypes = [wt.HGLOBAL]
        k.GlobalSize.argtypes = [wt.HGLOBAL]
        k.GlobalSize.restype = ct.c_size_t
        self.window = u.CreateWindowExW(0, "STATIC", "", 0, 0, 0, 0, 0, wt.HWND(-3), None, None, None)
        if not self.window:
            raise OSError("Clipboard owner unavailable")
        self._history_formats = tuple(
            fmt for name in _HISTORY_EXCLUSION_FORMATS
            if (fmt := int(u.RegisterClipboardFormatW(name)))
        )

    @contextmanager
    def opened(self) -> Generator[None]:
        for attempt in range(_OPEN_RETRIES):
            if self.user.OpenClipboard(self.window):
                break
            if attempt + 1 < _OPEN_RETRIES:
                time.sleep(_OPEN_RETRY_DELAY)
        else:
            raise ClipboardNotice("剪贴板正被占用，请稍后重试。")
        try:
            yield
        finally:
            self.user.CloseClipboard()

    def snapshot(
        self,
        *,
        expected: str | None = None,
        ignore_formats: frozenset[int] = frozenset(),
    ) -> str | None:
        formats: set[int] = set()
        fmt = 0
        while True:
            ct.set_last_error(0)
            fmt = int(self.user.EnumClipboardFormats(fmt))
            if not fmt:
                if ct.get_last_error():
                    raise OSError("Clipboard enumeration failed")
                break
            formats.add(fmt)
        if not formats:
            return None
        # Rich-text clipboard formats must not be overwritten. If the plain
        # representation already matches, pasting it requires no modification.
        if expected is None or 13 not in formats or formats & {2, 8, 15, 17}:
            _check_formats(formats, ignore_formats)
        handle = self.user.GetClipboardData(13)
        size = int(self.kernel.GlobalSize(handle))
        if not 2 <= size <= 1024 * 1024 or size % 2:
            raise OSError("Cannot safely back up clipboard")
        ptr = self.kernel.GlobalLock(handle)
        if not ptr:
            raise OSError("Clipboard read failed")
        try:
            text = ct.wstring_at(ptr, size // 2).split("\0", 1)[0]
        finally:
            self.kernel.GlobalUnlock(handle)
        if text != expected:
            _check_formats(formats, ignore_formats)
        return text

    def _exclude_from_history(self) -> None:
        # Mark the temporary star code so Windows Clipboard History / Cloud Sync skip it.
        zero = b"\x00\x00\x00\x00"
        for fmt in self._history_formats:
            handle = self.kernel.GlobalAlloc(2, len(zero))
            if not handle:
                continue
            try:
                ptr = self.kernel.GlobalLock(handle)
                if not ptr:
                    self.kernel.GlobalFree(handle)
                    continue
                ct.memmove(ptr, zero, len(zero))
                self.kernel.GlobalUnlock(handle)
                if not self.user.SetClipboardData(fmt, handle):
                    self.kernel.GlobalFree(handle)
            except BaseException:
                self.kernel.GlobalFree(handle)
                raise

    def replace(self, text: str | None) -> None:
        if text is None:
            if not self.user.EmptyClipboard():
                raise OSError("Clipboard clear failed")
            return
        data = (text + "\0").encode("utf-16-le")
        handle = self.kernel.GlobalAlloc(2, len(data))
        if not handle:
            raise OSError("Allocation failed")
        try:
            ptr = self.kernel.GlobalLock(handle)
            if not ptr:
                raise OSError("Clipboard buffer unavailable")
            ct.memmove(ptr, data, len(data))
            self.kernel.GlobalUnlock(handle)
            if not self.user.EmptyClipboard() or not self.user.SetClipboardData(13, handle):
                raise OSError("Clipboard write failed")
        except BaseException:
            self.kernel.GlobalFree(handle)
            raise

    def owned(self, sequence: int, text: str) -> bool:
        if int(self.user.GetClipboardSequenceNumber()) != sequence:
            return False
        if self._history_formats:
            return self.snapshot(ignore_formats=frozenset(self._history_formats)) == text
        return self.snapshot() == text

    @contextmanager
    def borrow(self, text: str) -> Generator[int]:
        try:
            with self.opened():
                previous = self.snapshot(expected=text)
                if previous != text:
                    try:
                        self.replace(text)
                        self._exclude_from_history()
                    except OSError:
                        if previous is not None and not self.user.CountClipboardFormats():
                            self.replace(previous)
                        raise
            if previous == text:
                # Read-only borrowing: no redundant write, sequence change or restoration.
                yield int(self.user.GetClipboardSequenceNumber())
                return
            # Windows may finalize synthesized formats on CloseClipboard. Sample
            # afterwards, and verify the owner under lock before restoring text.
            sequence = int(self.user.GetClipboardSequenceNumber())
            active_exc: BaseException | None = None
            try:
                yield sequence
            except BaseException as exc:
                active_exc = exc
                raise
            finally:
                # A concurrent copy takes precedence, including on cancellation.
                # Never let a transient restore error mask TaskStopped or another error.
                try:
                    with self.opened():
                        if self.user.GetClipboardOwner() == self.window and self.owned(sequence, text):
                            self.replace(previous)
                except OSError:
                    if active_exc is None:
                        raise
        finally:
            self.user.DestroyWindow(self.window)
