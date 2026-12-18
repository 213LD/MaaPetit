import { describe, expect, it, vi, afterEach } from 'vitest';
import { aggregatorFetch, aggregatorCacheStatus, aggregatorClearCache, aggregatorMutate, aggregatorWindowKey, aggregatorWindowStartMs, nextVegetableResetMs, createAggregatorDevClient, mergeVegetablePlayers, normalizeAggregatorRequest, normalizeAggregatorMutation, parseCropsData, sanitizeAggregatorData, filterAggregatorWindowItems, normalizeStarCode, isValidStarCode, isValidGameUid, isValidCropPrice, CROP_PRICE_RANGES, getAggregatorClientToken, getAggregatorIdentity, setAggregatorIdentity, getAggregatorOwnerTokens, setAggregatorOwnerToken, clearAggregatorOwnerTokens, getHiddenConsignmentIds, setConsignmentHidden, splitShopItemNames } from '../src/services/aggregatorService';
import type { AggregatorEndpoint, AggregatorMutateRequest } from '../src/market/contract';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), apiGet: vi.fn(), apiPost: vi.fn(), isTauri: vi.fn(() => false) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@/utils/backendApi', () => ({ apiGet: bridge.apiGet, apiPost: bridge.apiPost }));
vi.mock('@/utils/paths', () => ({ isTauri: bridge.isTauri }));
afterEach(() => { vi.restoreAllMocks(); bridge.isTauri.mockReturnValue(false); });
const body = { data: { items: [{ id: 1, owner_token: 'secret', nested: [{ access_token: 'secret', name: 'safe' }] }], pagination: { total: '1' } } };
const fresh = (value: unknown = body) => new Response(JSON.stringify(value), { status: 200, headers: { ETag: '"v1"' } });
const identity = { starCode: 'ab12cd34', authorName: 'fixture', authorUid: '123456789', authorClientToken: 'fixture-client' };
const mutationCases: { request: AggregatorMutateRequest; method: string; path: string }[] = [
  { request: { action: 'create_shop_items_batch', data: { ...identity, itemNames: ['one', 'two', 'one'], ignored: 'remove' } }, method: 'POST', path: '/shop/shop/items/batch' },
  { request: { action: 'close_shop_item', id: 'item_1', data: { ownerToken: 'fixture-owner' } }, method: 'POST', path: '/shop/shop/items/item_1/close' },
  { request: { action: 'create_vegetable_price', data: { ...identity, gameUid: '123456789', type: 'vegetable_price', title: 'fixture', content: '', additionalData: { cropName: '小麦', price: 24, unit: '碎钱' } } }, method: 'POST', path: '/tickets' },
  { request: { action: 'delete_vegetable_price', id: 'item_1', data: { ownerToken: 'fixture-owner' } }, method: 'DELETE', path: '/tickets/item_1' },
  { request: { action: 'create_featured_flowers', data: { items: [{ flower: 'rose', starCode: 'ab12cd34' }] } }, method: 'POST', path: '/featured-flowers' },
  { request: { action: 'create_consignment_items_batch', data: { items: [{ ...identity, itemName: 'one', itemCount: 2 }], authorClientToken: 'fixture-client' } }, method: 'POST', path: '/shop/consignment/items/batch' },
  { request: { action: 'delete_consignment_item', id: 'item_1', data: { ownerToken: 'fixture-owner' } }, method: 'POST', path: '/shop/consignment/items/item_1/delete' },
  { request: { action: 'mark_consignment_sold_out', id: 'item_1', data: { clientToken: 'fixture-client' } }, method: 'POST', path: '/shop/consignment/items/item_1/sold-out' },
  { request: { action: 'create_wanted_item', data: { ...identity, itemName: 'one', itemCount: 2, clientToken: 'fixture-client' } }, method: 'POST', path: '/shop/wanted/items' },
  { request: { action: 'close_wanted_item', id: 'item_1', data: { ownerToken: 'fixture-owner' } }, method: 'POST', path: '/shop/wanted/items/item_1/close' },
  { request: { action: 'offer_wanted_help', id: 'item_1', data: { starCode: 'ab12cd34', uid: '123456789', name: 'fixture', note: '', clientToken: 'fixture-client' } }, method: 'POST', path: '/shop/wanted/items/item_1/offer' },
  { request: { action: 'withdraw_wanted_offer', id: 'item_1', data: { clientToken: 'fixture-client' } }, method: 'POST', path: '/shop/wanted/items/item_1/offer/withdraw' },
  { request: { action: 'claim_wanted_offer', id: 'item_1', data: { ownerToken: 'fixture-owner', offerId: 'offer-1' } }, method: 'POST', path: '/shop/wanted/items/item_1/claim' },
  { request: { action: 'like_item', id: 'item_1', data: { targetType: 'shop', likerToken: 'fixture-like' } }, method: 'POST', path: '/shop/items/shop/item_1/like' },
  { request: { action: 'track_shop_hot_keyword', data: { keyword: 'fixture', type: 'search' } }, method: 'POST', path: '/shop/shop/items/hot/track' },
];

