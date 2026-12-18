import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AggregatorTabRail, computeVisibleTabCount } from '@/components/aggregator/AggregatorTabRail';
import { createAggregatorDevClient, normalizeAggregatorRequest } from '@/services/aggregatorService';

describe('AggregatorTabRail Priority+ overflow layout', () => {
  const vietnameseWidths = [142, 130, 96, 102, 118, 178, 186]; // 7 long tabs (e.g. vi-VN)

  it('shows all tabs horizontally with no dropdown when the viewport is wide enough', () => {
    const res = computeVisibleTabCount({
      tabWidths: vietnameseWidths,
      availableWidth: 1100,
      compactTriggerWidth: 64,
      activeTriggerWidth: 168,
      activeIndex: 0,
    });
    expect(res).toEqual({ visibleCount: 7, hasOverflow: false, activeInOverflow: false });
  });

  it('keeps unclipped leading tabs visible and moves overflowing tabs into the dropdown', () => {
    // Budget for visible tabs + compact trigger (64) + railPadding (12):
    // available = 560 -> budget = 484
    // tab0 (142+4=146), tab1 (130+4=134 -> 280), tab2 (96+4=100 -> 380), tab3 (102+4=106 -> 486 > 484)
    const res = computeVisibleTabCount({
      tabWidths: vietnameseWidths,
      availableWidth: 560,
      compactTriggerWidth: 64,
      activeTriggerWidth: 168,
      activeIndex: 1,
    });
    expect(res).toEqual({ visibleCount: 3, hasOverflow: true, activeInOverflow: false });
  });

  it('reserves activeTriggerWidth when the selected tab is inside the overflow menu without clipping', () => {
    // available = 560, activeIndex = 5 (in overflow), activeTriggerWidth = 168:
    // budget = 560 - 12 - 168 = 380 -> tab0 (146) + tab1 (134) = 280 <= 380, tab2 (+100 = 380 <= 380) -> 3 visible!
    const fit3 = computeVisibleTabCount({
      tabWidths: vietnameseWidths,
      availableWidth: 560,
      compactTriggerWidth: 64,
      activeTriggerWidth: 168,
      activeIndex: 5,
    });
    expect(fit3).toEqual({ visibleCount: 3, hasOverflow: true, activeInOverflow: true });

    // Slightly narrower (540): budget = 540 - 12 - 168 = 360 -> drops tab2 so nothing clips (2 visible + active trigger).
    const fit2 = computeVisibleTabCount({
      tabWidths: vietnameseWidths,
      availableWidth: 540,
      compactTriggerWidth: 64,
      activeTriggerWidth: 168,
      activeIndex: 5,
    });
    expect(fit2).toEqual({ visibleCount: 2, hasOverflow: true, activeInOverflow: true });
  });

  it('falls back cleanly to 0 inline tabs (full dropdown) on very narrow containers', () => {
    const res = computeVisibleTabCount({
      tabWidths: vietnameseWidths,
      availableWidth: 180,
      compactTriggerWidth: 64,
      activeTriggerWidth: 168,
      activeIndex: 0,
    });
    expect(res).toEqual({ visibleCount: 0, hasOverflow: true, activeInOverflow: true });
  });
});

describe('normalizeAggregatorRequest source alignment', () => {
  it('rejects invalid or padded source strings matching Rust AggregatorSource validation', () => {
    expect(() =>
      normalizeAggregatorRequest({ endpoint: 'shop_items', source: ' gameta_asia ' as never }),
    ).toThrow('Invalid aggregator source');
    expect(() =>
      normalizeAggregatorRequest({ endpoint: 'shop_items', source: 'invalid' as never }),
    ).toThrow('Invalid aggregator source');
  });

  it('includes search in vegetable_prices cache key only for external gameta sources', () => {
    const cn = normalizeAggregatorRequest({
      endpoint: 'vegetable_prices',
      source: 'cn',
      search: '番茄',
    });
    expect(cn.query.search).toBeUndefined();
    expect(cn.key.startsWith('vegetable_prices:')).toBe(true);

    const asia = normalizeAggregatorRequest({
      endpoint: 'vegetable_prices',
      source: 'gameta_asia',
      search: '番茄',
    });
    expect(asia.query.search).toBe('番茄');
    expect(asia.key.startsWith('gameta_asia:vegetable_prices:')).toBe(true);
  });

  it('keeps single roving tabIndex=0 on the active tab', () => {
    const html = renderToStaticMarkup(
      createElement(AggregatorTabRail, {
        tabs: [
          { id: 'channel:shop', domId: 'tab-shop', label: 'Shop' },
          { id: 'channel:vegetable_price', domId: 'tab-veg', label: 'Veg' },
          { id: 'favorites', domId: 'tab-fav', label: 'Fav', badge: 2 },
        ],
        activeId: 'channel:vegetable_price',
        onSelect: vi.fn(),
        ariaLabel: 'Channels',
        moreLabel: 'More',
      }),
    );
    expect(html.match(/tabIndex="0"|tabindex="0"/g)).toHaveLength(1);
    expect(html).toContain('id="tab-veg" role="tab" aria-selected="true" aria-controls="aggregator-panel" tabindex="0"');
  });

  it('clears source-prefixed in-flight entries by endpoint in dev client', async () => {
    let resolveFirst!: (resp: Response) => void;
    let calls = 0;
    const fetcher = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ success: true, data: { items: [{ id: 'fresh' }], pagination: { total: 1 } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
    const client = createAggregatorDevClient(fetcher as unknown as typeof fetch, () => Date.parse('2026-12-08T13:00:00+08:00'));
    const inflight = client.fetch({ endpoint: 'shop_items', source: 'gameta_asia' });
    client.clear('shop_items');
    const second = await client.fetch({ endpoint: 'shop_items', source: 'gameta_asia' });
    expect(second.source).toBe('network_fresh');
    expect(calls).toBe(2);
    resolveFirst(
      new Response(JSON.stringify({ success: true, data: { items: [{ id: 'old' }], pagination: { total: 1 } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await inflight;
  });
});
