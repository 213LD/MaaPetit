"""Exercise recipe hints, ingredient navigation and task registration."""

import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import Mock, patch

import numpy as np

from maapetit.agent.recipe_vision import selected_ingredients, verified_slots, verified_tray
from maapetit.agent.recipe_result import finish_cooking, skip_cutscene, rejected_ingredient, RejectedIngredient
from maapetit.agent.recipe_history import load_names, save_names, history_path
from maapetit.agent.recipe_inventory import (
    INVENTORY_TABS, category_index, inventory_tabs, slot_ranks, stack_count, batch_candidates,
    matches_combination, plan_ingredients, single_portion, usable_stock, within_reserve,
)

from maapetit.agent.action.recipe_explore import (
    _ExploreSession, automatic_quality, finish_batch, settled_catalog, portion_confirmed, confirm_selection, ingredient_missing, InventoryStalled, inventory_pages, inventory_thumb,
    back_to_catalog, clear_ingredients, scan_free_inventory, prepare_appliance,
    select_inventory_tab, tab_position,
    RecipeExploreAction, catalog_cards, category_locked, scan_catalog,
    shift_catalog, catalog_moved, catalog_walk, locked_rows, wait_for_cooking,
)
from maapetit.agent.cooking_vision import IngredientSlotInspection
from maapetit.agent.action.recipe_hint import read_dish, recipe_card, recipe_key


ROOT = Path(__file__).resolve().parents[1]


