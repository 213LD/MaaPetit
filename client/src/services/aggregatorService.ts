import { invoke } from '@tauri-apps/api/core';
import { apiGet, apiPost } from '@/utils/backendApi';
import { isTauri } from '@/utils/paths';
import { matchesPinyinQuery } from '@/utils/pinyinSearch';
import type { AggregatorCacheStatus, AggregatorEndpoint, AggregatorFetchRequest, AggregatorFetchResponse, AggregatorItem, AggregatorIdentity, AggregatorIdentityProfile, AggregatorIdentityStore, AggregatorMutateRequest, AggregatorMutateResponse, AggregatorOwnerTokens, ShopItemCatalogData, ShopItemCatalogEntry } from '@/types/aggregator';

const paths: Record<AggregatorEndpoint, string> = {
  shop_items: '/shop/shop/items', shop_hot: '/shop/shop/items/hot',
  shop_item_catalog: '/shop/item-catalog/search',
  vegetable_preset: '/admin/vegetable-preset/public', vegetable_prices: '/tickets',
  vegetable_export: '/tickets/vegetable-prices/export', wanted_offers: '/shop/wanted/items',
  featured_flowers: '/featured-flowers', consignment_items: '/shop/consignment/items', wanted_items: '/shop/wanted/items',
  my_posts: '/my-posts',
};
const MY_POSTS_TOKEN_GROUPS = ['tickets', 'shop', 'wanted', 'consignment', 'featuredFlowers'] as const;
export const MY_POSTS_TOKENS_PER_GROUP = 200;
/** Mirrors Rust: trimmed, de-duplicated, at most 200 tokens of at most 512 chars per group. */
export function normalizeAggregatorOwnerTokens(tokens: AggregatorOwnerTokens | undefined): Required<AggregatorOwnerTokens> {
  const result = { tickets: [], shop: [], wanted: [], consignment: [], featuredFlowers: [] } as Required<AggregatorOwnerTokens>;
  if (tokens !== undefined && (!tokens || typeof tokens !== 'object' || Array.isArray(tokens) || Object.keys(tokens).some(key => !(MY_POSTS_TOKEN_GROUPS as readonly string[]).includes(key)))) throw new Error('Invalid owner tokens');
  for (const group of MY_POSTS_TOKEN_GROUPS) {
    const values = tokens?.[group] ?? [];
    if (!Array.isArray(values)) throw new Error('Invalid owner tokens');
    for (const raw of values) {
      if (typeof raw !== 'string') throw new Error('Invalid owner token');
      const value = raw.trim();
      if (!value) continue;
      if (value.length > 512) throw new Error('Invalid owner token');
      if (!result[group].includes(value)) {
        if (result[group].length >= MY_POSTS_TOKENS_PER_GROUP) throw new Error('Too many owner tokens');
        result[group].push(value);
      }
    }
  }
  return result;
}
const clamp = (value: number | undefined, fallback: number, max: number) =>
  Math.max(1, Math.min(max, Number.isFinite(value) ? Math.trunc(value!) : fallback));
const text = (value: string | undefined, max: number) => Array.from(value?.trim() ?? '').slice(0, max).join('');
export function normalizeAggregatorRequest(r: AggregatorFetchRequest) {
  if (!Object.prototype.hasOwnProperty.call(paths, r.endpoint)) throw new Error('Unknown aggregator endpoint');
  const e = r.endpoint;
  const page = clamp(r.page, 1, 1000);
  const limit = clamp(r.limit, e === 'shop_hot' ? 10 : e === 'shop_item_catalog' ? 8 : ['vegetable_prices', 'featured_flowers'].includes(e) ? 30 : 24, e === 'shop_hot' || e === 'shop_item_catalog' ? 20 : 50);
  const habitat = e === 'shop_items' && r.habitat === true;
  const query: Record<string, string> = {};
  if (!['vegetable_preset', 'shop_hot', 'shop_item_catalog', 'vegetable_export', 'wanted_offers', 'my_posts'].includes(e)) {
    query.page = String(habitat ? 1 : page); query.limit = String(habitat ? 50 : limit);
  }
  if (!habitat && ['shop_items', 'wanted_items', 'consignment_items'].includes(e) && text(r.search, 64)) query.search = text(r.search, 64);
  if (e === 'shop_item_catalog') {
    const keyword = text(r.search, 64);
    if (!keyword) throw new Error('Search keyword required');
    query.q = keyword;
    query.limit = String(limit);
  }
  if (e === 'consignment_items' && text(r.cursor, 128)) query.cursor = text(r.cursor, 128);
  if (e === 'featured_flowers' && text(r.flower, 32)) query.flower = text(r.flower, 32);
  if (habitat) query.habitat = '1';
  if (e === 'shop_hot') { query.days = String(clamp(r.days, 7, 30)); query.limit = String(limit); }
  if (e === 'vegetable_prices') {
    if (r.sort && !['price', 'created_at'].includes(r.sort) || r.order && !['desc', 'asc'].includes(r.order)) throw new Error('Invalid sort/order');
    query.type = 'vegetable_price'; query.sort = r.sort ?? 'price'; query.order = r.order ?? 'desc';
    if (text(r.crop, 32)) query.crop = text(r.crop, 32);
  }
  const sorted = Object.fromEntries(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)));
  const ttl = e === 'wanted_offers' || e === 'my_posts' ? 0 : e === 'vegetable_export' ? 30_000 : e === 'vegetable_preset' ? 900_000 : e === 'shop_hot' ? 600_000 : e === 'shop_item_catalog' ? 300_000 : habitat ? 300_000 : e === 'shop_items' ? 120_000 : e === 'vegetable_prices' ? 90_000 : 180_000;
  if (e === 'wanted_offers') {
    validateAggregatorId(r.id ?? '');
    if (!r.ownerToken || r.ownerToken.length > 512) throw new Error('Owner token required');
    return { endpoint: e, path: `${paths[e]}/${r.id}/offers`, query: { ownerToken: r.ownerToken }, key: `wanted_offers:${r.id}`, page, limit, habitat, ttl, search: text(r.search, 64).toLocaleLowerCase() };
  }
  if (e === 'my_posts') {
    return { endpoint: e, path: paths[e], query: {}, key: 'my_posts', page, limit, habitat, ttl, search: '', body: { tokens: normalizeAggregatorOwnerTokens(r.ownerTokens) } };
  }
  return { endpoint: e, path: paths[e], query: sorted, key: `${e}:${JSON.stringify(sorted)}`, page, limit, habitat, ttl, search: text(r.search, 64).toLocaleLowerCase() };
}

