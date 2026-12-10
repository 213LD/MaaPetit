"""Universal radial tool-wheel (`Tab`) switcher for 《星布谷地》(Petit Planet).

Supports equipping any of the core field tools (`axe`, `bug_net`, `fishing_rod`,
`tongs`, `shovel`, `watering_can`, `bare_hands`) even when the player has
rearranged their radial tool wheel slots:
- For `fishing_rod`, delegates directly to `ensure_fishing_rod_equipped` so its
  skin-independent bottom-right HUD fast-path and active-cast recovery remain intact.
- For all other tools, checks a session-cached slot angle first (starting from the
  default clockwise layout), verifies the hovered slot via radial tooltip OCR, and
  sweeps all 8 radial slots (`45°` increments at `R = 154 px` around `(640, 360)`)
  if the player customized their wheel order.
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any

import cv2
import numpy as np

from maapetit.agent.fishing_vision import (
    FishingVision,
    WHEEL_BADGE_ROI,
    WHEEL_CENTER_XY,
    _resolve_tool_ring_vk,
    dismiss_fishing_blocking_popup,
    ensure_fishing_rod_equipped,
)
from maapetit.agent.navigation.controller import relative_camera

VK_R = 0x52
WHEEL_RADIUS_PX = 154
WHEEL_TOOLTIP_ROI = (350, 75, 580, 550)


@dataclass(frozen=True)
class ToolSpec:
    key: str
    default_clock_deg: float  # 0° = 12 o'clock, clockwise positive
    keywords: tuple[str, ...]


TOOL_SPECS: dict[str, ToolSpec] = {
    "fishing_rod": ToolSpec("fishing_rod", 0.0, ("钓竿", "鱼竿", "Fishing Rod", "Rod")),
    "bug_net": ToolSpec("bug_net", 45.0, ("捕虫网", "虫网", "捕虫", "Bug Net", "Net")),
    "tongs": ToolSpec("tongs", 90.0, ("赶海钳", "海钳", "钳", "Tongs")),
    "axe": ToolSpec("axe", 135.0, ("镐斧", "斧头", "镐", "斧", "Axe", "Pickaxe")),
    "shovel": ToolSpec("shovel", 180.0, ("铲子", "铁铲", "铲", "Shovel")),
    "watering_can": ToolSpec("watering_can", 225.0, ("洒水桶", "水桶", "水壶", "浇水", "Watering")),
    "roller": ToolSpec("roller", 270.0, ("滚筒刷", "滚筒", "涂地", "Roller")),
    "bare_hands": ToolSpec("bare_hands", 315.0, ("空手", "收起", "徒手", "Empty", "Hands")),
}

ALL_WHEEL_SLOTS_DEG: tuple[float, ...] = (0.0, 45.0, 90.0, 135.0, 180.0, 225.0, 270.0, 315.0)


def slot_xy_for_angle(clock_deg: float, *, radius: float = WHEEL_RADIUS_PX) -> tuple[int, int]:
    """Convert clockwise clock angle (`0°` = 12 o'clock) to `1280x720` screen coordinates."""
    rad = math.radians(float(clock_deg))
    cx, cy = WHEEL_CENTER_XY
    sx = int(round(cx + radius * math.sin(rad)))
    sy = int(round(cy - radius * math.cos(rad)))
    return (max(80, min(1200, sx)), max(60, min(660, sy)))


def _slot_label_rois(slot_xy: tuple[int, int]) -> tuple[tuple[int, int, int, int], ...]:
    sx, sy = slot_xy
    local_above = (max(0, sx - 95), max(0, sy - 105), 190, 90)
    local_around = (max(0, sx - 100), max(0, sy - 70), 200, 140)
    center_box = (500, 275, 280, 170)
    return (local_above, local_around, center_box)


def matches_tool_ocr(runtime: Any, frame: np.ndarray | None, spec: ToolSpec, slot_xy: tuple[int, int]) -> bool:
    """Return True if OCR near the hovered wheel slot or center hub matches `spec.keywords`."""
    if frame is None or not callable(getattr(runtime, "find_text", None)):
        return False
    for roi in _slot_label_rois(slot_xy):
        try:
            if runtime.find_text(spec.keywords, roi=roi, frame=frame) is not None:
                return True
        except Exception:
            continue
    return False


def is_tool_wheel_open(runtime: Any, frame: np.ndarray | None, vision: FishingVision | None = None) -> bool:
    """Detect whether the `Tab` radial tool wheel overlay is currently open."""
    if frame is None or getattr(frame, "ndim", 0) != 3:
        return False
    if callable(getattr(runtime, "find_text", None)):
        try:
            if runtime.find_text(("工具焕新", "工具换新", "工具"), roi=WHEEL_BADGE_ROI, frame=frame) is not None:
                return True
        except Exception:
            pass
    if vision is not None and callable(getattr(vision, "find_wheel_rod_slot", None)):
        try:
            if vision.find_wheel_rod_slot(frame) is not None:
                return True
        except Exception:
            pass
    # Visual fallback: radial wheel dims the outer frame and renders a bright circular ring around (640, 360).
    h, w = frame.shape[:2]
    if h >= 600 and w >= 1000:
        img = frame if (h, w) == (720, 1280) else cv2.resize(frame, (1280, 720), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(img[160:560, 440:840], cv2.COLOR_BGR2HSV)
        bright_cards = (hsv[:, :, 1] <= 75) & (hsv[:, :, 2] >= 210)
        ratio = float(np.mean(bright_cards))
        if 0.045 <= ratio <= 0.42:
            return True
    return False


class ToolWheelTracker:
    """Session-scoped tool state & custom wheel-slot angle cache."""

    def __init__(self, fishing_vision: FishingVision | None = None):
        self.fishing_vision = fishing_vision or FishingVision()
        self.current_tool: str | None = None
        self.learned_angles: dict[str, float] = {}

    def invalidate(self) -> None:
        self.current_tool = None

    def candidate_angles(self, tool_key: str) -> list[float]:
        spec = TOOL_SPECS[tool_key]
        ordered: list[float] = []
        if tool_key in self.learned_angles:
            ordered.append(self.learned_angles[tool_key])
        if spec.default_clock_deg not in ordered:
            ordered.append(spec.default_clock_deg)
        for deg in ALL_WHEEL_SLOTS_DEG:
            if deg not in ordered:
                ordered.append(deg)
        return ordered

    def ensure_equipped(
        self,
        runtime: Any,
        adapter: Any,
        tool_key: str,
        *,
        frame: np.ndarray | None = None,
        force: bool = False,
        max_attempts: int = 2,
    ) -> bool:
        """Equip `tool_key` via `R` (for `bare_hands`) or the `Tab` radial tool wheel."""
        if tool_key not in TOOL_SPECS:
            raise ValueError(f"Unknown tool_key: {tool_key!r}")

        if tool_key == "fishing_rod":
            ok = ensure_fishing_rod_equipped(
                runtime, adapter, self.fishing_vision, frame=frame, max_attempts=max_attempts
            )
            if ok:
                self.current_tool = "fishing_rod"
            return ok

        if not force and self.current_tool == tool_key:
            curr = runtime.capture() if frame is None else frame
            if curr is None or not getattr(self.fishing_vision, "tool_tab_ready", False) or self.fishing_vision.is_tool_visible(curr):
                return True

        if tool_key == "bare_hands":
            if runtime.press_key(VK_R, post_delay=0.28):
                self.current_tool = "bare_hands"
                return True

        curr = runtime.capture() if frame is None else frame
        if (
            curr is not None
            and getattr(self.fishing_vision, "tool_tab_ready", False)
            and not self.fishing_vision.is_tool_visible(curr)
            and callable(getattr(runtime, "ocr", None))
        ):
            cleared, refreshed = dismiss_fishing_blocking_popup(runtime, curr)
            if cleared and refreshed is not None:
                curr = refreshed

        spec = TOOL_SPECS[tool_key]
        tool_vk = _resolve_tool_ring_vk(runtime)
        vscale = max(0.5, float(getattr(runtime, "capture_vertical_scale", 1.0) or 1.0))
        angles = self.candidate_angles(tool_key)

        for _attempt in range(max(1, int(max_attempts))):
            if getattr(runtime, "stopped", False):
                return False
            if callable(getattr(adapter, "check", None)):
                adapter.check()

            tab_held = False
            selected = False
            try:
                if adapter.controller.post_key_down(tool_vk).wait().succeeded:
                    adapter.held.add(tool_vk)
                    tab_held = True
                runtime.sleep(0.28)
                wheel_frame = runtime.capture()
                if not is_tool_wheel_open(runtime, wheel_frame, self.fishing_vision):
                    runtime.sleep(0.20)
                    wheel_frame = runtime.capture()

                has_ocr = callable(getattr(runtime, "find_text", None))
                # Probe candidate angles; if OCR is available, verify tooltip text so custom
                # wheel arrangements are discovered automatically.
                probe_list = angles if has_ocr else angles[:1]
                for idx, deg in enumerate(probe_list):
                    if getattr(runtime, "stopped", False):
                        return False
                    slot_xy = slot_xy_for_angle(deg)
                    vx = int(slot_xy[0] - WHEEL_CENTER_XY[0])
                    vy = int(round((slot_xy[1] - WHEEL_CENTER_XY[1]) / vscale))
                    relative_camera(runtime.controller, vx, vy)
                    runtime.sleep(0.13)
                    if callable(getattr(runtime, "move", None)):
                        runtime.move(*slot_xy)
                        runtime.sleep(0.10)
                    if not has_ocr:
                        selected = True
                        self.learned_angles[tool_key] = deg
                        break
                    chk = runtime.capture()
                    if matches_tool_ocr(runtime, chk, spec, slot_xy):
                        selected = True
                        self.learned_angles[tool_key] = deg
                        break
                    # Return pointer to center before probing the next radial slot.
                    if idx + 1 < len(probe_list):
                        if callable(getattr(runtime, "move", None)):
                            runtime.move(*WHEEL_CENTER_XY)
                        else:
                            relative_camera(runtime.controller, -vx, -vy)
                        runtime.sleep(0.06)

                # If OCR missed due to font/background overlap, fall back cleanly to the primary slot.
                if not selected:
                    primary_deg = angles[0]
                    slot_xy = slot_xy_for_angle(primary_deg)
                    vx = int(slot_xy[0] - WHEEL_CENTER_XY[0])
                    vy = int(round((slot_xy[1] - WHEEL_CENTER_XY[1]) / vscale))
                    relative_camera(runtime.controller, int(round(vx * 1.25)), int(round(vy * 1.25)))
                    if callable(getattr(runtime, "move", None)):
                        runtime.move(*slot_xy)
                    runtime.sleep(0.12)
                    selected = True
            finally:
                if tab_held:
                    adapter.release_key(tool_vk)
                    runtime.sleep(0.22)

            if selected:
                # If the game is configured for toggle-mode tool wheel, a left-click confirms & closes it.
                post_frame = runtime.capture()
                if post_frame is not None and is_tool_wheel_open(runtime, post_frame, self.fishing_vision):
                    slot_xy = slot_xy_for_angle(self.learned_angles.get(tool_key, spec.default_clock_deg))
                    runtime.click(slot_xy[0], slot_xy[1], post_delay=0.22)
                self.current_tool = tool_key
                return True

        return False
