import type { AggregatorItem } from '@/market/contract';
import { aggregatorWindowKey, CROP_PRICE_RANGES, isValidCropPrice, isValidStarCode, normalizeStarCode, parseCropsData } from '@/market/listingRules';
import { subscriptionSettlement } from './subscriptionSettlement';

export interface AggregatorVegetablePriceSubscription {
  id: string;
  /** `null` watches the highest price across all crops. */
  crop: string | null;
  lastNotifiedWindow?: string;
  lastNotifiedPrice?: number;
  pendingRequestId?: string;
}

export interface AggregatorVegetablePriceAlert {
  subscription: AggregatorVegetablePriceSubscription;
  windowKey: string;
  price: number;
  crops: string[];
  starCodes: string[];
}

const STORAGE_KEY = 'maapetit.aggregator.vegetablePriceSubscriptions';
export const AGGREGATOR_VEGETABLE_PRICE_SUBSCRIPTIONS_UPDATED = 'aggregator-vegetable-price-subscriptions-updated';
export const MAX_VEGETABLE_PRICE_SUBSCRIPTIONS = 10;
export const MAX_PRICE_ALERTS_PER_MESSAGE = 5;
export const MAX_STAR_CODES_PER_PRICE_ALERT = 3;

function createId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* use the timestamp fallback below */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeSubscription(value: unknown): AggregatorVegetablePriceSubscription | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const crop = raw.crop === null ? null : typeof raw.crop === 'string' ? raw.crop.trim() : '';
  if (crop !== null && !Object.prototype.hasOwnProperty.call(CROP_PRICE_RANGES, crop)) return null;
  const result: AggregatorVegetablePriceSubscription = { id: raw.id.slice(0, 96), crop };
  if (typeof raw.lastNotifiedWindow === 'string' && raw.lastNotifiedWindow.length <= 32) result.lastNotifiedWindow = raw.lastNotifiedWindow;
  if (typeof raw.lastNotifiedPrice === 'number' && Number.isFinite(raw.lastNotifiedPrice) && raw.lastNotifiedPrice >= 0) {
    result.lastNotifiedPrice = raw.lastNotifiedPrice;
    if (result.lastNotifiedWindow && typeof raw.pendingRequestId === 'string' && raw.pendingRequestId.length <= 64) {
      result.pendingRequestId = raw.pendingRequestId;
    }
  }
  return result;
}

export function sanitizeAggregatorVegetablePriceSubscriptions(value: unknown): AggregatorVegetablePriceSubscription[] {
  if (!Array.isArray(value)) return [];
  const seenIds = new Set<string>();
  const seenScopes = new Set<string>();
  const result: AggregatorVegetablePriceSubscription[] = [];
  for (const candidate of value) {
    const subscription = sanitizeSubscription(candidate);
    if (!subscription || seenIds.has(subscription.id)) continue;
    const scopeKey = subscription.crop ?? '*';
    if (seenScopes.has(scopeKey)) continue;
    seenIds.add(subscription.id);
    seenScopes.add(scopeKey);
    result.push(subscription);
    if (result.length >= MAX_VEGETABLE_PRICE_SUBSCRIPTIONS) break;
  }
  return result;
}

export function loadAggregatorVegetablePriceSubscriptions(): AggregatorVegetablePriceSubscription[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? sanitizeAggregatorVegetablePriceSubscriptions(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function saveAggregatorVegetablePriceSubscriptions(subscriptions: readonly AggregatorVegetablePriceSubscription[]): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitizeAggregatorVegetablePriceSubscriptions(subscriptions)));
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(AGGREGATOR_VEGETABLE_PRICE_SUBSCRIPTIONS_UPDATED));
    return true;
  } catch {
    return false;
  }
}

const settlement = subscriptionSettlement();
export const retryVegetablePriceSettlement = settlement.flush;

/** Save the high-water mark before sending so that even P4 can recover it. */
export async function persistVegetablePriceDispatch(
  batch: readonly AggregatorVegetablePriceAlert[],
  requestId: string,
  send: () => Promise<boolean | 'unconfirmed'>,
): Promise<boolean> {
  if (!settlement.flush()) return false;
  const current = loadAggregatorVegetablePriceSubscriptions();
  const pending = selectAggregatorVegetablePriceAlertBatch(batch, current, batch.length).batch;
  if (pending.length !== batch.length) return false;
  const byId = new Map(pending.map(alert => [alert.subscription.id, alert]));
  const marked = current.map(item => {
    const alert = byId.get(item.id);
    return alert ? { ...item, lastNotifiedWindow: alert.windowKey,
      lastNotifiedPrice: alert.price, pendingRequestId: requestId } : item;
  });
  if (!saveAggregatorVegetablePriceSubscriptions(marked)) return false;

  let result: boolean | 'unconfirmed';
  try {
    result = await send();
  } catch {
    result = 'unconfirmed';
  }
  if (result === 'unconfirmed') return true;

  const previous = new Map(current.map(item => [item.id, item]));
  settlement.save(() => {
    const settled = loadAggregatorVegetablePriceSubscriptions().map(item => {
      if (item.pendingRequestId !== requestId) return item;
      if (!result) return previous.get(item.id) ?? item;
      return { ...item, pendingRequestId: undefined };
    });
    return saveAggregatorVegetablePriceSubscriptions(settled);
  });
  return result;
}