describe('v2 reset and read safety', () => {
  it.each(['2026-12-08T12:00:00+08:00', '2026-12-08T20:00:00+08:00', '2026-12-08T06:00:00+08:00'])('hard clears at %s during cooldown, with no old ETag', async boundary => {
    let now = Date.parse(boundary) - 1;
    const fetcher = vi.fn(async () => fresh()); const client = createAggregatorDevClient(fetcher, () => now);
    const endpoint = boundary.includes('06:00') ? 'shop_items' : 'vegetable_prices';
    await client.fetch({ endpoint }); now++;
    expect(client.status().memoryEntries).toBe(0);
    expect((await client.fetch({ endpoint })).source).toBe('network_fresh');
    expect(fetcher.mock.calls[1][1]?.headers).toEqual({});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('never falls back across reset during backoff or network failure', async () => {
    let now = Date.parse('2026-12-08T11:59:40+08:00');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(fresh()).mockResolvedValue(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
    const client = createAggregatorDevClient(fetcher, () => now);
    await client.fetch({ endpoint: 'vegetable_prices' }); now += 8000;
    expect((await client.fetch({ endpoint: 'vegetable_prices', forceRefresh: true })).source).toBe('stale_fallback');
    now = Date.parse('2026-12-08T12:00:00+08:00');
    await expect(client.fetch({ endpoint: 'vegetable_prices' })).rejects.toThrow('backoff');
    expect(client.status().memoryEntries).toBe(0); now += 60_000;
    await expect(client.fetch({ endpoint: 'vegetable_prices' })).rejects.toThrow('429');
    expect(fetcher.mock.calls[2][1]?.headers).toEqual({});
  });
  it('drops the result of a request spanning reset and does not re-cache it', async () => {
    let now = Date.parse('2026-12-08T19:59:59+08:00'), resolve!: (r: Response) => void;
    const client = createAggregatorDevClient(vi.fn(() => new Promise<Response>(r => { resolve = r; })), () => now);
    const call = client.fetch({ endpoint: 'vegetable_prices' }); now += 1000; client.status(); resolve(fresh());
    await expect(call).rejects.toThrow('reset'); expect(client.status().memoryEntries).toBe(0);
  });
  it('filters old timestamps, preserves exact boundary and keeps rolling channels', () => {
    const now = Date.parse('2026-12-08T12:00:00+08:00');
    const data = { items: [{ id: 1, published_at: '2026-12-08T11:59:59+08:00' }, { id: 2, published_at: '2026-12-08T12:00:00+08:00' }, { id: 3, created_at: '2026-12-08 11:59:59' }, { id: 4, created_at: '2026-12-08 12:00:00' }, { id: 5, published_at: 'bad', created_at: '2026-12-08T04:00:00Z' }, { id: 6, created_at: 'bad' }], pagination: { total: 6, limit: 30 } };
    expect(filterAggregatorWindowItems('vegetable_prices', data, now)).toMatchObject({ items: [{ id: 2 }, { id: 4 }, { id: 5 }, { id: 6 }], pagination: { total: 4 } });
    expect(filterAggregatorWindowItems('wanted_items', data, now)).toBe(data);
    for (const endpoint of ['wanted_items', 'featured_flowers', 'consignment_items'] as const) expect(aggregatorWindowKey(endpoint, now)).toBe('');
    expect(aggregatorWindowStartMs('vegetable_prices', now)).toBe(now);
    expect(nextVegetableResetMs(now)).toBe(Date.parse('2026-12-08T20:00:00+08:00'));
    expect(nextVegetableResetMs(Date.parse('2026-12-08T20:00:00+08:00'))).toBe(Date.parse('2026-12-09T12:00:00+08:00'));
  });
  it('exports text with 30s TTL and reads offers privately without cache or ETag', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('fixture export text')).mockImplementation(async () => fresh({ data: { offers: [{ id: 1, owner_token: 'never', ownerToken: 'never' }] } }));
    const client = createAggregatorDevClient(fetcher);
    const result = await client.fetch({ endpoint: 'vegetable_export' });
    expect(result.data).toEqual({ text: 'fixture export text' }); expect(result.expiresAt - result.fetchedAt).toBe(30_000);
    const request = { endpoint: 'wanted_offers' as const, id: 'safe-id', ownerToken: 'caller-fixture' };
    for (let n = 0; n < 2; n++) { const offers = await client.fetch(request); expect(offers.data).toEqual({ offers: [{ id: 1 }] }); expect(offers.etag).toBeNull(); expect(offers.cacheKey).not.toContain('caller-fixture'); }
    expect(client.status().memoryEntries).toBe(1); expect(fetcher).toHaveBeenCalledTimes(3);
    expect(String(fetcher.mock.calls[1][0])).toContain('/wanted/items/safe-id/offers?ownerToken=caller-fixture');
  });
  it('does not echo malformed sensitive export JSON as text', async () => {
    const client = createAggregatorDevClient(vi.fn(async () => fresh({ owner_token: 'never-export-this' })));
    await expect(client.fetch({ endpoint: 'vegetable_export' })).rejects.toThrow('Invalid export');
  });
});

describe('v2 controlled mutation proxy', () => {
  it.each(mutationCases)('maps $request.action to one fixed route, strips extra fields and invalidates only its channel', async ({ request, method, path }) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => init?.method ? fresh({ success: true, data: { id: 'new-item', ownerToken: 'caller-owner', owner_token: 'never', nested: { access_token: 'never', clientToken: 'never' } } }) : String(url).includes('/vegetable-prices/export') ? fresh({ text: 'fixture export' }) : fresh());
    const client = createAggregatorDevClient(fetcher);
    const endpoints = ['shop_items', 'vegetable_prices', 'vegetable_export', 'featured_flowers', 'consignment_items', 'wanted_items', 'shop_hot'] as const;
    for (const endpoint of endpoints) await client.fetch({ endpoint });
    const mapping = normalizeAggregatorMutation(request), result = await client.mutate<Record<string, unknown>>(request);
    const call = fetcher.mock.calls[7]; expect(call[0]).toBe(`/xbgd-dev-api${path}`); expect(call[1]?.method).toBe(method);
    const payload = JSON.parse(String(call[1]?.body)); expect(payload.ignored).toBeUndefined();
    expect(result.data.ownerToken).toBe(mapping.allowOwnerToken ? 'caller-owner' : undefined); expect(result.data.owner_token).toBeUndefined(); expect(result.data.nested).toEqual({});
    expect(client.status().memoryEntries).toBe(7 - mapping.invalidate.length);
    if (request.action === 'create_shop_items_batch') expect(payload).toMatchObject({ starCode: 'AB12CD34', itemNames: ['one', 'two'] });
    for (const endpoint of mapping.invalidate) expect((await client.fetch({ endpoint })).source).toBe('network_fresh');
  });
  it.each(['../a', 'a/b', 'a?b', 'a#b', '%2f', '..', '', 'x'.repeat(65)])('rejects path %s before any network', async id => {
    const fetcher = vi.fn<typeof fetch>(), client = createAggregatorDevClient(fetcher);
    for (const { request } of mutationCases) await expect(client.mutate({ ...request, id })).rejects.toThrow('id');
    await expect(client.fetch({ endpoint: 'wanted_offers', id, ownerToken: 'fixture' })).rejects.toThrow('id');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('validates request fields and every like target', () => {
    for (const target of ['shop', 'consignment', 'wanted', 'vegetable_price']) {
      const path = normalizeAggregatorMutation({ action: 'like_item', id: 'id', data: { targetType: target, likerToken: 'fixture' } }).path;
      expect(path).toBe(target === 'vegetable_price' ? '/tickets/id/like' : `/shop/items/${target}/id/like`);
    }
    expect(() => normalizeAggregatorMutation({ action: 'create_shop_items_batch', data: { ...identity, itemNames: [] } })).toThrow();
    expect(() => normalizeAggregatorMutation({ action: 'create_shop_items_batch', data: { ...identity, authorUid: '123', itemNames: ['one'] } })).toThrow();
    expect(() => normalizeAggregatorMutation({ action: 'create_vegetable_price', data: { ...mutationCases[2].request.data, additionalData: { cropName: '小麦', price: 25, unit: '碎钱' } } })).toThrow();
    expect(() => normalizeAggregatorMutation({ action: 'evil' as 'like_item', data: {} })).toThrow('Unknown');
  });
  it('uses IPC or WebUI and never replays a failed mutation', async () => {
    const request = mutationCases[0].request; bridge.isTauri.mockReturnValue(true); bridge.invoke.mockResolvedValue({});
    await aggregatorMutate(request); expect(bridge.invoke).toHaveBeenCalledWith('aggregator_mutate', { request });
    bridge.isTauri.mockReturnValue(false); bridge.apiGet.mockResolvedValue({}); bridge.apiPost.mockRejectedValue(new TypeError('offline after possible acceptance'));
    const fetcher = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fetcher);
    try { await expect(aggregatorMutate(request)).rejects.toThrow('offline'); expect(fetcher).not.toHaveBeenCalled(); expect(bridge.apiPost).toHaveBeenLastCalledWith('/aggregator/mutate', request); } finally { vi.unstubAllGlobals(); }
  });
  it('returns a newly created top-level owner token but never caches it', async () => {
    const client = createAggregatorDevClient(vi.fn(async () => fresh({ success: true, ownerToken: 'caller-owner', owner_token: 'never', data: [{ id: 'new-item' }] })));
    const result = await client.mutate(mutationCases[0].request); expect(result.ownerToken).toBe('caller-owner'); expect(result.data).toEqual([{ id: 'new-item' }]); expect(client.status().memoryEntries).toBe(0);
  });
});

