import viNames from '@/data/handbook/viNames.json';
import i18n from '@/i18n';
import { matchesPinyinQuery } from './pinyinSearch';

export interface HandbookNames {
  'zh-CN': string;
  'zh-TW': string;
  en: string;
}

/** Official Vietnamese game names keyed by Simplified Chinese name (scripts/sync_handbook_vi_names.py). */
const VI_NAMES: Readonly<Record<string, string>> = viNames.names;
export const VI_FLOWER_FAMILY_NAMES: Readonly<Record<string, string>> = viNames.flowerFamilies;
/** Vietnamese neighbor handbook texts (nicknames, hobbies, gifts, abilities, quests) keyed by Chinese text. */
const VI_NEIGHBOR_TEXTS: Readonly<Record<string, string>> = viNames.neighborTexts;

export function isVietnameseLanguage(language: string): boolean {
  return language.toLowerCase().startsWith('vi');
}

export function vietnameseName(zhName: string | undefined | null): string | undefined {
  return zhName ? VI_NAMES[zhName] : undefined;
}

/** Neighbor handbook text for the UI language; only the Vietnamese UI has translations, others keep the data text. */
export function neighborText(zhText: string, language: string): string {
  return isVietnameseLanguage(language) ? (VI_NEIGHBOR_TEXTS[zhText.replace(/^#/, '')] ?? zhText) : zhText;
}

/** Whether a neighbor text has a Vietnamese translation (used to hide untranslated player nicknames). */
export function hasNeighborText(zhText: string): boolean {
  return zhText.replace(/^#/, '') in VI_NEIGHBOR_TEXTS;
}

/** Bond unlock condition ("完成《任务》后可升级"), rebuilt from the translated quest title in Vietnamese. */
export function neighborBondUnlock(unlock: string, t: (key: string, options?: Record<string, unknown>) => string, language: string): string {
  if (!isVietnameseLanguage(language)) return unlock;
  const quest = /^完成《(.+)》后可升级$/.exec(unlock);
  if (quest && VI_NEIGHBOR_TEXTS[quest[1]]) return t('handbook.bondUnlockQuest', { quest: VI_NEIGHBOR_TEXTS[quest[1]] });
  const step = /^(.+)后可升级$/.exec(unlock);
  if (step && VI_NEIGHBOR_TEXTS[step[1]]) return t('handbook.bondUnlockAfter', { step: VI_NEIGHBOR_TEXTS[step[1]] });
  return unlock;
}

/** Picks a game item name for the UI language; Vietnamese falls back to English when no official name exists. */
export function localizedItemName(zhName: string, enName: string | undefined | null, language: string): string {
  if (language.toLowerCase().startsWith('zh')) return zhName;
  if (isVietnameseLanguage(language)) return VI_NAMES[zhName] || enName || zhName;
  return enName || zhName;
}

export function handbookName(names: HandbookNames, language: string): string {
  if (isVietnameseLanguage(language)) return VI_NAMES[names['zh-CN']] || names.en || names['zh-CN'];
  const key = language === 'zh-TW' ? 'zh-TW' : language.startsWith('zh') ? 'zh-CN' : 'en';
  return names[key] || names['zh-CN'];
}

function stripVietnameseMarks(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

export function matchesHandbookQuery(query: string, ...values: (string | undefined)[]): boolean {
  if (matchesPinyinQuery(query, ...values)) return true;
  // In the Vietnamese UI, also match official Vietnamese names, neighbor texts and already-localized
  // values (e.g. flower family / colour labels) with or without diacritics.
  if (!isVietnameseLanguage(i18n.language || '')) return false;
  const localized = values.map((value) => vietnameseName(value) ?? (value ? VI_NEIGHBOR_TEXTS[value] : undefined));
  const candidates = [...new Set([...values, ...localized].filter((value): value is string => !!value))];
  return matchesPinyinQuery(stripVietnameseMarks(query), ...candidates.map(stripVietnameseMarks));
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
