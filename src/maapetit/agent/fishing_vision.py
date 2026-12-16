"""Shared OpenCV fishing vision helpers for 《星布谷地》(Petit Planet).

Kept in a registration-free module so both `action/fishing.py` and
`daily/exploration.py` can share it without re-importing `@agent_action`.
"""
from __future__ import annotations

from collections import Counter, deque
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from datetime import datetime
import math
from pathlib import Path
import re
from typing import TYPE_CHECKING, Literal, Protocol
from uuid import uuid4

import cv2
import numpy as np

from maapetit.agent.img_types import Frame
from maapetit.agent.time_budget import timed_fn
from maapetit.agent.daily.runtime import FULL_ROI, OCRHit, RESOURCE, capture_original_frame
from maapetit.agent import debug_hud
from maapetit.agent.diagnostics import save_image
from maapetit.agent.fish_rarity import (
    ALL_KNOWN_FISH_NAMES,
    CHINESE_FISH_ALIASES,
    ENGLISH_FISH_ALIASES,
    FISH_SPECIES_CHARS,
    normalize_english_ocr_text,
    normalize_fish_lookup_name,
    resolve_truncated_fish_name,
)
from maapetit.agent.game_view import hud_roi, panel_roi, scale_bottom_anchored_roi
from maapetit.agent.vision import anisotropic_scale
from maapetit.paths import app_root

if TYPE_CHECKING:
    from maapetit.agent.coastal_vision import CastReticle
    from maapetit.agent.daily.exploration import DialogueHit
    from maapetit.agent.daily.runtime import Runtime
    from maapetit.agent.food_vision import OCRHitLike
    from maapetit.agent.navigation.controller import ForegroundInput
    from maapetit.agent.protocols import (
        DialogueDetectorProtocol,
        FishingVisionProtocol,
        ForegroundInputProtocol,
        RuntimeProtocol,
    )


type ReelNetworkStatus = Literal["failed", "recovered", "stopped"]


class _OcrRuntime(Protocol):
    def ocr(
        self,
        *,
        roi: Sequence[int] = ...,
        frame: Frame | None = None,
    ) -> Sequence[OCRHit]: ...


class _CatchOcrRuntime(_OcrRuntime, Protocol):
    @property
    def capture_vertical_scale(self) -> float: ...
    def capture(self) -> Frame: ...
    def log(self, text: str) -> None: ...


class _DialogueSettleRuntime(Protocol):
    @property
    def capture_vertical_scale(self) -> float: ...
    @property
    def stopped(self) -> bool: ...
    def sleep(self, seconds: float) -> None: ...
    def capture(self) -> Frame: ...


class _FinishCatchDialogueRuntime(_CatchOcrRuntime, _DialogueSettleRuntime, Protocol):
    def press_key(self, target: str | int, *, post_delay: float = ...) -> bool: ...


class _RetractRuntime(Protocol):
    @property
    def stopped(self) -> bool: ...
    def sleep(self, seconds: float) -> None: ...
    def capture(self) -> Frame: ...


class _InfoController(Protocol):
    @property
    def info(self) -> object: ...


MULTIPLAYER_VITALITY_EXHAUSTED_KEYWORDS = ("联机生机值已耗尽",)
NO_STAMINA_KEYWORDS = ("没有力气时无法使用工具", "out of strength")
_DAILY_CARD_MAX_CLICKS = 2
_DAILY_CARD_TITLES = (
    "种星月卡每日福利",
    "月卡每日福利",
    "每日月卡福利",
    "季卡每日赠礼",
    "每日福利领取",
)
_DAILY_CARD_PROMPTS = (
    "点击任意处领取奖励",
    "点击任意位置领取奖励",
    "点击任意区域领取奖励",
    "点击空白处领取奖励",
    "点击屏幕领取奖励",
    "点击任意处领取",
    "点击任意位置领取",
    "点击任意区域领取",
    "点击空白处领取",
    "点击屏幕领取",
    "点击领取奖励",
    "领取今日奖励",
)
_REWARD_CONTINUE_PROMPTS = (
    "点击屏幕继续",
    "点击空白处继续",
    "点击任意位置继续",
    "点击任意处继续",
    "点击任意区域继续",
    "点击继续",
)
BLOCKING_OVERLAY_PROMPT_KEYWORDS = _DAILY_CARD_PROMPTS + _REWARD_CONTINUE_PROMPTS
BLOCKING_MONTHLY_CARD_CLAIM_KEYWORDS = _DAILY_CARD_TITLES + _DAILY_CARD_PROMPTS
BLOCKING_PURCHASE_FORBID_KEYWORDS = ("购买", "充值", "支付")
BLOCKING_OVERLAY_FORBID_KEYWORDS = ("购买", "续费", "充值", "支付", "前往", "退出游戏", "确定退出")
BLOCKING_EXIT_FORBID_KEYWORDS = ("退出游戏", "确定退出")
FRIEND_SUMMARY_KEYWORDS = ("好友互动总结", "难忘的互动记录", "更多卫星待解锁")
PHONE_MENU_APP_KEYWORDS = (
    "奇物商城",
    "星海唤舟",
    "活动中心",
    "络米足迹",
    "万象收藏",
    "友呼",
    "星湾",
    "问田",
    "星订单",
    "备忘录",
    "小街角",
)
QUICK_FOOD_PANEL_KEYWORDS = ("力气耗尽时可依次食用",)
# Feature-guide dialogs (e.g. 「什么是「印象灯塔」？」) end in a single safe acknowledgement pill.
# Matched as a whole OCR line (never as a substring) so ordinary body text can never trigger it.
GUIDE_CONFIRM_BUTTON_KEYWORDS = (
    "学会了",
    "知道了",
    "我知道了",
    "明白了",
    "好的",
    "gotit",
)
# Any of these next to an acknowledgement pill means the dialog is not a read-only guide.
GUIDE_CONFIRM_FORBID_KEYWORDS = (
    "购买", "续费", "充值", "支付", "前往", "退出游戏", "确定退出",
    "取消", "消耗", "分解", "删除", "放弃",
)

CENTER_TOAST_ROI = (260, 110, 760, 250)
BLOCKING_PROMPT_ROI = (300, 540, 680, 175)
BLOCKING_MODAL_ROI = (200, 90, 880, 480)
BLOCKING_DISMISS_POINT = (640, 675)
# Avoid item icons in the middle of the daily card and its reward grid.
REWARD_BLANK_POINT = (160, 540)
_ITEM_OWNED_ROI = (740, 210, 220, 150)
_ITEM_DETAIL_MAX_CLICKS = 2
FRIEND_SUMMARY_TITLE_ROI = (190, 80, 450, 155)
FRIEND_SUMMARY_CLOSE_ROI = (1024, 78, 72, 130)
FRIEND_SUMMARY_CLOSE_POINT = (1062, 123)
FRIENDSHIP_STARS_ROI = (530, 120, 220, 136)
FRIENDSHIP_TITLE_ROI = (386, 309, 508, 104)
FRIENDSHIP_PROMPT_ROI = (365, 550, 550, 148)
# Centered feature-guide acknowledgement pill (1280x720): measured at x 535..746, y 565..615.
GUIDE_CONFIRM_ROI = (440, 500, 400, 160)
GUIDE_CONFIRM_BUTTON_POINT = (640, 590)
# Left-side item gain toast (1280x720 verified on real catch recordings):
# Circular fish icon sits at x=22..62, y=390..432; bold white fish name starts at x≈69, y≈400.
# Long English names extend farther right than the original Chinese crop.
CATCH_TOAST_ROI = (64, 386, 450, 52)
# Stacked-toast fallback when another gain banner pushes the fish row upward.
CATCH_TOAST_STACK_ROI = (64, 326, 450, 128)
# Cream dialogue text body for first-time / special catch announcements.
DIALOGUE_TEXT_ROI = (370, 540, 530, 128)
CATCH_TOAST_MIN_OCR_SCORE = 0.72
DIALOGUE_CATCH_MIN_OCR_SCORE = 0.65

MAX_EAT_ATTEMPTS = 2

_BRACKET_NAME_RE = re.compile(r"[「『【《]([^」』】》\s]{2,12})[」』】》]")
_LEADING_PREFIX_RE = re.compile(r"^(?:恭喜)?(?:获得了?|钓到了?|钓上了?|捕获了?|[+＋]\s*\d+)\s*")
_TRAILING_QTY_RE = re.compile(r"\s*(?:[xX×*＋+]\s*\d+|\d+\s*[条尾个只份])+$")
_RADIANT_SUFFIX_RE = re.compile(r"(?:的?焕彩个体|[（(\[【·•\s]+焕彩[）)\]】]?|的?焕彩$).*$")
_SENTENCE_END_RE = re.compile(r"[。！？!][\"'”’」』】》）)]*$")
_CATCH_CLAUSE_CUE_RE = re.compile(r"(?:第一次钓到了|钓到了|钓上了|捕获了|竟然是少见的|是少见的|上钩了|……是)")
_DIALOGUE_TAIL_NAME_RE = re.compile(
    r"(?:第一次钓到了|钓到了|钓上了|捕获了|竟然是少见的|是少见的|……是)[^。！？!\n]{0,32}(?:的|是)([\u4e00-\u9fff]{2,10})[。！？!]"
)
_DIALOGUE_TAIL_NAME_RADIANT_RE = re.compile(
    r"(?:第一次钓到了|钓到了|钓上了|捕获了|竟然是少见的|是少见的|……是)[^。！？!\n]{0,32}(?:的|是)([\u4e00-\u9fff]{2,10})$"
)
_NON_NAME_CHARS_RE = re.compile(r"[^\u4e00-\u9fffA-Za-z0-9·•\-]")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_RADIANT_KEYWORDS = ("焕彩个体", "焕发了新光彩", "焕彩")
_SAFE_LONG_CHINESE_ALIASES: dict[str, str] = {
    alias: target for alias, target in CHINESE_FISH_ALIASES.items() if len(alias) >= 3
}
_ENGLISH_NAMES_PATTERN = "|".join(
    re.escape(name) for name in sorted(ENGLISH_FISH_ALIASES, key=len, reverse=True)
)
_ENGLISH_CATCH_NAME_RE = re.compile(
    r"\b(?:my first|caught a radiant variant of|i(?:ve)? (?:just )?caught|"
    r"(?:what a catch|a catch|got you)(?: its)?|its (?:my|the) \d+(?:st|nd|rd|th)) "
    r"(?:(?:a|an|the|\d+) )?(?:rare )?"
    rf"(?P<name>{_ENGLISH_NAMES_PATTERN})\b"
)
_ENGLISH_RADIANT_CATCH_RE = re.compile(r"\b(?:radiant variant|new radiant glow)\b")
_ENGLISH_GAIN_PREFIX_RE = re.compile(r"^(?:obtained|received)\s*:?\s+", re.IGNORECASE)
_ENGLISH_RADIANT_LABEL_RE = re.compile(r"\s*[\[(（]\s*radiant\s*[\])）]\s*$", re.IGNORECASE)
_ENGLISH_OVERLAY_PROMPT_RE = re.compile(r"\b(?:click|tap) anywhere to (?:close|continue|claim|collect)\b")
_ENGLISH_OVERLAY_FORBID_RE = re.compile(
    r"\b(?:buy|purchase|renew|pay|payment|top up|subscribe|log out|logout|sign out|"
    r"(?:exit|quit)(?: the)? game)\b"
)
_ENGLISH_REWARD_TITLES = ("items obtained", "obtained items", "rewards obtained", "rewards received")
_HARVEST_IGNORE_SUBSTRINGS = (
    "点击",
    "继续",
    "屏幕",
    "空白",
    "背包",
    "力气",
    "工具",
    "食物",
    "烹饪",
    "摇树",
    "新纪录",
    "新记录",
    "尺寸",
    "厘米",
    "图鉴",
    "足迹",
    "经验",
    "首次",
    "第一次",
    "任务",
    "培育",
    "鲜花",
    "焕彩",
    "显示",
    "布景",
    "提示",
    "前往",
    "进度",
    "追踪",
    "委托",
    "广场",
    "商店",
    "对话",
    "聊天",
    "采访",
    "收集",
    "放置",
    "建造",
    "装饰",
)


@dataclass(frozen=True)
class CatchOcrResult:
    """Structured result of fish-catch OCR (species name + radiant `焕彩` flag)."""

    name: str | None = None
    is_radiant: bool = False


def is_radiant_catch_text(texts: Iterable[str]) -> bool:
    """Return True when catch OCR lines indicate a radiant (`焕彩`) individual."""
    lines = list(texts)
    joined = "".join("".join(lines).split()).replace("煥", "焕").replace("發", "发")
    if any(kw in joined for kw in _RADIANT_KEYWORDS):
        return True
    if _ENGLISH_RADIANT_CATCH_RE.search(normalize_english_ocr_text(" ".join(lines))):
        return True
    return any(_ENGLISH_RADIANT_LABEL_RE.search(_TRAILING_QTY_RE.sub("", line)) for line in lines)


def _is_known_fish_name(name: str | None) -> bool:
    return bool(name) and normalize_fish_lookup_name(name) in ALL_KNOWN_FISH_NAMES


def _pick_better_catch_name(current: str | None, candidate: str | None) -> str | None:
    """Prefer a known catalog species over an unverified fallback across pages/frames."""
    if not candidate:
        return current
    if not current:
        return candidate
    if _is_known_fish_name(candidate) and not _is_known_fish_name(current):
        return candidate
    return current


def _match_known_fish_at_tail(text: str) -> str | None:
    """Match an official fish name (or Chinese/OCR/zh-TW alias) anchored at the tail of `text`."""
    body = text.rstrip("。！？!…，,、 \t\r\n\"'”’」』】》）)")
    if len(body) < 2:
        return None
    max_len = min(10, len(body))
    for length in range(max_len, 1, -1):
        norm = normalize_fish_lookup_name(body[-length:])
        if norm in ALL_KNOWN_FISH_NAMES:
            return norm
    return None


def _match_known_fish_in_text(text: str, *, prefer_rightmost: bool = True) -> str | None:
    """Match an official 《星布谷地》 fish name inside `text` (rightmost & longest wins)."""
    if not text:
        return None
    if prefer_rightmost:
        tail_hit = _match_known_fish_at_tail(text)
        if tail_hit is not None:
            return tail_hit
    normalized = normalize_fish_lookup_name(text) if len(text) <= 12 else text
    if normalized in ALL_KNOWN_FISH_NAMES:
        return normalized
    best: tuple[int, int, str] | None = None
    for candidate in ALL_KNOWN_FISH_NAMES:
        pos = text.rfind(candidate) if prefer_rightmost else text.find(candidate)
        if pos < 0:
            continue
        end_pos = pos + len(candidate)
        score = (end_pos, len(candidate), candidate) if prefer_rightmost else (len(candidate), -pos, candidate)
        if best is None or score > best:
            best = score
    for alias, target in _SAFE_LONG_CHINESE_ALIASES.items():
        pos = text.rfind(alias) if prefer_rightmost else text.find(alias)
        if pos < 0:
            continue
        end_pos = pos + len(alias)
        score = (end_pos, len(alias), target) if prefer_rightmost else (len(alias), -pos, target)
        if best is None or score > best:
            best = score
    return best[2] if best is not None else None


def extract_catch_info(
    texts: Iterable[str],
    *,
    dialogue_only: bool = False,
    observed_rarity: str | None = None,
) -> CatchOcrResult:
    """Extract fish species name and radiant (`焕彩`) flag from dialogue or toast OCR lines."""
    lines = [t.strip() for t in texts if t.strip()]
    if not lines:
        return CatchOcrResult()

    is_radiant = is_radiant_catch_text(lines)
    joined = "".join(lines)
    joined_spaced = " ".join(lines)

    if dialogue_only:
        english_match = _ENGLISH_CATCH_NAME_RE.search(normalize_english_ocr_text(joined_spaced))
        if english_match:
            return CatchOcrResult(ENGLISH_FISH_ALIASES[english_match["name"]], is_radiant)

        compact_joined = "".join(joined.split()).replace("煥", "焕").replace("發", "发")
        has_radiant_suffix = _RADIANT_SUFFIX_RE.search(compact_joined) is not None
        core = _RADIANT_SUFFIX_RE.sub("", compact_joined)

        cue_matches = list(_CATCH_CLAUSE_CUE_RE.finditer(compact_joined))
        catch_clause_raw = compact_joined[cue_matches[-1].start() :] if cue_matches else compact_joined
        catch_clause_core = _RADIANT_SUFFIX_RE.sub("", catch_clause_raw)
        has_terminal_punct = bool(_SENTENCE_END_RE.search(catch_clause_raw))
        clause_complete = has_radiant_suffix or has_terminal_punct

        # 1. Bracketed fallback (explicitly delimited, e.g. 「红鲤鱼」).
        bracket_match = _BRACKET_NAME_RE.search(joined_spaced)
        if bracket_match:
            candidate = _NON_NAME_CHARS_RE.sub("", bracket_match.group(1))
            if 2 <= len(candidate) <= 10 and _CJK_RE.search(candidate):
                if not any(bad in candidate for bad in _HARVEST_IGNORE_SUBSTRINGS):
                    return CatchOcrResult(name=normalize_fish_lookup_name(candidate), is_radiant=is_radiant)

        # Mid-typing radiant dialogues already show line 1 ("焕发了新光彩！") while line 2 is still
        # revealing descriptive modifiers ("钓到了难得一见的" / "钓到了会发生" / "钓到了尾巴亮黄色的蓝唐").
        # Wait until the radiant suffix or terminal punctuation appears rather than misreading the prefix.
        if is_radiant and not clause_complete:
            return CatchOcrResult(name=None, is_radiant=True)

        # 2. Exact catalog match on real 《星布谷地》 catch dialogues (handles descriptive modifiers
        #    like "第一次钓到了和海里的鲷鱼有点像的罗非鱼" and "……草鱼的焕彩个体").
        has_catch_cue = bool(cue_matches) or has_radiant_suffix
        if has_catch_cue:
            tail_known = _match_known_fish_at_tail(catch_clause_core)
            if tail_known:
                return CatchOcrResult(name=tail_known, is_radiant=is_radiant)
            if clause_complete:
                known = _match_known_fish_in_text(catch_clause_core, prefer_rightmost=True)
                if known:
                    return CatchOcrResult(name=known, is_radiant=is_radiant)

        if not clause_complete:
            return CatchOcrResult(name=None, is_radiant=is_radiant)

        # 3. Future-species clause-tail fallback for complete descriptive sentences not yet in catalog.
        tail_pattern = _DIALOGUE_TAIL_NAME_RADIANT_RE if has_radiant_suffix else _DIALOGUE_TAIL_NAME_RE
        tail_source = core if has_radiant_suffix else compact_joined
        tail_match = tail_pattern.search(tail_source)
        if tail_match:
            candidate = _NON_NAME_CHARS_RE.sub("", tail_match.group(1))
            if (
                2 <= len(candidate) <= 10
                and _CJK_RE.search(candidate)
                and "的" not in candidate
                and "是" not in candidate
                and not any(bad in candidate for bad in _HARVEST_IGNORE_SUBSTRINGS)
            ):
                return CatchOcrResult(name=normalize_fish_lookup_name(candidate), is_radiant=is_radiant)

        # 4. Short prefix-stripped fallback for complete bare catch sentences without "的/是".
        for raw in lines:
            compact_raw = "".join(raw.split()).replace("煥", "焕").replace("發", "发")
            if _LEADING_PREFIX_RE.search(compact_raw) is None:
                continue
            line_has_radiant_suffix = _RADIANT_SUFFIX_RE.search(compact_raw) is not None
            if not (line_has_radiant_suffix or _SENTENCE_END_RE.search(compact_raw)):
                continue
            cleaned = _RADIANT_SUFFIX_RE.sub("", compact_raw)
            cleaned = _LEADING_PREFIX_RE.sub("", cleaned)
            cleaned = _TRAILING_QTY_RE.sub("", cleaned)
            cleaned = _NON_NAME_CHARS_RE.sub("", cleaned)
            if (
                2 <= len(cleaned) <= 10
                and _CJK_RE.search(cleaned)
                and "的" not in cleaned
                and "是" not in cleaned
                and not any(bad in cleaned for bad in _HARVEST_IGNORE_SUBSTRINGS)
            ):
                return CatchOcrResult(name=normalize_fish_lookup_name(cleaned), is_radiant=is_radiant)
        return CatchOcrResult(name=None, is_radiant=is_radiant)

    # Non-dialogue (left-side gain toast):
    # 1. Exact catalog & alias match across all toast lines (Chinese, zh-TW, English, OCR/wiki aliases).
    cleaned_lines: list[tuple[str, str]] = []
    for raw in lines:
        cleaned = _RADIANT_SUFFIX_RE.sub("", raw)
        cleaned = _LEADING_PREFIX_RE.sub("", cleaned)
        cleaned = _TRAILING_QTY_RE.sub("", cleaned)
        cleaned = _ENGLISH_RADIANT_LABEL_RE.sub("", cleaned)
        cleaned = _ENGLISH_GAIN_PREFIX_RE.sub("", cleaned)
        name = normalize_fish_lookup_name(cleaned)
        if name in ALL_KNOWN_FISH_NAMES:
            return CatchOcrResult(name=name, is_radiant=is_radiant)

        compact = _NON_NAME_CHARS_RE.sub("", cleaned)
        if compact and _CJK_RE.search(compact):
            name = normalize_fish_lookup_name(compact)
            if name in ALL_KNOWN_FISH_NAMES:
                return CatchOcrResult(name=name, is_radiant=is_radiant)
            cleaned_lines.append((raw, compact))

    # 2. Unique truncated catalog match for left/right-clipped toast OCR (e.g. 口鱼 -> 马口鱼, 衫鱼 -> 红衫鱼).
    for raw, cleaned in cleaned_lines:
        if "%" in raw or "％" in raw or any(ch.isdigit() for ch in cleaned):
            continue
        if any(bad in cleaned for bad in _HARVEST_IGNORE_SUBSTRINGS):
            continue
        resolved = resolve_truncated_fish_name(cleaned, observed_rarity=observed_rarity)
        if resolved is not None:
            return CatchOcrResult(name=resolved, is_radiant=is_radiant)

    # 3. Bracketed name fallback (explicitly delimited).
    bracket_match = _BRACKET_NAME_RE.search(joined_spaced)
    if bracket_match:
        candidate = _NON_NAME_CHARS_RE.sub("", bracket_match.group(1))
        if 2 <= len(candidate) <= 10 and _CJK_RE.search(candidate):
            if not any(bad in candidate for bad in _HARVEST_IGNORE_SUBSTRINGS):
                return CatchOcrResult(name=normalize_fish_lookup_name(candidate), is_radiant=is_radiant)

    # 4. Future unlisted aquatic species with explicit quantity suffix (e.g. "花鳉 ×1"),
    #    matching the English catalog-gated policy so stray player/HUD labels ("怪猫柒柒", "睡小觉")
    #    without catalog membership are rejected instead of polluting harvest stats.
    for raw, cleaned in cleaned_lines:
        if "%" in raw or "％" in raw or any(ch.isdigit() for ch in cleaned):
            continue
        if _TRAILING_QTY_RE.search(raw) is None:
            continue
        if not (2 <= len(cleaned) <= 10) or not _CJK_RE.search(cleaned):
            continue
        if not any(ch in FISH_SPECIES_CHARS for ch in cleaned):
            continue
        if any(bad in cleaned for bad in _HARVEST_IGNORE_SUBSTRINGS):
            continue
        return CatchOcrResult(name=normalize_fish_lookup_name(cleaned), is_radiant=is_radiant)
    return CatchOcrResult(name=None, is_radiant=is_radiant)


