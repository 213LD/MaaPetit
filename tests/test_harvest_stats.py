from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest

import cv2
import numpy as np

from maapetit.agent.creature_catalog import (
    FISH_CREATURE_NAMES,
    INSECT_CREATURE_NAMES,
    SHORE_CREATURE_NAMES,
    lookup_creature,
    resolve_creature_rarity,
    resolve_truncated_creature_name,
)
from maapetit.agent.harvest_stats import (
    HarvestSessionTracker,
    harvest_stats_path,
    upsert_harvest_session,
)
from maapetit.agent.harvest_vision import (
    ResidentHarvestWatcher,
    extract_creature_dialogue_info,
)

ROOT = Path(__file__).resolve().parents[1]


@dataclass
class _FakeHit:
    text: str
    score: float
    box: tuple[int, int, int, int]


class _FakeOcrRuntime:
    capture_vertical_scale = 1.0

    def __init__(self, responses: list[list[_FakeHit]] | None = None) -> None:
        self._responses = list(responses or [])
        self.calls: list[tuple[int, int, int, int]] = []

    def set_next(self, hits: list[_FakeHit]) -> None:
        self._responses.append(hits)

    def capture(self) -> np.ndarray:
        return _make_blank_frame()

    def ocr(self, *, roi, frame=None):
        del frame
        self.calls.append(tuple(int(v) for v in roi))
        if self._responses:
            return self._responses.pop(0)
        return []


def _make_toast_frame(
    badge_bgr: tuple[int, int, int] = (200, 120, 190),
    *,
    text_variant: int = 0,
    upper_row: bool = False,
) -> np.ndarray:
    """Synthesize a 1280x720 frame that passes `score_catch_toast_frame` + `classify_catch_toast_rarity`."""
    frame = np.full((720, 1280, 3), 180, dtype=np.uint8)
    # Dark translucent pill behind toast text (x=66..260, y=388..434).
    frame[388:434, 66:260] = (35, 35, 35)
    # Distinct crisp white glyph patterns anchored at x=72 (matching real left-aligned game toasts).
    glyph_spans = (
        (72, 160),
        (72, 118),
        (72, 194),
        (72, 142),
    )
    x_start, x_end = glyph_spans[text_variant % len(glyph_spans)]
    row_step = 2 if (text_variant % 2 == 0) else 3
    for row in range(400, 422, row_step):
        frame[row, x_start:x_end] = (248, 248, 248)
    if upper_row:
        frame[334:378, 66:260] = (35, 35, 35)
        for row in range(346, 368, 2):
            frame[row, 74:172] = (248, 248, 248)
    # Circular rarity badge at (43, 411) radius 21 with sharp high-contrast inner sprite edges.
    cv2.circle(frame, (43, 411), 20, badge_bgr, -1)
    cv2.circle(frame, (43, 411), 20, (250, 250, 250), 2)
    cv2.circle(frame, (43, 411), 10, (20, 20, 20), 2)
    cv2.line(frame, (35, 405), (51, 417), (255, 255, 255), 2)
    cv2.line(frame, (51, 405), (35, 417), (255, 255, 255), 2)
    return frame


def _make_friend_toast_frame(
    badge_bgr: tuple[int, int, int] = (200, 120, 190),
    *,
    text_variant: int = 0,
    upper_row: bool = False,
    upper_friend: bool = False,
    bottom_friend: bool = True,
) -> np.ndarray:
    """Synthesize a 1280x720 toast frame with optional co-op friend two-line layout in either slot."""
    frame = np.full((720, 1280, 3), 180, dtype=np.uint8)
    glyph_spans = (
        (72, 160),
        (72, 118),
        (72, 194),
        (72, 142),
    )
    x_start, x_end = glyph_spans[text_variant % len(glyph_spans)]
    row_step = 2 if (text_variant % 2 == 0) else 3

    def _draw_slot(cy: int, is_friend: bool, xs: int, xe: int) -> None:
        frame[cy - 23 : cy + 23, 66:260] = (45, 45, 45)
        if is_friend:
            # Bright-white item name shifted into upper half (cy-17..cy-2), dimmer grey friend name below (cy+7..cy+16).
            for row in range(cy - 17, cy - 1, row_step):
                frame[row, xs:xe] = (244, 244, 244)
            for row in range(cy + 7, cy + 17, 2):
                frame[row, xs : min(xe + 20, xs + 76)] = (168, 168, 168)
        else:
            for row in range(cy - 11, cy + 11, row_step):
                frame[row, xs:xe] = (248, 248, 248)
        cv2.circle(frame, (43, cy), 20, badge_bgr, -1)
        cv2.circle(frame, (43, cy), 20, (250, 250, 250), 2)
        cv2.circle(frame, (43, cy), 10, (20, 20, 20), 2)
        cv2.line(frame, (35, cy - 6), (51, cy + 6), (255, 255, 255), 2)
        cv2.line(frame, (51, cy - 6), (35, cy + 6), (255, 255, 255), 2)

    _draw_slot(411, bottom_friend, x_start, x_end)
    if upper_row:
        _draw_slot(355, upper_friend, 74, 172)
    return frame


