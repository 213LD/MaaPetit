"""Collect unlocked handbook names from 万象收藏 in memory; the client merges progress.

Based on the prototype by @BDDTLEG1, refactored for current MaaPetit runtime paths,
multi-aspect viewports (16:9, 16:10 fullscreen, 21:9 ultrawide), and selective section sync.
"""

from __future__ import annotations

from collections.abc import Iterable
import json
import os
import re
import time
from uuid import uuid4

import cv2
import numpy as np
from maa.custom_action import CustomAction
from maa.define import OCRResult

from maapetit.agent.claim_assist import dismiss_encyclopedia_reward, has_reward_popup
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.creature_catalog import lookup_creature
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.game_view import GameViewport, REFERENCE_VIEWPORT
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation.models import GameWindowClosed
from maapetit.agent.registration import agent_action
from maapetit.agent.runtime_paths import data_directory
from maapetit.agent.task_control import TaskStopped
from maapetit.agent.zh_text import normalize_zh_ocr, normalize_zh_recipe_name, to_simplified
from maapetit.paths import app_root

# duration (ms), settling time (s), swipe distance in uniform 1280-wide UI pixels
SPEEDS = ((650, 1.0, 176), (500, 0.72, 176), (350, 0.42, 148), (200, 0.20, 108))
STABLE_DELTA = 2.5
# A mostly locked page can move by a full row with a low median difference.
# Check its left-hand group markers before dropping a frame as a duplicate.
BOUNDARY_REPEATS = 3
MIN_OVERLAP_SCORE = 0.85

# (section_key, zh_label, fallback_ref_x, fallback_ref_y, home_ocr_roi, tabs)
# Each tab: (tab_key, zh_title_keyword, top_pill_ref_x_or_0)
SECTIONS = (
    (
        "creature",
        "生物",
        602,
        522,
        (460, 440, 280, 160),
        (("fish", "水生", 582), ("land", "陆地", 640), ("star", "海岸", 696)),
    ),
    (
        "plant",
        "植物",
        588,
        223,
        (440, 150, 280, 160),
        (("crop", "作物", 555), ("flower", "花", 612)),
    ),
    (
        "dishes",
        "菜肴",
        998,
        557,
        (860, 470, 280, 170),
        (("dishes", "菜肴", 0),),
    ),
)
CREATURE_TABS = frozenset(tab for key, *_, tabs in SECTIONS if key == "creature" for tab, _, _ in tabs)
VALID_SECTION_KEYS = frozenset(section[0] for section in SECTIONS)
TAB_LABELS = {
    tab_key: tab_label
    for _, _, _, _, _, tabs in SECTIONS
    for tab_key, tab_label, _ in tabs
}
SUBPAGE_KEYWORDS = (
    "生物",
    "植物",
    "菜肴",
    "家具",
    "服饰",
    "杂物",
    "水生",
    "陆地",
    "海岸",
    "作物",
    "花",
)


def _expected_matches(text: str, expected: str | tuple[str, ...]) -> bool:
    compact = text.replace(" ", "")
    if isinstance(expected, tuple):
        return any(token in compact for token in expected)
    return expected in compact


def album_sync_cache_path():
    """Cache path aligned with Rust `get_app_data_dir()/cache/album-sync.json`."""
    return data_directory(app_root()) / "cache" / "album-sync.json"


