from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import tempfile
import threading
from unittest import mock

import cv2
import numpy as np

from maapetit import mcp as mcp_server
from maapetit.agent.live_control import LiveGameAgentSession


def _make_map_frame() -> np.ndarray:
    """构造满足 is_map_overlay_frame 像素特征（底栏 BGR=(59,64,65) 平滑深灰条）的 1280×720 帧。"""
    img = np.full((720, 1280, 3), (90, 140, 80), dtype=np.uint8)
    img[650:712, 80:1120] = (59, 64, 65)
    return img


def _make_3d_frame(shift_x: int = 0) -> np.ndarray:
    """构造带纹理梯度的 3D 场景 1280×720 帧（非大地图）。"""
    xs = (np.arange(1280, dtype=np.int32) + shift_x) % 255
    ys = np.arange(720, dtype=np.int32)[:, None] % 255
    b = ((xs[None, :] + ys) % 255).astype(np.uint8)
    g = ((xs[None, :] * 2 + ys) % 255).astype(np.uint8)
    r = ((xs[None, :] + ys * 2) % 255).astype(np.uint8)
    return cv2.merge([b, g, r])


class _FakeAdapter:
    def __init__(self) -> None:
        from maapetit.agent.game_keys import GameKeys

        self.bindings = GameKeys()
        self.held: set[int] = set()
        self.buttons: set[int] = set()
        self.down_events: list[tuple[str, int]] = []
        self.up_events: list[tuple[str, int]] = []
        self.released = 0
        self.user32 = None

    @staticmethod
    def foreground() -> bool:
        return True

    def check(self) -> None:
        return None

    def _down(self, binding) -> None:
        self.down_events.append((binding.kind, int(binding.code)))
        if binding.kind == "key":
            self.held.add(int(binding.code))

    def _up(self, binding) -> None:
        self.up_events.append((binding.kind, int(binding.code)))
        if binding.kind == "key":
            self.held.discard(int(binding.code))

    def release(self) -> None:
        self.released += 1
        self.held.clear()
        self.buttons.clear()


class _FakeController:
    def __init__(self) -> None:
        self.rel_moves: list[tuple[int, int]] = []

    def post_relative_move(self, dx: int, dy: int):
        self.rel_moves.append((dx, dy))
        return mock.Mock(wait=lambda: mock.Mock(succeeded=True))


class _FakeLiveRuntime:
    def __init__(self, root: Path, *, map_open: bool = False) -> None:
        from collections import deque
        from maapetit.agent.game_keys import GameKeys

        self.root = root
        self.hwnd = 0x140B68
        self.window_title = "星布谷地"
        self.stopped = False
        self.map_open = map_open
        self.pan_offset = 0
        self.controller = _FakeController()
        self.game_keys = GameKeys()
        self.logs: deque[str] = deque(maxlen=50)
        self.adapter = _FakeAdapter()
        self.clicks: list[tuple[int, int, bool]] = []
        self.swipes: list[tuple[int, int, int, int]] = []
        self.pressed_keys: list[str | int] = []
        self.held_keys: list[tuple[str | int, float]] = []

    def _adapter(self):
        return self.adapter

    @staticmethod
    def is_alive() -> bool:
        return True

    @staticmethod
    def ensure_foreground(_timeout_s: float = 0.65) -> bool:
        return True

    @staticmethod
    def sleep(_s: float) -> None:
        return None

    def log(self, text: str, **_kw) -> None:
        self.logs.append(text)

    def capture(self, **_kw) -> np.ndarray:
        if self.map_open:
            fr = _make_map_frame()
            # 在安全地图区域画随 pan_offset 移动的网格纹理以便检测 MAD 位移
            x0 = 220 + (self.pan_offset % 240)
            cv2.rectangle(fr, (x0, 180), (x0 + 90, 310), (20, 210, 245), -1)
            return fr
        return _make_3d_frame(self.pan_offset)

    def click(self, x: int, y: int, *, post_delay: float = 0.0, hold_alt: bool = False) -> bool:
        del post_delay
        self.clicks.append((x, y, hold_alt))
        return True

    def swipe(self, x1: int, y1: int, x2: int, y2: int, **_kw) -> bool:
        self.swipes.append((x1, y1, x2, y2))
        if self.map_open:
            self.pan_offset += 40
        return True

    def press_key(self, target: str | int, *, post_delay: float = 0.0, **_kw) -> bool:
        del post_delay
        self.pressed_keys.append(target)
        if target in (ord("M"), "map", "m", "M"):
            self.map_open = not self.map_open
        return True

    def hold_key(self, target: str | int, seconds: float) -> bool:
        self.held_keys.append((target, round(float(seconds), 3)))
        if self.map_open:
            self.pan_offset += 35
        return True

    def ocr(self, **_kw):
        return []

    def find_text(self, *_a, **_kw):
        return None

    def click_text(self, *_a, **_kw):
        return None