def _make_blank_frame() -> np.ndarray:
    return np.full((720, 1280, 3), 120, dtype=np.uint8)


class CreatureCatalogTests(unittest.TestCase):
    def test_catalog_counts_and_disjoint_sets(self) -> None:
        self.assertGreaterEqual(len(FISH_CREATURE_NAMES), 139)
        self.assertEqual(len(SHORE_CREATURE_NAMES), 82)
        self.assertEqual(len(INSECT_CREATURE_NAMES), 96)
        self.assertEqual(FISH_CREATURE_NAMES & SHORE_CREATURE_NAMES, set())
        self.assertEqual(FISH_CREATURE_NAMES & INSECT_CREATURE_NAMES, set())
        self.assertEqual(SHORE_CREATURE_NAMES & INSECT_CREATURE_NAMES, set())

    def test_multilingual_lookup_and_rarity(self) -> None:
        crab = lookup_creature("草莓蟹")
        self.assertIsNotNone(crab)
        assert crab is not None
        self.assertEqual(crab.kind, "shore")
        self.assertEqual(crab.rarity, "purple")

        crab_en = lookup_creature("Strawberry Crab")
        self.assertEqual(crab_en, crab)

        melo = lookup_creature("椰子螺")
        self.assertIsNotNone(melo)
        assert melo is not None
        self.assertEqual(melo.kind, "shore")
        self.assertEqual(melo.rarity, "gold")

        bug_tw = lookup_creature("獨角仙")
        self.assertIsNotNone(bug_tw)
        assert bug_tw is not None
        self.assertEqual(bug_tw.name, "独角仙")
        self.assertEqual(bug_tw.kind, "insect")
        self.assertEqual(bug_tw.rarity, "purple")

        self.assertIsNone(lookup_creature("苹果"))
        self.assertIsNone(lookup_creature("碎贝壳"))
        self.assertEqual(resolve_creature_rarity("独角仙"), "purple")
        self.assertEqual(resolve_creature_rarity("椰子螺"), "gold")

    def test_truncated_shore_insect_resolution(self) -> None:
        hit = resolve_truncated_creature_name("画海扇蛤", observed_rarity="purple")
        self.assertIsNotNone(hit)
        assert hit is not None
        self.assertEqual(hit.name, "油画海扇蛤")
        self.assertEqual(hit.kind, "shore")


