import {
  CROP_PRICE_RANGES,
  aggregatorWindowKey,
  aggregatorWindowStartMs,
  filterAggregatorWindowItems,
  isValidCropPrice,
  isValidGameUid,
  isValidStarCode,
  mergeVegetablePlayers,
  nextVegetableResetMs,
  normalizeStarCode,
  parseCropsData,
  splitShopItemNames,
  type CropPrice,
} from '@/services/aggregatorService';
import type { AggregatorSource } from '@/types/config';
import type {
  AggregatorChannel,
  AggregatorEndpoint,
  AggregatorFetchResponse,
  AggregatorItem,
  AggregatorListData,
  AggregatorMutateResponse,
} from '@/market/contract';
import { isTauri } from '@/utils/paths';
import { matchesPinyinQuery } from '@/utils/pinyinSearch';
import {
  filterAggregatorShopItems,
  hasActiveShopFilters,
  type AggregatorShopFilters,
} from './aggregatorShopFilters';

/** Price listings store their crop names separately from other aggregator items. */
export function getVegetableReportTarget(item: AggregatorItem, fallback: string): string {
  const crops = parseCropsData(item.crops_data).map(entry => entry.crop);
  return crops.length ? [...new Set(crops)].join('、') : String(item.related_name ?? '').trim() || fallback;
}

export const AGGREGATOR_CHANNELS: readonly AggregatorChannel[] = [
  'shop',
  'vegetable_price',
  'featured_flower',
  'consignment',
  'wanted',
] as const;

export const CHANNEL_ENDPOINT_MAP: Readonly<Record<AggregatorChannel, AggregatorEndpoint>> = {
  shop: 'shop_items',
  vegetable_price: 'vegetable_prices',
  featured_flower: 'featured_flowers',
  consignment: 'consignment_items',
  wanted: 'wanted_items',
};

export type OwnerScopedEndpoint =
  | 'shop_items'
  | 'vegetable_prices'
  | 'featured_flowers'
  | 'consignment_items'
  | 'wanted_items';

export const CHANNEL_OWNER_ENDPOINT: Readonly<Record<AggregatorChannel, OwnerScopedEndpoint>> = {
  shop: 'shop_items',
  vegetable_price: 'vegetable_prices',
  featured_flower: 'featured_flowers',
  consignment: 'consignment_items',
  wanted: 'wanted_items',
};

export const CHANNEL_SITE_URLS: Readonly<Record<AggregatorChannel, string>> = {
  shop: 'https://xbgd.sanha2333.cn/trade/shop',
  vegetable_price: 'https://xbgd.sanha2333.cn/trade/vegetable-price',
  featured_flower: 'https://xbgd.sanha2333.cn/trade/shop/flowers',
  consignment: 'https://xbgd.sanha2333.cn/trade/consignment',
  wanted: 'https://xbgd.sanha2333.cn/trade/wanted',
};

export function isGametaSource(source: AggregatorSource | undefined): boolean {
  return Boolean(source && source !== 'cn');
}

export function getChannelSiteUrl(
  channel: AggregatorChannel,
  source: AggregatorSource | undefined,
  language = 'en-US',
): string {
  if (!isGametaSource(source)) return CHANNEL_SITE_URLS[channel];
  const lang = language.toLowerCase();
  const prefix = lang.startsWith('vi')
    ? 'vi/'
    : lang.startsWith('ja')
      ? 'ja/'
      : lang.startsWith('ko')
        ? 'ko/'
        : lang === 'zh-tw' || lang === 'zh-hk' || lang === 'zh-hant'
          ? 'zh-hant/'
          : lang.startsWith('zh')
            ? 'zh-hans/'
            : '';
  return `https://gameta.gg/petit-planet/${prefix}greenmarket/`;
}

export const FEATURED_FLOWER_TYPES = [
  '雏菊',
  '月季',
  '百合',
  '向日葵',
  '帝王花',
  '朱顶红',
] as const;

export const DEFAULT_VEGETABLE_CROPS: readonly string[] = Object.keys(CROP_PRICE_RANGES);

