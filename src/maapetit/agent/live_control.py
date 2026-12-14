"""Live in-game character & M-map control engine for MaaPetit MCP / Agent tools.

Provides a persistent, self-healing Win32Controller + PaddleOCR runtime that can:
- Inspect live game screen, OCR text, map open state, and cached island metadata;
- Control character 3D movement (8-way WASD, sprint, jump, meter-based distance),
  camera rotation (degree/pixel yaw, pitch-to-top-down), semantic GameKeys, and
  1280x720 normalized clicks/swipes;
- Open, close, zoom, WASD-pan, drag, and closed-loop locate the player on the M-map,
  or drive full 2.5D A* navigation to any island map coordinate.
"""
from __future__ import annotations

import base64
from collections import deque
import json
import math
import os
from pathlib import Path
import re
import threading
import time
from typing import Any, Iterable, Sequence

from maapetit.paths import app_root

_DLL_HANDLES: list[Any] = []
_WINDOW_NAMES = ("星布谷地", "Petit Planet", "PetitPlanet")
_WINDOW_CLASSES = ("UnityWndClass", "UnrealWindow")
_DIR_AXES: dict[str, tuple[float, float]] = {
    "forward": (1.0, 0.0), "w": (1.0, 0.0), "up": (1.0, 0.0),
    "backward": (-1.0, 0.0), "back": (-1.0, 0.0), "s": (-1.0, 0.0), "down": (-1.0, 0.0),
    "left": (0.0, -1.0), "a": (0.0, -1.0),
    "right": (0.0, 1.0), "d": (0.0, 1.0),
    "forward_left": (1.0, -1.0), "wa": (1.0, -1.0),
    "forward_right": (1.0, 1.0), "wd": (1.0, 1.0),
    "backward_left": (-1.0, -1.0), "sa": (-1.0, -1.0),
    "backward_right": (-1.0, 1.0), "sd": (-1.0, 1.0),
}
_MAP_DIR_ALIASES: dict[str, str] = {
    "north": "north", "up": "north", "w": "north", "上": "north", "北": "north",
    "south": "south", "down": "south", "s": "south", "下": "south", "南": "south",
    "west": "west", "left": "west", "a": "west", "左": "west", "西": "west",
    "east": "east", "right": "east", "d": "east", "右": "east", "东": "east",
}


def ensure_maafw_env(root: Path | None = None) -> Path | None:
    """Locate `<app_root>/maafw` and register `MAAFW_BINARY_PATH` + Windows DLL search path."""
    base = (root or app_root()).resolve()
    candidates = [
        Path(os.environ["MAAFW_BINARY_PATH"]) if os.environ.get("MAAFW_BINARY_PATH") else None,
        base / "maafw",
        Path.cwd().resolve() / "maafw",
        Path(r"E:\MaaPetit\textapp\maafw"),
    ]
    for cand in candidates:
        if cand is not None and cand.is_dir() and (
            (cand / "MaaFramework.dll").is_file() or (cand / "libMaaFramework.so").is_file()
        ):
            resolved = cand.resolve()
            os.environ["MAAFW_BINARY_PATH"] = str(resolved)
            path_entries = os.environ.get("PATH", "").split(os.pathsep)
            if str(resolved) not in path_entries:
                os.environ["PATH"] = str(resolved) + os.pathsep + os.environ.get("PATH", "")
            if os.name == "nt" and hasattr(os, "add_dll_directory"):
                try:
                    _DLL_HANDLES.append(os.add_dll_directory(str(resolved)))
                except OSError:
                    pass
            return resolved
    return None


def find_game_window_fast() -> tuple[int, str] | None:
    """Lightweight Win32 window probe without loading MaaFramework DLLs."""
    if os.name != "nt":
        return None
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    found: list[tuple[int, str]] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def _enum_cb(hwnd: int, _lparam: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        cls_buf = ctypes.create_unicode_buffer(128)
        user32.GetClassNameW(hwnd, cls_buf, 128)
        if cls_buf.value not in _WINDOW_CLASSES:
            return True
        title_buf = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, title_buf, 256)
        title = title_buf.value.strip()
        if any(tok.lower() in title.lower() for tok in _WINDOW_NAMES):
            found.append((int(hwnd), title))
            return False
        return True

    user32.EnumWindows(_enum_cb, 0)
    return found[0] if found else None


def _load_configured_game_keys(root: Path) -> Any:
    """Build `GameKeys` incorporating user `GameKey_*` overrides from `config/mxu-MaaPetit.json`."""
    from maapetit.agent.game_keys import DEFAULTS, GameKeys

    values: dict[str, str] = {}
    cfg_path = root / "config" / "mxu-MaaPetit.json"
    if cfg_path.is_file():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
            gov = cfg.get("globalOptionValues") or {}
            if isinstance(gov, dict):
                for opt_key, entry in gov.items():
                    if not str(opt_key).startswith("GameKey_") or not isinstance(entry, dict):
                        continue
                    action_name = str(opt_key)[len("GameKey_"):].strip().lower()
                    if action_name not in DEFAULTS:
                        continue
                    if entry.get("type") == "select" and entry.get("caseName"):
                        values[action_name] = str(entry["caseName"])
                    elif entry.get("type") in ("input", "hotkey") and isinstance(entry.get("values"), dict):
                        first_val = next((str(v) for v in entry["values"].values() if str(v).strip()), "")
                        if first_val:
                            values[action_name] = first_val
        except (OSError, ValueError, TypeError):
            pass
    return GameKeys(context=None, values=values)


