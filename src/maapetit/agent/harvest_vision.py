"""Resident passive harvest vision (toast + catch-dialogue OCR) for 《星布谷地》(Petit Planet).

Registration-free module safe to import from `daily/exploration.py` and offline tests.

Reuses the proven left-side gain toast detector (`score_catch_toast_frame`,
`classify_catch_toast_rarity`) and bottom cream dialogue OCR crop from
`fishing_vision.py`, generalized across all 317 cataloged creatures
(`fish` / `shore` / `insect`).
"""
from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
import re
from typing import Any, Protocol

import numpy as np

from maapetit.agent.creature_catalog import (
    CreatureEntry,
    CreatureKind,
    lookup_creature,
    match_english_creature_in_text,
    match_known_creature_at_tail,
    match_known_creature_in_text,
    resolve_truncated_creature_name,
)
from maapetit.agent.daily.runtime import OCRHit
from maapetit.agent.fishing_vision import (
    CATCH_TOAST_BOTTOM_BADGE_CY,
    CATCH_TOAST_BOTTOM_ROW_MIN_Y,
    CATCH_TOAST_MIN_OCR_SCORE,
    CATCH_TOAST_STACK_ROI,
    CATCH_TOAST_UPPER_BADGE_CY,
    DIALOGUE_CATCH_MIN_OCR_SCORE,
    DIALOGUE_TEXT_ROI,
    classify_catch_toast_rarity,
    filter_catch_ocr_hits,
    has_friend_subline_in_toast_slot,
    is_friend_catch_toast,
    is_radiant_catch_text,
    score_catch_toast_frame,
)
from maapetit.agent.fish_rarity import normalize_english_ocr_text
from maapetit.agent.game_view import scale_bottom_anchored_roi
from maapetit.agent.img_types import Frame, MaskBool
from maapetit.agent.zh_text import to_simplified

# Vertical split inside `CATCH_TOAST_STACK_ROI = (64, 326, 450, 128)`:
# The newest (bottom) toast row sits at y≈386..438; any previous stacked row shifts above y≈382.
_BOTTOM_TOAST_ROW_MIN_Y = CATCH_TOAST_BOTTOM_ROW_MIN_Y
_UPPER_TOAST_BADGE_CY = CATCH_TOAST_UPPER_BADGE_CY
_BOTTOM_TOAST_BADGE_CY = CATCH_TOAST_BOTTOM_BADGE_CY
# Tight intra-slot line merge tolerance (<=10px): keeps horizontal splits (`草莓蟹` + `x1`)
# on one line while preventing a co-op friend-name sub-line (~20px below) from merging into it.
_TOAST_SAME_LINE_TOL_Y = 10
_FRIEND_TOAST_RAW_PREFIX = "__friend__:"
# Lightweight ROI slice for skipping duplicate OCR while a toast stays stationary.
_TOAST_SIG_X0 = 64
_TOAST_SIG_X1 = 320
_TOAST_SIG_Y0 = 326
_TOAST_SIG_Y1 = 454
_TOAST_SIG_MIN_BRIGHT_PX = 12
_TOAST_SIG_MAX_XOR_RATIO = 0.10

_LEADING_PREFIX_RE = re.compile(
    r"^(?:恭喜)?(?:获得了?|钓到了?|钓上了?|抓到了?|捕到了?|捉到了?|夹到了?|捕获了?|捡到了?|拾到了?|[+＋]\s*\d+)\s*"
)
_TRAILING_QTY_RE = re.compile(r"\s*(?:[xX×*＋+]\s*\d+|\d+\s*[条尾个只份])+$")
_RADIANT_SUFFIX_RE = re.compile(r"(?:的?焕彩个体|[（(\[【·•\s]+焕彩[）)\]】]?|的?焕彩$).*$")
_ENGLISH_GAIN_PREFIX_RE = re.compile(r"^(?:obtained|received|caught|captured|found)\s*:?\s+", re.IGNORECASE)
_ENGLISH_RADIANT_LABEL_RE = re.compile(r"\s*[\[(（]\s*radiant\s*[\])）]\s*$", re.IGNORECASE)
_NON_NAME_CHARS_RE = re.compile(r"[^\u4e00-\u9fffA-Za-z0-9·•\-]")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_SENTENCE_END_RE = re.compile(r"[。！？!][\"'”’」』】》）)]*$")

