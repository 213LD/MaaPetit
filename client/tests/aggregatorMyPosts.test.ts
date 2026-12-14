import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAggregatorDevClient, getAggregatorOwnerTokens, MY_POSTS_TOKENS_PER_GROUP, normalizeAggregatorRequest, setAggregatorOwnerToken } from '../src/services/aggregatorService';
import { buildDelistRequest, buildMyPostsTokenGroups, collectOwnedTokens, forgetMyPost, getMyPostIconInput, loadMyPosts, parseMyPosts, type MyPost, type OwnedTokens } from '../src/components/aggregator/aggregatorMyPosts';
import { resolveAggregatorItemIcons } from '../src/components/aggregator/aggregatorIcons';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), apiGet: vi.fn(), apiPost: vi.fn(), isTauri: vi.fn(() => false) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@/utils/backendApi', () => ({ apiGet: bridge.apiGet, apiPost: bridge.apiPost }));
vi.mock('@/utils/paths', () => ({ isTauri: bridge.isTauri }));

const NOW = Date.parse('2026-12-14T15:00:00+08:00');
const owned = (patch: Partial<OwnedTokens> = {}): OwnedTokens => ({ shop: {}, vegetable_price: {}, featured_flower: {}, consignment: {}, wanted: {}, ...patch });

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); bridge.isTauri.mockReturnValue(false); });

describe('my posts token groups', () => {
  it('groups tokens the way the site expects and sends a batch token once', () => {
    const groups = buildMyPostsTokenGroups(owned({
      shop: { 'shop-1': 'batch-owner', 'shop-2': 'batch-owner' },
      vegetable_price: { 'ticket-1': 'ticket-owner' },
      featured_flower: { 'flower-1': 'flower-owner' },
      consignment: { 'cons-1': 'cons-owner' },
      wanted: { 'wanted-1': 'wanted-owner' },
    }));
    expect(groups).toEqual({ tickets: ['ticket-owner'], shop: ['batch-owner'], wanted: ['wanted-owner'], consignment: ['cons-owner'], featuredFlowers: ['flower-owner'] });
  });

  it('keeps the newest tokens when a channel has more than the request allows', () => {
    const wanted = Object.fromEntries(Array.from({ length: MY_POSTS_TOKENS_PER_GROUP + 5 }, (_, i) => [`wanted-${i}`, `owner-${i}`]));
    const groups = buildMyPostsTokenGroups(owned({ wanted }));
    expect(groups.wanted).toHaveLength(MY_POSTS_TOKENS_PER_GROUP);
    expect(groups.wanted[0]).toBe('owner-5');
    expect(groups.wanted.at(-1)).toBe(`owner-${MY_POSTS_TOKENS_PER_GROUP + 4}`);
  });

  it('reads shop tokens only from the current 06:00 window', () => {
    setAggregatorOwnerToken('shop_items', 'old-shop', 'old-owner', Date.parse('2026-12-14T05:00:00+08:00'));
    setAggregatorOwnerToken('consignment_items', 'cons-1', 'cons-owner', Date.parse('2026-12-13T10:00:00+08:00'));
    const tokens = collectOwnedTokens(NOW);
    expect(tokens.shop).toEqual({});
    expect(tokens.consignment).toEqual({ 'cons-1': 'cons-owner' });
  });
});