def test_mcp_default_enabled_and_all_control_tools_listed() -> None:
    assert mcp_server.ALLOW_WRITE is True
    assert mcp_server.ALLOW_CONTROL is True

    init = mcp_server.handle({"method": "initialize", "params": {}})
    assert init["protocolVersion"] == "2025-06-18"

    listed = mcp_server.handle({"method": "tools/list", "params": {}})["tools"]
    names = {t["name"] for t in listed}
    expected_control = {
        "get_game_state",
        "capture_game_screen",
        "move_character",
        "turn_camera",
        "press_game_key",
        "click_or_swipe_game",
        "open_map",
        "close_map",
        "move_map",
        "locate_player_on_map",
        "navigate_to_map_point",
    }
    assert expected_control.issubset(names)
    assert {"set_task_enabled", "add_task", "set_task_option", "set_game_keys"}.issubset(names)


def test_mcp_live_config_sync_works_when_app_is_running() -> None:
    real_interface = mcp_server.load_interface()
    with tempfile.TemporaryDirectory() as tmp:
        fake_root = Path(tmp)
        live_state: dict[str, dict] = {
            "config": {
                "settings": {"setupVersion": 1, "webServerEnabled": True},
                "instances": [
                    {
                        "id": "default",
                        "name": "默认配置",
                        "tasks": [{"id": "t1", "taskName": "claim_mail", "enabled": False, "optionValues": {}}],
                    }
                ],
            }
        }

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return None

            def do_GET(self):
                if self.path == "/api/interface":
                    payload = json.dumps({"dataPath": str(fake_root)}, ensure_ascii=False).encode("utf-8")
                elif self.path == "/api/config":
                    payload = json.dumps(live_state["config"], ensure_ascii=False).encode("utf-8")
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(payload)

            def do_POST(self):
                if self.path == "/api/config":
                    length = int(self.headers.get("Content-Length", "0"))
                    live_state["config"] = json.loads(self.rfile.read(length).decode("utf-8"))
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"ok":true}')
                    return
                self.send_response(404)
                self.end_headers()

        httpd = HTTPServer(("127.0.0.1", 0), _Handler)
        port = httpd.server_address[1]
        live_state["config"]["settings"]["webServerPort"] = port
        th = threading.Thread(target=httpd.serve_forever, daemon=True)
        th.start()
        try:
            cfg_file = fake_root / "config" / "mxu-MaaPetit.json"
            cfg_file.parent.mkdir(parents=True, exist_ok=True)
            cfg_file.write_text(json.dumps(live_state["config"], ensure_ascii=False), encoding="utf-8")

            with mock.patch.object(mcp_server, "ROOT", fake_root), \
                 mock.patch.object(mcp_server, "CONFIG", cfg_file), \
                 mock.patch.object(mcp_server, "BACKUPS", fake_root / "config" / "ai-backups"), \
                 mock.patch.object(mcp_server, "load_interface", return_value=real_interface), \
                 mock.patch.object(mcp_server, "running", return_value=True):
                res = mcp_server.set_task_enabled({"page": "默认配置", "task": "claim_mail", "enabled": True})
                assert res["enabled"] is True
                assert live_state["config"]["instances"][0]["tasks"][0]["enabled"] is True
        finally:
            httpd.shutdown()
            httpd.server_close()