/** UTC+8 server clock; before 06:00 belongs to the previous evening/day. */
export function aggregatorWindowKey(endpoint: AggregatorEndpoint, now = Date.now()): string {
  const start = aggregatorWindowStartMs(endpoint, now);
  if (!start) return '';
  const local = new Date(start + 8 * 3_600_000).toISOString();
  return endpoint === 'shop_items' ? local.slice(0, 10) : `${local.slice(0, 10)}#${local.slice(11, 13)}`;
}
export function aggregatorWindowStartMs(endpoint: AggregatorEndpoint, now = Date.now()): number {
  const local = now + 8 * 3_600_000, day = Math.floor(local / 86_400_000) * 86_400_000, hour = new Date(local).getUTCHours();
  if (endpoint === 'shop_items') return day + 6 * 3_600_000 - (hour < 6 ? 86_400_000 : 0) - 8 * 3_600_000;
  if (['vegetable_prices', 'vegetable_preset', 'vegetable_export'].includes(endpoint)) return day + (hour >= 20 ? 20 : hour >= 12 ? 12 : -4) * 3_600_000 - 8 * 3_600_000;
  return 0;
}
/** Absolute Unix ms of the next 12:00/20:00 reset, not a duration. */
export function nextVegetableResetMs(now = Date.now()): number {
  const start = aggregatorWindowStartMs('vegetable_prices', now);
  return start + (aggregatorWindowKey('vegetable_prices', now).endsWith('#12') ? 8 : 16) * 3_600_000;
}
/** UI owner may use this when scheduling a detected window rollover. No timer starts here. */
export const aggregatorWindowJitter = () => 3000 + Math.floor(Math.random() * 9001);

export function sanitizeAggregatorData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeAggregatorData);
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, child] of Object.entries(value)) {
      if (key.toLowerCase().endsWith('token')) continue;
      result[key] = sanitizeAggregatorData(child);
    }
    if (result.pagination && typeof result.pagination === 'object') {
      const pagination = result.pagination as Record<string, unknown>;
      const total = Number(pagination.total);
      pagination.total = Number.isFinite(total) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(total))) : 0;
    }
    return result;
  }
  return value;
}
function normalizeBody(endpoint: AggregatorEndpoint, raw: unknown, now = Date.now()): unknown {
  const body = sanitizeAggregatorData(raw) as Record<string, unknown>;
  if (body?.success === false) throw new Error('Upstream rejected the request');
  const data = body?.data ?? body;
  if (endpoint === 'vegetable_preset') return { crops: Array.isArray(data) ? data : (data as Record<string, unknown>)?.crops ?? [], locked: body?.locked ?? (data as Record<string, unknown>)?.locked ?? false };
  if (endpoint === 'vegetable_prices' && data && typeof data === 'object') {
    const result = { ...data as Record<string, unknown> };
    result.items ??= result.tickets; delete result.tickets; return filterAggregatorWindowItems(endpoint, result, now);
  }
  return filterAggregatorWindowItems(endpoint, data, now);
}
function parseItemTime(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const normalized = value.replace(' ', 'T') + (hasZone ? '' : '+08:00');
  const timestamp = Date.parse(normalized); return Number.isFinite(timestamp) ? timestamp : null;
}
/** Also exported for UI-side filtering before rendering responses received near reset. */
export function filterAggregatorWindowItems(endpoint: AggregatorEndpoint, data: unknown, now = Date.now()): unknown {
  if (!['vegetable_prices', 'shop_items'].includes(endpoint) || !data || typeof data !== 'object') return data;
  const record = data as Record<string, unknown>;
  if (!Array.isArray(record.items)) return data;
  const start = aggregatorWindowStartMs(endpoint, now);
  const items = record.items.filter(item => {
    const timestamp = parseItemTime(item?.published_at) ?? parseItemTime(item?.created_at);
    return timestamp === null || timestamp >= start;
  });
  const removed = record.items.length - items.length;
  if (!removed) return data;
  const pagination = { ...record.pagination as Record<string, number> };
  pagination.total = Math.max(0, Number(pagination.total ?? record.items.length) - removed);
  if (pagination.limit > 0) pagination.totalPages = Math.ceil(pagination.total / pagination.limit);
  return { ...record, items, pagination };
}
function present(r: AggregatorFetchResponse, n: ReturnType<typeof normalizeAggregatorRequest>): AggregatorFetchResponse {
  const data = r.data as Record<string, unknown>;
  if (!n.habitat || !Array.isArray(data?.items)) return r;
  const items = data.items.filter(item => !n.search || matchesPinyinQuery(n.search, ...['item_name', 'author_name', 'star_code', 'author_uid', 'catalog_category', 'notes', 'description'].map(key => String((item as Record<string, unknown>)?.[key] ?? ''))));
  const total = items.length;
  return { ...r, data: { ...data, items: items.slice((n.page - 1) * n.limit, n.page * n.limit), pagination: { page: n.page, limit: n.limit, total, totalPages: Math.ceil(total / n.limit) } } };
}

