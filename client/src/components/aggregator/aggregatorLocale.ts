import type { TFunction } from 'i18next';
import marketNames from '@/data/aggregatorViNames.json';
import handbookNames from '@/data/handbook/viNames.json';
import { isVietnameseLanguage, vietnameseName, VI_FLOWER_FAMILY_NAMES } from '@/utils/handbook';

/**
 * Display-only localisation for community market data. Upstream listings are published in
 * Chinese; search, filters and mutations must keep using the original values.
 */
const MARKET_VI_NAMES: Record<string, string> = marketNames.names;

// Market shorthand that names a crop or flower family rather than a specific item.
const VI_ALIASES: Record<string, string | undefined> = {
  水稻: vietnameseName('稻米'),
  雏菊: VI_FLOWER_FAMILY_NAMES.daisy,
};

const CATALOG_CATEGORY_KEYS: Record<string, string> = {
  家具: 'furniture',
  服饰: 'clothing',
  杂货: 'sundries',
  种子: 'seeds',
  材料: 'materials',
  菜品: 'dishes',
  食物: 'food',
  图纸: 'blueprints',
  围栏: 'fences',
};

const CATALOG_QUALITY_KEYS: Record<string, string> = {
  白色: 'white',
  绿色: 'green',
  蓝色: 'blue',
  紫色: 'purple',
  金色: 'gold',
  橙色: 'orange',
  红色: 'red',
};

function exactVietnamese(key: string): string | undefined {
  return MARKET_VI_NAMES[key] || vietnameseName(key) || VI_ALIASES[key];
}

// Known names grouped by first character, longest first, for in-text replacement.
let byFirstChar: Map<string, string[]> | undefined;
function knownNamesFrom(character: string): string[] {
  if (!byFirstChar) {
    byFirstChar = new Map();
    const names = new Set([...Object.keys(MARKET_VI_NAMES), ...Object.keys(handbookNames.names), ...Object.keys(VI_ALIASES)]);
    for (const name of names) {
      if ([...name].length < 2 || !exactVietnamese(name)) continue;
      const first = [...name][0];
      byFirstChar.set(first, [...(byFirstChar.get(first) ?? []), name]);
    }
    for (const list of byFirstChar.values()) list.sort((a, b) => b.length - a.length);
  }
  return byFirstChar.get(character) ?? [];
}

const CJK = /[\u3400-\u9fff]/;
const cache = new Map<string, string>();

/**
 * Replaces official item names inside free text (e.g. "热木*10", "丰硕卷心菜一个"), longest match first,
 * keeping the rest of what the user typed.
 */
function replaceKnownNames(text: string): string {
  const cached = cache.get(text);
  if (cached !== undefined) return cached;
  let out = '', i = 0, replaced = false;
  while (i < text.length) {
    const match = knownNamesFrom(text[i]).find(name => text.startsWith(name, i));
    if (!match) { out += text[i++]; continue; }
    const vi = exactVietnamese(match)!;
    const before = out.length && CJK.test(out[out.length - 1]) ? ' ' : '';
    const after = i + match.length < text.length && CJK.test(text[i + match.length]) ? ' ' : '';
    out += before + vi + after;
    i += match.length;
    replaced = true;
  }
  const result = replaced ? out : text;
  if (cache.size > 2000) cache.clear();
  cache.set(text, result);
  return result;
}

/** Official Vietnamese name for a Chinese market item name; free text gets known names replaced inline. */
export function marketItemName(name: string, language: string): string {
  if (!isVietnameseLanguage(language)) return name;
  const key = name.trim();
  return exactVietnamese(key) || replaceKnownNames(name);
}

/** Translates the shop catalog's category / quality tags; unknown tags are shown as published. */
export function catalogTagLabel(tag: string, t: TFunction): string {
  const category = CATALOG_CATEGORY_KEYS[tag];
  if (category) return t(`aggregator.catalogCategory.${category}`);
  const quality = CATALOG_QUALITY_KEYS[tag];
  if (quality) return t(`aggregator.catalogQuality.${quality}`);
  return tag;
}
