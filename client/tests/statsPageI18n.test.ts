import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelectDropdownProps } from '@/components/ui/SelectDropdown';
import { localizedCreatureName } from '@/utils/handbookCreatures';
import { makeWorkbenchDom } from './stubs/workbenchDom';
import { setLocaleLanguage } from './stubs/localeI18n';

// Real locale files behind both `@/i18n` and react-i18next (shared instance).
vi.mock('@/i18n', async () => (await import('./stubs/localeI18n')).localeI18nModule('zh-CN'));
vi.mock('react-i18next', async () => (await import('./stubs/localeI18n')).localeReactI18nextModule());

const fixture = vi.hoisted(() => ({
  fish: {} as Record<string, unknown>,
  accounts: [] as unknown[],
  multiAccountStats: true,
  backendMultiAccountEnabled: true,
  isMobile: false,
}));

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@/utils/paths', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/paths')>(),
  isTauri: () => true,
}));
vi.mock('@/utils/backendApi', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }));
vi.mock('@/stores/appStore', () => ({
  useAppStore: (select: (state: { instances: unknown[]; multiAccountStats: boolean }) => unknown) =>
    select({ instances: [], multiAccountStats: fixture.multiAccountStats }),
}));
vi.mock('@/stores/accountStateStore', () => ({ petitServerDayKey: () => '2026-12-10' }));
vi.mock('@/services/explorationService', () => ({
  useExplorationStore: (select: (state: { enabled: boolean; status: string }) => unknown) =>
    select({ enabled: false, status: 'idle' }),
}));
vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => fixture.isMobile,
  useMediaQuery: () => fixture.isMobile,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/SelectDropdown', () => ({
  SelectDropdown: (props: SelectDropdownProps) =>
    React.createElement('div', { 'aria-label': props.ariaLabel },
      props.options.map((option) => React.createElement('span', { key: option.value }, option.label))),
}));
vi.mock('@/components/ConfirmDialog', () => ({
  ConfirmDialog: (props: {
    open: boolean;
    title: string;
    message: string;
    confirmText: string;
    cancelText: string;
    onConfirm?: () => void;
    onCancel?: () => void;
  }) =>
    props.open
      ? React.createElement(
          'div',
          { role: 'dialog' },
          props.title,
          props.message,
          React.createElement('button', { type: 'button', onClick: props.onConfirm }, props.confirmText),
          React.createElement('button', { type: 'button', onClick: props.onCancel }, props.cancelText),
        )
      : null,
}));
// Panels/cards owned by other files are stubbed so this test only covers TaskStatsPage's own copy.
vi.mock('@/components/FishingProfitCard', () => ({
  FishingProfitCard: (props: { title: string; emptyHint: string }) =>
    React.createElement('section', { title: props.emptyHint }, props.title),
}));
vi.mock('@/components/HarvestOverviewPanel', () => ({ HarvestOverviewPanel: () => null }));
vi.mock('@/components/HarvestReportPanel', () => ({ HarvestReportPanel: () => null }));
vi.mock('@/components/FishingReportPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FishingReportPanel')>();
  const meta = (mode: string) => ({ label: `mode-${mode}`, shortLabel: mode, desc: `desc-${mode}` });
  return {
    ...actual,
    FishingReportPanel: () => null,
    RadiantBadge: () => null,
    MODE_META: Object.fromEntries(
      ['coastal', 'bazaar_bridge', 'inland_lake', 'spot', 'assist'].map((mode) => [mode, meta(mode)]),
    ),
    formatDuration: (secs: number) => `${secs}s`,
    formatDateTime: (iso?: string | null) => (iso ? 'DT' : '—'),
  };
});

const { TaskStatsPage } = await import('@/components/TaskStatsPage');

const CJK = /[一-鿿]/;
const KNOWN_FISH = '虹鳟';
const UNKNOWN_FISH = '测试未知鱼';

let root: Root | undefined;
type Dom = ReturnType<typeof makeWorkbenchDom>;

async function renderPage(language: string): Promise<Dom> {
  setLocaleLanguage(language);
  const dom = makeWorkbenchDom();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  const { createRoot } = await import('react-dom/client');
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  root = createRoot(container as unknown as HTMLElement);
  await React.act(async () => root!.render(React.createElement(TaskStatsPage, { onClose: () => {} })));
  return dom;
}

function buttonByText(dom: Dom, text: string) {
  return dom.document.body.elements('button').find((b) => b.textContent.trim() === text);
}

