"""Explore pending cooking cards through the visible Windows cooking UI."""
from uuid import uuid4
from maapetit.agent import diagnostics
from maapetit.agent.progress_overlay import progress_overlay
from maapetit.agent.recipe_history import history_path, load_names, save_names
from maapetit.agent.recipe_result import finish_cooking, RejectedIngredient, rejected_ingredient
from maapetit.agent.recipe_inventory import (
    FREE_SLOT_LIMIT, INVENTORY_TABS, QUALITY_KEYS, QUALITY_LABELS, SLOT_QUALITY, category_index, inventory_tabs,
    single_portion, usable_stock, within_reserve, slot_ranks, stack_count, batch_candidates, conflicting_plan, alternative_recipes,
)
from maapetit.agent.recipe_vision import (
    IngredientAtlas, _color_mask, inventory, verified_tray, selected_ingredients,
)
import json
import sys

import cv2
import numpy as np
from maa.custom_action import CustomAction

from .recipe_hint import APPLIANCES, RecipeHintAction, recipe_card, recipe_key
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.cooking_vision import CookingVision, normalize_cook_max_quality
from maapetit.agent.daily.runtime import RESOURCE, Runtime
from maapetit.agent.recipe_survey import read_exploration_picker
from maapetit.agent.registration import agent_action
from maapetit.paths import app_root


def tab_position(frame, current, target, free):
    """Return (y, is_arrow) for the moving category strip, in 720p coordinates."""
    top, bottom = (133, 596) if free else (215, 640)

    def arrow(y):
        hsv = cv2.cvtColor(frame[y-8:y+8, 56:76], cv2.COLOR_BGR2HSV)
        return cv2.countNonZero(_color_mask(hsv, (15, 32, 215), (42, 255, 255))) >= 90

    up, down = arrow(top), arrow(bottom)
    first = 180 if free else 252
    if up and not down:
        first = bottom - 29 - 7 * 65
    # The active icon has a 50 px dark surround. It moves with the strip.
    if current is not None:
        mask = _color_mask(frame[top:bottom, 33:95], (0, 30, 55), (75, 94, 123))
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for contour in contours:
            x, y, w, h = cv2.boundingRect(contour)
            if 44 <= w <= 55 and 44 <= h <= 55 and abs(x + w // 2 - 31) <= 4:
                first = top + y + h // 2 - current * 65
                break
    y = first + target * 65
    if y < top + 20:
        return (top, True) if up else None
    if y > bottom - 20:
        return (bottom, True) if down else None
    return y, False


def select_inventory_tab(rt, capture, read_category, target, free):
    if target not in range(0 if free else 1, len(INVENTORY_TABS)):
        return None
    frame = capture()
    for attempt in range(5):
        category = read_category(frame)
        current = category_index(category)
        if current == target:
            return frame
        point = tab_position(frame, current, target, free)
        if rt.stopped or point is None:
            break
        y, is_arrow = point
        if is_arrow:
            # The chevrons indicate overflow. The strip itself is draggable.
            direction = 1 if y < 300 else -1
            rt.swipe(64, 390, 64, 390 + direction * 178,
                     duration_ms=265, end_hold_ms=110, post_delay=.22)
            frame = capture()
            continue
        x = 63
        if attempt % 2 == 0 or not native_inventory_input(rt, x, y):
            if rt.stopped:
                return None
            rt.click(x, y)
        frame = capture()
        if category_index(read_category(frame)) == target:
            return frame
        rt.sleep(.2)
        frame = capture()
    if category_index(read_category(frame)) == target:
        return frame
    rt.log(f"未能切换到「{INVENTORY_TABS[target][0]}」，当前识别为「{read_category(frame)}」。")
    return None


TOOL_CENTERS = {"pot": 767, "oven": 856, "juicer": 945}


def open_appliance(frame):
    """Locate the small yellow checked circle on the expanded appliance menu."""
    for tool, center in TOOL_CENTERS.items():
        x = center + 35
        patch = frame[503:535, x-16:x+16]
        hsv = cv2.cvtColor(patch, cv2.COLOR_BGR2HSV)
        mask = _color_mask(hsv, (17, 110, 205), (35, 230, 255))
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for contour in contours:
            _, _, w, h = cv2.boundingRect(contour)
            if 24 <= w <= 31 and 24 <= h <= 31 and cv2.contourArea(contour) > 440:
                return tool
    return None


def prepare_appliance(rt, capture, appliance, tool):
    frame = capture()
    current = open_appliance(frame)
    if current is None and APPLIANCES[tool] not in appliance(frame):
        if not rt.click(827, 666):
            return False
        frame = capture()
        current = open_appliance(frame)
        if current is None:
            return False
    if current is not None and current != tool:
        if not rt.click(TOOL_CENTERS[tool], 550):
            return False
        frame = capture()
    if open_appliance(frame) is not None:
        # Some game builds keep the picker open after selecting a tool.
        if not rt.click(827, 666):
            return False
        frame = capture()
    return open_appliance(frame) is None and APPLIANCES[tool] in appliance(frame)


def inventory_thumb(frame):
    # The narrow list track sits to the right of the four ingredient columns.
    column = frame[135:657, 385, :3].astype(np.int16)
    target = np.array([184, 207, 212], dtype=np.int16)
    rows = np.flatnonzero(np.max(np.abs(column - target), axis=1) <= 9)
    if len(rows) >= 12 and rows[-1] - rows[0] < len(rows) + 8:
        return int(rows[0]) + 135, int(rows[-1]) + 135
    return None


class InventoryStalled(RuntimeError):
    """The list has not been fully searched."""


def native_inventory_input(rt, x, y, wheel=0):
    """Retry a missed category click or wheel tick in the foreground game via mouse_guard."""
    if sys.platform != "win32" or not isinstance(rt, Runtime) or rt.stopped:
        return False
    from maapetit.agent.navigation.controller import send_mouse
    import ctypes
    from ctypes import wintypes

    rt._foreground_guard(require_foreground=True)
    adapter = rt._foreground_input()
    viewport = rt._input_viewport()
    if not adapter.foreground():
        return False
    point = adapter._window_point_coords(*viewport.to_capture(x, y), ref_size=viewport.frame_size)
    if not point:
        return False
    _, sx, sy, _, _ = point
    u = adapter.user32
    with adapter._borrowed_cursor(sx, sy, enabled=True, lease_ms=900) as cursor_ok:
        if not cursor_ok:
            return False
        with adapter._per_monitor_dpi():
            rt.sleep(.08 if wheel else .18)
            pos = wintypes.POINT()
            if (rt.stopped or not adapter.foreground() or not u.GetCursorPos(ctypes.byref(pos))
                    or abs(pos.x - sx) > 3 or abs(pos.y - sy) > 3
                    or u.WindowFromPoint(pos) != adapter.hwnd):
                rt.log(f"鼠标未停在游戏目标位置，预期 ({sx}, {sy})，实际 ({pos.x}, {pos.y})。")
                return False
            cursor_ok.renew(600)
            ok = send_mouse(u, 0x0800, data=wheel) if wheel else adapter.click_mouse(0, seconds=.12)
    rt.sleep(.25 if wheel else .45)
    return ok


def scroll_inventory(rt, capture, frame, *, free=False, upward=False):
    """Advance only after seeing the thumb move in the requested direction."""
    thumb = inventory_thumb(frame)
    # Free cooking has a shorter panel. Its track ends at y=616, not y=656.
    top, bottom = (140, 616) if free else (213, 656)
    if not thumb:
        track = frame[216:624, 385, :3].astype(np.int16)
        if np.count_nonzero(np.max(np.abs(track - (204, 225, 228)), axis=1) <= 3) > 80:
            raise InventoryStalled("检测到食材滚动轨道，但未识别到滑块，尚未查完。")
        return frame if upward else None
    lo, hi = thumb
    if upward and lo <= top:
        return frame
    if not upward and hi >= bottom - 2:
        return None
    mid = (lo + hi) // 2
    step = max(10, int((hi - lo) * .68))
    end = top - 5 if upward else min(bottom, mid + step)
    dy = 120 if upward else -120
    # Four ticks leave at least one row of overlap at the reference scale.
    ticks = 8 if upward else 4
    attempts = [
        ("前台滚轮", lambda: native_inventory_input(rt, 204, 382, wheel=dy * ticks)),
        ("滚轮", lambda: rt.scroll(204, 382, dy=dy, steps=ticks, step_interval=.04, post_delay=.23)),
        ("拖动滑块", lambda: rt.swipe(385, mid, 385, end, duration_ms=450)),
        ("拖动列表", lambda: rt.swipe(237, 425, 237, 610 if upward else 240, duration_ms=520)),
    ]
    for method, move in attempts:
        if rt.stopped:
            raise InventoryStalled("已停止查找食材。")
        sent = move()
        if not sent:
            continue
        refreshed = capture()
        after = inventory_thumb(refreshed)
        # At an edge the thumb can briefly shrink before the list springs back.
        for attempt in range(3):
            if after and abs((after[1] - after[0]) - (hi - lo)) <= 4:
                if after != thumb or attempt:
                    break
            rt.sleep(.14)
            refreshed = capture()
            after = inventory_thumb(refreshed)
        if not after or abs((after[1] - after[0]) - (hi - lo)) > 4:
            raise InventoryStalled("食材滚动条发生异常变化，无法确认查找进度。")
        delta = after[0] - lo
        rt.log(f"食材列表{method}：滑块 {lo} → {after[0]}")
        if not upward and delta > (hi - lo + 1) * .88:
            raise InventoryStalled("食材滚动跨度过大，可能漏过一行，已停止查找。")
        if delta * (-1 if upward else 1) > 0:
            return refreshed
        if delta:
            raise InventoryStalled("食材列表向反方向移动，已停止查找。")
    raise InventoryStalled(f"食材列表未滚动（滑块 {lo}–{hi}），尚未查完。请保持游戏在前台，并检查运行权限。")


def inventory_pages(rt, capture, frame, free):
    for _ in range(48):
        thumb = inventory_thumb(frame)
        if not thumb or thumb[0] <= (140 if free else 213):
            break
        frame = scroll_inventory(rt, capture, frame, free=free, upward=True)
    else:
        raise InventoryStalled("食材列表未能回到顶部。")
    for _ in range(48):
        yield frame
        frame = scroll_inventory(rt, capture, frame, free=free)
        if frame is None:
            return
    raise InventoryStalled("食材列表未到底，已达到翻页上限。")


def finish_batch(rt, show, mode, reason, completed=0, skipped=0):
    """Keep the final summary visible while the overlay is still alive."""
    if rt.stopped:
        return False
    counts = f"解锁 {completed} 道 · 跳过 {skipped} 道"
    rt.log(f"{mode}正常结束：{reason}。{counts}。")
    message = f"{mode} · 已完成\n{reason}\n{counts}"
    for _ in range(20):
        if rt.stopped:
            return False
        show(message)
        rt.sleep(.25)
    return not rt.stopped


def remove_button(frame, center):
    """Confirm both the orange badge and its horizontal cream minus."""
    x, y = center
    x0, y0 = x + 6, y - 42
    patch = frame[y0:y-8, x0:x+43]
    mask = _color_mask(patch, (40, 90, 195), (100, 165, 255))
    for contour in cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]:
        left, top, w, h = cv2.boundingRect(contour)
        if not (23 <= w <= 31 and 19 <= h <= 27):
            continue
        cx, cy = left + w // 2, top + h // 2
        bar = patch[cy-1:cy+2, cx-5:cx+6]
        if cv2.countNonZero(_color_mask(bar, (160, 205, 220), (255, 255, 255))) >= 24:
            return x0 + cx, y0 + cy
    return None


