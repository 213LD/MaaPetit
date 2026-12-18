import enLocale from '@/data/handbook/locales/en.json';
import jaLocale from '@/data/handbook/locales/ja.json';
import jaDescriptions from '@/data/handbook/locales/jaDescriptions.json';
import koLocale from '@/data/handbook/locales/ko.json';
import koDescriptions from '@/data/handbook/locales/koDescriptions.json';
import zhTwLocale from '@/data/handbook/locales/zh-TW.json';
import viDescriptions from '@/data/handbook/viDescriptions.json';
import viNames from '@/data/handbook/viNames.json';
import i18n from '@/i18n';
import { matchesPinyinQuery } from './pinyinSearch';

export interface HandbookNames {
  'zh-CN': string;
  'zh-TW': string;
  en: string;
}

export type HandbookPackLocale = 'en' | 'zh-TW' | 'ja' | 'ko' | 'vi';

interface HandbookLocalePack {
  names: Readonly<Record<string, string>>;
  flowerFamilies: Readonly<Record<string, string>>;
  neighborTexts: Readonly<Record<string, string>>;
}

interface HandbookDescriptionPack {
  creatures: Readonly<Record<string, string>>;
  recipes: Readonly<Record<string, string>>;
}

const LOCALE_PACKS: Readonly<Record<HandbookPackLocale, HandbookLocalePack>> = {
  en: enLocale,
  'zh-TW': zhTwLocale,
  ja: jaLocale,
  ko: koLocale,
  vi: viNames,
};

const DESCRIPTION_PACKS: Readonly<Partial<Record<HandbookPackLocale, HandbookDescriptionPack>>> = {
  ja: jaDescriptions,
  ko: koDescriptions,
  vi: viDescriptions,
};

/** Official Vietnamese game names keyed by Simplified Chinese name (scripts/sync_handbook_vi_names.py). */
const VI_NAMES: Readonly<Record<string, string>> = viNames.names;
export const VI_FLOWER_FAMILY_NAMES: Readonly<Record<string, string>> = viNames.flowerFamilies;

export function isVietnameseLanguage(language: string): boolean {
  return language.toLowerCase().startsWith('vi');
}

export function resolveHandbookPackLocale(language: string): HandbookPackLocale | null {
  const lower = (language || '').toLowerCase();
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') return 'zh-TW';
  if (lower.startsWith('zh')) return null;
  if (lower.startsWith('vi')) return 'vi';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  return 'en';
}

export function vietnameseName(zhName: string | undefined | null): string | undefined {
  return zhName ? VI_NAMES[zhName] : undefined;
}

export function localizedPackName(zhName: string | undefined | null, language: string): string | undefined {
  if (!zhName) return undefined;
  const packLocale = resolveHandbookPackLocale(language);
  return packLocale ? LOCALE_PACKS[packLocale].names[zhName] : undefined;
}

export function localizedFlowerFamilyName(familyId: string, language: string): string | undefined {
  const packLocale = resolveHandbookPackLocale(language);
  return packLocale ? LOCALE_PACKS[packLocale].flowerFamilies[familyId] : undefined;
}

