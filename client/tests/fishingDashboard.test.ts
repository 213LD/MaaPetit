import * as React from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  aggregateHourlyFromDays,
  buildDailyTrendSeries,
  buildFishingScopeSnapshot,
  buildHourlySeries,
  buildQualityDonutSegments,
  buildRecentDayKeys,
  buildStarEstimateDonutSegments,
  computeNiceAxisMax,
  formatAxisTick,
  resolveFishIconName,
  sumDaysCatches,
} from '@/utils/fishingDashboard';
import { DEFAULT_FISHING_PROFIT_SETTINGS } from '@/utils/fishingProfit';
import { FishingReportPanel, type FishingDayDoc, type FishingStatsResponse } from '@/components/FishingReportPanel';
import { FishingQualityDonutCard } from '@/components/fishing/FishingQualityDonutCard';
import { FishingSpeciesRankingCard } from '@/components/fishing/FishingSpeciesRankingCard';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';
import { setLocaleLanguage } from './stubs/localeI18n';

vi.mock('@/i18n', async () => (await import('./stubs/localeI18n')).localeI18nModule('zh-CN'));
vi.mock('react-i18next', async () => (await import('./stubs/localeI18n')).localeReactI18nextModule());

const CJK = /[一-鿿]/;

function makeSampleDays(): Record<string, FishingDayDoc> {
  return {
    '2026-11-28': {
      summary: {
        sessions: 1,
        casts: 20,
        catches: 16,
        gold_catches: 1,
        gold_rarity_catches: 1,
        purple_catches: 3,
        radiant_catches: 0,
        new_catches: 0,
        unidentified_catches: 0,
        eats: 0,
        escaped: 2,
        timeouts: 1,
        duration_secs: 1800,
      },
      fish: { 红月雷龙: 1, 虹鳟: 3, 草鱼: 12 },
      sessions: [
        {
          id: 'nov-1',
          session_id: 'nov-1',
          mode: 'coastal',
          started_at: '2026-11-28T09:00:00+08:00',
          ended_at: '2026-11-28T09:30:00+08:00',
          duration_secs: 1800,
          status: 'completed',
          casts: 20,
          catches: 16,
          gold_catches: 1,
          gold_rarity_catches: 1,
          purple_catches: 3,
          new_catches: 0,
          eats: 0,
          escaped: 2,
          timeouts: 1,
          fish: { 红月雷龙: 1, 虹鳟: 3, 草鱼: 12 },
        },
      ],
    },
    '2026-12-09': {
      summary: {
        sessions: 1,
        casts: 25,
        catches: 20,
        gold_catches: 0,
        gold_rarity_catches: 0,
        purple_catches: 5,
        radiant_catches: 1,
        new_catches: 1,
        unidentified_catches: 0,
        eats: 1,
        escaped: 3,
        timeouts: 0,
        duration_secs: 1800,
      },
      fish: { 虹鳟: 5, 草鱼: 15 },
      radiant_fish: { 虹鳟: 1 },
      hourly: {
        '20': { catches: 20, active_secs: 1800 },
      },
      sessions: [
        {
          id: 'dec-9',
          session_id: 'dec-9',
          mode: 'inland_lake',
          started_at: '2026-12-09T20:00:00+08:00',
          ended_at: '2026-12-09T20:30:00+08:00',
          duration_secs: 1800,
          status: 'completed',
          casts: 25,
          catches: 20,
          gold_catches: 0,
          purple_catches: 5,
          radiant_catches: 1,
          new_catches: 1,
          eats: 1,
          escaped: 3,
          timeouts: 0,
          fish: { 虹鳟: 5, 草鱼: 15 },
          radiant_fish: { 虹鳟: 1 },
          hourly: { '20': { catches: 20, active_secs: 1800 } },
        },
      ],
    },
    '2026-12-10': {
      summary: {
        sessions: 2,
        casts: 40,
        catches: 30,
        gold_catches: 2,
        gold_rarity_catches: 2,
        purple_catches: 8,
        radiant_catches: 1,
        new_catches: 2,
        unidentified_catches: 0,
        eats: 1,
        escaped: 4,
        timeouts: 1,
        duration_secs: 3600,
      },
      fish: { 红月雷龙: 2, 虹鳟: 8, 草鱼: 20 },
      radiant_fish: { 红月雷龙: 1 },
      hourly: {
        '08': { catches: 12, active_secs: 1800 },
        '14': { catches: 18, active_secs: 1800 },
      },
      sessions: [
        {
          id: 'dec-10-a',
          session_id: 'dec-10-a',
          mode: 'coastal',
          started_at: '2026-12-10T08:00:00+08:00',
          ended_at: '2026-12-10T08:30:00+08:00',
          duration_secs: 1800,
          status: 'completed',
          casts: 16,
          catches: 12,
          gold_catches: 0,
          purple_catches: 2,
          new_catches: 1,
          eats: 0,
          escaped: 2,
          timeouts: 0,
          fish: { 虹鳟: 2, 草鱼: 10 },
          hourly: { '08': { catches: 12, active_secs: 1800 } },
        },
        {
          id: 'dec-10-b',
          session_id: 'dec-10-b',
          mode: 'inland_lake',
          started_at: '2026-12-10T14:00:00+08:00',
          updated_at: '2026-12-10T14:30:00+08:00',
          duration_secs: 1800,
          status: 'running',
          casts: 24,
          catches: 18,
          gold_catches: 2,
          gold_rarity_catches: 2,
          purple_catches: 6,
          radiant_catches: 1,
          new_catches: 1,
          eats: 1,
          escaped: 2,
          timeouts: 1,
          fish: { 红月雷龙: 2, 虹鳟: 6, 草鱼: 10 },
          radiant_fish: { 红月雷龙: 1 },
          hourly: { '14': { catches: 18, active_secs: 1800 } },
        },
      ],
    },
  };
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

describe('fishingDashboard analytics helpers', () => {
  it('computes scope snapshots and period deltas for session, today, week, month, and history', () => {
    const daysMap = makeSampleDays();

    const sessionSnap = buildFishingScopeSnapshot({
      scope: 'session',
      daysMap,
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    expect(sessionSnap.latestSession?.id).toBe('dec-10-b');
    expect(sessionSnap.catches).toBe(18);
    expect(sessionSnap.goldQuality).toBe(2);
    expect(sessionSnap.purpleQuality).toBe(6);
    expect(sessionSnap.normalQuality).toBe(10);
    expect(sessionSnap.comparison.hasBaseline).toBe(true);

    const todaySnap = buildFishingScopeSnapshot({
      scope: 'today',
      daysMap,
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    expect(todaySnap.catches).toBe(30);
    expect(todaySnap.comparison.hasBaseline).toBe(true);
    expect(todaySnap.comparison.catchesDiff).toBe(10); // 30 vs 20 yesterday
    expect(todaySnap.comparison.catchesDeltaPct).toBe(50);

    const weekSnap = buildFishingScopeSnapshot({
      scope: 'week',
      daysMap,
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    expect(weekSnap.catches).toBe(50); // Dec 9 + Dec 10
    expect(weekSnap.ranking[0].name).toBe('草鱼');
    expect(weekSnap.ranking[0].count).toBe(35);

    const monthSnap = buildFishingScopeSnapshot({
      scope: 'month',
      daysMap,
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    expect(monthSnap.catches).toBe(50);
    expect(monthSnap.comparison.hasBaseline).toBe(true);
    expect(monthSnap.comparison.baselineCatches).toBe(16); // Nov

    const historySnap = buildFishingScopeSnapshot({
      scope: 'history',
      daysMap,
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    expect(historySnap.catches).toBe(66);
    expect(historySnap.comparison.hasBaseline).toBe(false);
  });

  it('builds 24-hour game-day hourly efficiency series and falls back to session started_at', () => {
    const daysMap = makeSampleDays();
    const historySnap = buildFishingScopeSnapshot({
      scope: 'history',
      daysMap,
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    const series = buildHourlySeries(historySnap.hourly);
    expect(series).toHaveLength(24);
    expect(series[0].hour).toBe('06');
    expect(series[series.length - 1].hour).toBe('05');

    // Recorded hourly bucket
    const hour14 = series.find((p) => p.hour === '14')!;
    expect(hour14.catches).toBe(18);
    expect(hour14.cph).toBe(36);

    // Fallback from session started_at on 2026-11-28T09:00:00
    const hour09 = series.find((p) => p.hour === '09')!;
    expect(hour09.catches).toBe(16);
    expect(hour09.cph).toBe(32);
  });

  it('builds daily trend series and quality/star donut segments accurately', () => {
    const daysMap = makeSampleDays();
    const weekKeys = buildRecentDayKeys('2026-12-10', 7);
    expect(weekKeys).toHaveLength(7);
    expect(weekKeys[0]).toBe('2026-12-04');
    expect(weekKeys[6]).toBe('2026-12-10');

    const trend = buildDailyTrendSeries(daysMap, weekKeys, 'rare', 'all', {});
    expect(trend[6].gold).toBe(2);
    expect(trend[6].purple).toBe(8);
    expect(trend[6].value).toBe(10);

    const qualitySegs = buildQualityDonutSegments(5, 15, 30);
    expect(qualitySegs.map((s) => s.pct)).toEqual([10, 30, 60]);

    const starSegs = buildStarEstimateDonutSegments(100, { star1: 65, star2: 30, star3: 5 });
    expect(starSegs.map((s) => s.count)).toEqual([5, 30, 65]);
  });

  it('normalizes OCR fish aliases to canonical handbook icon names', () => {
    expect(resolveFishIconName('虎河豚')).toBe('虎河鲀');
    expect(resolveFishIconName('赤红')).toBe('赤魟');
    expect(resolveFishIconName('虹鳟')).toBe('虹鳟');
  });

  it('backfills archived gold and purple totals in history scope without spilling into normalQuality', () => {
    const daysMap = makeSampleDays();
    const historySnap = buildFishingScopeSnapshot({
      scope: 'history',
      daysMap,
      totals: {
        active_days: 20,
        total_sessions: 30,
        completed_sessions: 30,
        total_casts: 300,
        total_catches: 200,
        total_gold_catches: 10,
        total_gold_rarity_catches: 25,
        total_purple_catches: 60,
        total_radiant_catches: 8,
        total_new_catches: 5,
        total_unidentified_catches: 2,
        total_eats: 3,
        total_escaped: 10,
        total_timeouts: 4,
        total_duration_secs: 7200,
        best_catches_per_hour: 90,
      },
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    expect(historySnap.catches).toBe(200);
    expect(historySnap.goldQuality).toBe(25);
    expect(historySnap.purpleQuality).toBe(60);
    expect(historySnap.normalQuality).toBe(115);
  });

  it('produces non-duplicate undistorted Y-axis bounds and ticks for small integers and decimal rates', () => {
    for (const [raw, allowDecimal, expectedTicks] of [
      [0, false, ['0', '2', '4']],
      [1, false, ['0', '1', '2']],
      [3, false, ['0', '2', '4']],
      [5, false, ['0', '3', '6']],
      [0.4, true, ['0', '0.2', '0.4']],
      [0.5, true, ['0', '0.3', '0.6']],
      [82, false, ['0', '50', '100']],
    ] as const) {
      const maxVal = computeNiceAxisMax(raw, allowDecimal);
      const ticks = [0, 0.5, 1].map((lv) => formatAxisTick(maxVal * lv));
      expect(ticks, `raw=${raw}`).toEqual(expectedTicks);
      expect(new Set(ticks).size, `unique ticks for raw=${raw}`).toBe(3);
    }
  });

  it('uses MM-DD short labels when daily trend crosses month boundaries and day numbers within one month', () => {
    const daysMap = makeSampleDays();
    const crossMonthKeys = buildRecentDayKeys('2026-12-02', 7);
    const crossSeries = buildDailyTrendSeries(daysMap, crossMonthKeys, 'catches', 'all', {});
    expect(crossSeries[0].spansMultipleMonths).toBe(true);
    expect(crossSeries[0].shortLabel).toBe('11-26');
    expect(crossSeries[6].shortLabel).toBe('12-02');

    const singleMonthKeys = buildRecentDayKeys('2026-12-10', 7);
    const singleSeries = buildDailyTrendSeries(daysMap, singleMonthKeys, 'catches', 'all', {});
    expect(singleSeries[0].spansMultipleMonths).toBe(false);
    expect(singleSeries[0].shortLabel).toBe('4');
    expect(singleSeries[6].shortLabel).toBe('10');
  });

  it('aligns comparison delta and share on filtered species and compares sessions by reference even with empty ids', () => {
    const daysMap = makeSampleDays();
    const filteredToday = buildFishingScopeSnapshot({
      scope: 'today',
      daysMap,
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: '虹鳟',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    // Today has 8 虹鳟 vs yesterday's 5 虹鳟 -> +3 (+60%), share 8/30 = 26.7%
    expect(filteredToday.filteredFishTotal).toBe(8);
    expect(filteredToday.filteredSharePct).toBe(26.7);
    expect(filteredToday.comparison.hasBaseline).toBe(true);
    expect(filteredToday.comparison.catchesDiff).toBe(3);
    expect(filteredToday.comparison.catchesDeltaPct).toBe(60);

    // Sessions with missing/empty id must still participate in baseline comparison via object reference
    const emptyIdDays: Record<string, FishingDayDoc> = {
      '2026-12-10': {
        summary: { sessions: 2, catches: 30, duration_secs: 3600 },
        sessions: [
          {
            id: '', session_id: '', mode: 'coastal', started_at: '2026-12-10T08:00:00+08:00',
            ended_at: '2026-12-10T08:30:00+08:00', duration_secs: 1800, status: 'completed',
            casts: 15, catches: 10, gold_catches: 0, new_catches: 0, eats: 0, escaped: 0, timeouts: 0,
          },
          {
            id: '', session_id: '', mode: 'coastal', started_at: '2026-12-10T10:00:00+08:00',
            ended_at: '2026-12-10T10:30:00+08:00', duration_secs: 1800, status: 'completed',
            casts: 25, catches: 20, gold_catches: 0, new_catches: 0, eats: 0, escaped: 0, timeouts: 0,
          },
        ],
      },
    };
    const sessSnap = buildFishingScopeSnapshot({
      scope: 'session',
      daysMap: emptyIdDays,
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    expect(sessSnap.catches).toBe(20);
    expect(sessSnap.comparison.hasBaseline).toBe(true);
    expect(sessSnap.comparison.baselineCatches).toBe(10);
    expect(sessSnap.comparison.catchesDeltaPct).toBe(100);

    // Lightweight helpers match full snapshot
    expect(sumDaysCatches(daysMap, ['2026-12-09', '2026-12-10'])).toBe(50);
    const hourlyMap = aggregateHourlyFromDays(daysMap);
    expect(hourlyMap['14']?.catches).toBe(18);
    expect(hourlyMap['09']?.catches).toBe(16);
  });
});

describe('fishing dashboard interactive components', () => {
  it('renders donut, ranking card, and scope switches without Chinese leaks in en-US', async () => {
    setLocaleLanguage('en-US');
    const donutHtml = renderToStaticMarkup(
      React.createElement(FishingQualityDonutCard, {
        gold: 3,
        purple: 9,
        normal: 18,
        radiant: 2,
        totalCatches: 30,
        starWeights: DEFAULT_FISHING_PROFIT_SETTINGS.starWeights,
      }),
    );
    expect(donutHtml).not.toMatch(CJK);
    expect(donutHtml).toContain('Quality &amp; star mix');

    const snap = buildFishingScopeSnapshot({
      scope: 'month',
      daysMap: makeSampleDays(),
      todayKey: '2026-12-10',
      monthKey: '2026-12',
      knownRarity: {},
      fishFilter: 'all',
      profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    });
    const rankingHtml = renderToStaticMarkup(
      React.createElement(FishingSpeciesRankingCard, {
        items: snap.ranking,
        fishFilter: 'all',
        profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
        onSelectSpecies: vi.fn(),
        onFilterSpecies: vi.fn(),
      }),
    );
    expect(rankingHtml).not.toMatch(CJK);
    expect(rankingHtml).toContain('Top caught species');

    const response: FishingStatsResponse = {
      selected_key: 'uid-1',
      accounts: [],
      stats: {
        schema_version: 1,
        scope: 'account',
        account_key: 'uid-1',
        days: makeSampleDays(),
      },
    };
    const container = await mount(
      React.createElement(FishingReportPanel, {
        data: response,
        expectedAccountKey: 'uid-1',
        loading: false,
        error: '',
        clearing: false,
        monthKey: '2026-12',
        selectedDay: '2026-12-10',
        onRefresh: vi.fn(),
        onClear: vi.fn(),
      }),
    );

    // Switch through scope tabs (Session / Today / 7 Days / All-time) and Hourly chart
    for (const label of ['Session', 'Today', '7 Days', 'All-time', 'Hourly', 'Line', 'Est. stars']) {
      const btn = container.elements('button').find((b) => b.textContent.trim().startsWith(label));
      expect(btn, `Missing button starting with "${label}"`).toBeDefined();
      await React.act(async () => btn!.click());
    }
    expect(container.textContent).not.toMatch(CJK);
  });
});