def portion_confirmed(frame, lines, *, free, button, report, planned, allow_rare=False):
    """Free cooking shows one removable slot per unit instead of a batch counter.

    The caller already verified the tray contents and the appliance. Reject any
    partial or conflicting count, even when the selection looks correct.
    """
    if not button or not button.enabled or not report.allowed:
        return False
    if button.kind == "start_hq":
        if not allow_rare or not any(slot.rarity in ("purple", "gold") for slot in report.slots):
            return False
    elif button.kind != "start":
        return False
    if not free:
        return single_portion(lines)
    if any(line for line in lines) and not single_portion(lines):
        return False
    if not 1 <= planned <= FREE_SLOT_LIMIT or len(report.slots) != planned:
        return False
    badges = {remove_button(frame, slot.center) for slot in report.slots}
    return None not in badges and len(badges) == planned


def clear_ingredients(rt, vision, capture, frame):
    """Remove existing selections from the bottom up, rechecking after each click."""
    slots = vision.inspect_slots(frame).slots
    if not slots:
        return True
    rt.log(f"正在移除已放入的 {len(slots)} 份食材。")
    while slots:
        if rt.stopped or vision.detect_high_quality_warning(frame):
            return False
        point = remove_button(frame, slots[-1].center)
        if not point or not rt.click(*point):
            return False
        for _ in range(5):
            if rt.stopped:
                return False
            frame = capture()
            remaining = vision.inspect_slots(frame).slots
            if len(remaining) < len(slots):
                rt.sleep(.15)
                frame = capture()
                remaining = vision.inspect_slots(frame).slots
                if len(remaining) < len(slots):
                    slots = remaining
                    break
            rt.sleep(.15)
        else:
            return False
    rt.log("食材槽已清空，继续自动选料。")
    return True


CATALOG_COLUMNS = (97, 229, 360)
BRIGHT_CARD_BOUNDS = ((201, 232, 233), (245, 255, 255))
DIMMED_CARD_BOUNDS = ((124, 134, 137), (170, 180, 183))