describe('my posts response', () => {
  const tokens = owned({
    shop: { 'shop-1': 'shop-owner' },
    vegetable_price: { 'ticket-1': 'ticket-owner' },
    consignment: { 'cons-1': 'cons-owner', 'cons-2': 'cons-owner' },
    wanted: { 'wanted-1': 'wanted-owner' },
  });

  it('maps site post types, attaches the local token and skips what it cannot place', () => {
    const posts = parseMyPosts({ items: [
      { id: 'shop-1', type: 'gelian_shop', item_name: '红色电话亭', item_count: 2, status: 'active', created_at: '2026-12-14 09:00:00', star_code: 'AB12CD34' },
      { id: 'ticket-1', type: 'vegetable_price', title: '小麦 24碎钱', status: 'approved', createdAt: '2026-12-14T12:30:00+08:00', starCode: 'AB12CD34' },
      { id: 'cons-1', type: 'unknown_kind', itemName: '木椅', itemCount: 1 },
      { id: 'friend-1', type: 'friend_request', title: 'not ours' },
      { id: '../escape', type: 'gelian_shop', title: 'bad id' },
      { id: 'shop-1', type: 'gelian_shop', title: 'duplicate' },
      'not an object',
    ] }, tokens);
    expect(posts.map(post => post.key)).toEqual(['shop:shop-1', 'vegetable_price:ticket-1', 'consignment:cons-1']);
    expect(posts[0]).toMatchObject({ name: '红色电话亭', count: 2, ownerToken: 'shop-owner', ended: false, starCode: 'AB12CD34', createdAt: '2026-12-14 09:00:00' });
    expect(posts[1]).toMatchObject({ name: '小麦 24碎钱', crops: ['小麦'], count: null, ownerToken: 'ticket-owner', ended: false });
    expect(resolveAggregatorItemIcons('vegetable_price', getMyPostIconInput(posts[1])).map(icon => icon.label)).toEqual(['小麦']);
    expect(posts[2]).toMatchObject({ channel: 'consignment', name: '木椅', ownerToken: 'cons-owner' });
  });

  it('extracts vegetable crops from crops_data, related_name, or title for icon lookup', () => {
    const posts = parseMyPosts({ items: [
      { id: 'v1', type: 'vegetable_price', title: '今日菜价', crops_data: '小麦:24, 番茄:48' },
      { id: 'v2', type: 'vegetable_price', title: '高价收', related_name: '草莓' },
      { id: 'v3', type: 'vegetable_price', title: '玉米 40碎钱' },
    ] }, tokens);
    expect(posts.map(post => post.crops)).toEqual([['小麦', '番茄'], ['草莓'], ['玉米']]);
    expect(resolveAggregatorItemIcons('vegetable_price', getMyPostIconInput(posts[0])).map(icon => icon.label)).toEqual(['小麦', '番茄']);
    expect(resolveAggregatorItemIcons('vegetable_price', getMyPostIconInput(posts[1])).map(icon => icon.label)).toEqual(['草莓']);
    expect(resolveAggregatorItemIcons('vegetable_price', getMyPostIconInput(posts[2])).map(icon => icon.label)).toEqual(['玉米']);
  });

  it('lists ongoing posts first, newest first, and marks ended or pending ones', () => {
    const posts = parseMyPosts({ items: [
      { id: 'cons-1', type: 'consignment', item_name: 'old', status: 'active', created_at: '2026-12-13 08:00:00' },
      { id: 'cons-2', type: 'consignment', item_name: 'sold', status: 'sold_out', created_at: '2026-12-14 10:00:00' },
      { id: 'cons-3', type: 'consignment', item_name: 'new', status: 'pending', created_at: '2026-12-14 09:00:00' },
    ] }, tokens);
    expect(posts.map(post => post.name)).toEqual(['new', 'old', 'sold']);
    expect(posts[0]).toMatchObject({ pending: true, ended: false, ownerToken: null });
    expect(posts[2]).toMatchObject({ ended: true, status: 'sold_out' });
  });

  it('accepts missing or malformed data as an empty list', () => {
    expect(parseMyPosts(undefined, tokens)).toEqual([]);
    expect(parseMyPosts({ items: 'nope' }, tokens)).toEqual([]);
  });
});