export const PAGE_SIZE_OPTIONS = [12, 24, 36, 48] as const;

export type AggregatorViewMode = 'card' | 'list';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MY_OFFERS_STORAGE_KEY = 'maapetit.aggregator.myWantedOffers';
const VIEW_MODE_STORAGE_KEY = 'maapetit.aggregator.viewMode';

/** Only local translations reach the UI; upstream messages may contain internal data. */
export function getAggregatorErrorKey(error: unknown): string {
  const keys: Record<string, string> = {
    INVALID_REQUEST: 'aggregator.errors.invalidRequest',
    MUTATION_REJECTED: 'aggregator.errors.rejected',
    RATE_LIMITED: 'aggregator.errors.rateLimited',
    UPSTREAM_UNAVAILABLE: 'aggregator.errors.unavailable',
    WINDOW_RESET: 'aggregator.resetNotice',
  };
  let value: unknown = error instanceof Error ? error.message : error;
  let status = 0;
  // Accept structured IPC errors and legacy JSON/HTTP envelopes without echoing them.
  for (let depth = 0; depth < 4; depth++) {
    if (typeof value === 'string' && value.length <= 8192) {
      const http = value.match(/^API (?:GET|POST) \/aggregator\/[\w/]+ failed \((\d{3})\):\s*([\s\S]*)$/);
      if (http) status = Number(http[1]);
      try { value = JSON.parse(http ? http[2] : value); } catch { break; }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (typeof record.code === 'string' && Object.prototype.hasOwnProperty.call(keys, record.code)) return keys[record.code];
      value = record.error;
    } else break;
  }
  if (status === 429) return keys.RATE_LIMITED;
  if (status >= 500) return keys.UPSTREAM_UNAVAILABLE;
  if (status >= 400) return keys.MUTATION_REJECTED;
  return 'aggregator.operationFailed';
}

/** Next UTC+8 06:00 reset absolute Unix ms. */
export function nextShopResetMs(now = Date.now()): number {
  return aggregatorWindowStartMs('shop_items', now) + 86_400_000;
}

/** Next reset Unix ms for channels that have a hard reset boundary. */
export function nextChannelResetMs(channel: AggregatorChannel, now = Date.now()): number | null {
  if (channel === 'shop') return nextShopResetMs(now);
  if (channel === 'vegetable_price') return nextVegetableResetMs(now);
  return null;
}

/** Format remaining milliseconds as compact HH:MM:SS (or MM:SS when < 1 hour). */
export function formatCountdownHMS(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function detectWindowRollover(
  endpoint: 'shop_items' | 'vegetable_prices',
  previousWindowKey: string,
  now = Date.now(),
): { rolledOver: boolean; currentWindowKey: string } {
  const currentWindowKey = aggregatorWindowKey(endpoint, now);
  return {
    rolledOver: Boolean(previousWindowKey) && previousWindowKey !== currentWindowKey,
    currentWindowKey,
  };
}

export function getResetEndpointsForChannel(channel: AggregatorChannel): AggregatorEndpoint[] {
  if (channel === 'vegetable_price') {
    return ['vegetable_prices', 'vegetable_preset', 'vegetable_export'];
  }
  if (channel === 'shop') {
    return ['shop_items'];
  }
  return [];
}

/** Extract safe (id, ownerToken) pairs from any creation mutation response shape. */
export function extractOwnerEntriesFromMutationResponse(
  response: AggregatorMutateResponse<unknown>,
): { id: string; ownerToken: string }[] {
  const out: { id: string; ownerToken: string }[] = [];
  const seen = new Set<string>();
  const topToken = typeof response.ownerToken === 'string' && response.ownerToken ? response.ownerToken : null;

  const pushEntry = (rawId: unknown, rawToken: unknown) => {
    const id = rawId == null ? '' : String(rawId).trim();
    const token = typeof rawToken === 'string' && rawToken.length > 0 && rawToken.length <= 512
      ? rawToken
      : topToken;
    if (!id || !token || !SAFE_ID_RE.test(id) || seen.has(id)) return;
    seen.add(id);
    out.push({ id, ownerToken: token });
  };

  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (rec.id !== undefined) {
        pushEntry(rec.id, rec.ownerToken);
      }
      if (rec.item && typeof rec.item === 'object') visit(rec.item);
      if (Array.isArray(rec.items)) visit(rec.items);
      if (Array.isArray(rec.created)) visit(rec.created);
      if (rec.ticket && typeof rec.ticket === 'object') visit(rec.ticket);
    }
  };

  visit(response.data);
  return out;
}

