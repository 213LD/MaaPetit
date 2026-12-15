import * as React from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { FishingReportPanel, type FishingStatsResponse } from '@/components/FishingReportPanel';
import type { SelectDropdownProps } from '@/components/ui/SelectDropdown';
import { makeWorkbenchDom } from './stubs/workbenchDom';

// Exercise the panel's options and controlled value through the dropdown's public API.
vi.mock('@/components/ui/SelectDropdown', () => ({
  SelectDropdown: (props: SelectDropdownProps) => React.createElement('div', {
    'data-fish-filter': props.value,
  }, props.options.map(option => React.createElement('button', {
    key: option.value, onClick: () => props.onChange(option.value),
  }, option.leading, option.label))),
}));
vi.mock('@/components/FishingProfitCard', () => ({ FishingProfitCard: () => null }));
// The panel's copy and helpers resolve through i18n; use the real zh-CN locale so Chinese labels stay asserted.
vi.mock('@/i18n', async () => (await import('./stubs/localeI18n')).localeI18nModule('zh-CN'));
vi.mock('react-i18next', async () => (await import('./stubs/localeI18n')).localeReactI18nextModule());

const day = '2026-12-01';
function panel(fish: Record<string, number>, key = 'account-a', history = false, selectedDay = day) {
  const data = {
    selected_key: key, accounts: [],
    stats: { account_key: key, days: { [selectedDay]: { fish, sessions: history ? [{ mode: 'spot', fish, catches: 2 }] : [] } } },
  } as unknown as FishingStatsResponse;
  return React.createElement(FishingReportPanel, {
    data, expectedAccountKey: key, loading: false, error: '', clearing: false,
    monthKey: '2026-12', selectedDay,
    onRefresh: vi.fn(), onClear: vi.fn(),
  });
}

let root: Root | undefined;
afterEach(async () => {
  if (root) await React.act(async () => root!.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

it('uses catalog rarity for option dots when old ledgers omit rarity metadata', () => {
  const html = renderToStaticMarkup(panel({ 红月雷龙: 2, 虹鳟: 1 }));
  expect(html).toMatch(/bg-amber-400[^>]*><\/span>【金】红月雷龙/);
  expect(html).toMatch(/bg-purple-400[^>]*><\/span>【紫】虹鳟/);
});

it('falls back to all fish when a refreshed account no longer contains the selected species', async () => {
  const dom = makeWorkbenchDom();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  const { createRoot } = await import('react-dom/client');
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  root = createRoot(container as unknown as HTMLElement);
  await React.act(async () => root!.render(panel({ 红月雷龙: 2 })));
  const option = dom.document.body.elements('button').find(b => b.textContent.includes('【金】红月雷龙'))!;
  expect(option).toBeDefined();
  await React.act(async () => option.click());
  const filterValue = () => dom.document.body.elements('div')
    .find(el => el.getAttribute('data-fish-filter') !== null)?.getAttribute('data-fish-filter');
  expect(filterValue()).toBe('红月雷龙');
  await React.act(async () => root!.render(panel({ 虹鳟: 3 }, 'account-b')));
  expect(filterValue()).toBe('all');
});

it.each([['account-b', day], ['account-a', '2026-12-02']])(
  'resets the retired mode filter without spot history on %s / %s', async (key, date) => {
    const dom = makeWorkbenchDom();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', dom.document.defaultView);
    const { createRoot } = await import('react-dom/client');
    const container = dom.document.body.appendChild(dom.document.createElement('div'));
    root = createRoot(container as unknown as HTMLElement);
    await React.act(async () => root!.render(panel({ 虹鳟: 2 }, 'account-a', true)));
    const button = (label: string) => dom.document.body.elements('button').find(b => b.textContent === label);
    await React.act(async () => button('定点（历史）')!.click());
    expect(button('定点（历史）')!.getAttribute('class')).toContain('active');
    await React.act(async () => root!.render(panel({ 虹鳟: 3 }, key, false, date)));
    expect(button('定点（历史）')).toBeUndefined();
    expect(button('全部')!.getAttribute('class')).toContain('active');
  },
);