class RecipeHintTests(unittest.TestCase):
    def test_batch_summary_visible_for_five_seconds_and_interruptible(self):
        rt, show = Mock(stopped=False), Mock()
        self.assertTrue(finish_batch(rt, show, "自由烹饪", "当前没有更多可解锁菜谱", 1, 0))
        self.assertIn("正常结束", rt.log.call_args.args[0])
        self.assertIn("解锁 1 道", show.call_args.args[0])
        self.assertEqual(sum(c.args[0] for c in rt.sleep.call_args_list), 5)
        rt.sleep.reset_mock()
        rt.sleep.side_effect = lambda _: setattr(rt, "stopped", True)
        self.assertFalse(finish_batch(rt, show, "批量解锁", "未发现待掌握菜谱"))
        rt.sleep.assert_called_once()

    def test_free_planner_skips_four_slots_and_prefers_specific_mixed_tier(self):
        recipes = {r["name"]: r for r in json.loads((ROOT / "resource/data/cuisine_recipes.json").read_bytes())}
        slots = json.loads((ROOT / "resource/data/cuisine_slot_items.json").read_bytes())
        stock = usable_stock({(0, item): 2 for item in ["小麦", "水稻", "香菇", "竹笋"]}, 1)
        self.assertIsNotNone(plan_ingredients(slots["年糕蔬菇面"], stock))
        self.assertEqual(batch_candidates(recipes, slots, stock, set(), lambda n: n == "年糕蔬菇面"), [])
        stock = usable_stock({(2, "奇异辣椒"): 5}, 1)
        allowed = {"家常什锦烧烤", "珍稀什锦烧烤"}
        plans = dict(batch_candidates(recipes, slots, stock, set(), allowed.__contains__, 2))
        self.assertEqual(set(plans), {"珍稀什锦烧烤"})
        self.assertFalse(batch_candidates(recipes, slots, stock, {"珍稀什锦烧烤"}, allowed.__contains__, 2))

    @patch("maapetit.agent.action.recipe_explore.remove_button", return_value=(1228, 254))
    def test_hq_template_requires_consent_and_verified_rare_slot(self, badge):
        import cv2
        from maapetit.agent.cooking_vision import CookingVision
        frame = np.full((720, 1280, 3), (120, 130, 140), dtype=np.uint8)
        path = ROOT / "resource/image/cooking/cook_start_btn_hq.png"
        button = cv2.imdecode(np.frombuffer(path.read_bytes(), np.uint8), cv2.IMREAD_COLOR)
        h, w = button.shape[:2]
        frame[647:647+h, 1052:1052+w] = button
        hit = CookingVision().detect_cook_button(frame)
        self.assertEqual(hit.kind, "start_hq")
        report = SimpleNamespace(allowed=True, slots=[IngredientSlotInspection((1204, 278), "purple")])
        def ready(allow):
            return portion_confirmed(frame, [], free=True, button=hit, report=report, planned=1, allow_rare=allow)
        self.assertFalse(ready(False))
        self.assertTrue(ready(True))
        report.allowed = False
        self.assertFalse(ready(True))
        report.allowed = True
        report.slots = [IngredientSlotInspection((1204, 278), "blue")]
        self.assertFalse(ready(True))

    @patch("maapetit.agent.action.recipe_explore.selected_ingredients")
    def test_reserve_handles_both_display_conventions(self, selected):
        best = (1, "小麦", (272, 243))
        selected.return_value = [best]
        def check(initial, before, after, used):
            return confirm_selection(None, None, best, [best[:2]] * used, 1,
                                     Mock(return_value=str(after)), 1, before, initial)
        self.assertTrue(check(2, 2, 1, 0))
        self.assertTrue(check(2, 2, 2, 0))
        self.assertFalse(check(2, 1, 1, 1))
        self.assertFalse(check(2, 2, 2, 1))
        self.assertTrue(check(3, 2, 1, 1))
        self.assertTrue(check(3, 3, 3, 1))
        self.assertFalse(check(3, 2, 0, 1))

    def test_overlay_uses_fullscreen_profile_for_native_and_letterboxed_frames(self):
        from maapetit.agent.action.recipe_hint import overlay_frame
        from maapetit.agent.game_view import DisplayProfile
        frame = np.full((1200, 1920, 3), 180, dtype=np.uint8)
        self.assertEqual(overlay_frame(frame, DisplayProfile.FULLSCREEN).shape, (720, 1280, 3))
        frame[:60] = frame[-60:] = 0
        self.assertEqual(overlay_frame(frame, DisplayProfile.FULLSCREEN).min(), 180)
        self.assertIsNone(overlay_frame(frame, DisplayProfile.WINDOWED))

    def test_overlay_normalizes_ultrawide_frames(self):
        from maapetit.agent.action.recipe_hint import overlay_frame
        from maapetit.agent.game_view import DisplayProfile

        frame = np.full((1440, 3440, 3), 180, dtype=np.uint8)
        for profile in (DisplayProfile.ULTRAWIDE, DisplayProfile.WINDOWED):
            frame = frame.copy()
            self.assertEqual(overlay_frame(frame, profile).shape, (720, 1280, 3))
            self.assertEqual(overlay_frame(frame, profile).min(), 180)

        # 16:9 content pillarboxed inside a wide window must still be normalized.
        pillarbox = np.zeros((1440, 3440, 3), dtype=np.uint8)
        pillarbox[:, 440:3000] = 180
        self.assertEqual(overlay_frame(pillarbox, DisplayProfile.WINDOWED).shape, (720, 1280, 3))

    def test_reserve_is_per_stack_and_repeated_slots_accumulate(self):
        key = (1, "小麦")
        self.assertEqual(usable_stock({key: 3, (2, "小麦"): 1}, 1), {key: 2})
        self.assertTrue(within_reserve(3, [key], key, 1))
        self.assertFalse(within_reserve(2, [key], key, 1))
        self.assertFalse(within_reserve(0, [], key, 0))
        self.assertTrue(within_reserve(1, [], key, 0))

    @patch("maapetit.agent.action.recipe_explore.selected_ingredients")
    def test_readback_requires_nearby_marker_and_consistent_stock(self, selected):
        best = (1, "小麦", (272, 243))
        selected.return_value = [best]
        for count, expected in [("4", True), ("3", True), ("2", False), ("", False), ("8", False)]:
            read = Mock(return_value=count)
            self.assertEqual(confirm_selection(None, None, best, [], 1, read, 1, 4), expected)
        selected.return_value = [(1, "小麦", (204, 243))]
        self.assertFalse(confirm_selection(None, None, best, [], 1, Mock(return_value="4"), 1, 4))

    @patch("maapetit.agent.action.recipe_explore.remove_button")
    def test_free_portion_requires_individual_verified_slots(self, badge):
        slots = [IngredientSlotInspection((1204, y), "normal") for y in (278, 372, 464)]
        report = SimpleNamespace(slots=slots, allowed=True)
        btn = SimpleNamespace(kind="start", enabled=True)
        badge.side_effect = lambda _, center: center

        def check(lines, free=True, planned=3):
            return portion_confirmed(None, lines, free=free, button=btn, report=report, planned=planned)

        self.assertTrue(check([""]))
        self.assertFalse(check([], free=False))
        self.assertTrue(check(["可烹饪1份"], free=False))
        self.assertFalse(check(["可烹饪2份"]))
        self.assertFalse(check(["2"]))
        self.assertFalse(check([], planned=2))
        btn.enabled = False
        self.assertFalse(check([]))
        btn.enabled = True
        badge.side_effect = lambda _, center: None if center[1] == 372 else center
        self.assertFalse(check([]))

    def test_portion_requires_positive_unambiguous_evidence(self):
        self.assertTrue(single_portion(["可烹饪1份"]))
        for result in ([], [""], ["1"], ["可烹饪11份"], ["可烹饪1份", "2份"]):
            self.assertFalse(single_portion(result))

    @patch("maapetit.agent.recipe_vision.selected_icon")
    def test_same_quality_wrong_item_or_duplicate_is_blocked(self, identify):
        slot = IngredientSlotInspection((1204, 278), "blue")
        report = SimpleNamespace(allowed=True, slots=[slot, slot])
        chosen = [(1, "小麦"), (1, "水稻")]
        for items, ok in [(["小麦","小麦"], False), (["水稻",None], False), (["水稻","小麦"], True)]:
            identify.side_effect = items
            self.assertEqual(verified_tray(None, None, report, chosen, 1), ok)

    def test_result_retries_partial_title_without_resubmitting(self):
        rt, vision = Mock(stopped=False), Mock()
        rt.capture.side_effect = ["early", "ready", "ready", "free"]
        vision.detect_high_quality_warning.return_value = vision.detect_skip.return_value = None
        vision.detect_reward.return_value = vision.detect_cook_button.return_value = None
        vision.detect_explore_button.return_value = None

        def read(frame, roi):
            if frame == "free":
                return []
            if roi[0] == 28:
                return ["探索成功"]
            return ["2" if frame == "early" else "多彩萃蔬汁"]

        self.assertTrue(finish_cooking(rt, vision, "多彩萃蔬汁", read, Mock(), lambda f: f == "free", True))
        rt.click.assert_called_once_with(970, 420)
        rt.press_key.assert_not_called()

    def test_wrong_result_stops_before_click(self):
        rt, vision = Mock(stopped=False), Mock()
        vision.detect_high_quality_warning.return_value = vision.detect_skip.return_value = None
        vision.detect_reward.return_value = vision.detect_cook_button.return_value = None
        vision.detect_explore_button.return_value = None
        read = lambda _, roi: ["探索成功"] if roi[0] == 28 else ["其他菜"]
        self.assertFalse(finish_cooking(rt, vision, "汤", read, Mock(), Mock(), True))
        rt.click.assert_not_called()

    def test_reads_title_on_pending_card(self):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        runtime = Mock()
        vision = Mock()
        vision.detect_explore_button.return_value = None
        vision.detect_cook_button.return_value = None
        self.assertEqual(read_dish(runtime, vision, frame), "")
        runtime.ocr.assert_not_called()

        vision.detect_explore_button.return_value = object()
        runtime.ocr.return_value = [SimpleNamespace(score=0.99, text="番茄烤薯饼")]
        self.assertEqual(read_dish(runtime, vision, frame), "番茄烤薯饼")
        self.assertEqual(runtime.ocr.call_args.kwargs["frame"].shape, (96, 390, 3))
        self.assertEqual(read_dish(runtime, vision, frame[:, :1152]), "")
        self.assertEqual(runtime.ocr.call_count, 1)

    def test_reads_exploration_picker_but_rejects_free_cooking(self):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        runtime = Mock()
        vision = Mock()
        vision.detect_explore_button.return_value = None
        vision.detect_cook_button.return_value = object()
        runtime.ocr.side_effect = [
            [SimpleNamespace(score=0.99, text="探索菜肴")],
            [SimpleNamespace(score=0.99, text="恬恬米果酿")],
            [],
        ]
        self.assertEqual(read_dish(runtime, vision, frame), "恬恬米果酿")
        self.assertEqual(read_dish(runtime, vision, frame), "")
        self.assertEqual(runtime.ocr.call_count, 3)

    def test_shared_recipe_retains_ingredient_quality(self):
        recipes = json.loads((ROOT / "resource/data/cuisine_recipes.json").read_text(encoding="utf-8"))
        by_name = {recipe_key(recipe["name"]): recipe for recipe in recipes}
        self.assertEqual(len(by_name), len(recipes))
        card = recipe_card(by_name[recipe_key("海鲜 大铺面")])
        self.assertIn("煮锅", card)
        self.assertIn("海鲜 ×1  特优（紫色）", card)
        self.assertIn("小麦 ×1", card)

    def test_task_is_opt_in_and_windows_only(self):
        manifest = json.loads((ROOT / "interface.json").read_text(encoding="utf-8"))
        self.assertIn("tasks/Cooking.json", manifest["import"])
        cooking = json.loads((ROOT / "tasks/Cooking.json").read_text(encoding="utf-8"))
        self.assertEqual([task["name"] for task in cooking["task"] if task["name"].startswith("recipe_")], ["recipe_explore"])
        task = next(task for task in cooking["task"] if task["name"] == "recipe_explore")
        self.assertEqual(task["option"], ["RecipeExplore_Mode", "RecipeExplore_MaxQuality",
            "RecipeExplore_Reserve", "RecipeExplore_MaxRuns", "RecipeExplore_ConfirmRare", "RecipeExplore_Rescan"])
        quality = cooking["option"]["RecipeExplore_MaxQuality"]
        self.assertEqual(quality["default_case"], "blue")
        self.assertEqual([case["name"] for case in quality["cases"]], ["white","blue","purple","gold"])
        for case in quality["cases"]:
            self.assertEqual(case["pipeline_override"], {
                "MaaPetit_RecipeExplore": {"attach": {"max_quality": case["name"]}}
            })
        mode = cooking["option"]["RecipeExplore_Mode"]
        self.assertEqual(mode["default_case"], "hint")
        self.assertEqual([c["name"] for c in mode["cases"]], ["hint", "current", "pending", "catalog"])
        self.assertFalse(task["default_check"])
        self.assertEqual(task["controller"], ["petit_windows"])
        pipeline = json.loads((ROOT / "resource/pipeline/common.json").read_text(encoding="utf-8"))
        self.assertEqual(pipeline[task["entry"]]["custom_action"], "maapetit.recipe_explore")


    def test_free_cooking_matches_alternate_slot_order(self):
        self.assertTrue(matches_combination(["苹果", "小麦"], [["小麦"], ["苹果", "李子"]]))
        self.assertFalse(matches_combination(["苹果"], [["苹果"], ["苹果"]]))
        self.assertFalse(matches_combination(["苹果", "鱼"], [["小麦"], ["苹果"]]))


    @staticmethod
    def picker_with_slots(*ys):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        for y in ys:
            frame[y-36:y-13, 1215:1242] = (71, 130, 250)
            frame[y-27:y-22, 1221:1236] = (225, 254, 255)
        return frame

    def test_clear_residual_ingredients_from_bottom_and_verify(self):
        rt, vision = Mock(stopped=False), Mock()
        vision.detect_high_quality_warning.return_value = None
        both, one, empty = (self.picker_with_slots(*ys) for ys in [(322, 415), (322,), ()])
        slots = {id(both): (322, 415), id(one): (322,), id(empty): ()}
        vision.inspect_slots.side_effect = lambda f: SimpleNamespace(
            slots=[IngredientSlotInspection(rarity="normal", center=(1204, y)) for y in slots[id(f)]])
        capture = Mock(side_effect=[both, one, one, empty, empty])
        self.assertTrue(clear_ingredients(rt, vision, capture, both))
        self.assertEqual([c.args for c in rt.click.call_args_list], [(1228, 390), (1228, 297)])
        rt.click.reset_mock()
        self.assertTrue(clear_ingredients(rt, vision, capture, empty))
        rt.click.assert_not_called()

    def test_clear_does_not_blindly_click_or_repeat(self):
        rt, vision = Mock(stopped=False), Mock()
        vision.detect_high_quality_warning.return_value = None
        vision.inspect_slots.return_value.slots = [IngredientSlotInspection(rarity="normal", center=(1204, 322))]
        frame = self.picker_with_slots(322)
        self.assertFalse(clear_ingredients(rt, vision, Mock(), self.picker_with_slots()))
        rt.click.assert_not_called()
        self.assertFalse(clear_ingredients(rt, vision, Mock(return_value=frame), frame))
        rt.click.assert_called_once_with(1228, 297)

    def test_batch_reserves_limited_ingredients_and_repeated_stacks(self):
        wheat, rice = (1, "小麦"), (0, "水稻")
        stock = {wheat: 1, rice: 1}
        self.assertEqual(plan_ingredients([["小麦", "水稻"], ["水稻"]], stock), [wheat, rice])
        self.assertIsNone(plan_ingredients([["小麦"], ["小麦"]], stock))
        self.assertEqual(plan_ingredients([["小麦"], ["小麦"]], {wheat: 2}), [wheat, wheat])
        self.assertEqual(stock[wheat], 1)
        self.assertEqual(stack_count(None, (136, 243), Mock(return_value="26")), 26)
        self.assertEqual(stack_count(None, (136, 243), Mock(return_value="")), 0)

    @patch("maapetit.agent.action.recipe_explore.RecipeHintAction")
    @patch("maapetit.agent.action.recipe_explore.Runtime")
    def test_hint_dispatch_never_starts_automation(self, runtime, hint):
        context, argv = object(), SimpleNamespace(custom_action_param='{"mode":"hint"}')
        RecipeExploreAction.run.__wrapped__(None, context, argv)
        hint.return_value.run_overlay.assert_called_once_with(context)
        runtime.assert_not_called()

    def test_mixed_tier_does_not_reuse_a_specific_lower_tier_recipe(self):
        recipes = {r["name"]: r for r in json.loads((ROOT / "resource/data/cuisine_recipes.json").read_bytes())}
        slots = json.loads((ROOT / "resource/data/cuisine_slot_items.json").read_bytes())
        stock = {(2, "东星斑"): 2}
        allowed = {"时鱼汤", "珍稀什锦砂锅"}
        def plans(excluded):
            return dict(batch_candidates(recipes, slots, stock, excluded, allowed.__contains__, 2))
        self.assertEqual(set(plans(set())), {"时鱼汤"})
        self.assertFalse(plans({"时鱼汤"}))
        stock[0, "橙美人蕉"] = 1
        self.assertEqual(plans({"时鱼汤"})["珍稀什锦砂锅"], [(2, "东星斑"), (0, "橙美人蕉")])

    def test_mixed_drink_filters_fish_and_respects_rejection(self):
        recipes = {r["name"]: r for r in json.loads((ROOT / "resource/data/cuisine_recipes.json").read_text(encoding="utf8"))}
        slots = json.loads((ROOT / "resource/data/cuisine_slot_items.json").read_text(encoding="utf8"))
        stock = {(2, "东星斑"): 52, (0, "橙美人蕉"): 6}
        def drinks(blocked=None):
            return batch_candidates(recipes, slots, stock, set(), lambda n: n == "珍稀什锦饮",
                                    2, blocked=blocked)
        self.assertEqual(drinks(), [])
        stock[2, "奇异茄子"] = 1
        self.assertEqual(drinks(), [("珍稀什锦饮", [(2, "奇异茄子"), (0, "橙美人蕉")])])
        self.assertEqual(drinks({"juicer": {"奇异茄子"}}), [])
        self.assertTrue(drinks({"pot": {"奇异茄子"}}))

    def test_rejection_requires_selected_item_and_current_tool(self):
        plan = [(2, "东星斑"), (0, "橙美人蕉")]
        message = "东星斑无法放入榨汁机中哦"
        self.assertIsNone(rejected_ingredient(message, "煮锅", plan))
        self.assertIsNone(rejected_ingredient(message, "榨汁机", plan[1:]))
        rt, vision = Mock(stopped=False), Mock()
        vision.detect_high_quality_warning.return_value = None
        with self.assertRaisesRegex(RejectedIngredient, "东星斑"):
            finish_cooking(rt, vision, "珍稀什锦饮", Mock(), Mock(), Mock(), True,
                           check_rejection=lambda _: rejected_ingredient(message, "榨汁机", plan))
        rt.click.assert_not_called()
        rt.press_key.assert_not_called()

    def test_finish_clicks_each_result_once_and_returns(self):
        rt, vision, show = Mock(stopped=False), Mock(), Mock()
        rt.capture.side_effect = ["success"] * 3 + ["dialog"] * 2 + ["reward"] * 2 + ["catalog"]
        vision.detect_high_quality_warning.return_value = None
        vision.detect_skip.return_value = None
        vision.detect_reward.side_effect = lambda f: SimpleNamespace(click_point=(640,659)) if f == "reward" else None
        vision.detect_cook_button.return_value = vision.detect_explore_button.return_value = None
        def texts(frame, roi):
            return {("success", 28): ["探索成功"], ("success", 129): ["家常什锦烧烤"],
                    ("dialog", 352): ["第一次做出家常什锦烧烤了"]}.get((frame, roi[0]), [])
        self.assertTrue(finish_cooking(rt, vision, "家常什锦烧烤", texts, show, lambda f: f == "catalog", True))
        self.assertEqual([c.args for c in rt.click.call_args_list], [(970,420), (640,610), (640,659)])
        rt.press_key.assert_not_called()

    def test_finish_does_not_click_after_reward_disappears(self):
        rt, vision = Mock(stopped=False), Mock()
        rt.capture.side_effect = ["reward", "catalog", "catalog"]
        vision.detect_high_quality_warning.return_value = vision.detect_skip.return_value = None
        vision.detect_reward.side_effect = [SimpleNamespace(click_point=(640,659)), None, None]
        self.assertTrue(finish_cooking(rt, vision, "汤", Mock(), Mock(), lambda f: f == "catalog", False))
        rt.click.assert_not_called()

    @patch("maapetit.agent.action.recipe_explore.progress_overlay")
    @patch("maapetit.agent.action.recipe_explore.Runtime")
    def test_quality_does_not_replace_mode(self, runtime, overlay):
        task, context = Mock(), Mock()
        context.get_node_data.return_value = {"attach": {"max_quality": "purple"}}
        argv = SimpleNamespace(node_name="MaaPetit_RecipeExplore", custom_action_param='{"mode":"pending"}')
        RecipeExploreAction.run.__wrapped__(task, context, argv)
        self.assertEqual(task.explore.call_args.args[1], {"mode":"pending", "max_quality":"purple"})
        settings = dict(max_quality="gold", max_runs=3, reserve=2, confirm_rare=False, rescan=True)
        context.get_node_data.return_value = {"attach": settings}
        RecipeExploreAction.run.__wrapped__(task, context, argv)
        self.assertEqual(task.explore.call_args.args[1], dict(mode="pending", **settings))

    def test_rare_selection_needs_explicit_consent_even_without_a_dialog(self):
        for requested, restricted in (("white", "white"), ("blue", "blue"),
                                      ("purple", "blue"), ("gold", "blue")):
            for consent in (False, None, "true", "false", 1):
                self.assertEqual(automatic_quality(dict(max_quality=requested, confirm_rare=consent)), restricted)
            self.assertEqual(automatic_quality(dict(max_quality=requested, confirm_rare=True)), requested)
        self.assertEqual(automatic_quality({"max_quality": "gold"}), "blue")
        self.assertEqual(automatic_quality(dict(max_quality="gold", confirm_rare=True, ordinary_only=True)), "white")

    def test_fish_soup_plan_excludes_purple_fish_when_consent_off(self):
        recipes = {r["name"]: r for r in json.loads((ROOT / "resource/data/cuisine_recipes.json").read_text(encoding="utf8"))}
        slots = json.loads((ROOT / "resource/data/cuisine_slot_items.json").read_text(encoding="utf8"))
        stock = {(0, "竹笋"): 2, (2, "东星斑"): 1}
        for enabled in (False, True):
            cap = automatic_quality(dict(max_quality="purple", confirm_rare=enabled))
            plans = batch_candidates(recipes, slots, stock, set(), lambda n: n == "鲜笃鱼汤",
                                     ("white", "blue", "purple", "gold").index(cap))
            self.assertEqual(bool(plans), enabled)

    @patch("maapetit.agent.action.recipe_explore.select_inventory_tab", return_value=None)
    def test_lost_inventory_tab_stops_before_planning(self, select):
        with self.assertRaises(InventoryStalled):
            scan_free_inventory(Mock(stopped=False), Mock(), Mock(), SimpleNamespace(names=[]), Mock(), Mock(), 1)
        select.assert_called_once()

    def test_quality_cap_applies_to_required_slots_and_inventory(self):
        group = [["小麦"]]
        stock = {(i, "小麦"): 1 for i in range(4)}
        for cap in range(4):
            self.assertEqual(slot_ranks("normal", cap), tuple(range(cap + 1)))
            self.assertEqual(plan_ingredients(group, stock, limit=cap), [(0, "小麦")])
            for rank, quality in ((2, "purple"), (3, "gold")):
                expected = [(rank, "小麦")] if rank <= cap else None
                self.assertEqual(plan_ingredients(group, stock, requirements=[quality], limit=cap), expected)
                self.assertEqual(plan_ingredients(group, {(rank,"小麦"):1}, limit=cap), expected)
        self.assertIsNone(plan_ingredients(group, {(3,"小麦"):1}, requirements=["purple"], limit=3))

    def test_slot_quality_checked_against_plan_and_limit(self):
        report = SimpleNamespace(allowed=True, slots=[SimpleNamespace(rarity="purple")])
        self.assertFalse(verified_slots(report, [2], 1))
        self.assertFalse(verified_slots(report, [1], 2))
        self.assertTrue(verified_slots(report, [2], 2))
        report.allowed = False
        self.assertFalse(verified_slots(report, [2], 3))

    def test_high_quality_prompt_requires_opt_in_and_stable_dialog(self):
        rt, vision = Mock(stopped=False), Mock()
        warning = SimpleNamespace(confirm_point=(813,540))
        vision.detect_high_quality_warning.return_value = warning
        self.assertFalse(finish_cooking(rt, vision, "汤", Mock(), Mock(), Mock(), False))
        rt.click.assert_not_called()
        vision.detect_high_quality_warning.side_effect = [warning, warning, None]
        vision.detect_skip.return_value = vision.detect_reward.return_value = None
        self.assertTrue(finish_cooking(rt, vision, "汤", Mock(), Mock(), lambda _: True, False, allow_rare=True))
        rt.click.assert_called_once_with(813,540)

    def test_selected_wheat_stack_stays_available(self):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        frame[211:230, 274:296] = (71, 130, 250)
        frame[243, [241, 303]] = (225, 254, 255)
        frame[243, [247, 297]] = (187, 181, 132)
        atlas = Mock()
        atlas.identify.return_value = "小麦"
        self.assertEqual(list(selected_ingredients(frame, atlas, ["小麦"])), [(1, "小麦", (272, 243))])
        self.assertEqual(list(selected_ingredients(frame, atlas, ["番茄"])), [])
        frame[243, [247, 297]] = (165, 133, 159)
        self.assertEqual(list(selected_ingredients(frame, atlas, ["小麦"])), [])

    def test_return_from_partially_filled_picker_requires_catalog(self):
        rt, vision = Mock(stopped=False), Mock()
        rt.capture.side_effect = ["picker", "transition", "catalog"]
        vision.detect_high_quality_warning.return_value = False
        self.assertTrue(back_to_catalog(rt, vision, "汤面", lambda _: "汤面", lambda f: f == "catalog"))
        rt.click.assert_called_once_with(1221, 40)

    def test_recovery_never_clicks_unknown_dialog_or_warning(self):
        rt, vision = Mock(stopped=False), Mock()
        vision.detect_high_quality_warning.return_value = False
        self.assertFalse(back_to_catalog(rt, vision, "汤面", lambda _: None, lambda _: False))
        vision.detect_high_quality_warning.return_value = True
        self.assertFalse(back_to_catalog(rt, vision, "汤面", lambda _: "汤面", lambda _: False))
        rt.click.assert_not_called()

    def test_escape_only_for_visible_skip_prompt(self):
        rt, vision = Mock(stopped=False), Mock()
        vision.detect_skip.side_effect = [None, object(), object()]
        vision.detect_cook_button.return_value = None
        self.assertFalse(skip_cutscene(rt, vision, None))
        self.assertTrue(skip_cutscene(rt, vision, None))
        rt.stopped = True
        self.assertFalse(skip_cutscene(rt, vision, None))
        rt.press_key.assert_called_once_with(27, post_delay=.2)

    def test_no_escape_when_prompt_disappears_or_picker_visible(self):
        rt, vision = Mock(stopped=False), Mock()
        vision.detect_skip.side_effect = [object(), None, object()]
        vision.detect_cook_button.side_effect = [None, object()]
        self.assertFalse(skip_cutscene(rt, vision, None))
        self.assertFalse(skip_cutscene(rt, vision, None))
        rt.press_key.assert_not_called()

    def test_batch_excludes_competing_recipes_and_known_dishes(self):
        recipes = {r["name"]: r for r in json.loads((ROOT / "resource/data/cuisine_recipes.json").read_text(encoding="utf8"))}
        slots = json.loads((ROOT / "resource/data/cuisine_slot_items.json").read_text(encoding="utf8"))
        stock = {(1, "小麦"): 2, (1, "奶"): 1, (1, "蛋"): 1}
        allowed = {"暖暖阳汤面", "禾夏米麦奶", "麦烘蛋糕", "家常什锦烧烤"}
        plans = dict(batch_candidates(recipes, slots, stock, {"麦烘蛋糕"}, allowed.__contains__))
        # Two wheat could also produce 谷物粥. Do not spend on an ambiguous combination.
        self.assertNotIn("暖暖阳汤面", plans)
        self.assertIn("麦烘蛋糕", dict(batch_candidates(recipes, slots, stock, set(), allowed.__contains__)))
        self.assertNotIn("禾夏米麦奶", plans)
        self.assertNotIn("麦烘蛋糕", plans)
        self.assertNotEqual(history_path("uid1234567"), history_path("uid1234568"))
        self.assertIsNone(history_path(""))

    @patch("maapetit.agent.action.recipe_explore.inventory")
    @patch("maapetit.agent.action.recipe_explore.inventory_pages")
    @patch("maapetit.agent.action.recipe_explore.select_inventory_tab")
    def test_scan_free_visits_each_category_once_and_deduplicates_pages(self, select, pages, items):
        frame = object()
        pages.return_value = [frame, frame]
        items.return_value = [(1, "小麦", (272,243)), (0, "苹果", (136,243)), (2, "小丑鱼", (340,519))]
        rt, show = Mock(stopped=False), Mock()
        stock = scan_free_inventory(rt, lambda: frame, lambda _: INVENTORY_TABS[select.call_args.args[3]][0],
                                    SimpleNamespace(names=["小麦","苹果"]), lambda f, roi: "30", show, 1)
        self.assertEqual([call.args[3] for call in select.call_args_list], list(range(1, 8)))
        self.assertEqual(stock, {(1,"小麦"):30, (0,"苹果"):30})
        rt.click.assert_not_called()
        self.assertTrue(any("小麦 ×30" in c.args[0] for c in show.call_args_list))
        self.assertTrue(any("小丑鱼 ×30 · 紫色跳过" in c.args[0] for c in show.call_args_list))

    def test_catalog_history_and_unverified_attempts_are_distinct(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "test.json"
            save_names(path, {"时鱼汤"})
            save_names(path.with_suffix(".attempts.json"), {"家常什锦饮"})
            save_names(path.with_suffix(".pending.json"), {"时鱼汤", "禾夏米麦奶"})
            self.assertEqual(load_names(path.with_suffix(".pending.json")) - load_names(path), {"禾夏米麦奶"})
            self.assertNotIn("家常什锦饮", load_names(path))
            self.assertIn("家常什锦饮", load_names(path.with_suffix(".attempts.json")))

    @patch("maapetit.agent.action.recipe_explore.clear_ingredients", return_value=True)
    @patch("maapetit.agent.action.recipe_explore.scan_catalog")
    @patch("maapetit.agent.action.recipe_explore.history_path")
    @patch("maapetit.agent.action.recipe_explore.CookingVision")
    def test_normal_batch_refreshes_then_free_reuses_account(self, vision, path, scan, clear):
        rt = Mock(stopped=False)
        rt.ocr.side_effect = lambda frame, roi: [SimpleNamespace(
            text={1038: "烹饪能力", 65: "退出自由烹饪"}.get(roi[0], "uid1234567"), score=1)]
        def visit(*args, **kwargs):
            kwargs["records"].update({"时鱼汤": False, "烤米布丁": True})
            kwargs["on_record"]("时鱼汤", False)
            return iter(())
        scan.side_effect = visit
        with tempfile.TemporaryDirectory() as folder:
            path.return_value = Path(folder) / "account.json"
            run = RecipeExploreAction.explore
            save_names(path.return_value, {"绚烂果汁"})
            self.assertTrue(run(None, rt, {"mode": "pending"}, Mock()))
            self.assertEqual(load_names(path.return_value), {"时鱼汤", "绚烂果汁"})
            self.assertEqual(load_names(path.return_value.with_suffix(".pending.json")), {"烤米布丁"})
            self.assertTrue(run(None, rt, {"mode": "catalog", "verify_entry": True}, Mock()))
            scan.assert_called_once()
            save_names(path.return_value.with_suffix(".pending.json"), set())
            self.assertTrue(run(None, rt, {"mode": "catalog", "verify_entry": True}, Mock()))
            scan.assert_called_once()
            opts = {"mode": "catalog", "verify_entry": True, "rescan": True}
            self.assertTrue(run(None, rt, opts, Mock()))
            self.assertEqual(scan.call_count, 2)
            pending = path.return_value.with_suffix(".pending.json")
            self.assertEqual(load_names(pending), {"烤米布丁"})
            def missed(*args, **kwargs):
                kwargs["missed"].append(("简单", 1, 1))
                return iter(())
            scan.side_effect = missed
            self.assertFalse(run(None, rt, opts, Mock()))
            self.assertEqual(load_names(pending), {"烤米布丁"})
            scan.side_effect = lambda *a, **k: iter(())
            self.assertTrue(run(None, rt, opts, Mock()))
            self.assertEqual(load_names(pending), set())
            save_names(pending, {"烤米布丁"})
            self.assertTrue(run(None, rt, {"mode": "pending"}, Mock()))
            self.assertEqual(load_names(pending), set())
            scan.reset_mock()
            scan.side_effect = visit
            path.return_value = Path(folder) / "second-account.json"
            self.assertTrue(run(None, rt, {"mode": "catalog", "verify_entry": True}, Mock()))
            self.assertEqual(scan.call_count, 1)
            rt.click.assert_not_called()

    def test_settle_uses_final_scroll_position(self):
        rt = Mock(stopped=False)
        start, end = self.catalog_position(89), self.catalog_position(200)
        capture = Mock(side_effect=[end, end])
        self.assertIs(settled_catalog(rt, capture, start), end)
        self.assertEqual(capture.call_count, 2)

    def test_skip_states_required_and_seen_quality(self):
        reason = ingredient_missing("水果类", "水果", (2,), {"白色", "蓝色"})
        self.assertIn("要求紫色", reason)
        self.assertIn("蓝色", reason)

    def test_all_recipe_slots_use_specific_categories(self):
        recipes = json.loads((ROOT / "resource/data/cuisine_recipes.json").read_text(encoding="utf8"))
        for recipe in recipes:
            for ingredient in recipe["ingredients"]:
                tabs = inventory_tabs(ingredient["accepts"])
                self.assertTrue(tabs, ingredient)
                self.assertNotIn(0, tabs)
        self.assertEqual(inventory_tabs(["rice"]), (5,))
        self.assertEqual(inventory_tabs(["milk"]), (7,))
        self.assertEqual(inventory_tabs(["any_fruit", "flower"]), (1, 2))
        self.assertEqual(inventory_tabs(["tomato"]), (category_index("蔬菜类"),))
        self.assertEqual(inventory_tabs(["lobster"]), (category_index("海岸生物"),))
        self.assertEqual(inventory_tabs(["unknown"]), ())

    def test_tomato_then_lobster_on_shifted_category_strip(self):
        top = np.zeros((720, 1280, 3), dtype=np.uint8)
        top[632:648, 56:76] = (124, 230, 255)
        lower = np.zeros_like(top)
        lower[207:223, 56:76] = (124, 230, 255)
        veg = lower.copy()
        veg[521:571, 39:89] = (40, 65, 90)
        shore = lower.copy()
        labels = {id(top): "全部", id(lower): "全部", id(veg): "蔬菜类", id(shore): "海岸生物"}
        rt = Mock(stopped=False)
        read = lambda f: labels[id(f)]
        with patch("maapetit.agent.action.recipe_explore.native_inventory_input", return_value=False):
            self.assertIs(select_inventory_tab(rt, Mock(side_effect=[top, lower, veg]), read, 6, False), veg)
            self.assertIs(select_inventory_tab(rt, Mock(side_effect=[veg, shore]), read, 4, False), shore)
        self.assertEqual([c.args for c in rt.click.call_args_list], [(63, 546), (63, 416)])
        rt.swipe.assert_called_once()
        self.assertLess(rt.swipe.call_args.args[3], rt.swipe.call_args.args[1])
        self.assertEqual(tab_position(lower, 1, 5, False), (481, False))
        self.assertEqual(tab_position(lower, 7, 1, False), (215, True))
        self.assertIsNone(select_inventory_tab(rt, Mock(), read, 0, False))

    def test_free_strip_drags_both_directions_without_clicking_arrows(self):
        top = np.zeros((720, 1280, 3), dtype=np.uint8)
        top[588:604,56:76] = (124,230,255)
        top[545:595,39:89] = (40,65,90)
        bottom = np.zeros_like(top)
        bottom[125:141,56:76] = (124,230,255)
        other = bottom.copy()
        all_items = top.copy()
        labels = {id(top): "蔬菜类", id(bottom): "蔬菜类", id(other): "其他", id(all_items): "全部"}
        rt = Mock(stopped=False)
        with patch("maapetit.agent.action.recipe_explore.native_inventory_input", return_value=False):
            for target, frames in [(7,[top,bottom,other]), (0,[other,top,all_items])]:
                self.assertIs(select_inventory_tab(rt, Mock(side_effect=frames),
                              lambda f: labels[id(f)], target, True), frames[-1])
        self.assertEqual([c.args for c in rt.click.call_args_list], [(63,567), (63,180)])
        self.assertEqual([c.args for c in rt.swipe.call_args_list],
                         [(64,390,64,212), (64,390,64,568)])

    def test_catalog_filters_before_click_only_in_unlock_mode(self):
        frame = np.zeros((720,1280,3), dtype=np.uint8)
        for x in (37,169):
            frame[92:235,x:x+120] = (224,248,254)
            frame[99:227,x+6:x+114] = (187,181,132)
        frame[201:225,177:271] = (157,168,80)
        self.assertEqual(catalog_cards(frame), [(97,156,False),(229,156,True)])
        for pending, x in [(True,229),(False,97)]:
            screen = frame.copy()
            screen[104:192,x-66:x-60] = screen[104:192,x+60:x+66] = (50,120,180)
            rt, vision = Mock(stopped=False), Mock()
            rt.capture.return_value = screen
            vision.detect_explore_button.return_value = pending
            vision.detect_cook_button.return_value = not pending
            names = list(scan_catalog(rt, vision, lambda _: True, lambda _: "菜名", pending, Mock()))
            self.assertEqual(names, ["菜名"])
            clicks = [c.args for c in rt.click.call_args_list]
            self.assertEqual([c for c in clicks if c[1] == 50], [(80,50),(282,50),(336,50)])
            self.assertIn((229, 156), clicks)
            if pending:
                self.assertNotIn((97, 156), clicks)
            else:
                self.assertIn((97, 156), clicks)

    @patch("maapetit.agent.action.recipe_explore.CATALOG_TABS", (("简单", "simple", 80),))
    @patch("maapetit.agent.action.recipe_explore.settled_catalog", side_effect=lambda rt, capture, frame: frame)
    @patch("maapetit.agent.action.recipe_explore.catalog_walk")
    def test_unlock_passes_mastered_page_and_rechecks_ribbon_before_click(self, walk, settle):
        learned = np.zeros((720, 1280, 3), dtype=np.uint8)
        learned[92:235, 37:157] = (224, 248, 254)
        learned[99:227, 43:151] = (187, 181, 132)
        learned[104:192, 31:37] = learned[104:192, 157:163] = (50, 120, 180)
        marked = learned.copy()
        marked[201:225, 45:139] = (157, 168, 80)
        for fresh, expected in [(marked, ["甲"]), (learned, [])]:
            rt, vision = Mock(stopped=False), Mock()
            rt.capture.return_value = fresh
            walk.side_effect = [[learned], [learned, marked]]
            names = list(scan_catalog(rt, vision, lambda _: True, lambda _: "甲", True, Mock()))
            self.assertEqual(names, expected)
            self.assertEqual(rt.click.call_count, 1 + len(expected))

    def test_full_catalog_reads_identical_icons_and_skips_whole_locked_tab(self):
        rt, vision, show = Mock(stopped=False), Mock(), Mock()
        blank = np.zeros((720,1280,3), dtype=np.uint8)
        frame = blank.copy()
        for x in (37,169):
            frame[92:235,x:x+120] = (224,248,254)
            frame[99:227,x+6:x+114] = (187,181,132)
        state = {"tab": 80, "x": None}

        def click(x, y, **kwargs):
            state["tab" if y == 50 else "x"] = x
            return True

        def capture():
            if state["tab"] != 80:
                return blank
            current = frame.copy()
            # A changing icon used to reject the card before any click was sent.
            current[130:181, 74:121] = 30 if rt.capture.call_count % 2 else 170
            x = state["x"]
            if x:
                current[104:192,x-66:x-60] = current[104:192,x+60:x+66] = (50,120,180)
            return current

        rt.click.side_effect = click
        rt.capture.side_effect = capture
        vision.detect_explore_button.side_effect = lambda _: state["x"] == 229
        vision.detect_cook_button.return_value = True
        records = {}
        known = {}
        names = list(scan_catalog(
            rt, vision, lambda _: True, lambda _: "甲" if state["x"] == 97 else "乙",
            False, show, records=records, on_record=known.__setitem__, read=lambda *_: ["烹饪能力达到8级后解锁"],
        ))
        self.assertEqual(names, ["甲"])
        self.assertEqual(known, {"甲": False, "乙": True})
        self.assertEqual(records, {"甲": False, "乙": True})
        self.assertEqual([c.args for c in rt.click.call_args_list if c.args[1] != 50],
                         [(97, 156), (229, 156)])

    @staticmethod
    def catalog_position(y):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        frame[y:y+139, 431:441] = 170
        return frame

    @patch("maapetit.agent.action.recipe_explore.native_inventory_input")
    def test_catalog_stops_before_swiping_at_either_end(self, wheel):
        rt, capture = Mock(stopped=False), Mock()
        for y, down in [(89, False), (517, True)]:
            self.assertIsNone(shift_catalog(rt, capture, self.catalog_position(y), down))
        rt.swipe.assert_not_called()
        capture.assert_not_called()
        wheel.assert_not_called()

    @patch("maapetit.agent.action.recipe_explore.native_inventory_input")
    def test_catalog_reaching_bottom_needs_no_extra_movement(self, wheel):
        rt = Mock(stopped=False)
        end = self.catalog_position(517)
        capture = Mock(return_value=end)
        self.assertIs(shift_catalog(rt, capture, self.catalog_position(470), True), end)
        self.assertIsNone(shift_catalog(rt, capture, end, True))
        rt.swipe.assert_called_once()
        wheel.assert_not_called()

    @patch("maapetit.agent.action.recipe_explore.native_inventory_input")
    def test_catalog_ignores_background_motion_with_hidden_track(self, wheel):
        rt = Mock(stopped=False)
        frame = np.zeros((720,1280,3), dtype=np.uint8)
        frame[92:235,37:157] = (224,248,254)
        animated = frame.copy()
        animated[260:620,30:410] = 110
        self.assertFalse(catalog_moved(frame, animated, True))
        self.assertIsNone(shift_catalog(rt, Mock(return_value=animated), frame, True))
        rt.swipe.assert_called_once()
        wheel.assert_not_called()

    @patch("maapetit.agent.action.recipe_explore.shift_catalog")
    def test_catalog_cycle_is_not_a_complete_scan(self, shift):
        for frame in (self.catalog_position(300), np.zeros((720, 1280, 3), dtype=np.uint8)):
            shift.side_effect = [frame, None]
            with self.assertRaises(InventoryStalled):
                list(catalog_walk(Mock(stopped=False), lambda: frame, frame, True))

    def test_long_catalog_walk_continues_until_both_edges(self):
        positions = [89 + 18 * n for n in range(24)] + [517]
        for down in (False, True):
            order = positions if down else positions[::-1]
            rt = Mock(stopped=False)
            state = [0]

            def advance(*args, **kwargs):
                state[0] += 1

            rt.swipe.side_effect = advance
            capture = lambda: self.catalog_position(order[state[0]])
            pages = sum(1 for _ in catalog_walk(rt, capture, capture(), down))
            self.assertEqual(pages, len(order))
            self.assertEqual(rt.swipe.call_count, 24)

    def test_locked_catalog_does_not_fail_or_click_a_locked_recipe(self):
        frame = self.catalog_position(339)
        for x in (99, 231, 362):
            for y in (118, 271, 425, 579):
                frame[y-10:y+11,x-9:x+9] = (66,105,137)
        self.assertEqual(len(locked_rows(frame)), 12)
        rt, show = Mock(stopped=False), Mock()
        rt.capture.return_value = frame
        for pending in (False, True):
            self.assertEqual(list(scan_catalog(rt, Mock(), lambda _: True, Mock(), pending, show)), [])
        self.assertTrue(all(c.args[1] == 50 for c in rt.click.call_args_list))
        self.assertTrue(any("等级锁定" in c.args[0] for c in show.call_args_list))

    def test_startup_prompt_waits_without_input_and_resumes(self):
        rt, show = Mock(stopped=False), Mock()
        rt.capture.side_effect = ["world", "world", "catalog"]
        prompt = lambda f: "等待进入烹饪界面" if f == "world" else ""
        self.assertTrue(wait_for_cooking(rt, show, prompt))
        self.assertEqual(show.call_count, 2)
        rt.log.assert_called_once()
        rt.click.assert_not_called()
        rt.press_key.assert_not_called()
        rt.swipe.assert_not_called()
        rt.stopped = True
        self.assertFalse(wait_for_cooking(rt, show, prompt))

    def test_recognizes_scroll_thumb_without_confusing_track(self):
        frame = np.full((720, 1280, 3), (212, 234, 236), dtype=np.uint8)
        frame[209:658, 385] = (204, 225, 228)
        self.assertIsNone(inventory_thumb(frame))
        frame[209:312, 385] = (184, 207, 212)
        self.assertEqual(inventory_thumb(frame), (209, 311))

    @staticmethod
    def inventory_frame(y):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        frame[209:657, 385] = (204, 225, 228)
        frame[y:y+93, 385] = (184, 207, 212)
        return frame

    def test_free_inventory_settles_at_shorter_track_without_extra_scroll(self):
        def frame(y, height=216):
            image = np.zeros((720, 1280, 3), dtype=np.uint8)
            image[137:617, 385] = (204, 225, 228)
            image[y:y+height, 385] = (184, 207, 212)
            return image

        rt = Mock(stopped=False)
        capture = Mock(side_effect=[frame(265), frame(393), frame(425, 191), frame(400)])
        pages = list(inventory_pages(rt, capture, frame(137), True))
        self.assertEqual([inventory_thumb(f)[0] for f in pages], [137, 265, 393, 400])
        self.assertEqual(rt.scroll.call_count, 3)
        rt.swipe.assert_not_called()

    def test_persistent_thumb_distortion_still_stops(self):
        start = self.inventory_frame(209)
        short = start.copy()
        short[280:302, 385] = (204, 225, 228)
        with self.assertRaisesRegex(InventoryStalled, "异常变化"):
            list(inventory_pages(Mock(stopped=False), Mock(return_value=short), start, False))

    def test_inventory_scrolls_until_bottom_and_rewinds(self):
        rt = Mock(stopped=False)
        frames = [self.inventory_frame(y) for y in (209, 275, 356, 420, 490, 564)]
        pages = list(inventory_pages(rt, Mock(side_effect=frames), frames[1], False))
        self.assertEqual([inventory_thumb(f)[0] for f in pages], [209, 275, 356, 420, 490, 564])
        self.assertEqual([c.kwargs["steps"] for c in rt.scroll.call_args_list], [8] + [4]*5)
        self.assertEqual([c.kwargs["dy"] for c in rt.scroll.call_args_list], [120] + [-120]*5)

    @patch("maapetit.agent.action.recipe_explore.native_inventory_input", return_value=True)
    def test_stuck_inventory_does_not_report_missing(self, native):
        rt = Mock(stopped=False)
        start = self.inventory_frame(209)
        hover = start.copy()
        hover[300:350, 150:200] = 255
        with self.assertRaisesRegex(InventoryStalled, "未滚动"):
            list(inventory_pages(rt, Mock(return_value=hover), start, False))
        native.assert_called_once()
        self.assertEqual(rt.swipe.call_count, 2)

    @patch("maapetit.agent.action.recipe_explore.native_inventory_input", return_value=True)
    def test_windows_retry_when_wheel_ignored(self, native):
        rt = Mock(stopped=False)
        start, end = self.inventory_frame(209), self.inventory_frame(250)
        capture = Mock(side_effect=[start, start, end])
        pages = inventory_pages(rt, capture, start, False)
        self.assertIs(next(pages), start)
        self.assertIs(next(pages), end)
        native.assert_called_once()

    def test_inventory_jump_is_not_a_complete_search(self):
        with self.assertRaisesRegex(InventoryStalled, "跨度过大"):
            list(inventory_pages(Mock(stopped=False), Mock(return_value=self.inventory_frame(564)),
                                 self.inventory_frame(209), False))

    def test_closes_appliance_menu_before_selecting_ingredients(self):
        import cv2
        closed = np.zeros((720, 1280, 3), dtype=np.uint8)
        opened = closed.copy()
        cv2.circle(opened, (891, 519), 14, (80, 212, 254), -1)
        rt = Mock()
        self.assertTrue(prepare_appliance(rt, Mock(side_effect=[opened, closed]), lambda _: ["烤箱"], "oven"))
        rt.click.assert_called_once_with(827, 666)
        self.assertFalse(prepare_appliance(rt, lambda: opened, lambda _: ["烤箱"], "oven"))

    @staticmethod
    def _draw_bright_card(frame, x, y, *, pending=False):
        frame[y:y+143, x:x+120] = (224, 248, 254)
        frame[y+7:y+135, x+6:x+114] = (187, 181, 132)
        if pending:
            frame[y+109:y+133, x+8:x+102] = (157, 168, 80)

    @staticmethod
    def _draw_dimmed_card(frame, x, y, *, locked=False, icon_color=(120, 120, 110)):
        frame[y:y+143, x:x+121] = (147, 156, 159)
        frame[y+7:y+118, x+7:x+114] = icon_color
        if locked:
            cx, cy = x + 62, y + 64
            frame[cy-10:cy+11, cx-9:cx+9] = (66, 105, 137)

    def test_catalog_cards_recognizes_dimmed_mastered_cards_but_excludes_padlocks_and_noise(self):
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        # Top-left bright card clipped at top edge (too short to be complete, like issue #798 screen 7).
        frame[90:185, 40:158] = (224, 248, 254)
        # Row 2: col 1 dimmed mastered, col 2 dimmed level-locked (has padlock), col 3 dimmed mastered.
        self._draw_dimmed_card(frame, 37, 196)
        self._draw_dimmed_card(frame, 168, 196, locked=True)
        self._draw_dimmed_card(frame, 300, 196)
        # Row 3: irregular grey blobs (misaligned and column-aligned with broken rim) must be ignored.
        frame[360:502, 110:230] = (147, 156, 159)
        frame[360:370, 120:220] = (40, 40, 40)
        frame[360:503, 300:421] = (147, 156, 159)
        frame[360:366, 320:380] = (40, 40, 40)

        # Default catalog_cards() returns only bright cards; include_dimmed=True adds dimmed mastered cards.
        self.assertEqual(catalog_cards(frame), [])
        self.assertEqual(catalog_cards(frame, include_dimmed=True), [(97, 260, False), (360, 260, False)])
        self.assertEqual(len(locked_rows(frame)), 1)

        # Bright and dimmed cards coexist without duplicating the bright card.
        mixed = np.zeros((720, 1280, 3), dtype=np.uint8)
        self._draw_bright_card(mixed, 37, 92)
        self._draw_dimmed_card(mixed, 37, 296)
        self._draw_dimmed_card(mixed, 300, 296)
        self.assertEqual(catalog_cards(mixed), [(97, 156, False)])
        self.assertEqual(
            catalog_cards(mixed, include_dimmed=True),
            [(97, 156, False), (97, 360, False), (360, 360, False)],
        )

    @patch("maapetit.agent.action.recipe_explore.shift_catalog")
    def test_dimmed_catalog_tracks_movement_settlement_and_walk_without_thumb(self, shift):
        page1 = np.zeros((720, 1280, 3), dtype=np.uint8)
        self._draw_dimmed_card(page1, 37, 196, icon_color=(120, 110, 90))
        self._draw_dimmed_card(page1, 300, 196, icon_color=(90, 120, 110))
        page1_bg = page1.copy()
        page1_bg[400:600, 40:400] = 110

        page2 = np.zeros((720, 1280, 3), dtype=np.uint8)
        self._draw_dimmed_card(page2, 37, 260, icon_color=(70, 95, 130))
        self._draw_dimmed_card(page2, 300, 260, icon_color=(130, 80, 100))

        self.assertFalse(catalog_moved(page1, page1_bg, True))
        self.assertTrue(catalog_moved(page1, page2, True))
        self.assertFalse(category_locked(page1, lambda *_: ["烹饪能力达到8级后解锁"]))

        # settled_catalog waits until dimmed card positions stop shifting even without a thumb.
        rt = Mock(stopped=False)
        capture = Mock(side_effect=[page2, page2])
        self.assertIs(settled_catalog(rt, capture, page1), page2)
        self.assertEqual(capture.call_count, 2)

        # Distinct all-dimmed pages walk cleanly; repeated all-dimmed pages raise a cycle stall.
        shift.side_effect = [page2, None]
        self.assertEqual(len(list(catalog_walk(Mock(stopped=False), lambda: page2, page1, True))), 2)
        shift.side_effect = [page1, None]
        with self.assertRaisesRegex(InventoryStalled, "重复页面"):
            list(catalog_walk(Mock(stopped=False), lambda: page1, page1, True))

        # Mid-track thumb with dimmed cards still catches a stalled scroll before the edge.
        stalled = self.catalog_position(300)
        self._draw_dimmed_card(stalled, 37, 196)
        shift.side_effect = [None]
        with self.assertRaisesRegex(InventoryStalled, "未到边界"):
            list(catalog_walk(Mock(stopped=False), lambda: stalled, stalled, True))

    @patch("maapetit.agent.action.recipe_explore.CATALOG_TABS", (("招牌", "signature", 282),))
    @patch("maapetit.agent.action.recipe_explore.settled_catalog", side_effect=lambda rt, capture, frame: frame)
    @patch("maapetit.agent.action.recipe_explore.catalog_walk")
    def test_scan_catalog_completes_on_dimmed_tail_page_without_clicking_dimmed_cards(self, walk, settle):
        tail = self.catalog_position(517)
        # Clipped top pending card + two dimmed mastered cards + one dimmed padlock card.
        tail[90:185, 40:158] = (224, 248, 254)
        self._draw_dimmed_card(tail, 37, 196)
        self._draw_dimmed_card(tail, 168, 196, locked=True)
        self._draw_dimmed_card(tail, 300, 196)

        # Both pending=True (batch unlock) and pending=False (full catalog) complete without stalling
        # and never click dimmed mastered or locked cards.
        for pending in (True, False):
            rt, vision, show = Mock(stopped=False), Mock(), Mock()
            rt.capture.return_value = tail
            walk.side_effect = [[tail], [tail]]
            records, missed = {}, []
            names = list(scan_catalog(
                rt, vision, lambda _: True, Mock(), pending, show, records=records, missed=missed,
            ))
            self.assertEqual(names, [])
            self.assertEqual(records, {})
            self.assertEqual(missed, [])
            self.assertEqual([c.args for c in rt.click.call_args_list], [(282, 50)])

        # On a mixed page, bright cards are still clicked and scanned normally while dimmed cards are skipped.
        for pending, expected_name in ((False, "亮卡菜"), (True, "待掌握菜")):
            mixed = self.catalog_position(517)
            self._draw_bright_card(mixed, 37, 92, pending=pending)
            self._draw_dimmed_card(mixed, 37, 296)
            self._draw_dimmed_card(mixed, 168, 296, locked=True)
            self._draw_dimmed_card(mixed, 300, 296)
            state = {"clicked": None}
            rt, vision, show = Mock(stopped=False), Mock(), Mock()
            vision.detect_explore_button.return_value = object() if pending else None
            vision.detect_cook_button.return_value = None if pending else object()

            def click(x, y, **kwargs):
                if y != 50:
                    state["clicked"] = (x, y)
                return True

            def capture(base=mixed):
                cur = base.copy()
                if state["clicked"] is not None:
                    x, y = state["clicked"]
                    cur[y-52:y+36, x-66:x-58] = cur[y-52:y+36, x+59:x+67] = (50, 120, 180)
                return cur

            rt.click.side_effect = click
            rt.capture.side_effect = capture
            walk.side_effect = [[mixed], [mixed]]
            records, missed = {}, []
            names = list(scan_catalog(
                rt, vision, lambda _: True, lambda _: expected_name, pending, show,
                records=records, missed=missed,
            ))
            self.assertEqual(names, [expected_name])
            self.assertEqual(records, {expected_name: pending})
            self.assertEqual(missed, [])
            self.assertEqual([c.args for c in rt.click.call_args_list if c.args[1] != 50], [(97, 156)])

    def test_unsupported_reason_distinguishes_quality_cap_rare_consent_and_unlock(self):
        recipes = {r["name"]: r for r in json.loads((ROOT / "resource/data/cuisine_recipes.json").read_text(encoding="utf-8"))}
        slots = json.loads((ROOT / "resource/data/cuisine_slot_items.json").read_text(encoding="utf-8"))
        unlocks = json.loads((ROOT / "resource/data/cuisine_unlocks.json").read_text(encoding="utf-8"))

        def make_session(params):
            session = _ExploreSession(Mock(stopped=False), params, Mock())
            session.recipes = recipes
            session.slots = slots
            session.unlocks = unlocks
            return session

        # confirm_rare=True but max_quality=blue (issue #798 user configuration)
        s_blue = make_session({"mode": "current", "max_quality": "blue", "confirm_rare": True})
        reason_blue = s_blue.unsupported_reason("蒜香流心奶面包")
        self.assertIsNotNone(reason_blue)
        self.assertIn("需要紫色食材", reason_blue)
        self.assertIn("当前「食材品质上限」为蓝色", reason_blue)
        self.assertNotIn("未开启", reason_blue)
        self.assertFalse(s_blue.supported("蒜香流心奶面包"))

        # max_quality=purple but confirm_rare=False on purple dish
        s_no_rare = make_session({"mode": "current", "max_quality": "purple", "confirm_rare": False})
        reason_no_rare = s_no_rare.unsupported_reason("蒜香流心奶面包")
        self.assertIsNotNone(reason_no_rare)
        self.assertIn("需要紫色食材", reason_no_rare)
        self.assertIn("未开启「允许自动消耗紫色及以上食材」", reason_no_rare)
        self.assertIn("当前实际上限：蓝色", reason_no_rare)

        # max_quality=purple and confirm_rare=False on gold dish must report configured limit (purple), not clamped (blue)
        reason_purple_gold = s_no_rare.unsupported_reason("梦幻奇迹蒜龙虾")
        self.assertIsNotNone(reason_purple_gold)
        self.assertIn("需要金色食材", reason_purple_gold)
        self.assertIn("当前「食材品质上限」为紫色且未开启「允许自动消耗紫色及以上食材」", reason_purple_gold)
        self.assertNotIn("为蓝色", reason_purple_gold)

        # max_quality=gold and confirm_rare=False on gold dish
        s_gold_no_rare = make_session({"mode": "current", "max_quality": "gold", "confirm_rare": False})
        reason_gold_no_rare = s_gold_no_rare.unsupported_reason("梦幻奇迹蒜龙虾")
        self.assertIsNotNone(reason_gold_no_rare)
        self.assertIn("需要金色食材", reason_gold_no_rare)
        self.assertIn("未开启「允许自动消耗紫色及以上食材」", reason_gold_no_rare)
        self.assertIn("当前实际上限：蓝色", reason_gold_no_rare)

        # max_quality=blue and confirm_rare=False on purple & gold dishes
        s_both = make_session({"mode": "current", "max_quality": "blue", "confirm_rare": False})
        reason_blue_purple = s_both.unsupported_reason("蒜香流心奶面包")
        self.assertIsNotNone(reason_blue_purple)
        self.assertIn("需要紫色食材", reason_blue_purple)
        self.assertIn("当前「食材品质上限」为蓝色且未开启「允许自动消耗紫色及以上食材」", reason_blue_purple)
        reason_gold = s_both.unsupported_reason("梦幻奇迹蒜龙虾")
        self.assertIsNotNone(reason_gold)
        self.assertIn("需要金色食材", reason_gold)
        self.assertIn("当前「食材品质上限」为蓝色且未开启「允许自动消耗紫色及以上食材」", reason_gold)

        # max_quality=purple and confirm_rare=True on gold dish -> quality cap only
        s_ok = make_session({"mode": "current", "max_quality": "purple", "confirm_rare": True})
        reason_purple_only = s_ok.unsupported_reason("梦幻奇迹蒜龙虾")
        self.assertIsNotNone(reason_purple_only)
        self.assertIn("需要金色食材", reason_purple_only)
        self.assertIn("当前「食材品质上限」为紫色", reason_purple_only)
        self.assertNotIn("未开启", reason_purple_only)

        # ordinary_only=True overrides max_quality to white
        s_ordinary = make_session({"mode": "current", "max_quality": "gold", "confirm_rare": True, "ordinary_only": True})
        reason_ordinary = s_ordinary.unsupported_reason("蒜香流心奶面包")
        self.assertIsNotNone(reason_ordinary)
        self.assertIn("需要紫色食材", reason_ordinary)
        self.assertIn("当前「食材品质上限」为白色", reason_ordinary)
        self.assertNotIn("未开启", reason_ordinary)

        # confirm_rare=True and max_quality=purple -> supported on purple dish
        self.assertIsNone(s_ok.unsupported_reason("蒜香流心奶面包"))
        self.assertTrue(s_ok.supported("蒜香流心奶面包"))

        # Neighbor recipe unlock
        neighbor = next(name for name, u in unlocks.items() if "邻友" in u and name in recipes)
        self.assertIn("需先获取食谱", s_ok.unsupported_reason(neighbor))

        # Incomplete metadata
        s_missing = make_session({"mode": "current", "max_quality": "purple", "confirm_rare": True})
        s_missing.slots = {k: v for k, v in slots.items() if k != "蒜香流心奶面包"}
        self.assertIn("配方或解锁资料尚不完整", s_missing.unsupported_reason("蒜香流心奶面包"))
