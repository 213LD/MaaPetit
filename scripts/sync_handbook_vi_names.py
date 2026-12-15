"""Sync Vietnamese handbook names from the gameta.gg Petit Planet wiki.

Builds ``client/src/data/handbook/viNames.json``: a ``zh-CN name -> Vietnamese name``
lookup for neighbors, fish, bugs, shore creatures, crops, flowers and recipes,
plus Vietnamese flower family names keyed by the client's ``FlowerFamilyId``.

Also builds ``client/src/data/aggregatorViNames.json`` for the community market:
furniture, clothes, outfits, trees and materials (kept separate so the handbook
bundle stays small).

Entries are paired across locales by gameta's per-item URL slug, then matched to
the offline handbook data by Simplified Chinese name (falling back to English).

Usage: uv run --no-project python scripts/sync_handbook_vi_names.py
"""

from __future__ import annotations

import html
import json
import re
import time
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
HANDBOOK = ROOT / "client" / "src" / "data" / "handbook"
CACHE = ROOT / ".build" / "gameta"
OUTPUT = HANDBOOK / "viNames.json"
MARKET_OUTPUT = ROOT / "client" / "src" / "data" / "aggregatorViNames.json"
BASE = "https://gameta.gg/petit-planet"
CATEGORIES = ("neighbors", "fish", "bugs", "shore-creatures", "crops", "flowers", "recipes")
MARKET_CATEGORIES = ("outfits", "trees")
MARKET_DATA = ("furniture", "clothes", "materials", "fsets")
LOCALES = {"vi": "vi/", "zh": "zh-hans/", "en": ""}
ALT_PREFIX = {"vi": "Petit Planet ", "zh": "星布谷地 "}
FLOWER_GUIDES = {"breeding", "hair-dye"}
# gameta flower slug -> client FlowerFamilyId (client/src/utils/flowerHybrid.ts)
FLOWER_FAMILY_IDS = {
    "lily": "lily",
    "king-protea": "king_protea",
    "bellflower": "bellflower",
    "amaryllis": "amaryllis",
    "sunflower": "sunflower",
    "daisy": "daisy",
    "mooncycle-rose": "moon_rose",
    "dwarf-dahlia": "dahlia",
    "purple-stock": "violet",
    "canna": "canna",
    "moss-rose": "portulaca",
    "agapanthus": "agapanthus",
    "winter-adonis": "winter_adonis",
    "petunia": "petunia",
}
# The offline data shortens some Chinese flower family names inside variant names.
ZH_VARIANT_ALIASES = {"大花马齿苋": "马齿苋"}


def fetch(path: str, cache_name: str) -> str:
    cached = CACHE / cache_name
    if not cached.exists():
        cached.parent.mkdir(parents=True, exist_ok=True)
        request = urllib.request.Request(f"{BASE}/{path}", headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=30) as response:
            cached.write_bytes(response.read())
        time.sleep(1)
    return cached.read_text(encoding="utf-8")


def listing(category: str, locale: str) -> dict[str, str]:
    prefix = LOCALES[locale]
    page = fetch(f"{prefix}{category}/", f"{locale}-{category}.html")
    pattern = re.compile(rf'<a href="/petit-planet/{re.escape(prefix + category)}/([^/"]+)/"[^>]*>(.*?)</a>', re.S)
    names: dict[str, str] = {}
    headings: dict[str, str] = {}
    for slug, inner in pattern.findall(page):
        alt = re.search(r'alt="(?:Petit Planet|星布谷地) ([^"]+)"', inner)
        # Item tiles carry their name in the image alt; text-only links are category filters.
        if alt:
            names.setdefault(slug, html.unescape(alt.group(1)))
        elif "<" not in inner and inner.strip():
            headings.setdefault(slug, html.unescape(inner.strip()))
    if category == "flowers":
        # Flower families are grouped under a text heading; their first tile shows a colour variant.
        names.update({slug: name for slug, name in headings.items() if slug in names})
    return names