/** Extract on-sale matching items returned when creating a wanted request. */
export function extractWantedMatches(data: unknown): AggregatorItem[] {
  if (!data || typeof data !== 'object') return [];
  const rec = data as Record<string, unknown>;
  const raw = Array.isArray(rec.matches)
    ? rec.matches
    : rec.data && typeof rec.data === 'object' && Array.isArray((rec.data as Record<string, unknown>).matches)
      ? ((rec.data as Record<string, unknown>).matches as unknown[])
      : [];
  return raw.filter((entry): entry is AggregatorItem => Boolean(entry && typeof entry === 'object'));
}

export function getItemLikes(item: AggregatorItem): number {
  const raw = Number(item.likes ?? item.like_count ?? 0);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 0;
}

export function getItemOfferCount(item: AggregatorItem): number {
  const raw = Number(item.offer_count ?? item.offers_count ?? 0);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 0;
}
export function getItemDisplayPrice(item: AggregatorItem): number | null {
  const value = item.price ?? item.catalog_price;
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) return null;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : null;
}
export type LocalItemOrder = 'recent' | 'oldest' | 'name' | 'likes';
/** Sort the loaded page only; the proxy contract does not expose global sorting. */
export function sortClientItems(items: AggregatorItem[], order: LocalItemOrder): AggregatorItem[] {
  return [...items].sort((a, b) => {
    if (order === 'likes') return getItemLikes(b) - getItemLikes(a);
    if (order === 'name') return String(a.item_name ?? a.flower ?? a.title ?? '').localeCompare(String(b.item_name ?? b.flower ?? b.title ?? ''));
    const time = (item: AggregatorItem) => { const value = Date.parse(String(item.published_at ?? item.created_at ?? '')); return Number.isFinite(value) ? value : 0; };
    return order === 'oldest' ? time(a) - time(b) : time(b) - time(a);
  });
}

