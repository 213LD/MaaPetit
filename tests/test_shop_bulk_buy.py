"""Offline unit tests for grocery shop bulk purchase (`agent/action/shop_bulk_buy.py`)."""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np

from maapetit.agent.network_recovery import NetworkRecovered
from maapetit.agent.action import shop_bulk_buy as shop_bulk_buy_mod
from maapetit.agent.action.shop_bulk_buy import (
    ITEM_CN_NAME,
    ITEM_ORDER,
    ShopBulkBuyAction,
    ShopBulkBuyVision,
    _parse_shop_params,
    run_shop_bulk_buy,
)
from maapetit.agent.cooking_vision import CookingVision
from maapetit.agent.daily.runtime import OCRHit

ROOT = Path(__file__).resolve().parents[1]


def _paste_bgra(canvas: np.ndarray, bgra: np.ndarray, cx: int, cy: int) -> None:
    h, w = bgra.shape[:2]
    x0 = cx - w // 2
    y0 = cy - h // 2
    alpha = bgra[:, :, 3:4].astype(np.float32) / 255.0
    fg = bgra[:, :, :3].astype(np.float32)
    dst = canvas[y0 : y0 + h, x0 : x0 + w].astype(np.float32)
    canvas[y0 : y0 + h, x0 : x0 + w] = np.clip(fg * alpha + dst * (1.0 - alpha), 0, 255).astype(np.uint8)