def data_chunks(names: tuple[str, ...]) -> dict[str, dict[str, str]]:
    """Locate gameta's bundled ``data/<locale>/<name>.json`` modules via the Nuxt entry chunks.

    Listing pages only server-render the first 100 items, so the full lists come from the JS chunks.
    Chunk hashes change on every gameta deploy; the mapping is re-read from the current bundle.
    """
    page = fetch(f"{LOCALES['vi']}furniture/", "vi-furniture.html")
    mapping: dict[str, str] = {}
    for entry in dict.fromkeys(re.findall(r"/petit-planet/_nuxt/([A-Za-z0-9_.-]+\.js)", page)):
        source = fetch(f"_nuxt/{entry}", f"js/{entry}")
        mapping.update(re.findall(r'"\.\./data/([a-z-]+/[a-z-]+)\.json":\(\)=>\w+\(\(\)=>import\(`\./([A-Za-z0-9_.-]+\.js)`', source))
    chunks: dict[str, dict[str, str]] = {}
    for locale, folder in (("vi", "vi"), ("zh", "zh-hans")):
        chunks[locale] = {}
        for name in names:
            chunk = mapping[f"{folder}/{name}"]
            chunks[locale][name] = fetch(f"_nuxt/{chunk}", f"js/{chunk}")
    return chunks


def chunk_names(source: str) -> dict[str, str]:
    """Map ``slug``/``id`` -> ``name`` for every innermost object literal in a data chunk."""
    names: dict[str, str] = {}
    # Innermost objects first (furniture list items), then objects holding one level of nested
    # objects (clothes carry ``where:{...}``), whose nested fields are ignored.
    innermost = re.findall(r"\{[^{}]*\}", source)
    one_level = [re.sub(r"\{[^{}]*\}", "", o[1:-1]) for o in re.findall(r"\{(?:[^{}]|\{[^{}]*\})*\}", source)]
    for obj in innermost + one_level:
        name = re.search(r"\bname:`([^`]+)`", obj)
        if not name:
            continue
        for key in re.findall(r"\b(?:slug:`([^`]+)`|id:(\d+))", obj):
            names.setdefault(key[0] or f"id:{key[1]}", name.group(1))
    return names


def market_names() -> dict[str, str]:
    by_zh: dict[str, str] = {}
    chunks = data_chunks(MARKET_DATA)
    for name in MARKET_DATA:
        zh_names = chunk_names(chunks["zh"][name])
        for key, vi in chunk_names(chunks["vi"][name]).items():
            if (zh := zh_names.get(key)) and re.search(r"[\u4e00-\u9fff]", zh):
                by_zh.setdefault(zh, vi)
    for category in MARKET_CATEGORIES:
        zh_names = listing(category, "zh")
        for slug, vi in listing(category, "vi").items():
            if zh := zh_names.get(slug):
                by_zh.setdefault(zh, vi)
    return by_zh
def page_leaves(page: str) -> list[str]:
    """Visible text nodes from the page heading onwards, in document order."""
    page = re.sub(r"<script.*?</script>|<style.*?</style>|<svg.*?</svg>|<!--.*?-->", "", page, flags=re.S)
    body = page[page.find("<h1") :]
    return [text for part in re.split(r"<[^>]+>", body) if (text := html.unescape(part).strip())]


def text_key(text: str) -> str:
    """Neighbor pages wrap quest titles in 《》 or “” inconsistently and prefix ability notes with ': '."""
    return re.sub(r"^[:：]\s*|[《》“”\"]", "", text).strip()


def neighbor_leaf_texts(slugs: list[str]) -> dict[str, str]:
    """Pair neighbor detail pages text node by text node (the vi and zh pages share one layout)."""
    pairs: dict[str, str] = {}
    for slug in slugs:
        vi = page_leaves(fetch(f"{LOCALES['vi']}neighbors/{slug}/", f"vi-neighbors-{slug}.html"))
        zh = page_leaves(fetch(f"{LOCALES['zh']}neighbors/{slug}/", f"zh-neighbors-{slug}.html"))
        if len(vi) != len(zh):
            raise ValueError(f"Neighbor page layout differs for {slug}: {len(vi)} vs {len(zh)}")
        for zh_text, vi_text in zip(zh, vi, strict=True):
            pairs.setdefault(text_key(zh_text), text_key(vi_text))
            # "碎钱 ×200" -> "Xu ×200": also keep the bare item name.
            zh_item, vi_item = (re.fullmatch(r"(.+?)\s*×\s*\d+", t) for t in (zh_text, vi_text))
            if zh_item and vi_item:
                pairs.setdefault(zh_item.group(1), vi_item.group(1))
    return pairs