/** Only used by standalone Vite development. No network occurs until fetch is called. */
export function createAggregatorDevClient(fetcher: typeof fetch = (...args) => fetch(...args), clock = () => Date.now()) {
  const cache = new Map<string, AggregatorFetchResponse>();
  const flights = new Map<string, Promise<AggregatorFetchResponse>>();
  const endpointGenerations = new Map<AggregatorEndpoint, number>();
  const windows = new Map<AggregatorEndpoint, string>();
  let backoffUntil = 0, backoffStatus: number | null = null, failures = 0, requests = 0, hits = 0, notModified = 0, generation = 0;
  const purge = () => {
    for (const endpoint of ['shop_items', 'vegetable_prices', 'vegetable_preset', 'vegetable_export'] as const) {
      const current = aggregatorWindowKey(endpoint, clock());
      if (windows.has(endpoint) && windows.get(endpoint) !== current) {
        endpointGenerations.set(endpoint, (endpointGenerations.get(endpoint) ?? 0) + 1);
        for (const key of flights.keys()) if (key.startsWith(`${endpoint}:`)) flights.delete(key);
      }
      windows.set(endpoint, current);
    }
    for (const [key, value] of cache) if (value.windowKey !== aggregatorWindowKey(value.endpoint, clock())) cache.delete(key);
  };
  const status = (): AggregatorCacheStatus => { purge(); return { memoryEntries: cache.size, diskEntries: 0, inFlightRequests: flights.size, backoffUntil: backoffUntil > clock() ? backoffUntil : null, totalUpstreamRequests: requests, totalCacheHits: hits, totalNotModifiedHits: notModified }; };
  const touch = (key: string, value: AggregatorFetchResponse) => {
    cache.delete(key);
    cache.set(key, value);
    if (value.endpoint === 'shop_item_catalog') {
      const catalogKeys = [...cache.entries()]
        .filter(([, entry]) => entry.endpoint === 'shop_item_catalog')
        .map(([k]) => k);
      while (catalogKeys.length > 32) {
        cache.delete(catalogKeys.shift()!);
      }
    }
    while (cache.size > 120) cache.delete(cache.keys().next().value!);
  };
  const stale = (old: AggregatorFetchResponse | undefined, error: unknown, upstreamStatus: number | null): AggregatorFetchResponse => {
    if (!old || old.windowKey !== aggregatorWindowKey(old.endpoint, clock())) throw error;
    return { ...old, source: 'stale_fallback', stale: true, degradedReason: error instanceof Error ? error.message : String(error), upstreamStatus };
  };
  return {
    status,
    clear(endpoint?: AggregatorEndpoint) {
      if (endpoint && !Object.prototype.hasOwnProperty.call(paths, endpoint)) throw new Error('Unknown aggregator endpoint');
      if (endpoint) endpointGenerations.set(endpoint, (endpointGenerations.get(endpoint) ?? 0) + 1);
      else generation++;
      for (const [key, value] of cache) if (!endpoint || value.endpoint === endpoint) cache.delete(key);
      for (const key of flights.keys()) if (!endpoint || key.startsWith(`${endpoint}:`)) flights.delete(key);
      return status();
    },
    async mutate<T = unknown>(request: AggregatorMutateRequest): Promise<AggregatorMutateResponse<T>> {
      const n = normalizeAggregatorMutation(request);
      const response = await fetcher(`/xbgd-dev-api${n.path}`, { method: n.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(n.body), redirect: 'error', signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`Operation rejected (${response.status})`);
      const raw: unknown = response.status === 204 ? { success: true } : await response.json();
      if ((raw as Record<string, unknown>)?.success === false) throw new Error('Operation rejected by upstream');
      const sanitized = sanitizeMutationResponse(raw, n.allowOwnerToken) as Record<string, unknown>;
      for (const endpoint of n.invalidate) {
        endpointGenerations.set(endpoint, (endpointGenerations.get(endpoint) ?? 0) + 1);
        for (const [key, value] of cache) if (value.endpoint === endpoint) cache.delete(key);
        for (const key of flights.keys()) if (key.startsWith(`${endpoint}:`)) flights.delete(key);
      }
      return { action: request.action, data: (sanitized?.data ?? sanitized) as T, upstreamStatus: response.status, ownerToken: typeof sanitized?.ownerToken === 'string' ? sanitized.ownerToken : null };
    },
    async fetch<T = unknown>(request: AggregatorFetchRequest): Promise<AggregatorFetchResponse<T>> {
      purge();
      const n = normalizeAggregatorRequest(request), now = clock(), old = cache.get(n.key);
      if (n.body) {
        // Token-scoped read: no cache, no shared backoff, nothing sent when there is nothing to ask.
        const empty = Object.values(n.body.tokens).every(group => group.length === 0);
        let items: unknown = [], upstreamStatus: number | null = null;
        if (!empty) {
          requests++;
          const resp = await fetcher(`/xbgd-dev-api${n.path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(n.body), redirect: 'error', signal: AbortSignal.timeout(20_000) });
          if (!resp.ok) throw new Error(`Aggregator upstream unavailable (${resp.status})`);
          const data = normalizeBody(n.endpoint, await resp.json(), now) as Record<string, unknown>;
          items = Array.isArray(data?.items) ? data.items : []; upstreamStatus = resp.status;
        }
        const timestamp = clock();
        return { endpoint: n.endpoint, cacheKey: n.key, source: 'network_fresh', stale: false, degradedReason: null, fetchedAt: timestamp, expiresAt: timestamp, cooldownUntil: timestamp, etag: null, upstreamStatus, windowKey: '', data: { items } as T };
      }
      const requestedWindow = aggregatorWindowKey(n.endpoint, now);
      if (backoffUntil > now) { if (old) hits++; return present(stale(old, new Error(`Upstream backoff until ${backoffUntil}`), backoffStatus), n) as AggregatorFetchResponse<T>; }
      if (old && old.windowKey === aggregatorWindowKey(n.endpoint, now) && ((!request.forceRefresh && now < old.expiresAt) || now < old.cooldownUntil)) {
        hits++; touch(n.key, old);
        return present({ ...old, source: 'memory_cache', stale: now >= old.expiresAt }, n) as AggregatorFetchResponse<T>;
      }
      let flight = n.ttl ? flights.get(n.key) : undefined;
      if (!flight) {
        const startedGeneration = generation;
        const startedEndpointGeneration = endpointGenerations.get(n.endpoint) ?? 0;
        flight = (async () => {
          requests++;
          let statusCode: number | null = null;
          try {
            const resp = await fetcher(`/xbgd-dev-api${n.path}?${new URLSearchParams(n.query)}`, { headers: old?.etag ? { 'If-None-Match': old.etag } : {}, redirect: 'error', signal: AbortSignal.timeout(20_000) });
            statusCode = resp.status;
            backoffStatus = statusCode;
            if (!resp.ok && resp.status !== 304) {
              const seconds = Number(resp.headers.get('Retry-After'));
              const date = Date.parse(resp.headers.get('Retry-After') ?? '');
              const retry = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Number.isFinite(date) ? Math.max(0, date - clock()) : 0;
              if (resp.status === 429 || n.endpoint !== 'shop_item_catalog') {
                backoffUntil = clock() + Math.max(retry, 15_000 * 2 ** Math.min(failures++, 3));
              }
              throw new Error(`Aggregator upstream unavailable (${resp.status})`);
            }
            const timestamp = clock();
            if (requestedWindow !== aggregatorWindowKey(n.endpoint, timestamp)) throw new Error('Server window reset; refresh required');
            let raw: unknown;
            if (n.endpoint === 'vegetable_export' && resp.status !== 304) {
              const exported = await resp.text();
              let parsed: Record<string, unknown>;
              try { parsed = JSON.parse(exported); } catch { parsed = { text: exported }; }
              const value = (parsed?.data as Record<string, unknown>)?.text ?? parsed?.text ?? (typeof parsed?.data === 'string' ? parsed.data : undefined);
              if (parsed?.success === false || typeof value !== 'string') throw new Error('Invalid export response');
              raw = { text: value };
            }
            const data = resp.status === 304 && old ? old.data : normalizeBody(n.endpoint, raw ?? await resp.json(), timestamp);
            if (resp.status === 304) notModified++;
            const result: AggregatorFetchResponse = { endpoint: n.endpoint, cacheKey: n.key, source: resp.status === 304 ? 'network_304' : 'network_fresh', stale: false, degradedReason: null, fetchedAt: timestamp, expiresAt: timestamp + n.ttl, cooldownUntil: timestamp + (n.ttl ? 8000 : 0), etag: n.ttl ? resp.headers.get('ETag') ?? (resp.status === 304 ? old?.etag ?? null : null) : null, upstreamStatus: resp.status, windowKey: aggregatorWindowKey(n.endpoint, timestamp), data };
            failures = 0; backoffUntil = 0;
            if (n.ttl && generation === startedGeneration && (endpointGenerations.get(n.endpoint) ?? 0) === startedEndpointGeneration) touch(n.key, result);
            return result;
          } catch (error) {
            if (backoffUntil <= clock() && (statusCode === 429 || n.endpoint !== 'shop_item_catalog')) {
              backoffUntil = clock() + 15_000 * 2 ** Math.min(failures++, 3);
            }
            return stale(old, error, statusCode);
          }
        })();
        if (n.ttl) flights.set(n.key, flight);
        const pending = flight;
        void flight.finally(() => { if (flights.get(n.key) === pending) flights.delete(n.key); }).catch(() => {});
      }
      const result = await flight;
      if (result.windowKey !== aggregatorWindowKey(n.endpoint, clock())) throw new Error('Server window reset; refresh required');
      return present(result, n) as AggregatorFetchResponse<T>;
    },
  };
}

const devClient = createAggregatorDevClient();
let devFallback = false;
function backendUnavailable(error: unknown) {
  // Business/validation errors must never trigger an extra upstream request.
  return error instanceof TypeError || error instanceof Error && /failed \((404|500|502|503|504)\):/.test(error.message) && !error.message.includes('"error"');
}
export async function aggregatorFetch<T = unknown>(request: AggregatorFetchRequest): Promise<AggregatorFetchResponse<T>> {
  normalizeAggregatorRequest(request);
  if (isTauri()) return invoke('aggregator_fetch', { request });
  if (import.meta.env.DEV && devFallback) return devClient.fetch<T>(request);
  try { return await apiPost('/aggregator/fetch', request); }
  catch (error) {
    if (!import.meta.env.DEV || !backendUnavailable(error)) throw error;
    devFallback = true; return devClient.fetch<T>(request);
  }
}
export async function aggregatorCacheStatus(): Promise<AggregatorCacheStatus> {
  if (isTauri()) return invoke('aggregator_cache_status');
  if (import.meta.env.DEV && devFallback) return devClient.status();
  try { return await apiGet('/aggregator/status'); }
  catch (error) {
    if (!import.meta.env.DEV || !backendUnavailable(error)) throw error;
    devFallback = true; return devClient.status();
  }
}
export async function aggregatorClearCache(endpoint?: AggregatorEndpoint): Promise<AggregatorCacheStatus> {
  if (isTauri()) return invoke('aggregator_clear_cache', { endpoint: endpoint ?? null });
  if (import.meta.env.DEV && devFallback) return devClient.clear(endpoint);
  try { return await apiPost('/aggregator/cache/clear', { endpoint }); }
  catch (error) {
    if (!import.meta.env.DEV || !backendUnavailable(error)) throw error;
    devFallback = true; return devClient.clear(endpoint);
  }
}
export async function aggregatorMutate<T = unknown>(request: AggregatorMutateRequest): Promise<AggregatorMutateResponse<T>> {
  normalizeAggregatorMutation(request);
  if (isTauri()) return invoke('aggregator_mutate', { request });
  if (import.meta.env.DEV && devFallback) return devClient.mutate<T>(request);
  // Probe availability with a read before a write: never retry a possibly accepted
  // mutation through another transport after a network failure.
  if (import.meta.env.DEV) {
    try { await apiGet('/aggregator/status'); }
    catch (error) {
      if (!backendUnavailable(error)) throw error;
      devFallback = true; return devClient.mutate<T>(request);
    }
  }
  return apiPost('/aggregator/mutate', request);
}

/** Search canonical shop item names from the upstream catalog. */
export async function searchShopItemCatalog(keyword: string, limit = 8): Promise<ShopItemCatalogEntry[]> {
  const q = keyword.trim();
  if (!q) return [];
  const response = await aggregatorFetch<ShopItemCatalogData>({
    endpoint: 'shop_item_catalog',
    search: q,
    limit,
  });
  const items = response.data?.items;
  if (!Array.isArray(items)) return [];
  return items.filter(
    (entry): entry is ShopItemCatalogEntry =>
      Boolean(entry && typeof entry === 'object' && typeof entry.itemName === 'string' && entry.itemName.trim().length > 0),
  );
}

export interface ShopOcrCaptureResult {
  itemName: string | null;
  rawTexts: string[];
}

const SHOP_OCR_HOTKEY_STORAGE_KEY = 'maapetit.aggregator.shopOcrHotkey';
export const DEFAULT_SHOP_OCR_HOTKEY = 'F8';

export function getShopOcrHotkey(): string {
  try {
    const raw = localStorage.getItem(SHOP_OCR_HOTKEY_STORAGE_KEY)?.trim();
    return raw && raw.length <= 32 ? raw : DEFAULT_SHOP_OCR_HOTKEY;
  } catch {
    return DEFAULT_SHOP_OCR_HOTKEY;
  }
}

export function setShopOcrHotkey(hotkey: string): string {
  const normalized = hotkey.trim() || DEFAULT_SHOP_OCR_HOTKEY;
  try {
    localStorage.setItem(SHOP_OCR_HOTKEY_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota / disabled storage errors.
  }
  return normalized;
}

/** Capture the running Petit Planet window and OCR the focused shop item name. */
export async function captureShopItemFromGame(): Promise<ShopOcrCaptureResult> {
  if (!isTauri()) {
    throw new Error('Desktop client required');
  }
  return invoke<ShopOcrCaptureResult>('aggregator_capture_shop_item');
}

/** Release any temporary Win32 capture controller and OCR session held for shop capture. */
export async function releaseShopOcrSession(): Promise<void> {
  if (!isTauri()) return;
  await invoke<void>('aggregator_release_shop_ocr');
}

export const normalizeStarCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
export const isValidStarCode = (value: string) => /^[A-Z0-9]{8}$/.test(value) && /[A-Z]/.test(value);
export const isValidGameUid = (value: string) => value === '' || /^\d{9}$/.test(value);
export const CROP_PRICE_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  '小麦': [6, 24], '辣椒': [6, 24], '水稻': [6, 24],
  '番茄': [12, 48], '菠萝': [12, 48], '卷心菜': [12, 48], '玉米': [12, 48], '土豆': [12, 48],
  '甜瓜': [12, 48], '胡萝卜': [12, 48], '茄子': [12, 48], '黄瓜': [12, 48], '草莓': [12, 48],
};
export function isValidCropPrice(crop: string, price: number) {
  const [min, max] = Object.prototype.hasOwnProperty.call(CROP_PRICE_RANGES, crop) ? CROP_PRICE_RANGES[crop] : [0, 48];
  return Number.isFinite(price) && price >= min && price <= max;
}
export function validateAggregatorId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('Invalid resource id');
  return id;
}
export const splitShopItemNames = (value: string) => [...new Set(value.split(/[\n,，]+/).map(v => v.trim()).filter(Boolean))];
function requiredText(data: Record<string, unknown>, key: string, max: number, required = true): string {
  const raw = data[key];
  if (raw != null && typeof raw !== 'string') throw new Error(`Invalid ${key}`);
  const value = (raw as string | undefined)?.trim() ?? '';
  if (required && !value || Array.from(value).length > max) throw new Error(`Invalid ${key}`);
  return value;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}
function identityFields(data: Record<string, unknown>, uidKey = 'authorUid') {
  const starCode = normalizeStarCode(requiredText(data, 'starCode', 128));
  const authorName = requiredText(data, 'authorName', 15, false), authorUid = requiredText(data, uidKey, 9, false);
  if (!isValidStarCode(starCode) || !isValidGameUid(authorUid)) throw new Error('Invalid identity');
  return { starCode, authorName, [uidKey]: authorUid };
}
function batch(data: Record<string, unknown>, key = 'items'): unknown[] {
  const items = data[key];
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) throw new Error('Batch must contain 1 to 50 items');
  return items;
}
function count(data: Record<string, unknown>): number {
  if (!Number.isSafeInteger(data.itemCount) || Number(data.itemCount) <= 0) throw new Error('Invalid item count');
  return data.itemCount as number;
}
/** Mirrors Rust's fixed action/path/field mapping. Never accepts a caller URL. */
export function normalizeAggregatorMutation(request: AggregatorMutateRequest) {
  if (request.id !== undefined) validateAggregatorId(request.id);
  const d = object(request.data), action = request.action;
  const id = () => validateAggregatorId(request.id ?? '');
  const token = (key: string) => requiredText(d, key, 512);
  const owner = () => ({ ownerToken: token('ownerToken') });
  let method = 'POST', path: string, body: Record<string, unknown>, invalidate: AggregatorEndpoint[] = [], allowOwnerToken = false;
  switch (action) {
    case 'create_shop_items_batch': {
      const itemNames = [...new Set(batch(d, 'itemNames').map(name => requiredText({ name }, 'name', 15)))];
      path = '/shop/shop/items/batch'; body = { ...identityFields(d), itemNames, authorClientToken: token('authorClientToken') }; invalidate = ['shop_items']; allowOwnerToken = true; break;
    }
    case 'create_vegetable_price': {
      const a = object(d.additionalData), cropName = requiredText(a, 'cropName', 32), price = a.price;
      if (d.type !== 'vegetable_price' || a.unit !== '碎钱' || typeof price !== 'number' || !isValidCropPrice(cropName, price)) throw new Error('Invalid crop price');
      path = '/tickets'; body = { ...identityFields(d, 'gameUid'), type: 'vegetable_price', title: requiredText(d, 'title', 200), content: requiredText(d, 'content', 4000, false), additionalData: { cropName, price, unit: '碎钱' }, authorClientToken: token('authorClientToken') }; invalidate = ['vegetable_prices', 'vegetable_export']; allowOwnerToken = true; break;
    }
    case 'create_featured_flowers': {
      const items = batch(d).map(item => { const v = object(item); const starCode = normalizeStarCode(requiredText(v, 'starCode', 128)); if (!isValidStarCode(starCode)) throw new Error('Invalid star code'); return { flower: requiredText(v, 'flower', 32), starCode }; });
      path = '/featured-flowers'; body = { items }; invalidate = ['featured_flowers']; allowOwnerToken = true; break;
    }
    case 'create_consignment_items_batch': {
      const items = batch(d).map(item => { const v = object(item); return { ...identityFields(v), itemName: requiredText(v, 'itemName', 15), itemCount: count(v) }; });
      path = '/shop/consignment/items/batch'; body = { items, authorClientToken: token('authorClientToken') }; invalidate = ['consignment_items']; allowOwnerToken = true; break;
    }
    case 'create_wanted_item':
      path = '/shop/wanted/items'; body = { ...identityFields(d), itemName: requiredText(d, 'itemName', 15), itemCount: count(d), miyoushePost: requiredText(d, 'miyoushePost', 2048, false), clientToken: token('clientToken'), authorClientToken: token('authorClientToken') }; invalidate = ['wanted_items']; allowOwnerToken = true; break;
    case 'close_shop_item': path = `/shop/shop/items/${id()}/close`; body = owner(); invalidate = ['shop_items']; break;
    case 'delete_vegetable_price': path = `/tickets/${id()}`; method = 'DELETE'; body = owner(); invalidate = ['vegetable_prices', 'vegetable_export']; break;
    case 'delete_consignment_item': path = `/shop/consignment/items/${id()}/delete`; body = owner(); invalidate = ['consignment_items']; break;
    case 'mark_consignment_sold_out': path = `/shop/consignment/items/${id()}/sold-out`; body = { clientToken: token('clientToken') }; invalidate = ['consignment_items']; break;
    case 'close_wanted_item': path = `/shop/wanted/items/${id()}/close`; body = owner(); invalidate = ['wanted_items']; break;
    case 'offer_wanted_help': {
      const starCode = normalizeStarCode(requiredText(d, 'starCode', 128)), uid = requiredText(d, 'uid', 9, false);
      if (!isValidStarCode(starCode) || !isValidGameUid(uid)) throw new Error('Invalid identity');
      path = `/shop/wanted/items/${id()}/offer`; body = { starCode, uid, name: requiredText(d, 'name', 15, false), note: requiredText(d, 'note', 500, false), clientToken: token('clientToken') }; invalidate = ['wanted_items']; break;
    }
    case 'withdraw_wanted_offer': path = `/shop/wanted/items/${id()}/offer/withdraw`; body = { clientToken: token('clientToken') }; invalidate = ['wanted_items']; break;
    case 'claim_wanted_offer': path = `/shop/wanted/items/${id()}/claim`; body = { ...owner(), offerId: validateAggregatorId(requiredText(d, 'offerId', 64)) }; invalidate = ['wanted_items']; break;
    case 'like_item': {
      const target = requiredText(d, 'targetType', 20), itemId = validateAggregatorId(request.id ?? requiredText(d, 'id', 64));
      const targets: Record<string, AggregatorEndpoint> = { shop: 'shop_items', consignment: 'consignment_items', wanted: 'wanted_items', vegetable_price: 'vegetable_prices' };
      if (!Object.prototype.hasOwnProperty.call(targets, target)) throw new Error('Invalid like target');
      path = target === 'vegetable_price' ? `/tickets/${itemId}/like` : `/shop/items/${target}/${itemId}/like`;
      body = { likerToken: token('likerToken') }; invalidate = target === 'vegetable_price' ? ['vegetable_prices', 'vegetable_export'] : [targets[target]]; break;
    }
    case 'track_shop_hot_keyword':
      if (d.type !== 'search') throw new Error('Invalid tracking type');
      path = '/shop/shop/items/hot/track'; body = { keyword: requiredText(d, 'keyword', 64), type: 'search' }; break;
    default: throw new Error('Unknown mutation action');
  }
  return { method, path, body, invalidate, allowOwnerToken };
}
function sanitizeMutationResponse(value: unknown, allowOwnerToken: boolean): unknown {
  if (Array.isArray(value)) return value.map(v => sanitizeMutationResponse(v, allowOwnerToken));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !key.toLowerCase().endsWith('token') || allowOwnerToken && key === 'ownerToken').map(([key, child]) => [key, sanitizeMutationResponse(child, allowOwnerToken)]));
}

const STORAGE_PREFIX = 'maapetit.aggregator.';
function readLocal<T>(key: string, fallback: T): T {
  try { const value = localStorage.getItem(STORAGE_PREFIX + key); return value ? JSON.parse(value) as T : fallback; } catch { return fallback; }
}
function writeLocal(key: string, value: unknown): void { try { localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value)); } catch { /* private mode/full storage: identity remains optional */ } }
let transientClientToken: string | undefined;
export function getAggregatorClientToken(): string {
  const existing = readLocal<unknown>('clientToken', null);
  if (typeof existing === 'string' && existing.length > 0 && existing.length <= 512) return existing;
  transientClientToken ??= typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('');
  writeLocal('clientToken', transientClientToken); return transientClientToken;
}
const MAX_IDENTITY_PROFILES = 20;
const MAX_IDENTITY_LABEL_LEN = 20;
const SAFE_PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EMPTY_IDENTITY: AggregatorIdentity = { starCode: '', authorName: '', authorUid: '' };

function hasAnyIdentityField(identity: AggregatorIdentity): boolean {
  return Boolean(identity.starCode || identity.authorName || identity.authorUid);
}

function sanitizeLegacyIdentity(raw: unknown): AggregatorIdentity {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_IDENTITY };
  const v = raw as Record<string, unknown>;
  const starCode = typeof v.starCode === 'string' ? normalizeStarCode(v.starCode) : '';
  return {
    starCode: isValidStarCode(starCode) ? starCode : '',
    authorName: typeof v.authorName === 'string' ? Array.from(v.authorName.trim()).slice(0, 15).join('') : '',
    authorUid: typeof v.authorUid === 'string' && isValidGameUid(v.authorUid.trim()) ? v.authorUid.trim() : '',
  };
}

function sanitizeStoredProfile(raw: unknown, fallbackIndex: number): AggregatorIdentityProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = typeof v.id === 'string' && SAFE_PROFILE_ID_RE.test(v.id) ? v.id : `id-${fallbackIndex + 1}`;
  const label = typeof v.label === 'string' ? Array.from(v.label.trim()).slice(0, MAX_IDENTITY_LABEL_LEN).join('') : '';
  const identity = sanitizeLegacyIdentity(v);
  if (!label && !hasAnyIdentityField(identity)) return null;
  return { id, label, ...identity };
}

export function createAggregatorIdentityProfileId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `id-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function formatAggregatorIdentityLabel(
  profile: Pick<AggregatorIdentityProfile, 'label' | 'starCode' | 'authorName' | 'authorUid'>,
  fallback: string,
): string {
  const label = profile.label.trim();
  const name = profile.authorName.trim();
  const code = normalizeStarCode(profile.starCode);
  const uid = profile.authorUid.trim();
  const main = label || name || code || (uid ? `UID ${uid}` : '') || fallback;
  const details: string[] = [];
  if (name && name !== main) details.push(name);
  if (code && code !== main) details.push(code);
  else if (!code && uid && `UID ${uid}` !== main) details.push(`UID ${uid}`);
  return details.length ? `${main} (${details.join(' · ')})` : main;
}

/** 读取本机保存的聚合站多身份配置；尚未迁移时自动兼容旧版单身份。 */
export function getAggregatorIdentityStore(): AggregatorIdentityStore {
  const stored = readLocal<unknown>('identities', null);
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    const rec = stored as Record<string, unknown>;
    const rawList = Array.isArray(rec.profiles) ? rec.profiles.slice(0, MAX_IDENTITY_PROFILES) : [];
    const profiles: AggregatorIdentityProfile[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < rawList.length; i++) {
      const profile = sanitizeStoredProfile(rawList[i], i);
      if (!profile || seenIds.has(profile.id)) continue;
      seenIds.add(profile.id);
      profiles.push(profile);
    }
    const rawDefault = typeof rec.defaultId === 'string' ? rec.defaultId : null;
    const defaultId = rawDefault && seenIds.has(rawDefault) ? rawDefault : (profiles[0]?.id ?? null);
    return { profiles, defaultId };
  }

  const legacy = sanitizeLegacyIdentity(readLocal<unknown>('identity', {}));
  if (!hasAnyIdentityField(legacy)) {
    return { profiles: [], defaultId: null };
  }
  return {
    profiles: [{ id: 'default', label: '', ...legacy }],
    defaultId: 'default',
  };
}

/** 保存聚合站多身份配置，并同步将默认身份回写到旧键 `identity` 保持兼容。 */
export function saveAggregatorIdentityStore(store: AggregatorIdentityStore): AggregatorIdentityStore {
  if (!store || !Array.isArray(store.profiles) || store.profiles.length > MAX_IDENTITY_PROFILES) {
    throw new Error('Invalid identity');
  }
  const profiles: AggregatorIdentityProfile[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < store.profiles.length; i++) {
    const item = store.profiles[i];
    const starCode = normalizeStarCode(item.starCode ?? '');
    const authorName = (item.authorName ?? '').trim();
    const authorUid = (item.authorUid ?? '').trim();
    const label = (item.label ?? '').trim();
    if (!label && !starCode && !authorName && !authorUid) continue;
    if (
      (starCode && !isValidStarCode(starCode)) ||
      !isValidGameUid(authorUid) ||
      Array.from(authorName).length > 15 ||
      Array.from(label).length > MAX_IDENTITY_LABEL_LEN
    ) {
      throw new Error('Invalid identity');
    }
    const rawId = typeof item.id === 'string' && SAFE_PROFILE_ID_RE.test(item.id) ? item.id : `id-${i + 1}`;
    const id = seenIds.has(rawId) ? `${rawId}-${i + 1}` : rawId;
    seenIds.add(id);
    profiles.push({ id, label, starCode, authorName, authorUid });
  }
  const defaultId = store.defaultId && seenIds.has(store.defaultId) ? store.defaultId : (profiles[0]?.id ?? null);
  const normalizedStore: AggregatorIdentityStore = { profiles, defaultId };
  writeLocal('identities', normalizedStore);
  const defaultProfile = profiles.find(p => p.id === defaultId);
  writeLocal(
    'identity',
    defaultProfile
      ? { starCode: defaultProfile.starCode, authorName: defaultProfile.authorName, authorUid: defaultProfile.authorUid }
      : { ...EMPTY_IDENTITY },
  );
  return normalizedStore;
}

export function getAggregatorIdentity(): AggregatorIdentity {
  const { profiles, defaultId } = getAggregatorIdentityStore();
  const active = profiles.find(p => p.id === defaultId) ?? profiles[0];
  return active
    ? { starCode: active.starCode, authorName: active.authorName, authorUid: active.authorUid }
    : { ...EMPTY_IDENTITY };
}

export function setAggregatorIdentity(identity: AggregatorIdentity): AggregatorIdentity {
  const normalized = { starCode: normalizeStarCode(identity.starCode), authorName: identity.authorName.trim(), authorUid: identity.authorUid.trim() };
  if (normalized.starCode && !isValidStarCode(normalized.starCode) || !isValidGameUid(normalized.authorUid) || Array.from(normalized.authorName).length > 15) throw new Error('Invalid identity');
  const existing = readLocal<unknown>('identities', null);
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    const store = getAggregatorIdentityStore();
    const targetId = store.defaultId ?? store.profiles[0]?.id ?? null;
    if (targetId) {
      const nextProfiles = store.profiles.map(p => p.id === targetId ? { ...p, ...normalized } : p);
      saveAggregatorIdentityStore({ profiles: nextProfiles, defaultId: targetId });
    } else if (hasAnyIdentityField(normalized)) {
      saveAggregatorIdentityStore({ profiles: [{ id: 'default', label: '', ...normalized }], defaultId: 'default' });
    } else {
      saveAggregatorIdentityStore({ profiles: [], defaultId: null });
    }
    return normalized;
  }
  writeLocal('identity', normalized); return normalized;
}
type OwnerChannel = Exclude<AggregatorEndpoint, 'shop_hot' | 'shop_item_catalog' | 'vegetable_preset' | 'vegetable_export' | 'wanted_offers' | 'my_posts'>;
/** Periodic channels discard previous-window ownership as soon as read or written. */
export function getAggregatorOwnerTokens(endpoint: OwnerChannel, now = Date.now()): Record<string, string> {
  const stored = readLocal<{ windowKey?: string; tokens?: Record<string, unknown> } | null>(`owners.${endpoint}`, null);
  if (!stored || stored.windowKey !== aggregatorWindowKey(endpoint, now)) { writeLocal(`owners.${endpoint}`, { windowKey: aggregatorWindowKey(endpoint, now), tokens: {} }); return {}; }
  return Object.fromEntries(Object.entries(stored.tokens ?? {}).filter(([id, value]) => /^[A-Za-z0-9_-]{1,64}$/.test(id) && typeof value === 'string' && value.length > 0 && value.length <= 512)) as Record<string, string>;
}
export function setAggregatorOwnerToken(endpoint: OwnerChannel, id: string, ownerToken: string | null, now = Date.now()): void {
  validateAggregatorId(id); const tokens = getAggregatorOwnerTokens(endpoint, now);
  if (ownerToken === null) delete tokens[id];
  else { if (!ownerToken || ownerToken.length > 512) throw new Error('Invalid owner token'); Object.defineProperty(tokens, id, { value: ownerToken, enumerable: true, configurable: true, writable: true }); }
  writeLocal(`owners.${endpoint}`, { windowKey: aggregatorWindowKey(endpoint, now), tokens });
}
export function clearAggregatorOwnerTokens(endpoint: OwnerChannel, now = Date.now()): void { writeLocal(`owners.${endpoint}`, { windowKey: aggregatorWindowKey(endpoint, now), tokens: {} }); }
export function getHiddenConsignmentIds(): string[] {
  const values = readLocal<unknown>('hiddenConsignmentIds', []);
  return Array.isArray(values) ? values.filter(v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v)) : [];
}
export function setConsignmentHidden(id: string, hidden: boolean): void {
  validateAggregatorId(id); const ids = new Set(getHiddenConsignmentIds()); if (hidden) ids.add(id); else ids.delete(id); writeLocal('hiddenConsignmentIds', [...ids]);
}

export interface CropPrice { crop: string; price: number }
/** Accept the site's crop:price strings and JSON forms without evaluating content. */
export function parseCropsData(value: unknown): CropPrice[] {
  if (typeof value === 'string') {
    try { const parsed: unknown = JSON.parse(value); if (parsed && typeof parsed === 'object') return parseCropsData(parsed); } catch { /* compact text format */ }
    return value.split(/[,，;；\n|]+/).flatMap(part => {
      const match = part.trim().match(/^(.+?)\s*[:：]\s*(\d+(?:\.\d+)?)$/);
      return match ? [{ crop: match[1].trim(), price: Number(match[2]) }] : [];
    });
  }
  if (Array.isArray(value)) return value.flatMap(parseCropsData);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.crop === 'string' && Number.isFinite(Number(record.price))) return [{ crop: record.crop, price: Number(record.price) }];
    return Object.entries(record).flatMap(([crop, price]) => Number.isFinite(Number(price)) && Number(price) >= 0 ? [{ crop, price: Number(price) }] : []);
  }
  return [];
}
export interface MergedVegetablePlayer { key: string; authorName: string; authorUid: string; starCode: string; crops: CropPrice[]; items: AggregatorItem[] }
export function mergeVegetablePlayers(items: AggregatorItem[]): MergedVegetablePlayer[] {
  const groups = new Map<string, MergedVegetablePlayer>();
  for (const item of items) {
    const key = item.author_uid ? `uid:${item.author_uid}` : item.star_code ? `star:${item.star_code}` : `item:${item.id}`;
    const group = groups.get(key) ?? { key, authorName: item.author_name ?? '', authorUid: item.author_uid ?? '', starCode: item.star_code ?? '', crops: [], items: [] };
    const prices = parseCropsData(item.crops_data);
    if (!prices.length && item.related_name && Number.isFinite(Number(item.related_value))) prices.push({ crop: item.related_name, price: Number(item.related_value) });
    // Input is sorted by the selected server ordering; preserve its first observation.
    for (const price of prices) if (!group.crops.some(c => c.crop === price.crop)) group.crops.push(price);
    group.items.push(item); groups.set(key, group);
  }
  return [...groups.values()];
}