describe('local identity and ownership helpers', () => {
  it('normalizes star code, UID, names and crop range boundaries', () => {
    expect(normalizeStarCode(' ab12-cd34 xx ')).toBe('AB12CD34'); expect(isValidStarCode('12345678')).toBe(false); expect(isValidStarCode('AB12CD34')).toBe(true);
    expect(isValidGameUid('123456789')).toBe(true); expect(isValidGameUid('')).toBe(true); expect(isValidGameUid('123')).toBe(false);
    for (const [crop, [min, max]] of Object.entries(CROP_PRICE_RANGES)) { expect(isValidCropPrice(crop, min)).toBe(true); expect(isValidCropPrice(crop, max)).toBe(true); expect(isValidCropPrice(crop, min - 1)).toBe(false); expect(isValidCropPrice(crop, max + 1)).toBe(false); }
    expect(isValidCropPrice('unknown', 0)).toBe(true); expect(isValidCropPrice('unknown', 49)).toBe(false); expect(isValidCropPrice('__proto__', 12)).toBe(true);
    expect(splitShopItemNames('one,two\none，three')).toEqual(['one', 'two', 'three']);
  });
  it('remembers identity/clientToken, scopes owners by window and remembers hidden consignments', () => {
    const storage = new Map<string, string>(); vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => { bytes.fill(42); return bytes; } });
    try {
      expect(getAggregatorClientToken()).toBe(getAggregatorClientToken());
      expect(setAggregatorIdentity({ starCode: 'ab12cd34', authorName: ' fixture ', authorUid: '123456789' })).toEqual({ starCode: 'AB12CD34', authorName: 'fixture', authorUid: '123456789' });
      expect(getAggregatorIdentity().starCode).toBe('AB12CD34'); expect(() => setAggregatorIdentity({ starCode: '12345678', authorName: '', authorUid: '' })).toThrow();
      const now = Date.parse('2026-12-08T11:59:59+08:00');
      setAggregatorOwnerToken('vegetable_prices', 'id', 'fixture-owner', now); expect(getAggregatorOwnerTokens('vegetable_prices', now)).toEqual({ id: 'fixture-owner' }); expect(getAggregatorOwnerTokens('vegetable_prices', now + 1000)).toEqual({});
      setAggregatorOwnerToken('wanted_items', 'id', 'fixture-owner', now); expect(getAggregatorOwnerTokens('wanted_items', now + 86_400_000)).toEqual({ id: 'fixture-owner' }); clearAggregatorOwnerTokens('wanted_items', now); expect(getAggregatorOwnerTokens('wanted_items', now)).toEqual({});
      setConsignmentHidden('id', true); setConsignmentHidden('id', true); expect(getHiddenConsignmentIds()).toEqual(['id']); setConsignmentHidden('id', false); expect(getHiddenConsignmentIds()).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('aggregator normalization', () => {
  it('limits paths to seven endpoints and trims only their allowed parameters', () => {
    expect(() => normalizeAggregatorRequest({ endpoint: 'https://evil.test' as AggregatorEndpoint })).toThrow();
    expect(() => normalizeAggregatorRequest({ endpoint: '__proto__' as AggregatorEndpoint })).toThrow();
    const n = normalizeAggregatorRequest({ endpoint: 'shop_items', page: 9999, limit: 9999, search: '字'.repeat(80), crop: 'ignored' });
    expect(n.query).toEqual({ limit: '50', page: '1000', search: '字'.repeat(64) });
    expect(normalizeAggregatorRequest({ endpoint: 'shop_items' }).key).toBe(normalizeAggregatorRequest({ endpoint: 'shop_items', page: 1, limit: 24, crop: 'ignored', forceRefresh: true }).key);
    expect(() => normalizeAggregatorRequest({ endpoint: 'vegetable_prices', sort: 'evil' as 'price' })).toThrow();
  });
  it('recursively strips token fields and normalizes totals without mutating input', () => {
    const result = sanitizeAggregatorData(body) as typeof body;
    expect(result.data.items[0]).toEqual({ id: 1, nested: [{ name: 'safe' }] });
    expect(result.data.pagination.total).toBe(1);
    expect(body.data.items[0].owner_token).toBe('secret');
  });
  it('matches all UTC+8 boundaries including the previous evening', () => {
    const e = 'vegetable_prices';
    expect(aggregatorWindowKey(e, Date.parse('2026-12-08T05:59:59+08:00'))).toBe('2026-12-07#20');
    expect(aggregatorWindowKey(e, Date.parse('2026-12-08T06:00:00+08:00'))).toBe('2026-12-07#20');
    expect(aggregatorWindowKey(e, Date.parse('2026-12-08T12:00:00+08:00'))).toBe('2026-12-08#12');
    expect(aggregatorWindowKey(e, Date.parse('2026-12-08T20:00:00+08:00'))).toBe('2026-12-08#20');
    expect(aggregatorWindowKey('shop_items', Date.parse('2026-12-08T05:59:59+08:00'))).toBe('2026-12-07');
  });
});

describe('standalone dev cache host', () => {
  it('does not fetch on creation; single-flights concurrent callers, TTL hits and cooldown', async () => {
    let now = Date.parse('2026-12-08T07:00:00+08:00');
    const fetcher = vi.fn(async () => fresh());
    const client = createAggregatorDevClient(fetcher, () => now);
    expect(fetcher).not.toHaveBeenCalled();
    const results = await Promise.all(Array.from({ length: 20 }, () => client.fetch({ endpoint: 'shop_items' })));
    expect(fetcher).toHaveBeenCalledTimes(1); expect(results.every(r => r.source === 'network_fresh')).toBe(true);
    expect(JSON.stringify(results)).not.toContain('secret');
    const cached = await client.fetch({ endpoint: 'shop_items', forceRefresh: true });
    expect(cached.source).toBe('memory_cache'); expect(cached.cooldownUntil).toBe(now + 8000);
    now += 8000;
    await client.fetch({ endpoint: 'shop_items' }); expect(fetcher).toHaveBeenCalledTimes(1);
    await client.fetch({ endpoint: 'shop_items', forceRefresh: true }); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(client.status().inFlightRequests).toBe(0);
  });
  it('sends ETag on expiration and renews 304 without reading a body', async () => {
    let now = Date.parse('2026-12-08T07:00:00+08:00');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(fresh()).mockResolvedValueOnce(new Response(null, { status: 304 }));
    const client = createAggregatorDevClient(fetcher, () => now);
    const first = await client.fetch({ endpoint: 'wanted_items' }); now += 180_000;
    const second = await client.fetch({ endpoint: 'wanted_items' });
    expect(fetcher.mock.calls[1][1]?.headers).toEqual({ 'If-None-Match': '"v1"' });
    expect(second).toMatchObject({ source: 'network_304', fetchedAt: now, expiresAt: now + 180_000, data: first.data });
    expect(client.status().totalNotModifiedHits).toBe(1);
  });
  it('shares full habitat data for pages with different page sizes and local search', async () => {
    const fetcher = vi.fn(async () => fresh({ data: { items: Array.from({ length: 75 }, (_, id) => ({ id: id + 1, item_name: id % 10 === 0 ? `红色电话亭${id}` : `普通家具${id}` })), pagination: { total: '75' } } }));
    const client = createAggregatorDevClient(fetcher);
    await client.fetch({ endpoint: 'shop_items', habitat: true, limit: 20 });
    const second = await client.fetch<{ items: { id: number }[]; pagination: { total: number } }>({ endpoint: 'shop_items', habitat: true, page: 2, limit: 25 });
    expect(second.data.items[0].id).toBe(26); expect(second.data.items).toHaveLength(25); expect(second.data.pagination.total).toBe(75);
    const searched = await client.fetch<{ items: { id: number; item_name: string }[]; pagination: { total: number } }>({ endpoint: 'shop_items', habitat: true, search: '电话亭', limit: 20 });
    expect(searched.source).toBe('memory_cache');
    expect(searched.data.pagination.total).toBe(8);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(normalizeAggregatorRequest({ endpoint: 'shop_items' }).ttl).toBe(120_000);
    expect(normalizeAggregatorRequest({ endpoint: 'shop_items', habitat: true }).ttl).toBe(300_000);
    expect(normalizeAggregatorRequest({ endpoint: 'vegetable_prices' }).ttl).toBe(90_000);
    expect(normalizeAggregatorRequest({ endpoint: 'wanted_items' }).ttl).toBe(180_000);
    expect(normalizeAggregatorRequest({ endpoint: 'shop_hot' }).ttl).toBe(600_000);
    expect(normalizeAggregatorRequest({ endpoint: 'vegetable_preset' }).ttl).toBe(900_000);
  });
  it('normalizes preset and vegetable duplicate shapes', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(fresh({ data: ['辣椒'], locked: true })).mockResolvedValueOnce(fresh({ tickets: [{ id: 1 }], items: [{ id: 1 }], pagination: { total: '1' } }));
    const client = createAggregatorDevClient(fetcher);
    expect((await client.fetch({ endpoint: 'vegetable_preset' })).data).toEqual({ crops: ['辣椒'], locked: true });
    expect((await client.fetch({ endpoint: 'vegetable_prices' })).data).toEqual({ items: [{ id: 1 }], pagination: { total: 1 } });
  });
  it('invalidates fresh cache exactly on a window boundary', async () => {
    let now = Date.parse('2026-12-08T11:59:59+08:00');
    const fetcher = vi.fn(async () => fresh()); const client = createAggregatorDevClient(fetcher, () => now);
    await client.fetch({ endpoint: 'vegetable_preset' }); now += 1000;
    expect(client.status().memoryEntries).toBe(0);
    expect((await client.fetch({ endpoint: 'vegetable_preset' })).windowKey).toBe('2026-12-08#12');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('honors Retry-After, backs off 5xx and returns stale during failure', async () => {
    let now = Date.parse('2026-12-08T07:00:00+08:00');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(fresh()).mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '45' } })).mockResolvedValue(new Response(null, { status: 503 }));
    const client = createAggregatorDevClient(fetcher, () => now);
    await client.fetch({ endpoint: 'wanted_items' }); now += 180_000;
    expect(await client.fetch({ endpoint: 'wanted_items' })).toMatchObject({ source: 'stale_fallback', stale: true, upstreamStatus: 429 });
    expect(client.status().backoffUntil).toBe(now + 45_000);
    await client.fetch({ endpoint: 'wanted_items', forceRefresh: true }); expect(fetcher).toHaveBeenCalledTimes(2);
    await expect(client.fetch({ endpoint: 'shop_hot' })).rejects.toThrow('backoff');
    now += 45_000; await client.fetch({ endpoint: 'wanted_items' }); expect(client.status().backoffUntil).toBe(now + 30_000);
    now += 30_000; await client.fetch({ endpoint: 'wanted_items' }); expect(client.status().backoffUntil).toBe(now + 60_000);
    now += 60_000; await client.fetch({ endpoint: 'wanted_items' }); expect(client.status().backoffUntil).toBe(now + 120_000);
  });
  it('handles offline errors without repeated upstream attempts and clears per endpoint', async () => {
    let now = Date.now(); const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(fresh()).mockRejectedValue(new TypeError('offline'));
    const client = createAggregatorDevClient(fetcher, () => now); await client.fetch({ endpoint: 'wanted_items' }); now += 180_000;
    expect((await client.fetch({ endpoint: 'wanted_items' })).source).toBe('stale_fallback');
    expect((await client.fetch({ endpoint: 'wanted_items' })).source).toBe('stale_fallback'); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(client.clear('shop_items').memoryEntries).toBe(1); expect(client.clear('wanted_items').memoryEntries).toBe(0);
  });
  it('bounds LRU to 120 and cannot resurrect cache cleared during a flight', async () => {
    const fetcher = vi.fn(async () => fresh()); const client = createAggregatorDevClient(fetcher);
    for (let page = 1; page <= 121; page++) await client.fetch({ endpoint: 'wanted_items', page });
    expect(client.status().memoryEntries).toBe(120); await client.fetch({ endpoint: 'wanted_items', page: 1 }); expect(fetcher).toHaveBeenCalledTimes(122);
    let resolve!: (r: Response) => void;
    const pending = createAggregatorDevClient(vi.fn(() => new Promise<Response>(r => { resolve = r; })));
    const flight = pending.fetch({ endpoint: 'shop_items' }); pending.clear(); resolve(fresh()); await flight;
    expect(pending.status().memoryEntries).toBe(0);
  });
  it('keeps an unrelated endpoint flight when clearing one endpoint', async () => {
    let resolve!: (r: Response) => void;
    const client = createAggregatorDevClient(vi.fn(() => new Promise<Response>(r => { resolve = r; })));
    const flight = client.fetch({ endpoint: 'wanted_items' }); client.clear('shop_items'); resolve(fresh()); await flight;
    expect(client.status().memoryEntries).toBe(1);
  });
});