export type AddVegetablePriceSubscriptionResult = {
  subscriptions: AggregatorVegetablePriceSubscription[];
  status: 'added' | 'duplicate' | 'limit' | 'invalid';
};

export function addAggregatorVegetablePriceSubscription(
  subscriptions: readonly AggregatorVegetablePriceSubscription[],
  crop: string | null,
): AddVegetablePriceSubscriptionResult {
  const current = sanitizeAggregatorVegetablePriceSubscriptions(subscriptions);
  const cleanCrop = crop === null ? null : crop.trim();
  if (cleanCrop !== null && !Object.prototype.hasOwnProperty.call(CROP_PRICE_RANGES, cleanCrop)) return { subscriptions: current, status: 'invalid' };
  if (current.some((item) => item.crop === cleanCrop)) return { subscriptions: current, status: 'duplicate' };
  if (current.length >= MAX_VEGETABLE_PRICE_SUBSCRIPTIONS) return { subscriptions: current, status: 'limit' };
  return { subscriptions: [{ id: createId(), crop: cleanCrop }, ...current], status: 'added' };
}

export function removeAggregatorVegetablePriceSubscription(
  subscriptions: readonly AggregatorVegetablePriceSubscription[],
  id: string,
): AggregatorVegetablePriceSubscription[] {
  return sanitizeAggregatorVegetablePriceSubscriptions(subscriptions).filter((item) => item.id !== id);
}

function itemStarCode(item: AggregatorItem): string {
  const raw = item.star_code ?? item.starCode;
  if (typeof raw !== 'string') return '';
  const code = normalizeStarCode(raw);
  return isValidStarCode(code) ? code : '';
}

interface PriceObservation { crop: string; price: number; starCode: string }

function getPriceObservations(items: readonly AggregatorItem[]): PriceObservation[] {
  const result: PriceObservation[] = [];
  for (const item of items) {
    const status = String(item.status ?? 'active').trim().toLocaleLowerCase().replace(/[\s-]+/g, '_');
    if (['closed', 'fulfilled', 'sold_out', 'sold', 'completed'].includes(status)) continue;
    const parsed = parseCropsData(item.crops_data);
    if (!parsed.length && typeof item.related_name === 'string' && Number.isFinite(Number(item.related_value))) {
      parsed.push({ crop: item.related_name, price: Number(item.related_value) });
    }
    const code = itemStarCode(item);
    for (const entry of parsed) {
      if (entry.crop && isValidCropPrice(entry.crop, entry.price)) result.push({ crop: entry.crop, price: entry.price, starCode: code });
    }
  }
  return result;
}

export function findAggregatorVegetablePriceAlerts(
  subscriptions: readonly AggregatorVegetablePriceSubscription[],
  items: readonly AggregatorItem[],
  now = Date.now(),
): AggregatorVegetablePriceAlert[] {
  const windowKey = aggregatorWindowKey('vegetable_prices', now);
  const observations = getPriceObservations(items);
  const alerts: AggregatorVegetablePriceAlert[] = [];
  for (const subscription of sanitizeAggregatorVegetablePriceSubscriptions(subscriptions)) {
    const matching = subscription.crop ? observations.filter((entry) => entry.crop === subscription.crop) : observations;
    if (!matching.length) continue;
    const price = Math.max(...matching.map((entry) => entry.price));
    if (subscription.lastNotifiedWindow === windowKey && subscription.lastNotifiedPrice !== undefined && price <= subscription.lastNotifiedPrice) continue;
    const highest = matching.filter((entry) => entry.price === price);
    alerts.push({
      subscription,
      windowKey,
      price,
      crops: [...new Set(highest.map((entry) => entry.crop))].sort((left, right) => left.localeCompare(right, 'zh-CN')),
      starCodes: [...new Set(highest.map((entry) => entry.starCode).filter(Boolean))].slice(0, MAX_STAR_CODES_PER_PRICE_ALERT),
    });
  }
  return alerts;
}

