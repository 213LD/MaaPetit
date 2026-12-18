import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addAggregatorItemSubscription,
  buildAggregatorReminderItemText,
  defaultAggregatorReminderTime,
  dispatchDueAggregatorItemSubscriptions,
  listingMatchesSubscription,
  loadAggregatorItemSubscriptions,
  loadSavedAggregatorFavoriteNames,
  MAX_ITEM_SUBSCRIPTIONS,
  MAX_ITEMS_PER_REMINDER,
  MAX_STAR_CODES_PER_ITEM,
  normalizeSubscriptionItemName,
  persistShoppingDispatch,
  retryShoppingSettlement,
  removeAggregatorItemSubscription,
  sanitizeAggregatorItemSubscriptions,
  saveAggregatorItemSubscriptions,
  toDateTimeLocalValue,
} from '@/aggregator/aggregatorItemSubscriptions';
import { getConfiguredExternalNotificationConfigs } from '../src/utils/notificationConfig';
import { defaultExternalNotificationSettings } from '../src/types/config';

const subscriptionsKey = 'maapetit.aggregator.itemSubscriptions';
const favoritesKey = 'maapetit.aggregator.favorites';
let values: Map<string, string>;

beforeEach(() => {
  values = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
});

afterEach(() => {
  retryShoppingSettlement();
  vi.unstubAllGlobals();
});