class LiveAgentRuntime:
    """Standalone Runtime adapter compatible with MaaPetit navigation, motion, and map modules."""

    def __init__(self, controller: Any, hwnd: int, window_title: str, root: Path) -> None:
        from maapetit.agent.game_view import DisplayProfile, REFERENCE_VIEWPORT

        self.controller = controller
        self.hwnd = int(hwnd)
        self.window_title = str(window_title)
        self.root = root
        self.stopped = False
        self.display_profile = DisplayProfile.WINDOWED
        self.frame_viewport = REFERENCE_VIEWPORT
        self.game_keys = _load_configured_game_keys(root)
        self.logs: deque[str] = deque(maxlen=80)
        self._input: Any | None = None
        self._ocr_resource: Any | None = None
        self._ocr_tasker: Any | None = None

    def _adapter(self) -> Any:
        if self._input is None:
            from maapetit.agent.navigation.controller import ForegroundInput
            self._input = ForegroundInput(
                self.controller,
                lambda: self.stopped,
                bindings=self.game_keys,
            )
        return self._input

    def is_alive(self) -> bool:
        try:
            adapter = self._adapter()
            if adapter.user32 is not None:
                return bool(adapter.user32.IsWindow(self.hwnd))
            return True
        except Exception:
            return False

    def ensure_foreground(self, timeout_s: float = 0.65) -> bool:
        adapter = self._adapter()
        if adapter.foreground():
            return True
        activate = getattr(adapter, "_activate_window", None)
        if callable(activate):
            activate(self.hwnd)
        deadline = time.monotonic() + max(0.05, float(timeout_s))
        while time.monotonic() < deadline:
            if adapter.foreground():
                return True
            if callable(activate):
                activate(self.hwnd)
            time.sleep(0.04)
        return bool(adapter.foreground())

    def sleep(self, seconds: float) -> None:
        if seconds > 0:
            time.sleep(float(seconds))

    def log(self, text: str, **_kwargs: Any) -> None:
        self.logs.append(str(text))

    def capture(self, *, stop_on_bad_frame: bool = False) -> Any:
        del stop_on_bad_frame
        from maapetit.agent.game_view import require_game_frame

        job = self.controller.post_screencap()
        job.wait()
        raw = self.controller.cached_image if job.succeeded else None
        if raw is None:
            raise RuntimeError("截图失败：无法从游戏窗口获取画面（请确认游戏未最小化且权限匹配）。")
        viewport = require_game_frame(raw, self.display_profile)
        self.frame_viewport = viewport
        return viewport.normalize(raw)

    def _to_capture_xy(self, x: int | float, y: int | float) -> tuple[int, int]:
        if self.frame_viewport is None:
            self.capture()
        return self.frame_viewport.to_capture(int(round(float(x))), int(round(float(y))))

    def click(self, x: int, y: int, *, post_delay: float = 0.35, hold_alt: bool = False) -> bool:
        if not self.ensure_foreground():
            raise RuntimeError("无法将《星布谷地》切换至前台以执行点击（请确认窗口未最小化）。")
        cx, cy = self._to_capture_xy(x, y)
        if hold_alt and hasattr(self.controller, "post_key_down") and hasattr(self.controller, "post_key_up"):
            alt_vk = 0x12
            try:
                b = self.game_keys.get("cursor")
                if b.kind == "key":
                    alt_vk = int(b.code)
            except Exception:
                pass
            self.controller.post_key_down(alt_vk).wait()
            try:
                self.sleep(0.06)
                ok = bool(self.controller.post_click(cx, cy).wait().succeeded)
                self.sleep(0.03)
            finally:
                self.controller.post_key_up(alt_vk).wait()
        else:
            ok = bool(self.controller.post_click(cx, cy).wait().succeeded)
        if ok and post_delay > 0:
            self.sleep(post_delay)
        return ok

    def click_box(self, box: Sequence[int], *, post_delay: float = 0.35) -> bool:
        if len(box) != 4:
            return False
        return self.click(int(box[0] + box[2] // 2), int(box[1] + box[3] // 2), post_delay=post_delay)

    def swipe(
        self,
        x1: int,
        y1: int,
        x2: int,
        y2: int,
        *,
        duration_ms: int = 200,
        end_hold_ms: int = 240,
        post_delay: float = 0.28,
    ) -> bool:
        from maapetit.agent.navigation.controller import swipe_controller

        if not self.ensure_foreground():
            raise RuntimeError("无法将《星布谷地》切换至前台以执行拖拽。")
        sx1, sy1 = self._to_capture_xy(x1, y1)
        sx2, sy2 = self._to_capture_xy(x2, y2)
        adapter = self._adapter()
        ok = bool(
            swipe_controller(
                self.controller,
                (sx1, sy1),
                (sx2, sy2),
                duration_ms=max(80, int(duration_ms)),
                end_hold_ms=max(0, int(end_hold_ms)),
                stopped=lambda: self.stopped,
                ready=adapter.foreground,
                release_fallback=lambda: adapter.force_release_mouse(0),
            )
        )
        if ok and post_delay > 0:
            self.sleep(post_delay)
        return ok

    def press_key(self, target: str | int, *, post_delay: float = 0.28, **_kwargs: Any) -> bool:
        from maapetit.agent.game_keys import DEFAULTS, parse_key

        if not self.ensure_foreground():
            raise RuntimeError("无法将《星布谷地》切换至前台以发送按键。")
        if isinstance(target, int):
            ok = bool(self.controller.post_click_key(int(target)).wait().succeeded)
        else:
            key_name = str(target).strip()
            low = key_name.lower()
            binding = self.game_keys.get(low) if low in DEFAULTS else parse_key(key_name)
            if binding.kind == "mouse":
                ok = bool(self._adapter().click_mouse(binding.code))
            else:
                ok = bool(self.controller.post_click_key(int(binding.code)).wait().succeeded)
        if ok and post_delay > 0:
            self.sleep(post_delay)
        return ok

    def hold_key(self, target: str | int, seconds: float) -> bool:
        from maapetit.agent.game_keys import Binding, DEFAULTS, parse_key

        dur = max(0.0, min(15.0, float(seconds)))
        if dur <= 0.02:
            return self.press_key(target, post_delay=0.0)
        if not self.ensure_foreground():
            raise RuntimeError("无法将《星布谷地》切换至前台以按住按键。")
        adapter = self._adapter()
        if isinstance(target, int):
            binding = Binding("key", int(target))
        else:
            low = str(target).strip().lower()
            binding = self.game_keys.get(low) if low in DEFAULTS else parse_key(str(target).strip())
        adapter._down(binding)
        try:
            deadline = time.monotonic() + dur
            while time.monotonic() < deadline and not self.stopped:
                if not adapter.foreground():
                    break
                time.sleep(min(0.04, max(0.0, deadline - time.monotonic())))
        finally:
            try:
                adapter._up(binding)
            except Exception:
                adapter.release()
        return True

    def _ensure_ocr_tasker(self) -> Any | None:
        if self._ocr_tasker is not None:
            return self._ocr_tasker
        res_dir = self.root / "resource"
        if not res_dir.is_dir():
            return None
        try:
            from maa.resource import Resource
            from maa.tasker import Tasker

            log_dir = self.root / "debug" / "agent"
            log_dir.mkdir(parents=True, exist_ok=True)
            Tasker.set_log_dir(str(log_dir))
            res = Resource()
            if not res.post_bundle(str(res_dir)).wait().succeeded:
                return None
            tsk = Tasker()
            if not tsk.bind(res, self.controller):
                return None
            self._ocr_resource = res
            self._ocr_tasker = tsk
            return tsk
        except Exception:
            return None

    def ocr(
        self,
        *,
        roi: Sequence[int] = (0, 0, 1280, 720),
        expected: Sequence[str] | None = None,
        frame: Any = None,
    ) -> list[Any]:
        from maapetit.agent.daily.runtime import _extract_ocr_hits

        tsk = self._ensure_ocr_tasker()
        if tsk is None:
            return []
        img = self.capture() if frame is None else frame
        try:
            from maa.pipeline import JOCR, JRecognitionType

            if len(roi) != 4:
                return []
            roi_tuple = (int(roi[0]), int(roi[1]), int(roi[2]), int(roi[3]))
            param = JOCR(
                roi=roi_tuple,
                expected=list(expected) if expected else [],
            )
            job = tsk.post_recognition(JRecognitionType.OCR, param, img)
            job.wait()
            td = job.get()
            reco_detail = td.nodes[0].recognition if (td is not None and getattr(td, "nodes", None)) else None
            return _extract_ocr_hits(reco_detail)
        except Exception:
            return []

    def find_text(
        self,
        patterns: str | Iterable[str],
        *,
        roi: Sequence[int] = (0, 0, 1280, 720),
        frame: Any = None,
        exact: bool = False,
        regex: bool = False,
        ignore_case: bool = False,
    ) -> Any | None:
        pats = [patterns] if isinstance(patterns, str) else list(patterns)
        if not pats:
            return None
        hits = self.ocr(roi=roi, frame=frame)
        flags = re.IGNORECASE if ignore_case else 0
        for pat in pats:
            cmp_pat = pat.casefold() if (ignore_case and not regex) else pat
            for hit in hits:
                if regex:
                    if re.search(cmp_pat, hit.text, flags=flags):
                        return hit
                    continue
                txt = hit.text.casefold() if ignore_case else hit.text
                if (txt == cmp_pat) if exact else (cmp_pat in txt):
                    return hit
        return None

    def click_text(
        self,
        patterns: str | Iterable[str],
        *,
        roi: Sequence[int] = (0, 0, 1280, 720),
        post_delay: float = 0.55,
        frame: Any = None,
        exact: bool = False,
        regex: bool = False,
    ) -> Any | None:
        hit = self.find_text(patterns, roi=roi, frame=frame, exact=exact, regex=regex)
        if hit is None:
            return None
        return hit if self.click_box(hit.box, post_delay=post_delay) else None


def _save_png_atomic(path: Path, bgr: Any) -> str:
    import cv2

    path.parent.mkdir(parents=True, exist_ok=True)
    ok, enc = cv2.imencode(".png", bgr)
    if not ok or enc is None:
        raise RuntimeError("PNG 编码失败。")
    tmp = path.with_suffix(".png.tmp")
    tmp.write_bytes(enc.tobytes())
    tmp.replace(path)
    return str(path)


def _encode_jpeg_b64(bgr: Any, quality: int = 82) -> str:
    import cv2

    ok, enc = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)])
    if not ok or enc is None:
        raise RuntimeError("JPEG 编码失败。")
    return base64.b64encode(enc.tobytes()).decode("ascii")