# Reward prefixes as gameta words them elsewhere ("Thẻ Tạo" in neighbor bios, "Động Tác: ..." rewards).
STARSEA_REGIONS = ("hexia-zone-h83", "season-of-snowfall-hexia-zone-h84", "taffeh-zone-t31")
MAP_SUFFIX = {"vi": " Bản Đồ Biển Sao", "zh": " 星海地图"}


def starsea_names() -> dict[str, str]:
    """Islet, encounter islet and region names from gameta's Starsea map pages (same layout per locale)."""
    pairs: dict[str, str] = {}
    for slug in STARSEA_REGIONS:
        pages = {loc: fetch(f"{LOCALES[loc]}starsea-map/{slug}/", f"{loc}-starsea-{slug}.html") for loc in ("vi", "zh")}
        alts = {
            loc: [html.unescape(a).removesuffix(MAP_SUFFIX[loc]) for a in dict.fromkeys(re.findall(rf'alt="{re.escape(ALT_PREFIX[loc])}([^"]+)"', page))]
            for loc, page in pages.items()
        }
        # Encounter islets are only named in <em> captions under each neighbor.
        ems = {loc: [html.unescape(e) for e in re.findall(r"<em>([^<]+)</em>", page)] for loc, page in pages.items()}
        for kind, lists in (("images", alts), ("captions", ems)):
            if len(lists["vi"]) != len(lists["zh"]):
                raise ValueError(f"Starsea {kind} differ for {slug}: {len(lists['vi'])} vs {len(lists['zh'])}")
            for zh, vi in zip(lists["zh"], lists["vi"], strict=True):
                pairs.setdefault(zh, vi)
    return pairs


REWARD_PREFIXES = {"创想卡：": "Thẻ Tạo", "动作：": "Động Tác"}
# Community translations for neighbor texts gameta does not show (shared abilities, gift tags).
NEIGHBOR_TEXT_OVERRIDES = {
    "交换联络方式": "Trao Đổi Liên Lạc",
    "可在星湾查看友邻相关信息": "Có thể xem thông tin hàng xóm tại Vịnh Sao",
    "随心会面": "Gặp Gỡ Tùy Ý",
    "可在星湾邀请友邻来访": "Có thể mời hàng xóm ghé thăm tại Vịnh Sao",
    "邀请入住": "Mời Đến Ở",
    "可邀请友邻入住": "Có thể mời hàng xóm đến ở",
    "日常合影": "Chụp Ảnh Chung",
    "可与友邻一起合影": "Có thể chụp ảnh chung với hàng xóm",
    "推荐穿搭": "Gợi Ý Phối Đồ",
    "可为友邻推荐服饰穿搭": "Có thể gợi ý trang phục cho hàng xóm",
    "米友家装": "Trang Trí Nhà Cùng Bạn",
    "可通过米友家装帮助友邻装修": "Có thể giúp hàng xóm trang trí nhà",
    "邀约同行": "Rủ Đi Cùng",
    "可邀约友邻同行陪伴": "Có thể rủ hàng xóm đi cùng",
    "专属称号": "Danh Hiệu Riêng",
    "可获得友邻专属称号": "Có thể nhận danh hiệu riêng của hàng xóm",
    "传奇斗虫对战": "Trận Đấu Bọ Huyền Thoại",
    "可与伊佐奇进行斗虫对战": "Có thể đấu bọ với Isaki",
    "可在星球上布置蔬果作物园，让云果种植": "Có thể đặt Vườn Rau Quả trên hành tinh để Yunguo trồng trọt",
    "含水果": "Có trái cây",
    "含番茄": "Có cà chua",
    "含海鲜": "Có hải sản",
    "水果": "Trái cây",
    "鱼": "Cá",
    "花": "Hoa",
    "拖鞋": "Dép",
    "头戴物": "Đồ đội đầu",
    "肥料袋": "Túi phân bón",
    "神秘菜肴": "Món ăn bí ẩn",
    "赶海生物": "Sinh vật bờ biển",
}