_CREATURE_CATCH_CUE_RE = re.compile(
    r"(?:第一次(?:钓到|钓上|抓到|捕到|捉到|夹到|拾到|捡到|发现|找到|获得|捕获)了?|"
    r"钓到了|钓上了|抓到了|捕到了|捉到了|夹到了|捕获了|竟然是少见的|是少见的|上钩了|……是)"
)
_NEW_CATCH_CUE_RE = re.compile(r"(?:第一次|首次|初次|新图鉴)")
_ENGLISH_CATCH_CUE_RE = re.compile(
    r"\b(?:my first|caught a radiant variant of|i(?:ve)? (?:just )?(?:caught|captured|found|collected)|"
    r"(?:what a catch|a catch|got you)|new radiant glow)\b"
)
_ENGLISH_NEW_CUE_RE = re.compile(r"\b(?:my first|first time)\b")


class _HarvestOcrRuntime(Protocol):
    @property
    def capture_vertical_scale(self) -> float: ...

    def ocr(
        self,
        *,
        roi: Sequence[int] = ...,
        frame: Frame | None = None,
    ) -> Sequence[OCRHit]: ...


@dataclass(frozen=True)
class CreatureCatchObservation:
    """Single recognized creature gain (from toast or fallback catch dialogue)."""

    name: str
    kind: CreatureKind
    rarity: str
    is_radiant: bool = False
    is_new: bool = False
    source: str = "toast"


@dataclass(frozen=True)
class DialogueHarvestEvent:
    """Action derived from a settled catch/radiant dialogue bubble."""

    mode: str  # "upgrade" | "record"
    observation: CreatureCatchObservation


@dataclass
class _RecentCatchRecord:
    ts: float
    kind: CreatureKind
    name: str
    radiant_marked: bool = False
    new_marked: bool = False


def _match_toast_line_to_creature(
    raw_line: str,
    *,
    observed_rarity: str | None = None,
) -> tuple[CreatureEntry | None, bool]:
    """Resolve one left-side gain toast OCR line strictly against the 317-creature catalog."""
    text = str(raw_line or "").strip()
    if not text:
        return (None, False)
    is_radiant = is_radiant_catch_text((text,))
    cleaned = _RADIANT_SUFFIX_RE.sub("", to_simplified(text))
    cleaned = _LEADING_PREFIX_RE.sub("", cleaned)
    cleaned = _TRAILING_QTY_RE.sub("", cleaned)
    cleaned = _ENGLISH_RADIANT_LABEL_RE.sub("", cleaned)
    cleaned = _ENGLISH_GAIN_PREFIX_RE.sub("", cleaned).strip()

    entry = lookup_creature(cleaned)
    if entry is not None:
        return (entry, is_radiant)

    compact = _NON_NAME_CHARS_RE.sub("", cleaned)
    if compact and _CJK_RE.search(compact):
        entry = lookup_creature(compact)
        if entry is not None:
            return (entry, is_radiant)
        if "%" not in text and "％" not in text and not any(ch.isdigit() for ch in compact):
            trunc = resolve_truncated_creature_name(compact, observed_rarity=observed_rarity)
            if trunc is not None:
                return (trunc, is_radiant)

    en_entry = match_english_creature_in_text(cleaned)
    if en_entry is not None:
        return (en_entry, is_radiant)
    return (None, is_radiant)


