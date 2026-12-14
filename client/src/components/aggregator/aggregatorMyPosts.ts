import { aggregatorFetch, getAggregatorOwnerTokens, MY_POSTS_TOKENS_PER_GROUP, parseCropsData, setAggregatorOwnerToken } from '@/services/aggregatorService';
import type { AggregatorAction, AggregatorChannel, AggregatorMutateRequest, AggregatorOwnerTokens, MyPostsData } from '@/types/aggregator';
import type { AggregatorIconInput } from './aggregatorIcons';
import { AGGREGATOR_CHANNELS, CHANNEL_OWNER_ENDPOINT } from './aggregatorUtils';

/** Owner tokens this device holds, per channel: post id → token. */
export type OwnedTokens = Record<AggregatorChannel, Record<string, string>>;

export interface MyPost {
  key: string;
  channel: AggregatorChannel;
  id: string;
  name: string;
  crops?: string[];
  count: number | null;
  status: string;
  ended: boolean;
  pending: boolean;
  createdAt: string;
  starCode: string;
  ownerToken: string | null;
}

/** Token groups of the site's /api/my-posts request. */
export const CHANNEL_TOKEN_GROUP: Readonly<Record<AggregatorChannel, keyof AggregatorOwnerTokens>> = {
  shop: 'shop',
  vegetable_price: 'tickets',
  featured_flower: 'featuredFlowers',
  consignment: 'consignment',
  wanted: 'wanted',
};

/** The site has no way to take a featured flower down, so it has no action here. */
export const MY_POST_DELIST_ACTIONS: Readonly<Record<AggregatorChannel, AggregatorAction | null>> = {
  shop: 'close_shop_item',
  vegetable_price: 'delete_vegetable_price',
  featured_flower: null,
  consignment: 'delete_consignment_item',
  wanted: 'close_wanted_item',
};

// The site names post types its own way; both spellings are accepted.
const TYPE_CHANNELS: Readonly<Record<string, AggregatorChannel>> = {
  gelian_shop: 'shop',
  shop: 'shop',
  vegetable_price: 'vegetable_price',
  featured_flower: 'featured_flower',
  featured_flowers: 'featured_flower',
  flower: 'featured_flower',
  consignment: 'consignment',
  wanted: 'wanted',
};
const ENDED_STATUSES = new Set(['closed', 'fulfilled', 'sold_out', 'sold', 'completed', 'rejected', 'deleted', 'expired']);
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const has = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);
const text = (value: unknown) => typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';

export function collectOwnedTokens(now = Date.now()): OwnedTokens {
  return Object.fromEntries(
    AGGREGATOR_CHANNELS.map(channel => [channel, getAggregatorOwnerTokens(CHANNEL_OWNER_ENDPOINT[channel], now)]),
  ) as OwnedTokens;
}

/** Batch publishes share one token, so groups are de-duplicated; the newest tokens win past the bound. */
export function buildMyPostsTokenGroups(owned: OwnedTokens): Required<AggregatorOwnerTokens> {
  const groups: Required<AggregatorOwnerTokens> = { tickets: [], shop: [], wanted: [], consignment: [], featuredFlowers: [] };
  for (const channel of AGGREGATOR_CHANNELS) {
    const group = groups[CHANNEL_TOKEN_GROUP[channel]];
    for (const token of Object.values(owned[channel] ?? {})) if (!group.includes(token)) group.push(token);
  }
  for (const key of Object.keys(groups) as (keyof AggregatorOwnerTokens)[]) groups[key] = groups[key].slice(-MY_POSTS_TOKENS_PER_GROUP);
  return groups;
}

function resolveChannel(type: string, id: string, owned: OwnedTokens): AggregatorChannel | null {
  if (has(TYPE_CHANNELS, type)) return TYPE_CHANNELS[type];
  const matches = AGGREGATOR_CHANNELS.filter(channel => has(owned[channel] ?? {}, id));
  return matches.length === 1 ? matches[0] : null;
}

function timeValue(value: string): number {
  if (!value) return 0;
  const normalized = value.replace(' ', 'T');
  const ms = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : `${normalized}+08:00`);
  return Number.isFinite(ms) ? ms : 0;
}