def neighbor_texts(neighbors: list[dict[str, Any]], leaves: dict[str, str], names: dict[str, str]) -> tuple[dict[str, str], list[str]]:
    """Resolve every Chinese string the neighbor handbook shows; returns (translations, misses)."""

    def lookup(text: str) -> str | None:
        key = text_key(text).lstrip("#")
        if found := leaves.get(key) or names.get(key) or NEIGHBOR_TEXT_OVERRIDES.get(key):
            return found
        for prefix, label in REWARD_PREFIXES.items():
            if key.startswith(prefix) and (rest := lookup(key[len(prefix) :])):
                return f"{label}: {rest}"
        return None

    wanted: list[str] = []
    for neighbor in neighbors:
        wanted += [neighbor["nickname"], *neighbor["hobbies"], *neighbor["playerNicknames"]]
        wanted += [field for ability in neighbor["abilities"] for field in (ability["name"], ability["desc"])]
        wanted += [reward["name"] for reward in neighbor["rewards"]]
        for unlock in (bond["unlock"] for bond in neighbor["bond"]):
            match = re.fullmatch(r"完成《(.+)》后可升级|(.+)后可升级", unlock)
            wanted.append((match.group(1) or match.group(2)) if match else unlock)
        for gift in (gift for gifts in neighbor["gifts"].values() for gift in gifts):
            wanted += [gift["name"].lstrip("#"), *gift.get("preview", [])]
    texts: dict[str, str] = {}
    misses: list[str] = []
    for text in dict.fromkeys(wanted):
        if found := lookup(text):
            texts[text] = found
        else:
            misses.append(text)
    return texts, misses


def detail_variants(category: str, slug: str, families: dict[str, dict[str, str]]) -> dict[str, str]:
    """Pair item names on a detail page (variants, seeds, qualities) by their order in both locales."""
    lists: dict[str, list[str]] = {}
    for locale in ("vi", "zh"):
        page = fetch(f"{LOCALES[locale]}{category}/{slug}/", f"{locale}-{category}-{slug}.html")
        alts = re.findall(rf'alt="{re.escape(ALT_PREFIX[locale])}([^"]+)"', page)
        family_names = set(families[locale].values())
        lists[locale] = [name for name in dict.fromkeys(html.unescape(a) for a in alts) if name not in family_names]
    if len(lists["vi"]) != len(lists["zh"]):
        raise ValueError(f"Variant count differs for {category}/{slug}: {lists}")
    return dict(zip(lists["zh"], lists["vi"], strict=True))


def norm(value: str | None) -> str:
    return re.sub(r"[\s·・'’\"]", "", value or "").lower()