def extract_creature_toast_rows(
    hits: Sequence[OCRHit],
    *,
    roi: tuple[int, int, int, int] = CATCH_TOAST_STACK_ROI,
    min_score: float = CATCH_TOAST_MIN_OCR_SCORE,
    bottom_rarity: str | None = None,
    upper_rarity: str | None = None,
    bottom_is_friend: bool = False,
    upper_is_friend: bool = False,
) -> tuple[list[CreatureCatchObservation], str, CreatureCatchObservation | None]:
    """Group `CATCH_TOAST_STACK_ROI` OCR hits into toast slots and resolve host-owned creatures.

    Filters out any toast slot attributed to a co-op friend (either by pixel layout via
    `bottom_is_friend` / `upper_is_friend`, or by an OCR friend-name sub-line inside the slot).
    Returns `(observations, bottom_raw_text, bottom_observation)`.
    """
    rx, ry, rw, rh = roi
    x_max = rx + rw
    y_max = ry + rh

    slot_is_friend: dict[bool, bool] = {
        False: bool(upper_is_friend)
        or (
            ry < _BOTTOM_TOAST_ROW_MIN_Y
            and has_friend_subline_in_toast_slot(
                hits,
                roi=roi,
                slot_y_min=ry,
                slot_y_max=_BOTTOM_TOAST_ROW_MIN_Y,
                slot_cy=_UPPER_TOAST_BADGE_CY,
                min_main_score=min_score,
            )
        ),
        True: bool(bottom_is_friend)
        or has_friend_subline_in_toast_slot(
            hits,
            roi=roi,
            slot_y_min=_BOTTOM_TOAST_ROW_MIN_Y,
            slot_y_max=max(y_max + 1, 460),
            slot_cy=_BOTTOM_TOAST_BADGE_CY,
            min_main_score=min_score,
        ),
    }

    # Partition high-confidence hits by toast slot (upper vs bottom), then cluster into tight
    # horizontal lines (`<= _TOAST_SAME_LINE_TOL_Y`) so a friend sub-line never merges into the item row.
    slot_groups: dict[bool, list[list[tuple[int, int, str]]]] = {False: [], True: []}
    for hit in hits:
        text = str(hit.text or "").strip()
        if not text or float(hit.score) < min_score:
            continue
        bx, by, bw, bh = (int(hit.box[0]), int(hit.box[1]), int(hit.box[2]), int(hit.box[3]))
        if abs(bw - rw) <= 4 and abs(bh - rh) <= 4 and bh >= 44:
            continue
        cx = bx + bw // 2
        cy = by + bh // 2
        if not (rx <= cx <= x_max and ry <= cy <= y_max):
            continue
        is_bottom = cy >= _BOTTOM_TOAST_ROW_MIN_Y
        groups = slot_groups[is_bottom]
        placed = False
        for grp in groups:
            if abs(grp[0][0] - cy) <= _TOAST_SAME_LINE_TOL_Y:
                grp.append((cy, bx, text))
                placed = True
                break
        if not placed:
            groups.append([(cy, bx, text)])

    observations: list[CreatureCatchObservation] = []
    bottom_raw = ""
    bottom_obs: CreatureCatchObservation | None = None

    for is_bottom in (False, True):
        groups = slot_groups[is_bottom]
        groups.sort(key=lambda grp: sum(item[0] for item in grp) / len(grp))
        if slot_is_friend[is_bottom]:
            if is_bottom:
                if groups:
                    groups[0].sort(key=lambda item: item[1])
                    top_compact = "".join(item[2] for item in groups[0]).strip()
                    bottom_raw = f"{_FRIEND_TOAST_RAW_PREFIX}{top_compact}"
                else:
                    bottom_raw = _FRIEND_TOAST_RAW_PREFIX
            continue

        obs_rarity = bottom_rarity if is_bottom else upper_rarity
        for grp in groups:
            grp.sort(key=lambda item: item[1])
            parts = [item[2] for item in grp]
            row_text_spaced = " ".join(parts).strip()
            row_text_compact = "".join(parts).strip()
            if is_bottom:
                bottom_raw = row_text_compact

            matched_entry: CreatureEntry | None = None
            row_radiant = is_radiant_catch_text(parts)
            for candidate_text in (row_text_compact, row_text_spaced, *parts):
                entry, rad = _match_toast_line_to_creature(candidate_text, observed_rarity=obs_rarity)
                if rad:
                    row_radiant = True
                if entry is not None:
                    matched_entry = entry
                    break

            if matched_entry is not None:
                resolved_rarity = matched_entry.rarity
                if resolved_rarity == "normal" and obs_rarity in ("gold", "purple"):
                    resolved_rarity = obs_rarity
                obs = CreatureCatchObservation(
                    name=matched_entry.name,
                    kind=matched_entry.kind,
                    rarity=resolved_rarity,
                    is_radiant=row_radiant,
                    is_new=False,
                    source="toast",
                )
                observations.append(obs)
                if is_bottom:
                    bottom_obs = obs

    return observations, bottom_raw, bottom_obs