def _locked_padlocks(frame) -> list[tuple[int, int]]:
    """Find padlock centres on the three columns of level-gated cards."""
    mask = _color_mask(frame[85:658, :430], (58, 98, 128), (76, 112, 146))
    padlocks: list[tuple[int, int]] = []
    for contour in cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]:
        x, y, w, h = cv2.boundingRect(contour)
        if not (14 <= w <= 23 and 17 <= h <= 26):
            continue
        cx = x + w // 2
        if min(abs(cx - col) for col in (99, 231, 362)) <= 4:
            padlocks.append((cx, y + 85 + h // 2))
    return padlocks


def _dimmed_frame_edges_ok(mask, x, y, w, h):
    """Require rectangular rim coverage so irregular grey background blobs cannot false-match."""
    box = mask[y:y+h, x:x+w]
    edges = (
        box[20:h-20, :6],
        box[25:h-20, w-6:],
        box[h-6:, 15:w-15],
        box[:6, 15:w-35],
    )
    return all(edge.size and cv2.countNonZero(edge) / edge.size >= 0.70 for edge in edges)


def _dimmed_catalog_cards(frame, bright=()) -> list[tuple[int, int]]:
    """Locate complete dimmed mastered cards, excluding bright cards and level-locked padlocks."""
    region = frame[85:658, :430]
    dimmed = _color_mask(region, *DIMMED_CARD_BOUNDS)
    padlocks: list[tuple[int, int]] | None = None
    cards: list[tuple[int, int]] = []
    for contour in cv2.findContours(dimmed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]:
        x, y, w, h = cv2.boundingRect(contour)
        if not (114 <= w <= 127 and 136 <= h <= 148):
            continue
        cx, cy = x + w // 2, y + 85 + 64
        if min(abs(cx - col) for col in CATALOG_COLUMNS) > 8:
            continue
        if any(abs(cx - bx) <= 12 and abs(cy - by) <= 12 for bx, by, *_ in bright):
            continue
        if not _dimmed_frame_edges_ok(dimmed, x, y, w, h):
            continue
        if padlocks is None:
            padlocks = _locked_padlocks(frame)
        if any(x <= px <= x + w and y + 85 <= py <= y + 85 + h for px, py in padlocks):
            continue
        cards.append((cx, cy))
    return sorted(cards, key=lambda c: (c[1] // 15, c[0]))


def catalog_cards(frame, *, include_dimmed=False):
    """Locate complete bright recipe cards; optionally include dimmed mastered cards."""
    region = frame[85:658, :430]
    mask = _color_mask(region, *BRIGHT_CARD_BOUNDS)
    cards = []
    for contour in cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]:
        x, y, w, h = cv2.boundingRect(contour)
        if not (114 <= w <= 127 and 136 <= h <= 148):
            continue
        cx, cy = x + w // 2, y + 85 + 64
        ribbon = frame[cy+45:cy+69, cx-52:cx+42]
        pending = cv2.countNonZero(_color_mask(ribbon, (125,130,45), (204,194,109))) > 750
        cards.append((cx, cy, pending))
    if include_dimmed:
        cards.extend((cx, cy, False) for cx, cy in _dimmed_catalog_cards(frame, cards))
    return sorted(cards, key=lambda c: (c[1] // 15, c[0]))


def card_selected(frame, x, y):
    edges = frame[y-52:y+36, x-66:x+67]
    mask = _color_mask(edges, (15,85,145), (95,165,226))
    return all(cv2.countNonZero(side) >= 100 for side in (mask[:, :8], mask[:, -8:]))


def card_image(frame, x, y):
    return frame[y-27:y+27, x-27:x+27].copy()


def same_card(first, second):
    score = cv2.matchTemplate(first, second[5:-5, 5:-5], cv2.TM_SQDIFF)
    return float(score.min()) < 44 * 44 * 3 * 5**2


def catalog_thumb(frame):
    """Find the translucent scroll thumb by contrast against both sides of its track."""
    strip = frame[86:658, 428:444, :3].astype(np.float32).mean(axis=2)
    left = strip[:, 4:7].mean(axis=1) - strip[:, :2].mean(axis=1)
    right = strip[:, 10:12].mean(axis=1) - strip[:, 14:].mean(axis=1)
    bright = (left > 3) & (right > 3) & (left + right > 36)
    mask = cv2.morphologyEx(bright.astype(np.uint8)[:, None], cv2.MORPH_CLOSE,
                            np.ones((12, 1), np.uint8))
    rows = np.flatnonzero(mask)
    runs = np.split(rows, np.flatnonzero(np.diff(rows) > 1) + 1)
    longest = max(runs, key=len)
    if len(longest) < 35:
        return None
    return int(longest[0]) + 86, int(longest[-1]) + 86


def locked_rows(frame):
    """Find padlocks centred on the three columns of level-gated cards."""
    return sorted(py for _, py in _locked_padlocks(frame))


def catalog_moved(before, after, down):
    first, last = catalog_thumb(before), catalog_thumb(after)
    if first and last and abs((first[1] - first[0]) - (last[1] - last[0])) <= 12:
        return (last[0] - first[0]) * (1 if down else -1) > 3
    # Ignore animated backgrounds, selection borders and incidental OCR changes.
    cards = catalog_cards(before, include_dimmed=True)
    if not cards:
        locks = locked_rows(before)
        other = locked_rows(after)
        return bool(locks) and (len(locks) != len(other) or any(
            abs(a - b) > 4 for a, b in zip(locks, other)))
    same = sum(same_card(card_image(before, x, y), card_image(after, x, y))
               for x, y, _ in cards)
    return same * 2 < len(cards)


def shift_catalog(rt, capture, frame, down):
    """Return the next page, or None at an edge or after a stalled movement."""
    thumb = catalog_thumb(frame)
    if rt.stopped or (thumb and (thumb[1] >= 651 if down else thumb[0] <= 94)):
        return None
    start, end = (535, 260) if down else (180, 562)
    rt.swipe(163, start, 163, end, duration_ms=310, end_hold_ms=120, post_delay=.25)
    current = capture()
    if catalog_moved(frame, current, down):
        return current
    # Retry only when the thumb positively shows there is still room to scroll.
    now = catalog_thumb(current)
    if (not rt.stopped and now and (now[1] < 651 if down else now[0] > 94)
            and native_inventory_input(rt, 230, 375, wheel=-480 if down else 480)):
        current = capture()
        if catalog_moved(frame, current, down):
            return current
    return None


def catalog_walk(rt, capture, frame, down):
    """Keep advancing while there is measurable progress, independent of list length."""
    furthest = None
    untracked = set()
    while not rt.stopped:
        thumb = catalog_thumb(frame)
        if thumb:
            position = thumb[0] if down else -thumb[0]
            if furthest is not None and position <= furthest:
                raise InventoryStalled("菜谱滚动位置未继续前进，保留原待掌握记录。")
            furthest = position
        else:
            # Detect cycles if the thumb disappears against a bright background.
            cards = catalog_cards(frame, include_dimmed=True)
            signature = tuple((x, y // 5, cv2.resize(card_image(frame, x, y), (4, 4)).tobytes())
                              for x, y, _ in cards) or tuple(locked_rows(frame))
            if signature in untracked:
                raise InventoryStalled("菜谱列表出现重复页面，保留原待掌握记录。")
            untracked.add(signature)
        yield frame
        if rt.stopped:
            return
        current = capture() if down else frame
        frame = shift_catalog(rt, capture, current, down)
        if frame is None:
            edge = catalog_thumb(current)
            if (not rt.stopped and edge and (edge[1] < 651 if down else edge[0] > 94)
                    and catalog_cards(current, include_dimmed=True)):
                raise InventoryStalled("菜谱滚动未到边界，保留原待掌握记录。")
            return


CATALOG_TABS = (("简单", "simple", 80), ("招牌", "signature", 282), ("宴客", "banquet", 336))


def category_locked(frame, read):
    # An entirely gated tab has a level message instead of the card grid.
    if catalog_cards(frame, include_dimmed=True) or locked_rows(frame):
        return False
    message = "".join(read(frame, (60, 360, 315, 50)))
    return "烹饪能力" in message and "级后解锁" in message


def settled_catalog(rt, capture, frame):
    """Wait for inertial scrolling to finish before taking card coordinates."""
    prev_cards = catalog_cards(frame, include_dimmed=True)
    prev_thumb = catalog_thumb(frame)
    for _ in range(5):
        if rt.stopped:
            raise InventoryStalled("已停止扫描。")
        rt.sleep(.10)
        fresh = capture()
        fresh_cards = catalog_cards(fresh, include_dimmed=True)
        fresh_thumb = catalog_thumb(fresh)
        if prev_cards == fresh_cards and prev_thumb == fresh_thumb:
            return fresh
        frame, prev_cards, prev_thumb = fresh, fresh_cards, fresh_thumb
    return frame


def scan_catalog(rt, vision, is_catalog, selected, pending, show, *, recipes=None,
                 records=None, read=None, on_record=None, missed=None):
    """In unlock mode, inspect only cards with a pending ribbon; dimmed mastered cards are never clicked. Only deduplicate by confirmed name, never by icon."""
    if records is None:
        records = {}

    def capture():
        frame = rt.capture()
        if rt.stopped or not is_catalog(frame):
            raise InventoryStalled("已离开菜谱列表，停止扫描。")
        return frame

    def inspect(cx, cy):
        # The food icon animates. Re-locate the cell by its frame, never by its pixels.
        reason = "未定位到完整卡片"
        for attempt in range(2):
            current = capture()
            cell = next(((x, y) for x, y, waiting in catalog_cards(current)
                         if (not pending or waiting) and abs(x - cx) <= 6 and abs(y - cy) < 60), None)
            if cell is None:
                rt.sleep(.15)
                continue
            x, y = cell
            if rt.stopped or not rt.click(x, y, post_delay=.32):
                reason = "点击未成功"
                continue
            rt.log(f"「{label}」第 {page} 屏第 {index} 张 · 已点击 ({x}, {y}) · 第 {attempt+1} 次")
            for check in range(2):
                if check:
                    rt.sleep(.18)
                current = capture()
                if not card_selected(current, x, y):
                    reason = "未确认选中边框"
                    continue
                name = selected(current)
                if not name or (recipes is not None and recipes.get(name, {}).get("category") != category):
                    reason = "未识别出本分类菜名"
                    continue
                if vision.detect_explore_button(current):
                    return name, True
                if vision.detect_cook_button(current):
                    return name, False
                reason = f"{name} 的制作或探索按钮未确认"
        rt.log(f"「{label}」第 {page} 屏第 {index} 张 ({cx}, {cy}) · {reason}")
        return None

    for tab, (label, category, x) in enumerate(CATALOG_TABS, 1):
        capture()
        title = (f"查找{label}待掌握菜谱" if pending else f"核对{label}菜谱") + f" · 分类 {tab}/3"
        show(title)
        if not rt.click(x, 50):
            raise InventoryStalled("未能切换菜谱分类。")
        first = capture()
        if read and category_locked(first, read):
            message = f"「{label}」分类尚未达到解锁等级，跳过整类。"
            rt.log(message)
            show(message)
            continue
        total = sum(r["category"] == category for r in (recipes or {}).values())
        found = {}
        locked = False
        for frame in catalog_walk(rt, capture, first, False):
            pass
        if rt.stopped:
            return
        for page, frame in enumerate(catalog_walk(rt, capture, frame, True), 1):
            frame = settled_catalog(rt, capture, frame)
            cards = catalog_cards(frame)
            dimmed = [] if cards else _dimmed_catalog_cards(frame)
            if not cards and not dimmed and len(locked_rows(frame)) < 2:
                rt.sleep(.25)
                frame = capture()
                cards = catalog_cards(frame)
                dimmed = [] if cards else _dimmed_catalog_cards(frame)
            if not cards:
                if dimmed:
                    if pending:
                        rt.log(f"「{label}」第 {page} 屏发现 0 张待掌握卡片。")
                        show(f"{title} · 第 {page} 屏\n本屏没有待掌握菜谱")
                    else:
                        rt.log(f"「{label}」第 {page} 屏仅检测到 {len(dimmed)} 张缺料灰暗卡片，跳过点击。")
                        show(f"{title} · 第 {page} 屏\n本屏仅含已掌握缺料菜谱，跳过")
                    continue
                if read and category_locked(frame, read):
                    locked = True
                    break
                if len(locked_rows(frame)) >= 2:
                    show(f"{title}\n本屏为等级锁定菜谱，跳过")
                    continue
                raise InventoryStalled(f"「{label}」第 {page} 屏未确认卡片或等级锁，停止扫描。")
            if pending:
                cards = [card for card in cards if card[2]]
                rt.log(f"「{label}」第 {page} 屏发现 {len(cards)} 张待掌握卡片。")
                if not cards:
                    show(f"{title} · 第 {page} 屏\n本屏没有待掌握菜谱")
                    continue
            for index, (cx, cy, _) in enumerate(cards, 1):
                show(f"{title} · 第 {page} 屏\n正在核对第 {index}/{len(cards)} 张 · 已记录 {len(found)} 道")
                result = inspect(cx, cy)
                if not result:
                    if missed is not None:
                        missed.append((label, page, index))
                    continue
                name, is_pending = result
                if name in records:
                    rt.log(f"「{label}」第 {page} 屏第 {index} 张 · {name} 已在本轮记录")
                    continue
                found[name] = records[name] = is_pending
                if on_record:
                    on_record(name, is_pending)
                status = "待掌握" if is_pending else "已掌握"
                count = sum(found.values())
                progress = (f"已找到 {count} 道待掌握菜谱" if pending else
                            f"已记录 {len(found)}/{total} · 已掌握 {len(found)-count} · 待掌握 {count}")
                show(f"{title} · 第 {page} 屏\n{name} · {status}\n{progress}")
                rt.log(f"「{label}」第 {page} 屏 · {name} · {status}（{len(found)}/{total}）")
                if is_pending == pending:
                    yield name
        if not rt.stopped:
            count = sum(found.values())
            summary = (f"{label} · 已记录 {len(found)}/{total} · 已掌握 {len(found)-count} · 待掌握 {count}"
                       if not locked else f"{label} · 分类未解锁")
            if pending and not locked:
                summary = f"{label} · 本轮找到 {count} 道待掌握菜谱"
            rt.log(summary)
            show(summary)


def back_to_catalog(rt, vision, name, header, is_catalog):
    """Only leave the same exploration picker. Never back out of unknown dialogs."""
    if rt.stopped:
        return False
    frame = rt.capture()
    if vision.detect_high_quality_warning(frame):
        return False
    if is_catalog(frame):
        return True
    if header(frame) != name or rt.stopped or not rt.click(1221, 40):
        return False
    for _ in range(8):
        if rt.stopped:
            return False
        if is_catalog(rt.capture()):
            return True
        rt.sleep(.2)
    return False


def scan_free_inventory(rt, capture, read_category, atlas, read, show, limit):
    """Visit each specific tab once, without a preliminary all-items pass."""
    allowed = set(atlas.names)
    stock = {}

    def scan(tab):
        label = INVENTORY_TABS[tab][0]
        show(f"自由烹饪 · 切换到「{label}」")
        first = select_inventory_tab(rt, capture, read_category, tab, True)
        if first is None:
            raise InventoryStalled(f"未能进入「{label}」。")
        for page_no, frame in enumerate(inventory_pages(rt, capture, first, True), 1):
            if category_index(read_category(frame)) != tab:
                raise InventoryStalled("盘点期间分类变化。")
            title = f"盘点「{label}」 · 第 {page_no} 屏"
            show(f"{title}\n识别可用食材 · 已记录 {len(stock)} 种")
            recent = []
            for rank, item, center in inventory(frame, atlas, allowed, limit=3):
                if rt.stopped:
                    raise InventoryStalled("已停止盘点。")
                count = stack_count(frame, center, read)
                if not count:
                    rt.log(f"{item} 数量未确认，跳过该格。")
                    continue
                if rank > limit:
                    quality = QUALITY_LABELS[rank]
                    show(f"{title}\n{item} ×{count} · {quality}跳过\n已记录 {len(stock)} 种可用食材")
                    continue
                key = (rank, item)
                # Avoid counting the same stack on overlapping pages twice.
                stock[key] = min(count, stock.get(key, count))
                recent.append(f"{item} ×{count} · {QUALITY_LABELS[rank]}")
                show("\n".join([title, f"正在核对：{recent[-1]}", *recent[-4:-1],
                                f"已记录 {len(stock)} 种可用食材"]))
            rt.log(f"{title}：" + ("、".join(recent) or "未发现可用食材"))
    for tab in range(1, len(INVENTORY_TABS)):
        if rt.stopped:
            raise InventoryStalled("已停止盘点。")
        try:
            scan(tab)
        except InventoryStalled as missing:
            raise InventoryStalled(f"「{INVENTORY_TABS[tab][0]}」盘点中断：{missing}") from missing
    return stock


def confirm_selection(frame, atlas, best, chosen, reserve, read, limit, before, initial=None):
    rank, name, (x, y) = best
    for quality, actual, center in selected_ingredients(frame, atlas, {name}, limit):
        if (quality, actual) != (rank, name) or max(abs(x-center[0]), abs(y-center[1])) > 4:
            continue
        count = stack_count(frame, center, read)
        return (count > 0 and count in (before, before - 1)
                and within_reserve(before, chosen, best[:2], reserve, initial))
    return False


def ingredient_missing(label, ingredient, ranks, observed):
    quality = "、".join(QUALITY_LABELS[i] for i in ranks)
    found = "、".join(sorted(observed)) or "无"
    return f"「{label}」未识别到{ingredient}（要求{quality}），同类已识别品质：{found}。请检查库存数字及保留量。"


def wait_for_cooking(rt, show, ready):
    waiting = None
    while not rt.stopped:
        frame = rt.capture()
        if rt.stopped:
            return False
        message = ready(frame)
        if not message:
            return True
        if waiting != message:
            rt.log(message.replace("\n", " "))
            waiting = message
        show(message)
        rt.sleep(.5)
    return False


def automatic_quality(params):
    """Enforce consent before selecting ingredients, even if the game never prompts."""
    requested = "white" if params.get("ordinary_only") is True else normalize_cook_max_quality(params.get("max_quality"))
    if params.get("confirm_rare") is not True and requested in ("purple", "gold"):
        return "blue"
    return requested


class _ExploreSession:
    def __init__(self, rt, params, show):
        self.rt = rt
        self.params = params
        self.show = show
        self.verify_entry = params.get("verify_entry") is True
        self.reserve = 1
        self.max_runs = 5
        self.runs = 0
        self.evidence = 0
        self.free_target = None
        self.mode = params.get("mode", "current")
        self.batch = self.mode == "catalog" and not params.get("one_dish")
        self.pending_batch = self.mode == "pending"
        self.max_quality = automatic_quality(params)
        self.limit = QUALITY_KEYS.index(self.max_quality)
        self.vision = None
        self.recipes = {}
        self.slots = {}
        self.unlocks = {}
        self.atlas = None
        self.failure_reason = ""
        self.unsafe = False
        self.submitted = False
        self.item_tabs = {}
        self.history_error = False
        self.reuse = False
        self.account = None
        self.pending_file = None
        self.attempts_file = None
        self.history = set()
        self.archived = set()
        self.attempted = set()
        self.records = {}
        self.missed = []

    def texts(self, frame, roi):
        return [recipe_key(h.text) for h in self.rt.ocr(frame=frame, roi=roi) if h.score >= .75]

    def enlarged_text(self, frame, roi):
        x, y, w, h = roi
        crop = cv2.resize(frame[y:y+h, x:x+w], None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
        return next(iter(self.texts(crop, (0, 0, w * 2, h * 2))), "")

    def selected(self, frame):
        name = next((n for n in self.texts(frame, (450, 173, 230, 51)) if n in self.recipes), None)
        if not name:
            name = self.enlarged_text(frame, (450, 173, 230, 51))
        return name if name in self.recipes else None

    def header(self, frame):
        assert self.vision is not None
        if not self.vision.detect_cook_button(frame):
            return None
        name = read_exploration_picker(lambda roi: self.enlarged_text(frame, roi))
        return name if name in self.recipes else None

    def free_screen(self, frame):
        return "退出自由烹饪" in self.texts(frame, (65, 654, 153, 44))

    def inventory_category(self, frame):
        roi = (99, 111, 145, 29) if self.free_target or self.batch else (99, 181, 145, 29)
        return self.enlarged_text(frame, roi)

    def is_catalog(self, frame):
        return "烹饪能力" in self.texts(frame, (1038, 12, 115, 35))

    def snapshot(self):
        if self.rt.stopped or self.evidence >= 5:
            return
        self.evidence += 1
        try:
            frame = self.rt.capture()
            if isinstance(frame, np.ndarray):
                from maapetit.agent.runtime_paths import data_directory

                path = data_directory(app_root()) / "debug" / "recipe_explore" / (uuid4().hex + ".jpg")
                diagnostics.save_image(path, frame, full_frame=True)
                self.rt.log(f"已保存隐藏 UID 的诊断图：{path.name}")
        except (ValueError, OSError, RuntimeError, cv2.error) as error:
            self.rt.log(f"诊断图保存失败：{type(error).__name__}")

    def stop(self, message, *, halt=False):
        self.unsafe |= halt
        self.failure_reason = message
        self.show(message)
        self.snapshot()
        self.rt.log(message)
        return False

    def unsupported_reason(self, dish):
        groups = self.slots.get(dish, [])
        recipe = self.recipes[dish]
        unlock = self.unlocks.get(dish)
        if unlock and "邻友" in unlock:
            return "需先获取食谱（邻友或任务解锁）"
        if not (groups and len(groups) == len(recipe["ingredients"]) and recipe["appliance"] in APPLIANCES and unlock):
            return "配方或解锁资料尚不完整"
        missing_qualities = [
            slot["quality"]
            for slot in recipe["ingredients"]
            if not slot_ranks(slot["quality"], self.limit)
        ]
        if missing_qualities:
            known = [SLOT_QUALITY.index(q) for q in missing_qualities if q in SLOT_QUALITY]
            if not known:
                return "配方食材品质定义不受支持"
            needed_rank = max(known)
            needed = QUALITY_LABELS[needed_rank]
            current = QUALITY_LABELS[self.limit]
            requested = (
                "white"
                if self.params.get("ordinary_only") is True
                else normalize_cook_max_quality(self.params.get("max_quality"))
            )
            requested_limit = QUALITY_KEYS.index(requested)
            configured = QUALITY_LABELS[requested_limit]
            rare_blocked = needed_rank >= 2 and self.params.get("confirm_rare") is not True
            if rare_blocked and requested_limit >= needed_rank:
                return f"需要{needed}食材，但未开启「允许自动消耗紫色及以上食材」（当前实际上限：{current}）"
            if rare_blocked:
                return f"需要{needed}食材，当前「食材品质上限」为{configured}且未开启「允许自动消耗紫色及以上食材」"
            return f"需要{needed}食材，当前「食材品质上限」为{configured}"
        return None

    def supported(self, dish):
        return self.unsupported_reason(dish) is None

    def free_capture(self):
        frame = self.rt.capture()
        if self.rt.stopped or not self.free_screen(frame):
            raise InventoryStalled("已离开自由烹饪，停止盘点。")
        return frame

    def enter_catalog(self):
        assert self.vision is not None
        frame = self.rt.capture()
        if self.rt.stopped:
            return False
        if self.is_catalog(frame):
            return True
        if self.free_screen(frame):
            if not clear_ingredients(self.rt, self.vision, self.free_capture, frame):
                return False
            if self.rt.stopped or not self.rt.click(36, 686):
                return False
        else:
            dish = self.header(frame)
            if not dish or not back_to_catalog(self.rt, self.vision, dish, self.header, self.is_catalog):
                return False
        return self.is_catalog(self.rt.capture())

    def enter_free(self):
        assert self.vision is not None
        frame = self.rt.capture()
        if self.free_screen(frame):
            return True
        picker = self.header(frame)
        if picker and not back_to_catalog(self.rt, self.vision, picker, self.header, self.is_catalog):
            return False
        if self.rt.stopped or not self.is_catalog(self.rt.capture()) or not self.rt.click(36, 686):
            return False
        return self.free_screen(self.rt.capture())

    def startup_prompt(self, frame):
        assert self.vision is not None
        if self.batch or self.pending_batch:
            if self.is_catalog(frame) or self.free_screen(frame) or self.header(frame):
                return ""
        else:
            if self.header(frame) or (self.vision.detect_explore_button(frame) and self.selected(frame)):
                return ""
            if self.is_catalog(frame) or self.free_screen(frame):
                return "等待选择菜谱\n请在普通烹饪中选中一道待掌握菜谱"
        return "等待进入烹饪界面\n请打开烹饪界面，识别后自动继续"

    def remember(self, name, waiting):
        if not waiting and name not in self.history:
            self.history.add(name)
            if self.account:
                try:
                    save_names(self.account, self.archived | self.history)
                except OSError as error:
                    raise InventoryStalled("无法保存已掌握菜谱，暂停以免重复制作。") from error

    def explore_one(self, plan=None, expected=None):
        rt, vision, show = self.rt, self.vision, self.show
        assert vision is not None and self.atlas is not None
        self.submitted = False
        frame = rt.capture()
        if self.free_target:
            if not self.free_screen(frame):
                if "切换至自由烹饪" not in self.texts(frame, (50, 650, 174, 53)):
                    return self.stop("请在菜谱列表或自由烹饪界面启动该模式。")
                if not rt.click(36, 686) or not self.free_screen(rt.capture()):
                    return self.stop("未确认已进入自由烹饪。")
        elif not self.header(frame) and not vision.detect_explore_button(frame):
            return self.stop("请在菜谱列表选中一道待掌握的菜谱。")
        name = self.free_target or self.header(frame)
        entry = None
        if not name:
            name = self.selected(frame)
            entry = vision.detect_explore_button(frame)
            if not name or not entry:
                return self.stop("请选中一道待掌握的菜谱后启动自动探索。")
        if expected and name != expected:
            return self.stop("菜谱选择发生变化，取消本次选料。", halt=True)
        rt.log(f"正在探索：{name}")
        recipe = self.recipes[name]
        groups = self.slots.get(name, [])
        reason = self.unsupported_reason(name)
        if reason:
            return self.stop(f"「{name}」无法自动探索：{reason}。")

        show(f"自由烹饪 · {name}" if self.free_target else f"正在进入「{name}」的选料页")
        if entry:
            current = rt.capture()
            fresh_entry = vision.detect_explore_button(current)
            if rt.stopped or not fresh_entry or self.selected(current) != name:
                return self.stop("当前选中菜谱有变化，已取消点击。")
            if not rt.click(*fresh_entry.click_point):
                return self.stop("点击「探索菜肴」未成功。")
        card = recipe_card(recipe) + f"\n食材上限 · {QUALITY_LABELS[self.limit]}"
        show(f"{card}\n正在检查厨具和食材")

        def capture():
            cur = rt.capture()
            matches_page = self.free_screen(cur) if self.free_target else self.header(cur) == name
            if rt.stopped or not matches_page:
                raise InventoryStalled("探索页面发生变化，停止操作。")
            return cur

        def appliance(cur):
            return self.texts(cur, (776, 650, 100, 43))

        frame = capture()
        if self.verify_entry:
            rt.log(f"已进入「{name}」的探索选料页。")
            return True
        if not clear_ingredients(rt, vision, capture, frame):
            return self.stop("未能确认食材槽已清空，本菜不再继续投料。", halt=True)
        tool = recipe["appliance"]
        if not prepare_appliance(rt, capture, appliance, tool):
            return self.stop("厨具切换或收起失败，请检查底部厨具选择栏。", halt=True)
        conflicts = alternative_recipes(name, self.recipes, self.slots) if self.free_target else []
        chosen = []
        initial_counts = {}
        for i, group in enumerate(groups):
            show(f"{card}\n正在寻找第 {i+1}/{len(groups)} 份食材")
            frame = capture()
            if len(vision.inspect_slots(frame).slots) != i:
                return self.stop("食材槽数量与本次选择不符。", halt=True)
            if plan:
                group = [plan[i][1]]
            ingredient = recipe["ingredients"][i]
            tabs = inventory_tabs(ingredient["accepts"])
            if not tabs:
                return self.stop(f"尚未配置「{ingredient['label']}」的食材分类。")
            best = None
            searched = []
            observed = set()
            ranks = slot_ranks(ingredient["quality"], self.limit)
            if plan:
                if plan[i][0] not in ranks:
                    return self.stop("库存计划与食材品质要求不一致。")
                ranks = (plan[i][0],)
                if len(tabs) > 1:
                    tabs = self.item_tabs.get(plan[i][1], tabs)
            active_tab = None
            active_label = ""
            def candidates_on(page):
                items = list(inventory(page, self.atlas, group, limit=3))
                observed.update(QUALITY_LABELS[r] for r, _, _ in items)
                return [item for item in items if item[0] in ranks and within_reserve(
                    stack_count(page, item[2], self.enlarged_text), chosen, item[:2], self.reserve, initial_counts.get(item[:2]))]

            for tab in tabs:
                label = INVENTORY_TABS[tab][0]
                show(f"{card}\n正在切换到「{label}」")
                frame = select_inventory_tab(rt, capture, self.inventory_category, tab, bool(self.free_target))
                if frame is None:
                    continue
                active_tab, active_label = tab, label
                searched.append(label)
                wanted = plan[i][1] if plan else ingredient["label"]
                show(f"{card}\n在「{label}」寻找{wanted} · {i+1}/{len(groups)}")
                rt.log(f"在「{label}」查找{ingredient['label']}。")
                best = min(candidates_on(frame), default=None)
                if best and (best[0] == ranks[0] or not inventory_thumb(frame)):
                    break
                for frame in inventory_pages(rt, capture, frame, bool(self.free_target)):
                    if category_index(self.inventory_category(frame)) != tab:
                        return self.stop("食材分类发生变化。", halt=True)
                    current = min(candidates_on(frame), default=None)
                    if current and (not best or current[0] <= best[0]):
                        best = current
                    if best and best[0] == ranks[0]:
                        break
                if best and best not in candidates_on(frame):
                    target_rank = best[0]
                    best = None
                    for frame in inventory_pages(rt, capture, frame, bool(self.free_target)):
                        if category_index(self.inventory_category(frame)) != tab:
                            return self.stop("食材分类发生变化。", halt=True)
                        best = min((item for item in candidates_on(frame)
                                    if item[0] == target_rank), default=None)
                        if best:
                            break
                if best:
                    break
            if not best and len(tabs) == 1 and searched:
                rt.sleep(.4)
                frame = capture()
                if category_index(self.inventory_category(frame)) != active_tab:
                    return self.stop("复查时食材分类发生变化。", halt=True)
                best = min(candidates_on(frame), default=None)
            if not best and len(tabs) == 1 and searched:
                show(f"{card}\n再次确认「{active_label}」中的{ingredient['label']}")
                rt.sleep(.4)
                frame = capture()
                if category_index(self.inventory_category(frame)) != active_tab:
                    return self.stop("复查时食材分类发生变化。", halt=True)
                best = min(candidates_on(frame), default=None)
            if not best and len(searched) != len(tabs):
                return self.stop(f"未能查完「{ingredient['label']}」的指定分类，请检查左侧分类栏。")
            if not best:
                return self.stop(ingredient_missing("、".join(searched), ingredient["label"], ranks, observed))
            confirmed = capture()
            if category_index(self.inventory_category(confirmed)) != active_tab or best not in candidates_on(confirmed):
                return self.stop("分类或食材位置已变化。", halt=True)
            before = stack_count(confirmed, best[2], self.enlarged_text)
            initial = initial_counts.setdefault(best[:2], before)
            if not within_reserve(before, chosen, best[:2], self.reserve, initial):
                return self.stop("库存变化或数量未确认。", halt=True)
            if best[0] > self.limit:
                return self.stop("食材超过本次自动投料上限。", halt=True)
            if rt.stopped or not rt.click(*best[2]):
                return self.stop("未能点击食材。", halt=True)
            after = capture()
            if not confirm_selection(after, self.atlas, best, chosen, self.reserve, self.enlarged_text, self.limit, before, initial):
                return self.stop(f"{best[1]} 选中标记、食材名称或库存未确认，取消制作。", halt=True)
            report = vision.inspect_slots(after, max_quality=self.max_quality)
            chosen.append(best[:2])
            if not verified_tray(after, self.atlas, report, chosen, self.limit):
                return self.stop("选料后未确认托盘食材名称、数量和品质。", halt=True)
            rt.log(f"已选第 {i+1} 份食材：{best[1]}（{QUALITY_LABELS[best[0]]}）")
        frame = capture()
        btn = vision.detect_cook_button(frame)
        report = vision.inspect_slots(frame, max_quality=self.max_quality)
        ranks_used = [rank for rank, _ in chosen]
        if (not btn or not btn.enabled or len(chosen) != len(groups)
                or not verified_tray(frame, self.atlas, report, chosen, self.limit) or APPLIANCES[tool] not in appliance(frame)):
            return self.stop("未确认制作条件。", halt=True)
        portions = self.texts(frame, (1000, 575, 240, 67))
        if not portions:
            portions = [self.enlarged_text(frame, (1060, 590, 155, 50))]
        if not portion_confirmed(frame, portions, free=bool(self.free_target), button=btn,
                                 report=report, planned=len(groups),
                                 allow_rare=self.params.get("confirm_rare") is True and self.limit >= 2):
            reason = "自由烹饪的投料数量或槽位标记未确认" if self.free_target else "未明确识别到「可烹饪1份」"
            return self.stop(f"{reason}，已取消制作。", halt=True)
        if self.free_target:
            rt.log(f"已核对自由烹饪单份配方，托盘共 {len(chosen)} 格，食材和品质均匹配。")
        if any(rank >= 2 for rank in ranks_used) and self.params.get("confirm_rare") is not True:
            return self.stop("未允许自动消耗紫色或金色食材。", halt=True)
        if self.runs >= self.max_runs or rt.stopped:
            return False
        if self.free_target and conflicting_plan(chosen, conflicts):
            return self.stop("这组食材可能做出其他菜肴，已停在制作前。")
        show(f"{card}\n投料 · " + "、".join(item for _, item in chosen))
        if rt.stopped or not rt.click(*btn.click_point):
            return self.stop("开始烹饪的点击未成功。", halt=True)
        self.submitted = True
        self.runs += 1
        rt.log(f"本次已提交 {self.runs}/{self.max_runs} 次制作。")
        if self.free_target and self.attempts_file is not None:
            self.attempted.add(name)
            try:
                save_names(self.attempts_file, self.attempted)
            except OSError:
                rt.log("未能保存尝试记录，结算后暂停。")
                self.history_error = True

        def returned(cur):
            if self.free_target:
                return self.free_screen(cur) or self.is_catalog(cur)
            return (self.is_catalog(cur) and self.selected(cur) == name
                    and vision.detect_cook_button(cur) and not vision.detect_explore_button(cur))

        def rejection(cur):
            message = self.enlarged_text(cur, (510, 164, 263, 35))
            return rejected_ingredient(message, APPLIANCES[tool], chosen)

        result = finish_cooking(rt, vision, name, self.texts, show, returned, bool(self.free_target),
                                allow_rare=self.params.get("confirm_rare") is True and self.limit >= 2 and any(r >= 2 for r in ranks_used),
                                check_rejection=rejection if self.free_target else None)
        if result is not True:
            return self.stop("制作结果未确认，停止继续投料。")
        if not self.free_target:
            self.remember(name, False)
        return result

    def _run_free_batch(self):
        rt, vision, show = self.rt, self.vision, self.show
        assert vision is not None and self.atlas is not None
        assert self.account is not None and self.pending_file is not None and self.attempts_file is not None
        if rt.stopped or not self.enter_free():
            return self.stop("请在自由烹饪界面启动批量解锁。")
        try:
            start = self.free_capture()
            if not clear_ingredients(rt, vision, self.free_capture, start):
                return self.stop("未能清空自由烹饪食材槽。")
            if self.verify_entry:
                return True
            rt.log(f"已记录掌握 {len(self.history)} 道，另有 {len(self.attempted)} 道已尝试，本次不重复制作。")
            stock = scan_free_inventory(rt, self.free_capture, self.inventory_category, self.atlas,
                                        self.enlarged_text, show, self.limit)
        except InventoryStalled as error:
            return self.stop(str(error))
        if not stock:
            return self.stop("未能确认可用库存，请检查食材识别和品质上限。")
        stock = usable_stock(stock, self.reserve)
        if not stock:
            return finish_batch(rt, show, "自由烹饪", f"每组保留 {self.reserve} 个后无可用食材")

        for dish, groups in self.slots.items():
            if dish not in self.recipes:
                continue
            for slot, group in zip(self.recipes[dish]["ingredients"], groups):
                tabs = inventory_tabs(slot["accepts"])
                if len(tabs) == 1:
                    for item in group:
                        self.item_tabs[item] = tabs
        completed = skipped = 0
        rt.log(f"盘点完成：{len(stock)} 种可用食材。综合菜谱和本地记录，排除 {len(self.history | self.attempted)} 道。")
        visible_categories = {category for _, category, _ in CATALOG_TABS}

        def eligible(name):
            return self.supported(name) and (
                self.recipes[name]["category"] not in visible_categories or self.records.get(name) is True
            )

        excluded = self.history | self.attempted
        oversized = sum(1 for name in self.recipes if name not in excluded and eligible(name)
                        and len(self.slots[name]) > FREE_SLOT_LIMIT)
        if oversized:
            rt.log(f"自由烹饪最多支持 {FREE_SLOT_LIMIT} 格，已跳过 {oversized} 道四格配方，可在普通菜谱中探索。")
        queue = batch_candidates(self.recipes, self.slots, stock, excluded, eligible, self.limit)
        if not queue:
            return finish_batch(rt, show, "自由烹饪", "当前库存和设置下无可解锁菜谱")
        rt.log(f"根据现有食材匹配到 {len(queue)} 道候选菜谱，逐道核对。")
        blocked = {}
        retried = set()
        for name, initial_plan in queue:
            if self.runs >= self.max_runs:
                return finish_batch(rt, show, "自由烹饪", "已达到本次制作上限", completed, skipped)
            if rt.stopped:
                return False
            plan = initial_plan
            tool = self.recipes[name]["appliance"]
            if any(stock[key] < plan.count(key) or key[1] in blocked.get(tool, ()) for key in plan):
                choices = batch_candidates(self.recipes, self.slots, stock, set(self.recipes) - {name}, eligible,
                                           self.limit, blocked=blocked)
                if not choices:
                    skipped += 1
                    continue
                plan = choices[0][1]
            self.free_target = name
            if not self.enter_free():
                return self.stop("未返回自由烹饪，暂停后续制作。")
            rt.log(f"自由烹饪「{name}」：" + "、".join(item for _, item in plan))
            try:
                result = self.explore_one(plan)
            except RejectedIngredient as error:
                self.snapshot()
                item = str(error)
                self.attempted.discard(name)
                try:
                    save_names(self.attempts_file, self.attempted)
                except OSError:
                    return self.stop("无法撤销被拒绝的制作记录，暂停选料。")
                blocked.setdefault(tool, set()).add(item)
                reason = f"{item}无法放入{APPLIANCES[tool]}"
                rt.log(f"「{name}」{reason}，已计入提交次数，未计入解锁。")
                show(f"{name} · {reason}\n清空槽位并重新配料")
                try:
                    if not clear_ingredients(rt, vision, self.free_capture, self.free_capture()):
                        return self.stop("未确认食材槽已清空，暂停选料。")
                except InventoryStalled as exc:
                    return self.stop(str(exc))
                if name not in retried:
                    retried.add(name)
                    choices = batch_candidates(self.recipes, self.slots, stock, set(self.recipes) - {name},
                                               eligible, self.limit, blocked=blocked)
                    if choices:
                        queue.append(choices[0])
                        rt.log(f"「{name}」已重新配料，排到本轮末尾再试一次。")
                        continue
                skipped += 1
                rt.log(f"「{name}」无可用替代或已重试，继续下一道。")
                continue
            except InventoryStalled as error:
                result = self.stop(str(error), halt=True)
            if rt.stopped:
                return False
            if not result:
                if self.unsafe or self.submitted:
                    return False
                if not self.free_screen(rt.capture()):
                    return self.stop("无法确认结算或当前界面，已停止继续投料。")
                skipped += 1
                rt.log(f"跳过「{name}」：{self.failure_reason}")
                continue
            for key in plan:
                stock[key] -= 1
            if self.history_error:
                return self.stop("无法保存本地尝试记录，请检查目录写入权限。")
            completed += 1
            self.history.add(name)
            self.attempted.discard(name)
            try:
                save_names(self.account, self.archived | self.history)
                save_names(self.attempts_file, self.attempted)
                save_names(self.pending_file, {n for n, waiting in self.records.items() if waiting} - self.history)
            except OSError:
                return self.stop("无法更新本地菜谱记录，暂停后续制作。")
        reason = "本轮候选已处理完" if skipped else "当前没有更多可解锁菜谱"
        return finish_batch(rt, show, "自由烹饪", reason, completed, skipped)

    def run(self):
        rt, params, show = self.rt, self.params, self.show
        try:
            self.reserve = int(str(params.get("reserve", 1)))
            self.max_runs = int(str(params.get("max_runs", 5)))
            if not (0 <= self.reserve <= 999 and 1 <= self.max_runs <= 999):
                raise ValueError
        except ValueError:
            rt.log("食材保留量或制作上限无效，已停止。")
            return False
        if params.get("confirm_rare") is not True:
            rt.log("未允许自动消耗高品质食材，跳过紫色和金色食材。")
        rt.log(f"本次食材品质上限：{QUALITY_LABELS[self.limit]}。")
        rt.log("开始批量自由烹饪。" if self.batch else "开始批量解锁菜谱。" if self.pending_batch else "开始单道制作。")
        self.vision = CookingVision()
        data = RESOURCE / "data"
        load = lambda file: json.loads((data / file).read_text(encoding="utf-8"))
        self.recipes = {r["name"]: r for r in load("cuisine_recipes.json")}
        self.slots = load("cuisine_slot_items.json")
        self.unlocks = load("cuisine_unlocks.json")
        self.atlas = IngredientAtlas(data / "cuisine_ingredient_icons.npz")

        try:
            if not wait_for_cooking(rt, show, self.startup_prompt):
                return False
            self.account = history_path("".join(self.texts(rt.capture(), (1140, 699, 128, 21))))
            if not self.account:
                self.account = history_path("".join(self.texts(rt.capture(), (1130, 695, 150, 25))))
            if self.account:
                self.pending_file = self.account.with_suffix(".pending.json")
                self.attempts_file = self.account.with_suffix(".attempts.json")
                try:
                    self.archived = load_names(self.account)
                    self.attempted = load_names(self.attempts_file) - self.archived
                except (ValueError, OSError) as error:
                    return self.stop(f"读取账号菜谱记录失败（{type(error).__name__}），暂停以免重复制作。")
                self.history = self.archived.copy()
                self.reuse = self.batch and self.pending_file.is_file() and params.get("rescan") is not True
                if self.reuse:
                    try:
                        waiting = load_names(self.pending_file) - self.history
                    except (ValueError, OSError) as error:
                        return self.stop(f"待掌握记录无法读取（{type(error).__name__}），请用批量解锁菜谱刷新。")
                    self.records = {name: True for name in waiting if name in self.recipes}
            elif self.batch:
                return self.stop("无法识别账号，不能核对制作历史，已暂停以免重复消耗。")
            else:
                rt.log("未识别账号，本次普通探索无法保存跨任务记录。")
            if not self.batch and not self.pending_batch:
                return self.explore_one() is True

            catalog = ()
            if self.reuse:
                message = f"复用当前账号菜谱 · 已掌握 {len(self.history)} 道 · 待掌握 {len(self.records)} 道"
                rt.log(message + "，跳过菜谱扫描。")
                show(message + "\n准备盘点食材")
            else:
                rt.log("仅点击带「待掌握」标记的菜谱。" if self.pending_batch else "逐张核对并刷新当前账号的菜谱记录。")
                if not self.enter_catalog():
                    return self.stop("无法确认普通菜谱界面，停止批量操作。")
                catalog = scan_catalog(rt, self.vision, self.is_catalog, self.selected, self.pending_batch, show,
                                       recipes=self.recipes, records=self.records, read=self.texts,
                                       on_record=self.remember, missed=self.missed)
            completed = skipped = 0
            if self.pending_batch:
                for dish in catalog:
                    reason = self.unsupported_reason(dish)
                    if reason:
                        skipped += 1
                        rt.log(f"跳过「{dish}」：{reason}。")
                        continue
                    try:
                        result = self.explore_one(expected=dish)
                    except InventoryStalled as error:
                        result = self.stop(str(error), halt=True)
                    if self.unsafe or (self.submitted and result is not True):
                        return False
                    if result is True:
                        completed += 1
                        if self.runs >= self.max_runs:
                            return finish_batch(rt, show, "批量解锁", "已达到本次制作上限", completed, skipped)
                        continue
                    rt.log(f"跳过「{dish}」：{self.failure_reason}")
                    show(f"跳过「{dish}」\n{self.failure_reason}")
                    if not back_to_catalog(rt, self.vision, dish, self.header, self.is_catalog):
                        return self.stop("未确认已返回菜谱列表，停止继续选料。")
                    skipped += 1
            elif not self.reuse:
                for _ in catalog:
                    pass
            if rt.stopped:
                return False
            if self.missed:
                return self.stop(f"有 {len(self.missed)} 张卡片未核实，未覆盖待掌握清单，请重新扫描。")
            if not self.reuse and self.account and self.pending_file is not None:
                remaining = {name for name, waiting in self.records.items() if waiting} - self.history
                try:
                    save_names(self.account, self.archived | self.history)
                    save_names(self.pending_file, remaining)
                except OSError as error:
                    return self.stop(f"保存本轮菜谱记录失败（{type(error).__name__}）。")
                rt.log(f"已保存本次核对的 {len(self.records)} 道菜谱，仍待掌握 {len(remaining)} 道。")
            if self.pending_batch:
                reason = "本轮待掌握菜谱已处理完" if completed or skipped else "未发现待掌握菜谱"
                return finish_batch(rt, show, "批量解锁", reason, completed, skipped)
        except InventoryStalled as error:
            return self.stop(str(error))
        except (ValueError, OSError) as error:
            return self.stop(f"菜谱扫描中断（{type(error).__name__}）：{error}")

        return self._run_free_batch()


@agent_action("maapetit.recipe_explore")
class RecipeExploreAction(CustomAction):
    def run(self, context, argv):
        params = parse_custom_param(argv.custom_action_param)
        if params.get("mode") not in ("catalog", "pending", "current"):
            from maapetit.agent.telemetry import record_task_metrics

            record_task_metrics(mode="hint_overlay")
            return RecipeHintAction().run_overlay(context)
        # Sequential pipeline overrides replace custom_action_param as a whole.
        # Use attach for the independent quality selector so it cannot reset the mode.
        node = context.get_node_data(argv.node_name) or {}
        settings = node.get("attach") or {}
        for key in ("max_quality", "reserve", "max_runs", "confirm_rare", "rescan"):
            if key in settings:
                params = {**params, key: settings[key]}
        rt = Runtime(context)
        with progress_overlay(rt) as show:
            return self.explore(rt, params, show)

    def explore(self, rt, params, show):
        from maapetit.agent.telemetry import record_task_metrics

        session = _ExploreSession(rt, params, show)
        try:
            return session.run()
        finally:
            record_task_metrics(
                mode=session.mode,
                max_quality=session.max_quality,
                runs=session.runs,
                new_unlocked=max(0, len(session.history) - len(session.archived)),
                reused_catalog=session.reuse,
                missed_cards=len(session.missed),
                stop_reason=session.failure_reason or ("manual_stop" if rt.stopped else ""),
            )