class ResidentHarvestWatcherTests(unittest.TestCase):
    def test_toast_dedup_stack_and_non_creature_filter(self) -> None:
        watcher = ResidentHarvestWatcher()
        crab_single = _make_toast_frame(text_variant=0, upper_row=False)
        crab_stacked = _make_toast_frame(text_variant=0, upper_row=True)
        apple_bottom = _make_toast_frame(text_variant=1, upper_row=True)
        crab_after_apple = _make_toast_frame(text_variant=2, upper_row=True)
        bug_single = _make_toast_frame(text_variant=3, upper_row=False)
        blank_img = _make_blank_frame()
        rt = _FakeOcrRuntime()

        # Frame 1: bottom toast shows "草莓蟹 x1" -> OCR #1, emit once.
        rt.set_next([_FakeHit("草莓蟹 x1", 0.96, (70, 398, 120, 26))])
        obs1 = watcher.observe_toast(rt, crab_single, 1.0)
        self.assertEqual([(o.kind, o.name) for o in obs1], [("shore", "草莓蟹")])
        self.assertEqual(len(rt.calls), 1)

        # Frame 2: identical toast persists -> ROI signature matches, OCR skipped cleanly.
        obs2 = watcher.observe_toast(rt, crab_single, 1.3)
        self.assertEqual(obs2, [])
        self.assertEqual(len(rt.calls), 1)

        # Frame 3: second identical catch stacks above -> upper row mask changes -> OCR #2, emit +1!
        rt.set_next([
            _FakeHit("草莓蟹 x1", 0.95, (70, 344, 120, 26)),
            _FakeHit("草莓蟹 x1", 0.96, (70, 398, 120, 26)),
        ])
        obs3 = watcher.observe_toast(rt, crab_stacked, 1.6)
        self.assertEqual([(o.kind, o.name) for o in obs3], [("shore", "草莓蟹")])
        self.assertEqual(len(rt.calls), 2)

        # Frame 4: picking up an apple pushes crab up -> OCR #3, apple ignored, crab not double counted.
        rt.set_next([
            _FakeHit("草莓蟹 x1", 0.95, (70, 344, 120, 26)),
            _FakeHit("苹果 x1", 0.97, (70, 398, 90, 26)),
        ])
        obs4 = watcher.observe_toast(rt, apple_bottom, 1.9)
        self.assertEqual(obs4, [])
        self.assertEqual(len(rt.calls), 3)

        # Stationary non-creature toast ("苹果 x1") must NOT repeat OCR on subsequent 0.25s ticks.
        self.assertEqual(watcher.observe_toast(rt, apple_bottom, 2.15), [])
        self.assertEqual(watcher.observe_toast(rt, apple_bottom, 2.40), [])
        self.assertEqual(len(rt.calls), 3)

        # Frame 5: another crab arrives right after apple -> bottom changed -> OCR #4, emit +1!
        rt.set_next([
            _FakeHit("苹果 x1", 0.95, (70, 344, 90, 26)),
            _FakeHit("草莓蟹 x1", 0.96, (70, 398, 120, 26)),
        ])
        obs5 = watcher.observe_toast(rt, crab_after_apple, 2.65)
        self.assertEqual([(o.kind, o.name) for o in obs5], [("shore", "草莓蟹")])
        self.assertEqual(len(rt.calls), 4)

        # Toast vanishes for >= 0.35s -> state & ROI signature reset; next bug counts cleanly.
        self.assertEqual(watcher.observe_toast(rt, blank_img, 3.0), [])
        self.assertEqual(watcher.observe_toast(rt, blank_img, 3.5), [])
        rt.set_next([_FakeHit("独角仙 x1", 0.94, (70, 398, 110, 26))])
        obs6 = watcher.observe_toast(rt, bug_single, 4.0)
        self.assertEqual([(o.kind, o.name) for o in obs6], [("insect", "独角仙")])
        self.assertEqual(len(rt.calls), 5)

    def test_dialogue_upgrades_recent_toast_without_double_counting(self) -> None:
        watcher = ResidentHarvestWatcher()
        toast_img = _make_toast_frame()
        rt = _FakeOcrRuntime()

        # 1. Toast logs "独角仙" (normal non-radiant initially).
        rt.set_next([_FakeHit("独角仙", 0.95, (70, 398, 110, 26))])
        obs = watcher.observe_toast(rt, toast_img, 10.0)
        self.assertEqual(len(obs), 1)
        self.assertFalse(obs[0].is_radiant)

        # 2. Radiant catch dialogue arrives 0.8s later -> emits `upgrade`, not `record`.
        rt.set_next([
            _FakeHit("焕发了新光彩！", 0.96, (400, 560, 200, 28)),
            _FakeHit("抓到了难得一见的独角仙的焕彩个体！", 0.95, (400, 596, 360, 28)),
        ])
        evt = watcher.observe_dialogue(rt, toast_img, 10.8, dialogue_sig="sig-1", sig_changed=True)
        self.assertIsNotNone(evt)
        assert evt is not None
        self.assertEqual(evt.mode, "upgrade")
        self.assertEqual(evt.observation.name, "独角仙")
        self.assertEqual(evt.observation.kind, "insect")
        self.assertTrue(evt.observation.is_radiant)

        # 3. Same dialogue repeated on next frame -> ignored.
        evt_dup = watcher.observe_dialogue(rt, toast_img, 11.0, dialogue_sig="sig-1", sig_changed=False)
        self.assertIsNone(evt_dup)

    def test_dialogue_fallback_and_npc_chatter_rejection(self) -> None:
        # Regular NPC chatter mentioning a creature must be rejected.
        self.assertIsNone(extract_creature_dialogue_info(["我最喜欢去海边看草莓蟹了！"]))
        self.assertIsNone(extract_creature_dialogue_info(["你可以去树林里找找独角仙。"]))

        # Genuine first-time catch dialogue succeeds even when toast was missed.
        info = extract_creature_dialogue_info(["第一次抓到了发光的萤火虫！"])
        self.assertIsNotNone(info)
        assert info is not None
        self.assertEqual(info.kind, "insect")
        self.assertEqual(info.name, "萤火虫")
        self.assertTrue(info.is_new)

        # Mid-typing incomplete radiant dialogue waits for completion.
        self.assertIsNone(extract_creature_dialogue_info(["焕发了新光彩！", "抓到了难得一见的"]))

    def test_assist_fishing_suppression_avoids_double_count(self) -> None:
        watcher = ResidentHarvestWatcher()
        fish1_img = _make_toast_frame(text_variant=0)
        fish2_img = _make_toast_frame(text_variant=1)
        rt = _FakeOcrRuntime()

        watcher.suppress_fish("蓝唐王鱼", 20.0)
        rt.set_next([_FakeHit("蓝唐王鱼 x1", 0.96, (70, 398, 120, 26))])
        self.assertEqual(watcher.observe_toast(rt, fish1_img, 20.5), [])

        # Manual fishing of another fish (not suppressed) records normally.
        rt.set_next([_FakeHit("小丑鱼 x1", 0.96, (70, 398, 120, 26))])
        obs = watcher.observe_toast(rt, fish2_img, 21.0)
        self.assertEqual([(o.kind, o.name) for o in obs], [("fish", "小丑鱼")])

    def test_coop_friend_toast_ignored_by_pixels_and_ocr_while_preserving_host_stack(self) -> None:
        from maapetit.agent.fishing_vision import is_friend_catch_toast
        from maapetit.agent.harvest_vision import extract_creature_toast_rows

        # 1. Pixel detector distinguishes friend two-line layout from self layout & upward slide animation.
        self_frame = _make_toast_frame(text_variant=0, upper_row=False)
        friend_bottom_frame = _make_friend_toast_frame(text_variant=0, bottom_friend=True, upper_row=False)
        friend_upper_frame = _make_friend_toast_frame(
            text_variant=1, upper_row=True, upper_friend=True, bottom_friend=False
        )
        self.assertFalse(is_friend_catch_toast(self_frame, center_y=411))
        self.assertTrue(is_friend_catch_toast(friend_bottom_frame, center_y=411))
        self.assertTrue(is_friend_catch_toast(friend_upper_frame, center_y=355))
        self.assertFalse(is_friend_catch_toast(friend_upper_frame, center_y=411))

        # Upward-shifted self toast (no grey sub-line) must NOT false-positive.
        shifted_self = np.full((720, 1280, 3), 180, dtype=np.uint8)
        shifted_self[388:434, 66:260] = (45, 45, 45)
        for row in range(394, 410, 2):
            shifted_self[row, 72:160] = (244, 244, 244)
        self.assertFalse(is_friend_catch_toast(shifted_self, center_y=411))

        # 2. OCR two-line sub-line inside one slot filters friend harvest even at low sub-line confidence.
        obs_ocr, raw_ocr, bot_ocr = extract_creature_toast_rows([
            _FakeHit("草莓蟹", 0.96, (70, 393, 86, 17)),
            _FakeHit("AdminFriend", 0.45, (70, 416, 95, 11)),
        ])
        self.assertEqual(obs_ocr, [])
        self.assertTrue(raw_ocr.startswith("__friend__:"))
        self.assertIsNone(bot_ocr)

        # Horizontal split (`草莓蟹` + `x1`) on the same line must still count as host harvest.
        obs_split, _, bot_split = extract_creature_toast_rows([
            _FakeHit("草莓蟹", 0.96, (70, 401, 86, 20)),
            _FakeHit("x1", 0.91, (162, 403, 24, 16)),
        ])
        self.assertEqual([(o.kind, o.name) for o in obs_split], [("shore", "草莓蟹")])
        self.assertIsNotNone(bot_split)

        # 3. Interleaved stack: Host catches 草莓蟹 -> Friend catches 草莓蟹 -> Host catches 草莓蟹 again.
        #    Must record exactly 2 host catches (0 for friend) even if OCR misses the dim friend nickname.
        watcher = ResidentHarvestWatcher()
        rt = _FakeOcrRuntime()

        # t=1.0: Host catches 草莓蟹 (single bottom slot).
        rt.set_next([_FakeHit("草莓蟹", 0.96, (70, 401, 86, 20))])
        obs1 = watcher.observe_toast(rt, self_frame, 1.0)
        self.assertEqual([(o.kind, o.name) for o in obs1], [("shore", "草莓蟹")])

        # t=1.5: Friend catches 草莓蟹 -> pushes Host's 草莓蟹 to upper slot, Friend's 草莓蟹 in bottom slot.
        #        OCR intentionally omits the friend nickname to prove pixel layout guards it.
        mixed_friend_bottom = _make_friend_toast_frame(
            text_variant=0, upper_row=True, upper_friend=False, bottom_friend=True
        )
        rt.set_next([
            _FakeHit("草莓蟹", 0.95, (70, 345, 86, 20)),
            _FakeHit("草莓蟹", 0.96, (70, 393, 86, 17)),
        ])
        obs2 = watcher.observe_toast(rt, mixed_friend_bottom, 1.5)
        self.assertEqual(obs2, [])

        # t=2.2: Host catches 草莓蟹 again -> Friend's 草莓蟹 moves to upper slot, Host's new 草莓蟹 in bottom slot.
        rt.set_next([
            _FakeHit("草莓蟹", 0.95, (70, 337, 86, 17)),
            _FakeHit("草莓蟹", 0.96, (70, 401, 86, 20)),
        ])
        obs3 = watcher.observe_toast(rt, friend_upper_frame, 2.2)
        self.assertEqual([(o.kind, o.name) for o in obs3], [("shore", "草莓蟹")])


