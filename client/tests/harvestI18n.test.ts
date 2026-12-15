import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocaleLanguage } from './stubs/localeI18n';
import { HarvestOverviewPanel } from '@/components/HarvestOverviewPanel';
import { HarvestReportPanel } from '@/components/HarvestReportPanel';
import type { SelectDropdownProps } from '@/components/ui/SelectDropdown';
import { DEFAULT_FISHING_PROFIT_SETTINGS } from '@/utils/fishingProfit';
import { HARVEST_KIND_META, type HarvestKind, type HarvestKindLedger } from '@/utils/harvestStats';

vi.mock('@/i18n', async () => (await import('./stubs/localeI18n')).localeI18nModule('zh-CN'));
vi.mock('react-i18next', async () => (await import('./stubs/localeI18n')).localeReactI18nextModule());
// Render the dropdown options inline so their labels are part of the markup.
vi.mock('@/components/ui/SelectDropdown', () => ({
  SelectDropdown: (props: SelectDropdownProps) =>
    React.createElement(
      'div',
      { 'aria-label': props.ariaLabel },
      props.options.map((option) => React.createElement('span', { key: option.value }, option.label)),
    ),
}));

const CJK = /[一-鿿]/;
const DAY = '2026-12-01';
const SPECIES: Record<HarvestKind, string> = { shore: '油画海扇蛤', insect: '黑丽翅蜻' };
const LOCALIZED: Record<HarvestKind, Record<string, string>> = {
  shore: { 'vi-VN': 'Sò Điệp Sơn Dầu' },
  insect: { 'vi-VN': 'Chuồn Chuồn Bướm' },
};

function ledger(kind: HarvestKind): HarvestKindLedger {
  const name = SPECIES[kind];
  const session = {
    id: 's1', session_id: 's1', kind, started_at: `${DAY}T08:00:00+08:00`, ended_at: `${DAY}T09:30:00+08:00`,
    duration_secs: 5400, status: 'completed', catches: 6, purple_catches: 1, gold_rarity_catches: 1,
    radiant_catches: 1, new_catches: 1, species: { [name]: 6 }, radiant_species: { [name]: 1 },
  };
  return {
    totals: {
      first_recorded_at: `${DAY}T08:00:00+08:00`, active_days: 1, total_sessions: 1, completed_sessions: 1,
      total_catches: 6, total_gold_rarity_catches: 1, total_purple_catches: 1, total_radiant_catches: 1,
      total_new_catches: 1, total_duration_secs: 5400, best_catches_per_hour: 4,
      species: { [name]: { count: 6, radiant_count: 1, last_caught_at: `${DAY}T09:00:00+08:00` } },
    },
    days: {
      [DAY]: {
        summary: { sessions: 1, completed_sessions: 1, catches: 6, radiant_catches: 1, new_catches: 1, duration_secs: 5400 },
        species: { [name]: 6 }, radiant_species: { [name]: 1 },
        hourly: { '08': { catches: 4, active_secs: 3600 }, '09': { catches: 2, active_secs: 1800 } },
        last_catch: { time: `${DAY}T09:00:00+08:00`, name, radiant: true },
        sessions: [session],
      },
    },
  } as unknown as HarvestKindLedger;
}

function renderPanels(kind: HarvestKind, emptyLedger = false): string {
  const data = emptyLedger ? undefined : ledger(kind);
  const common = {
    kind, ledger: data, loading: false, profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
    onChangeProfitSettings: vi.fn(), canOpenAssist: true, onNavigateAssist: vi.fn(),
  };
  return [
    renderToStaticMarkup(React.createElement(HarvestOverviewPanel, {
      ...common, hasData: !emptyLedger, availableDaysCount: emptyLedger ? 0 : 1,
      speciesQuery: '', onSpeciesQueryChange: vi.fn(), speciesRarityFilter: 'all',
      onSpeciesRarityFilterChange: vi.fn(), speciesSort: 'count', onSpeciesSortChange: vi.fn(),
    })),
    renderToStaticMarkup(React.createElement(HarvestReportPanel, {
      ...common, error: '', monthKey: '2026-12', selectedDay: DAY, onSelectedDayChange: vi.fn(),
    })),
  ].join('\n');
}

function cjkSnippets(html: string): string[] {
  return html.replace(/<[^>]*>/g, '\n').split('\n').concat(
    Array.from(html.matchAll(/(?:title|placeholder|aria-label)="([^"]*)"/g), (m) => m[1]),
  ).filter((text) => CJK.test(text));
}

afterEach(() => setLocaleLanguage('zh-CN'));

describe.each(['shore', 'insect'] as const)('harvest %s panels', (kind) => {
  it.each(['vi-VN', 'en-US'])('render without Chinese in %s', (language) => {
    setLocaleLanguage(language);
    const html = renderPanels(kind);
    expect(cjkSnippets(html)).toEqual([]);
    const localized = LOCALIZED[kind][language];
    if (localized) expect(html).toContain(localized);
    expect(cjkSnippets(renderPanels(kind, true))).toEqual([]);
  });

  it('keeps the original Chinese copy in zh-CN', () => {
    setLocaleLanguage('zh-CN');
    const html = renderPanels(kind);
    const short = kind === 'shore' ? '赶海' : '捕虫';
    expect(html).toContain(`累计${short}收获`);
    expect(html).toContain(`当日${short}收获`);
    expect(html).toContain(SPECIES[kind]);
    expect(html).toContain('2026 年 12 月 1 日（周二）');
    expect(html).toContain('月度记录日历');
    expect(html).toContain('按 06:00 游戏日统计');
    expect(html).toContain('当日记录场次（1 场）');
    expect(html).toMatch(/>一<.*>二<.*>日</s);
    expect(renderPanels(kind, true)).toContain(HARVEST_KIND_META[kind].emptyHint);
  });
});

describe('HARVEST_KIND_META', () => {
  it('reads labels from the active language', () => {
    setLocaleLanguage('zh-CN');
    expect(HARVEST_KIND_META.shore.shortLabel).toBe('赶海');
    expect(HARVEST_KIND_META.insect.clearLabel).toBe('捕虫统计');
    expect(HARVEST_KIND_META.shore.reportLabel).toBe('赶海报告');
    setLocaleLanguage('vi-VN');
    expect(HARVEST_KIND_META.shore.shortLabel).toBe('Sinh vật bờ biển');
    expect(HARVEST_KIND_META.insect.shortLabel).toBe('Bắt côn trùng');
    setLocaleLanguage('en-US');
    expect(HARVEST_KIND_META.shore.clearLabel).toBe('clamming stats');
    expect(HARVEST_KIND_META.insect.reportLabel).toBe('Bug Catching Report');
  });
});