/** Neighbor handbook text for the UI language across all 6 supported locales. */
export function neighborText(zhText: string, language: string): string {
  const packLocale = resolveHandbookPackLocale(language);
  if (!packLocale) return zhText;
  const key = zhText.replace(/^#/, '');
  return LOCALE_PACKS[packLocale].neighborTexts[key] ?? LOCALE_PACKS[packLocale].names[key] ?? zhText;
}

/** Whether a neighbor text has a translation in the given locale (used to hide untranslated player nicknames). */
export function hasNeighborText(zhText: string, language = 'vi-VN'): boolean {
  const packLocale = resolveHandbookPackLocale(language);
  if (!packLocale) return true;
  const key = zhText.replace(/^#/, '');
  return key in LOCALE_PACKS[packLocale].neighborTexts || key in LOCALE_PACKS[packLocale].names;
}

/** Bond unlock condition ("完成《任务》后可升级"), rebuilt from the translated quest title for all non-zh-CN locales. */
export function neighborBondUnlock(
  unlock: string,
  t: (key: string, options?: Record<string, unknown>) => string,
  language: string,
): string {
  const packLocale = resolveHandbookPackLocale(language);
  if (!packLocale) return unlock;
  const texts = LOCALE_PACKS[packLocale].neighborTexts;
  const quest = /^完成《(.+)》后可升级$/.exec(unlock);
  if (quest && texts[quest[1]]) return t('handbook.bondUnlockQuest', { quest: texts[quest[1]] });
  const step = /^(.+)后可升级$/.exec(unlock);
  if (step && texts[step[1]]) return t('handbook.bondUnlockAfter', { step: texts[step[1]] });
  return unlock;
}

/** Picks an official game item name for the UI language across all 6 locales. */
export function localizedItemName(zhName: string, enName: string | undefined | null, language: string): string {
  const packLocale = resolveHandbookPackLocale(language);
  if (!packLocale) return zhName;
  const packName = LOCALE_PACKS[packLocale].names[zhName];
  if (packName) return packName;
  if (packLocale === 'zh-TW') return zhName;
  if (packLocale === 'en') return enName || zhName;
  return enName || LOCALE_PACKS.en.names[zhName] || zhName;
}

export function handbookName(names: HandbookNames, language: string): string {
  const packLocale = resolveHandbookPackLocale(language);
  if (!packLocale) return names['zh-CN'];
  if (packLocale === 'zh-TW') return names['zh-TW'] || LOCALE_PACKS['zh-TW'].names[names['zh-CN']] || names['zh-CN'];
  if (packLocale === 'en') return names.en || LOCALE_PACKS.en.names[names['zh-CN']] || names['zh-CN'];
  return LOCALE_PACKS[packLocale].names[names['zh-CN']] || names.en || names['zh-CN'];
}

export function handbookCreatureDescription(id: string, description: HandbookNames, language: string): string {
  const packLocale = resolveHandbookPackLocale(language);
  if (packLocale) {
    const localized = DESCRIPTION_PACKS[packLocale]?.creatures[id];
    if (localized) return localized;
  }
  return handbookName(description, language);
}

export function handbookRecipeDescription(zhName: string, description: HandbookNames, language: string): string {
  const packLocale = resolveHandbookPackLocale(language);
  if (packLocale) {
    const localized = DESCRIPTION_PACKS[packLocale]?.recipes[zhName];
    if (localized) return localized;
  }
  return handbookName(description, language);
}

function stripVietnameseMarks(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

export function matchesHandbookQuery(query: string, ...values: (string | undefined)[]): boolean {
  if (matchesPinyinQuery(query, ...values)) return true;
  const lang = i18n.language || '';
  const packLocale = resolveHandbookPackLocale(lang);
  if (!packLocale) return false;
  const pack = LOCALE_PACKS[packLocale];
  const localized = values.map((value) => (value ? pack.names[value] ?? pack.neighborTexts[value] : undefined));
  const candidates = [...new Set([...values, ...localized].filter((value): value is string => !!value))];
  if (packLocale === 'vi') {
    return matchesPinyinQuery(stripVietnameseMarks(query), ...candidates.map(stripVietnameseMarks));
  }
  return matchesPinyinQuery(query, ...candidates);
}

export function matchesProgress(mode: 'all' | 'missing' | 'owned', owned: boolean): boolean {
  return mode === 'all' || (mode === 'owned' ? owned : !owned);
}

export function readKnownProgress<T extends string | number>(key: string, ids: ReadonlySet<T>): Set<T> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(stored)) return new Set(stored.filter((id): id is T => ids.has(id)));
  } catch {
    // The in-memory catalog remains usable with unavailable or malformed storage.
  }
  return new Set();
}

export function daysUntilBirthday(month: number, day: number, today = new Date()): number {
  const year = today.getFullYear();
  const currentDay = Date.UTC(year, today.getMonth(), today.getDate());
  // Honor February 29 on the next leap year, using local calendar dates for the comparison.
  for (let offset = 0; offset <= 8; offset++) {
    const birthday = new Date(Date.UTC(year + offset, month - 1, day));
    if (birthday.getUTCMonth() === month - 1 && birthday.getTime() >= currentDay) {
      return (birthday.getTime() - currentDay) / 86_400_000;
    }
  }
  return 0;
}