def extract_creature_dialogue_info(texts: Iterable[str]) -> CreatureCatchObservation | None:
    """Extract a cataloged creature catch (including `焕彩` / `第一次`) from a cream dialogue bubble.

    Strict against regular NPC chatter: requires an explicit catch or radiant cue,
    a completed clause, and membership in the 317-creature catalog.
    """
    lines = [str(t or "").strip() for t in texts if str(t or "").strip()]
    if not lines:
        return None

    is_radiant = is_radiant_catch_text(lines)
    joined = "".join(lines)
    joined_spaced = " ".join(lines)
    compact = to_simplified("".join(joined.split()))
    normalized_en = normalize_english_ocr_text(joined_spaced)

    # 1. English catch dialogue path.
    if _ENGLISH_CATCH_CUE_RE.search(normalized_en):
        en_entry = match_english_creature_in_text(normalized_en)
        if en_entry is not None:
            is_new = bool(_ENGLISH_NEW_CUE_RE.search(normalized_en))
            return CreatureCatchObservation(
                name=en_entry.name,
                kind=en_entry.kind,
                rarity=en_entry.rarity,
                is_radiant=is_radiant,
                is_new=is_new,
                source="dialogue",
            )

    # 2. Chinese catch dialogue path.
    has_radiant_suffix = _RADIANT_SUFFIX_RE.search(compact) is not None
    cue_matches = list(_CREATURE_CATCH_CUE_RE.finditer(compact))
    if not cue_matches and not has_radiant_suffix and not is_radiant:
        return None

    catch_clause_raw = compact[cue_matches[-1].start() :] if cue_matches else compact
    catch_clause_core = _RADIANT_SUFFIX_RE.sub("", catch_clause_raw)
    has_terminal_punct = bool(_SENTENCE_END_RE.search(catch_clause_raw))
    clause_complete = has_radiant_suffix or has_terminal_punct

    # Wait until the radiant/catch sentence finishes typing so descriptive prefixes are not misread.
    if not clause_complete:
        return None

    is_new = bool(_NEW_CATCH_CUE_RE.search(compact))
    entry = match_known_creature_at_tail(catch_clause_core)
    if entry is None:
        entry = match_known_creature_in_text(catch_clause_core, prefer_rightmost=True)
    if entry is None:
        return None

    return CreatureCatchObservation(
        name=entry.name,
        kind=entry.kind,
        rarity=entry.rarity,
        is_radiant=is_radiant,
        is_new=is_new,
        source="dialogue",
    )


def _compute_toast_text_mask(frame: Frame) -> MaskBool | None:
    """Compute a downsampled neutral-white glyph mask inside the left toast text strip.

    Insensitive to 3D world movement behind the translucent pill while catching any new,
    stacked, or swapped toast line in <0.05ms so stationary non-creature toasts skip OCR.
    """
    if frame.ndim != 3 or frame.shape[0] < _TOAST_SIG_Y1 or frame.shape[1] < _TOAST_SIG_X1:
        return None
    small = frame[_TOAST_SIG_Y0:_TOAST_SIG_Y1:2, _TOAST_SIG_X0:_TOAST_SIG_X1:2]
    ch_min = np.min(small, axis=2)
    ch_max = np.max(small, axis=2)
    mask: MaskBool = np.asarray((ch_min >= 185) & ((ch_max - ch_min) <= 45), dtype=np.bool_)
    return mask


_ToastSignature = tuple[MaskBool, str | None, str | None, bool, bool]


def _is_same_toast_signature(
    prev: _ToastSignature | None,
    cur: _ToastSignature | None,
) -> bool:
    if prev is None or cur is None:
        return False
    prev_mask, prev_bottom_rarity, prev_upper_rarity, prev_bottom_friend, prev_upper_friend = prev
    cur_mask, cur_bottom_rarity, cur_upper_rarity, cur_bottom_friend, cur_upper_friend = cur
    if (
        prev_bottom_rarity != cur_bottom_rarity
        or prev_upper_rarity != cur_upper_rarity
        or prev_bottom_friend != cur_bottom_friend
        or prev_upper_friend != cur_upper_friend
    ):
        return False
    if prev_mask.shape != cur_mask.shape:
        return False
    union_px = int(np.count_nonzero(prev_mask | cur_mask))
    if union_px < _TOAST_SIG_MIN_BRIGHT_PX:
        return False
    xor_px = int(np.count_nonzero(prev_mask ^ cur_mask))
    return xor_px <= max(8, int(round(union_px * _TOAST_SIG_MAX_XOR_RATIO)))