export function selectAggregatorVegetablePriceAlertBatch(
  alerts: readonly AggregatorVegetablePriceAlert[],
  subscriptions: readonly AggregatorVegetablePriceSubscription[],
  limit = MAX_PRICE_ALERTS_PER_MESSAGE,
): { batch: AggregatorVegetablePriceAlert[]; hasMore: boolean } {
  const currentById = new Map(
    sanitizeAggregatorVegetablePriceSubscriptions(subscriptions).map((subscription) => [subscription.id, subscription]),
  );
  const pending = alerts.filter((alert) => {
    const current = currentById.get(alert.subscription.id);
    if (!current || current.crop !== alert.subscription.crop) return false;
    if (
      current.lastNotifiedWindow === alert.windowKey
      && current.lastNotifiedPrice !== undefined
      && alert.price <= current.lastNotifiedPrice
    ) {
      return false;
    }
    return true;
  });
  const batchSize = Math.max(0, Math.floor(limit));
  return { batch: pending.slice(0, batchSize), hasMore: pending.length > batchSize };
}

export interface VegetablePriceFetchResult {
  items: AggregatorItem[];
  stale?: boolean;
  windowKey?: string;
}

export interface DispatchVegetablePriceSubscriptionsResult {
  delivered: AggregatorVegetablePriceAlert[];
  hadFailures: boolean;
  hasMore: boolean;
  sendFailed: boolean;
}

export async function dispatchAggregatorVegetablePriceSubscriptions(
  subscriptions: readonly AggregatorVegetablePriceSubscription[],
  checkedAt: number,
  fetchItems: (crop: string | null) => Promise<VegetablePriceFetchResult>,
  sendAlert: (content: string, batch: readonly AggregatorVegetablePriceAlert[]) => Promise<boolean>,
  formatAlerts: (alerts: readonly AggregatorVegetablePriceAlert[]) => string,
  getLatestSubscriptions: () => readonly AggregatorVegetablePriceSubscription[],
  options: {
    isActive?: () => boolean;
    onFetchError?: (subscription: AggregatorVegetablePriceSubscription, error: unknown) => void;
    limit?: number;
  } = {},
): Promise<DispatchVegetablePriceSubscriptionsResult> {
  const isActive = options.isActive ?? (() => true);
  const expectedWindowKey = aggregatorWindowKey('vegetable_prices', checkedAt);
  const alerts: AggregatorVegetablePriceAlert[] = [];
  let hadFailures = false;

  for (const subscription of sanitizeAggregatorVegetablePriceSubscriptions(subscriptions)) {
    if (!isActive()) return { delivered: [], hadFailures: false, hasMore: false, sendFailed: false };
    try {
      const response = await fetchItems(subscription.crop);
      if (!isActive()) return { delivered: [], hadFailures: false, hasMore: false, sendFailed: false };
      if (response.stale || response.windowKey !== expectedWindowKey) {
        hadFailures = true;
        continue;
      }
      alerts.push(...findAggregatorVegetablePriceAlerts([subscription], response.items, checkedAt));
    } catch (error) {
      hadFailures = true;
      options.onFetchError?.(subscription, error);
    }
  }

  if (!isActive()) return { delivered: [], hadFailures: false, hasMore: false, sendFailed: false };
  const { batch, hasMore } = selectAggregatorVegetablePriceAlertBatch(
    alerts,
    getLatestSubscriptions(),
    options.limit ?? MAX_PRICE_ALERTS_PER_MESSAGE,
  );
  if (!batch.length) {
    return { delivered: [], hadFailures, hasMore: false, sendFailed: false };
  }

  // Once handed to the host, an accepted price must be saved even if the view unmounts.
  const delivered = await sendAlert(formatAlerts(batch), batch);
  if (!delivered) {
    return { delivered: [], hadFailures, hasMore: true, sendFailed: true };
  }
  return { delivered: batch, hadFailures, hasMore, sendFailed: false };
}

export interface VegetablePriceAlertLabels {
  allCrops: string;
  highestPrice: string;
  price: string;
  starCodes: string;
  noStarCodes: string;
  currency: string;
}

export function buildAggregatorVegetablePriceAlertText(
  alerts: readonly AggregatorVegetablePriceAlert[],
  labels: VegetablePriceAlertLabels,
): string {
  return alerts.slice(0, MAX_PRICE_ALERTS_PER_MESSAGE).map((alert) => {
    const scope = alert.subscription.crop ?? labels.allCrops;
    const crops = alert.subscription.crop === null ? alert.crops.join('、') : '';
    const starCodes = alert.starCodes.slice(0, MAX_STAR_CODES_PER_PRICE_ALERT);
    const codeLine = starCodes.length ? `${labels.starCodes}：${starCodes.join('、')}` : labels.noStarCodes;
    const cropLabel = crops ? `${crops} ` : '';
    return `${scope} · ${labels.highestPrice}：${cropLabel}${labels.price} ${alert.price} ${labels.currency}\n${codeLine}`;
  }).join('\n\n');
}