def score_catch_toast_frame(frame: Frame) -> float:
    """Fast (<0.1ms), rarity-color-invariant score for the left-side fish gain toast (1280x720).

    The toast appears right as the fish is lifted out of the water (~1.7–2.1s *before*
    the bottom-right idle `Tab` HUD returns) and lasts ~0.85–0.95s, so capturing it
    during `run_reel_loop` is essential for reliable fish-name OCR.
    """
    if frame.ndim != 3:
        return 0.0
    h, w = frame.shape[:2]
    if w != 1280 or h != 720:
        return 0.0

    # 1. Crisp left-aligned white text inside the toast text band (x=68..220, y=396..426).
    inner = frame[396:426, 68:220]
    hsv = cv2.cvtColor(inner, cv2.COLOR_BGR2HSV)
    white_mask = (hsv[:, :, 1] < 55) & (hsv[:, :, 2] > 205)
    white_px = int(white_mask.sum())
    if white_px < 55 or white_px > 2600:
        return 0.0
    if int(white_mask[:, :60].sum()) < 45:
        return 0.0

    # 2. Dark translucent pill behind the text (either darker than above/below, or dark night bg).
    pill_v = cv2.cvtColor(frame[388:434, 66:220], cv2.COLOR_BGR2HSV)[:, :, 2].astype(np.float32)
    above_v = float(cv2.cvtColor(frame[364:384, 66:220], cv2.COLOR_BGR2HSV)[:, :, 2].mean())
    below_v = float(cv2.cvtColor(frame[438:458, 66:220], cv2.COLOR_BGR2HSV)[:, :, 2].mean())
    pill_bg_v = float(np.percentile(pill_v, 45))
    dark_drop = max(0.0, 0.5 * (above_v + below_v) - pill_bg_v)
    if dark_drop < 10.0 and pill_bg_v > 75.0:
        return 0.0

    # 3. Sharp circular fish-icon badge edge at x=22..64, y=390..432 (rarity-color-invariant).
    icon_gray = cv2.cvtColor(frame[390:432, 22:64], cv2.COLOR_BGR2GRAY)
    edge_px = int((cv2.Canny(icon_gray, 50, 140) > 0).sum())
    if edge_px < 60:
        return 0.0

    return float(min(white_px, 600)) * (1.0 + min(dark_drop, 80.0) / 40.0) + min(edge_px, 250) * 0.5


# Circular fish-icon badge in the left-side gain toast (x=22..64, y=390..432 in 1280x720).
_TOAST_BADGE_CX = 43
_TOAST_BADGE_CY = 411
_TOAST_BADGE_R = 21
_TOAST_BADGE_GY, _TOAST_BADGE_GX = np.ogrid[
    -_TOAST_BADGE_R : _TOAST_BADGE_R + 1,
    -_TOAST_BADGE_R : _TOAST_BADGE_R + 1,
]
_TOAST_BADGE_DIST = np.hypot(_TOAST_BADGE_GX, _TOAST_BADGE_GY)
# Sample the outer badge background annulus (r=14..19), avoiding the inner fish sprite and white border.
_TOAST_BADGE_RING_MASK = (_TOAST_BADGE_DIST >= 14.0) & (_TOAST_BADGE_DIST <= 19.0)


def classify_catch_toast_rarity(
    frame: Frame,
    *,
    center_y: int = _TOAST_BADGE_CY,
) -> tuple[str, tuple[int, int, int] | None]:
    """Classify the left-side fish gain toast badge color into a rarity tier.

    Returns `(rarity, median_bgr)` where `rarity` is one of
    `"gold" | "purple" | "blue" | "green" | "normal" | "unknown"` (fail-closed)
    and `median_bgr` is the `(B, G, R)` median of the badge background annulus
    for offline telemetry verification.
    """
    if frame.ndim != 3:
        return ("unknown", None)
    h, w = frame.shape[:2]
    if w != 1280 or h != 720:
        return ("unknown", None)
    cy = int(center_y)
    cx = _TOAST_BADGE_CX
    r = _TOAST_BADGE_R
    if cy - r < 0 or cy + r >= h or cx - r < 0 or cx + r >= w:
        return ("unknown", None)

    patch = frame[cy - r : cy + r + 1, cx - r : cx + r + 1]
    pts = patch[_TOAST_BADGE_RING_MASK].astype(np.float32)
    if pts.size == 0:
        return ("unknown", None)

    med_b, med_g, med_r = (
        int(round(float(np.median(pts[:, 0])))),
        int(round(float(np.median(pts[:, 1])))),
        int(round(float(np.median(pts[:, 2])))),
    )
    med_bgr = (med_b, med_g, med_r)

    b = pts[:, 0]
    g = pts[:, 1]
    red = pts[:, 2]
    max_c = np.maximum(np.maximum(b, g), red)
    min_c = np.minimum(np.minimum(b, g), red)

    # Consistent with Petit Planet's circular item rarity palette (see `cooking_vision.py`):
    # gold (warm amber/yellow), purple (violet/magenta), blue (sky/azure), green (emerald), normal (neutral grey).
    is_gold = (red - b >= 70.0) & (g - b >= 45.0) & (red >= 150.0) & (g >= 115.0) & (b <= 125.0)
    is_purple = (b - g >= 16.0) & (red - g >= 14.0) & (max_c >= 95.0) & (max_c <= 235.0)
    is_blue = (~is_purple) & (b - red >= 35.0) & (b >= 120.0) & (g >= 80.0) & (b - g >= 8.0)
    is_green = (~is_gold) & (g - red >= 22.0) & (g - b >= 18.0) & (g >= 105.0)
    is_normal = (
        (~is_gold)
        & (~is_purple)
        & (~is_blue)
        & (~is_green)
        & ((max_c - min_c) <= 22.0)
        & (max_c >= 140.0)
        & (max_c <= 238.0)
    )

    ratios = (
        ("gold", float(is_gold.mean())),
        ("purple", float(is_purple.mean())),
        ("blue", float(is_blue.mean())),
        ("green", float(is_green.mean())),
        ("normal", float(is_normal.mean())),
    )
    best_name, best_ratio = max(ratios, key=lambda item: item[1])
    min_req = 0.25 if best_name in ("gold", "purple") else 0.35
    if best_ratio >= min_req:
        return (best_name, med_bgr)
    return ("unknown", med_bgr)


def inspect_catch_toast_rarity(
    toast_frames: Sequence[Frame] = (),
) -> tuple[str | None, tuple[int, int, int] | None]:
    """Return `(rarity, median_bgr)` from the highest-scoring buffered catch toast frame."""
    best_frame: Frame | None = None
    best_score = 0.0
    for frame in toast_frames:
        sc = score_catch_toast_frame(frame)
        if sc > best_score:
            best_score = sc
            best_frame = frame
    if best_frame is None:
        return (None, None)
    return classify_catch_toast_rarity(best_frame)


def filter_catch_ocr_hits(
    hits: Sequence[OCRHit],
    *,
    roi: tuple[int, int, int, int],
    min_score: float = CATCH_TOAST_MIN_OCR_SCORE,
    single_line: bool = True,
) -> list[str]:
    """Filter OCR hits by confidence and text-box geometry, rejecting full-ROI fallback noise."""
    rx, _, rw, rh = roi
    if single_line:
        accepted_single: list[tuple[float, str]] = []
        for hit in hits:
            text = hit.text.strip()
            if not text:
                continue
            score = float(hit.score)
            if score < min_score:
                continue
            bx, _by, bw, bh = hit.box
            # MaaFramework PaddleOCR returns box == full ROI when text detection finds nothing.
            if abs(bw - rw) <= 4 and abs(bh - rh) <= 4 and bh >= 44:
                continue
            if bh < 10 or bh > 46:
                continue
            # Left-side gain toast text is anchored right beside the circular fish icon (x≈67..78);
            # reject mid-screen player/world labels captured by the widened English toast ROI.
            if rw >= 120 and bx > rx + 44:
                continue
            accepted_single.append((score, text))
        accepted_single.sort(key=lambda item: item[0], reverse=True)
        return [text for _, text in accepted_single]

    # Dialogue lines may wrap or split horizontally across color highlights (e.g. teal fish name
    # + brown prose on the same line with 1-3px box jitter). Group into visual rows by vertical
    # center, then sort left-to-right within each row.
    accepted_dialogue: list[tuple[float, int, int, str]] = []
    for hit in hits:
        text = hit.text.strip()
        if not text:
            continue
        score = float(hit.score)
        if score < min_score:
            continue
        bx, by, bw, bh = hit.box
        if abs(bw - rw) <= 4 and abs(bh - rh) <= 4 and bh >= 44:
            continue
        cy = by + bh * 0.5
        accepted_dialogue.append((cy, bx, max(bh, 12), text))

    accepted_dialogue.sort(key=lambda item: (item[0], item[1]))
    rows: list[list[tuple[float, int, int, str]]] = []
    for item in accepted_dialogue:
        cy, _bx, bh, _txt = item
        if rows:
            row_cy = sum(elem[0] for elem in rows[-1]) / len(rows[-1])
            row_tol = max(14.0, 0.6 * min(bh, min(elem[2] for elem in rows[-1])))
            if abs(cy - row_cy) <= row_tol:
                rows[-1].append(item)
                continue
        rows.append([item])

    ordered: list[str] = []
    for row in rows:
        row.sort(key=lambda elem: elem[1])
        ordered.extend(elem[3] for elem in row)
    return ordered


def _read_catch_dialogue(runtime: _CatchOcrRuntime, frame: Frame) -> CatchOcrResult:
    roi = scale_bottom_anchored_roi(
        DIALOGUE_TEXT_ROI,
        runtime.capture_vertical_scale,
        pad_y=4,
    )
    texts = filter_catch_ocr_hits(
        runtime.ocr(roi=roi, frame=frame),
        roi=roi,
        min_score=DIALOGUE_CATCH_MIN_OCR_SCORE,
        single_line=False,
    )
    return extract_catch_info(texts, dialogue_only=True)


DEFAULT_RADIANT_SCREENSHOT_DIR = Path("config/fishing_screenshots")


def radiant_screenshot_dir(value: object) -> Path:
    from maapetit.agent.runtime_paths import data_directory

    configured = value.strip() if isinstance(value, str) else ""
    directory = Path(configured).expanduser() if configured else DEFAULT_RADIANT_SCREENSHOT_DIR
    return directory if directory.is_absolute() else data_directory(app_root()) / directory


def _save_radiant_screenshot(
    runtime: _CatchOcrRuntime, frame: Frame | None, directory: Path, *, mask_uid: bool = True, toast: bool = False,
) -> None:
    """Prefer the original game resolution while preserving the matching OCR frame as a fallback."""
    if not isinstance(frame, np.ndarray) or not frame.size:
        return
    controller = None if getattr(runtime, "stopped", False) else getattr(runtime, "controller", None)
    raw = capture_original_frame(controller, frame)
    if raw is not None:
        # Reeling buffers short-lived toasts. By the time OCR runs, the
        # live screen may already show the idle HUD without the catch.
        if not toast or score_catch_toast_frame(cv2.resize(raw, (1280, 720), interpolation=cv2.INTER_AREA)) > 0:
            frame = raw
    try:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        path = directory / f"{stamp}-{uuid4().hex[:8]}.png"
        save_image(path, frame, full_frame=mask_uid)
    except Exception as exc:
        runtime.log(f"焕彩截图保存失败，继续钓鱼（{type(exc).__name__}）。")
    else:
        runtime.log(f"已保存焕彩截图：{path.name}")


def recognize_catch_info(
    runtime: _CatchOcrRuntime,
    *,
    dialogue_frame: Frame | None = None,
    toast_frames: Sequence[Frame] = (),
    live_fallback: bool = True,
    screenshot_dir: Path | None = None,
    mask_screenshot_uid: bool = True,
) -> CatchOcrResult:
    """Recognize catch text, optionally saving the first frame with a radiant marker."""
    is_radiant = False

    def note_radiant(info: CatchOcrResult, frame: Frame | None, *, toast: bool = False) -> None:
        nonlocal is_radiant
        if info.is_radiant and not is_radiant:
            is_radiant = True
            if screenshot_dir is not None:
                _save_radiant_screenshot(runtime, frame, screenshot_dir, mask_uid=mask_screenshot_uid, toast=toast)

    dialogue_info = _read_catch_dialogue(runtime, dialogue_frame) if dialogue_frame is not None else CatchOcrResult()
    best_name = dialogue_info.name
    note_radiant(dialogue_info, dialogue_frame)
    if _is_known_fish_name(best_name) and (screenshot_dir is None or is_radiant):
        return CatchOcrResult(name=best_name, is_radiant=is_radiant)

    for frame in toast_frames:
        frame_rarity: str | None = None
        if score_catch_toast_frame(frame) > 0.0:
            rarity, _ = classify_catch_toast_rarity(frame)
            if rarity in ("gold", "purple", "normal"):
                frame_rarity = rarity
        t_hits = runtime.ocr(roi=CATCH_TOAST_ROI, frame=frame)
        t_texts = filter_catch_ocr_hits(
            t_hits,
            roi=CATCH_TOAST_ROI,
            min_score=CATCH_TOAST_MIN_OCR_SCORE,
            single_line=True,
        )
        info = extract_catch_info(t_texts, observed_rarity=frame_rarity)
        note_radiant(info, frame, toast=True)
        best_name = _pick_better_catch_name(best_name, info.name)
        if _is_known_fish_name(best_name) and (screenshot_dir is None or is_radiant):
            return CatchOcrResult(name=best_name, is_radiant=is_radiant)

    # Secondary check on wider stacked-toast ROI (top buffered frame only) in case a 2nd item
    # shifted the fish toast upward.
    if toast_frames:
        s_hits = runtime.ocr(roi=CATCH_TOAST_STACK_ROI, frame=toast_frames[0])
        s_texts = filter_catch_ocr_hits(
            s_hits,
            roi=CATCH_TOAST_STACK_ROI,
            min_score=CATCH_TOAST_MIN_OCR_SCORE,
            single_line=True,
        )
        info = extract_catch_info(s_texts)
        note_radiant(info, toast_frames[0], toast=True)
        best_name = _pick_better_catch_name(best_name, info.name)
        if _is_known_fish_name(best_name) and (screenshot_dir is None or is_radiant):
            return CatchOcrResult(name=best_name, is_radiant=is_radiant)

    if live_fallback and best_name is None:
        live = runtime.capture()
        l_hits = runtime.ocr(roi=CATCH_TOAST_ROI, frame=live)
        l_texts = filter_catch_ocr_hits(
            l_hits,
            roi=CATCH_TOAST_ROI,
            min_score=CATCH_TOAST_MIN_OCR_SCORE,
            single_line=True,
        )
        info = extract_catch_info(l_texts)
        note_radiant(info, live, toast=True)
        if _is_known_fish_name(info.name):
            return CatchOcrResult(name=info.name, is_radiant=is_radiant)
    return CatchOcrResult(name=best_name, is_radiant=is_radiant)


def _dialogue_text_changed(
    prev_frame: Frame,
    curr_frame: Frame,
    vertical_scale: float = 1.0,
) -> bool | None:
    """Return True/False when comparing real dialogue ROI pixels, or None for mismatched shapes."""
    if prev_frame.ndim != 3 or curr_frame.ndim != 3 or prev_frame.shape != curr_frame.shape:
        return None
    x, y, w, h = scale_bottom_anchored_roi(DIALOGUE_TEXT_ROI, vertical_scale, pad_y=4)
    fh, fw = curr_frame.shape[:2]
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(fw, x + w), min(fh, y + h)
    if x1 <= x0 or y1 <= y0:
        return None
    diff = np.abs(
        prev_frame[y0:y1, x0:x1].astype(np.int16) - curr_frame[y0:y1, x0:x1].astype(np.int16)
    )
    return float((diff.max(axis=2) >= 18).mean()) >= 0.0004


def wait_for_catch_dialogue_settle(
    runtime: _DialogueSettleRuntime,
    detect_dialogue: Callable[[Frame], DialogueHit | None],
    frame: Frame,
    hit: DialogueHit | None = None,
    *,
    max_polls: int = 12,
    poll_s: float = 0.18,
) -> tuple[Frame, DialogueHit | None]:
    """Wait until a catch/radiant dialogue finishes typewriter animation before OCRing it."""
    if hit is None:
        hit = detect_dialogue(frame)
    v_scale = runtime.capture_vertical_scale
    stable_streak = 0
    for poll_idx in range(max_polls):
        if hit is None or hit.kind != "typing" or runtime.stopped:
            break
        runtime.sleep(poll_s)
        newer = runtime.capture()
        newer_hit = detect_dialogue(newer)
        if newer_hit is None:
            # Dialogue vanished while waiting (e.g. user dismissed it); keep the last bubble frame.
            hit = None
            break
        changed = _dialogue_text_changed(frame, newer, vertical_scale=v_scale)
        frame, hit = newer, newer_hit
        if hit.kind != "typing":
            break
        if changed is False:
            stable_streak += 1
            if poll_idx >= 2 and stable_streak >= 3:
                break
        elif changed is True:
            stable_streak = 0
    return frame, hit


def finish_catch_dialogue(
    runtime: _FinishCatchDialogueRuntime,
    vision: FishingVisionProtocol,
    detect_dialogue: Callable[[Frame], DialogueHit | None],
    *,
    dialogue_frame: Frame | None = None,
    toast_frames: Sequence[Frame] = (),
    recognize_name: bool = False,
    detect_radiant: bool = False,
    screenshot_dir: Path | None = None,
    mask_screenshot_uid: bool = True,
) -> CatchOcrResult:
    """Read every catch page before dismissing it and return a single catch result without mutating external counters."""
    frame = dialogue_frame if dialogue_frame is not None else runtime.capture()
    hit = detect_dialogue(frame)
    name = None
    radiant = False
    for _ in range(8):
        if runtime.stopped:
            break
        # Wait for two-line catch/radiant typewriter animation to finish (up to ~2.16s).
        frame, hit = wait_for_catch_dialogue_settle(runtime, detect_dialogue, frame, hit)
        if runtime.stopped:
            break
        info = _read_catch_dialogue(runtime, frame)
        name = _pick_better_catch_name(name, info.name)
        if info.is_radiant and not radiant:
            radiant = True
            if screenshot_dir is not None:
                _save_radiant_screenshot(runtime, frame, screenshot_dir, mask_uid=mask_screenshot_uid)

        runtime.press_key("skip", post_delay=0.45)
        if runtime.stopped:
            break
        frame = runtime.capture()
        hit = detect_dialogue(frame)
        if hit is None and not is_idle_hud(vision, frame):
            runtime.sleep(0.35)
            frame = runtime.capture()
            hit = detect_dialogue(frame)
        if hit is None:
            break

    needs_name = recognize_name and (name is None or (bool(toast_frames) and not _is_known_fish_name(name)))
    needs_radiant = (screenshot_dir is not None or detect_radiant) and not radiant and bool(toast_frames)
    if not runtime.stopped and (needs_name or needs_radiant):
        fallback = recognize_catch_info(
            runtime,
            toast_frames=toast_frames,
            live_fallback=(needs_name and name is None),
            screenshot_dir=None if radiant else screenshot_dir,
            mask_screenshot_uid=mask_screenshot_uid,
        )
        name = _pick_better_catch_name(name, fallback.name)
        radiant |= fallback.is_radiant
    if not recognize_name:
        return CatchOcrResult(is_radiant=radiant)
    return CatchOcrResult(name=name, is_radiant=radiant)