def to_uniform_ui(frame: Frame, viewport: GameViewport | None = None) -> Frame:
    """Restore uniform 1:1 1280-wide UI coordinates from normalized 1280x720 frames.

    - 16:9 (`vertical_scale == 1`, `horizontal_scale == 1`): unchanged `1280x720`.
    - 16:10 (`vertical_scale < 1`, e.g. 0.90): expands height to `1280x800` so vertical
      row pitches (194/198), anchor circles (31x30), and glyph aspect ratios match 16:9.
    - 21:9 (`horizontal_scale < 1`, e.g. 0.744): expands width back to `1280/horizontal_scale`
      and crops the centred `1280x720` encyclopedia panel band.
    """
    vp = viewport or REFERENCE_VIEWPORT
    h, w = frame.shape[:2]
    if vp.horizontal_scale < 0.999:
        expanded_w = max(w, int(round(w / vp.horizontal_scale)))
        expanded = cv2.resize(frame, (expanded_w, h), interpolation=cv2.INTER_LINEAR)
        left = max(0, (expanded_w - 1280) // 2)
        return expanded[:, left : left + 1280].copy()
    if vp.vertical_scale < 0.999:
        expanded_h = max(h, int(round(h / vp.vertical_scale)))
        return cv2.resize(frame, (w, expanded_h), interpolation=cv2.INTER_LINEAR)
    return frame


def header_crop(norm_frame: Frame, viewport: GameViewport | None = None) -> Frame:
    """Slice the top-left HUD title bar from a normalized 1280x720 frame.

    Using the normalized frame with `vp.hud_roi(...)` keeps the header anchored on
    the left screen edge on 21:9 ultrawide (where `to_uniform_ui()` crops the left
    HUD margin away).
    """
    vp = viewport or REFERENCE_VIEWPORT
    hx, hy, hw, hh = vp.hud_roi((10, 10, 250, 58))
    vs = vp.vertical_scale
    y0 = max(0, int(round(hy * vs)))
    y1 = min(norm_frame.shape[0], max(y0 + 1, int(round((hy + hh) * vs))))
    x0 = max(0, hx)
    x1 = min(norm_frame.shape[1], max(x0 + 1, hx + hw))
    return norm_frame[y0:y1, x0:x1].copy()


def _is_windows_sharing_error(exc: OSError) -> bool:
    if isinstance(exc, PermissionError):
        return True
    return getattr(exc, "winerror", None) in (5, 32)


def difference(a: Frame, b: Frame) -> float:
    if a.shape != b.shape:
        raise ValueError("扫描期间游戏窗口尺寸发生变化，请保持窗口大小稳定后重试。")
    bot = a.shape[0] - 110
    span = bot - 100
    rows = 30
    trim = (span // rows) * rows
    if trim <= 0 or a.shape[1] < 1180:
        return float(cv2.absdiff(a, b).mean())
    diff = cv2.absdiff(a[100 : 100 + trim, 90:1180, 1], b[100 : 100 + trim, 90:1180, 1])
    return float(np.median(diff.reshape(rows, trim // rows, -1).mean(axis=(1, 2))))


def unchanged(previous: Frame, current: Frame) -> bool:
    if difference(previous, current) >= STABLE_DELTA:
        return False
    bot = previous.shape[0] - 110
    markers = cv2.absdiff(previous[100:bot, 75:235, 1], current[100:bot, 75:235, 1])
    return int(np.count_nonzero(markers > 60)) < 140


def join_frames(frames: list[Frame]) -> Frame:
    """Stitch sequential uniform-UI frames vertically via multi-band overlap matching."""
    if not frames:
        raise ValueError("未捕获到有效图鉴画面。")
    h = frames[0].shape[0]
    top_cut = 90
    bot_cut = h - 110
    max_shift = bot_cut - top_cut
    tpl_h = 140
    previous = frames[0]
    strips = [previous[:bot_cut]]
    for frame in frames[1:]:
        if frame.shape != previous.shape:
            raise ValueError("扫描期间游戏窗口尺寸发生变化，请保持窗口大小稳定后重试。")
        if unchanged(previous, frame):
            continue
        best_score = -1.0
        best_shift = 0
        best_near_dup_score = -1.0
        band2_tested = False
        band2_near_dup_score = -1.0
        # Try bottom band first; fall back to an upper band if the bottom band is sparse/blank.
        for band_idx, tpl_bot in enumerate((bot_cut, bot_cut - 140)):
            tpl_top = tpl_bot - tpl_h
            if tpl_top < top_cut:
                continue
            tpl = previous[tpl_top:tpl_bot, 90:1170]
            if float(tpl.std()) < 3.5:
                continue
            if band_idx == 1:
                band2_tested = True
            scores = cv2.matchTemplate(
                frame[top_cut:bot_cut, 90:1170],
                tpl,
                cv2.TM_CCOEFF_NORMED,
            )
            # Scan reversed so exact periodic ties prefer the smaller physical scroll
            # rather than jumping multiple identical locked rows at once.
            _, score, _, (_, rev_y) = cv2.minMaxLoc(scores[::-1])
            y = (scores.shape[0] - 1) - int(rev_y)
            score_f = float(score)
            shift = int((tpl_top - top_cut) - y)
            if 3 <= shift < max_shift:
                if score_f > best_score:
                    best_score, best_shift = score_f, shift
                if score_f >= 0.90:
                    break
            elif -120 <= shift <= 2:
                if score_f > best_near_dup_score:
                    best_near_dup_score = score_f
                if band_idx == 1 and score_f > band2_near_dup_score:
                    band2_near_dup_score = score_f
                # On periodic all-locked "???" rows scrolled by a full row pitch,
                # shift=0..2 can tie or edge out the true forward shift. Check the
                # forward-only slice so a real scroll is not dropped as a duplicate.
                fwd_end = (tpl_top - top_cut) - 2
                if 0 <= shift <= 2 and fwd_end > 0:
                    # Search reversed so periodic ties prefer the smaller physical scroll
                    # (e.g. 1 row pitch instead of 2 row pitches).
                    _, fwd_score, _, (_, rev_y) = cv2.minMaxLoc(scores[:fwd_end][::-1])
                    fwd_score_f = float(fwd_score)
                    fwd_shift = 3 + int(rev_y)
                    if (
                        3 <= fwd_shift < max_shift
                        and fwd_score_f >= MIN_OVERLAP_SCORE
                        and fwd_score_f >= score_f - 0.03
                        and fwd_score_f > best_score
                    ):
                        best_score, best_shift = fwd_score_f, fwd_shift
                        if fwd_score_f >= 0.90:
                            break
        if best_score < MIN_OVERLAP_SCORE or not 3 <= best_shift < max_shift:
            # Skip near-duplicate / Unity ScrollRect elastic overscroll rebound frames
            # instead of aborting the whole tab. Require Band 2 confirmation when Band 2
            # is textured so a stationary overlay in Band 1 cannot mask true overscroll.
            near_dup_score = band2_near_dup_score if band2_tested else best_near_dup_score
            if near_dup_score >= 0.93 or (
                near_dup_score >= MIN_OVERLAP_SCORE
                and difference(previous, frame) < STABLE_DELTA * 2
            ):
                continue
            raise ValueError("画面重叠不足，请降低拖动速度并保持默认分组。")
        strips.append(frame[bot_cut - best_shift : bot_cut])
        previous = frame
    return np.vstack([*strips, previous[bot_cut:]])


def nameplates(image: Frame, tab: str) -> Iterable[Frame]:
    """Yield cropped nameplate patches for every unlocked slot in a stitched uniform-UI image."""
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    height = len(image)
    # Exclude the top title bar (y < 75) and bottom milestone bar (y >= height - 110);
    # the first group anchor circle can start around y = 89 in uniform 1280-wide UI.
    anchor_top = min(75, height)
    anchor_bot = max(anchor_top, height - 110)
    contours = cv2.findContours(
        (gray[anchor_top:anchor_bot, :118] < 120).astype("uint8"),
        cv2.RETR_EXTERNAL,
        cv2.CHAIN_APPROX_SIMPLE,
    )[0]
    raw_anchors = sorted(
        y + anchor_top + 15
        for x, y, w, h in map(cv2.boundingRect, contours)
        if 77 <= x <= 83 and 27 <= w <= 34 and 27 <= h <= 34
    )
    anchors: list[int] = []
    for anchor in raw_anchors:
        if not anchors or anchor - anchors[-1] > 20:
            anchors.append(anchor)
    if not anchors:
        raise ValueError("未找到图鉴分组，请使用默认分组并展开列表。")

    creature = tab in ("fish", "land", "star")
    columns = (167, 351, 535, 719, 903, 1087)
    pitch = 194 if creature else 198
    for top, bottom in zip(anchors, anchors[1:] + [height - 70]):
        for y in range(top + 194, bottom - 20, pitch):
            for x in columns[: 5 if tab == "crop" else 6]:
                if creature:
                    if (
                        np.count_nonzero(gray[y - 13 : y + 14, x - 70 : x + 70] < 140)
                        > 45
                    ):
                        yield image[
                            max(0, y - 17) : min(height, y + 18), x - 85 : x + 85
                        ].copy()
                else:
                    icon = image[max(0, y - 128) : max(0, y - 42), x - 60 : x + 60]
                    if icon.size == 0:
                        continue
                    sat = cv2.cvtColor(icon, cv2.COLOR_BGR2HSV)[:, :, 1]
                    # Mask the top-right "新" badge corner so locked monochrome icons
                    # carrying a yellow "新" tag are never mistaken for unlocked items,
                    # while keeping a lower threshold for pale unlocked dishes/flowers.
                    sat[:34, -40:] = 0
                    if np.count_nonzero(sat > 70) >= 100:
                        z = y + (9 if tab == "dishes" else 0)
                        yield image[
                            max(0, z - 13) : min(height, z + 15), x - 90 : x + 90
                        ].copy()


def normalize_sections_param(raw: object) -> tuple[str, ...]:
    if not isinstance(raw, (list, tuple)):
        return tuple(section[0] for section in SECTIONS)
    picked = [str(item) for item in raw if str(item) in VALID_SECTION_KEYS]
    if not picked:
        return tuple(section[0] for section in SECTIONS)
    seen: set[str] = set()
    ordered: list[str] = []
    for section in SECTIONS:
        key = section[0]
        if key in picked and key not in seen:
            seen.add(key)
            ordered.append(key)
    return tuple(ordered)


class Reader:
    """Run OCR on supplied uniform-UI crops through the active agent context, without game input."""

    def __init__(self, context):
        # Keep OCR strictly on the main agent thread using the live callback context;
        # MaaFramework Agent IPC uses a single shared ZMQ socket and is not thread-safe.
        self.context = context

    def read_name(self, patch: Frame) -> str:
        if patch.size == 0 or patch.shape[0] == 0 or patch.shape[1] == 0:
            return ""
        enlarged = cv2.resize(patch, None, fx=3, fy=3, interpolation=cv2.INTER_CUBIC)
        height, width = enlarged.shape[:2]
        entry = "MaaPetit_Daily_OCR"
        detail = self.context.run_recognition(
            entry, enlarged, {entry: {"roi": [0, 0, width, height], "expected": [".*"]}}
        )
        if not detail:
            return ""
        hits = detail.filtered_results or detail.all_results or ()
        text = "".join(
            str(hit.text) for hit in hits if isinstance(hit, OCRResult)
        ).strip()
        if text:
            return text
        best = getattr(detail, "best_result", None)
        if isinstance(best, OCRResult):
            return str(best.text).strip()
        return ""

    @staticmethod
    def _canonicalize_name(tab: str, raw_name: str) -> str:
        text = raw_name.strip()
        if not text:
            return ""
        if tab in ("fish", "land", "star"):
            entry = lookup_creature(text)
            if entry is not None:
                return entry.name
            return to_simplified(text)
        if tab in ("dishes", "crop"):
            return normalize_zh_recipe_name(text)
        return to_simplified(text)

class Scanner:
    def __init__(
        self,
        rt: Runtime,
        session: str,
        speed: int,
        section_keys: tuple[str, ...] | None = None,
        *,
        creature_tabs: object = None,
        creature_counts: object = None,
    ):
        self.rt = rt
        self.session = session
        self.speed = speed
        self.section_keys = section_keys or tuple(section[0] for section in SECTIONS)
        self.creature_tabs = CREATURE_TABS if creature_tabs is None else frozenset(
            key
            for key in CREATURE_TABS
            if isinstance(creature_tabs, (list, tuple, set, frozenset)) and key in creature_tabs
        )
        self.creature_counts = creature_counts if isinstance(creature_counts, dict) else {}
        self.skipped: dict[str, int] = {}
        self.lines: list[str] = []
        self.results: dict[str, dict[str, object]] = {}
        self.status = "running"
        self.path = album_sync_cache_path()
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def recognize(
        self,
        reader: Reader,
        tab: str,
        frames: list[Frame],
        count: int,
    ) -> None:
        label = TAB_LABELS.get(tab, tab)
        self.check()
        self.report(f"{label} · 已截取 {len(frames)} 屏，正在拼接")
        stitched = join_frames(frames)
        del frames
        patches = list(nameplates(stitched, tab))
        del stitched
        total = len(patches)
        self.report(f"{label} · 正在识别 0/{total}")
        names: list[str] = []
        for idx, patch in enumerate(patches, start=1):
            self.check()
            names.append(Reader._canonicalize_name(tab, reader.read_name(patch)))
            if idx % 10 == 0:
                self.report(f"{label} · 正在识别 {idx}/{total}")
        self.check()
        self.results[tab] = dict(count=count, names=names)
        self.report(
            f"{label} · 已缓存识别结果（识别 {len(names)} / 图鉴 {count}）",
            critical=True,
        )

    def report(
        self,
        message: str,
        *,
        status: str | None = None,
        critical: bool = False,
    ) -> None:
        if status is not None:
            self.status = status
        self._publish(message, critical=critical or status is not None)

    def _publish(self, message: str, *, critical: bool = False) -> None:
        self.lines.append(message)
        payload = json.dumps(
            dict(
                session=self.session,
                status=self.status,
                sections=list(self.section_keys),
                lines=self.lines[-120:],
                results=self.results,
                skipped=self.skipped,
            ),
            ensure_ascii=False,
        )
        temp = self.path.with_name(f"{self.path.name}.{os.getpid()}.{uuid4().hex[:8]}.tmp")
        max_attempts = 10 if critical else 6
        try:
            temp.write_text(payload, encoding="utf8")
            for attempt in range(max_attempts):
                try:
                    temp.replace(self.path)
                    return
                except OSError as exc:
                    if not _is_windows_sharing_error(exc):
                        raise
                    if attempt + 1 < max_attempts:
                        time.sleep(0.02 * (attempt + 1))
                        continue
                    if not critical:
                        self.rt.log(f"图鉴同步进度写入被读取占用，已跳过本次刷新：{exc}", detail=True)
                        return
                    raise
        finally:
            try:
                if temp.exists():
                    temp.unlink()
            except OSError:
                pass

    def check(self) -> None:
        if self.rt.stopped:
            raise TaskStopped("图鉴同步已停止。")

    def _capture_uniform(self) -> tuple[Frame, Frame, GameViewport]:
        norm = self.rt.capture()
        vp = self.rt.viewport
        return norm, to_uniform_ui(norm, vp), vp

    def click(self, x: int, y: int) -> None:
        self.check()
        if not self.rt.click(x, y, post_delay=1.0):
            self.check()
            raise RuntimeError("点击失败，请确认游戏窗口在前台。")

    def _header_roi(self, *, home: bool = False) -> tuple[int, int, int, int]:
        vp = self.rt.viewport
        if home:
            return (65, 0, 275, max(1, int(round(78 * vp.vertical_scale))))
        return (65, 0, 410, max(1, int(round(74 * vp.vertical_scale))))

    def _read_header(self, frame: Frame, *, home: bool = False) -> str:
        hits = self.rt.ocr(roi=self._header_roi(home=home), frame=frame, anchor="hud")
        return normalize_zh_ocr(
            " ".join(str(hit.text).strip() for hit in hits if str(hit.text).strip())
        )

    def _is_encyclopedia_subpage(self, frame: Frame) -> bool:
        text = self._read_header(frame, home=False)
        if not re.search(r"\d+\s*/\s*\d+", text):
            return False
        compact = text.replace(" ", "")
        return "万象收藏" not in compact and any(
            keyword in compact for keyword in SUBPAGE_KEYWORDS
        )

    def _is_main_home(self) -> tuple[bool, Frame | None]:
        popup_dismissals = 0
        checks = 0
        last_frame: Frame | None = None
        while checks < 4:
            self.check()
            frame = self.rt.capture()
            last_frame = frame
            if popup_dismissals < 3 and has_reward_popup(self.rt, frame):
                dismiss_encyclopedia_reward(self.rt)
                popup_dismissals += 1
                continue
            joined = self._read_header(frame, home=True).replace(" ", "")
            if "万象收藏" in joined and "收藏值" not in joined:
                return True, frame
            checks += 1
            if checks < 4:
                self.rt.sleep(0.25)
        return False, last_frame

    def _return_to_main_home(self) -> Frame:
        for attempt in range(3):
            self.check()
            vp = self.rt.viewport
            self.click(vp.hud_x(1222), int(round(40 * vp.vertical_scale)))
            on_home, home_frame = self._is_main_home()
            if on_home and home_frame is not None:
                return home_frame
            if attempt + 1 >= 3:
                break
            # Before clicking (1222, 40) again, verify we are still on a sub-page:
            # from main home that same top-right button exits 万象收藏 completely.
            if home_frame is not None and not self._is_encyclopedia_subpage(home_frame):
                self.rt.sleep(0.6)
                on_home, home_frame = self._is_main_home()
                if on_home and home_frame is not None:
                    return home_frame
                if home_frame is not None and not self._is_encyclopedia_subpage(home_frame):
                    break
        raise ValueError("未能返回万象收藏首页，请检查游戏画面状态。")

    def _ensure_main_home(self) -> Frame:
        on_home, home_frame = self._is_main_home()
        if on_home and home_frame is not None:
            return home_frame
        if home_frame is not None and self._is_encyclopedia_subpage(home_frame):
            self.report("当前位于图鉴子页，正在返回万象收藏首页…")
            return self._return_to_main_home()
        raise ValueError("请在游戏中打开万象收藏首页，保持默认分组。")

    def _click_home_section(
        self,
        frame: Frame,
        section: str,
        fallback_x: int,
        fallback_y: int,
        ocr_roi: tuple[int, int, int, int],
    ) -> None:
        vp = self.rt.viewport
        hit = self.rt.find_text(section, roi=ocr_roi, frame=frame)
        if hit is not None:
            cx, cy = hit.center
            self.click(cx, cy)
            return
        fallback_scaled_y = int(round(360 + (fallback_y - 360) * vp.vertical_scale))
        self.click(vp.panel_x(fallback_x), fallback_scaled_y)

    def title(self, expected: str | tuple[str, ...] | None = None) -> tuple[Frame, Frame, str, int]:
        popup_dismissals = 0
        attempts = 0
        while attempts < 6:
            self.check()
            norm, uniform, _ = self._capture_uniform()
            if popup_dismissals < 3 and has_reward_popup(self.rt, norm):
                dismiss_encyclopedia_reward(self.rt)
                popup_dismissals += 1
                continue
            text = self._read_header(norm, home=False)
            count = re.search(r"(\d+)\s*/\s*(\d+)", text)
            if count and (expected is None or _expected_matches(text, expected)):
                return norm, uniform, text, int(count[1])
            attempts += 1
            self.rt.sleep(0.25)
        if expected is not None:
            label = expected[0] if isinstance(expected, tuple) else expected
            raise ValueError(f"未识别到{label}，请确认游戏使用简体中文并保持在万象收藏界面。")
        raise ValueError("未识别到图鉴标题或进度，请确认游戏使用简体中文。")

    def walk(
        self,
        norm_frame: Frame,
        uniform_frame: Frame,
        name: str,
        down: bool,
    ) -> tuple[Frame, Frame, list[Frame]]:
        frames = [uniform_frame] if down else []
        repeats = 0
        header = header_crop(norm_frame, self.rt.viewport)
        for step in range(100):
            self.check()
            vp = self.rt.viewport
            duration, wait, distance = SPEEDS[self.speed]
            swipe_x = vp.panel_x(810)
            vs = vp.vertical_scale
            start_y, end_y = (
                (int(round(450 * vs)), int(round((450 - distance) * vs)))
                if down
                else (int(round(200 * vs)), int(round(515 * vs)))
            )
            swiped = self.rt.swipe(
                swipe_x,
                start_y,
                swipe_x,
                end_y,
                duration_ms=duration,
                end_hold_ms=60,
                post_delay=wait,
            )
            if not swiped:
                self.check()
                self.rt.sleep(0.25)
                self.check()
                if not self.rt.swipe(
                    swipe_x,
                    start_y,
                    swipe_x,
                    end_y,
                    duration_ms=duration,
                    end_hold_ms=60,
                    post_delay=wait,
                ):
                    self.check()
                    raise RuntimeError("拖动失败，请确认游戏窗口在前台。")
            prev_norm, prev, vp = self._capture_uniform()
            best, candidate_norm, candidate, candidate_vp = float("inf"), prev_norm, prev, vp
            for attempt in range(18):
                self.check()
                self.rt.sleep(0.15)
                after_norm, after, vp = self._capture_uniform()
                delta = difference(prev, after)
                if delta < STABLE_DELTA:
                    candidate_norm, candidate, candidate_vp = after_norm, after, vp
                    break
                if attempt >= 6 and delta < best:
                    best, candidate_norm, candidate, candidate_vp = delta, after_norm, after, vp
                if down and attempt == 11 and self.speed:
                    self.speed -= 1
                    self.report("检测到持续滚动，已自动降低速度。")
                prev_norm, prev = after_norm, after
            current_header = header_crop(candidate_norm, candidate_vp)
            if (
                current_header.shape != header.shape
                or float(cv2.absdiff(header, current_header).mean()) > 20.0
            ):
                candidate_norm, candidate, label, _ = self.title(expected=name)
                if not _expected_matches(label, name):
                    raise ValueError("页面已切换，停止输入。")
                header = header_crop(candidate_norm, self.rt.viewport)
            if candidate.shape != uniform_frame.shape:
                raise ValueError("扫描期间游戏窗口尺寸发生变化，请保持窗口大小稳定后重试。")
            if unchanged(uniform_frame, candidate):
                repeats += 1
            else:
                repeats = 0
                if down:
                    frames.append(candidate)
                norm_frame, uniform_frame = candidate_norm, candidate
            if repeats == BOUNDARY_REPEATS:
                return norm_frame, uniform_frame, frames
            if step % 4 == 0:
                self.report(f"{name} · {'下滑' if down else '回到顶部'} {step + 1}")
        raise RuntimeError("未找到列表边界。")

    def _matches_local(self, tab: str, text: str, count: int) -> bool:
        local = self.creature_counts.get(tab)
        if not isinstance(local, dict) or tab not in self.creature_tabs:
            return False
        owned, total = local.get("owned"), local.get("total")
        if type(owned) is not int or type(total) is not int or not 0 <= owned <= total or total <= 0:
            return False
        # A changed catalog or an ambiguous header must never suppress a scan.
        progress = re.findall(r"(\d+)\s*/\s*(\d+)", text)
        return count == owned and progress == [(str(owned), str(total))]

    def run(self) -> None:
        if "creature" in self.section_keys and not self.creature_tabs:
            raise ValueError("请至少选择一个生物分类。")
        self.report("正在连接万象收藏…")
        active_sections = [s for s in SECTIONS if s[0] in self.section_keys]
        reader = Reader(self.rt.context)
        for idx, (sec_key, section, x, y, ocr_roi, tabs) in enumerate(active_sections):
            self.check()
            home_frame = self._ensure_main_home()
            self._click_home_section(home_frame, section, x, y, ocr_roi)
            section_expected = tuple(
                dict.fromkeys((section, *(tab_name for _, tab_name, _ in tabs)))
            )
            norm, uniform, text, count = self.title(expected=section_expected)
            if not _expected_matches(text, section_expected):
                raise ValueError("无法进入" + section)
            for tab, name, button in tabs:
                self.check()
                if sec_key == "creature" and tab not in self.creature_tabs:
                    continue
                if not _expected_matches(text, name) and button:
                    vp = self.rt.viewport
                    for click_attempt in range(2):
                        self.click(vp.panel_x(button), int(round(45 * vp.vertical_scale)))
                        try:
                            norm, uniform, text, count = self.title(expected=name)
                        except ValueError:
                            if click_attempt == 0:
                                continue
                            raise
                        if _expected_matches(text, name):
                            break
                if not _expected_matches(text, name):
                    raise ValueError("未识别到" + name)
                if self._matches_local(tab, text, count):
                    # Verify on a fresh frame before skipping a whole tab.
                    self.rt.sleep(0.2)
                    norm, uniform, text, count = self.title(expected=name)
                    if not _expected_matches(text, name):
                        raise ValueError("页面已切换，停止输入。")
                    if self._matches_local(tab, text, count):
                        self.skipped[tab] = count
                        self.report(f"{name} · 游戏与本地均为 {count}，跳过滚动扫描")
                        continue
                if count == 0:
                    # Re-verify header once to avoid skipping a tab if OCR dropped a leading digit.
                    self.rt.sleep(0.25)
                    norm, uniform, text, count = self.title(expected=name)
                if count == 0:
                    self.results[tab] = dict(count=0, names=[])
                    self.report(f"{name} · 当前未收集，已跳过滚动。", critical=True)
                    continue
                self.report(f"开始扫描 {name} · 已收集 {count}")
                norm, uniform, _ = self.walk(norm, uniform, name, False)
                # Do not hold a caller-side reference to the raw frame list while
                # recognize() runs serial OCR, so `del frames` frees ~150 MB right
                # after stitching without mutating caller-owned lists in place.
                self.recognize(
                    reader,
                    tab,
                    self.walk(norm, uniform, name, True)[2],
                    count,
                )
            # Return to main encyclopedia home if another section follows
            if idx + 1 < len(active_sections):
                self._return_to_main_home()
        self.check()
        self.report("扫描完成，正在匹配手册。", status="succeeded")


def _safe_terminal_report(scanner: Scanner, message: str, *, status: str) -> None:
    try:
        scanner.report(message, status=status)
    except OSError as exc:
        scanner.rt.log(f"图鉴同步终态写入失败：{exc}", detail=True, after_stop=True)


@agent_action("maapetit.album_sync")
class AlbumSyncAction(CustomAction):
    def run(self, context, argv):
        params = parse_custom_param(argv.custom_action_param)
        session = str(params.get("session", ""))
        if not re.fullmatch(r"[a-f0-9]{32}", session):
            return False
        raw_speed = params.get("speed")
        try:
            speed = max(0, min(3, int(1 if raw_speed is None else raw_speed)))
        except (TypeError, ValueError):
            speed = 1
        section_keys = normalize_sections_param(params.get("sections"))
        scanner = Scanner(
            Runtime(context), session, speed, section_keys=section_keys,
            creature_tabs=params.get("creature_tabs"),
            creature_counts=params.get("creature_counts"),
        )
        try:
            scanner.run()
            return True
        except TaskStopped as exc:
            message = str(exc).strip() or "图鉴同步已停止。"
            _safe_terminal_report(scanner, message, status="stopped")
            raise
        except Exception as exc:
            try:
                is_stopped = not isinstance(exc, GameWindowClosed) and scanner.rt.stopped
            except Exception:
                is_stopped = False
            if is_stopped:
                _safe_terminal_report(scanner, "图鉴同步已停止。", status="stopped")
                raise TaskStopped("图鉴同步已停止。") from exc
            _safe_terminal_report(scanner, str(exc), status="failed")
            scanner.rt.log(f"图鉴同步失败：{exc}")
            return False
