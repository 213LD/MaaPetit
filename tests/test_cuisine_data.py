"""料理材料价与做菜可用食材表的数据完整性测试。

覆盖三份数据之间的一致性：
- resource/data/material_prices.json（材料价格目录）
- resource/data/cooking_ingredients.json（49 个槽位标签的做菜可用食材表）
- resource/data/cuisine_recipes.json 中的共享菜谱槽位定义（accepts / quality）
以及作物价格与 cropPlantingData.ts 的交叉核对。
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CREATURE_CATEGORIES = ("aquatic", "coastal", "terrestrial")


def _read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _load_recipes() -> list[dict]:
    return _read_json(ROOT / "resource/data/cuisine_recipes.json")


class CuisineDataTests(unittest.TestCase):
    def setUp(self):
        self.items = _read_json(ROOT / "resource/data/material_prices.json")["items"]
        self.by_id = {item["id"]: item for item in self.items}
        self.slots = _read_json(ROOT / "resource/data/cooking_ingredients.json")["slots"]

    def test_material_prices_dataset_integrity(self):
        self.assertGreater(len(self.items), 500)
        self.assertEqual(len(self.by_id), len(self.items), "Duplicate material id found")

        for item in self.items:
            sell_prices = item["sellPrices"]
            if item["category"] in CREATURE_CATEGORIES:
                self.assertEqual(
                    len(sell_prices), 3, f"Creature must have 3 star prices: {item['name']}"
                )
                self.assertTrue(0 < sell_prices[0] <= sell_prices[1] <= sell_prices[2])
            else:
                self.assertEqual(
                    len(sell_prices), 1, f"Non-creature must have 1 base price: {item['name']}"
                )
                self.assertGreater(sell_prices[0], 0)
            self.assertRegex(
                item.get("pinyin", ""), r"^[a-z]+$", f"Missing/invalid pinyin for {item['name']}"
            )
            self.assertRegex(
                item.get("pinyinInitials", ""),
                r"^[a-z]+$",
                f"Missing/invalid pinyin initials for {item['name']}",
            )

        for shop_item_id in (2000050, 2000051, 2000052):
            self.assertEqual(self.by_id[shop_item_id].get("buyPrice"), 10)

    def test_cooking_ingredient_table_integrity(self):
        self.assertEqual(len(self.slots), 49, "Cooking ingredient table must cover all 49 slot tags")
        for tag, slot_def in self.slots.items():
            ids = slot_def["materialIds"]
            self.assertGreater(len(ids), 0, f"Empty cooking slot: {tag}")
            for mid in ids:
                self.assertIn(mid, self.by_id, f"Cooking slot {tag} references unknown material: {mid}")
                self.assertIn(
                    tag,
                    self.by_id[mid].get("cookingTags") or [],
                    f"Cooking slot {tag} includes material {mid} without that tag",
                )
            min_cost = min(
                self.by_id[mid].get("buyPrice", self.by_id[mid]["sellPrices"][0]) for mid in ids
            )
            self.assertGreater(min_cost, 0, f"Cooking slot {tag} has non-positive min cost")

        for tag in ("any_fruit", "any_veg", "flower"):
            categories = {self.by_id[mid]["category"] for mid in self.slots[tag]["materialIds"]}
            self.assertNotIn("crop", categories, f"Cooking slot {tag} must not include grown crops")
        for tag in ("wheat", "rice", "any_grain"):
            categories = {self.by_id[mid]["category"] for mid in self.slots[tag]["materialIds"]}
            self.assertEqual(categories, {"crop"}, f"Cooking slot {tag} must use normal crops")
        self.assertEqual(self.slots["meat"]["materialIds"], [2000050])
        self.assertEqual(self.slots["egg"]["materialIds"], [2000051])
        self.assertEqual(self.slots["milk"]["materialIds"], [2000052])

    def test_recipe_slots_match_ingredient_table_and_candidates(self):
        """菜谱槽位与食材表/下拉候选的三方一致性。"""
        recipes = _load_recipes()
        accepts = {tag for r in recipes for slot in r["ingredients"] for tag in slot["accepts"]}
        self.assertEqual(accepts, set(self.slots), "Recipe accepts tags must match the table keys")

        tagged = [
            item
            for item in self.items
            if item.get("cookingTags") and len(item["cookingTags"]) > 0
        ]

        def dropdown_ids(slot: dict) -> set[int]:
            min_quality = 0
            if slot["quality"] == "purple":
                min_quality = 2
            elif slot["quality"] == "gold":
                min_quality = 3
            return {
                item["id"]
                for item in tagged
                if item["quality"] >= min_quality
                and any(tag in item["cookingTags"] for tag in slot["accepts"])
            }

        def pricing_ids(slot: dict) -> set[int]:
            if slot["quality"] != "normal":
                # 紫/金槽：计价候选与下拉候选一致（按最低品质要求过滤）
                return dropdown_ids(slot)
            return {
                mid for tag in slot["accepts"] for mid in self.slots[tag]["materialIds"]
            }

        for recipe in recipes:
            for slot in recipe["ingredients"]:
                pricing = pricing_ids(slot)
                dropdown = dropdown_ids(slot)
                if slot["quality"] == "normal":
                    self.assertLessEqual(
                        pricing,
                        dropdown,
                        f"{recipe['name']}: pricing candidates must be selectable in the dropdown",
                    )
                else:
                    self.assertEqual(
                        pricing,
                        dropdown,
                        f"{recipe['name']}: purple/gold slot pricing must equal dropdown candidates",
                    )
                self.assertGreater(len(pricing), 0, f"{recipe['name']}: empty pricing candidates")

    def test_crop_prices_match_planting_data(self):
        crop_ts = (ROOT / "client/src/utils/cropPlantingData.ts").read_text(encoding="utf-8")
        crop_matches = re.findall(
            r'"(?:id|fruitId)":\s*(\d+),\s*\n\s*"name":\s*"([^"]+)"[\s\S]{0,260}?"price":\s*(\d+)',
            crop_ts,
        )
        self.assertGreater(len(crop_matches), 200)
        for sid, name, price in crop_matches:
            iid, expected = int(sid), int(price)
            self.assertIn(iid, self.by_id, f"Crop item missing in material_prices.json: {iid} {name}")
            self.assertEqual(
                self.by_id[iid]["sellPrices"][0],
                expected,
                f"Price mismatch for {iid} {name}",
            )


if __name__ == "__main__":
    unittest.main()