export function getItemStarCode(item: AggregatorItem): string {
  const raw = item.star_code ?? item.starCode;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function getItemAuthorUid(item: AggregatorItem): string {
  const raw = item.author_uid ?? item.game_uid ?? item.uid;
  return typeof raw === 'string' ? raw.trim() : typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : '';
}

export function getItemAuthorName(item: AggregatorItem): string {
  const raw = item.author_name ?? item.authorName;
  return typeof raw === 'string' ? raw.trim() : '';
}

export const LOCAL_SEARCH_CHANNELS: readonly AggregatorChannel[] = [
  'vegetable_price',
  'featured_flower',
] as const;

export function isLocalSearchChannel(channel: AggregatorChannel): boolean {
  return channel === 'vegetable_price' || channel === 'featured_flower';
}

export interface AggregatorListing {
  key: string;
  item: AggregatorItem;
  records: AggregatorItem[];
  crops: CropPrice[] | null;
}

export interface AggregatorPageView {
  baseItems: AggregatorItem[];
  items: AggregatorItem[];
  listings: AggregatorListing[];
  total: number;
  totalPages: number;
  page: number;
}

/** Client-side safety filter: re-applies window guard, hidden consignments, and local search for non-search endpoints. */
export function filterClientItems(
  channel: AggregatorChannel,
  items: AggregatorItem[],
  options: {
    search?: string;
    hiddenConsignmentIds?: ReadonlySet<string>;
    now?: number;
  } = {},
): AggregatorItem[] {
  const endpoint = CHANNEL_ENDPOINT_MAP[channel];
  let list = items;

  if (endpoint === 'shop_items' || endpoint === 'vegetable_prices') {
    const guarded = filterAggregatorWindowItems(
      endpoint,
      { items, pagination: { page: 1, limit: items.length || 1, total: items.length } },
      options.now ?? Date.now(),
    ) as { items?: AggregatorItem[] };
    list = Array.isArray(guarded?.items) ? guarded.items : items;
  }

  if (channel === 'consignment' && options.hiddenConsignmentIds && options.hiddenConsignmentIds.size > 0) {
    list = list.filter((item) => !options.hiddenConsignmentIds!.has(String(item.id)));
  }

  const keyword = (options.search ?? '').trim().toLowerCase();
  if (keyword && ['shop', 'consignment', 'wanted', 'vegetable_price', 'featured_flower'].includes(channel)) {
    list = list.filter((item) => {
      const parsedCrops = item.crops_data !== undefined
        ? parseCropsData(item.crops_data).map((entry) => `${entry.crop}:${entry.price}`).join(' ')
        : '';
      const fields = [
        typeof item.item_name === 'string' ? item.item_name : '',
        getItemStarCode(item),
        getItemAuthorName(item),
        getItemAuthorUid(item),
        typeof item.catalog_category === 'string' ? item.catalog_category : '',
        typeof item.catalog_subcategory === 'string' ? item.catalog_subcategory : '',
        typeof item.catalog_item_type === 'string' ? item.catalog_item_type : '',
        typeof item.catalog_style === 'string' ? item.catalog_style : '',
        typeof item.catalog_colors === 'string' ? item.catalog_colors : '',
        typeof item.catalog_color === 'string' ? item.catalog_color : '',
        typeof item.catalog_materials === 'string' ? item.catalog_materials : '',
        typeof item.catalog_material === 'string' ? item.catalog_material : '',
        typeof item.catalog_quality === 'string' ? item.catalog_quality : '',
        typeof item.flower === 'string' ? item.flower : '',
        typeof item.crops_data === 'string' ? item.crops_data : '',
        parsedCrops,
        typeof item.related_name === 'string' ? item.related_name : '',
        typeof item.title === 'string' ? item.title : '',
        typeof item.notes === 'string' ? item.notes : '',
        typeof item.description === 'string' ? item.description : '',
        typeof item.content === 'string' ? item.content : '',
      ];
      return matchesPinyinQuery(keyword, ...fields);
    });
  }

  return list;
}

/**
 * Derive visible items, grouped listings, and consistent pagination metadata.
 * When `localSearchPaginated` is enabled (for endpoints without upstream search),
 * all matched listings across fetched pages are re-paginated starting from page 1.
 */
export function buildAggregatorPageView(
  channel: AggregatorChannel,
  response: AggregatorFetchResponse<AggregatorListData> | null,
  options: {
    search?: string;
    shopFilters?: AggregatorShopFilters;
    hiddenConsignmentIds?: ReadonlySet<string>;
    localOrder: LocalItemOrder;
    page: number;
    limit: number;
    localSearchPaginated: boolean;
    now: number;
  },
): AggregatorPageView {
  const safeLimit = Math.max(1, Math.trunc(options.limit) || 24);
  const rawItems = response?.data.items ?? [];
  const baseItems = filterClientItems(channel, rawItems, {
    search: options.search,
    hiddenConsignmentIds: options.hiddenConsignmentIds,
    now: options.now,
  });
  const filteredItems = channel === 'shop' && options.shopFilters && hasActiveShopFilters(options.shopFilters)
    ? filterAggregatorShopItems(baseItems, options.shopFilters)
    : baseItems;
  const orderedItems = channel === 'vegetable_price'
    ? filteredItems
    : sortClientItems(filteredItems, options.localOrder);
  const allListings: AggregatorListing[] = channel === 'vegetable_price'
    ? mergeVegetablePlayers(orderedItems).map((player) => ({
      key: player.key,
      item: player.items[0],
      records: player.items,
      crops: player.crops as CropPrice[] | null,
    }))
    : orderedItems.map((item) => ({
      key: String(item.id),
      item,
      records: [item],
      crops: null as CropPrice[] | null,
    }));

  if (options.localSearchPaginated) {
    const totalPages = Math.max(1, Math.ceil(allListings.length / safeLimit));
    const page = Math.max(1, Math.min(Math.trunc(options.page) || 1, totalPages));
    const start = (page - 1) * safeLimit;
    const listings = allListings.slice(start, start + safeLimit);
    return {
      baseItems,
      items: listings.flatMap((entry) => entry.records),
      listings,
      total: orderedItems.length,
      totalPages,
      page,
    };
  }

  const total = Number(response?.data.pagination?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const page = Math.max(1, Math.min(Math.trunc(options.page) || 1, totalPages));
  return {
    baseItems,
    items: orderedItems,
    listings: allListings,
    total,
    totalPages,
    page,
  };
}

/** Format timestamp to concise local MM-DD HH:mm or HH:mm if today. */
export function formatItemTimestamp(iso?: unknown, now = Date.now()): string {
  if (typeof iso !== 'string' || !iso) return '';
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso);
  const normalized = iso.replace(' ', 'T') + (hasZone ? '' : '+08:00');
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const current = new Date(now);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}-${day} ${hh}:${mm}`;
}

export function getCropPriceRange(crop: string): readonly [number, number] {
  return Object.prototype.hasOwnProperty.call(CROP_PRICE_RANGES, crop)
    ? CROP_PRICE_RANGES[crop]
    : [0, 48];
}

export function buildVegetableTitle(cropName: string, price: number): string {
  return `${cropName} ${price}碎钱`;
}

export function buildVegetableContent(starCode: string, gameUid: string, note: string): string {
  const parts: string[] = [`星空码: ${starCode}`];
  if (gameUid) parts.push(`UID: ${gameUid}`);
  if (note.trim()) parts.push(note.trim());
  return parts.join(' | ');
}

export interface ValidationIssue {
  field: string;
  code:
    | 'invalid_star_code'
    | 'invalid_uid'
    | 'name_too_long'
    | 'items_empty'
    | 'items_too_many'
    | 'item_name_invalid'
    | 'item_count_invalid'
    | 'crop_required'
    | 'price_out_of_range'
    | 'flower_required';
  detail?: string;
}

export function validateIdentityInput(input: {
  starCode: string;
  authorName: string;
  authorUid: string;
  requireStarCode?: boolean;
}): ValidationIssue | null {
  const code = normalizeStarCode(input.starCode);
  const name = input.authorName.trim();
  const uid = input.authorUid.trim();
  if ((input.requireStarCode ?? true) && !isValidStarCode(code)) {
    return { field: 'starCode', code: 'invalid_star_code' };
  }
  if (!input.requireStarCode && input.starCode.trim() !== '' && !isValidStarCode(code)) {
    return { field: 'starCode', code: 'invalid_star_code' };
  }
  if (Array.from(name).length > 15) {
    return { field: 'authorName', code: 'name_too_long' };
  }
  if (!isValidGameUid(uid)) {
    return { field: 'authorUid', code: 'invalid_uid' };
  }
  return null;
}

export function validateShopPublishInput(input: {
  starCode: string;
  authorName: string;
  authorUid: string;
  rawItemNames: string;
}): { error: ValidationIssue | null; itemNames: string[] } {
  const idError = validateIdentityInput({ ...input, requireStarCode: true });
  if (idError) return { error: idError, itemNames: [] };
  const itemNames = splitShopItemNames(input.rawItemNames);
  if (itemNames.length === 0) return { error: { field: 'itemNames', code: 'items_empty' }, itemNames: [] };
  if (itemNames.length > 50) return { error: { field: 'itemNames', code: 'items_too_many' }, itemNames };
  const invalid = itemNames.find((n) => Array.from(n).length === 0 || Array.from(n).length > 15);
  if (invalid) {
    return { error: { field: 'itemNames', code: 'item_name_invalid', detail: invalid }, itemNames };
  }
  return { error: null, itemNames };
}

export interface VegetableRowInput {
  starCode: string;
  authorName: string;
  gameUid: string;
  cropName: string;
  price: string;
  note: string;
}

export function validateVegetableRows(rows: VegetableRowInput[]): ValidationIssue | null {
  if (rows.length === 0) return { field: 'rows', code: 'items_empty' };
  if (rows.length > 50) return { field: 'rows', code: 'items_too_many' };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const idError = validateIdentityInput({
      starCode: row.starCode,
      authorName: row.authorName,
      authorUid: row.gameUid,
      requireStarCode: true,
    });
    if (idError) return { ...idError, detail: String(i + 1) };
    const crop = row.cropName.trim();
    if (!crop) return { field: 'cropName', code: 'crop_required', detail: String(i + 1) };
    const priceNum = Number(row.price);
    if (!row.price.trim() || !Number.isFinite(priceNum) || !isValidCropPrice(crop, priceNum)) {
      const [min, max] = getCropPriceRange(crop);
      return { field: 'price', code: 'price_out_of_range', detail: `${crop} (${min}-${max})` };
    }
  }
  return null;
}

export function validateFlowerRows(rows: { flower: string; starCode: string }[]): ValidationIssue | null {
  if (rows.length === 0) return { field: 'rows', code: 'items_empty' };
  if (rows.length > 50) return { field: 'rows', code: 'items_too_many' };
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i].flower.trim()) return { field: 'flower', code: 'flower_required', detail: String(i + 1) };
    if (!isValidStarCode(normalizeStarCode(rows[i].starCode))) {
      return { field: 'starCode', code: 'invalid_star_code', detail: String(i + 1) };
    }
  }
  return null;
}

export function validateConsignmentInput(input: {
  starCode: string;
  authorName: string;
  authorUid: string;
  items: { itemName: string; itemCount: string }[];
}): ValidationIssue | null {
  const idError = validateIdentityInput({ ...input, requireStarCode: true });
  if (idError) return idError;
  if (input.items.length === 0) return { field: 'items', code: 'items_empty' };
  if (input.items.length > 50) return { field: 'items', code: 'items_too_many' };
  for (const row of input.items) {
    const name = row.itemName.trim();
    if (!name || Array.from(name).length > 15) {
      return { field: 'itemName', code: 'item_name_invalid', detail: name };
    }
    const n = Number(row.itemCount);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { field: 'itemCount', code: 'item_count_invalid' };
    }
  }
  return null;
}

export function validateWantedInput(input: {
  starCode: string;
  authorName: string;
  authorUid: string;
  itemName: string;
  itemCount: string;
}): ValidationIssue | null {
  const idError = validateIdentityInput({ ...input, requireStarCode: true });
  if (idError) return idError;
  const name = input.itemName.trim();
  if (!name || Array.from(name).length > 15) {
    return { field: 'itemName', code: 'item_name_invalid', detail: name };
  }
  const n = Number(input.itemCount);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return { field: 'itemCount', code: 'item_count_invalid' };
  }
  return null;
}

export function getMyWantedOfferIds(): string[] {
  try {
    const raw = localStorage.getItem(MY_OFFERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string' && SAFE_ID_RE.test(v)) : [];
  } catch {
    return [];
  }
}

export function setMyWantedOfferId(itemId: string, offered: boolean): string[] {
  const set = new Set(getMyWantedOfferIds());
  if (SAFE_ID_RE.test(itemId)) {
    if (offered) set.add(itemId);
    else set.delete(itemId);
  }
  const next = [...set];
  try {
    localStorage.setItem(MY_OFFERS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function loadSavedViewMode(): AggregatorViewMode {
  try {
    const v = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    return v === 'list' ? 'list' : 'card';
  } catch {
    return 'card';
  }
}

export function saveViewMode(mode: AggregatorViewMode): void {
  try {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    if (typeof document === 'undefined') return false;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauri()) {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(url);
    return;
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