def test_live_character_movement_and_map_operations() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        sess = LiveGameAgentSession(root)
        fake_rt = _FakeLiveRuntime(root, map_open=True)
        sess._rt = fake_rt  # type: ignore[assignment]

        # 1. 只读状态查询与截图
        st = sess.get_game_state({"save_screenshot": True})
        assert st["connected"] is True
        assert st["is_map_open"] is True
        assert Path(st["screenshot_path"]).is_file()

        cap = sess.capture_game_screen({"include_base64": True})
        assert "_mcp_content" in cap and cap["_mcp_content"][1]["type"] == "image"

        # 2. 角色移动：地图处于打开态时自动先按 M 安全关图，移动结束后强制 release_all() 防卡键
        mv = sess.move_character({"direction": "forward_right", "duration_ms": 120, "jump": True})
        assert mv["map_closed_first"] is True
        assert fake_rt.map_open is False
        assert mv["jumped"] is True
        assert fake_rt.adapter.released >= 1
        assert len(fake_rt.adapter.held) == 0

        # 3. 镜头转向
        with mock.patch("maapetit.agent.navigation.controller.relative_camera", side_effect=lambda c, dx, dy: (c.post_relative_move(dx, dy), True)[1]):
            cam = sess.turn_camera({"yaw_delta_deg": 45.0})
            assert cam["applied_dx"] > 0
            assert len(fake_rt.controller.rel_moves) >= 1

        # 4. 打开 M 大地图、缩放、WASD 平移地图、拖拽地图与安全关图
        op = sess.open_map({"zoom_mode": "max", "locate_player": False})
        assert op["opened"] is True
        assert op["zoom_clicks"] == 8
        assert fake_rt.map_open is True

        pan = sess.move_map({"direction": "east", "hold_ms": 180, "steps": 2})
        assert pan["is_map_open"] is True
        assert pan["direction"] == "east"
        assert pan["steps"] == 2
        assert pan["map_moved"] is True
        assert ("right", 0.18) in fake_rt.held_keys

        drg = sess.move_map({"drag_from": [800, 320], "drag_to": [420, 320]})
        assert drg["steps"] == 1
        assert len(fake_rt.swipes) == 1

        cl = sess.close_map({})
        assert cl["closed"] is True
        assert cl["was_open"] is True
        # 已关闭时再次调 close_map 不应重复按 M
        keys_before = len(fake_rt.pressed_keys)
        cl2 = sess.close_map({})
        assert cl2 == {"closed": True, "was_open": False}
        assert len(fake_rt.pressed_keys) == keys_before


def test_summarize_player_det_uses_angle_to_cardinal8() -> None:
    from maapetit.agent.live_control import _summarize_player_det
    from maapetit.agent.navigation.map_player_locator import (
        MapOrangeArrowInfo,
        MapPlayerDetection,
        MapPlayerLocateFrameResult,
        MapPlayerLocateState,
    )

    orange = MapOrangeArrowInfo(
        bbox=(620, 340, 24, 24),
        centroid=(632.0, 352.0),
        tip=(644.0, 352.0),
        facing_vec=(1.0, 0.0),
        facing_angle_deg=0.0,
        compass_heading_deg=90.0,
        area=180,
        base_len=14.0,
        height_len=18.0,
        solidity=0.92,
        mean_h=12.0,
        mean_s=200.0,
        mean_v=230.0,
        mean_lab_a=165.0,
        edge_sharpness=32.0,
        is_blurred=False,
        confidence=0.95,
    )
    det = MapPlayerDetection(
        state=MapPlayerLocateState.IN_VIEW,
        player_pos=(632.0, 352.0),
        name_text="Tester",
        orange_arrow=orange,
        confidence=0.95,
    )
    frame_res = MapPlayerLocateFrameResult(
        state=MapPlayerLocateState.IN_VIEW,
        primary=det,
        all_detections=(det,),
        candidate_plate_count=1,
        frame_width=1280,
        frame_height=720,
    )
    summary = _summarize_player_det(frame_res)
    assert summary["state"] == "in_view"
    assert summary["heading_deg"] == 90.0
    assert summary["cardinal8"] == "RIGHT"
    assert summary["is_blurred"] is False