def format_harvest_summary(
    counts: Counter[str],
    total_catches: int,
    fish_rarity: dict[str, str] | None = None,
) -> str:
    """Format caught fish counts into a concise human-readable log summary, marking purple/gold fish."""
    if not counts:
        return ""
    from maapetit.agent.fish_rarity import resolve_fish_rarity

    rarity_hints = fish_rarity or {}

    def _sort_key(item: tuple[str, int]) -> tuple[int, int]:
        name, cnt = item
        tier = resolve_fish_rarity(name, rarity_hints.get(name))
        rank = 0 if tier == "gold" else (1 if tier == "purple" else 2)
        return (rank, -cnt)

    parts: list[str] = []
    for name, cnt in sorted(counts.items(), key=_sort_key):
        tier = resolve_fish_rarity(name, rarity_hints.get(name))
        badge = "[金]" if tier == "gold" else ("[紫]" if tier == "purple" else "")
        parts.append(f"{name}{badge} ×{cnt}")
    body = "、".join(parts)
    named_total = sum(counts.values())
    if total_catches > named_total:
        return f"{body}（未识别名称 ×{total_catches - named_total}）"
    return body


# Normalized 1280x720 ROIs (scaled 2/3 from 1920x1080 verified coordinates, with upward/left
# tolerance for ~21-25 px bordered-window titlebar/DPI capture offsets).
BITE_SEARCH_ROI = (80, 40, 1120, 620)
TOOL_TAB_ROI = (1160, 535, 110, 95)
# Covers both bordered windowed (x~1127..1176) and fullscreen 16:9 (x~1157..1200) idle rod
# positions without reaching the jump icon (x>=1218) or the shifted active cast rod (x~1203..1246).
ROD_ACTION_ROI = (1104, 598, 108, 114)
# While aiming (holding LMB) or with the line cast in water, jump & Tab hide and
# the same white fishing-rod action silhouette shifts +70 px to the right (x: 1133 -> 1203).
ROD_ACTION_ACTIVE_ROI = (1176, 598, 90, 114)
WHEEL_SEARCH_ROI = (390, 115, 500, 485)
WHEEL_BADGE_ROI = (1035, 40, 235, 110)
WHEEL_CENTER_XY = (640, 360)
WHEEL_ROD_DEFAULT_XY = (642, 206)
RED_LINE_ROI = (80, 100, 1120, 480)

BITE_SCALES = (0.72, 0.80, 0.88, 0.96, 1.00, 1.08, 1.18, 1.30)
BITE_CC_THRESHOLD = 0.78
BITE_SQ_THRESHOLD = 0.70
ASSIST_DIM_ROD_BITE_CC_THRESHOLD = 0.90
ASSIST_DIM_ROD_BITE_SQ_THRESHOLD = 0.92

TOOL_TAB_CC_THRESHOLD = 0.75
TOOL_TAB_SQ_THRESHOLD = 0.75
ROD_ACTION_CC_THRESHOLD = 0.62
ROD_ACTION_SCALES = (1.0, 0.95, 0.90, 0.85)
WHEEL_ROD_SCALES = (1.05, 1.0, 0.95, 0.90, 0.85)
DIM_ROD_MIN_BRIGHTNESS = 170
DIM_ROD_CC_THRESHOLD = 0.80
WHEEL_ROD_CC_THRESHOLD = 0.62
VK_TAB = 0x09

# Reeling & anti-snap control timings (grounded in 《星布谷地》 fishing mechanics:
# across all 7 sea-fish struggle profiles, continuous pull during a red danger state snaps
# the line at 0.80s, ANY single non-input render frame resets the danger timer to 0.0s,
# red-state exit also requires a non-input frame once its duration elapses, and pulling
# during red always beats releasing by 0.25-1.30 m/s).
INITIAL_LIFT_HOLD_S = 1.10
RED_HOLD_S = 0.16
RED_RELEASE_S = 0.045
RED_CLEAR_CONFIRM_FRAMES = 1
# Backward-compatible aliases (old pulsed-tap naming).
RED_TAP_PULSE_S = RED_HOLD_S
RED_TAP_INTERVAL_S = RED_HOLD_S + RED_RELEASE_S
# HDR red-blind safety heartbeat: caps continuous hold well below the 0.80s snap ceiling
# (~91% duty cycle) ONLY when Windows HDR is active (washing out HSV red detection).
# Normal SDR sessions keep 100% pure continuous hold whenever no red line is present.
HDR_HEARTBEAT_HOLD_S = 0.48
HDR_HEARTBEAT_RELEASE_S = 0.045
# Minimum continuous hold before an entry-red flush fires (avoids double-flushing on 1-frame flicker).
_RED_ENTRY_MIN_HOLD_S = 0.08
_RED_EVENT_DEBOUNCE_S = 0.35


@dataclass(frozen=True)
class BiteHit:
    scale: float
    cc_score: float
    sq_score: float
    box: tuple[int, int, int, int]


@dataclass(frozen=True)
class ReelResult:
    outcome: str  # "caught" | "new_catch" | "timeout" | "focus_lost" | "stopped"
    red_events: int
    used_background: bool
    dialogue_frame: Frame | None = None
    catch_toast_frames: tuple[Frame, ...] = ()
    toast_detected: bool = False


def _lines_compatible(
    a: tuple[int, int, int, int],
    b: tuple[int, int, int, int],
    *,
    max_angle_deg: float = 18.0,
    max_perp_px: float = 24.0,
) -> bool:
    """Return True if two line segments share orientation and lie near the same line."""
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    avx, avy = float(ax2 - ax1), float(ay2 - ay1)
    bvx, bvy = float(bx2 - bx1), float(by2 - by1)
    alen = math.hypot(avx, avy)
    if alen < 1.0:
        return False
    angle_a = math.atan2(avy, avx)
    angle_b = math.atan2(bvy, bvx)
    angle_diff = abs((angle_b - angle_a + math.pi / 2.0) % math.pi - math.pi / 2.0)
    if angle_diff >= math.radians(max_angle_deg):
        return False
    mx = (bx1 + bx2) * 0.5 - ax1
    my = (by1 + by2) * 0.5 - ay1
    perp = abs(avx * my - avy * mx) / alen
    return perp <= max_perp_px


def _segments_match_static_bg(
    seg: tuple[int, int, int, int],
    bg_seg: tuple[int, int, int, int],
    *,
    max_angle_deg: float = 18.0,
    max_perp_px: float = 28.0,
    margin_px: float = 36.0,
) -> bool:
    """Return True when `seg` overlaps a static background segment sampled during the white-line lift."""
    if not _lines_compatible(seg, bg_seg, max_angle_deg=max_angle_deg, max_perp_px=max_perp_px):
        return False
    bx1, by1, bx2, by2 = bg_seg
    bvx, bvy = float(bx2 - bx1), float(by2 - by1)
    blen = math.hypot(bvx, bvy)
    if blen < 1.0:
        return False
    ux, uy = bvx / blen, bvy / blen
    ax1, ay1, ax2, ay2 = seg
    p1 = (ax1 - bx1) * ux + (ay1 - by1) * uy
    p2 = (ax2 - bx1) * ux + (ay2 - by1) * uy
    lo, hi = (p1, p2) if p1 <= p2 else (p2, p1)
    return hi >= -margin_px and lo <= blen + margin_px


class RoundLineLock:
    """Latch a broad search region around the active fishing line for the current reel round.

    Once two geometrically compatible line observations confirm the line's position,
    restricting subsequent checks to a padded bounding box around that line prevents
    unrelated red shore/lantern/NPC details elsewhere in the water band from triggering
    false anti-snap pauses.
    """

    def __init__(self, bounds: tuple[int, int, int, int] = RED_LINE_ROI):
        self._bounds = bounds
        self.region: tuple[int, int, int, int] | None = None
        self._anchor: tuple[int, int, int, int] | None = None
        self._box: tuple[int, int, int, int] | None = None
        self._samples = 0

    def reset(self) -> None:
        self.region = None
        self._anchor = None
        self._box = None
        self._samples = 0

    def observe(self, line: tuple[int, int, int, int] | None) -> tuple[int, int, int, int] | None:
        if self.region is not None or line is None:
            return self.region
        x1, y1, x2, y2 = line
        seg_box = (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))
        if self._anchor is not None and _lines_compatible(self._anchor, line):
            ax0, ay0, ax1, ay1 = self._box or seg_box
            self._box = (min(ax0, seg_box[0]), min(ay0, seg_box[1]), max(ax1, seg_box[2]), max(ay1, seg_box[3]))
            self._samples += 1
        else:
            self._anchor = line
            self._box = seg_box
            self._samples = 1
        if self._samples >= 2 and self._box is not None:
            bx, by, bw, bh = self._bounds
            x0 = max(bx, self._box[0] - 110)
            y0 = max(by, self._box[1] - 75)
            x1_clamped = min(bx + bw, self._box[2] + 110)
            y1_clamped = min(by + bh, self._box[3] + 75)
            if x1_clamped - x0 >= 140 and y1_clamped - y0 >= 60:
                self.region = (x0, y0, x1_clamped - x0, y1_clamped - y0)
        return self.region