def _summarize_player_det(result: Any) -> dict[str, Any]:
    from maapetit.agent.navigation.map_player_locator import (
        angle_to_cardinal8,
        to_normalized_1280x720,
    )

    det = getattr(result, "primary", None)
    state_val = getattr(getattr(result, "state", None), "value", "not_found")
    if det is None:
        return {"state": state_val}
    norm_xy = to_normalized_1280x720(det.player_pos, result.frame_width, result.frame_height)
    out: dict[str, Any] = {
        "state": state_val,
        "screen_xy_720p": [norm_xy[0], norm_xy[1]],
        "confidence": round(float(det.confidence), 3),
        "name": det.name_text or "",
    }
    if det.orange_arrow is not None:
        out["heading_deg"] = round(float(det.orange_arrow.compass_heading_deg), 1)
        out["cardinal8"] = angle_to_cardinal8(det.orange_arrow.facing_angle_deg)
        out["is_blurred"] = bool(det.orange_arrow.is_blurred)
    if det.white_arrow is not None:
        out["offscreen_dir"] = [round(float(v), 3) for v in det.white_arrow.direction_vec]
        out["offscreen_cardinal"] = det.white_arrow.cardinal_direction
    return out


class LiveGameAgentSession:
    """Thread-safe live game session manager for MCP / HTTP Agent control."""

    def __init__(self, root: Path | None = None) -> None:
        self.root = (root or app_root()).resolve()
        self._lock = threading.RLock()
        self._rt: LiveAgentRuntime | None = None

    def _connect(self) -> LiveAgentRuntime:
        if self._rt is not None and self._rt.is_alive():
            return self._rt
        if os.name != "nt":
            raise RuntimeError("当前实时游戏窗口附着仅支持 Windows 桌面端。")
        ensure_maafw_env(self.root)
        from maa.controller import Win32Controller
        from maa.define import MaaWin32InputMethodEnum, MaaWin32ScreencapMethodEnum
        from maa.toolkit import Toolkit

        wins = [
            w for w in Toolkit.find_desktop_windows()
            if w.class_name in _WINDOW_CLASSES
            and any(tok.lower() in (w.window_name or "").lower() for tok in _WINDOW_NAMES)
        ]
        if not wins:
            fast = find_game_window_fast()
            if fast is None:
                raise RuntimeError("未检测到正在运行的《星布谷地》(Petit Planet) 游戏窗口，请先启动游戏。")
            hwnd, title = fast
        else:
            hwnd, title = int(wins[0].hwnd), str(wins[0].window_name or "星布谷地")

        screencap_candidates = (
            MaaWin32ScreencapMethodEnum.FramePool,
            MaaWin32ScreencapMethodEnum.GDI,
            MaaWin32ScreencapMethodEnum.DXGI_DesktopDup_Window,
        )
        ctrl = None
        for sc_method in screencap_candidates:
            cand = Win32Controller(
                hwnd,
                screencap_method=sc_method,
                mouse_method=MaaWin32InputMethodEnum.Seize,
                keyboard_method=MaaWin32InputMethodEnum.Seize,
            )
            if cand.post_connection().wait().succeeded and cand.post_screencap().wait().succeeded:
                ctrl = cand
                break
        if ctrl is None:
            raise RuntimeError("连接《星布谷地》窗口控制器失败（请确认 MaaPetit / Python 以管理员权限运行且游戏未最小化）。")
        self._rt = LiveAgentRuntime(ctrl, hwnd, title, self.root)
        return self._rt

    def _best_dpp(self, island_id: str = "") -> float:
        from maapetit.agent.navigation.island_cache import IslandCacheStore, machine_dpp_prior

        store = IslandCacheStore(self.root / "cache" / "islands")
        if island_id:
            try:
                cal = store.load_calibration(island_id)
                if cal.get("dpp_source") == "measured" and float(cal.get("deg_per_mouse_px") or 0.0) > 0.01:
                    return float(cal["deg_per_mouse_px"])
            except Exception:
                pass
        prior = machine_dpp_prior(store.root)
        if prior is not None and prior > 0.01:
            return float(prior)
        for cid in store.list_island_ids():
            try:
                cal = store.load_calibration(cid)
                if cal.get("dpp_source") == "measured" and float(cal.get("deg_per_mouse_px") or 0.0) > 0.01:
                    return float(cal["deg_per_mouse_px"])
            except Exception:
                continue
        return 0.10

    def get_game_state(self, args: dict[str, Any] | None = None) -> dict[str, Any]:
        opts = args or {}
        with self._lock:
            rt = self._connect()
            frame = rt.capture()
            from maapetit.agent.navigation.island_cache import IslandCacheStore, load_player_name
            from maapetit.agent.navigation.map_session import is_map_overlay_frame, is_map_visible
            from maapetit.agent.navigation.motion import is_sprinting

            use_ocr = bool(opts.get("check_ocr", False))
            map_open = bool(is_map_visible(rt, frame)) if use_ocr else bool(is_map_overlay_frame(frame))
            store = IslandCacheStore(self.root / "cache" / "islands")
            islands = []
            for cid in store.list_island_ids():
                meta = store.load_meta(cid) or {}
                islands.append({
                    "island_id": cid,
                    "planet_name": meta.get("planet_name") or cid,
                    "pano_size": [meta.get("pano_w") or meta.get("canvas_w"), meta.get("pano_h") or meta.get("canvas_h")],
                    "tile_px": meta.get("tile_px") or meta.get("grid_resolution_px"),
                })
            minimap_state_path = self.root / "cache" / "runtime" / "minimap_state.json"
            minimap_rt = None
            if minimap_state_path.is_file():
                try:
                    raw_ms = json.loads(minimap_state_path.read_text(encoding="utf-8"))
                    minimap_rt = {
                        "active": raw_ms.get("active"),
                        "task_name": raw_ms.get("task_name"),
                        "phase": raw_ms.get("phase"),
                        "island_id": raw_ms.get("island_id"),
                        "pose": raw_ms.get("pose"),
                        "status_text": raw_ms.get("status_text"),
                    }
                except Exception:
                    pass
            res: dict[str, Any] = {
                "connected": True,
                "hwnd": hex(rt.hwnd),
                "window_title": rt.window_title,
                "foreground": bool(rt._adapter().foreground()),
                "frame_size": [int(frame.shape[1]), int(frame.shape[0])],
                "is_map_open": map_open,
                "is_sprinting": bool(is_sprinting(frame)),
                "player_name": load_player_name(store.root),
                "cached_islands": islands,
                "minimap_runtime": minimap_rt,
            }
            if opts.get("save_screenshot"):
                shot_path = self.root / "cache" / "runtime" / "agent_last_screen.png"
                res["screenshot_path"] = _save_png_atomic(shot_path, frame)
            return res

    def capture_game_screen(self, args: dict[str, Any] | None = None) -> dict[str, Any]:
        opts = args or {}
        with self._lock:
            rt = self._connect()
            frame = rt.capture()
            from maapetit.agent.navigation.map_session import is_map_overlay_frame, is_map_visible

            shot_path = self.root / "cache" / "runtime" / "agent_last_screen.png"
            saved = _save_png_atomic(shot_path, frame)
            roi_raw = opts.get("roi")
            roi = tuple(int(v) for v in roi_raw) if (isinstance(roi_raw, list) and len(roi_raw) == 4) else (0, 0, 1280, 720)
            want_ocr = bool(opts.get("ocr", False))
            ocr_items = []
            if want_ocr:
                for h in rt.ocr(roi=roi, frame=frame):
                    ocr_items.append({
                        "text": h.text,
                        "box": list(h.box),
                        "center": list(h.center),
                        "score": round(float(h.score), 3),
                    })
            map_open = bool(is_map_visible(rt, frame)) if want_ocr else bool(is_map_overlay_frame(frame))
            summary: dict[str, Any] = {
                "screenshot_path": saved,
                "frame_size": [int(frame.shape[1]), int(frame.shape[0])],
                "is_map_open": map_open,
            }
            if want_ocr:
                summary["ocr_hits"] = ocr_items
            if opts.get("include_base64"):
                b64 = _encode_jpeg_b64(frame)
                return {
                    "_mcp_content": [
                        {"type": "text", "text": json.dumps(summary, ensure_ascii=False, indent=2)},
                        {"type": "image", "data": b64, "mimeType": "image/jpeg"},
                    ]
                }
            return summary

    def move_character(self, args: dict[str, Any]) -> dict[str, Any]:
        raw_dir = str(args.get("direction") or "forward").strip().lower()
        if raw_dir not in _DIR_AXES:
            raise ValueError(f"不支持的移动方向 '{raw_dir}'，可选：{sorted(_DIR_AXES)}")
        fwd, strafe = _DIR_AXES[raw_dir]
        want_sprint = bool(args.get("sprint", False))
        want_jump = bool(args.get("jump", False))
        auto_close_map = bool(args.get("auto_close_map", True))

        if args.get("distance_m") is not None:
            dist_m = max(0.05, min(60.0, float(args["distance_m"])))
            speed_mps = 4.148 if want_sprint else 2.924
            dur_ms = int(round((dist_m / speed_mps) * 1000.0))
        else:
            dur_ms = int(args.get("duration_ms", 600))
        dur_ms = max(40, min(15000, dur_ms))

        with self._lock:
            rt = self._connect()
            if not rt.ensure_foreground():
                raise RuntimeError("无法将《星布谷地》切换至前台以操控角色移动。")
            from maapetit.agent.navigation.map_session import close_map_safe, is_map_overlay_frame
            from maapetit.agent.navigation.motion import ForegroundMotionDriver, is_sprinting
            from maapetit.agent.navigation.odometry import scene_motion

            before = rt.capture()
            map_closed_first = False
            if auto_close_map and is_map_overlay_frame(before):
                close_map_safe(rt, prefer_vk_m=True)
                before = rt.capture()
                map_closed_first = True

            adapter = rt._adapter()
            driver = ForegroundMotionDriver(rt, adapter)
            jumped = False
            sprinting_seen = False
            t0 = time.monotonic()
            deadline = t0 + dur_ms / 1000.0
            try:
                if want_sprint:
                    driver.set_sprint(True, frame=before, now=t0)
                driver.move(fwd, strafe)
                while time.monotonic() < deadline:
                    now = time.monotonic()
                    if not adapter.foreground():
                        break
                    driver.move(fwd, strafe)
                    if want_jump and not jumped and (now - t0) >= min(0.08, (dur_ms / 1000.0) * 0.25):
                        driver.jump()
                        jumped = True
                    time.sleep(min(0.045, max(0.005, deadline - time.monotonic())))
                # 短时移动遇到系统 sleep 过冲提前越过 deadline 时，确保请求的跳跃不会静默丢失。
                if want_jump and not jumped and adapter.foreground():
                    driver.jump()
                    jumped = True
            finally:
                driver.release_all()
            time.sleep(0.06)
            after = rt.capture()
            sprinting_seen = bool(is_sprinting(after))
            mot = float(scene_motion(before, after))
            return {
                "direction": raw_dir,
                "duration_ms": dur_ms,
                "sprint_requested": want_sprint,
                "sprinting_detected": sprinting_seen,
                "jumped": jumped,
                "map_closed_first": map_closed_first,
                "scene_motion": round(mot, 2),
            }

    def turn_camera(self, args: dict[str, Any]) -> dict[str, Any]:
        from maapetit.agent.navigation.controller import relative_camera
        from maapetit.agent.navigation.map_session import close_map_safe, is_map_overlay_frame
        from maapetit.agent.navigation.motion import pitch_to_top_down

        want_top_down = bool(args.get("pitch_top_down", False))
        auto_close_map = bool(args.get("auto_close_map", True))
        dpp = self._best_dpp(str(args.get("island_id") or ""))
        if args.get("dx") is not None:
            total_dx = max(-4000, min(4000, int(round(float(args["dx"])))))
        elif args.get("yaw_delta_deg") is not None:
            yaw_deg = max(-360.0, min(360.0, float(args["yaw_delta_deg"])))
            total_dx = max(-4000, min(4000, int(round(yaw_deg / max(0.02, dpp)))))
        else:
            total_dx = 0
        total_dy = max(-1500, min(1500, int(round(float(args.get("dy", 0) or 0)))))

        with self._lock:
            rt = self._connect()
            if not rt.ensure_foreground():
                raise RuntimeError("无法将《星布谷地》切换至前台以转动视角。")
            fr0 = rt.capture()
            if auto_close_map and is_map_overlay_frame(fr0):
                close_map_safe(rt, prefer_vk_m=True)
            rem_x, rem_y = total_dx, total_dy
            applied_x = applied_y = 0
            while rem_x != 0 or rem_y != 0:
                step_x = max(-180, min(180, rem_x))
                step_y = max(-150, min(150, rem_y))
                if not relative_camera(rt.controller, step_x, step_y):
                    break
                applied_x += step_x
                applied_y += step_y
                rem_x -= step_x
                rem_y -= step_y
                time.sleep(0.025)
            if want_top_down:
                pitch_to_top_down(rt, rt._adapter())
            return {
                "applied_dx": applied_x,
                "applied_dy": applied_y,
                "deg_per_mouse_px": round(dpp, 5),
                "estimated_yaw_delta_deg": round(applied_x * dpp, 1),
                "pitch_top_down": want_top_down,
            }

    def press_game_key(self, args: dict[str, Any]) -> dict[str, Any]:
        key = str(args.get("key") or "").strip()
        if not key:
            raise ValueError("缺少参数 key（如 interact / jump / map / phone / backpack / tool_ring / F / Space / M）。")
        hold_ms = max(0, min(8000, int(args.get("hold_ms", 50) or 50)))
        post_ms = max(0, min(3000, int(args.get("post_delay_ms", 180) or 180)))
        with self._lock:
            rt = self._connect()
            if hold_ms > 80:
                ok = rt.hold_key(key, hold_ms / 1000.0)
                if post_ms > 0:
                    rt.sleep(post_ms / 1000.0)
            else:
                ok = rt.press_key(key, post_delay=post_ms / 1000.0)
            return {"key": key, "hold_ms": hold_ms, "succeeded": bool(ok)}

    def click_or_swipe_game(self, args: dict[str, Any]) -> dict[str, Any]:
        x = max(0, min(1279, int(round(float(args["x"])))))
        y = max(0, min(719, int(round(float(args["y"])))))
        post_s = max(0.0, min(3.0, float(args.get("post_delay_ms", 250) or 250) / 1000.0))
        with self._lock:
            rt = self._connect()
            if args.get("end_x") is not None and args.get("end_y") is not None:
                ex = max(0, min(1279, int(round(float(args["end_x"])))))
                ey = max(0, min(719, int(round(float(args["end_y"])))))
                dur = max(80, min(1500, int(args.get("duration_ms", 240) or 240)))
                ok = rt.swipe(x, y, ex, ey, duration_ms=dur, post_delay=post_s)
                return {"action": "swipe", "from": [x, y], "to": [ex, ey], "duration_ms": dur, "succeeded": bool(ok)}
            hold_alt = bool(args.get("hold_alt", False))
            ok = rt.click(x, y, post_delay=post_s, hold_alt=hold_alt)
            return {"action": "click", "xy": [x, y], "hold_alt": hold_alt, "succeeded": bool(ok)}

    def _apply_map_zoom(self, rt: LiveAgentRuntime, zoom: str, zoom_clicks: int | None = None) -> int:
        from maapetit.agent.navigation.map_panorama import MAP_ZOOM_IN_PT, MAP_ZOOM_OUT_PT
        from maapetit.agent.navigation.map_session import _settle_center_roi

        mode = str(zoom or "keep").strip().lower()
        if mode in ("", "keep", "none"):
            return 0
        if mode in ("max", "in", "+"):
            pt = MAP_ZOOM_IN_PT
            clicks = int(zoom_clicks) if zoom_clicks is not None else (8 if mode == "max" else 2)
        elif mode in ("min", "out", "-"):
            pt = MAP_ZOOM_OUT_PT
            clicks = int(zoom_clicks) if zoom_clicks is not None else (4 if mode == "min" else 2)
        else:
            raise ValueError(f"不支持的地图缩放模式 '{zoom}'，可选：keep / in / out / max / min。")
        clicks = max(1, min(12, clicks))
        for _ in range(clicks):
            rt.click(pt[0], pt[1], post_delay=0.09)
        _settle_center_roi(rt, rt.capture(), checks=3, interval=0.07)
        return clicks

    def open_map(self, args: dict[str, Any] | None = None) -> dict[str, Any]:
        opts = args or {}
        with self._lock:
            rt = self._connect()
            if not rt.ensure_foreground():
                raise RuntimeError("无法将《星布谷地》切换至前台以打开大地图。")
            from maapetit.agent.navigation.map_player_locator import locate_map_player
            from maapetit.agent.navigation.map_session import _settle_center_roi, is_map_visible, open_map as _open_map

            fr0 = rt.capture()
            already_open = bool(is_map_visible(rt, fr0))
            opened = True if already_open else bool(_open_map(rt, is_map_open_fn=is_map_visible))
            zoom_clicks = 0
            if opened:
                _settle_center_roi(rt, rt.capture(), checks=4, interval=0.07)
                zoom_clicks = self._apply_map_zoom(rt, str(opts.get("zoom_mode") or "keep"), opts.get("zoom_clicks"))
            cur = rt.capture()
            out: dict[str, Any] = {
                "opened": bool(opened and is_map_visible(rt, cur)),
                "was_already_open": already_open,
                "zoom_clicks": zoom_clicks,
            }
            if out["opened"] and bool(opts.get("locate_player", True)):
                out["player"] = _summarize_player_det(locate_map_player(cur))
            return out

    def close_map(self, _args: dict[str, Any] | None = None) -> dict[str, Any]:
        with self._lock:
            rt = self._connect()
            from maapetit.agent.navigation.map_session import close_map_safe, is_map_visible

            fr0 = rt.capture()
            if not is_map_visible(rt, fr0):
                return {"closed": True, "was_open": False}
            if not rt.ensure_foreground():
                raise RuntimeError("无法将《星布谷地》切换至前台以关闭大地图。")
            ok = bool(close_map_safe(rt, prefer_vk_m=True))
            fr1 = rt.capture()
            return {"closed": bool(ok and not is_map_visible(rt, fr1)), "was_open": True}

    def move_map(self, args: dict[str, Any]) -> dict[str, Any]:
        from maapetit.agent.navigation.map_player_locator import (
            STALL_MAD_THRESHOLD,
            _pan_map,
            _safe_map_mad,
            locate_map_player,
        )
        from maapetit.agent.navigation.map_session import _settle_center_roi, is_map_visible, open_map as _open_map

        auto_open = bool(args.get("auto_open", True))
        raw_dir = str(args.get("direction") or "").strip().lower()
        canon_dir = _MAP_DIR_ALIASES.get(raw_dir) if raw_dir else None
        if raw_dir and canon_dir is None:
            raise ValueError(f"不支持的地图移动方向 '{raw_dir}'，可选：north/south/east/west（或 up/down/left/right/w/a/s/d）。")
        drag_from = args.get("drag_from")
        drag_to = args.get("drag_to")
        zoom_mode = str(args.get("zoom") or "keep").strip().lower()
        if canon_dir is None and not (isinstance(drag_from, list) and isinstance(drag_to, list)) and zoom_mode in ("", "keep", "none"):
            raise ValueError("move_map 需要至少指定 direction（方向平移）、drag_from+drag_to（拖拽）或 zoom（缩放）之一。")

        hold_ms = max(35, min(2500, int(args.get("hold_ms", 220) or 220)))
        steps = max(1, min(12, int(args.get("steps", 1) or 1)))
        drag_dur = max(80, min(1500, int(args.get("duration_ms", 260) or 260)))

        with self._lock:
            rt = self._connect()
            if not rt.ensure_foreground():
                raise RuntimeError("无法将《星布谷地》切换至前台以操作大地图。")
            before = rt.capture()
            if not is_map_visible(rt, before):
                if not auto_open:
                    raise RuntimeError("当前未打开 M 大地图（可传 auto_open=true 或先调用 open_map）。")
                if not _open_map(rt, is_map_open_fn=is_map_visible):
                    raise RuntimeError("尝试自动打开 M 大地图失败（请确认未处于剧情对话或弹窗中）。")
                before = _settle_center_roi(rt, rt.capture(), checks=4, interval=0.07)

            zoom_clicks = self._apply_map_zoom(rt, zoom_mode, args.get("zoom_clicks"))
            if zoom_clicks > 0:
                before = rt.capture()

            executed_steps = 0
            if canon_dir is not None:
                for _ in range(steps):
                    _pan_map(rt, canon_dir, hold_ms)
                    executed_steps += 1
                    rt.sleep(0.16)
            elif isinstance(drag_from, list) and len(drag_from) == 2 and isinstance(drag_to, list) and len(drag_to) == 2:
                for _ in range(steps):
                    rt.swipe(
                        int(round(float(drag_from[0]))),
                        int(round(float(drag_from[1]))),
                        int(round(float(drag_to[0]))),
                        int(round(float(drag_to[1]))),
                        duration_ms=drag_dur,
                        post_delay=0.22,
                    )
                    executed_steps += 1

            after = rt.capture()
            mad = float(_safe_map_mad(before, after))
            moved = bool(zoom_clicks > 0 or (executed_steps > 0 and mad >= STALL_MAD_THRESHOLD))
            return {
                "is_map_open": bool(is_map_visible(rt, after)),
                "direction": canon_dir,
                "hold_ms": hold_ms if canon_dir else None,
                "steps": executed_steps,
                "zoom": zoom_mode if zoom_clicks > 0 else "keep",
                "zoom_clicks": zoom_clicks,
                "mad_diff": round(mad, 2),
                "map_moved": moved,
                "boundary_stalled": bool(executed_steps > 0 and mad < STALL_MAD_THRESHOLD),
                "player": _summarize_player_det(locate_map_player(after)),
            }

    def locate_player_on_map(self, args: dict[str, Any] | None = None) -> dict[str, Any]:
        opts = args or {}
        zoom_max = bool(opts.get("zoom_max", True))
        close_after = bool(opts.get("close_after", False))
        max_steps = max(2, min(24, int(opts.get("max_steps", 16) or 16)))
        explicit_mode = str(opts.get("mode") or "").strip() or None
        edge_pair = str(opts.get("edge_pair") or "auto").strip() or "auto"
        want_cid = str(opts.get("island_id") or "").strip()

        with self._lock:
            rt = self._connect()
            if not rt.ensure_foreground():
                raise RuntimeError("无法将《星布谷地》切换至前台以在地图上定位角色。")
            from maapetit.agent.navigation.island_cache import IslandCacheStore, load_player_name
            from maapetit.agent.navigation.map_player_locator import (
                angle_to_cardinal8,
                locate_player_on_map_closed_loop,
                to_normalized_1280x720,
            )
            from maapetit.agent.navigation.positioning import (
                PositionCalibrationMode,
                query_player_position,
                resolve_position_calibration_mode,
            )

            cache_dir = self.root / "cache" / "islands"
            store = IslandCacheStore(cache_dir)
            self_name = str(opts.get("player_name") or load_player_name(store.root) or "").strip() or None
            resolved_mode = resolve_position_calibration_mode(root=self.root, explicit_mode=explicit_mode)
            has_cache = bool([want_cid] if want_cid else store.list_island_ids())

            if has_cache or resolved_mode != PositionCalibrationMode.IMAGE_RECOGNITION.value:
                pos3d = query_player_position(
                    rt,
                    cache_root=cache_dir,
                    island_id=want_cid,
                    mode=resolved_mode,
                    edge_pair=edge_pair,
                    ensure_map_open=True,
                    close_on_finish=close_after,
                    target_name=self_name,
                    max_steps=max_steps,
                    zoom_max=zoom_max,
                    root=self.root,
                )
                if pos3d is not None:
                    img_diag = pos3d.meta.get("image_recognition") if isinstance(pos3d.meta, dict) else None
                    img_info = img_diag if isinstance(img_diag, dict) else {}
                    res: dict[str, Any] = {
                        "succeeded": True,
                        "final_state": str(img_info.get("final_state") or "in_view"),
                        "pan_steps": int(img_info.get("pan_steps") or pos3d.meta.get("swipes_used", 0) or 0),
                        "zoomed_to_max": bool(img_info.get("zoomed_to_max", True)),
                        "reached_boundary": bool(img_info.get("reached_boundary", False)),
                        "elapsed_seconds": float(img_info.get("elapsed_seconds") or pos3d.meta.get("elapsed_seconds", 0.0) or 0.0),
                        "message": str(img_info.get("message") or f"Located via {pos3d.calibration_mode}"),
                        "x": pos3d.x,
                        "y": pos3d.y,
                        "z": pos3d.z,
                        "xyz": list(pos3d.xyz),
                        "unity_xyz": list(pos3d.unity_xyz),
                        "z_source": pos3d.z_source,
                        "elevation_tier": pos3d.elevation_tier,
                        "calibration_mode": pos3d.calibration_mode,
                        "island_id": pos3d.island_id,
                        "planet_name": pos3d.planet_name,
                        "pano_xy": list(pos3d.pano_xy) if pos3d.pano_xy is not None else None,
                        "cell_xy": list(pos3d.cell_xy) if pos3d.cell_xy is not None else None,
                        "grid_cell": list(pos3d.grid_cell) if pos3d.grid_cell is not None else None,
                        "world_grid_xy": list(pos3d.world_grid_xy) if pos3d.world_grid_xy is not None else None,
                        "world_chunk": list(pos3d.world_grid_xy) if pos3d.world_grid_xy is not None else None,
                        "map_open": not close_after,
                        "position_3d": pos3d.to_dict(),
                    }
                    if img_info.get("screen_xy_720p") is not None:
                        res["screen_xy_720p"] = img_info["screen_xy_720p"]
                    if pos3d.yaw_deg is not None:
                        res["heading_deg"] = round(float(pos3d.yaw_deg), 1)
                        res["pano_yaw_deg"] = round(float(pos3d.yaw_deg), 1)
                    if img_info.get("cardinal8") is not None:
                        res["cardinal8"] = img_info["cardinal8"]
                    if "pano_match_confidence" in pos3d.meta:
                        res["pano_match_confidence"] = pos3d.meta["pano_match_confidence"]
                    return res
                if resolved_mode != PositionCalibrationMode.IMAGE_RECOGNITION.value:
                    return {
                        "succeeded": False,
                        "final_state": "not_found",
                        "calibration_mode": resolved_mode,
                        "map_open": not close_after,
                        "message": f"使用 {resolved_mode} 校准未获得有效角色位置。",
                    }

            # 无岛屿缓存或全景未命中时的屏幕级优雅降级。
            summary = locate_player_on_map_closed_loop(
                rt,
                target_name=self_name,
                max_steps=max_steps,
                ensure_map_open=True,
                close_on_finish=close_after,
                enable_ocr=bool(self_name),
                settle_s=0.18,
                zoom_max_after_found=zoom_max,
            )
            res = {
                "succeeded": bool(summary.succeeded),
                "final_state": summary.final_state.value,
                "pan_steps": int(summary.pan_steps),
                "zoomed_to_max": bool(getattr(summary, "zoomed_to_max", False)),
                "reached_boundary": bool(summary.reached_boundary),
                "elapsed_seconds": float(summary.elapsed_seconds),
                "message": summary.message,
                "calibration_mode": resolved_mode,
                "map_open": not close_after,
            }
            frame = summary.frame
            if summary.detection is not None and frame is not None:
                fh, fw = frame.shape[:2]
                pred_fxy = to_normalized_1280x720(summary.detection.effective_foot_pos, fw, fh)
                res["screen_xy_720p"] = [pred_fxy[0], pred_fxy[1]]
                if summary.detection.orange_arrow is not None:
                    res["heading_deg"] = round(float(summary.detection.orange_arrow.compass_heading_deg), 1)
                    res["cardinal8"] = angle_to_cardinal8(summary.detection.orange_arrow.facing_angle_deg)
            return res

    def get_player_position(self, args: dict[str, Any] | None = None) -> dict[str, Any]:
        """打开实时 M 地图查看并按全局设置 `PlayerPositionCalibration` 算法实时计算 `(x, y, z)` 坐标。"""
        opts = args or {}
        explicit_mode = str(opts.get("mode") or "").strip() or None
        edge_pair = str(opts.get("edge_pair") or "auto").strip() or "auto"
        want_cid = str(opts.get("island_id") or "").strip()
        close_after = bool(opts.get("close_after", True))
        max_steps = max(2, min(24, int(opts.get("max_steps", 16) or 16)))

        with self._lock:
            rt = self._connect()
            if not rt.ensure_foreground():
                raise RuntimeError("无法将《星布谷地》切换至前台以打开实时 M 地图查询位置。")
            from maapetit.agent.navigation.positioning import (
                query_player_position,
                resolve_position_calibration_mode,
            )

            resolved_mode = resolve_position_calibration_mode(root=self.root, explicit_mode=explicit_mode)
            pos3d = query_player_position(
                rt,
                cache_root=self.root / "cache" / "islands",
                island_id=want_cid,
                mode=resolved_mode,
                edge_pair=edge_pair,
                ensure_map_open=True,
                close_on_finish=close_after,
                target_name=str(opts.get("player_name") or "").strip() or None,
                max_steps=max_steps,
                root=self.root,
            )
            if pos3d is None:
                return {
                    "succeeded": False,
                    "calibration_mode": resolved_mode,
                    "map_open": not close_after,
                    "message": f"实时打开 M 地图查询失败（mode={resolved_mode}），请确认已在游戏岛屿内或已完成岛屿建图。",
                }
            payload = pos3d.to_dict()
            payload["succeeded"] = True
            payload["map_open"] = not close_after
            payload["position_3d"] = pos3d.to_dict()
            return payload

    def convert_map_coordinates(self, args: dict[str, Any] | None = None) -> dict[str, Any]:
        """在全景像素、连续单格、WorldGrid 整数格与世界三维 `(x, y, z)` 坐标间互转并采样高程。"""
        opts = args or {}
        from maapetit.agent.navigation.coordinates import IslandCoordinateMapper
        from maapetit.agent.navigation.island_cache import IslandCacheStore

        store = IslandCacheStore(self.root / "cache" / "islands")
        cid = str(opts.get("island_id") or "").strip()
        if not cid:
            ids = store.list_island_ids()
            if len(ids) == 1:
                cid = ids[0]
            elif ids:
                cid = ids[-1]
        mapper = (
            IslandCoordinateMapper.from_island_cache(store, cid)
            if cid
            else IslandCoordinateMapper()
        )

        if opts.get("pano_x") is not None and opts.get("pano_y") is not None:
            pos3d = mapper.pano_to_position3d(float(opts["pano_x"]), float(opts["pano_y"]), source="convert_pano")
        elif opts.get("cell_x") is not None and opts.get("cell_y") is not None:
            pos3d = mapper.cell_to_position3d(float(opts["cell_x"]), float(opts["cell_y"]), source="convert_cell")
        elif opts.get("cell_col") is not None and opts.get("cell_row") is not None:
            pos3d = mapper.cell_to_position3d(
                float(opts["cell_col"]) + 0.5, float(opts["cell_row"]) + 0.5, source="convert_grid_cell",
            )
        elif opts.get("world_gx") is not None and opts.get("world_gz") is not None:
            wg = mapper.world_grid
            col = float(opts["world_gx"]) - float(wg.gx_min)
            row = float(wg.gz_min + wg.height - 1) - float(opts["world_gz"])
            pos3d = mapper.cell_to_position3d(col + 0.5, row + 0.5, source="convert_world_grid")
        elif opts.get("world_x") is not None and opts.get("world_y") is not None:
            pos3d = mapper.world_to_position3d(float(opts["world_x"]), float(opts["world_y"]), source="convert_world")
        elif opts.get("x") is not None and opts.get("y") is not None:
            pos3d = mapper.world_to_position3d(float(opts["x"]), float(opts["y"]), source="convert_world")
        else:
            raise ValueError(
                "convert_map_coordinates 需提供以下任一组坐标："
                "(world_x, world_y) / (x, y) / (pano_x, pano_y) / (cell_x, cell_y) / (cell_col, cell_row) / (world_gx, world_gz)。"
            )
        return pos3d.to_dict()

    def navigate_to_map_point(self, args: dict[str, Any]) -> dict[str, Any]:
        from maapetit.agent.action.minimap_goto import run_minimap_goto
        from maapetit.agent.navigation.island_cache import IslandCacheStore

        store = IslandCacheStore(self.root / "cache" / "islands")
        cid = str(args.get("island_id") or "").strip()
        if not cid:
            ids = store.list_island_ids()
            if not ids:
                raise RuntimeError("未找到任何岛屿地图缓存（cache/islands），请先运行一次「岛屿地图初始化」。")
            cid = ids[-1]
        meta = store.load_meta(cid) or {}
        res_px = float(meta.get("tile_px") or meta.get("grid_resolution_px") or 32.0)

        if args.get("x") is not None and args.get("y") is not None:
            tx, ty = float(args["x"]), float(args["y"])
        elif args.get("cell_col") is not None and args.get("cell_row") is not None:
            tx = (float(args["cell_col"]) + 0.5) * res_px
            ty = (float(args["cell_row"]) + 0.5) * res_px
        else:
            raise ValueError("navigate_to_map_point 需要提供 (x, y) 全景像素坐标或 (cell_col, cell_row) 格子坐标。")

        max_leg = max(5.0, min(180.0, float(args.get("max_leg_sec", 90.0) or 90.0)))
        with self._lock:
            rt = self._connect()
            if not rt.ensure_foreground():
                raise RuntimeError("无法将《星布谷地》切换至前台以执行定点导航。")
            rt.logs.clear()
            nav_res = run_minimap_goto(
                rt,
                island_id=cid,
                target_x=tx,
                target_y=ty,
                standby_sec=0.0,
                max_leg_sec=max_leg,
                cache_root=store.root,
            )
            return {
                "succeeded": bool(nav_res.succeeded),
                "island_id": nav_res.island_id or cid,
                "target_xy": [round(tx, 1), round(ty, 1)],
                "final_xy": [round(nav_res.final_xy[0], 1), round(nav_res.final_xy[1], 1)] if nav_res.final_xy else None,
                "reason": nav_res.reason,
                "logs": list(rt.logs)[-15:],
            }


_GLOBAL_SESSION: LiveGameAgentSession | None = None
_GLOBAL_LOCK = threading.Lock()


def get_live_session(root: Path | None = None) -> LiveGameAgentSession:
    global _GLOBAL_SESSION
    target_root = (root or app_root()).resolve()
    with _GLOBAL_LOCK:
        if _GLOBAL_SESSION is None or _GLOBAL_SESSION.root != target_root:
            _GLOBAL_SESSION = LiveGameAgentSession(target_root)
        return _GLOBAL_SESSION
