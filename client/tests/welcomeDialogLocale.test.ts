import { readFileSync } from 'node:fs';
import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectInterface } from '@/types/interface';
import { makeWorkbenchDom, WorkbenchElement } from './stubs/workbenchDom';
import { setLocaleLanguage } from './stubs/localeI18n';

const INTERFACE_KEYS: Record<string, string> = {
  'zh-CN': 'zh_cn',
  'zh-TW': 'zh_tw',
  'en-US': 'en_us',
  'ja-JP': 'ja_jp',
  'ko-KR': 'ko_kr',
  'vi-VN': 'vi_vn',
};

vi.mock('@/i18n', async () => {
  const mod = await import('./stubs/localeI18n');
  const base = mod.localeI18nModule('zh-CN');
  return {
    ...base,
    getInterfaceLangKey: (lang?: string) => INTERFACE_KEYS[lang ?? mod.localeI18n.language] ?? 'en_us',
  };
});
vi.mock('react-i18next', async () => (await import('./stubs/localeI18n')).localeReactI18nextModule());
vi.mock('sonner', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('@/utils/paths', () => ({
  isTauri: () => false,
  joinPath: (...parts: string[]) => parts.filter(Boolean).join('/'),
}));
vi.mock('@/services/contentResolver', async () => {
  const actual = await vi.importActual<typeof import('@/services/contentResolver')>('@/services/contentResolver');
  return {
    ...actual,
    markdownToHtmlWithLocalImages: async (markdown: string) => markdown,
    markdownToHtml: (markdown: string) => markdown,
  };
});

const repoInterface = JSON.parse(
  readFileSync(new URL('../../interface.json', import.meta.url), 'utf8'),
) as ProjectInterface;
const repoPresets = JSON.parse(
  readFileSync(new URL('../../tasks/Presets.json', import.meta.url), 'utf8'),
) as { preset: NonNullable<ProjectInterface['preset']> };

const loadedTranslations: Record<string, Record<string, string>> = Object.fromEntries(
  Object.entries(repoInterface.languages ?? {}).map(([code, relPath]) => [
    code,
    JSON.parse(readFileSync(new URL(`../../${relPath}`, import.meta.url), 'utf8')) as Record<string, string>,
  ]),
);

const EXPECTED = {
  'vi-VN': { welcome: 'Chào mừng đến với', dismiss: 'Đã hiểu', preset: 'Nhận thưởng hằng ngày', task: 'Nhận thư' },
  'en-US': { welcome: 'Welcome to', dismiss: 'Got it', preset: 'Daily Claims', task: 'Claim Mailbox' },
  'ja-JP': { welcome: 'へようこそ', dismiss: '了解しました', preset: 'デイリー報酬受取', task: 'メールボックス受取' },
  'ko-KR': { welcome: '오신 것을 환영합니다', dismiss: '확인했습니다', preset: '일일 보상 수령', task: '우편함 수령' },
  'zh-TW': { welcome: '歡迎使用', dismiss: '我知道了', preset: '日常領獎', task: '領取飛件箱' },
  'zh-CN': { welcome: '欢迎使用', dismiss: '我知道了', preset: '日常领奖', task: '领取飞件箱' },
} as const;

type TestLocale = keyof typeof EXPECTED;

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;

beforeEach(async () => {
  dom = makeWorkbenchDom();
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('HTMLElement', WorkbenchElement);
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  Object.assign(dom.document.defaultView, { HTMLElement: WorkbenchElement });
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  if (root) await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
  setLocaleLanguage('zh-CN');
});

async function flushMicrotasks(): Promise<void> {
  await React.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  dom.flushFrames();
}

describe('AutoWelcomeDialog & interface task localization across all 6 languages', () => {
  it('shows the target-language welcome dialog and translates preset/task labels on every language switch', async () => {
    const { useAppStore } = await import('@/stores/appStore');
    const { AutoWelcomeDialog } = await import('@/components/WelcomeDialog');

    const fullInterface: ProjectInterface = {
      ...repoInterface,
      preset: repoPresets.preset,
    };

    useAppStore.setState({
      projectInterface: fullInterface,
      interfaceTranslations: loadedTranslations,
      basePath: '.',
      language: 'vi-VN',
      welcomeShownHash: '',
      instances: [
        {
          id: 'inst-1',
          name: 'Daily Claims',
          controllerId: 'petit_windows',
          resourceName: 'default',
          selectedTasks: [],
          isRunning: false,
          status: 'idle',
        } as never,
      ],
    });
    setLocaleLanguage('vi-VN');

    await React.act(async () => {
      root.render(React.createElement(AutoWelcomeDialog));
    });
    await flushMicrotasks();

    const sequence: TestLocale[] = [
      'vi-VN',
      'en-US',
      'ja-JP',
      'ko-KR',
      'zh-TW',
      'zh-CN',
      'vi-VN',
      'ja-JP',
      'vi-VN',
      'ko-KR',
    ];

    for (const locale of sequence) {
      await React.act(async () => {
        useAppStore.getState().setLanguage(locale);
      });
      await flushMicrotasks();

      const expected = EXPECTED[locale];
      const dialogHtml = dom.document.body
        .elements()
        .map((el) => `${el.textContent} ${el.innerHTML}`)
        .join('\n');

      expect(dialogHtml, `welcome dialog should appear in ${locale}`).toContain(expected.welcome);
      if (locale === 'ja-JP' || locale === 'ko-KR') {
        expect(dialogHtml, `${locale} welcome dialog must not fall back to English`).not.toContain('Welcome to');
      }

      // Dismiss button must be rendered in the target language and closing it stores the hash.
      const dismissBtn = dom.document.body
        .elements('button')
        .find((btn) => btn.textContent.trim() === expected.dismiss);
      expect(dismissBtn, `dismiss button "${expected.dismiss}" should render in ${locale}`).toBeDefined();

      // Task labels and preset instance tab names must translate to the target language.
      const state = useAppStore.getState();
      expect(state.resolveI18nText('$task.claim_mail.label', INTERFACE_KEYS[locale])).toBe(expected.task);
      expect(state.instances[0].name).toBe(expected.preset);

      await React.act(async () => {
        dismissBtn!.click();
      });
      await flushMicrotasks();
      expect(
        dom.document.body.elements('button').find((btn) => btn.textContent.trim() === expected.dismiss),
        `dialog should close after clicking dismiss in ${locale}`,
      ).toBeUndefined();
    }
  });
});
