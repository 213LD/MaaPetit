"""Show recipe requirements while the user explores cooking recipes."""

from __future__ import annotations

import json
import re
import sys
import unicodedata
from typing import Any, cast

import cv2
from maa.custom_action import CustomAction

from maapetit.agent.cooking_vision import CookingVision
from maapetit.agent.daily.runtime import RESOURCE, Runtime
from maapetit.agent.game_view import DisplayProfile, hud_x, panel_x, parse_game_frame
from maapetit.agent.navigation.models import NavigationError
from maapetit.agent.navigation.controller import is_win32_controller_info
from maapetit.agent.recipe_survey import read_exploration_picker
from maapetit.agent.registration import agent_action
from maapetit.agent.zh_text import normalize_zh_recipe_name


TITLE_ROI = (475, 175, 195, 48)
APPLIANCES = {"pot": "煮锅", "oven": "烤箱", "juicer": "榨汁机"}
QUALITY = {"purple": "特优（紫色）", "gold": "顶级（金色）"}


def recipe_key(text: str) -> str:
    cleaned = re.sub(r"[^\w]", "", unicodedata.normalize("NFKC", text)).casefold()
    return normalize_zh_recipe_name(cleaned)


def recipe_card(recipe: dict[str, Any]) -> str:
    appliance = APPLIANCES.get(recipe["appliance"])
    header = recipe["name"] + (f"  ·  {appliance}" if appliance else "")
    note = recipe.get("note") or ""
    if not recipe["ingredients"]:
        return f"{header}\n{note or '暂无可确认的解锁资料'}"
    lines = [header]
    for slot in recipe["ingredients"]:
        quality = QUALITY.get(slot["quality"])
        lines.append(f"{slot['label']} ×1" + (f"  {quality}" if quality else ""))
    if "获得" in note or "解锁" in note:
        lines.append(note)
    return "\n".join(lines)


def overlay_frame(frame, profile):
    if frame is None or frame.ndim != 3 or not frame.size:
        return None
    try:
        viewport, valid = parse_game_frame(frame, profile)
    except NavigationError:
        return None
    if profile == DisplayProfile.FULLSCREEN or viewport.is_ultrawide or viewport.left > 0:
        # 21:9 frames are squeezed into the 1280x720 reference frame just like
        # 16:10 ones; a plain aspect check would reject them outright.
        return viewport.normalize(valid)
    height, width = frame.shape[:2]
    if abs(width / height - 16 / 9) > 0.025:
        return None
    if (width, height) == (1280, 720):
        return frame
    return cv2.resize(frame, (1280, 720), interpolation=cv2.INTER_AREA)


def dish_title_roi(roi, sx, sy, *, picker=False):
    """The picker header sits on the left HUD; the selected dish is on the centre panel."""
    x, y, w, h = roi
    left = hud_x(x, sx) if picker else panel_x(x, sx)
    top = round(y * sy)
    bottom = y + h if picker else round(360 + (y+h-360)*sy)
    return left, top, round(w*sx), bottom-top


def read_dish(
    runtime: Runtime, vision: CookingVision, frame, *, horizontal_scale: float = 1.0, vertical_scale: float = 1.0,
) -> str:
    normalized = overlay_frame(frame, runtime.display_profile)
    if normalized is None:
        return ""

    def read_roi(roi):
        x, y, width, height = dish_title_roi(
            roi, horizontal_scale, vertical_scale, picker=roi != TITLE_ROI)
        title = normalized[y:y + height, x:x + width]
        title = cv2.resize(title, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
        hits = runtime.ocr(frame=title, roi=(0, 0, title.shape[1], title.shape[0]))
        return max(hits, key=lambda hit: hit.score).text if hits else ""

    if vision.detect_explore_button(normalized):
        return cast(str, read_roi(TITLE_ROI))
    if vision.detect_cook_button(normalized):
        return cast(str, read_exploration_picker(read_roi))
    return ""


@agent_action("maapetit.recipe_hint")
class RecipeHintAction(CustomAction):
    def run(self, context, argv):
        return self.run_overlay(context)

    def run_overlay(self, context):
        runtime = Runtime(context)
        controller = runtime.controller
        info = controller.info
        if sys.platform != "win32" or not is_win32_controller_info(info):
            runtime.log("菜谱解锁提示需要连接 Windows 游戏窗口。")
            return False

        from maapetit.agent.recipe_hint_window import (
            Overlay, configure_dpi, game_exists, game_is_foreground, restore_dpi, service_messages,
        )

        recipes_path = RESOURCE / "data" / "cuisine_recipes.json"
        data = json.loads(recipes_path.read_text(encoding="utf-8"))
        recipes = {recipe_key(recipe["name"]): recipe for recipe in data}
        scale = {"value": 1.0, "vertical": 1.0}
        vision = CookingVision(horizontal_scale_fn=lambda: scale["value"], vertical_scale_fn=lambda: scale["vertical"])

        def read_text(crop):
            image = cv2.resize(crop, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
            hits = runtime.ocr(frame=image, roi=(0, 0, image.shape[1], image.shape[0]))
            return max(hits, key=lambda hit: hit.score).text if hits else ""

        hwnd = info["hwnd"]
        prev_dpi = configure_dpi()
        overlay = None
        previous = ""
        waiting = True
        try:
            overlay = Overlay()
            runtime.log("菜谱解锁提示已启动。请切到游戏并选择「待掌握」菜肴。")
            while not runtime.stopped and game_exists(hwnd):
                service_messages()
                if not game_is_foreground(hwnd):
                    overlay.hide()
                    previous = ""
                    runtime.sleep(0.15)
                    continue
                captured = controller.post_screencap().wait()
                raw = controller.cached_image if captured.succeeded else None
                if raw is not None:
                    try:
                        from maapetit.agent.game_view import require_game_frame
                        viewport = require_game_frame(raw, runtime.display_profile)
                        scale.update(value=viewport.horizontal_scale, vertical=viewport.vertical_scale)
                    except NavigationError:
                        scale.update(value=1.0, vertical=1.0)
                frame = overlay_frame(raw, runtime.display_profile) if raw is not None else None
                text = read_dish(runtime, vision, frame, horizontal_scale=scale["value"], vertical_scale=scale["vertical"])
                if waiting and not text and frame is not None and frame.size:
                    view = frame
                    capability_x = hud_x(1038, scale["value"])
                    capability_w = max(1, round((1153 - 1038) * scale["value"]))
                    if (vision.detect_cook_button(view) or vision.detect_explore_button(view)
                            or "烹饪能力" in recipe_key(read_text(
                                view[12:47, capability_x:capability_x + capability_w]
                            ))):
                        waiting = False
                    elif game_is_foreground(hwnd) and not runtime.stopped:
                        overlay.display(hwnd, "等待进入烹饪界面\n请打开烹饪界面并选择待掌握菜谱")
                        runtime.sleep(0.5)
                        continue
                if text:
                    waiting = False
                key = recipe_key(text)
                if key and key == previous and game_is_foreground(hwnd) and not runtime.stopped:
                    recipe = recipes.get(key)
                    overlay.display(hwnd, recipe_card(recipe) if recipe else f"{text}\n暂无匹配的本地配方")
                else:
                    overlay.hide()
                previous = key
                runtime.sleep(0.2)
        finally:
            if overlay is not None:
                overlay.close()
            restore_dpi(prev_dpi)
        return True
