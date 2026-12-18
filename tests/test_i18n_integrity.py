from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
TRANSLATABLE_FIELDS = {"welcome", "description", "contact", "label", "pattern_msg", "min_filled_msg", "placeholder"}
LOCALE_ENTRY_RE = re.compile(
    # A locale may define several sibling fields on one line. Consume quoted
    # values whole so braces and commas in translations stay inside the value.
    r"""(?:^|(?<=[{,]))[ \t]*(?:(?P<key>[\w$]+|"[\w$]+"|'[\w$]+'):\s*"""
    r"""(?:(?P<object>\{)|(?P<value>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"))"""
    r""")|(?P<end>\})(?=,|[ \t]*$)""",
    re.MULTILINE,
)
INTERPOLATION_RE = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")


def _client_locale_placeholders(locale: str) -> dict[str, list[str]]:
    return {key: sorted(INTERPOLATION_RE.findall(value)) for key, value in _client_locale_values(locale).items()}


def _client_locale_values(locale: str) -> dict[str, str]:
    source = (ROOT / f"client/src/i18n/locales/{locale}.ts").read_text(encoding="utf-8")
    # Include the notification namespace spread into the main locale object.
    if "...notifications," in source:
        module = ROOT / f"client/src/i18n/locales/notifications/{locale}.ts"
        fields = module.read_text(encoding="utf-8").strip().removeprefix("export default {").removesuffix("};")
        source = source.replace("...notifications,", fields)
    return _locale_fields(source)


def _locale_fields(source: str) -> dict[str, str]:
    path: list[str] = []
    translations: dict[str, str] = {}
    # The locale modules contain nested objects with string leaves.
    for entry in LOCALE_ENTRY_RE.finditer(source):
        if entry["end"]:
            if path:
                path.pop()
            continue
        key = entry["key"].strip("'\"")
        if entry["object"]:
            path.append(key)
        else:
            translations[".".join([*path, key])] = entry["value"]
    return translations


def _read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def _collect_dollar_keys(node, found: set[str], raw_cjk: list[tuple[str, str]], path: str = ""):
    if isinstance(node, list):
        for idx, item in enumerate(node):
            _collect_dollar_keys(item, found, raw_cjk, f"{path}[{idx}]")
    elif isinstance(node, dict):
        for key, value in node.items():
            sub_path = f"{path}.{key}" if path else key
            if isinstance(value, str) and key in TRANSLATABLE_FIELDS:
                if value.startswith("$"):
                    found.add(value[1:])
                elif CJK_RE.search(value):
                    raw_cjk.append((sub_path, value))
            else:
                _collect_dollar_keys(value, found, raw_cjk, sub_path)


