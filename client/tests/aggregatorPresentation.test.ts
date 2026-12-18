import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import AggregatorPage from '../src/components/AggregatorPage';
import { aggregatorWindowKey } from '../src/services/aggregatorService';
import { getItemDisplayPrice } from '../src/components/aggregator/aggregatorUtils';
import { mergeVegetablePlayers } from '../src/services/aggregatorService';
import type { AggregatorItem } from '../src/market/contract';

const fixture = vi.hoisted(() => ({ channel: 'shop', view: 'card', source: 'cn', reset: false, response: null as unknown, owners: {} as Record<string, string>, now: Date.parse('2026-12-08T12:00:00+08:00') }));
vi.mock('../src/stores/appStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/stores/appStore')>();
  const mockStore = Object.assign(
    (selector?: (state: Record<string, unknown>) => unknown) => {
      const state = { ...actual.useAppStore.getState(), aggregatorSource: fixture.source };
      return selector ? selector(state) : state;
    },
    actual.useAppStore,
  );
  return { ...actual, useAppStore: mockStore };
});
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useState: (initial: unknown) => {
    if (initial === 'shop') return [fixture.channel, vi.fn()];
    return actual.useState(initial as never);
  } };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }));
vi.mock('../src/components/aggregator/useAggregatorFeed', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/components/aggregator/useAggregatorFeed')>();
  return { ...actual, useAggregatorFeed: () => ({ response: fixture.response, loading: false, error: '', reset: fixture.reset, now: fixture.now, status: null, crops: [], hot: [], load: vi.fn(), updateItem: vi.fn(), resetPending: fixture.reset }) };
});
vi.mock('../src/services/aggregatorService', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/aggregatorService')>();
  return { ...actual, getAggregatorOwnerTokens: () => fixture.owners };
});
vi.mock('../src/components/aggregator/aggregatorUtils', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/components/aggregator/aggregatorUtils')>();
  return { ...actual, loadSavedViewMode: () => fixture.view };
});
function response(endpoint: string, items: AggregatorItem[]) {
  return { endpoint, windowKey: aggregatorWindowKey(endpoint as 'shop_items', fixture.now), cooldownUntil: 0, source: 'network_fresh', stale: false, data: { items, pagination: { total: items.length } } };
}
beforeEach(() => { fixture.channel = 'shop'; fixture.view = 'card'; fixture.source = 'cn'; fixture.reset = false; fixture.response = null; fixture.owners = {}; });
describe('F-01 reset wording', () => {
  it('renders one reset notice and current periodic footer with no response', () => {
    fixture.channel = 'vegetable_price'; fixture.reset = true;
    const html = renderToStaticMarkup(createElement(AggregatorPage));
    expect(html.match(/aggregator\.resetNotice/g)).toHaveLength(1);
    expect(html).toContain('2026-12-08#12'); expect(html).not.toContain('aggregator.rolling');
  });
  it('shows the accepted current-window data without the reset notice', () => {
    fixture.channel = 'vegetable_price'; fixture.response = response('vegetable_prices', [{ id: 'new', crops_data: '小麦:24' }]);
    const html = renderToStaticMarkup(createElement(AggregatorPage));
    expect(html).toContain('小麦'); expect(html).not.toContain('aggregator.resetNotice');
  });
});
describe('F-02 catalog price and metadata', () => {
  it.each(['card', 'list'])('renders catalog fallback and category in %s without null or fabricated zero', view => {
    fixture.view = view; fixture.response = response('shop_items', [{ id: 'catalog', item_name: 'fixture', price: null, catalog_price: 540, catalog_category: '家具', notes: null }]);
    const html = renderToStaticMarkup(createElement(AggregatorPage));
    expect(html).toContain('540'); expect(html).toContain('aggregator.currency'); expect(html).toContain('aggregator.catalogCategory.furniture'); expect(html).not.toContain('null');
    fixture.response = response('shop_items', [{ id: 'no-price', item_name: 'fixture', price: null, catalog_price: null, notes: null }]);
    expect(renderToStaticMarkup(createElement(AggregatorPage))).not.toContain('aggregator.price');
  });
  it('preserves explicit zero, prefers item price and rejects absent/invalid prices', () => {
    expect(getItemDisplayPrice({ id: 1, price: 0, catalog_price: 540 })).toBe(0);
    expect(getItemDisplayPrice({ id: 1, price: '100', catalog_price: 540 })).toBe(100);
    for (const item of [{ id: 1 }, { id: 1, price: null }, { id: 1, price: '' }, { id: 1, price: ' ' }, { id: 1, price: 'NaN' }]) expect(getItemDisplayPrice(item)).toBeNull();
  });
  it('renders the shop multi-condition filter bar and item attribute chips only on the shop channel', () => {
    fixture.channel = 'shop';
    fixture.response = response('shop_items', [{
      id: 'item-1',
      item_name: '冬日雪宴发饰',
      catalog_category: '服饰',
      catalog_subcategory: '饰品',
      catalog_item_type: '头饰',
      catalog_colors: '|蓝色|粉色|',
      catalog_materials: '|布艺|',
      catalog_style: '浪漫',
      catalog_quality: '紫色',
    }]);
    const shopHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(shopHtml).toContain('data-testid="aggregator-shop-filter-bar"');
    expect(shopHtml).toContain('aggregator.catalogCategory.clothing');
    expect(shopHtml).toContain('data-shop-item-attrs="true"');
    expect(shopHtml).toContain('aggregator.catalogColor.blue');
    expect(shopHtml).toContain('aggregator.catalogColor.pink');
    expect(shopHtml).toContain('aggregator.catalogMaterial.fabric');
    expect(shopHtml).toContain('aggregator.catalogStyle.romantic');

    fixture.channel = 'wanted';
    fixture.response = response('wanted_items', [{ id: 'w-1', item_name: '求购木材' }]);
    const wantedHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(wantedHtml).not.toContain('data-testid="aggregator-shop-filter-bar"');
  });
});
describe('F-03 player grouping retains all original interactions', () => {
  const rows = [{ id: 'a', author_uid: '123456789', star_code: 'AB12CD34', crops_data: '小麦:24', likes: 2 }, { id: 'b', author_uid: '123456789', star_code: 'AB12CD34', crops_data: '辣椒:19', likes: 3 }, { id: 'c', star_code: 'CD34EF56', crops_data: '水稻:6' }];
  it.each(['card', 'list'])('merges the same player in %s and keeps both per-item likes and own deletes', view => {
    fixture.channel = 'vegetable_price'; fixture.view = view; fixture.owners = { a: 'fixture-a', b: 'fixture-b' }; fixture.response = response('vegetable_prices', rows);
    const html = renderToStaticMarkup(createElement(AggregatorPage));
    expect(html.match(view === 'card' ? /<article/g : /<tr class=/g)).toHaveLength(2);
    expect(html).toContain('小麦'); expect(html).toContain('辣椒'); expect(html).toContain('水稻');
    expect(html).toContain('data-vegetable-record="a"'); expect(html).toContain('data-vegetable-record="b"');
    expect(html.match(/common\.delete/g)).toHaveLength(2); expect(html.match(/aria-label="aggregator.like/g)).toHaveLength(3);
    expect(html).not.toContain('fixture-a'); expect(html).not.toContain('fixture-b');
  });
  it('preserves server order and all original record IDs after filtering/grouping', () => {
    const groups = mergeVegetablePlayers([...rows].reverse());
    expect(groups.map(g => g.key)).toEqual(['star:CD34EF56', 'uid:123456789']);
    expect(groups[1].items.map(i => i.id)).toEqual(['b', 'a']);
    expect(groups[1].crops.map(c => c.price)).toEqual([19, 24]);
  });
  it('uses crop names as vegetable card title and hides redundant upstream star-code/UID content notes', () => {
    fixture.channel = 'vegetable_price';
    fixture.view = 'card';
    fixture.response = response('vegetable_prices', [
      { id: 'v1', author_name: 'Millet', star_code: 'NQHY2P8G', crops_data: '辣椒:24', content: '星空码: NQHY2P8G' },
      { id: 'v2', author_name: 'Alice', star_code: 'AB12CD34', crops_data: '番茄:46', content: '开岛到晚市前' },
    ]);
    const html = renderToStaticMarkup(createElement(AggregatorPage));
    expect(html).toMatch(/<h3[^>]*>辣椒<\/h3>/);
    expect(html).toMatch(/<h3[^>]*>番茄<\/h3>/);
    expect(html).not.toContain('星空码: NQHY2P8G');
    expect(html).toContain('开岛到晚市前');
  });
});
describe('F-05 scoped theme contrast', () => {
  const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
  const read = (file: string) => JSON.parse(readFileSync(new URL(`../src/themes/presets/${file}.json`, import.meta.url), 'utf8'));
  const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const luminance = (color: number[]) => color.reduce((sum, c, i) => sum + [.2126, .7152, .0722][i] * (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4), 0);
  const contrast = (a: number[], b: number[]) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  it('limits overrides to the page and portal surface and binds unified CTA tokens to CSS', () => {
    expect(css).toContain(":is([data-testid='aggregator-page'], .aggregator-surface)");
    expect(css).toContain('--aggregator-accent-text: color-mix(in srgb, var(--color-accent-hover) 88%, var(--color-text-primary))');
    expect(css).toContain('--aggregator-on-accent: var(--color-cta-text, var(--color-on-accent))');
    expect(css).toContain('--aggregator-accent-fill: var(--color-cta-bg, var(--color-accent))');
    expect(css).toContain('.aggregator-primary {');
    expect(css).toContain('background: var(--aggregator-accent-fill) !important;');
    const html = renderToStaticMarkup(createElement(AggregatorPage));
    expect(html).toContain('aggregator-primary');
    expect(html).not.toContain('!bg-accent !text-on-accent');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('data-testid="aggregator-tab-rail"');
    expect(html).toContain('aggregator.channels.featured_flower');
    expect(html).toContain('aggregator.openSite');
    fixture.source = 'gameta_asia';
    fixture.response = response('shop_items', [
      { id: 'glenn-cat-30161', item_name: '苹果', price: 120, item_count: 14, gameta_catalog_item: true },
    ]);
    try {
      const externalHtml = renderToStaticMarkup(createElement(AggregatorPage));
      expect(externalHtml).not.toContain('aggregator.openSite');
      expect(externalHtml).not.toContain('aggregator.channels.featured_flower');
      expect(externalHtml).not.toContain('06:00 ·');
      expect(externalHtml).toContain('aggregator.publishExternalHint');
      expect(externalHtml).toContain('aggregator.catalogPlanets');
      expect(externalHtml).toContain('aggregator.catalogSelectHint');
      expect(externalHtml).not.toContain('aggregator.noCode');

      fixture.channel = 'vegetable_price';
      fixture.response = response('vegetable_prices', [
        { id: 'gm-p1', star_code: 'AA11BB22', crops_data: '番茄:45' },
      ]);
      const externalVegHtml = renderToStaticMarkup(createElement(AggregatorPage));
      expect(externalVegHtml).not.toContain('aggregator.reportRiskBannerTitle');
      fixture.source = 'cn';
      const cnVegHtml = renderToStaticMarkup(createElement(AggregatorPage));
      expect(cnVegHtml).toContain('aggregator.reportRiskBannerTitle');
    } finally {
      fixture.channel = 'shop';
      fixture.source = 'cn';
      fixture.response = null;
    }
  });
  it.each(['quece', 'petit', 'starlight', 'sakura', 'terracotta', 'violet', 'twilight', 'crimson'])('meets 4.5 for light %s fill/hover and accent text on all light surfaces', name => {
    const mode = read('light'), accent = read(`accents/${name}`), primary = rgb(mode.text.primary), hover = rgb(accent.hover);
    for (const mix of [.88, .78]) {
      const color = hover.map((c, i) => c * mix + primary[i] * (1 - mix));
      expect(contrast(color, rgb(mode.bg.secondary))).toBeGreaterThanOrEqual(4.5);
      for (const bg of [mode.bg.primary, mode.bg.secondary, mode.bg.tertiary]) expect(contrast(color, rgb(bg))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