def main() -> None:
    CACHE.mkdir(parents=True, exist_ok=True)
    pages = {cat: {loc: listing(cat, loc) for loc in LOCALES} for cat in CATEGORIES}

    by_zh: dict[str, str] = {}
    by_en: dict[str, str] = {}
    for category, locales in pages.items():
        for slug, vi in locales["vi"].items():
            if category == "flowers" and slug in FLOWER_GUIDES:
                continue
            if zh := locales["zh"].get(slug):
                by_zh.setdefault(zh, vi)
            if en := locales["en"].get(slug):
                by_en.setdefault(norm(en), vi)

    flower_families: dict[str, str] = {}
    for slug, family_id in FLOWER_FAMILY_IDS.items():
        if slug not in pages["flowers"]["vi"]:
            raise KeyError(f"gameta flower family '{slug}' ({family_id}) is missing from the Vietnamese flowers listing")
        flower_families[family_id] = pages["flowers"]["vi"][slug]
        for zh, vi in detail_variants("flowers", slug, pages["flowers"]).items():
            by_zh.setdefault(zh, vi)
            for full, short in ZH_VARIANT_ALIASES.items():
                if full in zh:
                    by_zh.setdefault(zh.replace(full, short), vi)

    for slug in pages["crops"]["vi"]:
        for zh, vi in detail_variants("crops", slug, pages["crops"]).items():
            by_zh.setdefault(zh, vi)

    # Cover handbook entries whose Chinese name differs from gameta by matching English.
    def add(zh: str, en: str | None) -> None:
        if zh not in by_zh and (vi := by_en.get(norm(en))):
            by_zh[zh] = vi

    creatures = json.loads((HANDBOOK / "creatures.json").read_text(encoding="utf-8"))
    for item in creatures["creatures"]:
        add(item["names"]["zh-CN"], item["names"]["en"])
    for neighbor in json.loads((HANDBOOK / "neighbors.json").read_text(encoding="utf-8")):
        add(neighbor["names"]["zh-CN"], neighbor["names"]["en"])
        add(neighbor["recipe"]["names"]["zh-CN"], neighbor["recipe"]["names"]["en"])
    cooking = json.loads((HANDBOOK / "cookingDetails.json").read_text(encoding="utf-8"))
    for zh, recipe in cooking["recipes"].items():
        add(zh, recipe.get("enName"))
    for item in cooking["items"].values():
        add(item["name"], item.get("enName"))
    # Crop names live in the planner catalog; English names and seeds come from cropDetails.json.
    crop_details = json.loads((HANDBOOK / "cropDetails.json").read_text(encoding="utf-8"))["crops"]
    catalog = (ROOT / "client" / "src" / "utils" / "cropPlantingData.ts").read_text(encoding="utf-8")
    for seed_id, zh in re.findall(r'"seedId": (\d+),\s*"name": "([^"]+)"', catalog):
        if crop := crop_details.get(seed_id):
            add(zh, crop.get("enName"))
            add(crop.get("seedName") or "", crop.get("seedEnName"))

    neighbors = json.loads((HANDBOOK / "neighbors.json").read_text(encoding="utf-8"))
    leaves = neighbor_leaf_texts(list(pages["neighbors"]["vi"]))
    # Starsea islets, regions and galaxies (galaxy names come from "<home planet>, <galaxy>" lines).
    starsea_pairs = starsea_names()
    for zh_text, vi_text in leaves.items():
        if ", " in zh_text and zh_text.count(", ") == vi_text.count(", ") == 1:
            starsea_pairs.setdefault(zh_text.split(", ")[1], vi_text.split(", ")[1])
    starsea = json.loads((HANDBOOK / "starsea.json").read_text(encoding="utf-8"))
    for group in ("galaxies", "regions", "islets"):
        for entry in starsea[group]:
            zh = entry["names"]["zh-CN"]
            if zh in starsea_pairs:
                by_zh.setdefault(zh, starsea_pairs[zh])
    for neighbor in neighbors:
        outfit = (neighbor.get("bestieOutfit") or {}).get("names", {}).get("zh-CN")
        if outfit and outfit in leaves:
            by_zh.setdefault(outfit, leaves[outfit])
    all_market = market_names()
    texts, misses = neighbor_texts(neighbors, leaves, {**all_market, **by_zh})
    print(f"Neighbor texts: {len(texts)} resolved, {len(misses)} without a gameta translation: {misses}")

    OUTPUT.write_text(
        json.dumps(
            {
                "source": "https://gameta.gg/petit-planet/vi/",
                "names": dict(sorted(by_zh.items())),
                "flowerFamilies": flower_families,
                "neighborTexts": dict(sorted(texts.items())),
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(f"Wrote {len(by_zh)} names and {len(flower_families)} flower families to {OUTPUT.relative_to(ROOT)}")

    market = {zh: vi for zh, vi in all_market.items() if zh not in by_zh}
    MARKET_OUTPUT.write_text(
        json.dumps(
            {"source": "https://gameta.gg/petit-planet/vi/", "names": dict(sorted(market.items()))},
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(f"Wrote {len(market)} market names to {MARKET_OUTPUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