describe('aggregator item subscriptions', () => {
  it('defaults to tomorrow at 09:00 local time and formats datetime-local values', () => {
    const now = new Date(2026, 11, 14, 16, 20).getTime();
    const reminder = new Date(defaultAggregatorReminderTime(now));

    expect(reminder.getDate()).toBe(new Date(now).getDate() + 1);
    expect(reminder.getHours()).toBe(9);
    expect(reminder.getMinutes()).toBe(0);
    expect(toDateTimeLocalValue(reminder.getTime())).toBe('2026-12-15T09:00');
  });

  it('normalizes names, rejects duplicate reminders, saves, and removes items', () => {
    const reminder = 1_800_000_000_000;
    const added = addAggregatorItemSubscription([], '  ＡＢ  ', reminder);
    expect(added.status).toBe('added');
    expect(added.subscriptions[0].itemName).toBe('AB');
    expect(normalizeSubscriptionItemName(' AB ')).toBe('ab');
    expect(addAggregatorItemSubscription(added.subscriptions, 'ab', reminder).status).toBe('duplicate');
    expect(saveAggregatorItemSubscriptions(added.subscriptions)).toBe(true);
    expect(loadAggregatorItemSubscriptions()).toEqual(added.subscriptions);

    expect(removeAggregatorItemSubscription(added.subscriptions, added.subscriptions[0].id)).toEqual([]);
  });

  it('caps stored subscriptions and truncates names by Unicode code point', () => {
    const name = `${'x'.repeat(63)}😀tail`;
    const added = addAggregatorItemSubscription([], name, 1_800_000_000_000);
    expect(Array.from(added.subscriptions[0].itemName)).toHaveLength(64);
    expect(added.subscriptions[0].itemName.endsWith('😀')).toBe(true);

    const atLimit = Array.from({ length: MAX_ITEM_SUBSCRIPTIONS }, (_, index) => ({
      id: `id-${index}`,
      itemName: `item-${index}`,
      remindAt: 1_800_000_000_000 + index,
    }));
    values.set(subscriptionsKey, JSON.stringify([...atLimit, { id: 'overflow', itemName: 'overflow', remindAt: 1_900_000_000_000 }]));
    expect(sanitizeAggregatorItemSubscriptions(JSON.parse(values.get(subscriptionsKey) ?? '[]'))).toHaveLength(MAX_ITEM_SUBSCRIPTIONS);
    expect(addAggregatorItemSubscription(atLimit, 'new item', 1_900_000_000_000).status).toBe('limit');
  });

  it('reads favorites as item names only and matches names in bundled shop listings', () => {
    values.set(favoritesKey, JSON.stringify([
      { itemName: '小麦', authorName: 'ignored', starCode: 'SECRET' },
      { itemName: ' 小麦 ', starCode: 'ALSO_IGNORED' },
      { itemName: '蓝莓' },
      { itemName: 4 },
    ]));

    expect(loadSavedAggregatorFavoriteNames()).toEqual(['小麦', '蓝莓']);
    expect(listingMatchesSubscription('小麦', '小麦、水稻')).toBe(true);
    expect(listingMatchesSubscription('小麦、水稻', '小麦、水稻')).toBe(true);
    expect(listingMatchesSubscription('小麦、水稻', '水稻')).toBe(true);
    expect(listingMatchesSubscription('小麦', '丰硕小麦')).toBe(false);
  });

  it('only includes active listings in reminder messages', () => {
    const text = buildAggregatorReminderItemText('小麦', [
      { id: 1, item_name: '小麦', star_code: 'CLOSED11', status: 'closed' },
      { id: 2, item_name: '小麦', star_code: 'SOLDOUT1', status: 'sold_out' },
      { id: 3, item_name: '小麦', star_code: 'DONE0001', status: 'completed' },
      { id: 4, item_name: '小麦', star_code: 'ACTIVE11', status: 'active' },
    ]);

    expect(text).toContain('ACTIVE11');
    expect(text).not.toContain('CLOSED11');
    expect(text).not.toContain('SOLDOUT1');
    expect(text).not.toContain('DONE0001');
    expect(buildAggregatorReminderItemText('小麦', [{ id: 5, item_name: '小麦', status: 'closed' }]))
      .toContain('没有查到在售记录');
  });

  it('limits each reminder to five unique star codes and explains missing stock or codes', async () => {
    const subscription = { id: 'due', itemName: '小麦', remindAt: 10 };
    const listings = Array.from({ length: 120 }, (_, index) => ({
      id: index,
      item_name: '小麦、水稻',
      star_code: `CODE${String(index).padStart(4, '0')}`,
      author_name: `publisher-${index}`,
    }));
    let sent = '';
    const result = await dispatchDueAggregatorItemSubscriptions(
      [subscription],
      10,
      async () => listings,
      async (content) => { sent = content; return true; },
    );

    expect(result.sentIds).toEqual(['due']);
    expect(sent.match(/CODE\d{4}/g)).toHaveLength(MAX_STAR_CODES_PER_ITEM);
    expect(sent).not.toContain('publisher-');
    expect(buildAggregatorReminderItemText('小麦', [])).toContain('没有查到在售记录');
    expect(buildAggregatorReminderItemText('小麦', [{ id: 1, item_name: '小麦' }])).toContain('没有可用星空码');
  });

  it('does not mark future, failed lookup, or failed delivery reminders as sent', async () => {
    const subscriptions = [
      { id: 'future', itemName: '梨', remindAt: 20 },
      { id: 'lookup-failed', itemName: '麦芽糖', remindAt: 5 },
      { id: 'delivery-failed', itemName: '蜜桃', remindAt: 5 },
    ];
    const result = await dispatchDueAggregatorItemSubscriptions(
      subscriptions,
      10,
      async (name) => { if (name === '麦芽糖') throw new Error('network'); return [{ id: 1, item_name: '蜜桃', star_code: 'AA11BB22' }]; },
      async () => false,
    );

    expect(result.sentIds).toEqual([]);
    expect(result.retryIds.sort()).toEqual(['delivery-failed', 'lookup-failed']);
    expect(result.retryIds).not.toContain('future');
  });

  it('skips sending if a due item was edited or removed during the lookup', async () => {
    const notify = vi.fn(async () => true);
    const result = await dispatchDueAggregatorItemSubscriptions(
      [{ id: 'due', itemName: '梨', remindAt: 5 }],
      10,
      async () => [{ id: 1, item_name: '梨', star_code: 'AA11BB22' }],
      notify,
      undefined,
      () => [],
    );

    expect(notify).not.toHaveBeenCalled();
    expect(result.sentIds).toEqual([]);
    expect(result.retryIds).toEqual([]);
  });

  it('sends only reminders that remain pending after asynchronous lookups', async () => {
    const sent: string[] = [];
    const result = await dispatchDueAggregatorItemSubscriptions(
      [
        { id: 'stale', itemName: '梨', remindAt: 5 },
        { id: 'still-due', itemName: '蜜桃', remindAt: 6 },
      ],
      10,
      async (name) => [{ id: 1, item_name: name, star_code: 'AA11BB22' }],
      async (content) => { sent.push(content); return true; },
      undefined,
      (items) => items.filter((item) => item.id === 'still-due'),
    );

    expect(result.sentIds).toEqual(['still-due']);
    expect(result.retryIds).toEqual([]);
    expect(sent[0]).toContain('蜜桃');
    expect(sent[0]).not.toContain('梨');
  });

  it('selects the earliest due reminders first when more than one batch is ready', async () => {
    const subscriptions = Array.from({ length: MAX_ITEMS_PER_REMINDER + 2 }, (_, index) => ({
      id: `id-${index}`,
      itemName: `物品${index}`,
      remindAt: 20 - index,
    }));
    const result = await dispatchDueAggregatorItemSubscriptions(
      subscriptions,
      20,
      async (name) => [{ id: 1, item_name: name }],
      async () => true,
    );

    expect(result.sentIds).toEqual(Array.from({ length: MAX_ITEMS_PER_REMINDER }, (_, index) => `id-${MAX_ITEMS_PER_REMINDER + 1 - index}`));
    expect(result.retryIds).toEqual([]);
  });

  it('checks that notification channels are enabled and configured', () => {
    const settings = {
      ...defaultExternalNotificationSettings,
      delivery: { ...defaultExternalNotificationSettings.delivery, enable: true },
      configs: [
        { id: 'empty-hook', type: 'customWebhook', url: '  ', headers: '', body: '' },
        { id: 'disabled-hook', type: 'customWebhook', enabled: false, url: 'https://example.com', headers: '', body: '' },
        { id: 'unbound-bot', type: 'qqBot', appId: 'app', appSecret: '', userOpenid: '' },
        { id: 'ready-hook', type: 'customWebhook', url: 'https://example.com', headers: '', body: '' },
        { id: 'ready-bot', type: 'qqBot', appId: 'app', appSecret: 'secret', userOpenid: 'user' },
      ],
    } as const;

    expect(getConfiguredExternalNotificationConfigs(settings).map(({ id }) => id)).toEqual(['ready-hook', 'ready-bot']);
    expect(getConfiguredExternalNotificationConfigs({ ...settings, delivery: { ...settings.delivery, enable: false } })).toEqual([]);
  });

  it('contains localStorage read and write failures', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('read denied'); },
      setItem: () => { throw new Error('write denied'); },
    });
    expect(loadAggregatorItemSubscriptions()).toEqual([]);
    expect(loadSavedAggregatorFavoriteNames()).toEqual([]);
    expect(saveAggregatorItemSubscriptions([])).toBe(false);
  });
});

