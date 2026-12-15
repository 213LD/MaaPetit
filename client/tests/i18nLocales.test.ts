import { expect, it } from 'vitest';

import enUS from '@/i18n/locales/en-US';
import jaJP from '@/i18n/locales/ja-JP';
import koKR from '@/i18n/locales/ko-KR';
import viVN from '@/i18n/locales/vi-VN';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';

type Locale = { [key: string]: string | Locale };

function collectPlaceholders(locale: Locale, prefix = ''): Record<string, string[]> {
  return Object.fromEntries(Object.entries(locale).flatMap(([key, value]) => {
    const path = prefix ? prefix + '.' + key : key;
    if (typeof value === 'string') {
      const placeholders = Array.from(value.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g), (match) => match[1]);
      return [[path, placeholders.sort()]];
    }
    return Object.entries(collectPlaceholders(value, path));
  }));
}

const reference = collectPlaceholders(zhCN);

it.each(Object.entries({ 'zh-CN': zhCN, 'en-US': enUS, 'zh-TW': zhTW, 'ja-JP': jaJP, 'ko-KR': koKR }))(
  '%s supplies all workbench and price-notice messages used by the new UI',
  (_language, locale) => {
    const messages = locale as unknown as Record<string, Record<string, string>>;
    const required = {
      aggregator: ['reportRiskAction', 'reportRiskBannerTitle', 'reportRiskBannerBody', 'reportRiskDialogTitle', 'reportRiskDialogBody', 'reportRiskTarget', 'reportRiskOpenSite', 'reportRiskAcknowledge'],
      handbook: ['advancedIslet', 'notVisited', 'fruitIndexPill', 'flowerColorPill', 'recipeCollectionPill', 'creatureCollectionPill', 'isletVisitPill'],
      common: ['done'],
      settings: [
        'autoSaveHint',
        'interfaceMotionEnabled',
        'interfaceMotionEnabledHint',
        'showAssistDisabledIndicator',
        'showAssistDisabledIndicatorHint',
      ],
      flowerWorkbench: ['capacityReferenceTitle', 'capacityReferenceLoad', 'capacityReferenceFlowers', 'capacityReferenceExceeded'],
      cropWorkbench: ['recommendationSafetyNote', 'cellGiant', 'cellAlien', 'cellEmpty', 'cellPending', 'cellKingShort', 'cellGiantShort', 'cellAlienShort'],
      cookingWorkbench: ['pantryExactOnly', 'customizedBadge', 'ingredientCost'],
    };
    for (const [namespace, keys] of Object.entries(required)) {
      for (const key of keys) expect(messages[namespace][key]?.trim(), `${namespace}.${key}`).toBeTruthy();
    }
  },
);

it.each(Object.entries({ 'en-US': enUS, 'zh-TW': zhTW, 'ja-JP': jaJP, 'ko-KR': koKR }))(
  '%s matches the zh-CN translation keys and interpolation placeholders',
  (_language, locale) => {
    expect(collectPlaceholders(locale)).toEqual(reference);
  },
);

// Community-maintained locales may lag behind zh-CN: missing keys fall back to en-US at runtime,
// so only the keys they do translate must keep the same interpolation placeholders.
it.each(Object.entries({ 'vi-VN': viVN }))(
  '%s keeps zh-CN interpolation placeholders for every translated key',
  (_language, locale) => {
    const actual = collectPlaceholders(locale as unknown as Locale);
    const differences = Object.fromEntries(
      Object.entries(actual).filter(([key, value]) => key in reference && value.join() !== reference[key].join()),
    );
    expect(differences).toEqual({});
  },
);