/** Visible text plus the user-facing attributes of every element. */
function allCopy(dom: Dom): string {
  const attrs = dom.document.body
    .elements()
    .flatMap((el) => ['aria-label', 'title', 'placeholder'].map((name) => el.getAttribute(name) ?? ''));
  return [dom.document.body.textContent, ...attrs].join('\n');
}

beforeEach(() => {
  fixture.multiAccountStats = true;
  fixture.backendMultiAccountEnabled = true;
  fixture.isMobile = false;
  fixture.fish = {
    [KNOWN_FISH]: { count: 20, radiant_count: 1, rarity: 'purple', last_caught_at: '2026-12-10T12:00:00+08:00' },
    [UNKNOWN_FISH]: { count: 5, last_caught_at: '2026-12-09T12:00:00+08:00' },
  };
  fixture.accounts = [
    { key: 'CN:100000001', uid: '100000001', label: 'UID 100000001', days_count: 2, updated_at: '2026-12-10T12:00:00+08:00' },
    { key: 'default', uid: null, label: '默认记录', days_count: 5, updated_at: '2026-12-01T12:00:00+08:00' },
  ];
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (command: string, args?: { accountKey?: string | null }) => {
    const requestedKey = args?.accountKey ?? (fixture.backendMultiAccountEnabled ? 'CN:100000001' : 'default');
    if (command === 'get_fishing_stats') {
      return {
        selected_key: requestedKey,
        multi_account_enabled: fixture.backendMultiAccountEnabled,
        accounts: fixture.accounts,
        stats: {
          account_key: requestedKey,
          days: { '2026-12-10': { fish: {}, sessions: [{ mode: 'coastal', fish: {}, catches: 3 }] } },
          totals: {
            total_catches: 1234,
            total_casts: 1500,
            total_gold_catches: 12,
            total_radiant_catches: 3,
            total_new_catches: 2,
            total_duration_secs: 7200,
            total_sessions: 9,
            active_days: 4,
            best_catches_per_hour: 80,
            first_recorded_at: '2026-12-01T10:00:00+08:00',
            fish: fixture.fish,
            by_mode: {
              coastal: {
                sessions: 5, completed: 5, casts: 900, catches: 800, gold_catches: 6, purple_catches: 4,
                gold_rarity_catches: 2, radiant_catches: 2, new_catches: 1, unidentified_catches: 0,
                eats: 0, escaped: 0, timeouts: 0, duration_secs: 3600, last_run_at: '2026-12-10T12:00:00+08:00',
              },
            },
          },
        },
      };
    }
    if (command === 'delete_stats_account') {
      const remaining = fixture.accounts.filter((a) => (a as { key: string }).key !== 'CN:100000001');
      return {
        fishing: {
          selected_key: 'default',
          multi_account_enabled: fixture.backendMultiAccountEnabled,
          accounts: remaining,
          stats: { account_key: 'default', days: {}, totals: { total_catches: 0, fish: {} } },
        },
        harvest: {
          selected_key: 'default',
          multi_account_enabled: fixture.backendMultiAccountEnabled,
          accounts: remaining,
          stats: { kinds: {} },
        },
      };
    }
    return {
      selected_key: requestedKey,
      multi_account_enabled: fixture.backendMultiAccountEnabled,
      accounts: [],
      stats: { kinds: {} },
    };
  });
});

