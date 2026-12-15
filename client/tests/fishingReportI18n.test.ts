import * as React from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FishingReportPanel,
  formatDateTime,
  formatDuration,
  MODE_META,
  type FishingStatsResponse,
} from '@/components/FishingReportPanel';
import { FishingProfitCard } from '@/components/FishingProfitCard';
import { DEFAULT_FISHING_PROFIT_SETTINGS, estimateFishingProfit, getSoupTierDisplayLabel } from '@/utils/fishingProfit';
import { FISH_RARITY_META, formatFishSelectOption } from '@/utils/fishRarity';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';
import { setLocaleLanguage } from './stubs/localeI18n';

vi.mock('@/i18n', async () => (await import('./stubs/localeI18n')).localeI18nModule('zh-CN'));
vi.mock('react-i18next', async () => (await import('./stubs/localeI18n')).localeReactI18nextModule());

const CJK = /[一-鿿]/;
const day = '2026-12-01';
// Fish with official handbook names: 红纹刺鳅 (normal), 虹鳟 (purple), 红月雷龙 (gold).
const fish = { 红纹刺鳅: 6, 虹鳟: 3, 红月雷龙: 1 };
const session = {
  session_id: 's', casts: 12, catches: 10, gold_catches: 1, gold_rarity_catches: 1, purple_catches: 3,
  radiant_catches: 1, new_catches: 1, unidentified_catches: 2, eats: 1, escaped: 1, timeouts: 1,
  duration_secs: 3660, fish, radiant_fish: { 虹鳟: 1 }, record_harvest: false,
};

function sampleData(): FishingStatsResponse {
  return {
    selected_key: 'uid-1',
    accounts: [],
    stats: {
      schema_version: 1,
      scope: 'account',
      account_key: 'uid-1',
      days: {
        [day]: {
          summary: {
            sessions: 4, casts: 48, catches: 40, gold_catches: 2, radiant_catches: 1, new_catches: 1,
            unidentified_catches: 2, eats: 2, escaped: 3, timeouts: 1, duration_secs: 4 * 3660,
          },
          fish,
          radiant_fish: { 虹鳟: 1 },
          sessions: [
            { ...session, id: 'a', mode: 'coastal', status: 'completed', started_at: `${day}T08:00:00`, ended_at: `${day}T09:01:00` },
            { ...session, id: 'b', mode: 'assist', status: 'stopped', started_at: `${day}T10:00:00`, ended_at: `${day}T11:01:00` },
            { ...session, id: 'c', mode: 'bazaar_bridge', status: 'interrupted', started_at: `${day}T12:00:00`, ended_at: `${day}T13:01:00` },
            { ...session, id: 'd', mode: 'inland_lake', status: 'running', started_at: `${day}T14:00:00` },
          ],
        },
      },
    },
  };
}

function panel(data: FishingStatsResponse | null = sampleData()) {
  return React.createElement(FishingReportPanel, {
    data, expectedAccountKey: 'uid-1', loading: false, error: 'boom', clearing: false,
    monthKey: '2026-12', selectedDay: day, onRefresh: vi.fn(), onClear: vi.fn(),
    onNavigateFlows: vi.fn(), onNavigateAssist: vi.fn(), canOpenAssist: true,
  });
}

/** Visible text plus user-facing attributes of a rendered DOM tree. */
function visibleText(root: WorkbenchElement): string {
  const attrs = root.elements().flatMap((el) =>
    ['title', 'aria-label', 'placeholder'].map((name) => el.getAttribute(name) ?? ''),
  );
  return [root.textContent, ...attrs].join('\n');
}