def _draw_shop_card(
    canvas: np.ndarray,
    fx: int,
    fy: int,
    *,
    fw: int = 150,
    fh: int = 46,
    bgra: np.ndarray | None = None,
    sold_out: bool = False,
) -> tuple[int, int]:
    """Draw a synthetic 720p grocery card with dark price footer."""
    card_top = fy - int(round(0.92 * fw))
    card_bg = (183, 202, 203)
    cv2.rectangle(canvas, (fx, card_top), (fx + fw, fy + fh), (218, 226, 226), -1)
    cv2.rectangle(canvas, (fx + 4, card_top + 4), (fx + fw - 4, fy), card_bg, -1)
    cv2.rectangle(canvas, (fx, fy), (fx + fw, fy + fh), (64, 67, 68), -1)
    icx = fx + fw // 2
    icy = fy - int(round(0.54 * fw))
    if bgra is not None:
        _paste_bgra(canvas, bgra, icx, icy)
    else:
        cv2.circle(canvas, (icx, icy), 26, (105, 160, 120), -1)
    if sold_out:
        patch = canvas[card_top + 4 : fy, fx + 4 : fx + fw - 4].astype(np.float32) * 0.72
        canvas[card_top + 4 : fy, fx + 4 : fx + fw - 4] = patch.astype(np.uint8)
    return (icx, (card_top + fy) // 2)


def _build_shop_grid(
    templates: dict[str, np.ndarray],
    *,
    sold_out_items: set[str] | None = None,
    underline_tab_box: tuple[int, int, int, int] | None = (450, 50, 110, 32),
) -> np.ndarray:
    sold_out_items = sold_out_items or set()
    canvas = np.full((720, 1280, 3), (110, 128, 145), dtype=np.uint8)
    if underline_tab_box is not None:
        tx, ty, tw, th = underline_tab_box
        cv2.rectangle(canvas, (tx - 6, ty + th + 6), (tx + tw + 6, ty + th + 14), (210, 244, 250), -1)
    cols = (220, 386, 552, 718)
    rows = (290, 480)
    layout = {
        (0, 2): "meat",
        (0, 3): "egg",
        (1, 0): "milk",
    }
    for r_idx, fy in enumerate(rows):
        for c_idx, fx in enumerate(cols):
            key = layout.get((r_idx, c_idx))
            bgra = templates[key] if key else None
            _draw_shop_card(canvas, fx, fy, bgra=bgra, sold_out=(key in sold_out_items))
    return canvas


def _build_purchase_modal(
    item_bgra: np.ndarray | None,
    *,
    at_max: bool,
    show_header: bool = True,
    show_preview: bool = True,
    currency: str = "coin",
    single_button: bool = False,
    bright_occlude_plus: bool = False,
    partial_track_grey_plus: bool = False,
) -> np.ndarray:
    canvas = np.full((720, 1280, 3), (125, 130, 118), dtype=np.uint8)
    x0, y0, mw, mh = 290, 150, 700, 415
    if show_header:
        cv2.rectangle(canvas, (x0, y0 - 40), (x0 + mw, y0), (66, 65, 60), -1)
    cv2.rectangle(canvas, (x0, y0), (x0 + mw, y0 + mh), (218, 235, 238), -1)

    # Preview circle
    if show_preview:
        preview_cx = x0 + int(round(0.20 * mw))
        preview_cy = y0 + int(round(0.45 * mh))
        cv2.circle(canvas, (preview_cx, preview_cy), 62, (175, 160, 122), -1)
        if item_bgra is not None:
            _paste_bgra(canvas, item_bgra, preview_cx, preview_cy)

    # Quantity slider bar
    bar_x0 = x0 + int(round(0.558 * mw))
    bar_x1 = x0 + int(round(0.832 * mw))
    bar_y = y0 + int(round(0.552 * mh))
    cv2.rectangle(canvas, (bar_x0, bar_y - 11), (bar_x1, bar_y + 11), (55, 58, 60), -1)
    fill_x1 = bar_x1 if at_max else bar_x0 + 26
    cv2.rectangle(canvas, (bar_x0, bar_y - 11), (fill_x1, bar_y + 11), (95, 208, 240), -1)

    # [+] button
    plus_cx = x0 + int(round(0.880 * mw))
    if bright_occlude_plus:
        plus_color = (235, 235, 235)
    elif at_max or partial_track_grey_plus:
        plus_color = (140, 140, 140)
    else:
        plus_color = (55, 58, 60)
    cv2.circle(canvas, (plus_cx, bar_y), 16, plus_color, -1)

    # Total cost currency indicator
    coin_cx = x0 + int(round(0.79 * mw))
    coin_cy = y0 + int(round(0.71 * mh))
    if currency == "coin":
        cv2.circle(canvas, (coin_cx, coin_cy), 15, (85, 195, 235), -1)
    elif currency == "gem":
        cv2.circle(canvas, (coin_cx, coin_cy), 15, (215, 150, 110), -1)

    # Cancel and Buy buttons (or single centered alert button)
    if single_button:
        bx = x0 + int(round(0.50 * mw))
        by = y0 + int(round(0.902 * mh))
        cv2.rectangle(canvas, (bx - 120, by - 26), (bx + 120, by + 26), (48, 52, 56), -1)
    else:
        for rel_x in (0.313, 0.696):
            bx = x0 + int(round(rel_x * mw))
            by = y0 + int(round(0.902 * mh))
            cv2.rectangle(canvas, (bx - 110, by - 26), (bx + 110, by + 26), (48, 52, 56), -1)
    return canvas


def _build_reward_overlay(title_bgr: np.ndarray, cont_bgr: np.ndarray) -> np.ndarray:
    canvas = np.full((720, 1280, 3), 26, dtype=np.uint8)
    th, tw = title_bgr.shape[:2]
    ch, cw = cont_bgr.shape[:2]
    canvas[145 : 145 + th, 600 : 600 + tw] = title_bgr
    canvas[640 : 640 + ch, 589 : 589 + cw] = cont_bgr
    return canvas


def _modal_ocr_hits(
    item_label: str,
    *,
    header: str = "购买物品",
    buy_label: str = "购买",
    extra_hits: list[OCRHit] | None = None,
) -> list[OCRHit]:
    hits = [
        OCRHit(header, (585, 120, 110, 26)),
        OCRHit(item_label, (558, 175, 90, 28)),
        OCRHit("10", (558, 212, 34, 22)),
        OCRHit("取消", (475, 510, 70, 26)),
        OCRHit(buy_label, (742, 510, 70, 26)),
    ]
    if extra_hits:
        hits.extend(extra_hits)
    return hits


class _ModalOCRStub:
    def __init__(self, hits: list[OCRHit]) -> None:
        self._hits = hits

    def ocr(self, *, roi=(0, 0, 1280, 720), frame=None) -> list[OCRHit]:
        del frame
        rx, ry, rw, rh = roi
        return [
            h
            for h in self._hits
            if rx <= h.center[0] <= rx + rw and ry <= h.center[1] <= ry + rh
        ]

    def find_text(self, patterns, *, roi=(0, 0, 1280, 720), frame=None, exact=False, ignore_case=False):
        del frame
        pats = [patterns] if isinstance(patterns, str) else list(patterns)
        for p in pats:
            p_cmp = p.casefold() if ignore_case else p
            for h in self.ocr(roi=roi):
                t_cmp = h.text.casefold() if ignore_case else h.text
                if (t_cmp == p_cmp) if exact else (p_cmp in t_cmp):
                    return h
        return None


class TestShopBulkBuy(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.vision = ShopBulkBuyVision()
        cls.cooking_vision = CookingVision()
        tpl_dir = ROOT / "resource" / "image" / "exploration"
        cls.item_templates = {
            k: cv2.imdecode(np.fromfile(str(tpl_dir / f"shop_{k}_icon.png"), np.uint8), cv2.IMREAD_UNCHANGED)
            for k in ITEM_ORDER
        }
        cooking_dir = ROOT / "resource" / "image" / "cooking"
        cls.title_bgr = cv2.imdecode(np.fromfile(str(cooking_dir / "cook_reward_title.png"), np.uint8), cv2.IMREAD_COLOR)
        cls.cont_bgr = cv2.imdecode(np.fromfile(str(cooking_dir / "cook_reward_continue.png"), np.uint8), cv2.IMREAD_COLOR)

    def test_templates_loaded_and_bgra(self) -> None:
        self.assertTrue(self.vision.ready)
        for key, tpl in self.item_templates.items():
            self.assertEqual(tpl.shape, (74, 74, 4), f"Unexpected template shape for {key}")

    def test_find_item_card_distinguishes_meat_egg_milk_and_sold_out(self) -> None:
        grid = _build_shop_grid(self.item_templates)
        for key in ITEM_ORDER:
            hit = self.vision.find_item_card(grid, key)
            self.assertIsNotNone(hit, f"Expected card hit for {key}")
            assert hit is not None
            self.assertFalse(hit.sold_out)
            self.assertGreaterEqual(hit.score, 0.90)

        empty_grid = _build_shop_grid(self.item_templates)
        empty_grid[:, 530:] = 90
        empty_grid[330:, :] = 90
        for key in ITEM_ORDER:
            self.assertIsNone(self.vision.find_item_card(empty_grid, key))

        sold_grid = _build_shop_grid(self.item_templates, sold_out_items={"milk"})
        milk_hit = self.vision.find_item_card(sold_grid, "milk")
        self.assertIsNotNone(milk_hit)
        assert milk_hit is not None
        self.assertTrue(milk_hit.sold_out)

    def test_purchase_modal_structural_currency_header_and_slider_fail_closed(self) -> None:
        m_min = _build_purchase_modal(self.item_templates["meat"], at_max=False)
        m_max = _build_purchase_modal(self.item_templates["meat"], at_max=True)

        modal_min = self.vision.detect_purchase_modal(m_min)
        modal_max = self.vision.detect_purchase_modal(m_max)
        self.assertIsNotNone(modal_min)
        self.assertIsNotNone(modal_max)
        assert modal_min is not None and modal_max is not None

        self.assertFalse(self.vision.is_slider_at_max(m_min, modal_min))
        self.assertTrue(self.vision.is_slider_at_max(m_max, modal_max))

        # Fail-closed slider: occluded [+] at min slider OR partial track with grey [+] both return False
        m_occ = _build_purchase_modal(self.item_templates["meat"], at_max=False, bright_occlude_plus=True)
        m_part = _build_purchase_modal(self.item_templates["meat"], at_max=False, partial_track_grey_plus=True)
        self.assertFalse(self.vision.is_slider_at_max(m_occ, modal_min))
        self.assertFalse(self.vision.is_slider_at_max(m_part, modal_min))

        # Structural rejections: missing header bar, missing teal plate, non-coin gem currency, single button
        self.assertIsNone(self.vision.detect_purchase_modal(_build_purchase_modal(self.item_templates["meat"], at_max=False, show_header=False)))
        self.assertIsNone(self.vision.detect_purchase_modal(_build_purchase_modal(self.item_templates["meat"], at_max=False, show_preview=False)))
        self.assertIsNone(self.vision.detect_purchase_modal(_build_purchase_modal(self.item_templates["meat"], at_max=False, currency="gem")))

        m_single = _build_purchase_modal(self.item_templates["meat"], at_max=False, single_button=True)
        self.assertIsNone(self.vision.detect_purchase_modal(m_single))
        self.assertEqual(self.vision.detect_unexpected_dialog_cancel(m_single), (-1, -1))
        m_gem_2btn = _build_purchase_modal(self.item_templates["meat"], at_max=False, currency="gem")
        cancel_pt = self.vision.detect_unexpected_dialog_cancel(m_gem_2btn)
        self.assertIsNotNone(cancel_pt)
        assert cancel_pt is not None
        self.assertGreater(cancel_pt[0], 0)

        reward = _build_reward_overlay(self.title_bgr, self.cont_bgr)
        self.assertTrue(self.vision.is_reward_overlay(reward, cooking_vision=self.cooking_vision))
        self.assertFalse(self.vision.is_reward_overlay(m_min, cooking_vision=self.cooking_vision))

    def test_purchase_modal_accepts_narrow_gap_but_rejects_joined_buttons(self) -> None:
        frame = _build_purchase_modal(self.item_templates["meat"], at_max=False)
        # The observed 594 px panel had only 14 px between the two buttons.
        # Scale that layout to the 700 px synthetic panel.
        cx, cy = 640, 524
        dark = (48, 52, 56)
        cream = (218, 235, 238)
        frame[cy - 26:cy + 27, cx - 40:cx + 40] = dark
        frame[cy - 26:cy + 27, cx - 8:cx + 8] = cream
        self.assertIsNotNone(self.vision.detect_purchase_modal(frame))

        # A wide continuous button or a small text highlight is not a separator.
        frame[cy - 26:cy + 27, cx - 8:cx + 8] = dark
        self.assertIsNone(self.vision.detect_purchase_modal(frame))
        frame[cy - 5:cy + 5, cx - 8:cx + 8] = cream
        self.assertIsNone(self.vision.detect_purchase_modal(frame))
        self.assertEqual(self.vision.detect_unexpected_dialog_cancel(frame), (-1, -1))

    def test_validate_modal_rejects_substring_traps_forbidden_terms_and_visual_mismatch(self) -> None:
        m_meat = _build_purchase_modal(self.item_templates["meat"], at_max=False)
        modal = self.vision.detect_purchase_modal(m_meat)
        self.assertIsNotNone(modal)
        assert modal is not None

        # Valid visual + valid OCR passes
        ok, reason = self.vision.validate_modal_for_item(
            m_meat, modal, "meat", runtime=_ModalOCRStub(_modal_ocr_hits("肉"))
        )
        self.assertTrue(ok, reason)

        # The stock icon can be read as '$'. Only the title uses the narrower
        # region; forbidden text must still be checked across the whole dialog.
        stock_row = (580, 218, 50, 20)
        for text, expected in (("$10", (True, "")), ("前往兑换", (False, "forbidden_modal_keyword"))):
            with self.subTest(stock=text):
                hits = _modal_ocr_hits("肉")
                hits[2] = OCRHit(text, stock_row)
                result = self.vision.validate_modal_for_item(m_meat, modal, "meat", runtime=_ModalOCRStub(hits))
                self.assertEqual(result, expected)

        # Visual icon mismatch must NEVER fall back to matching OCR text
        self.assertEqual(
            self.vision.validate_modal_for_item(
                m_meat, modal, "egg", runtime=_ModalOCRStub(_modal_ocr_hits("蛋"))
            ),
            (False, "preview_mismatch"),
        )

        # Substring traps must be rejected strictly
        for trap, target_key in (("多肉", "meat"), ("蛋糕", "egg"), ("奶油", "milk")):
            m_item = _build_purchase_modal(self.item_templates[target_key], at_max=False)
            md_item = self.vision.detect_purchase_modal(m_item)
            assert md_item is not None
            self.assertEqual(
                self.vision.validate_modal_for_item(
                    m_item, md_item, target_key, runtime=_ModalOCRStub(_modal_ocr_hits(trap))
                ),
                (False, "item_name_mismatch"),
            )

        # Wrong modal header, forbidden keyword, wrong Buy label, and empty OCR must all reject
        self.assertEqual(
            self.vision.validate_modal_for_item(
                m_meat, modal, "meat", runtime=_ModalOCRStub(_modal_ocr_hits("肉", header="货币兑换"))
            ),
            (False, "forbidden_modal_keyword"),
        )
        self.assertEqual(
            self.vision.validate_modal_for_item(
                m_meat, modal, "meat", runtime=_ModalOCRStub(_modal_ocr_hits("肉", header="确认提示"))
            ),
            (False, "modal_header_mismatch"),
        )
        self.assertEqual(
            self.vision.validate_modal_for_item(
                m_meat,
                modal,
                "meat",
                runtime=_ModalOCRStub(
                    _modal_ocr_hits("肉", extra_hits=[OCRHit("金币不足，是否前往兑换", (640, 380, 220, 26))])
                ),
            ),
            (False, "forbidden_modal_keyword"),
        )
        self.assertEqual(
            self.vision.validate_modal_for_item(
                m_meat, modal, "meat", runtime=_ModalOCRStub(_modal_ocr_hits("肉", buy_label="充值"))
            ),
            (False, "forbidden_modal_keyword"),
        )
        self.assertEqual(
            self.vision.validate_modal_for_item(
                m_meat, modal, "meat", runtime=_ModalOCRStub(_modal_ocr_hits("肉", buy_label="继续"))
            ),
            (False, "buy_button_mismatch"),
        )
        self.assertEqual(
            self.vision.validate_modal_for_item(m_meat, modal, "meat", runtime=_ModalOCRStub([])),
            (False, "modal_ocr_empty"),
        )

    def test_parse_shop_params(self) -> None:
        self.assertEqual(
            _parse_shop_params(
                {
                    "from_ui": True,
                    "items": {"meat": False, "egg": True, "milk": False},
                    "use_custom_loops": True,
                    "custom_loops": "20",
                }
            ),
            (["egg"], 20),
        )
        self.assertEqual(
            _parse_shop_params(
                {
                    "from_ui": True,
                    "items": {"meat": True, "egg": True, "milk": True},
                    "loops": 10,
                    "use_custom_loops": False,
                }
            ),
            (["meat", "egg", "milk"], 10),
        )
        self.assertEqual(
            _parse_shop_params({"from_ui": True, "items": {"meat": False, "egg": False, "milk": False}}),
            ([], 10),
        )

    def _make_runtime(self, grid_normal, reward, modals, **opts):
        item_templates = self.item_templates

        class _FakeRuntime:
            def __init__(self) -> None:
                self.stopped = False
                self.state = "grid"
                self.modal_item = "meat"
                self.current_round = 0
                self.scrolled_down = False
                self.tab_mode = opts.get("tab_mode", "grocery_active")
                self.override_item = opts.get("override_item")
                self.override_on_round: dict[int, str] = dict(opts.get("override_on_round", {}))
                self.slow_modal_polls: int = int(opts.get("slow_modal_polls", 0))
                self.vanish_without_reward: bool = bool(opts.get("vanish_without_reward", False))
                self.stuck_modal_insufficient: bool = bool(opts.get("stuck_modal_insufficient", False))
                self.slider_never_max: bool = bool(opts.get("slider_never_max", False))
                self.require_scroll_top_for_egg: bool = bool(opts.get("require_scroll_top_for_egg", False))
                self.buy_clicks = 0
                self.cancel_clicks = 0
                self.dismiss_clicks = 0
                self.swipes = 0
                self.scroll_dys: list[int] = []
                self.logs: list[str] = []
                self._grid_cache: dict[tuple[str, bool], np.ndarray] = {}

            def _current_grid(self) -> np.ndarray:
                cache_key = (self.tab_mode, self.scrolled_down)
                cached = self._grid_cache.get(cache_key)
                if cached is not None:
                    return cached
                if self.tab_mode == "switchable_garden_first":
                    g = _build_shop_grid(item_templates, underline_tab_box=(700, 50, 110, 32))
                elif self.require_scroll_top_for_egg:
                    g = grid_normal.copy()
                    if self.scrolled_down:
                        # Top row scrolled out: milk (bottom) and meat (copied into bottom slot) visible, egg hidden!
                        g[140:335, :] = (110, 128, 145)
                        # Place meat in bottom col 2 while scrolled down
                        g[340:530, 535:705] = grid_normal[145:335, 535:705]
                    else:
                        # At top: meat & egg visible, meat only below fold (hide meat on top row so meat requires scroll down)
                        g[140:335, 540:710] = (110, 128, 145)
                else:
                    g = grid_normal
                self._grid_cache[cache_key] = g
                return g

            def _visible_card_centers(self) -> dict[str, tuple[int, int]]:
                if self.require_scroll_top_for_egg:
                    if self.scrolled_down:
                        return {"meat": (627, 416), "milk": (295, 411)}
                    return {"egg": (793, 221), "milk": (295, 411)}
                return {"meat": (627, 221), "egg": (793, 221), "milk": (295, 411)}

            def capture(self) -> np.ndarray:
                if self.state == "grid":
                    return self._current_grid()
                if self.state == "modal_min":
                    return modals[(self.modal_item, False)]
                if self.state == "modal_max":
                    return modals[(self.modal_item, True)]
                if self.state == "settling_modal":
                    self.slow_modal_polls -= 1
                    if self.slow_modal_polls <= 0:
                        if self.vanish_without_reward:
                            self.state = "grid"
                            return self._current_grid()
                        if not self.stuck_modal_insufficient:
                            self.state = "reward"
                            return reward
                    return modals[(self.modal_item, True)]
                return reward

            def ocr(self, *, roi=(0, 0, 1280, 720), frame=None) -> list[OCRHit]:
                del frame
                rx, ry, rw, rh = roi
                if self.state in ("modal_min", "modal_max", "settling_modal"):
                    hits = _modal_ocr_hits(ITEM_CN_NAME[self.modal_item])
                elif self.state == "reward":
                    hits = [OCRHit("获得物品", (600, 145, 110, 30))]
                else:
                    if self.tab_mode == "grocery_active":
                        hits = [
                            OCRHit("备忘所需", (230, 50, 110, 32)),
                            OCRHit("杂货小物", (450, 50, 110, 32)),
                            OCRHit("缤纷园艺", (700, 50, 110, 32)),
                        ]
                    elif self.tab_mode == "switchable_garden_first":
                        hits = [
                            OCRHit("杂货小物", (450, 50, 110, 32)),
                            OCRHit("缤纷园艺", (700, 50, 110, 32)),
                        ]
                    elif self.tab_mode == "other_tab_only":
                        hits = [
                            OCRHit("备忘所需", (230, 50, 110, 32)),
                            OCRHit("缤纷园艺", (700, 50, 110, 32)),
                        ]
                    else:
                        hits = []
                return [
                    h
                    for h in hits
                    if rx <= h.center[0] <= rx + rw and ry <= h.center[1] <= ry + rh
                ]

            def find_text(self, patterns, *, roi=(0, 0, 1280, 720), frame=None, exact=False, ignore_case=False):
                pats = [patterns] if isinstance(patterns, str) else list(patterns)
                hits = self.ocr(roi=roi, frame=frame)
                for p in pats:
                    p_cmp = p.casefold() if ignore_case else p
                    for h in hits:
                        t_cmp = h.text.casefold() if ignore_case else h.text
                        if (t_cmp == p_cmp) if exact else (p_cmp in t_cmp):
                            return h
                return None

            def click_box(self, box, *, post_delay: float = 0.0) -> bool:
                del post_delay
                if self.tab_mode == "switchable_garden_first" and 440 <= box[0] <= 570:
                    self.tab_mode = "grocery_active"
                return True

            def click(self, x: int, y: int, *, post_delay: float = 0.0) -> bool:
                del post_delay
                if self.state == "grid":
                    for k, (cx, cy) in self._visible_card_centers().items():
                        if abs(x - cx) <= 80 and abs(y - cy) <= 80:
                            self.current_round += 1
                            self.modal_item = self.override_on_round.get(
                                self.current_round, self.override_item or k
                            )
                            self.state = "modal_min"
                            return True
                elif self.state in ("modal_min", "modal_max", "settling_modal"):
                    # Synthetic modal geometry: x0=290, y0=150, mw=700, mh=415 -> buy=(777, 524), cancel=(509, 524)
                    if abs(x - 777) <= 120 and abs(y - 524) <= 50:
                        self.buy_clicks += 1
                        if self.stuck_modal_insufficient or self.slow_modal_polls > 0 or self.vanish_without_reward:
                            self.state = "settling_modal"
                        else:
                            self.state = "reward"
                        return True
                    if abs(x - 509) <= 120 and abs(y - 524) <= 50:
                        self.cancel_clicks += 1
                        self.state = "grid"
                        return True
                elif self.state == "reward":
                    self.dismiss_clicks += 1
                    self.state = "grid"
                    return True
                return True

            def swipe(self, x1: int, y1: int, x2: int, y2: int, **_kwargs) -> bool:
                del x1, y1, x2, y2
                self.swipes += 1
                if self.state == "modal_min" and not self.slider_never_max:
                    self.state = "modal_max"
                return True

            def scroll(self, _x: int, _y: int, *, dy: int = 0, **_kwargs) -> bool:
                self.scroll_dys.append(dy)
                if dy < 0:
                    self.scrolled_down = True
                elif dy > 0:
                    self.scrolled_down = False
                return True

            def sleep(self, _secs: float) -> None:
                pass

            def log(self, text: str, *, detail: bool = False) -> None:
                del detail
                self.logs.append(text)

        return _FakeRuntime()

    def test_run_loop_happy_path_slow_settle_single_buy_and_scroll_reset(self) -> None:
        grid = _build_shop_grid(self.item_templates)
        reward = _build_reward_overlay(self.title_bgr, self.cont_bgr)
        modals = {
            (k, mx): _build_purchase_modal(self.item_templates[k], at_max=mx)
            for k in ITEM_ORDER
            for mx in (False, True)
        }

        # Slow settlement (4 poll captures) must still click Buy only ONCE per deal
        rt_slow = self._make_runtime(grid, reward, modals, slow_modal_polls=4)
        clock = {"t": 100.0}

        def _tick() -> float:
            clock["t"] += 0.25
            return clock["t"]

        with patch("maapetit.agent.action.shop_bulk_buy.task_time.monotonic", side_effect=_tick):
            res_ok = run_shop_bulk_buy(
                rt_slow,
                {"from_ui": True, "items": {"meat": True, "egg": True, "milk": True}, "loops": 2},
                vision=self.vision,
                cooking_vision=self.cooking_vision,
            )
        self.assertTrue(res_ok.succeeded)
        self.assertEqual(res_ok.total_deals, 6)
        self.assertEqual(rt_slow.buy_clicks, 6)
        self.assertEqual(rt_slow.swipes, 6)
        self.assertEqual(rt_slow.cancel_clicks, 0)
        self.assertEqual(rt_slow.dismiss_clicks, 6)

        # Tab auto-switch + scroll down for item 1 (`meat`), then auto scroll-to-top before item 2 (`egg`)
        rt_scroll = self._make_runtime(
            grid,
            reward,
            modals,
            tab_mode="switchable_garden_first",
            require_scroll_top_for_egg=True,
        )
        res_scroll = run_shop_bulk_buy(
            rt_scroll,
            {"from_ui": True, "items": {"meat": True, "egg": True, "milk": False}, "loops": 1},
            vision=self.vision,
            cooking_vision=self.cooking_vision,
        )
        self.assertTrue(res_scroll.succeeded, res_scroll.stop_reason)
        self.assertEqual(res_scroll.total_deals, 2)
        self.assertIn(-240, rt_scroll.scroll_dys)
        self.assertTrue(any(dy > 0 for dy in rt_scroll.scroll_dys))

    def test_slider_waits_for_delayed_max_and_never_drags_twice(self) -> None:
        grid = _build_shop_grid(self.item_templates)
        reward = _build_reward_overlay(self.title_bgr, self.cont_bgr)
        modals = {("meat", mx): _build_purchase_modal(self.item_templates["meat"], at_max=mx)
                  for mx in (False, True)}
        params = {"from_ui": True, "items": {"meat": True}, "loops": 1}
        for delayed_frames, corrections in ((2, 0), (4, 1), (8, 2)):
            with self.subTest(delayed_frames=delayed_frames):
                rt = self._make_runtime(grid, reward, modals)
                with (
                    patch.object(self.vision, "is_slider_at_max", side_effect=[False] * delayed_frames + [True]),
                    patch.object(rt, "click", wraps=rt.click) as clicks,
                ):
                    result = run_shop_bulk_buy(rt, params, vision=self.vision, cooking_vision=self.cooking_vision)
                self.assertTrue(result.succeeded, result.stop_reason)
                self.assertEqual(rt.swipes, 1)
                self.assertEqual(rt.buy_clicks, 1)
                modal = self.vision.detect_purchase_modal(modals[("meat", True)])
                assert modal is not None
                targets = [modal.slider_right_xy, modal.plus_btn_xy]
                self.assertEqual([c.args[:2] for c in clicks.call_args_list if c.args[:2] in targets],
                                 targets[:corrections])

    def test_run_aborts_fail_closed_on_wrong_tab_shift_vanish_insufficient_and_slider_stuck(self) -> None:
        grid = _build_shop_grid(self.item_templates)
        reward = _build_reward_overlay(self.title_bgr, self.cont_bgr)
        modals = {
            (k, mx): _build_purchase_modal(self.item_templates[k], at_max=mx)
            for k in ITEM_ORDER
            for mx in (False, True)
        }

        # 1. Wrong tab (`缤纷园艺` without `杂货小物`) must refuse even though cards look similar
        rt_tab = self._make_runtime(grid, reward, modals, tab_mode="other_tab_only")
        res_tab = run_shop_bulk_buy(
            rt_tab,
            {"from_ui": True, "items": {"meat": True, "egg": False, "milk": False}, "loops": 1},
            vision=self.vision,
            cooking_vision=self.cooking_vision,
        )
        self.assertFalse(res_tab.succeeded)
        self.assertEqual(res_tab.stop_reason, "wrong_shop_tab")
        self.assertEqual(rt_tab.buy_clicks, 0)

        # 2. Every-round modal verify: Round 1 succeeds, Round 2 shifts to wrong item -> cancel + abort
        rt_r2 = self._make_runtime(grid, reward, modals, override_on_round={2: "milk"})
        res_r2 = run_shop_bulk_buy(
            rt_r2,
            {"from_ui": True, "items": {"meat": False, "egg": True, "milk": False}, "loops": 3},
            vision=self.vision,
            cooking_vision=self.cooking_vision,
        )
        self.assertFalse(res_r2.succeeded)
        self.assertEqual(res_r2.stop_reason, "modal_verify_failed")
        self.assertEqual(res_r2.total_deals, 1)
        self.assertEqual(rt_r2.buy_clicks, 1)
        self.assertEqual(rt_r2.cancel_clicks, 1)

        # 3. Modal vanishes without `获得物品` -> 0 deals counted, 0 blind dismiss clicks, succeeded=False
        rt_vanish = self._make_runtime(grid, reward, modals, slow_modal_polls=1, vanish_without_reward=True)
        clock = {"t": 100.0}

        def _tick_fast() -> float:
            clock["t"] += 0.8
            return clock["t"]

        with patch("maapetit.agent.action.shop_bulk_buy.task_time.monotonic", side_effect=_tick_fast):
            res_vanish = run_shop_bulk_buy(
                rt_vanish,
                {"from_ui": True, "items": {"meat": True, "egg": False, "milk": False}, "loops": 2},
                vision=self.vision,
                cooking_vision=self.cooking_vision,
            )
        self.assertFalse(res_vanish.succeeded)
        self.assertEqual(res_vanish.stop_reason, "reward_not_confirmed")
        self.assertEqual(res_vanish.total_deals, 0)
        self.assertEqual(rt_vanish.dismiss_clicks, 0)

        # 4. Coin insufficient timeout returns succeeded=False (not True)
        rt_ins = self._make_runtime(grid, reward, modals, stuck_modal_insufficient=True)
        with patch("maapetit.agent.action.shop_bulk_buy.task_time.monotonic", side_effect=_tick_fast):
            res_ins = run_shop_bulk_buy(
                rt_ins,
                {"from_ui": True, "items": {"meat": True, "egg": False, "milk": False}, "loops": 1},
                vision=self.vision,
                cooking_vision=self.cooking_vision,
            )
        self.assertFalse(res_ins.succeeded)
        self.assertEqual(res_ins.stop_reason, "insufficient_or_rejected")
        self.assertEqual(rt_ins.cancel_clicks, 1)

        # 5. Slider fails to reach max after retry -> cancels with 0 Buy clicks and succeeded=False
        rt_slider = self._make_runtime(grid, reward, modals, slider_never_max=True)
        res_slider = run_shop_bulk_buy(
            rt_slider,
            {"from_ui": True, "items": {"meat": True, "egg": False, "milk": False}, "loops": 1},
            vision=self.vision,
            cooking_vision=self.cooking_vision,
        )
        self.assertFalse(res_slider.succeeded)
        self.assertEqual(res_slider.stop_reason, "slider_not_max")
        self.assertEqual(rt_slider.swipes, 1)
        self.assertEqual(rt_slider.buy_clicks, 0)
        self.assertEqual(rt_slider.cancel_clicks, 1)

    def test_single_cooking_vision_reuse_and_action_foreground_wiring(self) -> None:
        grid = _build_shop_grid(self.item_templates)
        reward = _build_reward_overlay(self.title_bgr, self.cont_bgr)
        modals = {
            (k, mx): _build_purchase_modal(self.item_templates[k], at_max=mx)
            for k in ITEM_ORDER
            for mx in (False, True)
        }
        fresh_vision = ShopBulkBuyVision()
        rt = self._make_runtime(grid, reward, modals)
        with patch("maapetit.agent.action.shop_bulk_buy.CookingVision", wraps=CookingVision) as cv_cls:
            res = run_shop_bulk_buy(
                rt,
                {"from_ui": True, "items": {"meat": True, "egg": True, "milk": False}, "loops": 2},
                vision=fresh_vision,
            )
        self.assertTrue(res.succeeded)
        self.assertEqual(cv_cls.call_count, 1)

        # ShopBulkBuyAction must use Runtime(..., allow_background=False) and pass CookingVision + NetworkReconnectGuard
        rt_spy = self._make_runtime(grid, reward, modals)
        argv = SimpleNamespace(
            custom_action_param='{"from_ui": true, "items": {"meat": true}, "loops": 1}',
            node_name="MaaPetit_ShopBulkBuy",
        )
        action = ShopBulkBuyAction()
        with (
            patch("maapetit.agent.action.shop_bulk_buy.Runtime", return_value=rt_spy) as rt_cls,
            patch("maapetit.agent.action.shop_bulk_buy.NetworkReconnectGuard.from_context", return_value=None) as ng_cls,
            patch("maapetit.agent.action.shop_bulk_buy.record_task_metrics") as metrics_mock,
            patch("maapetit.agent.action.shop_bulk_buy.CookingVision", return_value=self.cooking_vision),
        ):
            ok = ShopBulkBuyAction.run.__wrapped__(action, SimpleNamespace(), argv)
        self.assertTrue(ok)
        rt_cls.assert_called_once()
        self.assertEqual(rt_cls.call_args.kwargs.get("allow_background"), False)
        ng_cls.assert_called_once()
        metrics_mock.assert_called_once()
        self.assertEqual(metrics_mock.call_args.kwargs.get("stop_reason"), "")

        # NetworkReconnectGuard recovery that lands back in 3D world (shop closed) aborts safely
        # and validates the tab using a fresh capture (NOT the stale frame carried in NetworkRecovered).
        rt_net = self._make_runtime(grid, reward, modals, tab_mode="no_shop")
        initial_frame = grid.copy()
        fresh_frame = np.full_like(grid, 90)
        stale_frame = np.zeros((16, 16, 3), dtype=np.uint8)
        cap_seq = [initial_frame, fresh_frame]
        rt_net.capture = lambda: cap_seq.pop(0) if cap_seq else fresh_frame
        seen_tab_frames: list[object] = []
        orig_ensure_tab = shop_bulk_buy_mod._ensure_grocery_tab_active

        def _spy_ensure_tab(rt, vis, fr, *, allow_switch=True):
            seen_tab_frames.append(fr)
            return orig_ensure_tab(rt, vis, fr, allow_switch=allow_switch)

        fake_guard_rec = SimpleNamespace(
            check_and_recover=lambda *_a, **_kw: NetworkRecovered(frame=stale_frame, retries_in_window=1)
        )
        with patch.object(shop_bulk_buy_mod, "_ensure_grocery_tab_active", side_effect=_spy_ensure_tab):
            res_net = run_shop_bulk_buy(
                rt_net,
                {"from_ui": True, "items": {"meat": True, "egg": False, "milk": False}, "loops": 1},
                vision=self.vision,
                cooking_vision=self.cooking_vision,
                network_guard=fake_guard_rec,
            )
        self.assertFalse(res_net.succeeded)
        self.assertEqual(res_net.stop_reason, "network_reconnected_shop_closed")
        self.assertEqual(len(seen_tab_frames), 1)
        self.assertIs(seen_tab_frames[0], fresh_frame)

        # Manual stop (runtime.stopped=True) must preempt NetworkRecovered without extra capture or tab check.
        rt_stopped = self._make_runtime(grid, reward, modals, tab_mode="no_shop")
        stop_captures = {"n": 0}
        orig_stop_capture = rt_stopped.capture

        def _count_capture():
            stop_captures["n"] += 1
            return orig_stop_capture()

        rt_stopped.capture = _count_capture

        def _recover_then_stop(*_a, **_kw):
            rt_stopped.stopped = True
            return NetworkRecovered(frame=stale_frame, retries_in_window=1)

        with patch.object(shop_bulk_buy_mod, "_ensure_grocery_tab_active") as ensure_tab_mock:
            res_stopped = run_shop_bulk_buy(
                rt_stopped,
                {"from_ui": True, "items": {"meat": True, "egg": False, "milk": False}, "loops": 1},
                vision=self.vision,
                cooking_vision=self.cooking_vision,
                network_guard=SimpleNamespace(check_and_recover=_recover_then_stop),
            )
        self.assertFalse(res_stopped.succeeded)
        self.assertEqual(res_stopped.stop_reason, "manual_stop")
        ensure_tab_mock.assert_not_called()
        self.assertEqual(stop_captures["n"], 1)


if __name__ == "__main__":
    unittest.main()