afterEach(async () => {
  if (root) await React.act(async () => root!.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  setLocaleLanguage('zh-CN');
});

describe('TaskStatsPage localization', () => {
  it.each([
    ['vi-VN', 'Tổng quan', 'Bảng xếp hạng loài cá toàn thời gian', 'Bản ghi mặc định (5 ngày)'],
    ['en-US', 'Overview', 'All-time species ranking', 'Default record (5 d)'],
  ])('renders %s daily header and overview without Chinese copy', async (language, overview, ranking, defaultAccount) => {
    const dom = await renderPage(language);
    const daily = allCopy(dom);
    expect(daily).toContain(defaultAccount);
    expect(daily).not.toMatch(CJK);

    await React.act(async () => buttonByText(dom, overview)!.click());
    const copy = allCopy(dom);
    expect(copy).toContain(ranking);
    expect(copy).toContain((1234).toLocaleString(language));

    const knownLocalized = localizedCreatureName(KNOWN_FISH, language);
    expect(knownLocalized).not.toMatch(CJK);
    expect(copy).toContain(knownLocalized);
    // Unknown OCR names have no translation and are intentionally shown as recorded.
    expect(localizedCreatureName(UNKNOWN_FISH, language)).toBe(UNKNOWN_FISH);
    expect(copy.split(UNKNOWN_FISH).join('')).not.toMatch(CJK);

    // Clear confirmation dialog.
    await React.act(async () => buttonByText(dom, language === 'vi-VN' ? 'Xóa thống kê' : 'Clear stats')!.click());
    const dialog = dom.document.body.elements('div').find((el) => el.getAttribute('role') === 'dialog');
    expect(dialog?.textContent).toContain('UID 100000001');
    expect(dialog?.textContent ?? '').not.toMatch(CJK);
    // Cancel clear dialog, then verify Remove UID dialog is localized without CJK and invokes backend command.
    await React.act(async () => buttonByText(dom, language === 'vi-VN' ? 'Hủy' : 'Cancel')!.click());
    const removeBtn = buttonByText(dom, language === 'vi-VN' ? 'Xóa UID' : 'Remove UID');
    expect(removeBtn).toBeDefined();
    await React.act(async () => removeBtn!.click());
    const removeDialog = dom.document.body.elements('div').find((el) => el.getAttribute('role') === 'dialog');
    expect(removeDialog?.textContent).toContain('UID 100000001');
    expect(removeDialog?.textContent ?? '').not.toMatch(CJK);
    const confirmRemoveBtn = removeDialog!
      .elements('button')
      .find((b) => b.textContent.trim() === (language === 'vi-VN' ? 'Xác nhận xóa' : 'Remove UID'));
    expect(confirmRemoveBtn).toBeDefined();
    await React.act(async () => confirmRemoveBtn!.click());
    expect(invokeMock).toHaveBeenCalledWith('delete_stats_account', { accountKey: 'CN:100000001' });
  });

  it('matches the species search box against localized names in Vietnamese', async () => {
    const dom = await renderPage('vi-VN');
    await React.act(async () => buttonByText(dom, 'Tổng quan')!.click());
    const knownLocalized = localizedCreatureName(KNOWN_FISH, 'vi-VN');
    const query = knownLocalized.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').split(' ')[0];
    const input = dom.document.body.elements('input')[0];
    await React.act(async () => input.input(query));
    const rows = dom.document.body.elements('tr').map((tr) => tr.textContent);
    expect(rows.some((row) => row.includes(knownLocalized))).toBe(true);
    expect(rows.some((row) => row.includes(UNKNOWN_FISH))).toBe(false);
  });

  it('keeps the original Chinese copy in zh-CN', async () => {
    const dom = await renderPage('zh-CN');
    const daily = allCopy(dom);
    for (const text of ['日报', '总览', '渔获报告', '赶海报告', '捕虫报告', '2026 年 12 月', '今天', '清空统计', '移除 UID', 'UID 100000001（2 天）', '默认记录（5 天）']) {
      expect(daily).toContain(text);
    }
    expect(daily).toContain('导出本地钓鱼统计 JSON');

    await React.act(async () => buttonByText(dom, '总览')!.click());
    const copy = allCopy(dom);
    for (const text of [
      '累计渔获', '金色 0', '紫色 20', '焕彩 3', '金边 12（1%）', '新图鉴 2', '平均 617 条/时 · 单轮最佳 80 条/时',
      '已记录', '收竿率 82%', '全周期鱼种排行榜', '搜索鱼种名称或拼音', KNOWN_FISH, '各钓鱼模式统计对比',
      '首次记录：DT', '5 次', '钓获 800 条', '耗时 3600s', '累计渔获收益估算',
    ]) {
      expect(copy).toContain(text);
    }
  });

  it('trusts store multiAccountStats over a stale backend snapshot after toggling off -> on', async () => {
    fixture.multiAccountStats = true;
    fixture.backendMultiAccountEnabled = false;

    const dom = await renderPage('zh-CN');
    const copy = allCopy(dom);
    expect(copy).not.toContain('单账号模式');
    expect(invokeMock).toHaveBeenCalledWith('get_fishing_stats', { accountKey: 'CN:100000001' });
  });

  it('keeps mobile month stepper inline when single-account badge is shown without historical UIDs', async () => {
    fixture.multiAccountStats = false;
    fixture.backendMultiAccountEnabled = false;
    fixture.isMobile = true;
    fixture.accounts = [
      { key: 'default', uid: null, label: '默认记录', days_count: 5, updated_at: '2026-12-01T12:00:00+08:00' },
    ];

    const dom = await renderPage('zh-CN');
    expect(allCopy(dom)).toContain('单账号模式');
    const prevMonthBtn = dom.document.body
      .elements('button')
      .find((b) => b.getAttribute('aria-label') === '上个月');
    expect(prevMonthBtn).toBeDefined();
    const stepperGroup = prevMonthBtn?.parentElement?.parentElement;
    expect(stepperGroup?.getAttribute('class') ?? '').not.toContain('w-full');
  });
});