describe('taking a post down', () => {
  const post = (patch: Partial<MyPost>): MyPost => ({ key: 'x', channel: 'shop', id: 'item_1', name: 'x', count: null, status: 'active', ended: false, pending: false, createdAt: '', starCode: '', ownerToken: 'owner', ...patch });

  it('uses the same action as the feed for each channel', () => {
    expect(buildDelistRequest(post({ channel: 'shop' }))).toEqual({ action: 'close_shop_item', id: 'item_1', data: { ownerToken: 'owner' } });
    expect(buildDelistRequest(post({ channel: 'vegetable_price' }))?.action).toBe('delete_vegetable_price');
    expect(buildDelistRequest(post({ channel: 'consignment' }))?.action).toBe('delete_consignment_item');
    expect(buildDelistRequest(post({ channel: 'wanted' }))?.action).toBe('close_wanted_item');
  });

  it('offers nothing without a token, for ended posts or for featured flowers', () => {
    expect(buildDelistRequest(post({ ownerToken: null }))).toBeNull();
    expect(buildDelistRequest(post({ ended: true }))).toBeNull();
    expect(buildDelistRequest(post({ channel: 'featured_flower' }))).toBeNull();
  });

  it('forgets the token once the post is gone', () => {
    setAggregatorOwnerToken('wanted_items', 'item_1', 'owner', NOW);
    forgetMyPost(post({ channel: 'wanted' }), NOW);
    expect(getAggregatorOwnerTokens('wanted_items', NOW)).toEqual({});
  });
});

describe('my_posts request', () => {
  it('is uncached and validates tokens like the backend', () => {
    const n = normalizeAggregatorRequest({ endpoint: 'my_posts', ownerTokens: { shop: [' a ', 'a', ''], wanted: ['b'] } });
    expect(n).toMatchObject({ path: '/my-posts', key: 'my_posts', ttl: 0, query: {} });
    expect('body' in n && n.body).toEqual({ tokens: { tickets: [], shop: ['a'], wanted: ['b'], consignment: [], featuredFlowers: [] } });
    expect(() => normalizeAggregatorRequest({ endpoint: 'my_posts', ownerTokens: { evil: ['x'] } as never })).toThrow();
    expect(() => normalizeAggregatorRequest({ endpoint: 'my_posts', ownerTokens: { shop: ['x'.repeat(513)] } })).toThrow();
    expect(() => normalizeAggregatorRequest({ endpoint: 'my_posts', ownerTokens: { shop: Array.from({ length: MY_POSTS_TOKENS_PER_GROUP + 1 }, (_, i) => `t${i}`) } })).toThrow();
  });

  it('dev client posts the token groups every time and strips tokens from the answer', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { items: [{ id: 'shop-1', ownerToken: 'secret', title: 'x' }], matchedByStarCode: false } })));
    const client = createAggregatorDevClient(fetcher, () => NOW);
    const request = { endpoint: 'my_posts' as const, ownerTokens: { shop: ['shop-owner'] } };
    const first = await client.fetch<{ items: Record<string, unknown>[] }>(request);
    await client.fetch(request);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/xbgd-dev-api/my-posts');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ tokens: { tickets: [], shop: ['shop-owner'], wanted: [], consignment: [], featuredFlowers: [] } });
    expect(first.data.items).toEqual([{ id: 'shop-1', title: 'x' }]);
    expect(client.status().memoryEntries).toBe(0);
  });

  it('dev client sends nothing when the device holds no tokens', async () => {
    const fetcher = vi.fn();
    const client = createAggregatorDevClient(fetcher, () => NOW);
    expect((await client.fetch({ endpoint: 'my_posts', ownerTokens: {} })).data).toEqual({ items: [] });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('loads through the backend route with the stored tokens', async () => {
    setAggregatorOwnerToken('consignment_items', 'cons-1', 'cons-owner', NOW);
    bridge.apiPost.mockResolvedValue({ endpoint: 'my_posts', data: { items: [{ id: 'cons-1', type: 'consignment', item_name: '木椅', status: 'active' }] } });
    const posts = await loadMyPosts(NOW);
    expect(bridge.apiPost).toHaveBeenCalledWith('/aggregator/fetch', { endpoint: 'my_posts', ownerTokens: { tickets: [], shop: [], wanted: [], consignment: ['cons-owner'], featuredFlowers: [] } });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ channel: 'consignment', name: '木椅', ownerToken: 'cons-owner' });
  });
});