function extractVegetableCrops(item: Record<string, unknown>, name: string): string[] {
  const fromData = parseCropsData(item.crops_data ?? item.cropsData).map(entry => entry.crop.trim()).filter(Boolean);
  if (fromData.length) return [...new Set(fromData)];
  const additional = item.additional_data ?? item.additionalData;
  const additionalCrop = additional && typeof additional === 'object' && !Array.isArray(additional)
    ? text((additional as Record<string, unknown>).cropName) || text((additional as Record<string, unknown>).crop_name)
    : '';
  const direct = text(item.related_name) || text(item.relatedName) || text(item.crop_name) || text(item.cropName) || additionalCrop;
  if (direct) return [direct];
  const fromName = parseCropsData(name).map(entry => entry.crop.trim()).filter(Boolean);
  if (fromName.length) return [...new Set(fromName)];
  const stripped = name.replace(/\s+\d+(?:\.\d+)?\s*(?:碎钱|元|币)?$/, '').trim();
  return stripped ? [...new Set(stripped.split(/[/,，、]+/).map(part => part.trim()).filter(Boolean))] : [];
}

/** Keep only posts of the five channels; ongoing posts first, newest first. */
export function parseMyPosts(data: unknown, owned: OwnedTokens): MyPost[] {
  const items = data && typeof data === 'object' && Array.isArray((data as MyPostsData).items) ? (data as MyPostsData).items : [];
  const seen = new Set<string>();
  const posts: MyPost[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const id = text(item.id);
    if (!SAFE_ID_RE.test(id)) continue;
    const channel = resolveChannel(text(item.type).toLowerCase(), id, owned);
    if (!channel) continue;
    const key = `${channel}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const name = text(item.item_name) || text(item.itemName) || text(item.title) || text(item.flower);
    const status = text(item.status).toLowerCase() || 'active';
    const count = Number(item.item_count ?? item.itemCount);
    const tokens = owned[channel] ?? {};
    posts.push({
      key,
      channel,
      id,
      name,
      ...(channel === 'vegetable_price' ? { crops: extractVegetableCrops(item, name) } : {}),
      count: Number.isSafeInteger(count) && count > 0 ? count : null,
      status,
      ended: ENDED_STATUSES.has(status),
      pending: status === 'pending',
      createdAt: text(item.published_at) || text(item.publishedAt) || text(item.created_at) || text(item.createdAt),
      starCode: text(item.star_code) || text(item.starCode),
      ownerToken: has(tokens, id) ? tokens[id] : null,
    });
  }
  const order = (channel: AggregatorChannel) => AGGREGATOR_CHANNELS.indexOf(channel);
  return posts.sort((a, b) => order(a.channel) - order(b.channel) || Number(a.ended) - Number(b.ended) || timeValue(b.createdAt) - timeValue(a.createdAt));
}

export function getMyPostIconInput(post: MyPost): AggregatorIconInput {
  if (post.channel === 'featured_flower') return { flower: post.name };
  if (post.channel === 'vegetable_price') return { crops: (post.crops ?? []).map(crop => ({ crop })) };
  return { item_name: post.name };
}

/** Asks the site which of this device's posts still exist. No request is sent without tokens. */
export async function loadMyPosts(now = Date.now()): Promise<MyPost[]> {
  const owned = collectOwnedTokens(now);
  const response = await aggregatorFetch<MyPostsData>({ endpoint: 'my_posts', ownerTokens: buildMyPostsTokenGroups(owned) });
  return parseMyPosts(response.data, owned);
}

export function buildDelistRequest(post: MyPost): AggregatorMutateRequest | null {
  const action = MY_POST_DELIST_ACTIONS[post.channel];
  if (!action || !post.ownerToken || post.ended) return null;
  return { action, id: post.id, data: { ownerToken: post.ownerToken } };
}

/** After a successful take-down the token has no further use on this device. */
export function forgetMyPost(post: MyPost, now = Date.now()): void {
  setAggregatorOwnerToken(CHANNEL_OWNER_ENDPOINT[post.channel], post.id, null, now);
}