class ResidentHarvestWatcher:
    """Stateful low-overhead passive watcher for resident fish / shore / insect gains."""

    TOAST_RESET_GRACE = 0.35
    BOTTOM_REEMIT_GUARD = 0.45
    RECENT_CATCH_WINDOW = 6.0
    FISH_SUPPRESS_WINDOW = 4.5
    DIALOGUE_DEDUP_WINDOW = 5.0

    def __init__(self) -> None:
        self._toast_absent_since: float | None = None
        self._prev_stack_counts: Counter[str] = Counter()
        self._prev_bottom_raw: str = ""
        self._last_emitted_at: dict[str, float] = {}
        self._recent_catches: list[_RecentCatchRecord] = []
        self._suppressed_fish: list[tuple[float, str | None]] = []
        self._last_dialogue_sig: Any = None
        self._last_dialogue_event: tuple[float, str, bool, bool] | None = None
        self._last_toast_sig: _ToastSignature | None = None

    def suppress_fish(self, fish_name: str | None, now: float) -> None:
        """Suppress passive fish counting briefly after `Assist_Fishing` already recorded a catch."""
        self._prune(now)
        self._suppressed_fish.append((now, str(fish_name or "").strip() or None))

    def _is_fish_suppressed(self, fish_name: str, now: float) -> bool:
        self._prune(now)
        for ts, suppressed_name in self._suppressed_fish:
            if (now - ts) <= self.FISH_SUPPRESS_WINDOW:
                if suppressed_name is None or suppressed_name == fish_name:
                    return True
        return False

    def _prune(self, now: float) -> None:
        self._recent_catches = [
            rec for rec in self._recent_catches if (now - rec.ts) <= self.RECENT_CATCH_WINDOW
        ]
        self._suppressed_fish = [
            item for item in self._suppressed_fish if (now - item[0]) <= self.FISH_SUPPRESS_WINDOW
        ]

    def reset_dialogue_sig(self) -> None:
        self._last_dialogue_sig = None

    def observe_toast(
        self,
        runtime: _HarvestOcrRuntime,
        frame: Frame,
        now: float,
    ) -> list[CreatureCatchObservation]:
        """Inspect one frame for newly arrived creature gain toasts.

        Runs a `<0.1ms` geometry gate before invoking OCR, and deduplicates persistent
        or stacked toasts while preserving rapid consecutive captures.
        """
        self._prune(now)
        score = score_catch_toast_frame(frame)
        if score <= 0.0:
            self._last_toast_sig = None
            if self._toast_absent_since is None:
                self._toast_absent_since = now
            elif (now - self._toast_absent_since) >= self.TOAST_RESET_GRACE:
                self._prev_stack_counts.clear()
                self._prev_bottom_raw = ""
            return []

        self._toast_absent_since = None
        bottom_rarity_raw, _ = classify_catch_toast_rarity(frame, center_y=_BOTTOM_TOAST_BADGE_CY)
        upper_rarity_raw, _ = classify_catch_toast_rarity(frame, center_y=_UPPER_TOAST_BADGE_CY)
        bottom_rarity = bottom_rarity_raw if bottom_rarity_raw in ("gold", "purple", "normal") else None
        upper_rarity = upper_rarity_raw if upper_rarity_raw in ("gold", "purple", "normal") else None
        bottom_is_friend = is_friend_catch_toast(frame, center_y=_BOTTOM_TOAST_BADGE_CY)
        upper_is_friend = is_friend_catch_toast(frame, center_y=_UPPER_TOAST_BADGE_CY)

        text_mask = _compute_toast_text_mask(frame)
        cur_toast_sig: _ToastSignature | None = (
            (text_mask, bottom_rarity, upper_rarity, bottom_is_friend, upper_is_friend)
            if text_mask is not None
            else None
        )
        if _is_same_toast_signature(self._last_toast_sig, cur_toast_sig):
            return []
        self._last_toast_sig = cur_toast_sig

        hits = runtime.ocr(roi=CATCH_TOAST_STACK_ROI, frame=frame)
        observations, bottom_raw, bottom_obs = extract_creature_toast_rows(
            hits,
            roi=CATCH_TOAST_STACK_ROI,
            min_score=CATCH_TOAST_MIN_OCR_SCORE,
            bottom_rarity=bottom_rarity,
            upper_rarity=upper_rarity,
            bottom_is_friend=bottom_is_friend,
            upper_is_friend=upper_is_friend,
        )

        current_counts: Counter[str] = Counter(obs.name for obs in observations)
        by_name: dict[str, CreatureCatchObservation] = {}
        for obs in observations:
            prev = by_name.get(obs.name)
            if prev is None or (obs.is_radiant and not prev.is_radiant):
                by_name[obs.name] = obs

        emitted: list[CreatureCatchObservation] = []
        emitted_names: set[str] = set()

        # 1. Emit count increases across the visible toast stack (covers fresh & rapid duplicate catches).
        for name, cur_qty in current_counts.items():
            delta = cur_qty - self._prev_stack_counts.get(name, 0)
            if delta > 0:
                obs = by_name[name]
                for _ in range(delta):
                    emitted.append(obs)
                emitted_names.add(name)

        # 2. Emit when the bottom slot visibly switched from a different text (e.g. non-creature item)
        #    back to a creature whose older copy just scrolled off the top of the stack.
        if (
            bottom_obs is not None
            and bottom_obs.name not in emitted_names
            and bottom_raw
            and self._prev_bottom_raw
            and bottom_raw != self._prev_bottom_raw
            and (now - self._last_emitted_at.get(bottom_obs.name, -1e9)) >= self.BOTTOM_REEMIT_GUARD
        ):
            emitted.append(bottom_obs)
            emitted_names.add(bottom_obs.name)

        self._prev_stack_counts = current_counts
        if bottom_raw:
            self._prev_bottom_raw = bottom_raw

        accepted: list[CreatureCatchObservation] = []
        for obs in emitted:
            if obs.kind == "fish" and self._is_fish_suppressed(obs.name, now):
                continue
            self._last_emitted_at[obs.name] = now
            self._recent_catches.append(
                _RecentCatchRecord(
                    ts=now,
                    kind=obs.kind,
                    name=obs.name,
                    radiant_marked=obs.is_radiant,
                    new_marked=obs.is_new,
                )
            )
            accepted.append(obs)
        return accepted

    def observe_dialogue(
        self,
        runtime: _HarvestOcrRuntime,
        frame: Frame,
        now: float,
        *,
        dialogue_sig: Any = None,
        sig_changed: bool = True,
    ) -> DialogueHarvestEvent | None:
        """Inspect a settled cream dialogue bubble for radiant (`焕彩`) or first-time catch info.

        If the same creature was already logged via left-side toast within `RECENT_CATCH_WINDOW`,
        returns an `upgrade` event (annotating radiant/new without double-counting).
        Otherwise returns a fallback `record` event.
        """
        self._prune(now)
        if dialogue_sig is not None and not sig_changed and self._last_dialogue_sig is not None:
            return None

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
        obs = extract_creature_dialogue_info(texts)
        if dialogue_sig is not None:
            self._last_dialogue_sig = dialogue_sig
        if obs is None:
            return None

        if obs.kind == "fish" and self._is_fish_suppressed(obs.name, now):
            return None

        if self._last_dialogue_event is not None:
            prev_ts, prev_name, prev_rad, prev_new = self._last_dialogue_event
            if (
                (now - prev_ts) <= self.DIALOGUE_DEDUP_WINDOW
                and prev_name == obs.name
                and prev_rad == obs.is_radiant
                and prev_new == obs.is_new
            ):
                return None

        # Check whether this creature was just logged via toast -> upgrade in-place without double count.
        for rec in reversed(self._recent_catches):
            if rec.kind == obs.kind and rec.name == obs.name:
                need_radiant = obs.is_radiant and not rec.radiant_marked
                need_new = obs.is_new and not rec.new_marked
                self._last_dialogue_event = (now, obs.name, obs.is_radiant, obs.is_new)
                if not need_radiant and not need_new:
                    return None
                if need_radiant:
                    rec.radiant_marked = True
                if need_new:
                    rec.new_marked = True
                return DialogueHarvestEvent(
                    mode="upgrade",
                    observation=CreatureCatchObservation(
                        name=obs.name,
                        kind=obs.kind,
                        rarity=obs.rarity,
                        is_radiant=need_radiant,
                        is_new=need_new,
                        source="dialogue",
                    ),
                )

        # Fallback: toast was missed/clipped, record directly from dialogue.
        self._last_dialogue_event = (now, obs.name, obs.is_radiant, obs.is_new)
        self._last_emitted_at[obs.name] = now
        self._recent_catches.append(
            _RecentCatchRecord(
                ts=now,
                kind=obs.kind,
                name=obs.name,
                radiant_marked=obs.is_radiant,
                new_marked=obs.is_new,
            )
        )
        return DialogueHarvestEvent(mode="record", observation=obs)