let root: Root | undefined;
afterEach(async () => {
  if (root) await React.act(async () => root!.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  setLocaleLanguage('zh-CN');
});

async function mount(element: React.ReactElement) {
  const dom = makeWorkbenchDom();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  const { createRoot } = await import('react-dom/client');
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  root = createRoot(container as unknown as HTMLElement);
  await React.act(async () => root!.render(element));
  return container as unknown as WorkbenchElement;
}

function profitCard(emptyHint?: string) {
  const estimate = estimateFishingProfit(
    { fish, fishRarity: {}, radiantFish: { 虹鳟: 1 }, unidentifiedCatches: 2, durationSecs: 3600 },
    { ...DEFAULT_FISHING_PROFIT_SETTINGS, soupScope: 'all_eligible' },
  );
  return React.createElement(FishingProfitCard, {
    title: 'T', estimate, emptyHint,
    settings: { ...DEFAULT_FISHING_PROFIT_SETTINGS, soupScope: 'all_eligible', starWeights: { star1: 60, star2: 30, star3: 5 } },
    onChangeSettings: vi.fn(),
  });
}

describe.each(['vi-VN', 'en-US'])('fishing report in %s', (language) => {
  it('renders the panel without Chinese, with localized fish names', async () => {
    setLocaleLanguage(language);
    const html = renderToStaticMarkup(panel());
    expect(html.match(new RegExp(`.{0,60}${CJK.source}.{0,60}`, 'g')) ?? []).toEqual([]);
    expect(html).toContain(language === 'vi-VN' ? 'Cá Chạch Lửa' : 'Rainbow Trout');
  });

  it('keeps the trend view, metric switches and month scope free of Chinese', async () => {
    setLocaleLanguage(language);
    const container = await mount(panel());
    const segButtons = () => container.elements('button').filter((b) => b.className.includes('mp-seg-item'));
    // Left card view toggle: [calendar, trend]; then each trend metric and the month profit scope.
    const trendToggle = container.elements('button')
      .find((b) => b.className === 'mp-seg-item' && b.getAttribute('aria-pressed') === null)!;
    await React.act(async () => trendToggle.click());
    const texts = [visibleText(container)];
    for (const button of segButtons().filter((b) => b.getAttribute('aria-pressed') === 'false')) {
      await React.act(async () => button.click());
      texts.push(visibleText(container));
    }
    const leaks = texts.flatMap((text) => text.match(new RegExp(`.{0,40}${CJK.source}.{0,40}`, 'g')) ?? []);
    expect(leaks).toEqual([]);
    expect(texts.length).toBeGreaterThan(3);
  });

  it('renders the empty state without Chinese', () => {
    setLocaleLanguage(language);
    const empty = { ...sampleData(), stats: { ...sampleData().stats, days: {} } };
    expect(renderToStaticMarkup(panel(empty))).not.toMatch(CJK);
  });

  it('renders the profit card, including its open settings, without Chinese', async () => {
    setLocaleLanguage(language);
    const container = await mount(profitCard());
    const toggle = container.elements('button').find((b) => b.getAttribute('aria-expanded') !== null)!;
    await React.act(async () => toggle.click());
    const text = visibleText(container);
    expect(text).toContain(language === 'vi-VN' ? 'xu' : 'coins');
    expect(text.match(new RegExp(`.{0,40}${CJK.source}.{0,40}`, 'g')) ?? []).toEqual([]);
    expect(renderToStaticMarkup(profitCard())).not.toMatch(CJK);
    expect(renderToStaticMarkup(React.createElement(FishingProfitCard, {
      title: 'T', estimate: estimateFishingProfit({}, DEFAULT_FISHING_PROFIT_SETTINGS),
      settings: DEFAULT_FISHING_PROFIT_SETTINGS, onChangeSettings: vi.fn(),
    }))).not.toMatch(CJK);
  });

  it('formats shared helpers and metadata in the active language', () => {
    setLocaleLanguage(language);
    const vi_ = language === 'vi-VN';
    expect(formatDuration(5)).toBe(vi_ ? '5 giây' : '5 s');
    expect(formatDuration(60)).toBe(vi_ ? '1 phút' : '1 min');
    expect(formatDuration(3600)).toBe(vi_ ? '1 giờ' : '1 h');
    expect(formatDuration(3660)).toBe(vi_ ? '1 giờ 1 phút' : '1 h 1 min');
    expect(formatDateTime(null)).not.toMatch(CJK);
    expect(MODE_META.coastal.shortLabel).toBe(vi_ ? 'Tuần tra bờ biển' : 'Coastal Patrol');
    expect(FISH_RARITY_META.gold.label).toBe(vi_ ? 'Phẩm chất vàng' : 'Gold quality');
    expect(formatFishSelectOption('虹鳟', 12345, null, 'X').replace(/\s/g, ' ')).toBe(
      vi_ ? '[Tím] X (tổng 12,3 N)' : '[Purple] X (total 12.3K)',
    );
    expect(getSoupTierDisplayLabel(DEFAULT_FISHING_PROFIT_SETTINGS)).not.toMatch(CJK);
  });
});

describe('fishing report in zh-CN', () => {
  it('keeps the original Chinese copy and fish names', () => {
    const html = renderToStaticMarkup(panel());
    expect(html).not.toContain('stats.fishing');
    for (const text of ['渔获日报', '本月渔获', '红纹刺鳅', '按鱼种筛选', '手动停止', '异常中断', '耗时 1 小时 1 分钟', '渔获统计读取失败：boom']) {
      expect(html).toContain(text);
    }
    expect(formatDuration(3660)).toBe('1 小时 1 分钟');
    expect(MODE_META.assist.label).toBe('常驻辅助自动提竿');
    expect(formatFishSelectOption('红月雷龙', 12345)).toBe('【金】红月雷龙（累计 1.2w）');
    expect(formatFishSelectOption('虹鳟', 3)).toBe('【紫】虹鳟（累计 3）');
  });
});
