// Test helper: an i18n instance backed by the real locale files (the default `@/i18n` stub returns keys).
// Use inside vi.mock factories, e.g.
//   vi.mock('@/i18n', async () => (await import('./stubs/localeI18n')).localeI18nModule('zh-CN'));
//   vi.mock('react-i18next', async () => (await import('./stubs/localeI18n')).localeReactI18nextModule());
// Both mocks share one instance, so `setLocaleLanguage('vi-VN')` switches components and helpers together.
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import enUS from '@/i18n/locales/en-US';
import jaJP from '@/i18n/locales/ja-JP';
import koKR from '@/i18n/locales/ko-KR';
import viVN from '@/i18n/locales/vi-VN';

type Messages = Record<string, unknown>;
const LOCALES: Record<string, Messages> = {
  'zh-CN': zhCN as Messages,
  'zh-TW': zhTW as Messages,
  'en-US': enUS as Messages,
  'ja-JP': jaJP as Messages,
  'ko-KR': koKR as Messages,
  'vi-VN': viVN as unknown as Messages,
};

function lookup(messages: Messages, key: string): unknown {
  return key.split('.').reduce<unknown>(
    (value, part) => (value && typeof value === 'object' && part in value ? (value as Messages)[part] : undefined),
    messages,
  );
}

type TOptions = Record<string, unknown> | string | undefined;

/** Resolves like the app: active locale, then en-US (fallbackLng), then the default value or the key. */
function translate(language: string, key: string, options?: TOptions): string {
  const vars = typeof options === 'object' ? options : undefined;
  const fallback = typeof options === 'string' ? options : (vars?.defaultValue as string | undefined);
  const value = [LOCALES[language], LOCALES['en-US']]
    .map((messages) => messages && lookup(messages, key))
    .find((candidate) => typeof candidate === 'string');
  const template = typeof value === 'string' ? value : fallback ?? key;
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, name: string) =>
    vars && name in vars ? String(vars[name]) : '',
  );
}

export const localeI18n = {
  language: 'zh-CN',
  resolvedLanguage: 'zh-CN',
  t: (key: string, options?: TOptions) => translate(localeI18n.language, key, options),
  changeLanguage: async (language: string) => setLocaleLanguage(language),
  on: (_event: string, _cb: unknown) => {},
  off: (_event: string, _cb: unknown) => {},
};

export function setLocaleLanguage(language: string): void {
  localeI18n.language = language;
  localeI18n.resolvedLanguage = language;
}

export function localeI18nModule(language = 'zh-CN') {
  setLocaleLanguage(language);
  return {
    default: localeI18n,
    getInterfaceLangKey: () => localeI18n.language,
    setLanguage: async (next: string) => setLocaleLanguage(next),
  };
}

export function localeReactI18nextModule() {
  return {
    useTranslation: () => ({ t: localeI18n.t, i18n: localeI18n }),
    Trans: ({ children }: { children?: unknown }) => children,
    initReactI18next: { type: '3rdParty', init: () => {} },
  };
}