class HarvestLedgerTests(unittest.TestCase):
    def test_assist_fishing_catch_flushes_after_reel_is_counted_in_memory(self) -> None:
        from unittest.mock import patch

        from maapetit.agent.fishing_stats import FishingSessionTracker, stats_path
        from maapetit.agent.resident_harvest import ResidentHarvestCoordinator

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            coord = ResidentHarvestCoordinator(harvest_stats_on=False, root=root)
            tracker = FishingSessionTracker("assist", root=root)
            coord.fishing_tracker = tracker
            coord.session_reels = 1
            tracker.record_catch("蓝唐王鱼", casts=1)

            with patch.object(tracker, "flush", wraps=tracker.flush) as flush:
                coord.record_assist_fishing_reel(used_background=False)
                flush.assert_not_called()
                coord.record_assist_fishing_catch(
                    _FakeOcrRuntime(),
                    probe_frame=None,
                    caught_name="金鱼",
                    rarity=None,
                    is_radiant=False,
                    is_new=False,
                    red_events=0,
                    used_background=False,
                    now=1.0,
                )
                flush.assert_called_once_with(force=True)

            doc = json.loads(stats_path(root).read_text(encoding="utf-8"))
            session = doc["days"][tracker.day_key]["sessions"][0]
            self.assertEqual(session["casts"], 2)
            self.assertEqual(session["catches"], 2)

    def test_assist_fishing_progress_is_flushed_without_another_catch(self) -> None:
        from maapetit.agent.fishing_stats import FishingSessionTracker, stats_path
        from maapetit.agent.resident_harvest import ResidentHarvestCoordinator

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            coord = ResidentHarvestCoordinator(harvest_stats_on=False, root=root)
            tracker = FishingSessionTracker("assist", root=root)
            coord.fishing_tracker = tracker
            coord.session_reels = 1
            tracker.record_catch("蓝唐王鱼", casts=1)

            coord.record_assist_fishing_reel(used_background=True)
            doc = json.loads(stats_path(root).read_text(encoding="utf-8"))
            session = doc["days"][tracker.day_key]["sessions"][0]
            self.assertEqual(session["casts"], 1)

            coord.record_assist_fishing_uncaught_reel(
                _FakeOcrRuntime(),
                probe_frame=None,
                used_background=True,
                timed_out=True,
            )
            doc = json.loads(stats_path(root).read_text(encoding="utf-8"))
            session = doc["days"][tracker.day_key]["sessions"][0]
            self.assertEqual(session["casts"], 2)
            self.assertEqual(session["timeouts"], 1)

    def test_uncaught_reel_rolls_over_account_and_day_with_current_cast(self) -> None:
        from unittest.mock import patch

        from maapetit.agent.fishing_stats import FishingSessionTracker, stats_path
        from maapetit.agent.resident_harvest import ResidentHarvestCoordinator

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old_key = "CN:100000001"
            new_key = "CN:200000002"
            coord = ResidentHarvestCoordinator(harvest_stats_on=False, root=root)
            tracker = FishingSessionTracker("assist", root=root, account_key=old_key)
            coord.fishing_tracker = tracker
            coord.last_known_account_key = old_key
            coord.session_reels = 1
            tracker.record_catch("蓝唐王鱼", casts=1)

            coord.record_assist_fishing_reel(used_background=False)
            with (
                patch("maapetit.agent.resident_harvest.server_day_key", return_value="2099-01-02"),
                patch.object(coord, "resolve_account_key", return_value=new_key),
            ):
                coord.record_assist_fishing_uncaught_reel(
                    _FakeOcrRuntime(),
                    probe_frame=_make_blank_frame(),
                    used_background=False,
                    timed_out=True,
                )

            old_doc = json.loads(stats_path(root, old_key).read_text(encoding="utf-8"))
            old_sessions = old_doc["days"][tracker.day_key]["sessions"]
            self.assertEqual(len(old_sessions), 1)
            self.assertEqual(old_sessions[0]["casts"], 1)

            current_tracker = coord.fishing_tracker
            self.assertIsNotNone(current_tracker)
            assert current_tracker is not None
            new_doc = json.loads(stats_path(root, new_key).read_text(encoding="utf-8"))
            new_sessions = new_doc["days"][current_tracker.day_key]["sessions"]
            self.assertEqual(len(new_sessions), 1)
            self.assertEqual(new_sessions[0]["casts"], 1)
            self.assertEqual(new_sessions[0]["timeouts"], 1)

    def test_tracker_records_upgrades_migrates_and_reconciles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tz = timezone(timedelta(hours=8))
            t0 = datetime(2026, 12, 13, 12, 0, 0, tzinfo=tz)
            mono = [100.0]

            # Legacy default.json catch before UID is known.
            legacy_tracker = HarvestSessionTracker(
                "shore",
                root=root,
                min_flush_interval_s=0.0,
                clock=lambda: mono[0],
                now_dt=lambda: t0,
                account_key="default",
            )
            legacy_tracker.record_catch("椰子螺")
            mono[0] += 10.0
            legacy_tracker.upgrade_recent_catch("椰子螺", is_radiant=True, is_new=True)
            legacy_tracker.finish(status="completed")

            self.assertTrue(harvest_stats_path(root, "default").is_file())

            # Next session binds UID -> migrates default.json into CN:100000001.json.
            insect_tracker = HarvestSessionTracker(
                "insect",
                root=root,
                min_flush_interval_s=0.0,
                clock=lambda: mono[0],
                now_dt=lambda: t0 + timedelta(minutes=5),
                account_key="default",
            )
            self.assertTrue(insect_tracker.bind_account_key("CN:100000001"))
            insect_tracker.record_catch("独角仙")
            insect_tracker.finish(status="completed")

            self.assertFalse(harvest_stats_path(root, "default").is_file())
            cn_path = harvest_stats_path(root, "CN:100000001")
            self.assertTrue(cn_path.is_file())
            doc = json.loads(cn_path.read_text(encoding="utf-8"))

            shore = doc["kinds"]["shore"]
            self.assertEqual(shore["totals"]["total_catches"], 1)
            self.assertEqual(shore["totals"]["total_gold_rarity_catches"], 1)
            self.assertEqual(shore["totals"]["total_radiant_catches"], 1)
            self.assertEqual(shore["totals"]["total_new_catches"], 1)
            self.assertEqual(shore["totals"]["species"]["椰子螺"]["radiant_count"], 1)

            insect = doc["kinds"]["insect"]
            self.assertEqual(insect["totals"]["total_catches"], 1)
            self.assertEqual(insect["totals"]["total_purple_catches"], 1)

            # Stale running session gets marked interrupted when a new session upserts.
            upsert_harvest_session(
                kind="insect",
                session_id="insect-stale",
                started_at=(t0 + timedelta(minutes=10)).isoformat(timespec="seconds"),
                day_key="2026-12-13",
                catches=1,
                species={"步甲虫": 1},
                status="running",
                root=root,
                account_key="CN:100000001",
            )
            upsert_harvest_session(
                kind="insect",
                session_id="insect-fresh",
                started_at=(t0 + timedelta(minutes=20)).isoformat(timespec="seconds"),
                day_key="2026-12-13",
                catches=1,
                species={"萤火虫": 1},
                status="completed",
                root=root,
                account_key="CN:100000001",
            )
            reloaded = json.loads(cn_path.read_text(encoding="utf-8"))
            statuses = {
                s["session_id"]: s["status"]
                for s in reloaded["kinds"]["insect"]["days"]["2026-12-13"]["sessions"]
            }
            self.assertEqual(statuses["insect-stale"], "interrupted")
            self.assertEqual(statuses["insect-fresh"], "completed")

    def test_assist_harvest_stats_option_wired(self) -> None:
        from maapetit.agent.daily.exploration import Exploration
        from maapetit.agent.scheduling import PeriodicSchedule

        exp_opts = json.loads((ROOT / "tasks" / "Exploration.json").read_text(encoding="utf-8"))
        exp_pipe = json.loads((ROOT / "resource" / "pipeline" / "exploration.json").read_text(encoding="utf-8"))
        self.assertIn("AssistHarvestStats", exp_opts["option"])
        self.assertEqual(exp_opts["option"]["AssistHarvestStats"]["default_case"], "Yes")
        self.assertIn("MaaPetit_Assist_HarvestStats", exp_pipe)
        self.assertEqual(exp_pipe["MaaPetit_Assist_HarvestStats"]["custom_action_param"], {"value": True})

        sched = PeriodicSchedule(
            {"harvest_stats": Exploration.HARVEST_STATS_INTERVAL},
            {"harvest_stats": Exploration.HARVEST_STATS_COOLDOWN},
            now=0.0,
        )
        self.assertIn("harvest_stats", sched.due(0.0))

    def test_try_detect_account_and_coordinator_use_uid_resolver(self) -> None:
        from maapetit.agent.resident_harvest import ResidentHarvestCoordinator

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Seed a known 9-digit harvest ledger on disk.
            known_path = harvest_stats_path(root, "CN:100000001")
            known_path.parent.mkdir(parents=True, exist_ok=True)
            known_path.write_text("{}", encoding="utf-8")

            # HarvestSessionTracker.try_detect_account repairs truncated prefix via ResidentAccountResolver.
            rt_known = _FakeOcrRuntime([[_FakeHit("UID: 100000", 0.99, (1120, 697, 110, 18))]])
            tracker = HarvestSessionTracker("shore", root=root, min_flush_interval_s=0.0)
            self.assertEqual(tracker.try_detect_account(rt_known, frame=_make_blank_frame()), "CN:100000001")

            # On an empty directory, a single truncated <9-digit read is suppressed (stays default).
            empty_root = root / "empty"
            empty_root.mkdir()
            rt_short = _FakeOcrRuntime([[_FakeHit("UID: 999888", 0.99, (1120, 697, 110, 18))]])
            fresh_tracker = HarvestSessionTracker("insect", root=empty_root, min_flush_interval_s=0.0)
            self.assertEqual(fresh_tracker.try_detect_account(rt_short, frame=_make_blank_frame()), "default")

            # ResidentHarvestCoordinator uses the shared ResidentAccountResolver during passive toast capture.
            coord = ResidentHarvestCoordinator(harvest_stats_on=True, root=root)
            toast_img = _make_toast_frame(text_variant=0)
            rt_coord = _FakeOcrRuntime([
                [_FakeHit("草莓蟹 x1", 0.96, (70, 398, 120, 26))],  # toast OCR
                [_FakeHit("UID: 100000", 0.99, (1120, 697, 110, 18))],  # truncated UID OCR
            ])
            self.assertTrue(coord.observe_toast(rt_coord, toast_img, 1.0))
            self.assertEqual(coord.shore_catches, 1)
            self.assertIsNotNone(coord.shore_tracker)
            assert coord.shore_tracker is not None
            self.assertEqual(coord.shore_tracker.account_key, "CN:100000001")
            coord.finish_all()

    def test_multi_account_disabled_forces_default_in_harvest_and_coordinator(self) -> None:
        from maapetit.agent.fishing_stats import stats_path as fishing_stats_path
        from maapetit.agent.resident_harvest import ResidentHarvestCoordinator

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cfg_path = root / "config" / "mxu-MaaPetit.json"
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            cfg_path.write_text(json.dumps({"settings": {"multiAccountStats": False}}), encoding="utf-8")

            rt = _FakeOcrRuntime([[_FakeHit("UID: 100000001", 0.99, (1120, 697, 130, 18))]])
            tracker = HarvestSessionTracker(
                "shore",
                root=root,
                min_flush_interval_s=0.0,
                account_key="CN:100000001",
            )
            self.assertEqual(tracker.account_key, "default")
            self.assertFalse(tracker.bind_account_key("CN:100000001"))
            self.assertEqual(tracker.try_detect_account(rt, frame=_make_blank_frame()), "default")
            self.assertEqual(rt.calls, [])

            # Coordinator skips UID OCR when disabled and writes both fishing & harvest into default.json.
            coord = ResidentHarvestCoordinator(harvest_stats_on=True, root=root)
            toast_img = _make_toast_frame(text_variant=0)
            rt_coord = _FakeOcrRuntime([
                [_FakeHit("草莓蟹 x1", 0.96, (70, 398, 120, 26))],  # toast OCR only; UID OCR must NOT fire
            ])
            self.assertTrue(coord.observe_toast(rt_coord, toast_img, 1.0))
            self.assertEqual(len(rt_coord.calls), 1)
            assert coord.shore_tracker is not None
            self.assertEqual(coord.shore_tracker.account_key, "default")

            rt_fish = _FakeOcrRuntime([[_FakeHit("UID: 100000001", 0.99, (1120, 697, 130, 18))]])
            coord.record_assist_fishing_reel(used_background=False)
            coord.record_assist_fishing_catch(
                rt_fish,
                probe_frame=_make_blank_frame(),
                caught_name="沙丁鱼",
                rarity="normal",
                is_radiant=False,
                is_new=False,
                red_events=0,
                used_background=False,
                now=2.0,
            )
            self.assertEqual(rt_fish.calls, [])
            assert coord.fishing_tracker is not None
            self.assertEqual(coord.fishing_tracker.account_key, "default")
            coord.finish_all()

            self.assertTrue(harvest_stats_path(root, "default").is_file())
            self.assertTrue(fishing_stats_path(root, "default").is_file())
            self.assertFalse(harvest_stats_path(root, "CN:100000001").exists())
            self.assertFalse(fishing_stats_path(root, "CN:100000001").exists())

            # Runtime toggle from True -> False splits active CN:* trackers cleanly into default.json.
            cfg_path.write_text(json.dumps({"settings": {"multiAccountStats": True}}), encoding="utf-8")
            coord_switch = ResidentHarvestCoordinator(harvest_stats_on=True, root=root)
            rt_on = _FakeOcrRuntime([[_FakeHit("UID: 100000001", 0.99, (1120, 697, 130, 18))]])
            coord_switch.record_assist_fishing_reel(used_background=False)
            coord_switch.record_assist_fishing_catch(
                rt_on,
                probe_frame=_make_blank_frame(),
                caught_name="沙丁鱼",
                rarity="normal",
                is_radiant=False,
                is_new=False,
                red_events=0,
                used_background=False,
                now=10.0,
            )
            assert coord_switch.fishing_tracker is not None
            self.assertEqual(coord_switch.fishing_tracker.account_key, "CN:100000001")

            cfg_path.write_text(json.dumps({"settings": {"multiAccountStats": False}}), encoding="utf-8")
            rt_off = _FakeOcrRuntime([[_FakeHit("UID: 100000001", 0.99, (1120, 697, 130, 18))]])
            coord_switch.record_assist_fishing_reel(used_background=False)
            coord_switch.record_assist_fishing_catch(
                rt_off,
                probe_frame=_make_blank_frame(),
                caught_name="红衫鱼",
                rarity="normal",
                is_radiant=False,
                is_new=False,
                red_events=0,
                used_background=False,
                now=15.0,
            )
            self.assertEqual(rt_off.calls, [])
            assert coord_switch.fishing_tracker is not None
            self.assertEqual(coord_switch.fishing_tracker.account_key, "default")
            self.assertIsNone(coord_switch.account_resolver.confirmed_key)

            # Re-enabling without a fresh frame must not leak the pre-disable cached UID.
            cfg_path.write_text(json.dumps({"settings": {"multiAccountStats": True}}), encoding="utf-8")
            self.assertIsNone(coord_switch.resolve_account_key(rt_off, None))
            coord_switch.finish_all()

            cn_doc = json.loads(fishing_stats_path(root, "CN:100000001").read_text(encoding="utf-8"))
            cn_sessions = [
                sess
                for day in cn_doc["days"].values()
                for sess in day.get("sessions", [])
            ]
            self.assertTrue(any(s.get("stop_reason") == "关闭多账号统计" for s in cn_sessions))


if __name__ == "__main__":
    unittest.main()