describe('crop data helpers and production transport', () => {
  it('parses crops_data formats and merges by stable player identity', () => {
    expect(parseCropsData('辣椒:19, 小麦：12')).toEqual([{ crop: '辣椒', price: 19 }, { crop: '小麦', price: 12 }]);
    expect(parseCropsData('{"辣椒":19}')).toEqual([{ crop: '辣椒', price: 19 }]);
    const result = mergeVegetablePlayers([{ id: 1, author_uid: '1', crops_data: '辣椒:19' }, { id: 2, author_uid: '1', crops_data: '小麦:12' }, { id: 3, author_name: 'same' }, { id: 4, author_name: 'same' }]);
    expect(result).toHaveLength(3); expect(result[0].crops).toHaveLength(2);
  });
  it('uses IPC for desktop, API for WebUI, preserving the request DTO', async () => {
    const request = { endpoint: 'shop_items' as const }; bridge.isTauri.mockReturnValue(true); bridge.invoke.mockResolvedValue({ source: 'network_fresh' });
    await aggregatorFetch(request); await aggregatorCacheStatus(); await aggregatorClearCache('shop_items');
    expect(bridge.invoke).toHaveBeenCalledWith('aggregator_fetch', { request });
    expect(bridge.invoke).toHaveBeenCalledWith('aggregator_cache_status');
    expect(bridge.invoke).toHaveBeenCalledWith('aggregator_clear_cache', { endpoint: 'shop_items' });
    bridge.isTauri.mockReturnValue(false); bridge.apiPost.mockResolvedValue({ source: 'memory_cache' });
    await aggregatorFetch(request); expect(bridge.apiPost).toHaveBeenCalledWith('/aggregator/fetch', request);
  });
  it('does not bypass structured host failures through the dev proxy', async () => {
    bridge.apiPost.mockRejectedValue(new Error('API POST /aggregator/fetch failed (502): {"error":{"code":"UPSTREAM_UNAVAILABLE"}}'));
    await expect(aggregatorFetch({ endpoint: 'shop_items' })).rejects.toThrow('UPSTREAM_UNAVAILABLE');
  });
  it('falls back for a standalone Vite proxy connection failure, including status/clear', async () => {
    const fetcher = vi.fn(async () => fresh()); vi.stubGlobal('fetch', fetcher);
    bridge.apiPost.mockRejectedValue(new Error('API POST /aggregator/fetch failed (500): '));
    try {
      expect((await aggregatorFetch({ endpoint: 'shop_items' })).source).toBe('network_fresh');
      expect(fetcher.mock.calls[0][0]).toMatch(/^\/xbgd-dev-api\/shop\/shop\/items\?/);
      expect((await aggregatorCacheStatus()).memoryEntries).toBe(1);
      expect((await aggregatorClearCache()).memoryEntries).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });
});
