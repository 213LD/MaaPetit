import type { TFunction } from 'i18next';
import marketNames from '@/data/aggregatorViNames.json';
import handbookNames from '@/data/handbook/viNames.json';
import { isVietnameseLanguage, vietnameseName, VI_FLOWER_FAMILY_NAMES } from '@/utils/handbook';
import type { ShopFilterGroupKey } from './aggregatorShopFilters';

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

const CATALOG_SUBCATEGORY_KEYS: Record<string, string> = {
  起居: 'living',
  基础家具: 'basicFurniture',
  功能家具: 'functional',
  硬装: 'interior',
  户外布设: 'outdoor',
  装饰物: 'decor',
  绿植: 'plants',
  其他: 'other',
  上装: 'tops',
  下装: 'bottoms',
  连体装: 'onePiece',
  鞋子: 'shoes',
  袜子: 'socks',
  饰品: 'accessories',
  头部饰品: 'headAccessories',
};

const CATALOG_COLOR_KEYS: Record<string, string> = {
  白色: 'white',
  黑色: 'black',
  灰色: 'gray',
  棕色: 'brown',
  红色: 'red',
  粉色: 'pink',
  橙色: 'orange',
  黄色: 'yellow',
  绿色: 'green',
  青色: 'cyan',
  蓝色: 'blue',
  紫色: 'purple',
  金色: 'gold',
  银色: 'silver',
  彩色: 'multicolor',
};

const CATALOG_MATERIAL_KEYS: Record<string, string> = {
  木制: 'wood',
  布艺: 'fabric',
  金属: 'metal',
  石制: 'stone',
  陶瓷: 'ceramic',
  玻璃: 'glass',
  纸制: 'paper',
  藤草: 'rattan',
  塑料: 'plastic',
  毛绒: 'plush',
  毛线: 'yarn',
  皮革: 'leather',
  牛仔布: 'denim',
  橡胶: 'rubber',
};

const CATALOG_STYLE_KEYS: Record<string, string> = {
  青春: 'youthful',
  浪漫: 'romantic',
  运动: 'sporty',
  趣味: 'playful',
  帅气: 'cool',
  职业: 'professional',
  古典: 'classic',
  艺术: 'artistic',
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

function stripViMarks(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

let viSearchIndex: Array<{ zh: string; lower: string; norm: string }> | undefined;
function getViSearchIndex(): Array<{ zh: string; lower: string; norm: string }> {
  if (!viSearchIndex) {
    const entries: Array<{ zh: string; lower: string; norm: string }> = [];
    const seen = new Set<string>();
    const addTable = (table: Record<string, string | undefined>) => {
      for (const [zh, vi] of Object.entries(table)) {
        if (!vi || seen.has(zh)) continue;
        const lower = vi.toLowerCase();
        const norm = stripViMarks(vi);
        if (!norm) continue;
        seen.add(zh);
        entries.push({ zh, lower, norm });
      }
    };
    addTable(VI_ALIASES);
    addTable(handbookNames.names);
    addTable(MARKET_VI_NAMES);
    viSearchIndex = entries;
  }
  return viSearchIndex;
}

/**
 * Expands a Vietnamese market search term into matching canonical Chinese item names
 * joined with `|` (bounded to 64 chars) so the gameta backend can match Vietnamese queries.
 */
export function expandLocalizedMarketSearch(query: string, language: string): string {
  const trimmed = query.trim();
  if (!trimmed || !isVietnameseLanguage(language)) return trimmed;
  const lower = trimmed.toLowerCase();
  const needle = stripViMarks(trimmed);
  if (!needle) return trimmed;
  const tiers: string[][] = [[], [], [], [], [], []];
  for (const entry of getViSearchIndex()) {
    if (entry.lower === lower) {
      tiers[0].push(entry.zh);
    } else if (entry.norm === needle) {
      tiers[1].push(entry.zh);
    } else if (entry.lower.startsWith(lower)) {
      if (tiers[2].length < 6) tiers[2].push(entry.zh);
    } else if (entry.norm.startsWith(needle)) {
      if (tiers[3].length < 6) tiers[3].push(entry.zh);
    } else if (entry.lower.includes(lower)) {
      if (tiers[4].length < 6) tiers[4].push(entry.zh);
    } else if (entry.norm.includes(needle)) {
      if (tiers[5].length < 6) tiers[5].push(entry.zh);
    }
  }
  const matches = tiers.flat().slice(0, 6);
  if (matches.length === 0) return trimmed;
  let combined = trimmed;
  let added = 0;
  for (const zh of matches) {
    const next = `${combined}|${zh}`;
    if (Array.from(next).length > 64) break;
    combined = next;
    added += 1;
  }
  if (added === 0) {
    let fallback = '';
    for (const zh of matches) {
      const next = fallback ? `${fallback}|${zh}` : zh;
      if (Array.from(next).length > 64) break;
      fallback = next;
    }
    return fallback || trimmed;
  }
  return combined;
}

/** Translates a shop catalog filter tag for display only; unknown tags pass through unchanged. */
export function catalogAttributeLabel(group: ShopFilterGroupKey, tag: string, t: TFunction): string {
  if (group === 'categories') {
    const key = CATALOG_CATEGORY_KEYS[tag];
    return key ? t(`aggregator.catalogCategory.${key}`) : tag;
  }
  if (group === 'qualities') {
    const key = CATALOG_QUALITY_KEYS[tag];
    return key ? t(`aggregator.catalogQuality.${key}`) : tag;
  }
  if (group === 'subcategories') {
    const key = CATALOG_SUBCATEGORY_KEYS[tag];
    return key ? t(`aggregator.catalogSubcategory.${key}`) : tag;
  }
  if (group === 'colors') {
    const key = CATALOG_COLOR_KEYS[tag];
    return key ? t(`aggregator.catalogColor.${key}`) : tag;
  }
  if (group === 'materials') {
    const key = CATALOG_MATERIAL_KEYS[tag];
    return key ? t(`aggregator.catalogMaterial.${key}`) : tag;
  }
  if (group === 'styles') {
    const key = CATALOG_STYLE_KEYS[tag];
    return key ? t(`aggregator.catalogStyle.${key}`) : tag;
  }
  return tag;
}
