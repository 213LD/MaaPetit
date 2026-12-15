import data from '@/data/handbook/flowerDetails.json';
import { FLOWER_FAMILIES, flowerKey, getFamilyColorTiers, getFlowerIconName, type FlowerColorId, type FlowerFamilyId } from './flowerHybrid';
import { handbookName } from './handbook';
import { isletById } from './handbookStarsea';

interface FlowerDetails {
  family: FlowerFamilyId;
  sourceId: string;
  quality: string;
  itemId: number;
  price: number;
  description: string;
  seed?: { sources?: string[]; shops?: { name: string; prices: number[]; currency: string }[] };
  uses: { diy: string[]; gifts: { love?: string[]; like?: string[] } };
  acquisition: { id: string; name: string }[];
  ruleMeta: { parents: string[] | null; sources?: string[]; confidence?: string; dispute?: string; alternatives?: string[][] }[];
}

export const flowerDetails = data.variants as unknown as Readonly<Record<string, FlowerDetails>>;
export const flowerPinyin: Readonly<Record<string, string>> = data.pinyin;
export const flowerGuide = data.guideSections;

export const flowerTargets = new Map(FLOWER_FAMILIES.flatMap(({ id: family }) =>
  getFamilyColorTiers(family).map(({ color }) => {
    const entry = getFlowerDetails(family, color);
    return [entry?.sourceId ?? flowerKey(family, color), { family, color }] as const;
  }),
));

export function getFlowerDetails(family: FlowerFamilyId, color: FlowerColorId) {
  const name = getFlowerIconName(family, color);
  return flowerDetails[family === 'portulaca' ? name.replace('大花马齿苋', '马齿苋') : name];
}

/** Chinese-only strings in flowerDetails.json that have a `flowerWorkbench.*` translation. */
const FLOWER_TEXT_KEYS: Readonly<Record<string, string>> = {
  格连商店: 'seedShopGlenn',
  碎钱: 'currencyCoins',
  完成友邻事件: 'sourceNeighborEvent',
  开启禾夏星海旅行惊喜箱可能获得: 'sourceHexiaBox',
  开启塔法星海旅行惊喜箱可能获得: 'sourceTaffehBox',
  开启沐雪季星海旅行惊喜箱可能获得: 'sourceSnowBox',
};

/** The handbook data is written in Chinese, so free-form notes are only shown to Chinese UIs. */
export function readsFlowerDataText(language: string): boolean {
  return language.toLowerCase().startsWith('zh');
}

/**
 * Localizes a Chinese flower data string (shop, currency, seed source). Returns undefined when the
 * UI cannot read Chinese and no translation exists, so callers can hide it instead of showing Chinese.
 */
export function localizeFlowerText(text: string, t: (key: string) => string, language: string): string | undefined {
  const key = FLOWER_TEXT_KEYS[text];
  if (key) return t(`flowerWorkbench.${key}`);
  return readsFlowerDataText(language) ? text : undefined;
}

/** Islet names come from the Starsea catalog; Vietnamese names come from viNames.json (gameta Starsea map). */
export function flowerIsletName(islet: { id: string; name: string }, language: string): string {
  const entry = isletById.get(islet.id);
  return entry ? handbookName(entry.names, language) : islet.name;
}
