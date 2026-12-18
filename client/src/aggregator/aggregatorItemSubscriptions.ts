import type { AggregatorItem } from '@/market/contract';
import { isValidStarCode, normalizeStarCode } from '@/market/listingRules';
import { loadAggregatorFavorites } from '@/aggregator/aggregatorFavorites';
import { subscriptionSettlement } from './subscriptionSettlement';

export interface AggregatorItemSubscription {
  id: string;
  itemName: string;
  remindAt: number;
  sentAt?: number;
  unconfirmed?: true;
  pendingRequestId?: string;
}

const STORAGE_KEY = 'maapetit.aggregator.itemSubscriptions';
export const AGGREGATOR_ITEM_SUBSCRIPTIONS_UPDATED = 'aggregator-item-subscriptions-updated';
export const MAX_ITEM_SUBSCRIPTIONS = 100;
export const MAX_ITEMS_PER_REMINDER = 10;
export const MAX_STAR_CODES_PER_ITEM = 5;

function clipCodePoints(value: string, limit: number): string {
  return Array.from(value).slice(0, limit).join('');
}

export function normalizeSubscriptionItemName(value: string): string {
  return clipCodePoints(value.normalize('NFKC').trim().replace(/\s+/g, ' '), 64).toLocaleLowerCase();
}

function sanitizeName(value: string): string {
  return clipCodePoints(value.normalize('NFKC').trim().replace(/\s+/g, ' '), 64);
}

function sanitizeSubscription(value: unknown): AggregatorItemSubscription | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || typeof raw.itemName !== 'string') return null;
  const itemName = sanitizeName(raw.itemName);
  const remindAt = Number(raw.remindAt);
  if (!raw.id || !itemName || !Number.isFinite(remindAt) || remindAt <= 0) return null;
  const result: AggregatorItemSubscription = { id: raw.id.slice(0, 96), itemName, remindAt };
  if (Number.isFinite(Number(raw.sentAt)) && Number(raw.sentAt) > 0) result.sentAt = Number(raw.sentAt);
  if (result.sentAt && raw.unconfirmed === true) {
    result.unconfirmed = true;
    if (typeof raw.pendingRequestId === 'string' && raw.pendingRequestId.length <= 64) {
      result.pendingRequestId = raw.pendingRequestId;
    }
  }
  return result;
}

export function sanitizeAggregatorItemSubscriptions(value: unknown): AggregatorItemSubscription[] {
  if (!Array.isArray(value)) return [];
  const seenIds = new Set<string>();
  const result: AggregatorItemSubscription[] = [];
  for (const candidate of value) {
    const subscription = sanitizeSubscription(candidate);
    if (!subscription || seenIds.has(subscription.id)) continue;
    seenIds.add(subscription.id);
    result.push(subscription);
    if (result.length >= MAX_ITEM_SUBSCRIPTIONS) break;
  }
  return result;
}

export function loadAggregatorItemSubscriptions(): AggregatorItemSubscription[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? sanitizeAggregatorItemSubscriptions(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function saveAggregatorItemSubscriptions(subscriptions: readonly AggregatorItemSubscription[]): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitizeAggregatorItemSubscriptions(subscriptions)));
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(AGGREGATOR_ITEM_SUBSCRIPTIONS_UPDATED));
    return true;
  } catch {
    return false;
  }
}

const settlement = subscriptionSettlement();
export const retryShoppingSettlement = settlement.flush;

/** The existing sentAt/unconfirmed fields also protect a downgrade to P4. */
export async function persistShoppingDispatch(
  items: readonly AggregatorItemSubscription[],
  requestId: string,
  now: number,
  send: () => Promise<boolean | 'unconfirmed'>,
): Promise<boolean | 'unconfirmed'> {
  if (!settlement.flush()) return false;
  const current = loadAggregatorItemSubscriptions();
  const eligible = new Map(items.map(item => [item.id, item.remindAt]));
  const marked = current.map(item => !item.sentAt && eligible.get(item.id) === item.remindAt
    ? { ...item, sentAt: now, unconfirmed: true as const, pendingRequestId: requestId }
    : item);
  if (marked.filter(item => item.pendingRequestId === requestId).length !== items.length
      || !saveAggregatorItemSubscriptions(marked)) return false;

  let result: boolean | 'unconfirmed';
  try {
    result = await send();
  } catch {
    result = 'unconfirmed';
  }
  if (result === 'unconfirmed') return result;

  settlement.save(() => {
    const settled = loadAggregatorItemSubscriptions().map(item => item.pendingRequestId === requestId
      ? { ...item, sentAt: result ? item.sentAt : undefined, unconfirmed: undefined, pendingRequestId: undefined }
      : item);
    return saveAggregatorItemSubscriptions(settled);
  });
  return result;
}

function createSubscriptionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* use the timestamp fallback below */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export type AddSubscriptionResult = {
  subscriptions: AggregatorItemSubscription[];
  status: 'added' | 'duplicate' | 'invalid' | 'limit';
};

export function addAggregatorItemSubscription(
  subscriptions: readonly AggregatorItemSubscription[],
  itemName: string,
  remindAt: number,
): AddSubscriptionResult {
  const current = sanitizeAggregatorItemSubscriptions(subscriptions);
  const cleanName = sanitizeName(itemName);
  if (!cleanName || !Number.isFinite(remindAt) || remindAt <= 0) return { subscriptions: current, status: 'invalid' };
  const normalizedName = normalizeSubscriptionItemName(cleanName);
  if (current.some((item) => normalizeSubscriptionItemName(item.itemName) === normalizedName && item.remindAt === remindAt)) {
    return { subscriptions: current, status: 'duplicate' };
  }
  if (current.length >= MAX_ITEM_SUBSCRIPTIONS) return { subscriptions: current, status: 'limit' };
  return {
    subscriptions: [{ id: createSubscriptionId(), itemName: cleanName, remindAt }, ...current],
    status: 'added',
  };
}

