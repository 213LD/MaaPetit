import { afterEach, describe, expect, it, vi } from 'vitest';
import { aggregatorWindowKey } from '../src/services/aggregatorService';
import {
  addAggregatorVegetablePriceSubscription,
  buildAggregatorVegetablePriceAlertText,
  dispatchAggregatorVegetablePriceSubscriptions,
  findAggregatorVegetablePriceAlerts,
  loadAggregatorVegetablePriceSubscriptions,
  MAX_PRICE_ALERTS_PER_MESSAGE,
  MAX_STAR_CODES_PER_PRICE_ALERT,
  MAX_VEGETABLE_PRICE_SUBSCRIPTIONS,
  persistVegetablePriceDispatch,
  sanitizeAggregatorVegetablePriceSubscriptions,
  selectAggregatorVegetablePriceAlertBatch,
  saveAggregatorVegetablePriceSubscriptions,
} from '@/aggregator/aggregatorVegetablePriceSubscriptions';

afterEach(() => vi.unstubAllGlobals());

describe('aggregator vegetable price subscriptions', () => {
  it('adds one subscription per crop and one overall subscription within the configured cap', () => {
    const crop = addAggregatorVegetablePriceSubscription([], '小麦');
    expect(crop.status).toBe('added');
    expect(addAggregatorVegetablePriceSubscription(crop.subscriptions, '小麦').status).toBe('duplicate');
    const all = addAggregatorVegetablePriceSubscription(crop.subscriptions, null);
    expect(all.status).toBe('added');
    expect(addAggregatorVegetablePriceSubscription(all.subscriptions, 'unknown').status).toBe('invalid');
    const crops = ['小麦', '辣椒', '水稻', '番茄', '菠萝', '卷心菜', '玉米', '土豆', '甜瓜', '胡萝卜'];
    const full = crops.slice(0, MAX_VEGETABLE_PRICE_SUBSCRIPTIONS).map((name, index) => ({ id: String(index), crop: name }));
    expect(addAggregatorVegetablePriceSubscription(full, null).status).toBe('limit');
  });

  it('sanitizes saved scopes and contains local storage failures', () => {
    expect(sanitizeAggregatorVegetablePriceSubscriptions([
      { id: 'one', crop: '小麦' },
      { id: 'duplicate', crop: '小麦' },
      { id: 'bad', crop: 'unknown' },
      { id: 'all', crop: null },
    ])).toEqual([{ id: 'one', crop: '小麦' }, { id: 'all', crop: null }]);
    vi.stubGlobal('localStorage', { getItem: () => '{bad', setItem: () => { throw new Error('blocked'); } });
    expect(loadAggregatorVegetablePriceSubscriptions()).toEqual([]);
    expect(saveAggregatorVegetablePriceSubscriptions([{ id: 'one', crop: '小麦' }])).toBe(false);
  });

  it('accepts only numeric last-notified prices from stored data', () => {
    const subscriptions = sanitizeAggregatorVegetablePriceSubscriptions([
      { id: 'null', crop: '小麦', lastNotifiedPrice: null },
      { id: 'empty', crop: '辣椒', lastNotifiedPrice: '' },
      { id: 'false', crop: '水稻', lastNotifiedPrice: false },
      { id: 'valid', crop: '番茄', lastNotifiedPrice: 24 },
    ]);

    expect(subscriptions.slice(0, 3).every((subscription) => !('lastNotifiedPrice' in subscription))).toBe(true);
    expect(subscriptions[3].lastNotifiedPrice).toBe(24);
  });

  it('finds the current crop or overall maximum and limits unique star codes', () => {
    const subscriptions = [
      { id: 'wheat', crop: '小麦' },
      { id: 'all', crop: null },
    ] as const;
    const items = [
      { id: 1, star_code: 'AB12CD34', crops_data: '小麦:24,番茄:48' },
      { id: 2, star_code: 'EF56GH78', crops_data: '小麦:18,胡萝卜:48' },
      { id: 3, star_code: 'JK12LM34', crops_data: '草莓:47' },
      { id: 4, star_code: 'NO56PQ78', status: 'sold_out', crops_data: '番茄:48' },
      { id: 5, star_code: 'invalid', crops_data: '胡萝卜:48' },
      { id: 6, star_code: 'ST12UV34', crops_data: '小麦:24,番茄:48' },
      { id: 7, star_code: 'WX56YZ78', crops_data: '小麦:24,番茄:48' },
    ] as const;
    const alerts = findAggregatorVegetablePriceAlerts(subscriptions, items as never, Date.parse('2026-12-14T13:00:00+08:00'));
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({ subscription: { id: 'wheat' }, price: 24, crops: ['小麦'], starCodes: ['AB12CD34', 'ST12UV34', 'WX56YZ78'] });
    expect(alerts[1]).toMatchObject({ subscription: { id: 'all' }, price: 48, crops: ['番茄', '胡萝卜'], starCodes: ['AB12CD34', 'EF56GH78', 'ST12UV34'] });
    expect(MAX_STAR_CODES_PER_PRICE_ALERT).toBe(3);
  });

  it('sends only new highs within a window and starts a fresh high in the next window', () => {
    const now = Date.parse('2026-12-14T13:00:00+08:00');
    const subscription = { id: 'wheat', crop: '小麦', lastNotifiedWindow: aggregatorWindowKey('vegetable_prices', now), lastNotifiedPrice: 18 };
    expect(findAggregatorVegetablePriceAlerts([subscription], [{ id: 1, crops_data: '小麦:18' }] as never, now)).toEqual([]);
    expect(findAggregatorVegetablePriceAlerts([subscription], [{ id: 1, crops_data: '小麦:24' }] as never, now)).toHaveLength(1);
    expect(findAggregatorVegetablePriceAlerts([subscription], [{ id: 1, crops_data: '小麦:12' }] as never, Date.parse('2026-12-14T20:30:00+08:00'))).toHaveLength(1);
  });

  it('keeps alert messages to a bounded number of scopes and codes', () => {
    const now = Date.parse('2026-12-14T13:00:00+08:00');
    const subscriptions = Array.from({ length: MAX_PRICE_ALERTS_PER_MESSAGE + 1 }, (_, index) => ({ id: `id-${index}`, crop: '小麦' }));
    const alerts = subscriptions.map((subscription) => ({
      subscription,
      windowKey: aggregatorWindowKey('vegetable_prices', now),
      price: 24,
      crops: ['小麦'],
      starCodes: ['AB12CD34', 'EF56GH78', 'JK12LM34', 'NO56PQ78'],
    }));
    const content = buildAggregatorVegetablePriceAlertText(alerts, {
      allCrops: 'All crops', highestPrice: 'new high', price: 'price', starCodes: 'codes', noStarCodes: 'none', currency: 'coins',
    });
    expect(content.split('new high')).toHaveLength(MAX_PRICE_ALERTS_PER_MESSAGE + 1);
    expect(content).not.toContain('NO56PQ78');
  });

  it('removes deleted subscriptions before selecting a message batch', () => {
    const crops = ['小麦', '辣椒', '水稻', '番茄', '菠萝', '卷心菜'];
    const subscriptions = crops.map((crop, index) => ({ id: `id-${index}`, crop }));
    const alerts = subscriptions.map((subscription) => ({
      subscription,
      windowKey: 'window',
      price: 24,
      crops: [subscription.crop],
      starCodes: [],
    }));

    const oneRemoved = selectAggregatorVegetablePriceAlertBatch(alerts.slice(0, 2), subscriptions.slice(1, 2));
    expect(oneRemoved.batch.map((alert) => alert.subscription.id)).toEqual(['id-1']);
    expect(oneRemoved.hasMore).toBe(false);

    const refillBatch = selectAggregatorVegetablePriceAlertBatch(alerts, subscriptions.slice(1));
    expect(refillBatch.batch.map((alert) => alert.subscription.id)).toEqual(['id-1', 'id-2', 'id-3', 'id-4', 'id-5']);
    expect(refillBatch.hasMore).toBe(false);

    const fullBatch = selectAggregatorVegetablePriceAlertBatch(alerts, subscriptions);
    expect(fullBatch.batch).toHaveLength(MAX_PRICE_ALERTS_PER_MESSAGE);
    expect(fullBatch.hasMore).toBe(true);
  });

  it('does not repeat the crop name in a single-crop alert', () => {
    const content = buildAggregatorVegetablePriceAlertText([{
      subscription: { id: 'wheat', crop: '小麦' },
      windowKey: 'window',
      price: 24,
      crops: ['小麦'],
      starCodes: [],
    }], {
      allCrops: 'All crops', highestPrice: 'highest price', price: 'price', starCodes: 'codes', noStarCodes: 'none', currency: 'coins',
    });

    expect(content).toContain('小麦 · highest price：price 24 coins');
    expect(content).not.toContain('highest price：小麦');
  });

  it('isolates single fetch failures and stale or wrong-window responses while still delivering healthy alerts', async () => {
    const checkedAt = Date.parse('2026-12-14T13:00:00+08:00');
    const windowKey = aggregatorWindowKey('vegetable_prices', checkedAt);
    const subscriptions = [
      { id: 'fail', crop: '小麦' },
      { id: 'stale', crop: '辣椒' },
      { id: 'wrong-window', crop: '水稻' },
      { id: 'ok', crop: '番茄' },
    ];
    const sendAlert = vi.fn(async () => true);

    const result = await dispatchAggregatorVegetablePriceSubscriptions(
      subscriptions,
      checkedAt,
      async (crop) => {
        if (crop === '小麦') throw new Error('network down');
        if (crop === '辣椒') return { items: [{ id: 1, crops_data: '辣椒:24' }] as never, stale: true, windowKey };
        if (crop === '水稻') return { items: [{ id: 2, crops_data: '水稻:24' }] as never, stale: false, windowKey: '2026-12-14#06' };
        return { items: [{ id: 3, star_code: 'AB12CD34', crops_data: '番茄:48' }] as never, stale: false, windowKey };
      },
      sendAlert,
      (alerts) => alerts.map((alert) => `${alert.subscription.id}:${alert.price}`).join('\n'),
      () => subscriptions,
    );

    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert).toHaveBeenCalledWith('ok:48', expect.any(Array));
    expect(result.delivered.map((alert) => alert.subscription.id)).toEqual(['ok']);
    expect(result.hadFailures).toBe(true);
    expect(result.hasMore).toBe(false);
    expect(result.sendFailed).toBe(false);
  });

  it('refills the batch when subscriptions are deleted mid-flight and marks retry when delivery fails', async () => {
    const checkedAt = Date.parse('2026-12-14T13:00:00+08:00');
    const windowKey = aggregatorWindowKey('vegetable_prices', checkedAt);
    const crops = ['小麦', '辣椒', '水稻', '番茄', '菠萝', '卷心菜'];
    const initial = crops.map((crop, index) => ({ id: `id-${index}`, crop }));
    let latest = [...initial];

    const refill = await dispatchAggregatorVegetablePriceSubscriptions(
      initial,
      checkedAt,
      async (crop) => {
        if (crop === '卷心菜') latest = initial.slice(1);
        return { items: [{ id: 1, crops_data: `${crop}:24` }] as never, stale: false, windowKey };
      },
      async () => true,
      (alerts) => alerts.map((alert) => alert.subscription.id).join(','),
      () => latest,
    );

    expect(refill.delivered.map((alert) => alert.subscription.id)).toEqual(['id-1', 'id-2', 'id-3', 'id-4', 'id-5']);
    expect(refill.hasMore).toBe(false);
    expect(refill.sendFailed).toBe(false);

    const failed = await dispatchAggregatorVegetablePriceSubscriptions(
      initial.slice(0, 1),
      checkedAt,
      async (crop) => ({ items: [{ id: 1, crops_data: `${crop}:24` }] as never, stale: false, windowKey }),
      async () => false,
      (alerts) => alerts.map((alert) => alert.subscription.id).join(','),
      () => initial.slice(0, 1),
    );

    expect(failed.delivered).toEqual([]);
    expect(failed.sendFailed).toBe(true);
    expect(failed.hasMore).toBe(true);
  });

  it('returns an accepted price for persistence when the view unmounts during delivery', async () => {
    const checkedAt = Date.parse('2026-12-14T12:01:00+08:00');
    const subscription = { id: 'wheat', crop: '小麦' };
    let active = true;
    const result = await dispatchAggregatorVegetablePriceSubscriptions(
      [subscription],
      checkedAt,
      async () => ({
        items: [{ id: 1, crops_data: '小麦:24' }] as never,
        stale: false,
        windowKey: aggregatorWindowKey('vegetable_prices', checkedAt),
      }),
      async () => { active = false; return true; },
      () => 'notice',
      () => [subscription],
      { isActive: () => active },
    );
    expect(result.delivered).toMatchObject([{ subscription, price: 24 }]);
  });

  it('blocks duplicate or lower-price re-alerts in the same window via the stored high while allowing new highs', async () => {
    const checkedAt = Date.parse('2026-12-14T13:00:00+08:00');
    const windowKey = aggregatorWindowKey('vegetable_prices', checkedAt);
    const subscription = { id: 'wheat', crop: '小麦', lastNotifiedWindow: windowKey, lastNotifiedPrice: 23 };
    const sendAlert = vi.fn(async () => true);

    const lower = await dispatchAggregatorVegetablePriceSubscriptions(
      [subscription],
      checkedAt,
      async () => ({ items: [{ id: 1, crops_data: '小麦:20' }] as never, stale: false, windowKey }),
      sendAlert,
      () => 'body',
      () => [subscription],
    );
    expect(lower.delivered).toEqual([]);
    expect(sendAlert).not.toHaveBeenCalled();

    for (const price of [23, 24]) {
      const result = await dispatchAggregatorVegetablePriceSubscriptions(
        [subscription], checkedAt,
        async () => ({ items: [{ id: 1, crops_data: '小麦:' + price }] as never, windowKey }),
        sendAlert, () => 'body', () => [subscription],
      );
      expect(result.delivered.map(alert => alert.price)).toEqual(price === 23 ? [] : [24]);
    }

    const nextWindowAt = Date.parse('2026-12-14T20:30:00+08:00');
    const nextWindowKey = aggregatorWindowKey('vegetable_prices', nextWindowAt);
    const nextWindow = await dispatchAggregatorVegetablePriceSubscriptions(
      [subscription],
      nextWindowAt,
      async () => ({ items: [{ id: 2, crops_data: '小麦:20' }] as never, stale: false, windowKey: nextWindowKey }),
      sendAlert,
      () => 'body',
      () => [subscription],
    );
    expect(nextWindow.delivered).toHaveLength(1);
    expect(nextWindow.delivered[0].price).toBe(20);
  });
});

it('keeps a price high after an uncertain send and restores the previous high after a refusal', async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
  });
  const crop = { id: 'watch', crop: '小麦' };
  const now = Date.parse('2026-12-14T09:00:00+08:00');
  const prices = (price: number) => findAggregatorVegetablePriceAlerts(loadAggregatorVegetablePriceSubscriptions(),
    [{ id: 1, related_name: crop.crop, related_value: price }], now);
  saveAggregatorVegetablePriceSubscriptions([crop]);
  const first = prices(11);
  expect(first).toHaveLength(1);
  expect(await persistVegetablePriceDispatch(first, 'one', async () => 'unconfirmed')).toBe(true);
  expect(loadAggregatorVegetablePriceSubscriptions()[0]).toMatchObject({ pendingRequestId: 'one', lastNotifiedPrice: 11 });
  expect(prices(11)).toHaveLength(0);
  const higher = prices(12);
  expect(higher).toHaveLength(1);
  expect(await persistVegetablePriceDispatch(higher, 'two', async () => false)).toBe(false);
  expect(loadAggregatorVegetablePriceSubscriptions()[0]).toMatchObject({ pendingRequestId: 'one', lastNotifiedPrice: 11 });
  expect(prices(12)).toHaveLength(1);
});