it('keeps the shopping request pending if the final write fails', async () => {
  const write = vi.fn((key: string, value: string) => { values.set(key, value); });
  vi.stubGlobal('localStorage', { ...localStorage, setItem: write });
  const item = { id: 'due', itemName: '小麦', remindAt: 10 };
  saveAggregatorItemSubscriptions([item]);
  const send = vi.fn(async () => {
    expect(loadAggregatorItemSubscriptions()).toEqual([
      { ...item, sentAt: 20, unconfirmed: true, pendingRequestId: 'original' },
    ]);
    write.mockImplementationOnce(() => { throw new Error('quota'); });
    return true;
  });
  await persistShoppingDispatch([item], 'original', 20, send);
  expect(loadAggregatorItemSubscriptions()[0]).toMatchObject({ sentAt: 20, unconfirmed: true });
  expect(await persistShoppingDispatch([item], 'later', 30, send)).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
});

it('restores eligibility after a definite rejection and temporary storage failure', async () => {
  const write = vi.fn((key: string, value: string) => { values.set(key, value); });
  vi.stubGlobal('localStorage', { ...localStorage, setItem: write });
  const item = { id: 'due', itemName: '小麦', remindAt: 10 };
  saveAggregatorItemSubscriptions([item]);
  await persistShoppingDispatch([item], 'rejected', 20, async () => {
    write.mockImplementationOnce(() => { throw new Error('quota'); });
    return false;
  });
  expect(loadAggregatorItemSubscriptions()[0].pendingRequestId).toBe('rejected');
  expect(retryShoppingSettlement()).toBe(true);
  expect(loadAggregatorItemSubscriptions()).toEqual([item]);
});