export function removeAggregatorItemSubscription(
  subscriptions: readonly AggregatorItemSubscription[],
  id: string,
): AggregatorItemSubscription[] {
  return sanitizeAggregatorItemSubscriptions(subscriptions).filter((item) => item.id !== id);
}

export function defaultAggregatorReminderTime(now = Date.now()): number {
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

export function toDateTimeLocalValue(timestamp: number): string {
  const date = new Date(timestamp - new Date(timestamp).getTimezoneOffset() * 60_000);
  return date.toISOString().slice(0, 16);
}

export function loadSavedAggregatorFavoriteNames(): string[] {
  return loadAggregatorFavorites().map(({ itemName }) => itemName);
}

function itemNameTokens(value: string): string[] {
  return value.split(/[\n,，、;；/|+＋]+/).map((token) => normalizeSubscriptionItemName(token)).filter(Boolean);
}

export function listingMatchesSubscription(itemName: string, listingName: string): boolean {
  const target = normalizeSubscriptionItemName(itemName);
  const listing = normalizeSubscriptionItemName(listingName);
  if (!target || !listing) return false;
  if (target === listing) return true;
  const listingTokens = new Set(itemNameTokens(listingName));
  return itemNameTokens(itemName).some((token) => listingTokens.has(token));
}

function starCode(item: AggregatorItem): string {
  const value = item.star_code ?? item.starCode;
  if (typeof value !== 'string') return '';
  const normalized = normalizeStarCode(value);
  return isValidStarCode(normalized) ? normalized : '';
}

export interface AggregatorReminderTextLabels {
  noListings: string;
  noStarCodes: string;
  starCodes: string;
}

const defaultReminderTextLabels: AggregatorReminderTextLabels = {
  noListings: '当前没有查到在售记录。',
  noStarCodes: '查到在售记录，但没有可用星空码。',
  starCodes: '星空码',
};

export function buildAggregatorReminderItemText(
  itemName: string,
  listings: readonly AggregatorItem[],
  labels: AggregatorReminderTextLabels = defaultReminderTextLabels,
): string {
  const matches = listings.filter((item) => {
    const status = String(item.status ?? 'active').trim().toLocaleLowerCase().replace(/[\s-]+/g, '_');
    return !['closed', 'fulfilled', 'sold_out', 'sold', 'completed'].includes(status)
      && listingMatchesSubscription(itemName, String(item.item_name ?? ''));
  });
  if (!matches.length) return `${itemName}\n${labels.noListings}`;
  const codes = [...new Set(matches.map(starCode).filter(Boolean))].slice(0, MAX_STAR_CODES_PER_ITEM);
  if (!codes.length) return `${itemName}\n${labels.noStarCodes}`;
  return `${itemName}\n${labels.starCodes}：${codes.join('、')}`;
}

export interface DueSubscriptionDispatchResult {
  sentIds: string[];
  retryIds: string[];
  unconfirmed?: boolean;
}

export async function dispatchDueAggregatorItemSubscriptions(
  subscriptions: readonly AggregatorItemSubscription[],
  now: number,
  lookup: (itemName: string) => Promise<readonly AggregatorItem[]>,
  notify: (content: string, items: readonly AggregatorItemSubscription[]) => Promise<boolean | 'unconfirmed'>,
  formatItem = buildAggregatorReminderItemText,
  filterPending: (items: readonly AggregatorItemSubscription[]) => readonly AggregatorItemSubscription[] = (items) => items,
): Promise<DueSubscriptionDispatchResult> {
  const due = sanitizeAggregatorItemSubscriptions(subscriptions)
    .filter((item) => !item.sentAt && item.remindAt <= now)
    .sort((left, right) => left.remindAt - right.remindAt)
    .slice(0, MAX_ITEMS_PER_REMINDER);
  if (!due.length) return { sentIds: [], retryIds: [] };

  const ready: Array<{ subscription: AggregatorItemSubscription; text: string }> = [];
  const retryIds: string[] = [];
  for (const subscription of due) {
    try {
      const listings = await lookup(subscription.itemName);
      ready.push({ subscription, text: formatItem(subscription.itemName, listings) });
    } catch {
      retryIds.push(subscription.id);
    }
  }
  if (!ready.length) return { sentIds: [], retryIds };
  const pending = filterPending(ready.map(({ subscription }) => subscription));
  const pendingKeys = new Set(pending.map((item) => `${item.id}\u0000${item.remindAt}`));
  const sendItems = ready.filter(({ subscription }) => pendingKeys.has(`${subscription.id}\u0000${subscription.remindAt}`));
  if (!sendItems.length) return { sentIds: [], retryIds };

  let delivered: boolean | 'unconfirmed';
  try {
    delivered = await notify(sendItems.map(({ text }) => text).join('\n\n'), sendItems.map(({ subscription }) => subscription));
  } catch {
    delivered = false;
  }
  if (!delivered) return { sentIds: [], retryIds: [...new Set([...retryIds, ...sendItems.map(({ subscription }) => subscription.id)])] };
  return {
    sentIds: sendItems.map(({ subscription }) => subscription.id),
    retryIds,
    unconfirmed: delivered === 'unconfirmed',
  };
}