class I18nIntegrityTests(unittest.TestCase):
    def test_inline_fields_do_not_capture_following_siblings(self):
        fields = _locale_fields(
            'notification: { status: { ok: "OK, {{count}}", failed: "Failed" }, title: "Title" },'
        )
        self.assertEqual(
            fields,
            {
                "notification.status.ok": '"OK, {{count}}"',
                "notification.status.failed": '"Failed"',
                "notification.title": '"Title"',
            },
        )

    def test_client_locales_match_keys_and_interpolations(self):
        reference = _client_locale_placeholders("zh-CN")
        self.assertIn("logs.messages.scheduleStarted", reference)
        for locale in ("en-US", "zh-TW", "ja-JP", "ko-KR"):
            with self.subTest(locale=locale):
                actual = _client_locale_placeholders(locale)
                self.assertSetEqual(set(actual), set(reference))
                differences = {key: actual[key] for key in reference if actual[key] != reference[key]}
                self.assertEqual(differences, {}, "Interpolation placeholders differ from zh-CN")

    def test_community_client_locales_keep_interpolations(self):
        # Community-maintained locales may lag behind: missing keys fall back to en-US at runtime,
        # so only the keys they do translate must keep zh-CN's interpolation placeholders.
        reference = _client_locale_placeholders("zh-CN")
        for locale in ("vi-VN",):
            with self.subTest(locale=locale):
                actual = _client_locale_placeholders(locale)
                differences = {key: value for key, value in actual.items() if key in reference and value != reference[key]}
                self.assertEqual(differences, {}, "Interpolation placeholders differ from zh-CN")
                orphans = sorted(set(actual) - set(reference))
                self.assertEqual(orphans, [], "Keys missing from zh-CN (typo or removed key)")
                values = _client_locale_values(locale)
                cjk = {key: value for key, value in values.items() if CJK_RE.search(value)}
                self.assertEqual(cjk, {}, "Untranslated Chinese text in a community locale")

    def test_interface_languages_complete_and_clean(self):
        interface = _read_json(ROOT / "interface.json")
        languages = interface.get("languages")
        self.assertIsInstance(languages, dict)
        self.assertIn("zh_cn", languages)
        self.assertIn("en_us", languages)

        zh = _read_json(ROOT / languages["zh_cn"])
        en = _read_json(ROOT / languages["en_us"])

        self.assertEqual(set(zh.keys()), set(en.keys()), "zh_cn and en_us key sets must match")

        expected_codes = ("zh_cn", "zh_tw", "en_us", "ja_jp", "ko_kr", "vi_vn")
        for code in expected_codes:
            self.assertIn(code, languages, f"Missing interface language mapping: {code}")
        mapped_paths = [languages[code] for code in expected_codes]
        self.assertEqual(
            len(set(mapped_paths)),
            len(mapped_paths),
            f"Each interface language must map to its own resource file: {languages}",
        )

        # zh_tw / ja_jp / ko_kr / vi_vn may lag behind newly added keys (client falls back to zh_cn / en_us),
        # so enforce distinct welcome messages, valid non-orphan keys, no simplified residue in zh_tw,
        # and no unexpected CJK in ko_kr / vi_vn.
        strictly_simplified = re.compile(
            r"[认设网标络识图录帐号萤机义链缓时单队调试贴导创过户务显盘统软进绪视频弹钮选区运径启闭实块内线数据环变码赞关词检测获联鉴签饥饿筑墙别闲酱库来欢项]"
        )
        # Strip inline code / paths / URLs before checking simplified residue.
        protected_span = re.compile(r"%USERPROFILE%[^\s`\"'）)》」]*|`[^`\n]+`|https?://[^\s)\"'>]+")
        welcome_texts = {"zh_cn": zh["interface.welcome"], "en_us": en["interface.welcome"]}
        extra_locales: dict[str, dict[str, str]] = {}
        for code in ("zh_tw", "ja_jp", "ko_kr", "vi_vn"):
            loc = _read_json(ROOT / languages[code])
            extra_locales[code] = loc
            self.assertIn("interface.welcome", loc, f"Missing interface.welcome in {code}.json")
            welcome_texts[code] = loc["interface.welcome"]
            if code == "zh_tw":
                simp_in_zh_tw = {
                    k: strictly_simplified.findall(protected_span.sub("", v))
                    for k, v in loc.items()
                    if strictly_simplified.search(protected_span.sub("", v))
                }
                self.assertEqual(
                    simp_in_zh_tw,
                    {},
                    f"Unexpected simplified Chinese characters in zh_tw.json: {simp_in_zh_tw}",
                )
            if code in ("ko_kr", "vi_vn"):
                cjk_in_loc = {k: v for k, v in loc.items() if CJK_RE.search(v)}
                self.assertEqual(cjk_in_loc, {}, f"Unexpected CJK characters in {code}.json: {cjk_in_loc}")

        self.assertEqual(
            len(set(welcome_texts.values())),
            len(welcome_texts),
            "Each interface language must provide a distinct interface.welcome message",
        )

        cjk_in_en = {k: v for k, v in en.items() if CJK_RE.search(v)}
        self.assertEqual(cjk_in_en, {}, f"Unexpected CJK characters in en_us.json: {cjk_in_en}")

        referenced: set[str] = set()
        raw_cjk: list[tuple[str, str]] = []
        _collect_dollar_keys(interface, referenced, raw_cjk, "interface.json")
        for imported in interface.get("import", []):
            _collect_dollar_keys(_read_json(ROOT / imported), referenced, raw_cjk, imported)

        self.assertEqual(raw_cjk, [], f"Untranslated CJK text in interface/tasks/options: {raw_cjk}")
        missing_zh = referenced - set(zh.keys())
        missing_en = referenced - set(en.keys())
        unused_zh = set(zh.keys()) - referenced
        self.assertEqual(missing_zh, set(), f"Missing keys in zh_cn.json: {sorted(missing_zh)}")
        self.assertEqual(missing_en, set(), f"Missing keys in en_us.json: {sorted(missing_en)}")
        self.assertEqual(unused_zh, set(), f"Unused keys in zh_cn.json: {sorted(unused_zh)}")
        for code, loc in extra_locales.items():
            unused = set(loc.keys()) - referenced
            self.assertEqual(unused, set(), f"Unused keys in {code}.json (typo or removed key): {sorted(unused)}")

    def test_cuisine_recipes_en_covers_all_dishes(self):
        recipes = _read_json(ROOT / "resource/data/cuisine_recipes.json")

        en_src = (ROOT / "client/src/utils/cuisineRecipesEn.ts").read_text(encoding="utf-8")
        missing_names = [r["name"] for r in recipes if f"'{r['name']}':" not in en_src]
        self.assertEqual(missing_names, [], f"Missing English dish names: {missing_names}")

        missing_notes = sorted({r["note"] for r in recipes if r["note"] and f"'{r['note']}':" not in en_src})
        self.assertEqual(missing_notes, [], f"Missing English recipe notes: {missing_notes}")

        missing_buffs = sorted({r["buffLabel"] for r in recipes if r["buffLabel"] and f"'{r['buffLabel']}':" not in en_src})
        self.assertEqual(missing_buffs, [], f"Missing English buff labels: {missing_buffs}")

        missing_slots = sorted({
            slot["label"]
            for r in recipes
            for slot in r["ingredients"]
            if f"'{slot['label']}':" not in en_src
        })
        self.assertEqual(missing_slots, [], f"Missing English slot labels: {missing_slots}")

        missing_tags = sorted({
            tag
            for r in recipes
            for tag in r["tags"]
            if f"'{tag}':" not in en_src
        })
        self.assertEqual(missing_tags, [], f"Missing English tag labels: {missing_tags}")

        ids = [r["id"] for r in recipes]
        self.assertEqual(len(ids), len(set(ids)), "Duplicate recipe IDs found")
        self.assertEqual(
            [r["name"] for r in recipes if r["stamina"] is None],
            [],
            "All recipes should have confirmed stamina values",
        )
        self.assertEqual(
            [r["name"] for r in recipes if "price" in r],
            [],
            "Recipes should derive material cost dynamically instead of hardcoding static price",
        )
        self.assertEqual(
            [
                r["name"]
                for r in recipes
                if r.get("buffChance") is not None
                and (not isinstance(r["buffChance"], int) or not (1 <= r["buffChance"] <= 100))
            ],
            [],
            "Buff chances must be null or integer percentages between 1 and 100",
        )

if __name__ == "__main__":
    unittest.main()