class ReelBackgroundModel:
    """Camera-aligned dual-snapshot static redness baseline for side-view reeling.

    Tracks recent non-red frames via 1/4-res phase correlation and builds a dilated
    pixel-wise `min(aligned_old, latest)` static redness floor across a >=0.30s span:
    - Static red clutter (wooden pier railings, red posts, dusk pink sand, red outfits)
      stays red across both snapshots -> preserved in baseline -> suppressed pixel-wise.
    - A fishing line transitioning white/yellow -> orange -> red (or re-entering red after
      clearing) is non-red in at least one snapshot -> `min ≈ 0` -> full delta signal.
    - On low phase-correlation confidence or large camera jumps, fails open (`None`) so
      single-frame red detection still guards against line snaps without regression.
    """

    _SUBSAMPLE = 4
    _OBSERVE_INTERVAL_S = 0.16
    _MIN_SPAN_S = 0.30
    _DILATE_KSIZE = 9
    _MIN_PHASE_RESPONSE = 0.15
    _MAX_SHIFT_X = 120
    _MAX_SHIFT_Y = 90
    MIN_DELTA_RED = 28

    def __init__(self, bounds: tuple[int, int, int, int] = RED_LINE_ROI):
        self.bounds = bounds
        _, _, rw, rh = bounds
        self._sw = max(16, int(rw) // self._SUBSAMPLE)
        self._sh = max(16, int(rh) // self._SUBSAMPLE)
        self._hann: Frame | None = None
        self._kernel: Frame | None = None
        self._history: deque[tuple[float, Frame, Frame, Frame]] = deque(maxlen=16)
        self._locked_bg: tuple[Frame, Frame, Frame] | None = None
        self._last_observe_ts = -1e9
        self._cached_frame_id: int | None = None
        self._cached_aligned: tuple[Frame, Frame, tuple[int, int, int, int]] | None = None
        self.last_shift: tuple[int, int] = (0, 0)
        self.last_response: float = 0.0

    def reset(self) -> None:
        self._history.clear()
        self._locked_bg = None
        self._last_observe_ts = -1e9
        self._cached_frame_id = None
        self._cached_aligned = None
        self.last_shift = (0, 0)
        self.last_response = 0.0

    def _valid_frame(self, frame: Frame) -> bool:
        if not isinstance(frame, np.ndarray) or frame.ndim != 3 or frame.shape[2] < 3:
            return False
        rx, ry, rw, rh = self.bounds
        fh, fw = frame.shape[:2]
        return rx >= 0 and ry >= 0 and rw >= 32 and rh >= 32 and (rx + rw) <= fw and (ry + rh) <= fh

    def _small_gray(self, frame: Frame) -> Frame:
        rx, ry, rw, rh = self.bounds
        sub = frame[ry : ry + rh : self._SUBSAMPLE, rx : rx + rw : self._SUBSAMPLE]
        gray = cv2.cvtColor(sub, cv2.COLOR_BGR2GRAY)
        if gray.shape[1] != self._sw or gray.shape[0] != self._sh:
            gray = cv2.resize(gray, (self._sw, self._sh), interpolation=cv2.INTER_AREA)
        return gray.astype(np.float32)

    def _extract_red_maps(self, frame: Frame) -> tuple[Frame, Frame]:
        rx, ry, rw, rh = self.bounds
        roi = frame[ry : ry + rh, rx : rx + rw]
        b_u8 = roi[:, :, 0]
        g_u8 = roi[:, :, 1]
        r_u8 = roi[:, :, 2]
        red_pos = cv2.subtract(r_u8, cv2.max(g_u8, b_u8))
        rg_pos = cv2.subtract(r_u8, g_u8)
        return red_pos, rg_pos

    @staticmethod
    def _shift_u8(img: Frame, dx: int, dy: int) -> Frame:
        if dx == 0 and dy == 0:
            return img
        h, w = img.shape[:2]
        out = np.zeros_like(img)
        sx0 = max(0, -dx)
        sx1 = min(w, w - dx)
        sy0 = max(0, -dy)
        sy1 = min(h, h - dy)
        dx0 = max(0, dx)
        dx1 = min(w, w + dx)
        dy0 = max(0, dy)
        dy1 = min(h, h + dy)
        if sx1 > sx0 and sy1 > sy0:
            out[dy0:dy1, dx0:dx1] = img[sy0:sy1, sx0:sx1]
        return out

    def _align_shift(self, src_small: Frame, dst_small: Frame) -> tuple[int, int, float, bool]:
        if self._hann is None:
            self._hann = cv2.createHanningWindow((self._sw, self._sh), cv2.CV_32F)
        (dx_s, dy_s), resp = cv2.phaseCorrelate(src_small, dst_small, self._hann)
        dx_f = float(dx_s)
        dy_f = float(dy_s)
        resp_f = float(resp)
        if not (math.isfinite(dx_f) and math.isfinite(dy_f) and math.isfinite(resp_f)):
            return 0, 0, 0.0, False
        dx = int(round(dx_f * self._SUBSAMPLE))
        dy = int(round(dy_f * self._SUBSAMPLE))
        ok = (
            resp_f >= self._MIN_PHASE_RESPONSE
            and abs(dx) <= self._MAX_SHIFT_X
            and abs(dy) <= self._MAX_SHIFT_Y
        )
        return dx, dy, resp_f, ok

    def observe_safe(self, ts: float, frame: Frame) -> bool:
        """Record a non-red frame and refresh the dilated dual-snapshot static redness floor."""
        if (ts - self._last_observe_ts) < self._OBSERVE_INTERVAL_S:
            return False
        if not self._valid_frame(frame):
            return False
        self._last_observe_ts = ts
        small = self._small_gray(frame)
        red_pos, rg_pos = self._extract_red_maps(frame)
        self._history.append((ts, small, red_pos, rg_pos))

        old = self._history[0]
        for item in self._history:
            if (ts - item[0]) >= self._MIN_SPAN_S:
                old = item
        if old is self._history[-1]:
            min_red, min_rg = red_pos, rg_pos
        else:
            dx, dy, _, ok = self._align_shift(old[1], small)
            if ok:
                min_red = np.minimum(self._shift_u8(old[2], dx, dy), red_pos)
                min_rg = np.minimum(self._shift_u8(old[3], dx, dy), rg_pos)
            else:
                min_red, min_rg = red_pos, rg_pos

        if self._kernel is None:
            self._kernel = cv2.getStructuringElement(
                cv2.MORPH_ELLIPSE, (self._DILATE_KSIZE, self._DILATE_KSIZE)
            )
        self._locked_bg = (
            small,
            cv2.dilate(min_red, self._kernel),
            cv2.dilate(min_rg, self._kernel),
        )
        self._cached_frame_id = None
        self._cached_aligned = None
        return True

    def aligned_bg(
        self, frame: Frame
    ) -> tuple[Frame, Frame, tuple[int, int, int, int]] | None:
        """Return `(aligned_dilated_red, aligned_dilated_rg, bounds)` or `None` (fail-open)."""
        if self._locked_bg is None or not self._valid_frame(frame):
            return None
        fid = id(frame)
        if self._cached_frame_id == fid:
            return self._cached_aligned
        ref_small, dil_red, dil_rg = self._locked_bg
        small_cur = self._small_gray(frame)
        dx, dy, resp, ok = self._align_shift(ref_small, small_cur)
        self.last_shift = (dx, dy)
        self.last_response = resp
        if not ok:
            self._cached_frame_id = fid
            self._cached_aligned = None
            return None
        aligned = (
            self._shift_u8(dil_red, dx, dy),
            self._shift_u8(dil_rg, dx, dy),
            self.bounds,
        )
        self._cached_frame_id = fid
        self._cached_aligned = aligned
        return aligned


def tool_tab_match_scores(
    frame: Frame, template: Frame, *, roi: tuple[int, int, int, int] = TOOL_TAB_ROI,
) -> tuple[float, float]:
    """Match the idle Tab badge, allowing the equipped tool to change above the keycap."""
    def scores(crop: Frame, tpl: Frame) -> tuple[float, float]:
        th, tw = tpl.shape[:2]
        if crop.shape[0] < th or crop.shape[1] < tw:
            return (0.0, 0.0)
        corr = cv2.matchTemplate(crop, tpl, cv2.TM_CCOEFF_NORMED)
        _, cc, _, (x, y) = cv2.minMaxLoc(corr)
        patch = crop[y:y + th, x:x + tw]
        sq = 1.0 - float(cv2.matchTemplate(patch, tpl, cv2.TM_SQDIFF_NORMED)[0, 0])
        return float(cc), sq

    x, y, w, h = roi
    full_scores = scores(frame[y:y + h, x:x + w], template)
    if full_scores[0] >= TOOL_TAB_CC_THRESHOLD and full_scores[1] >= TOOL_TAB_SQ_THRESHOLD:
        return full_scores

    # The top of tool_tab.png includes the rim of the fishing tool. Compare only
    # the bottom keycap so a watering bucket or a differently sized tool can match.
    key_cap = template[12:]
    kh, kw = key_cap.shape[:2]
    if kh == 0:
        return full_scores
    # A larger tool above the keycap pushes it below the nominal ROI, so keep the
    # original 660 px vertical slack while still honouring the mapped HUD x range.
    crop = frame[y:min(660, frame.shape[0]), x:min(frame.shape[1], x + w)]
    for scale in (1.0, 0.90, 1.10):
        tpl = key_cap if scale == 1.0 else cv2.resize(key_cap, (kw, round(kh * scale)))
        cc, sq = scores(crop, tpl)
        if cc >= 0.82 and sq >= 0.85:
            return cc, sq
    return full_scores


class FishingVision:
    """Fast local OpenCV detectors for 《星布谷地》 fishing cues (1280x720)."""

    def __init__(
        self,
        image_root: Path = RESOURCE / "image" / "fishing",
        *,
        fullscreen: bool = False,
        horizontal_scale_fn: Callable[[], float] | None = None,
    ):
        self._fullscreen = fullscreen
        self._image_root = image_root
        self._horizontal_scale_fn = horizontal_scale_fn
        self._horizontal_scale = 1.0
        self._bite_templates: list[tuple[float, Frame]] = []
        self._bite_templates_half: list[tuple[float, Frame]] = []
        self._max_bite_dim: int = 32
        self._tool_tab: Frame | None = None
        self._rod_action_templates: list[Frame] = []
        self._wheel_rod_mask: Frame | None = None
        self._wheel_rod_templates: list[Frame] = []
        self._load_templates()

    def _sync_horizontal_scale(self) -> None:
        """Reload templates when the ultrawide horizontal squeeze changes.

        Templates are calibrated on 1280x720. An ultrawide capture squeezed back to 1280
        leaves every glyph `horizontal_scale` narrower, so the same squeeze is baked into
        the templates. Vision objects are built before the first screenshot, hence the
        lazy check instead of a constructor argument.
        """
        scale_fn = self._horizontal_scale_fn
        scale = float(scale_fn()) if scale_fn is not None else 1.0
        if abs(scale - self._horizontal_scale) > 1e-3:
            self._horizontal_scale = scale
            self._load_templates()

    def _load_bgr(self, filename: str) -> Frame | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_UNCHANGED)
        if raw is None or raw.ndim != 3:
            return None
        return np.ascontiguousarray(raw[:, :, :3])

    def _load_gray(self, filename: str) -> Frame | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
        if raw is None or raw.ndim != 2:
            return None
        return np.ascontiguousarray(raw)

    def _load_templates(self) -> None:
        hx = self._horizontal_scale
        self._bite_templates.clear()
        self._bite_templates_half.clear()
        self._rod_action_templates = []
        self._wheel_rod_templates = []
        self._tool_tab = None
        self._wheel_rod_mask = None
        bite = self._load_bgr("bite_icon.png")
        if bite is not None:
            bh, bw = bite.shape[:2]
            max_dim = 0
            for scale in BITE_SCALES:
                sw = max(8, int(round(bw * scale * hx)))
                sh = max(8, int(round(bh * scale)))
                interp = cv2.INTER_AREA if scale < 1.0 or hx < 1.0 else cv2.INTER_CUBIC
                scaled = (
                    bite
                    if (sw, sh) == (bw, bh)
                    else cv2.resize(bite, (sw, sh), interpolation=interp)
                )
                scaled_c = np.ascontiguousarray(scaled)
                self._bite_templates.append((scale, scaled_c))
                max_dim = max(max_dim, sw, sh)
                hw = max(5, int(round(sw * 0.5)))
                hh = max(5, int(round(sh * 0.5)))
                half = cv2.resize(scaled_c, (hw, hh), interpolation=cv2.INTER_AREA)
                self._bite_templates_half.append((scale, np.ascontiguousarray(half)))
            if max_dim > 0:
                self._max_bite_dim = max_dim
        self._tool_tab = self._load_bgr("tool_tab.png")
        if self._tool_tab is not None and abs(hx - 1.0) > 1e-3:
            th, tw = self._tool_tab.shape[:2]
            self._tool_tab = np.ascontiguousarray(cv2.resize(
                self._tool_tab, (max(1, int(round(tw * hx))), th), interpolation=cv2.INTER_AREA))
        rod_action = self._load_gray("rod_action_icon.png")
        if rod_action is not None:
            self._rod_action_templates = [
                anisotropic_scale(rod_action, scale, hx) for scale in ROD_ACTION_SCALES
            ]
        wheel_rod = self._load_gray("wheel_rod_icon.png")
        self._wheel_rod_mask = wheel_rod
        if wheel_rod is not None:
            self._wheel_rod_templates = [
                anisotropic_scale(wheel_rod, scale, hx) for scale in WHEEL_ROD_SCALES
            ]

    @property
    def bite_ready(self) -> bool:
        return bool(self._bite_templates)

    @property
    def tool_tab_ready(self) -> bool:
        return self._tool_tab is not None

    @property
    def rod_action_ready(self) -> bool:
        return bool(self._rod_action_templates)

    def _match_bite_in_crop(
        self,
        sub: Frame,
        ox: int,
        oy: int,
        best: BiteHit | None,
    ) -> BiteHit | None:
        sh, sw = sub.shape[:2]
        for scale, tpl in self._bite_templates:
            th, tw = tpl.shape[:2]
            if sh < th or sw < tw:
                continue
            cc_map = cv2.matchTemplate(sub, tpl, cv2.TM_CCOEFF_NORMED)
            _, max_val, _, max_loc = cv2.minMaxLoc(cc_map)
            cc_score = float(max_val)
            if cc_score < BITE_CC_THRESHOLD:
                continue
            lx, ly = int(max_loc[0]), int(max_loc[1])
            patch = sub[ly : ly + th, lx : lx + tw]
            sq_val = float(cv2.matchTemplate(patch, tpl, cv2.TM_SQDIFF_NORMED)[0, 0])
            sq_score = 1.0 - sq_val
            if sq_score < BITE_SQ_THRESHOLD:
                continue
            if best is None or cc_score > best.cc_score:
                best = BiteHit(
                    scale=scale,
                    cc_score=cc_score,
                    sq_score=sq_score,
                    box=(ox + lx, oy + ly, tw, th),
                )
        return best

    @timed_fn("recognition")
    def detect_bite(self, frame: Frame) -> BiteHit | None:
        """Multi-scale shape + color match for the golden hook bite icon.

        Pre-filters `BITE_SEARCH_ROI` at half resolution for compact warm-gold clusters
        (the bite icon is >60% bright golden yellow) and runs exact full-resolution
        8-scale template matching only inside padded candidate boxes, falling back to a
        half-resolution coarse-to-fine pyramid when warm tones cover a large area.
        """
        if not self._bite_templates:
            return None
        self._sync_horizontal_scale()
        rx, ry, rw, rh = BITE_SEARCH_ROI
        crop = frame[ry : ry + rh, rx : rx + rw]
        ch, cw = crop.shape[:2]
        if ch < 16 or cw < 16:
            return None

        # 1. Half-res INTER_AREA luminous-gold candidate localization (avoids stride aliasing
        #    and reuses `crop_half` in step 2 coarse-to-fine pyramid fallback).
        # The bite icon is >60% bright UI gold (V_med~243, R~243, G~205, B~95), well above
        # sunlit/sunset beach sand (R~160..195).
        crop_half = cv2.resize(
            crop,
            (max(8, cw // 2), max(8, ch // 2)),
            interpolation=cv2.INTER_AREA,
        )
        hh_c, hw_c = crop_half.shape[:2]
        sx = cw / float(hw_c)
        sy = ch / float(hh_c)
        hb = crop_half[:, :, 0].astype(np.int16)
        hg = crop_half[:, :, 1].astype(np.int16)
        hr = crop_half[:, :, 2].astype(np.int16)
        gold_half = (
            (hr >= 200)
            & (hg >= 150)
            & ((hr - hb) >= 65)
            & ((hg - hb) >= 35)
        ).astype(np.uint8) * 255

        if int(cv2.countNonZero(gold_half)) < 8:
            return None

        gold_dil = cv2.dilate(
            gold_half,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)),
        )
        num_g, _, stats_g, _ = cv2.connectedComponentsWithStats(gold_dil)
        pad = self._max_bite_dim + 12
        boxes: list[tuple[int, int, int, int]] = []
        for lbl in range(1, num_g):
            gx, gy, gw, gh, _ = stats_g[lbl]
            # Verify raw golden pixels inside component (even 0.72x bite icon has ~28+ half-res px).
            raw_px = int(cv2.countNonZero(gold_half[gy : gy + gh, gx : gx + gw]))
            if raw_px < 8:
                continue
            x0 = max(0, int(int(gx) * sx) - pad)
            y0 = max(0, int(int(gy) * sy) - pad)
            x1 = min(cw, int(int(gx + gw) * sx) + 1 + pad)
            y1 = min(ch, int(int(gy + gh) * sy) + 1 + pad)
            boxes.append((x0, y0, x1, y1))

        if not boxes:
            return None

        # Merge overlapping candidate boxes to avoid redundant template matching.
        merged: list[list[int]] = []
        for x0, y0, x1, y1 in sorted(boxes):
            placed = False
            for mb in merged:
                if x0 <= mb[2] and x1 >= mb[0] and y0 <= mb[3] and y1 >= mb[1]:
                    mb[0] = min(mb[0], x0)
                    mb[1] = min(mb[1], y0)
                    mb[2] = max(mb[2], x1)
                    mb[3] = max(mb[3], y1)
                    placed = True
                    break
            if not placed:
                merged.append([x0, y0, x1, y1])

        total_area = sum((b[2] - b[0]) * (b[3] - b[1]) for b in merged)
        best: BiteHit | None = None
        if total_area <= int(cw * ch * 0.20) and len(merged) <= 10:
            for x0, y0, x1, y1 in merged:
                best = self._match_bite_in_crop(crop[y0:y1, x0:x1], rx + x0, ry + y0, best)
            return best

        # 2. Coarse-to-fine 0.5x fallback when bright warm sand/glint fills >20% of ROI (or >10 boxes);
        # directly reuses `crop_half` computed above to avoid a duplicate INTER_AREA resize.
        peaks: list[tuple[float, int, int]] = []
        coarse_thresh = BITE_CC_THRESHOLD - 0.16
        for _, tpl_h in self._bite_templates_half:
            th, tw = tpl_h.shape[:2]
            if hh_c < th or hw_c < tw:
                continue
            cc_h = cv2.matchTemplate(crop_half, tpl_h, cv2.TM_CCOEFF_NORMED)
            _, mv, _, ml = cv2.minMaxLoc(cc_h)
            if float(mv) >= coarse_thresh:
                peaks.append((float(mv), int(round(int(ml[0]) * sx)), int(round(int(ml[1]) * sy))))
        peaks.sort(key=lambda item: item[0], reverse=True)
        chosen: list[tuple[int, int]] = []
        for _, px, py in peaks:
            if all(abs(px - ox) > 24 or abs(py - oy) > 24 for ox, oy in chosen):
                chosen.append((px, py))
                if len(chosen) >= 4:
                    break
        for px, py in chosen:
            x0 = max(0, px - pad)
            y0 = max(0, py - pad)
            x1 = min(cw, px + self._max_bite_dim + pad)
            y1 = min(ch, py + self._max_bite_dim + pad)
            best = self._match_bite_in_crop(crop[y0:y1, x0:x1], rx + x0, ry + y0, best)
        return best

    def tool_tab_scores(self, frame: Frame) -> tuple[float, float]:
        self._sync_horizontal_scale()
        if self._tool_tab is None:
            return (0.0, 0.0)
        return tool_tab_match_scores(
            frame, self._tool_tab, roi=hud_roi(TOOL_TAB_ROI, self._horizontal_scale),
        )

    def is_tool_visible(
        self,
        frame: Frame,
        runtime: _OcrRuntime | None = None,
        *,
        allow_ocr: bool = False,
    ) -> bool:
        """Return True when the bottom-right `Tab` tool indicator is visible (idle / not fishing)."""
        if self._tool_tab is not None:
            cc_score, sq_score = self.tool_tab_scores(frame)
            if cc_score >= TOOL_TAB_CC_THRESHOLD and sq_score >= TOOL_TAB_SQ_THRESHOLD:
                return True
        if allow_ocr and runtime is not None:
            self._sync_horizontal_scale()
            hits = runtime.ocr(
                roi=hud_roi(TOOL_TAB_ROI, self._horizontal_scale), frame=frame,
            )
            for hit in hits:
                if "tab" in hit.text.lower():
                    return True
        return False

    def rod_action_score(
        self,
        frame: Frame,
        *,
        roi: tuple[int, int, int, int] = ROD_ACTION_ROI,
        min_brightness: int = 195,
    ) -> float:
        """Match the skin-independent bottom-right white fishing-rod action silhouette."""
        if not self._rod_action_templates:
            return 0.0
        self._sync_horizontal_scale()
        rx, ry, rw, rh = hud_roi(roi, self._horizontal_scale)
        crop = frame[ry : ry + rh, rx : rx + rw]
        if not crop.size:
            return 0.0
        hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
        v = hsv[:, :, 2]
        s = hsv[:, :, 1]
        h, w = v.shape

        def _match(mask: Frame) -> float:
            if int(np.count_nonzero(mask)) < 80:
                return 0.0
            return max(
                (
                    float(cv2.matchTemplate(mask, template, cv2.TM_CCOEFF_NORMED).max())
                    for template in self._rod_action_templates
                    if template.shape[0] <= h and template.shape[1] <= w
                ),
                default=0.0,
            )

        white_mask = ((v >= min_brightness) & (s <= 60)).astype(np.uint8) * 255
        nz = int(np.count_nonzero(white_mask))
        best = _match(white_mask) if nz >= 80 else 0.0
        if best >= ROD_ACTION_CC_THRESHOLD:
            return best

        # Bright winter snow / pale pavement (V~195..215, low S) floods `white_mask` and drowns
        # out the thin white rod silhouette. Re-segment using a tighter highlight cutoff and a
        # local-contrast morphological white top-hat stroke mask so bright ground stays excluded.
        fill_ratio = float(nz) / float(max(1, white_mask.size))
        if fill_ratio >= 0.14:
            hi_v = max(int(min_brightness) + 30, 225)
            hi_mask = ((v >= hi_v) & (s <= 55)).astype(np.uint8) * 255
            best = max(best, _match(hi_mask))
            if best < ROD_ACTION_CC_THRESHOLD:
                kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
                tophat = cv2.morphologyEx(v, cv2.MORPH_TOPHAT, kernel)
                th_mask = ((tophat >= 12) & (v >= min_brightness) & (s <= 65)).astype(np.uint8) * 255
                best = max(best, _match(th_mask))
        return best

    def is_fishing_rod_equipped(self, frame: Frame) -> bool:
        """Return True when the bottom-right HUD shows the fishing rod as the idle active tool."""
        if self.rod_action_score(frame) >= ROD_ACTION_CC_THRESHOLD:
            return True
        # A dim idle HUD can lose every pixel at the normal brightness cutoff.
        # Require the Tab badge and a stronger silhouette match for this fallback.
        return (
            self.is_tool_visible(frame)
            and self.rod_action_score(frame, min_brightness=DIM_ROD_MIN_BRIGHTNESS) >= DIM_ROD_CC_THRESHOLD
        )

    def is_fishing_rod_active(self, frame: Frame) -> bool:
        """Return True when the rod icon is in its shifted active slot (aiming or cast in water).

        Requires the `Tab` tool-wheel badge to be hidden (when template is loaded) so normal idle
        tools near the jump icon cannot trigger a false positive.
        """
        if self.tool_tab_ready and self.is_tool_visible(frame):
            return False
        if self.rod_action_score(frame, roi=ROD_ACTION_ACTIVE_ROI) >= ROD_ACTION_CC_THRESHOLD:
            return True
        return (
            self.tool_tab_ready
            and self.rod_action_score(
                frame, roi=ROD_ACTION_ACTIVE_ROI, min_brightness=DIM_ROD_MIN_BRIGHTNESS,
            ) >= DIM_ROD_CC_THRESHOLD
        )

    def detect_assist_bite(self, frame: Frame, *, tab_visible: bool | None = None) -> BiteHit | None:
        """Confirm a resident reel cue, including a dim full-screen fishing HUD."""
        if tab_visible is None:
            tab_visible = self.is_tool_visible(frame)
        if tab_visible:
            return None
        if not self.rod_action_ready or self.rod_action_score(frame, roi=ROD_ACTION_ACTIVE_ROI) >= ROD_ACTION_CC_THRESHOLD:
            return self.detect_bite(frame)
        if not self._fullscreen or self.is_fishing_rod_equipped(frame):
            return None
        dim_score = self.rod_action_score(
            frame, roi=ROD_ACTION_ACTIVE_ROI, min_brightness=DIM_ROD_MIN_BRIGHTNESS,
        )
        if dim_score < ROD_ACTION_CC_THRESHOLD:
            return None
        bite = self.detect_bite(frame)
        if (bite is not None and bite.cc_score >= ASSIST_DIM_ROD_BITE_CC_THRESHOLD
                and bite.sq_score >= ASSIST_DIM_ROD_BITE_SQ_THRESHOLD):
            return bite
        return None

    def find_wheel_rod_slot(self, frame: Frame) -> tuple[int, int] | None:
        """Locate the fishing rod icon inside an open Tab radial tool wheel (1280x720)."""
        self._sync_horizontal_scale()
        templates = self._wheel_rod_templates
        if not templates:
            if self._wheel_rod_mask is None:
                return None
            templates = [self._wheel_rod_mask]
        rx, ry, rw, rh = WHEEL_SEARCH_ROI
        crop = frame[ry : ry + rh, rx : rx + rw]
        if not crop.size:
            return None
        ch, cw = crop.shape[:2]
        if not any(ch >= tpl.shape[0] and cw >= tpl.shape[1] for tpl in templates):
            return None
        hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
        bright_bg = (hsv[:, :, 2] >= 170).astype(np.uint8) * 255
        bright_dil = cv2.dilate(bright_bg, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
        glyph_mask = ((hsv[:, :, 2] < 135) & (bright_dil > 0)).astype(np.uint8) * 255
        if int(np.count_nonzero(glyph_mask)) < 120:
            return None
        best_val = -1.0
        best_center: tuple[int, int] | None = None
        for tpl in templates:
            th, tw = tpl.shape[:2]
            if ch < th or cw < tw:
                continue
            res = cv2.matchTemplate(glyph_mask, tpl, cv2.TM_CCOEFF_NORMED)
            _, max_val, _, max_loc = cv2.minMaxLoc(res)
            score = float(max_val)
            if score > best_val:
                best_val = score
                best_center = (rx + int(max_loc[0]) + tw // 2, ry + int(max_loc[1]) + th // 2)
        if best_center is None or best_val < WHEEL_ROD_CC_THRESHOLD:
            return None
        return best_center

    @staticmethod
    def is_wheel_slot_highlighted(frame: Frame, slot_xy: tuple[int, int]) -> bool:
        """Return True when the Tab wheel slot at `slot_xy` has the bright golden selection fill."""
        h, w = frame.shape[:2]
        cx, cy = int(slot_xy[0]), int(slot_xy[1])
        x0, y0 = max(0, cx - 48), max(0, cy - 48)
        x1, y1 = min(w, cx + 48), min(h, cy + 48)
        if x1 <= x0 or y1 <= y0:
            return False
        hsv = cv2.cvtColor(frame[y0:y1, x0:x1], cv2.COLOR_BGR2HSV)
        gold = (
            (hsv[:, :, 0] >= 14)
            & (hsv[:, :, 0] <= 36)
            & (hsv[:, :, 1] >= 95)
            & (hsv[:, :, 2] >= 185)
        )
        return int(np.count_nonzero(gold)) >= 900

    @staticmethod
    def detect_red_line(
        frame: Frame,
        region: tuple[int, int, int, int] = RED_LINE_ROI,
        *,
        ignore_segments: Iterable[tuple[int, int, int, int]] = (),
        bg_model: ReelBackgroundModel | None = None,
    ) -> tuple[int, int, int, int] | None:
        """Detect the taut thin red fishing line (anti-snap signal) and return its 1280x720 segment.

        Combines HSV vivid/AA red masks with optional camera-aligned pixel-wise static
        background redness subtraction (`bg_model`), continuous two-sided redness-ridge
        verification (rejecting smooth sunset sand gradients, wet shorelines, bridge edges,
        and solid red props that binary masks slice into thin contours), and static-background
        segment exclusion learned during the guaranteed white-line hookset lift.
        """
        rx, ry, rw, rh = region
        fh, fw = frame.shape[:2]
        rx = max(0, min(fw - 1, int(rx)))
        ry = max(0, min(fh - 1, int(ry)))
        rw = max(1, min(fw - rx, int(rw)))
        rh = max(1, min(fh - ry, int(rh)))
        roi = frame[ry : ry + rh, rx : rx + rw]
        hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)

        # Game danger fishing line is vivid bright red RGBA(1.0, 0.175, 0.175) across all 23 fish
        # configs; under Unity URP ACES Filmic + sunset grading, bright emissive danger red shifts
        # up to H=5..8 (V~250) while non-danger orange struggle states sit at H=13..20.
        # Tier 1 (vivid red, day/sunset/night):
        # - High hue [166, 179]: cool/water-blended red; excludes dull dark wet shoreline sand
        #   borders (S<=95, V<=135).
        # - Pure red [0, 2]: matches linear/sRGB and gamma-blended red core.
        # - Warm red [3, 8]: high saturation & brightness catches sunset ACES-skewed danger red
        #   while the two-sided continuous redness-ridge check rejects sunset sand gradients.
        # Tier 2 (bright AA pure red): catches thin 1.5-2px anti-aliased red lines over sunlit teal
        # water, white caustics, and surf foam where saturation dips to 75..110 while brightness stays high.
        # Tier 3 (cool water-blended crimson/magenta): thin danger red lines alpha-blended over
        # cyan-blue ocean water (especially at 720p low graphics without bloom, peak crimson at
        # 1080p high, or cyan night/aurora water) retain blue from the water while depressing green,
        # shifting hue into [146, 165]. Requiring S>=85, V>=165, and R-G>=50 keeps muted purple
        # Bazaar bridge edges (H~155, S~78, V~160, R-G=49) strictly excluded.
        mask_high_vivid = cv2.inRange(hsv, np.array([166, 110, 140], dtype=np.uint8), np.array([179, 255, 255], dtype=np.uint8))
        mask_pure_vivid = cv2.inRange(hsv, np.array([0, 130, 150], dtype=np.uint8), np.array([2, 255, 255], dtype=np.uint8))
        mask_warm_vivid = cv2.inRange(hsv, np.array([3, 185, 180], dtype=np.uint8), np.array([8, 255, 255], dtype=np.uint8))
        mask_high_aa = cv2.inRange(hsv, np.array([170, 75, 165], dtype=np.uint8), np.array([179, 255, 255], dtype=np.uint8))
        mask_pure_aa = cv2.inRange(hsv, np.array([0, 95, 180], dtype=np.uint8), np.array([2, 255, 255], dtype=np.uint8))
        mask_cool_hsv = cv2.inRange(hsv, np.array([146, 85, 165], dtype=np.uint8), np.array([165, 255, 255], dtype=np.uint8))
        raw_core_mask = cv2.bitwise_or(cv2.bitwise_or(mask_high_vivid, mask_pure_vivid), mask_warm_vivid)
        raw_core_mask = cv2.bitwise_or(raw_core_mask, cv2.bitwise_or(mask_high_aa, mask_pure_aa))

        if int(cv2.countNonZero(cv2.bitwise_or(raw_core_mask, mask_cool_hsv))) < 60:
            return None

        # Continuous redness map R - max(G, B): a glowing 1D fishing line forms a sharp two-sided
        # ridge above BOTH perpendicular flanks, whereas large solid pink/red surfaces (sunset pink
        # beach, dusk reflections, red outfits) and smooth sand gradients have near-zero local
        # top-hat contrast. Filtering solid 2D blobs before HoughLinesP prevents hundreds of long
        # interior chords on sunset pink sand from starving the real fishing line out of candidates.
        b_ch = roi[:, :, 0].astype(np.int16)
        g_ch = roi[:, :, 1].astype(np.int16)
        r_ch = roi[:, :, 2].astype(np.int16)
        mask_cool_crimson = cv2.bitwise_and(mask_cool_hsv, ((r_ch - g_ch) >= 50).astype(np.uint8) * 255)
        raw_red_mask = cv2.bitwise_or(raw_core_mask, mask_cool_crimson)
        if int(cv2.countNonZero(raw_red_mask)) < 60:
            return None

        if bg_model is not None:
            aligned_bg = bg_model.aligned_bg(frame)
            if aligned_bg is not None:
                bg_red, bg_rg, (brx, bry, brw, brh) = aligned_bg
                ox = rx - brx
                oy = ry - bry
                if ox >= 0 and oy >= 0 and (ox + rw) <= brw and (oy + rh) <= brh:
                    r_u8 = roi[:, :, 2]
                    g_u8 = roi[:, :, 1]
                    b_u8 = roi[:, :, 0]
                    red_pos_u8 = cv2.subtract(r_u8, cv2.max(g_u8, b_u8))
                    delta_red = cv2.subtract(red_pos_u8, bg_red[oy : oy + rh, ox : ox + rw])
                    delta_ok = delta_red >= bg_model.MIN_DELTA_RED
                    if int(cv2.countNonZero(mask_cool_crimson)) > 0:
                        rg_pos_u8 = cv2.subtract(r_u8, g_u8)
                        delta_rg = cv2.subtract(rg_pos_u8, bg_rg[oy : oy + rh, ox : ox + rw])
                        delta_ok = delta_ok | ((mask_cool_crimson > 0) & (delta_rg >= bg_model.MIN_DELTA_RED))
                    raw_red_mask = cv2.bitwise_and(raw_red_mask, delta_ok.astype(np.uint8) * 255)
                    if int(cv2.countNonZero(raw_red_mask)) < 60:
                        return None

        redness = r_ch - np.maximum(g_ch, b_ch)
        redness_u8 = np.clip(redness + 128, 0, 255).astype(np.uint8)
        tophat_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
        red_tophat = cv2.morphologyEx(redness_u8, cv2.MORPH_TOPHAT, tophat_kernel)
        red_mask = cv2.bitwise_and(raw_red_mask, (red_tophat >= 28).astype(np.uint8) * 255)

        if int(cv2.countNonZero(red_mask)) < 60:
            return None

        dilated = cv2.dilate(red_mask, np.ones((3, 3), dtype=np.uint8), iterations=1)
        # HoughLinesP measures Chebyshev projection max(|dx|,|dy|), so minLineLength=55 is required
        # to avoid dropping 45-degree diagonal close-range lines of Euclidean length 75..113px.
        lines = cv2.HoughLinesP(
            dilated,
            rho=1,
            theta=math.pi / 180.0,
            threshold=22,
            minLineLength=55,
            maxLineGap=16,
        )
        if lines is None or len(lines) == 0:
            return None

        candidates = sorted(
            (
                (math.hypot(int(item[0][2]) - int(item[0][0]), int(item[0][3]) - int(item[0][1])), tuple(int(v) for v in item[0]))
                for item in lines
            ),
            reverse=True,
        )
        ignored = tuple(ignore_segments)
        ys: Frame | None = None
        xs: Frame | None = None
        checked = 0

        for best_len, (x1, y1, x2, y2) in candidates:
            if best_len < 75.0 or checked >= 12:
                break
            global_seg = (rx + x1, ry + y1, rx + x2, ry + y2)
            if ignored and any(_segments_match_static_bg(global_seg, bg) for bg in ignored):
                continue
            checked += 1

            ux = (x2 - x1) / best_len
            uy = (y2 - y1) / best_len
            nx, ny = -uy, ux

            sample_count = 40
            thicknesses: list[int] = []
            ridges: list[float] = []
            hit_samples = 0
            flank_red_hits = 0
            for i in range(sample_count):
                t = (i + 0.5) / sample_count
                cx = x1 + (x2 - x1) * t
                cy = y1 + (y2 - y1) * t
                center_x, center_y = int(round(cx)), int(round(cy))
                if not (0 <= center_x < rw and 0 <= center_y < rh):
                    continue
                found_center = False
                center_red = -999
                peak_d = 0
                for d in (0, -1, 1, -2, 2):
                    px = int(round(cx + nx * d))
                    py = int(round(cy + ny * d))
                    if 0 <= px < rw and 0 <= py < rh:
                        rv = int(redness[py, px])
                        if rv > center_red:
                            center_red = rv
                            peak_d = d
                        if red_mask[py, px] > 0:
                            found_center = True
                if not found_center:
                    continue
                hit_samples += 1
                # Center thickness & flank sampling on the actual local redness peak (not the
                # straight Hough chord) so slight close-range curvature never pushes one flank
                # into the line's own glow halo.
                pcx = cx + nx * peak_d
                pcy = cy + ny * peak_d
                width = 1
                for step in range(1, 11):
                    px = int(round(pcx + nx * step))
                    py = int(round(pcy + ny * step))
                    if 0 <= px < rw and 0 <= py < rh and red_mask[py, px] > 0:
                        width += 1
                    else:
                        break
                for step in range(1, 11):
                    px = int(round(pcx - nx * step))
                    py = int(round(pcy - ny * step))
                    if 0 <= px < rw and 0 <= py < rh and red_mask[py, px] > 0:
                        width += 1
                    else:
                        break
                thicknesses.append(width)
                # Isolated thin fishing line has non-red water/background on both perpendicular flanks;
                # measure both binary flank occupancy and continuous two-sided redness ridge contrast.
                pos_flank: list[int] = []
                neg_flank: list[int] = []
                for d in (7, 9, 12):
                    px = int(round(pcx + nx * d))
                    py = int(round(pcy + ny * d))
                    if 0 <= px < rw and 0 <= py < rh:
                        if red_mask[py, px] > 0:
                            flank_red_hits += 1
                        pos_flank.append(int(redness[py, px]))
                    px = int(round(pcx - nx * d))
                    py = int(round(pcy - ny * d))
                    if 0 <= px < rw and 0 <= py < rh:
                        if red_mask[py, px] > 0:
                            flank_red_hits += 1
                        neg_flank.append(int(redness[py, px]))
                if pos_flank and neg_flank:
                    ridges.append(min(center_red - float(np.median(pos_flank)), center_red - float(np.median(neg_flank))))

            if hit_samples < 26 or not thicknesses or not ridges:
                continue
            median_thickness = float(np.median(thicknesses))
            if median_thickness > 6.5:
                continue
            if (flank_red_hits / max(1, hit_samples * 6)) > 0.18:
                continue
            if float(np.median(ridges)) < 45.0:
                continue

            if ys is None or xs is None:
                ys, xs = np.nonzero(red_mask)
            if xs.size == 0:
                return None
            dx = xs.astype(np.float32) - float(x1)
            dy = ys.astype(np.float32) - float(y1)
            proj = dx * ux + dy * uy
            perp = np.abs(dx * nx + dy * ny)
            near = (perp <= 6.0) & (proj >= 0.0) & (proj <= best_len)
            near_proj = proj[near]
            if near_proj.size < 25:
                continue

            bins = 9
            bin_idx = np.clip((near_proj / best_len * bins).astype(np.int32), 0, bins - 1)
            counts = np.bincount(bin_idx, minlength=bins)
            min_bin_px = 4 if best_len < 130.0 else 5
            min_active_bins = 6 if best_len < 130.0 else 4
            active_bins = int(np.sum(counts >= min_bin_px))
            if active_bins < min_active_bins:
                continue
            return global_seg
        return None


def set_left_hold(adapter: ForegroundInputProtocol, held: bool, *, allow_background: bool = False) -> bool:
    """Idempotently hold or release Left Mouse without cursor warping.

    Uses foreground `SendInput` when the game window is focused, and seamlessly
    routes to `PostMessageW` (`bg_left_down` / `bg_left_up`) when unfocused and
    `allow_background=True`.
    """
    if not held:
        if 0 in adapter.buttons:
            adapter.release_mouse(0)
        adapter.bg_left_up()
        return True

    if adapter.foreground():
        adapter.bg_left_up()
        if 0 not in adapter.buttons:
            adapter.mouse_down(0)
        return True

    if allow_background and adapter.capturable():
        if 0 in adapter.buttons:
            adapter.release_mouse(0)
        return bool(adapter.bg_left_down())

    if 0 in adapter.buttons:
        adapter.release_mouse(0)
    adapter.bg_left_up()
    return False


def is_idle_hud(vision: FishingVisionProtocol, frame: Frame) -> bool:
    """Return True when the bottom-right HUD shows the player is back in idle (not cast/reeling)."""
    if vision.tool_tab_ready and vision.is_tool_visible(frame):
        return True
    if vision.rod_action_ready and vision.is_fishing_rod_equipped(frame):
        return True
    return False


_is_idle_hud = is_idle_hud


def make_idle_hud_ready_fn(vision: FishingVisionProtocol) -> Callable[[Frame], bool] | None:
    """Return a frame predicate checking idle gameplay HUD (`Tab`/rod icon) when templates are ready."""
    if not (vision.tool_tab_ready or vision.rod_action_ready):
        return None
    return lambda frame: is_idle_hud(vision, frame)


def make_pre_eat_ready_fn(
    vision: FishingVisionProtocol,
    *,
    dialogue_detector: DialogueDetectorProtocol | None = None,
    check_map: bool = True,
    check_call_popup: bool = True,
) -> Callable[[Frame], bool] | None:
    """构造按 `Z` 进食前的零 OCR 空闲检查器（`<0.3ms`），确认未在使用工具且无界面/弹窗遮挡。

    当既无模板也关闭了所有检查项时安全退化为 `None`。
    """
    has_hud_tpl = bool(vision.tool_tab_ready or vision.rod_action_ready)
    if not (has_hud_tpl or dialogue_detector is not None or check_map or check_call_popup):
        return None

    def _ready(frame: Frame) -> bool:
        if has_hud_tpl:
            if not is_idle_hud(vision, frame):
                return False
            if is_cast_line_active(vision, frame):
                return False
            # 即使 Tab 徽章尚未完全淡出，若钓竿图标已切入激活槽位（瞄准/抛竿瞬间），同样禁止按 Z。
            if vision.rod_action_ready and vision.is_fishing_rod_active(frame):
                return False
        if check_map and is_map_overlay_frame(frame):
            return False
        if check_call_popup and (
            detect_incoming_call_popup(frame) is not None
            or has_fishing_blocking_popup_cue(frame)
        ):
            return False
        if dialogue_detector is not None and dialogue_detector.detect(frame) is not None:
            return False
        return True

    return _ready


def is_cast_line_active(vision: FishingVisionProtocol, frame: Frame) -> bool:
    """Return True only when the HUD confirms a fishing line is actively cast/aiming (not idle/eating)."""
    if is_idle_hud(vision, frame):
        return False
    if vision.rod_action_ready:
        return vision.is_fishing_rod_active(frame)
    return vision.tool_tab_ready


def retract_if_line_still_active(
    runtime: _RetractRuntime,
    adapter: ForegroundInputProtocol | None,
    vision: FishingVisionProtocol,
    ref_frame: Frame,
    *,
    settle_s: float = 0.18,
    retract_fn: Callable[[_RetractRuntime, ForegroundInputProtocol, FishingVisionProtocol], bool] | None = None,
) -> Frame:
    """松键后二次核验鱼线是否真正在水中；仅确认仍激活时才收竿，返回最新帧。

    为什么绝不只凭旧 `ref_frame` 或仅 `Tab` 隐藏直接调用 `retract_cast_and_wait`：
    瞄准阶段提示「没有力气」的截图采自松开左键之前，零体力空挥拒抛也会短暂隐藏 `Tab`；
    而 `retract_cast_and_wait` 首轮直接点左键，若误触发会对已回到空闲的角色二次空抛。
    """
    if adapter is None:
        return ref_frame
    if not vision.rod_action_ready:
        return ref_frame
    if is_idle_hud(vision, ref_frame) or not vision.is_fishing_rod_active(ref_frame):
        return ref_frame

    if float(settle_s) > 0.0:
        runtime.sleep(float(settle_s))
    if runtime.stopped:
        return ref_frame
    live_frame = runtime.capture()
    if not is_idle_hud(vision, live_frame) and vision.is_fishing_rod_active(live_frame):
        call_retract = retract_cast_and_wait if retract_fn is None else retract_fn
        call_retract(runtime, adapter, vision)
        if runtime.stopped:
            return live_frame
        return runtime.capture()
    return live_frame


def retract_cast_and_wait(
    runtime: _RetractRuntime,
    adapter: ForegroundInputProtocol,
    vision: FishingVisionProtocol,
    *,
    timeout_s: float = 2.4,
    retries: int = 2,
) -> bool:
    """Click LMB to retract an idle fishing line and wait until the idle HUD returns.

    Guards against accidentally casting an already-idle rod by verifying the idle HUD
    is still hidden before every retry click, and lets the Tab badge finish fading in
    when the idle rod silhouette appears slightly earlier.
    """
    from maapetit.agent.task_control import task_time

    tool_tab_ready = vision.tool_tab_ready
    hud_checkable = tool_tab_ready or vision.rod_action_ready
    attempts = max(1, int(retries))
    for attempt in range(attempts):
        if runtime.stopped:
            return False
        if attempt > 0 and hud_checkable:
            pre = runtime.capture()
            if is_idle_hud(vision, pre):
                return True
        adapter.click_mouse(0, seconds=0.08)
        if not hud_checkable:
            runtime.sleep(1.8)
            return True
        deadline = task_time.monotonic() + timeout_s
        while task_time.monotonic() < deadline and not runtime.stopped:
            runtime.sleep(0.15)
            frame = runtime.capture()
            if is_idle_hud(vision, frame):
                # The idle rod icon can reappear ~0.2-0.3s before the Tab badge finishes fading in.
                # Give Tab a brief settle window so subsequent patrol checks never see a half-faded HUD.
                if tool_tab_ready and not vision.is_tool_visible(frame):
                    settle_until = min(deadline, task_time.monotonic() + 0.45)
                    while task_time.monotonic() < settle_until and not runtime.stopped:
                        runtime.sleep(0.10)
                        settle_frame = runtime.capture()
                        if vision.is_tool_visible(settle_frame):
                            break
                return True
    return False


def is_hdr_tonemap_active(controller: _InfoController | None) -> bool:
    """Return True when the client CustomController is actively applying FP16 -> SDR HDR tonemapping."""
    if controller is None:
        return False
    try:
        info = controller.info
    except Exception:
        return False
    return isinstance(info, dict) and info.get("hdr_tonemap") is True


def _detect_windows_hdr_active(controller: _InfoController | None = None) -> bool:
    """Best-effort check for active Windows HDR display (exempt when client GPU tonemap is active)."""
    # 1. Rust 侧已将 WGC FP16 帧色调映射为 SDR 时豁免防断线心跳，恢复正常 SDR 级红线检测。
    if is_hdr_tonemap_active(controller):
        return False
    # 2. 代理上报了目标窗口所在单屏的精确 HDR 状态（已排除副屏 HDR 与 Win11 ACM）时直接采信。
    if controller is not None:
        try:
            info = controller.info
        except Exception:
            info = None
        if isinstance(info, dict):
            mon_hdr = info.get("hdr_monitor_active")
            if isinstance(mon_hdr, bool):
                return mon_hdr
    # 3. 原生控制器或缺少单屏字段时，回退旧版全局 DisplayConfig 查询。
    try:
        from maapetit.agent.coastal_samples import _is_windows_hdr_enabled

        return bool(_is_windows_hdr_enabled())
    except Exception:
        return False


class _ReelToastBuffer:
    """Buffer candidate fish-gain toast frames during the landing animation."""

    def __init__(self, reel_start: float):
        self._reel_start = reel_start
        self._scored: deque[tuple[float, float, Frame]] = deque()
        self._recent: deque[tuple[float, Frame]] = deque()
        self._last_scan_at = -1e9
        self._last_recent_at = -1e9

    @property
    def detected(self) -> bool:
        return bool(self._scored)

    def observe(self, img: Frame, ts: float) -> None:
        if (ts - self._reel_start) < 0.35:
            return
        if (ts - self._last_scan_at) >= 0.14:
            self._last_scan_at = ts
            cutoff = ts - 4.5
            while self._scored and self._scored[0][0] < cutoff:
                self._scored.popleft()
            sc = score_catch_toast_frame(img)
            if sc > 0.0:
                self._scored.append((ts, sc, img))
        if (ts - self._last_recent_at) >= 0.35:
            self._last_recent_at = ts
            cutoff_recent = ts - 3.8
            while self._recent and self._recent[0][0] < cutoff_recent:
                self._recent.popleft()
            self._recent.append((ts, img))

    def select(self, end_ts: float) -> tuple[Frame, ...]:
        if self._scored:
            ranked = sorted(self._scored, key=lambda item: item[1], reverse=True)
            chosen: list[tuple[float, Frame]] = [(ranked[0][0], ranked[0][2])]
            for ts_c, _, fr_c in ranked[1:]:
                if abs(ts_c - chosen[0][0]) >= 0.30:
                    chosen.append((ts_c, fr_c))
                    break
            return tuple(fr for _, fr in chosen)
        if self._recent:
            # Fallback if toast was shifted out of primary row: pick frames near -2.0s and -1.3s.
            chosen_fb: list[Frame] = []
            used_ts: list[float] = []
            for target_dt in (2.0, 1.3):
                target_ts = end_ts - target_dt
                best_ts, best_fr = min(self._recent, key=lambda item: abs(item[0] - target_ts))
                if all(abs(best_ts - prev_t) >= 0.25 for prev_t in used_ts):
                    used_ts.append(best_ts)
                    chosen_fb.append(best_fr)
            return tuple(chosen_fb)
        return ()


def run_reel_loop(
    adapter: ForegroundInputProtocol,
    vision: FishingVisionProtocol,
    *,
    capture_frame: Callable[[], Frame | None],
    sleep_fn: Callable[[float], bool | None],
    is_stopped: Callable[[], bool],
    now_fn: Callable[[], float],
    detect_dialogue: Callable[[Frame], DialogueHit | None] | None = None,
    detect_reticle: Callable[[Frame], CastReticle | None] | None = None,
    reel_timeout: float = 45.0,
    allow_background: bool = True,
    initial_lift_s: float = INITIAL_LIFT_HOLD_S,
    red_tap_interval: float = RED_TAP_INTERVAL_S,
    red_tap_pulse: float = RED_TAP_PULSE_S,
    red_line_bounds: tuple[int, int, int, int] = RED_LINE_ROI,
    hdr_guard: bool | None = None,
    heartbeat_hold_s: float = HDR_HEARTBEAT_HOLD_S,
    heartbeat_release_s: float = HDR_HEARTBEAT_RELEASE_S,
    dismiss_blocking_popup: Callable[[Frame], bool] | None = None,
    check_network_disconnect: Callable[[Frame], ReelNetworkStatus | None] | None = None,
) -> ReelResult:
    """Shared reeling state machine for all fishing modes and resident assist.

    Grounded in 《星布谷地》's exact drag/snap rules across all 7 sea-fish struggle profiles:
    - Safe (white/yellow/orange) phases: 100% continuous left-mouse hold (theoretical max speed).
    - Red danger phase: continuous input snaps at 0.80s, ANY single non-input render frame resets
      the snap timer to 0.0s and unlocks state exit once duration elapses, while pulling during
      red always slows fish escape (or even reels easy fish in). Therefore:
        1. On red entry (if held >= 80ms): immediately release for a crisp flush (45ms,
           spanning >=1 frame at 30 FPS and >=2 frames at 60 FPS) to reset the snap timer.
        2. While red persists: hold up to `red_tap_pulse` (160ms, ~78% duty cycle) while continuing
           to capture frames every ~50ms for instant catch/dialogue detection, then flush 45ms.
        3. On red clear: resume continuous hold immediately with zero dead-release wait.
    - HDR red-blind failsafe: enabled automatically ONLY when Windows HDR is active (or
      `hdr_guard=True`), inserting a brief 45ms micro-release every 480ms (~91% duty cycle)
      when HDR washes out HSV red detection. Normal SDR sessions keep 100% pure continuous
      hold whenever no red line is present, so non-struggle fish never suffer unnecessary
      releases or post-catch recasts.
    - Anti-recast guards: never re-press LMB after a micro-release if the idle HUD (`Tab` or idle
      rod icon) or catch dialogue has returned, and immediately abort if a cast-aiming reticle
      appears during a non-red hold.
    """
    eff_red_hold = max(0.04, float(red_tap_pulse))
    eff_red_release = max(0.035, float(red_tap_interval) - eff_red_hold)
    use_hdr_heartbeat = (
        _detect_windows_hdr_active(adapter.controller)
        if hdr_guard is None
        else bool(hdr_guard)
    )
    eff_hb_hold = max(0.15, float(heartbeat_hold_s))
    eff_hb_release = max(0.035, float(heartbeat_release_s))
    hud_checkable = vision.tool_tab_ready or vision.rod_action_ready

    reel_start = now_fn()
    reel_deadline = reel_start + reel_timeout
    line_lock = RoundLineLock(bounds=red_line_bounds)
    bg_model = ReelBackgroundModel(bounds=red_line_bounds) if isinstance(vision, FishingVision) else None
    bg_ignore_segments: list[tuple[int, int, int, int]] = []
    last_bg_sample_at = -1e9
    tab_visible_streak = 0
    red_active = False
    red_clear_streak = 0
    red_events = 0
    last_red_seen_at = -1e9
    next_popup_check_at = -1e9
    last_net_check_at = -1e9
    used_background = False
    hold_started_at: float | None = None
    outcome = "timeout"
    dialogue_frame: Frame | None = None
    # Track candidate frames showing the left-side fish-gain toast during the landing animation
    # (~1.7–2.1s *before* idle `Tab` returns, lasting ~0.85–0.95s).
    toast_buf = _ReelToastBuffer(reel_start)
    _observe_toast = toast_buf.observe

    def _detect_red(
        img: Frame,
        *,
        region: tuple[int, int, int, int],
        use_bg_model: bool = True,
    ) -> tuple[int, int, int, int] | None:
        if use_bg_model and bg_model is not None and isinstance(vision, FishingVision):
            if bg_ignore_segments:
                return vision.detect_red_line(
                    img, region=region, ignore_segments=tuple(bg_ignore_segments), bg_model=bg_model
                )
            return vision.detect_red_line(img, region=region, bg_model=bg_model)
        if bg_ignore_segments:
            return vision.detect_red_line(img, region=region, ignore_segments=tuple(bg_ignore_segments))
        return vision.detect_red_line(img, region=region)

    def _can_drive() -> bool:
        if not adapter.window_alive():
            return False
        if adapter.foreground():
            return True
        return bool(allow_background and adapter.capturable())

    def _emit_reel_hud(
        line_state: str,
        detail: str,
        *,
        lmb_down: bool | None = None,
        red_seg: tuple[int, int, int, int] | None = None,
        final_outcome: str | None = None,
        force: bool = False,
    ) -> None:
        if not debug_hud.is_active():
            return
        elapsed_now = max(0.0, now_fn() - reel_start)
        reel_payload: dict[str, object] = {
            "line_state": line_state,
            "lmb_down": (hold_started_at is not None) if lmb_down is None else lmb_down,
            "red_pauses": red_events,
            "line_locked": line_lock.region is not None,
            "hdr_guard": use_hdr_heartbeat,
            "bg_ignored": len(bg_ignore_segments),
            "tab_streak": tab_visible_streak,
            "red_clear_streak": red_clear_streak,
            "elapsed_s": elapsed_now,
            "timeout_s": reel_timeout,
            "outcome": final_outcome,
        }
        if red_seg is not None:
            reel_payload["red_seg"] = list(red_seg)
        debug_hud.update_fishing(
            phase="reeling",
            phase_label="收线控线中",
            detail=detail,
            timer_label="收线超时",
            elapsed_s=elapsed_now,
            timeout_s=reel_timeout,
            reel=reel_payload,
            force=force,
        )

    def _hold(want: bool) -> bool:
        nonlocal used_background, hold_started_at
        if want and not adapter.foreground():
            used_background = True
        ok = set_left_hold(adapter, want, allow_background=allow_background)
        if not want:
            hold_started_at = None
        elif ok and hold_started_at is None:
            hold_started_at = now_fn()
        return ok

    def _flush_and_rehold(release_s: float) -> bool:
        """Drop LMB for a crisp `release_s`, verify not back in idle/dialogue, then re-hold."""
        nonlocal outcome, dialogue_frame
        _hold(False)
        if sleep_fn(release_s) is False:
            outcome = "stopped"
            return False
        if is_stopped():
            outcome = "stopped"
            return False
        chk = capture_frame()
        if chk is not None:
            if check_network_disconnect is not None:
                from maapetit.agent.network_recovery import detect_center_prompt_modal

                if detect_center_prompt_modal(chk):
                    net_status = check_network_disconnect(chk)
                    if net_status == "recovered":
                        outcome = "network_recovered"
                        return False
                    if net_status == "failed":
                        outcome = "network_failed"
                        return False
                    if net_status == "stopped":
                        outcome = "stopped"
                        return False
            _observe_toast(chk, now_fn())
            if detect_dialogue is not None and detect_dialogue(chk) is not None:
                outcome = "new_catch"
                dialogue_frame = chk
                return False
            if hud_checkable and (now_fn() - reel_start) >= 0.80 and _is_idle_hud(vision, chk):
                outcome = "caught"
                return False
        if not _can_drive() or not _hold(True):
            outcome = "focus_lost"
            return False
        return True

    try:
        if not _can_drive() or not _hold(True):
            return ReelResult(outcome="focus_lost", red_events=0, used_background=used_background)

        while now_fn() < reel_deadline:
            if is_stopped():
                outcome = "stopped"
                break
            if not _can_drive():
                outcome = "focus_lost"
                break

            loop_start = now_fn()
            frame = capture_frame()
            if frame is None:
                if sleep_fn(0.05) is False:
                    outcome = "stopped"
                    break
                continue

            now = now_fn()
            elapsed = now - reel_start
            _observe_toast(frame, now)

            # Priority 1: New-catch cream dialogue bubble popped up -> release immediately.
            if detect_dialogue is not None and detect_dialogue(frame) is not None:
                _hold(False)
                outcome = "new_catch"
                dialogue_frame = frame
                break

            # Priority 1.5: Network disconnect modal guard (must run before idle-HUD check because
            # the blurred Tab icon behind the modal can still satisfy `_is_idle_hud`).
            center_modal_hint = False
            if check_network_disconnect is not None and (now - last_net_check_at) >= 1.0:
                last_net_check_at = now
                from maapetit.agent.network_recovery import detect_center_prompt_modal

                center_modal_hint = detect_center_prompt_modal(frame)
                if center_modal_hint:
                    _hold(False)
                    net_status = check_network_disconnect(frame)
                    if net_status == "recovered":
                        outcome = "network_recovered"
                        break
                    if net_status == "failed":
                        outcome = "network_failed"
                        break
                    if net_status == "stopped":
                        outcome = "stopped"
                        break

            # Priority 2: Bottom-right idle HUD (Tab or idle rod icon) returned -> catch/retract completed.
            if hud_checkable and elapsed >= 0.80 and not center_modal_hint:
                if _is_idle_hud(vision, frame):
                    # Guard against a freshly opened network disconnect modal whose blurred
                    # background Tab icon still satisfies `_is_idle_hud` between 1.0s throttles.
                    if check_network_disconnect is not None:
                        from maapetit.agent.network_recovery import detect_center_prompt_modal

                        if detect_center_prompt_modal(frame):
                            _hold(False)
                            last_net_check_at = now
                            net_status = check_network_disconnect(frame)
                            if net_status == "recovered":
                                outcome = "network_recovered"
                                break
                            if net_status == "failed":
                                outcome = "network_failed"
                                break
                            if net_status == "stopped":
                                outcome = "stopped"
                                break
                            tab_visible_streak = 0
                            continue
                    tab_visible_streak += 1
                    if tab_visible_streak >= 2:
                        _hold(False)
                        outcome = "caught"
                        break
                else:
                    tab_visible_streak = 0

            # Priority 2.5: Blocking social/guide modal occluding the water during reeling.
            # Note: the game hides both the idle Tab badge and active cast-rod icon during
            # side-view reeling, so HUD absence must NEVER be treated as popup occlusion here.
            if (
                dismiss_blocking_popup is not None
                and elapsed >= 0.60
                and now >= next_popup_check_at
            ):
                next_popup_check_at = now + 1.0
                if has_fishing_blocking_popup_cue(frame):
                    _hold(False)
                    if dismiss_blocking_popup(frame):
                        tab_visible_streak = 0
                        red_active = False
                        red_clear_streak = 0
                        line_lock.reset()
                        if bg_model is not None:
                            bg_model.reset()
                        next_popup_check_at = now_fn() + 1.0
                        continue
                    # Visual cue did not match a dismissible popup: back off and resume reeling immediately.
                    next_popup_check_at = now_fn() + 5.0
                    if not _can_drive() or not _hold(True):
                        outcome = "focus_lost"
                        break

            # Priority 3: Initial hookset lift protection (unconditional hold, ignore early splash).
            # Across all 23 fish configs, minimum time to first danger state is 1.30s; any red-line
            # candidate appearing during 0.35..0.95s is guaranteed static background clutter (red
            # outfits, NPCs, bridge railings, sunset edges) and is suppressed for the rest of the round.
            if elapsed < initial_lift_s:
                if bg_model is not None and elapsed >= 0.50:
                    bg_model.observe_safe(now, frame)
                if (
                    0.35 <= elapsed <= min(0.95, initial_lift_s - 0.10)
                    and len(bg_ignore_segments) < 6
                    and (now - last_bg_sample_at) >= 0.20
                ):
                    last_bg_sample_at = now
                    bg_seg = _detect_red(frame, region=red_line_bounds, use_bg_model=False)
                    if bg_seg is not None and not any(_segments_match_static_bg(bg_seg, old) for old in bg_ignore_segments):
                        bg_ignore_segments.append(bg_seg)
                if not _hold(True):
                    outcome = "focus_lost"
                    break
                _emit_reel_hud(
                    "initial_lift",
                    f"初提竿保护 ({elapsed:.1f}/{initial_lift_s:.1f}s) · 屏蔽背景红段 {len(bg_ignore_segments)}",
                    lmb_down=True,
                )
                if sleep_fn(0.05) is False:
                    outcome = "stopped"
                    break
                continue

            # If idle HUD was just spotted on this frame, never release & re-press LMB (which would
            # start a brand-new aim/cast from idle); hold steady one more frame to confirm exit.
            if tab_visible_streak > 0:
                _emit_reel_hud("tab_confirm", f"检测到空闲界面 · 复核收竿 ({tab_visible_streak}/2)")
                if sleep_fn(0.05) is False:
                    outcome = "stopped"
                    break
                continue

            # Priority 4: High-duty-cycle red-line anti-snap (160ms hold / 45ms crisp flush).
            # Search locked region first for speed, but always fall back to full `red_line_bounds`
            # when missed so a fish pulled closer or darting sideways in round 2/3 never goes blind.
            if line_lock.region is not None:
                red_seg = _detect_red(frame, region=line_lock.region)
                if red_seg is None:
                    red_seg = _detect_red(frame, region=red_line_bounds)
                    if red_seg is not None:
                        line_lock.reset()
            else:
                red_seg = _detect_red(frame, region=red_line_bounds)
            if red_seg is not None:
                line_lock.observe(red_seg)
                red_clear_streak = 0
                held_s = (now - hold_started_at) if hold_started_at is not None else 0.0
                if not red_active:
                    red_active = True
                    if (now - last_red_seen_at) >= _RED_EVENT_DEBOUNCE_S:
                        red_events += 1
                    last_red_seen_at = now
                    if held_s >= _RED_ENTRY_MIN_HOLD_S:
                        _emit_reel_hud(
                            "red_danger",
                            f"检测到红线 · 立即松手泄压 #{red_events}",
                            lmb_down=False,
                            red_seg=red_seg,
                            force=True,
                        )
                        if not _flush_and_rehold(eff_red_release):
                            break
                        if sleep_fn(min(0.05, eff_red_hold)) is False:
                            outcome = "stopped"
                            break
                        continue
                else:
                    last_red_seen_at = now

                if held_s >= eff_red_hold:
                    _emit_reel_hud(
                        "red_danger",
                        f"红线持续 · 脉冲松手泄压 #{red_events}",
                        lmb_down=False,
                        red_seg=red_seg,
                        force=True,
                    )
                    if not _flush_and_rehold(eff_red_release):
                        break
                    if sleep_fn(min(0.05, eff_red_hold)) is False:
                        outcome = "stopped"
                        break
                else:
                    if not _hold(True):
                        outcome = "focus_lost"
                        break
                    _emit_reel_hud(
                        "red_danger",
                        f"红线脉冲拉线 #{red_events} ({held_s * 1000:.0f}/{eff_red_hold * 1000:.0f}ms)",
                        lmb_down=True,
                        red_seg=red_seg,
                    )
                    wait_s = min(0.05, max(0.015, eff_red_hold - held_s))
                    if sleep_fn(wait_s) is False:
                        outcome = "stopped"
                        break
            else:
                if red_active:
                    red_clear_streak += 1
                    if red_clear_streak >= RED_CLEAR_CONFIRM_FRAMES:
                        red_active = False
                        red_clear_streak = 0
                        line_lock.reset()
                elif bg_model is not None:
                    bg_model.observe_safe(now, frame)

                if use_hdr_heartbeat:
                    held_s = (now - hold_started_at) if hold_started_at is not None else 0.0
                    if held_s >= eff_hb_hold:
                        # A cast-aiming reticle never exists while reeling a hooked fish; if one
                        # is visible while LMB is held, we accidentally started aiming from idle
                        # -> release and exit immediately instead of looping cast/retract.
                        if detect_reticle is not None and detect_reticle(frame) is not None:
                            _hold(False)
                            outcome = "caught"
                            break
                        _emit_reel_hud(
                            "hdr_heartbeat",
                            f"HDR 防断线心跳微松手 ({eff_hb_release * 1000:.0f}ms)",
                            lmb_down=False,
                            force=True,
                        )
                        if not _flush_and_rehold(eff_hb_release):
                            break
                        if sleep_fn(0.05) is False:
                            outcome = "stopped"
                            break
                        continue
                    if not _hold(True):
                        outcome = "focus_lost"
                        break
                    _emit_reel_hud(
                        "red_clearing" if red_active else "safe_pull",
                        "红线消退确认中 · 持续拉线" if red_active else "白/黄线安全拉线中 (HDR保护)",
                        lmb_down=True,
                    )
                    iter_s = max(0.0, now_fn() - loop_start)
                    wait_s = min(0.055, max(0.015, eff_hb_hold - held_s))
                    adaptive_wait_s = max(0.005, wait_s - iter_s)
                    if sleep_fn(adaptive_wait_s) is False:
                        outcome = "stopped"
                        break
                else:
                    if not _hold(True):
                        outcome = "focus_lost"
                        break
                    _emit_reel_hud(
                        "red_clearing" if red_active else "safe_pull",
                        "红线消退确认中 · 持续拉线" if red_active else "白/黄线安全持续拉线中",
                        lmb_down=True,
                    )
                    iter_s = max(0.0, now_fn() - loop_start)
                    adaptive_wait_s = max(0.005, 0.055 - iter_s)
                    if sleep_fn(adaptive_wait_s) is False:
                        outcome = "stopped"
                        break
    finally:
        set_left_hold(adapter, False, allow_background=allow_background)
        _emit_reel_hud(
            "done",
            f"收线结束: {outcome}（红线控线 {red_events} 次）",
            lmb_down=False,
            final_outcome=outcome,
            force=True,
        )

    return ReelResult(
        outcome=outcome,
        red_events=red_events,
        used_background=used_background,
        dialogue_frame=dialogue_frame,
        catch_toast_frames=toast_buf.select(now_fn()) if outcome in ("caught", "new_catch") else (),
        toast_detected=toast_buf.detected,
    )


def _resolve_tool_ring_vk(runtime: Runtime) -> int:
    """Resolve the configured tool-wheel virtual key code, defaulting to Tab."""
    try:
        binding = runtime.game_keys.get("tool_ring")
    except ValueError:
        return VK_TAB
    if binding.kind == "key" and 0 < binding.code < 256:
        return binding.code
    return VK_TAB


# Top-right incoming friend call cream capsule ROI (1280x720 normalized).
INCOMING_CALL_CAPSULE_ROI: tuple[int, int, int, int] = (884, 120, 353, 82)


def detect_incoming_call_popup(bgr: Frame) -> tuple[int, int] | None:
    """Detect the top-right incoming friend-call popup and return its 1280x720 red hang-up center."""
    if bgr.ndim != 3 or bgr.size == 0 or bgr.shape[2] < 3:
        return None
    fh, fw = bgr.shape[:2]
    if fh < 120 or fw < 160:
        return None
    rx, ry, rw, rh = INCOMING_CALL_CAPSULE_ROI
    if fh == 720 and fw == 1280:
        cap_bgr = bgr[ry : ry + rh, rx : rx + rw]
    else:
        sx = fw / 1280.0
        sy = fh / 720.0
        x0 = max(0, min(fw - 1, int(round(rx * sx))))
        y0 = max(0, min(fh - 1, int(round(ry * sy))))
        x1 = max(x0 + 1, min(fw, int(round((rx + rw) * sx))))
        y1 = max(y0 + 1, min(fh, int(round((ry + rh) * sy))))
        cap_bgr = cv2.resize(bgr[y0:y1, x0:x1], (rw, rh), interpolation=cv2.INTER_AREA)

    hsv = cv2.cvtColor(cap_bgr, cv2.COLOR_BGR2HSV)
    cream_ratio = float(np.mean((hsv[:, :, 1] <= 48) & (hsv[:, :, 2] >= 205)))
    if cream_ratio < 0.35:
        return None

    # Red hang-up button window (1120, 134, 52, 52) -> capsule-relative (236:288, 14:66)
    rr = hsv[14:66, 236:288]
    red_mask = ((rr[:, :, 0] <= 12) | (rr[:, :, 0] >= 172)) & (rr[:, :, 1] >= 115) & (rr[:, :, 2] >= 175)
    red_px = int(np.count_nonzero(red_mask))
    if not (400 <= red_px <= 1600):
        return None

    # Green answer button window (1178, 134, 52, 52) -> capsule-relative (294:346, 14:66)
    gg = hsv[14:66, 294:346]
    green_mask = (gg[:, :, 0] >= 28) & (gg[:, :, 0] <= 58) & (gg[:, :, 1] >= 115) & (gg[:, :, 2] >= 130)
    green_px = int(np.count_nonzero(green_mask))
    if not (380 <= green_px <= 1600):
        return None

    rys, rxs = np.nonzero(red_mask)
    gys, gxs = np.nonzero(green_mask)
    rcx = 1120.0 + float(rxs.mean())
    rcy = 134.0 + float(rys.mean())
    gcx = 1178.0 + float(gxs.mean())
    gcy = 134.0 + float(gys.mean())
    if not (42.0 <= (gcx - rcx) <= 72.0 and abs(gcy - rcy) <= 10.0):
        return None
    return (int(round(rcx)), int(round(rcy)))


def locate_friend_summary_close_button(bgr: Frame) -> tuple[int, int] | None:
    """Locate the top-right dark-disc white `X` close button of the friend summary modal in 1280x720."""
    if bgr.ndim != 3 or bgr.size == 0 or bgr.shape[2] < 3:
        return None
    fh, fw = bgr.shape[:2]
    if fh < 120 or fw < 160:
        return None
    rx, ry, rw, rh = FRIEND_SUMMARY_CLOSE_ROI
    if fh == 720 and fw == 1280:
        sub = bgr[ry : ry + rh, rx : rx + rw]
    else:
        sx = fw / 1280.0
        sy = fh / 720.0
        x0 = max(0, min(fw - 1, int(round(rx * sx))))
        y0 = max(0, min(fh - 1, int(round(ry * sy))))
        x1 = max(x0 + 1, min(fw, int(round((rx + rw) * sx))))
        y1 = max(y0 + 1, min(fh, int(round((ry + rh) * sy))))
        interp = cv2.INTER_AREA if (x1 - x0 >= rw and y1 - y0 >= rh) else cv2.INTER_LINEAR
        sub = cv2.resize(bgr[y0:y1, x0:x1], (rw, rh), interpolation=interp)

    hsv = cv2.cvtColor(sub, cv2.COLOR_BGR2HSV)
    white_mask = ((hsv[:, :, 1] <= 85) & (hsv[:, :, 2] >= 155)).astype(np.uint8)
    num_lbl, labels, stats, centroids = cv2.connectedComponentsWithStats(white_mask)
    if num_lbl <= 1:
        return None
    gy, gx = np.indices((rh, rw))
    best: tuple[float, int, int] | None = None
    for idx in range(1, num_lbl):
        _, _, w, h, area = (int(v) for v in stats[idx])
        if not (10 <= w <= 38 and 10 <= h <= 38 and 60 <= area <= 850):
            continue
        aspect = w / float(max(1, h))
        if not (0.58 <= aspect <= 1.72):
            continue
        cx, cy = float(centroids[idx][0]), float(centroids[idx][1])
        span = max(w, h)
        r_in = max(7.5, span * 0.52)
        r_out = max(r_in + 3.5, span * 0.78)
        if cx - r_out < -2 or cx + r_out > rw + 2 or cy - r_out < -2 or cy + r_out > rh + 2:
            continue
        dist = np.hypot(gx - cx, gy - cy)
        ring = (dist >= r_in) & (dist <= r_out)
        if int(np.count_nonzero(ring)) < 40:
            continue
        ring_v = hsv[:, :, 2][ring]
        ring_med = float(np.median(ring_v))
        ring_p75 = float(np.percentile(ring_v, 75))
        glyph_med = float(np.median(hsv[:, :, 2][labels == idx]))
        if ring_med > 120.0 or ring_p75 > 138.0 or (glyph_med - ring_med) < 75.0:
            continue
        score = glyph_med - ring_med
        if best is None or score > best[0]:
            best = (score, int(round(rx + cx)), int(round(ry + cy)))
    return (best[1], best[2]) if best is not None else None


def detect_friend_summary_popup(bgr: Frame) -> tuple[int, int] | None:
    """Fast (<0.15ms, zero-OCR) visual detector for the 「好友互动总结」 modal; returns 1280x720 close-button XY."""
    if bgr.ndim != 3 or bgr.size == 0 or bgr.shape[2] < 3:
        return None
    fh, fw = bgr.shape[:2]
    if fh < 120 or fw < 160:
        return None

    def _crop_norm(rx: int, ry: int, rw: int, rh: int, *, step: int = 4) -> Frame:
        if fh == 720 and fw == 1280:
            return bgr[ry : ry + rh : step, rx : rx + rw : step]
        sx = fw / 1280.0
        sy = fh / 720.0
        x0 = max(0, min(fw - 1, int(round(rx * sx))))
        y0 = max(0, min(fh - 1, int(round(ry * sy))))
        x1 = max(x0 + 1, min(fw, int(round((rx + rw) * sx))))
        y1 = max(y0 + 1, min(fh, int(round((ry + rh) * sy))))
        st_x = max(1, int(round(step * sx)))
        st_y = max(1, int(round(step * sy)))
        return bgr[y0:y1:st_y, x0:x1:st_x]

    # 1. Right warm-cream summary card interior (safe across 16:9 and 16:10 vertical scaling).
    card = _crop_norm(500, 245, 515, 250, step=4)
    if card.size == 0:
        return None
    card_hsv = cv2.cvtColor(card, cv2.COLOR_BGR2HSV)
    if float(np.mean((card_hsv[:, :, 1] <= 75) & (card_hsv[:, :, 2] >= 150))) < 0.62:
        return None

    # 2. Dark navy-blue book header band above the cream card.
    hdr = _crop_norm(460, 125, 490, 65, step=3)
    if hdr.size == 0:
        return None
    hb = hdr[:, :, 0].astype(np.int16)
    hr = hdr[:, :, 2].astype(np.int16)
    hdr_hsv = cv2.cvtColor(hdr, cv2.COLOR_BGR2HSV)
    navy_hdr = (
        (hb - hr >= 12)
        & (hdr_hsv[:, :, 1] >= 60)
        & (hdr_hsv[:, :, 2] >= 20)
        & (hdr_hsv[:, :, 2] <= 170)
    )
    if float(np.mean(navy_hdr)) < 0.55:
        return None

    # 3. Right dark navy-blue book border bounding the cream card (rejects open right-side beach sand).
    rb = _crop_norm(1056, 245, 38, 250, step=3)
    if rb.size == 0:
        return None
    rbb = rb[:, :, 0].astype(np.int16)
    rbr = rb[:, :, 2].astype(np.int16)
    rb_v = np.maximum(np.maximum(rb[:, :, 0], rb[:, :, 1]), rb[:, :, 2])
    if float(np.mean((rbb - rbr >= 10) & (rb_v >= 18) & (rb_v <= 190))) < 0.55:
        return None

    return locate_friend_summary_close_button(bgr)


def is_map_overlay_frame(bgr: Frame) -> bool:
    """Detect whether `bgr` is the full-screen `M` world map overlay via its dark grey bottom bar."""
    if bgr.ndim != 3 or bgr.size == 0:
        return False
    fh, fw = bgr.shape[:2]
    y0, y1 = int(fh * 0.91), max(int(fh * 0.91) + 1, int(fh * 0.98))
    x0, x1 = int(fw * 0.08), max(int(fw * 0.08) + 1, int(fw * 0.85))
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
    if float(np.std(hsv_b[:, :, 2][near_ui])) > 3.5:
        return False
    gray_b = cv2.cvtColor(bar, cv2.COLOR_BGR2GRAY)
    lap_b = np.abs(cv2.Laplacian(gray_b, cv2.CV_32F, ksize=1))
    return float(np.mean(lap_b[near_ui] <= 2.5)) >= 0.85


def _is_map_blocking(runtime: RuntimeProtocol, frame: Frame) -> bool:
    """Return True when `frame` is the full-screen `M` world map overlay."""
    if (
        frame.ndim != 3
        or frame.shape[0] < 360
        or frame.shape[1] < 640
        or int(frame.max()) <= 0
    ):
        return False
    if not is_map_overlay_frame(frame):
        return False
    from maapetit.agent.navigation.beacon_nav import _is_map_open

    return bool(_is_map_open(runtime, frame))


def _normalize_guide_button_line(text: str) -> str:
    """Strip OCR punctuation/space noise so an acknowledgement pill reads as one comparable token."""
    return re.sub(r"[\s·・.,，。！!？?「」『』【】()（）\-—_~]", "", text).casefold()


def _matches_guide_confirm_lines(texts: Iterable[str]) -> bool:
    """Return True when a whole OCR line is a safe read-only acknowledgement pill label."""
    lines = [t.strip() for t in texts if t.strip()]
    if not lines:
        return False
    joined = "".join(lines)
    if any(bad in joined for bad in GUIDE_CONFIRM_FORBID_KEYWORDS):
        return False
    return any(_normalize_guide_button_line(line) in GUIDE_CONFIRM_BUTTON_KEYWORDS for line in lines)


def _matches_blocking_overlay_texts(texts: Iterable[str]) -> str | None:
    """Return overlay kind ('monthly_card' | 'reward_overlay' | 'friend_summary' | 'phone_menu' | 'quick_food_panel' | 'guide_confirm') if OCR matches a safe AFK blocking popup."""
    lines = [t.strip() for t in texts if t.strip()]
    if not lines:
        return None
    joined = "".join(lines)
    compact = "".join(joined.split())
    if any(bad in compact for bad in BLOCKING_EXIT_FORBID_KEYWORDS):
        return None
    if any(kw in joined for kw in FRIEND_SUMMARY_KEYWORDS):
        return "friend_summary"
    if sum(1 for kw in PHONE_MENU_APP_KEYWORDS if kw in joined) >= 2:
        return "phone_menu"
    if any(kw in joined for kw in QUICK_FOOD_PANEL_KEYWORDS):
        return "quick_food_panel"
    if _matches_guide_confirm_lines(lines):
        return "guide_confirm"
    if any(bad in compact for bad in BLOCKING_PURCHASE_FORBID_KEYWORDS):
        return None
    # Explicit daily-claim cues (e.g. 种星月卡每日福利 / 点击空白处领取奖励) stay claimable
    # even when a low-days renewal reminder ("续费"/"前往") also appears on the card.
    if any(kw in compact for kw in BLOCKING_MONTHLY_CARD_CLAIM_KEYWORDS):
        return "monthly_card"
    if any(bad in compact for bad in BLOCKING_OVERLAY_FORBID_KEYWORDS):
        return None
    if any(kw in joined for kw in ("种星月卡", "每日福利")):
        return "monthly_card"
    if any(kw in joined for kw in BLOCKING_OVERLAY_PROMPT_KEYWORDS) or any(
        kw in joined for kw in ("获得物品", "恭喜获得")
    ):
        return "reward_overlay"
    english_lines = [normalize_english_ocr_text(line) for line in lines]
    english = " ".join(english_lines)
    if _ENGLISH_OVERLAY_FORBID_RE.search(english) or not _ENGLISH_OVERLAY_PROMPT_RE.search(english):
        return None
    if "planet nurturing pass" in english and "daily reward" in english:
        return "monthly_card"
    if any(title in english_lines for title in _ENGLISH_REWARD_TITLES):
        return "reward_overlay"
    return None


def _has_friendship_completion_cue(frame: Frame) -> bool:
    """Find the paired golden-yellow stars on the dimmed friendship completion overlay."""
    if frame.ndim != 3 or frame.shape[:2] != (720, 1280) or frame.shape[2] < 3:
        return False
    x, y, w, h = FRIENDSHIP_STARS_ROI
    hsv = cv2.cvtColor(frame[y:y + h, x:x + w], cv2.COLOR_BGR2HSV)
    # Keep hue strictly inside golden yellow (<= 34) so sunlit yellow-green grass slopes
    # (H≈36..44) never match, and require a dimmed modal surround behind the stars.
    yellow = cv2.inRange(hsv, np.array((16, 140, 180), dtype=np.uint8), np.array((34, 255, 255), dtype=np.uint8))
    if cv2.countNonZero(yellow) < 1800:
        return False
    bg_mask = yellow == 0
    if not np.any(bg_mask) or float(np.median(hsv[:, :, 2][bg_mask])) > 135.0:
        return False
    _, _, components, _ = cv2.connectedComponentsWithStats(yellow)
    return any(
        72 <= width <= 170 and 40 <= height <= 106 and 1800 <= area <= 9000
        for _, _, width, height, area in components[1:]
    )


def has_fishing_social_popup(frame: Frame) -> bool:
    """Gate OCR for the two social popups that can cover the fishing HUD."""
    return detect_friend_summary_popup(frame) is not None or _has_friendship_completion_cue(frame)


def detect_guide_confirm_popup(bgr: Frame) -> tuple[int, int] | None:
    """Fast (<0.3ms, zero-OCR) detector for a centered feature-guide dialog; returns its 1280x720 pill XY.

    Only reports the bright cream acknowledgement pill sitting on a dimmed modal backdrop, so open
    scenery, reeling water and ordinary HUD toasts never trigger the OCR pass. Callers must still
    confirm the pill text through OCR before clicking anything.
    """
    if bgr.ndim != 3 or bgr.size == 0 or bgr.shape[2] < 3:
        return None
    fh, fw = bgr.shape[:2]
    if fh < 120 or fw < 160:
        return None

    def _crop_norm(rx: int, ry: int, rw: int, rh: int) -> Frame:
        if fh == 720 and fw == 1280:
            return bgr[ry : ry + rh, rx : rx + rw]
        sx = fw / 1280.0
        sy = fh / 720.0
        x0 = max(0, min(fw - 1, int(round(rx * sx))))
        y0 = max(0, min(fh - 1, int(round(ry * sy))))
        x1 = max(x0 + 1, min(fw, int(round((rx + rw) * sx))))
        y1 = max(y0 + 1, min(fh, int(round((ry + rh) * sy))))
        crop = bgr[y0:y1, x0:x1]
        interp = cv2.INTER_AREA if (x1 - x0 >= rw and y1 - y0 >= rh) else cv2.INTER_LINEAR
        return cv2.resize(crop, (rw, rh), interpolation=interp)

    rx, ry, rw, rh = GUIDE_CONFIRM_ROI
    win = _crop_norm(rx, ry, rw, rh)
    if win.size == 0:
        return None
    win_hsv = cv2.cvtColor(win, cv2.COLOR_BGR2HSV)
    cream = ((win_hsv[:, :, 1] <= 60) & (win_hsv[:, :, 2] >= 200)).astype(np.uint8)
    num_lbl, _, stats, _ = cv2.connectedComponentsWithStats(cream)
    if num_lbl <= 1:
        return None

    best: tuple[float, int, int] | None = None
    for idx in range(1, num_lbl):
        bx, by, bw, bh, area = (int(v) for v in stats[idx])
        if not (140 <= bw <= 300 and 28 <= bh <= 80 and area >= 5000):
            continue
        aspect = bw / float(max(1, bh))
        if not (2.2 <= aspect <= 7.0):
            continue
        cx = rx + bx + bw // 2
        cy = ry + by + bh // 2
        # The pill is horizontally centered; reject off-center bright panels.
        if abs(cx - 640) > 70:
            continue
        # The pill interior must be uniformly bright (a flat capsule, not a bright scenery patch).
        pill_v = win_hsv[by : by + bh, bx : bx + bw, 2]
        if float(np.median(pill_v)) < 200.0:
            continue
        # Every side of the pill must be a dimmed modal backdrop, never bright open scenery.
        px0, py0 = rx + bx, ry + by
        px1, py1 = px0 + bw, py0 + bh
        surrounds = (
            _crop_norm(px0 - 110, py0, 90, bh),      # left
            _crop_norm(px1 + 20, py0, 90, bh),       # right
            _crop_norm(px0, py0 - 70, bw, 55),       # above
            _crop_norm(px0, py1 + 15, bw, 55),       # below
        )
        dimmed = True
        for band in surrounds:
            if band.size == 0:
                dimmed = False
                break
            if float(np.median(cv2.cvtColor(band, cv2.COLOR_BGR2HSV)[:, :, 2])) > 115.0:
                dimmed = False
                break
        if not dimmed:
            continue
        score = float(area) * float(np.median(pill_v))
        if best is None or score > best[0]:
            best = (score, cx, cy)
    return (best[1], best[2]) if best is not None else None


def has_fishing_guide_popup(frame: Frame) -> bool:
    """Gate OCR for the centered feature-guide dialogs that can cover the fishing HUD."""
    return detect_guide_confirm_popup(frame) is not None


def has_fishing_blocking_popup_cue(frame: Frame) -> bool:
    """Zero-OCR gate for every popup kind that can cover the fishing HUD.

    Used by the cast / bite-wait / reel loops to decide when the OCR-backed
    `dismiss_fishing_blocking_popup(...)` pass is worth its cost.
    """
    return has_fishing_social_popup(frame) or has_fishing_guide_popup(frame)


def _matches_friendship_completion(runtime: RuntimeProtocol, frame: Frame) -> bool:
    def letters(roi: tuple[int, int, int, int]) -> str:
        hits = runtime.ocr(roi=roi, frame=frame)
        return re.sub(r"[^a-z]", "", "".join(hit.text for hit in hits).casefold())

    title = letters(FRIENDSHIP_TITLE_ROI)
    if not any(phrase in title for phrase in ("yourenowfriends", "youarenowfriends")):
        return False
    footer = letters(FRIENDSHIP_PROMPT_ROI)
    return any(phrase in footer for phrase in ("clickanywheretoclose", "tapanywheretoclose"))


def _dismiss_friendship_completion(runtime: RuntimeProtocol, frame: Frame, *, max_attempts: int) -> tuple[bool, Frame]:
    """Click the confirmation's empty lower band and verify that its text has cleared."""
    latest = frame
    for attempt in range(max(1, max_attempts)):
        if runtime.stopped:
            break
        runtime.click(*BLOCKING_DISMISS_POINT, hold_alt=attempt > 0, post_delay=0.75)
        latest = runtime.capture()
        if not _matches_friendship_completion(runtime, latest):
            runtime.log("已关闭「成为好友」遮罩，继续自动钓鱼。", detail=True)
            return True, latest
    return False, latest


def _find_guide_confirm_click_xy(hits: Sequence[OCRHitLike]) -> tuple[int, int] | None:
    """Return the center of an acknowledgement pill OCR hit inside `BLOCKING_PROMPT_ROI`, if any."""
    px0, py0, pw, ph = BLOCKING_PROMPT_ROI
    for hit in hits:
        text = hit.text.strip()
        if not text:
            continue
        if _normalize_guide_button_line(text) not in GUIDE_CONFIRM_BUTTON_KEYWORDS:
            continue
        bx, by, bw, bh = hit.box
        if bw <= 0 or bh <= 0:
            continue
        cx, cy = bx + bw // 2, by + bh // 2
        if px0 <= cx <= (px0 + pw) and py0 <= cy <= (py0 + ph):
            return (cx, cy)
    return None


def _default_friend_summary_close_xy(runtime: RuntimeProtocol) -> tuple[int, int]:
    """Compute fallback 1280x720 close-button coordinates scaled for 16:9 / 16:10 viewports."""
    raw_scale = runtime.capture_vertical_scale
    scale = float(raw_scale) if raw_scale > 0 else 1.0
    v = max(0.5, min(1.5, scale))
    cx, cy = FRIEND_SUMMARY_CLOSE_POINT
    return (cx, int(round(360 + (cy - 360) * v)))


def _fishing_menu_kind(hits: Sequence[OCRHit]) -> str | None:
    kind = _matches_blocking_overlay_texts(h.text for h in hits)
    if kind == "phone_menu":
        left = "".join(h.text for h in hits if h.box[0] < 560)
        return kind if sum(kw in left for kw in PHONE_MENU_APP_KEYWORDS) >= 2 else None
    return kind if kind == "quick_food_panel" else None


def _dismiss_fishing_menu(runtime: RuntimeProtocol, kind: str, frame: Frame) -> tuple[bool, Frame]:
    """Esc toggles the phone on an idle HUD. Never repeat it from a closing animation."""
    def current_menu(img: Frame) -> str | None:
        if _is_map_blocking(runtime, img):
            return None
        modal = runtime.ocr(roi=BLOCKING_MODAL_ROI, frame=img)
        prompt = runtime.ocr(roi=BLOCKING_PROMPT_ROI, frame=img)
        return _fishing_menu_kind([*modal, *prompt])

    # The caller's initial frame can predate a manual dismissal or an earlier auto-eat Esc.
    runtime.sleep(0.25)
    if runtime.stopped:
        return False, frame
    live = runtime.capture()
    if current_menu(live) != kind or runtime.stopped:
        return False, live
    label = "手机菜单" if kind == "phone_menu" else "快捷食物/背包栏"
    if not runtime.press_key("menu", post_delay=0.0):
        runtime.log(f"{label}关闭按键发送失败。", detail=True)
        return False, live
    # FramePool can still return the pre-Esc frame after 600 ms. Observe only, even if
    # the next frame looks like a different overlay. Never chain Esc in this pass.
    absent = 0
    for _ in range(7):
        runtime.sleep(0.30)
        if runtime.stopped:
            return False, live
        live = runtime.capture()
        observed = current_menu(live)
        absent = absent + 1 if observed is None else 0
        if absent >= 2:
            runtime.log(f"已按 Esc，连续两帧未见{label}，恢复钓鱼。", detail=True)
            return True, live
    runtime.log(f"按 Esc 后仍未确认{label}消失，本轮不再按键。", detail=True)
    return False, live


def dismiss_fishing_blocking_popup(
    runtime: RuntimeProtocol,
    frame: Frame | None = None,
    *,
    max_steps: int = 6,
    defer_monthly_card_with_skip: bool = False,
) -> tuple[bool, Frame]:
    """Safely claim/dismiss daily-reset monthly card, item-reward, friend-summary, overeat, phone-menu, quick-food, or feature-guide popups.

    Intended to be called only when the normal fishing HUD is missing/blocked or when a fast visual
    popup detector triggers, so normal gameplay incurs 0 OCR cost.
    """
    from maapetit.agent.food_vision import VK_ESCAPE, dismiss_overeat_confirm

    curr = runtime.capture() if frame is None else frame

    dismissed_any = False
    friend_summary_attempts = 0
    guide_attempts = 0
    guide_hint_logged = False
    steps_left = max(1, int(max_steps))
    while steps_left > 0:
        steps_left -= 1
        if runtime.stopped:
            break
        if _is_map_blocking(runtime, curr):
            runtime.log("检测到当前处于 M 大地图界面，跳过弹窗点击避免误点地图。", detail=True)
            break

        if _has_friendship_completion_cue(curr) and _matches_friendship_completion(runtime, curr):
            closed, curr = _dismiss_friendship_completion(runtime, curr, max_attempts=min(steps_left + 1, 2))
            if not closed:
                break
            dismissed_any = True
            continue

        visual_close_xy = detect_friend_summary_popup(curr)
        kind: str | None = None
        guide_click_xy: tuple[int, int] | None = None
        if visual_close_xy is not None:
            title_hits = runtime.ocr(roi=FRIEND_SUMMARY_TITLE_ROI, frame=curr)
            title_texts = [h.text for h in title_hits]
            kind = _matches_blocking_overlay_texts(title_texts)
        if kind is None:
            if dismiss_overeat_confirm(runtime, curr):
                dismissed_any = True
                curr = runtime.capture()
                continue
            prompt_hits = runtime.ocr(roi=BLOCKING_PROMPT_ROI, frame=curr)
            prompt_texts = [h.text for h in prompt_hits]
            modal_hits = runtime.ocr(roi=BLOCKING_MODAL_ROI, frame=curr)
            modal_texts = [h.text for h in modal_hits]
            kind = _matches_blocking_overlay_texts((*prompt_texts, *modal_texts))
            if kind == "guide_confirm":
                guide_click_xy = _find_guide_confirm_click_xy((*prompt_hits, *modal_hits))
            if kind in ("phone_menu", "quick_food_panel"):
                kind = _fishing_menu_kind([*modal_hits, *prompt_hits])
        if kind is None:
            # A pill was seen but no safe acknowledgement label was read: never click blindly.
            if not guide_hint_logged and detect_guide_confirm_popup(curr) is not None:
                guide_hint_logged = True
                runtime.log("检测到疑似功能引导弹窗，但未识别到安全的确认按钮文字，暂不点击。", detail=True)
            break

        if kind == "guide_confirm":
            target_xy = guide_click_xy if guide_click_xy is not None else GUIDE_CONFIRM_BUTTON_POINT
            if guide_attempts == 0:
                runtime.click(target_xy[0], target_xy[1], post_delay=0.60)
            elif guide_attempts == 1:
                runtime.click(target_xy[0], target_xy[1], post_delay=0.60, hold_alt=True)
            else:
                runtime.press_key(VK_ESCAPE, post_delay=0.60)
            guide_attempts += 1
            curr = runtime.capture()
            # Only report a dismissal once the dialog is really gone, so callers keep retrying otherwise.
            if _matches_guide_confirm_lines(
                [h.text for h in runtime.ocr(roi=BLOCKING_PROMPT_ROI, frame=curr)]
            ):
                continue
            dismissed_any = True
            runtime.log("检测到功能引导弹窗遮挡画面，已自动点击确认按钮并继续挂机。", detail=True)
            continue

        if kind in ("phone_menu", "quick_food_panel"):
            closed, curr = _dismiss_fishing_menu(runtime, kind, curr)
            return dismissed_any or closed, curr

        if kind == "friend_summary":
            close_xy = visual_close_xy
            if close_xy is None:
                close_xy = locate_friend_summary_close_button(curr)
            if close_xy is None:
                close_xy = _default_friend_summary_close_xy(runtime)
            if friend_summary_attempts == 0:
                runtime.click(close_xy[0], close_xy[1], post_delay=0.55)
            elif friend_summary_attempts == 1:
                runtime.click(close_xy[0], close_xy[1], post_delay=0.55, hold_alt=True)
            else:
                runtime.press_key(VK_ESCAPE, post_delay=0.55)
            friend_summary_attempts += 1
            dismissed_any = True
            runtime.log("检测到「好友互动总结」弹窗遮挡画面，已自动关闭并继续挂机。")
            curr = runtime.capture()
            continue

        # A stacked guide is handled by the full-screen recovery loop, not by a blind click.
        hits = runtime.ocr(roi=FULL_ROI, frame=curr)
        budget = steps_left + 1
        outcome = _dismiss_reward_layers_inner(
            runtime, curr, hits, max_steps=budget, strict_card=defer_monthly_card_with_skip,
        )
        curr = outcome.frame
        if outcome.cleared:
            runtime.log("已点击侧边空白处并复核月卡/季卡或物品奖励弹窗。", detail=True)
            return True, curr
        if (
            outcome.clicks > 0
            and outcome.steps_used < budget
            and not outcome.unsafe_or_stopped
            and outcome.handoff_kind in ("guide_confirm", "friend_summary", "phone_menu", "quick_food_panel")
        ):
            dismissed_any = True
            steps_left = budget - outcome.steps_used
            continue
        return False, curr
    return (dismissed_any, curr)


_OVERLAY_SKIP_BUTTONS = frozenset(("跳过", "skip"))
# For click-to-dismiss overlays, use the OCR prompt itself as the click target rather
# than guessing an unrelated blank coordinate.
_UNKNOWN_OVERLAY_DISMISS_PROMPTS = frozenset(("点击空白处关闭",))
_UNKNOWN_OVERLAY_ACTIONS = _OVERLAY_SKIP_BUTTONS | _UNKNOWN_OVERLAY_DISMISS_PROMPTS | {
    "继续", "下一个", "下一步", "continue", "next",
}
_UNKNOWN_OVERLAY_FORBIDDEN = GUIDE_CONFIRM_FORBID_KEYWORDS + (
    "付款", "付费", "抽卡", "抽奖", "兑换", "使用道具", "丢弃", "出售", "注销", "登出",
)
_UNKNOWN_OVERLAY_ENGLISH_FORBIDDEN_RE = re.compile(
    r"\b(?:cancel|discard|delete|sell|redeem|consume|destroy|spend|gacha)\b"
)


def _overlay_label(text: str) -> str:
    """Fold OCR gaps in a whole Skip label without joining other English words."""
    label = normalize_english_ocr_text(text)
    compact = label.replace(" ", "")
    return compact if compact in _OVERLAY_SKIP_BUTTONS else label


def _unknown_overlay_unsafe(labels: Sequence[str]) -> bool:
    joined = " ".join(labels)
    compact = joined.replace(" ", "")
    return bool(
        any(word in compact for word in _UNKNOWN_OVERLAY_FORBIDDEN)
        or _ENGLISH_OVERLAY_FORBID_RE.search(joined)
        or _UNKNOWN_OVERLAY_ENGLISH_FORBIDDEN_RE.search(joined)
    )


def _unknown_overlay_button_xy(
    hits: Sequence[OCRHit], labels: Sequence[str], allowed: frozenset[str],
) -> tuple[int, int] | None:
    """Choose a single bounded button or dismiss prompt, never a substring in surrounding text."""
    candidates: set[tuple[int, int]] = set()
    for hit, label in zip(hits, labels):
        if label not in allowed or hit.score < 0.70:
            continue
        x, y, w, h = hit.box
        if 0 <= x < x + w <= 1280 and 380 <= y < y + h <= 720 and w <= 240 and h <= 80:
            candidates.add((x + w // 2, y + h // 2))
    return next(iter(candidates)) if len(candidates) == 1 else None


def _can_claim_daily_card(hits: Sequence[OCRHit], labels: Sequence[str]) -> bool:
    """Validate the claim prompt or daily title without targeting the reward itself."""
    compact = [label.replace(" ", "") for label in labels]
    x, y, w, h = BLOCKING_MODAL_ROI
    titles = {
        label.removeprefix("loomixco") for hit, label in zip(hits, compact)
        if hit.score >= 0.70 and x <= hit.center[0] < x + w and y <= hit.center[1] < y + h
    }
    titled = bool(titles.intersection(_DAILY_CARD_TITLES)) or {"种星月卡", "每日福利"} <= titles
    # Only a time-left notice on a verified card can be ignored, never a renewal action.
    checked = [
        label for label, key in zip(labels, compact)
        if not (titled and re.fullmatch(r"剩余[0-9]+天可?(?:前往)?续费", key))
    ]
    if _unknown_overlay_unsafe(checked):
        return False
    renewal_hint = len(checked) != len(labels)
    english = " ".join(labels)
    english_card = "planet nurturing pass" in english and "daily reward" in english
    prompts = [
        hit for hit, label, key in zip(hits, labels, compact)
        if key in _DAILY_CARD_PROMPTS or (english_card and _ENGLISH_OVERLAY_PROMPT_RE.fullmatch(label))
    ]
    if prompts:
        if len(prompts) != 1:
            return False
        hit = prompts[0]
        x, y, w, h = BLOCKING_PROMPT_ROI
        bx, by, bw, bh = hit.box
        if not (hit.score >= 0.70 and 0 < bw <= w and 0 < bh <= 80
                and 0 <= bx < bx + bw <= 1280 and 0 <= by < by + bh <= 720
                and x <= hit.center[0] < x + w and y <= hit.center[1] < y + h):
            return False
        return True
    return titled and not renewal_hint


def _has_reward_item_detail(
    hits: Sequence[OCRHit],
    *,
    roi: tuple[int, int, int, int] = _ITEM_OWNED_ROI,
) -> bool:
    """Only meaningful after a reward click. Never classify an inventory by 持有 alone."""
    x, y, w, h = roi
    return any(
        re.fullmatch(r"持有[:：]?[0-9,，]*", "".join(hit.text.split()))
        and hit.score >= 0.70
        and x <= hit.center[0] < x + w and y <= hit.center[1] < y + h
        for hit in hits
    )


def is_reward_blocking_overlay(texts: Iterable[str]) -> bool:
    """Return True when OCR texts match a daily card or item-reward popup."""
    return _matches_blocking_overlay_texts(texts) in ("monthly_card", "reward_overlay")


@dataclass(frozen=True)
class _RewardDismissOutcome:
    cleared: bool
    frame: Frame
    clicks: int
    steps_used: int
    handoff_kind: str | None = None
    handoff_xy: tuple[int, int] | None = None
    unsafe_or_stopped: bool = False


def _dismiss_reward_layers_inner(
    runtime: RuntimeProtocol, frame: Frame, hits: Sequence[OCRHit], *,
    max_steps: int = 6, strict_card: bool = True,
    is_blocked: Callable[[Frame], bool] | None = None,
) -> _RewardDismissOutcome:
    """Recheck each click. Full-screen recovery also requires the HUD to return."""
    attempts: Counter[str] = Counter()
    raw_hscale = getattr(runtime, "capture_horizontal_scale", 1.0)
    owned_roi = (
        panel_roi(_ITEM_OWNED_ROI, float(raw_hscale))
        if isinstance(raw_hscale, (int, float))
        else _ITEM_OWNED_ROI
    )
    settled_after_click = False
    for step in range(max_steps + 1):
        labels = [_overlay_label(hit.text) for hit in hits]
        if runtime.stopped:
            return _RewardDismissOutcome(False, frame, sum(attempts.values()), step, unsafe_or_stopped=True)
        kind = _matches_blocking_overlay_texts(hit.text for hit in hits)
        unsafe = _unknown_overlay_unsafe(labels)
        has_detail = bool(attempts) and _has_reward_item_detail(hits, roi=owned_roi)
        if _OVERLAY_SKIP_BUTTONS.intersection(labels):
            handoff_xy = (
                _unknown_overlay_button_xy(hits, labels, _OVERLAY_SKIP_BUTTONS)
                if is_blocked is not None and attempts and not unsafe and not has_detail
                else None
            )
            return _RewardDismissOutcome(
                False, frame, sum(attempts.values()), step,
                handoff_kind="skip_overlay", handoff_xy=handoff_xy, unsafe_or_stopped=unsafe,
            )
        if has_detail:
            if unsafe or kind not in (None, "monthly_card", "reward_overlay"):
                return _RewardDismissOutcome(
                    False, frame, sum(attempts.values()), step,
                    handoff_kind=None if unsafe else kind, unsafe_or_stopped=unsafe,
                )
            kind = "item_detail"
        elif kind == "monthly_card":
            if (strict_card or unsafe) and not _can_claim_daily_card(hits, labels):
                return _RewardDismissOutcome(False, frame, sum(attempts.values()), step, unsafe_or_stopped=unsafe)
        elif unsafe:
            return _RewardDismissOutcome(False, frame, sum(attempts.values()), step, unsafe_or_stopped=True)
        elif kind != "reward_overlay":
            if is_blocked is not None and attempts and not hits and not settled_after_click and step < max_steps:
                settled_after_click = True
                runtime.sleep(0.45)
                if runtime.stopped:
                    return _RewardDismissOutcome(False, frame, sum(attempts.values()), step + 1, unsafe_or_stopped=True)
                frame = runtime.capture()
                if runtime.stopped or _is_map_blocking(runtime, frame):
                    return _RewardDismissOutcome(False, frame, sum(attempts.values()), step + 1, unsafe_or_stopped=True)
                if not is_blocked(frame):
                    return _RewardDismissOutcome(True, frame, sum(attempts.values()), step + 1)
                hits = runtime.ocr(roi=FULL_ROI, frame=frame)
                continue
            cleared = is_blocked is None and bool(attempts) and kind is None
            handoff_xy = (
                _unknown_overlay_button_xy(hits, labels, _UNKNOWN_OVERLAY_ACTIONS)
                if is_blocked is not None and attempts and kind is None
                else None
            )
            return _RewardDismissOutcome(
                cleared, frame, sum(attempts.values()), step,
                handoff_kind=kind, handoff_xy=handoff_xy,
            )
        limit = _ITEM_DETAIL_MAX_CLICKS if kind == "item_detail" else _DAILY_CARD_MAX_CLICKS
        if step >= max_steps or attempts[kind] >= limit:
            return _RewardDismissOutcome(False, frame, sum(attempts.values()), step)
        if kind == "item_detail":
            runtime.log("领奖后检测到「持有」，点击侧边空白关闭物品详情。", detail=True)
        delay = 0.45 if is_blocked is not None else 0.75
        clicked = runtime.click(
            *REWARD_BLANK_POINT, post_delay=0.50 if kind == "item_detail" else delay,
            hold_alt=is_blocked is not None or kind == "item_detail" or attempts[kind] > 0,
        )
        if not clicked or runtime.stopped:
            return _RewardDismissOutcome(False, frame, sum(attempts.values()), step, unsafe_or_stopped=runtime.stopped)
        attempts[kind] += 1
        settled_after_click = False
        frame = runtime.capture()
        if runtime.stopped or _is_map_blocking(runtime, frame):
            return _RewardDismissOutcome(False, frame, sum(attempts.values()), step + 1, unsafe_or_stopped=True)
        if is_blocked is not None and not is_blocked(frame):
            return _RewardDismissOutcome(True, frame, sum(attempts.values()), step + 1)
        hits = runtime.ocr(roi=FULL_ROI, frame=frame)
    return _RewardDismissOutcome(False, frame, sum(attempts.values()), max_steps)


def dismiss_reward_layers(
    runtime: RuntimeProtocol, frame: Frame, hits: Sequence[OCRHit], *,
    max_steps: int = 6, strict_card: bool = True,
    is_blocked: Callable[[Frame], bool] | None = None,
) -> tuple[bool, Frame]:
    """Recheck each click. Full-screen recovery also requires the HUD to return."""
    outcome = _dismiss_reward_layers_inner(
        runtime, frame, hits, max_steps=max_steps, strict_card=strict_card, is_blocked=is_blocked,
    )
    return outcome.cleared, outcome.frame


def try_dismiss_daily_reward_popup(
    runtime: RuntimeProtocol, frame: Frame, hits: Sequence[OCRHit],
) -> Literal["cleared", "blocked", "fallback"]:
    """Attempt blank-click daily reward dismissal without blocking legacy fallbacks on unclicked screens."""
    if not is_reward_blocking_overlay(hit.text for hit in hits):
        return "fallback"
    outcome = _dismiss_reward_layers_inner(runtime, frame, hits)
    if outcome.cleared:
        return "cleared"
    if outcome.clicks > 0 or outcome.unsafe_or_stopped:
        return "blocked"
    return "fallback"


def recover_unknown_fishing_overlay(
    runtime: Runtime,
    frame: Frame,
    *,
    is_blocked: Callable[[Frame], bool],
) -> bool:
    """Recheck the HUD after at most five OCR rounds; never click without a safe label."""
    step = 0
    while step < 5:
        if runtime.stopped:
            return False
        if not is_blocked(frame):
            return True
        xy = None
        if not is_map_overlay_frame(frame):
            hits = runtime.ocr(roi=FULL_ROI, frame=frame)
            labels = [_overlay_label(hit.text) for hit in hits]
            kind = _matches_blocking_overlay_texts(hit.text for hit in hits)
            unsafe = _unknown_overlay_unsafe(labels)
            if kind == "monthly_card" and _OVERLAY_SKIP_BUTTONS.intersection(labels):
                # Only the guide can be skipped while it still obscures the card.
                if not unsafe or _can_claim_daily_card(hits, labels):
                    xy = _unknown_overlay_button_xy(hits, labels, _OVERLAY_SKIP_BUTTONS)
            elif kind == "monthly_card" or (
                kind == "reward_overlay" and any(
                    title in labels for title in ("获得物品", "恭喜获得", *_ENGLISH_REWARD_TITLES)
                )
            ):
                outcome = _dismiss_reward_layers_inner(
                    runtime, frame, hits, max_steps=5 - step, is_blocked=is_blocked,
                )
                if outcome.cleared:
                    return True
                if outcome.unsafe_or_stopped or outcome.handoff_xy is None or step + outcome.steps_used >= 5:
                    return False
                step += outcome.steps_used
                frame = outcome.frame
                xy = outcome.handoff_xy
            elif not unsafe:
                xy = _unknown_overlay_button_xy(hits, labels, _UNKNOWN_OVERLAY_ACTIONS)
        if runtime.stopped:
            return False
        if xy is None or not runtime.click(*xy, post_delay=0.45, hold_alt=True):
            runtime.sleep(0.45)
        if runtime.stopped:
            return False
        frame = runtime.capture()
        step += 1
    return not runtime.stopped and not is_blocked(frame)


def ensure_fishing_rod_equipped(
    runtime: Runtime,
    adapter: ForegroundInput,
    vision: FishingVision,
    *,
    frame: Frame | None = None,
    max_attempts: int = 3,
) -> bool:
    """Auto-switch to the fishing rod via the tool wheel if another tool is equipped.

    Checks the skin-independent bottom-right white action icon first (0 ms overhead when already
    holding a fishing rod). Supports both hold-and-release and toggle wheel behavior,
    as well as both locked-pointer and unlocked-cursor selection.
    """
    if not vision.rod_action_ready:
        return True

    curr = runtime.capture() if frame is None else frame
    if vision.is_fishing_rod_equipped(curr):
        return True

    # Already holding the fishing rod in active aiming (LMB held) or cast-in-water state:
    # the Tab wheel is disabled and the white rod icon shifts +70 px into ROD_ACTION_ACTIVE_ROI.
    if vision.is_fishing_rod_active(curr):
        set_left_hold(adapter, False, allow_background=False)
        runtime.sleep(0.35)
        chk = runtime.capture()
        if vision.is_fishing_rod_equipped(chk):
            runtime.log("检测到当前已处于持竿瞄准/抛竿状态，已自动复位为空闲持竿。", detail=True)
            return True
        if vision.tool_tab_ready and not vision.is_tool_visible(chk):
            retract_cast_and_wait(runtime, adapter, vision)
            chk = runtime.capture()
            if vision.is_fishing_rod_equipped(chk):
                runtime.log("检测到当前已处于抛竿/收线状态，已自动收竿复位为手持钓竿。", detail=True)
                return True
        if vision.is_fishing_rod_active(chk):
            runtime.log("检测到当前已手持钓竿（处于瞄准/抛竿状态），跳过工具轮盘切换。", detail=True)
            return True
        curr = chk

    # If the bottom-right Tab HUD is hidden at startup (e.g. Esc phone menu, quick-food/bag
    # panel, 06:00 monthly card overlay, or lingering overeat confirmation dialog), clear it
    # before trying to open the tool wheel.
    if vision.tool_tab_ready and not vision.is_tool_visible(curr):
        cleared, refreshed = dismiss_fishing_blocking_popup(runtime, curr)
        if cleared:
            curr = refreshed
            if vision.is_fishing_rod_equipped(curr):
                return True

    from maapetit.agent.navigation.controller import relative_camera

    tool_vk = _resolve_tool_ring_vk(runtime)
    attempts = max(1, int(max_attempts))

    def _wheel_open(img: Frame) -> bool:
        if runtime.find_text(("工具焕新", "工具换新"), roi=WHEEL_BADGE_ROI, frame=img) is not None:
            return True
        return vision.find_wheel_rod_slot(img) is not None

    def _rod_highlighted(img: Frame, slot_xy: tuple[int, int]) -> bool:
        if vision.is_wheel_slot_highlighted(img, slot_xy):
            return True
        sx, sy = slot_xy
        label_roi = (max(0, sx - 75), max(0, sy - 95), 150, 68)
        return runtime.find_text(("钓竿", "鱼竿"), roi=label_roi, frame=img) is not None

    for _attempt in range(attempts):
        if runtime.stopped:
            return False
        was_fg = adapter.foreground()
        adapter.check()
        if not was_fg:
            # Give Unity ~180ms after regaining OS focus so Raw Input re-binds before Tab down.
            runtime.sleep(0.18)

        # Hold tool-ring key to open radial tool wheel, always releasing safely in finally.
        tab_held = False
        wheel_opened = False
        slot_xy = WHEEL_ROD_DEFAULT_XY
        try:
            if adapter.controller.post_key_down(tool_vk).wait().succeeded:
                adapter.held.add(tool_vk)
                tab_held = True
            runtime.sleep(0.28)
            wheel_frame = runtime.capture()
            if not _wheel_open(wheel_frame):
                runtime.sleep(0.22)
                wheel_frame = runtime.capture()
                if not _wheel_open(wheel_frame):
                    wheel_opened = False
                else:
                    wheel_opened = True
            else:
                wheel_opened = True

            if wheel_opened:
                detected_slot = vision.find_wheel_rod_slot(wheel_frame)
                if detected_slot is not None:
                    slot_xy = detected_slot

                vx = int(slot_xy[0] - WHEEL_CENTER_XY[0])
                vy = round((slot_xy[1] - WHEEL_CENTER_XY[1]) / runtime.capture_vertical_scale)
                relative_camera(runtime.controller, vx, vy)
                runtime.sleep(0.15)
                sel_frame = runtime.capture()
                if not _rod_highlighted(sel_frame, slot_xy):
                    # Stronger relative nudge (for locked pointer) + direct move (for unlocked cursor).
                    relative_camera(runtime.controller, int(round(vx * 1.4)), int(round(vy * 1.4)))
                    runtime.sleep(0.12)
                    sel_frame = runtime.capture()
                if not _rod_highlighted(sel_frame, slot_xy):
                    runtime.move(*slot_xy)
                    runtime.sleep(0.14)
        finally:
            if tab_held:
                adapter.release_key(tool_vk)

        if not wheel_opened:
            if _attempt + 1 < attempts and not runtime.stopped:
                # Cool down briefly after Tab release so retries never fire back-to-back in 2 ms,
                # and re-check for a menu (e.g. Esc phone mid-slide at frame 0) that finished opening.
                runtime.sleep(0.18)
                retry_frame = runtime.capture()
                if vision.is_fishing_rod_equipped(retry_frame):
                    return True
                if vision.tool_tab_ready and not vision.is_tool_visible(retry_frame):
                    cleared, refreshed = dismiss_fishing_blocking_popup(runtime, retry_frame)
                    if cleared and vision.is_fishing_rod_equipped(refreshed):
                        return True
            continue

        runtime.sleep(0.42)
        after_frame = runtime.capture()

        # Fallback if tool-ring acts as a toggle wheel (still open after release): click the rod slot directly.
        if _wheel_open(after_frame):
            runtime.click(int(slot_xy[0]), int(slot_xy[1]), post_delay=0.42)
            after_frame = runtime.capture()
            if _wheel_open(after_frame):
                runtime.controller.post_click_key(tool_vk).wait()
                runtime.sleep(0.25)
                after_frame = runtime.capture()

        if vision.is_fishing_rod_equipped(after_frame):
            runtime.log("检测到当前未手持钓竿，已自动通过工具轮盘切换为钓竿。")
            return True

        if _attempt + 1 < attempts and not runtime.stopped:
            runtime.sleep(0.22)
            recheck_frame = runtime.capture()
            if vision.is_fishing_rod_equipped(recheck_frame):
                runtime.log("检测到当前未手持钓竿，已自动通过工具轮盘切换为钓竿。")
                return True

    runtime.log("未能自动切换为钓竿，请确认工具轮盘中已有钓竿或手动切出钓竿后重试。")
    return False
