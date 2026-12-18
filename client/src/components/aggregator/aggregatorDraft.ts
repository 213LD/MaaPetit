import type { AggregatorChannel, AggregatorIdentity } from '@/market/contract';
import { normalizeStarCode } from '@/services/aggregatorService';
import { DEFAULT_VEGETABLE_CROPS, FEATURED_FLOWER_TYPES, type VegetableRowInput } from './aggregatorUtils';

export const PUBLISH_DRAFT_STORAGE_KEY = 'maapetit.aggregator.publishDrafts.v1';

export type PublishDraft =
  | { channel: 'shop'; names: string; identity?: AggregatorIdentity }
  | { channel: 'vegetable_price'; vegetables: VegetableRowInput[] }
  | { channel: 'featured_flower'; flowers: { flower: string; starCode: string }[] }
  | { channel: 'consignment'; consignments: { itemName: string; itemCount: string }[]; identity?: AggregatorIdentity }
  | { channel: 'wanted'; itemName: string; itemCount: string; post: string; identity?: AggregatorIdentity };

const CHANNELS: readonly AggregatorChannel[] = ['shop', 'vegetable_price', 'featured_flower', 'consignment', 'wanted'];
const ownObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const forbiddenKey = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(forbiddenKey);
  if (!ownObject(value)) return false;
  return Object.entries(value).some(([key, child]) => ['__proto__', 'constructor', 'prototype'].includes(key) || forbiddenKey(child));
};
const clipped = (value: unknown, max: number): string => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : '';
const identityOf = (value: unknown): AggregatorIdentity | null => {
  if (!ownObject(value)) return null;
  return { starCode: normalizeStarCode(clipped(value.starCode, 64)), authorName: clipped(value.authorName, 30), authorUid: clipped(value.authorUid ?? value.gameUid, 9) };
};
const sameIdentity = (a: AggregatorIdentity, b: AggregatorIdentity) =>
  a.starCode === b.starCode && a.authorName === b.authorName && a.authorUid === b.authorUid;
const defaultVegetable = (identity: AggregatorIdentity): VegetableRowInput => ({
  starCode: identity.starCode, authorName: identity.authorName, gameUid: identity.authorUid,
  cropName: '小麦', price: '', note: '',
});
const crop = (value: unknown): string => typeof value === 'string' && DEFAULT_VEGETABLE_CROPS.includes(value) ? value : '小麦';
const flower = (value: unknown): string => typeof value === 'string' && (FEATURED_FLOWER_TYPES as readonly string[]).includes(value) ? value : FEATURED_FLOWER_TYPES[0];
const nonEmpty = (draft: PublishDraft): boolean => hasUnsavedPublishDraft(draft.channel, draft as unknown as Record<string, unknown>, { starCode: '', authorName: '', authorUid: '' });

function sanitizeDraft(channel: AggregatorChannel, value: unknown): PublishDraft | null {
  if (!ownObject(value) || forbiddenKey(value)) return null;
  const fresh = identityOf(value.identity);
  switch (channel) {
    case 'shop': {
      const draft: PublishDraft = { channel, names: clipped(value.names, 4000), ...(fresh ? { identity: fresh } : {}) };
      return draft.names.trim() || fresh ? draft : null;
    }
    case 'vegetable_price': {
      const rows = Array.isArray(value.vegetables) ? value.vegetables.slice(0, 50).flatMap(row => {
        if (!ownObject(row) || forbiddenKey(row)) return [];
        if (!identityOf(row)) return [];
        return [{
          starCode: normalizeStarCode(clipped(row.starCode, 64)),
          authorName: clipped(row.authorName, 30),
          gameUid: clipped(row.gameUid ?? row.authorUid, 9),
          cropName: crop(row.cropName),
          price: clipped(row.price, 32),
          note: clipped(row.note, 500),
        }];
      }) : [];
      const draft: PublishDraft = { channel, vegetables: rows.length ? rows : [defaultVegetable({ starCode: '', authorName: '', authorUid: '' })] };
      return nonEmpty(draft) ? draft : null;
    }
    case 'featured_flower': {
      const rows = Array.isArray(value.flowers) ? value.flowers.slice(0, 50).flatMap(row => ownObject(row) && !forbiddenKey(row)
        ? [{ flower: flower(row.flower), starCode: normalizeStarCode(clipped(row.starCode, 64)) }] : []) : [];
      const draft: PublishDraft = { channel, flowers: rows.length ? rows : [{ flower: FEATURED_FLOWER_TYPES[0], starCode: '' }] };
      return nonEmpty(draft) ? draft : null;
    }
    case 'consignment': {
      const rows = Array.isArray(value.consignments) ? value.consignments.slice(0, 50).flatMap(row => ownObject(row) && !forbiddenKey(row)
        ? [{ itemName: clipped(row.itemName, 100), itemCount: typeof row.itemCount === 'string' ? clipped(row.itemCount, 16) : '1' }] : []) : [];
      const draft: PublishDraft = { channel, consignments: rows.length ? rows : [{ itemName: '', itemCount: '1' }], ...(fresh ? { identity: fresh } : {}) };
      return draft.consignments.length > 1 || draft.consignments.some(row => row.itemName.trim() || row.itemCount.trim() !== '1') || fresh ? draft : null;
    }
    case 'wanted': {
      const draft: PublishDraft = { channel, itemName: clipped(value.itemName, 100), itemCount: typeof value.itemCount === 'string' ? clipped(value.itemCount, 16) : '1', post: clipped(value.post, 2048), ...(fresh ? { identity: fresh } : {}) };
      return draft.itemName.trim() || draft.post.trim() || draft.itemCount.trim() !== '1' || fresh ? draft : null;
    }
  }
}

function readStore(): Partial<Record<AggregatorChannel, PublishDraft>> {
  try {
    const raw = globalThis.localStorage?.getItem(PUBLISH_DRAFT_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!ownObject(parsed) || forbiddenKey(parsed)) return {};
    const result: Partial<Record<AggregatorChannel, PublishDraft>> = {};
    for (const channel of CHANNELS) {
      const draft = sanitizeDraft(channel, parsed[channel]);
      if (draft) result[channel] = draft;
    }
    return result;
  } catch { return {}; }
}

export function loadPublishDraft(channel: AggregatorChannel): PublishDraft | null {
  const draft = readStore()[channel];
  return draft ? structuredClone(draft) : null;
}

/** A content-only draft must use the current saved identity on every open. */
export function resolvePublishDraftIdentity(draft: PublishDraft | null, savedIdentity: AggregatorIdentity): AggregatorIdentity {
  return draft && 'identity' in draft && draft.identity ? { ...draft.identity } : { ...savedIdentity };
}

/** Count successful vegetable rows once; only unsent rows remain editable/retryable. */
export function retainUnsentVegetableRows(rows: readonly VegetableRowInput[], completed: number): VegetableRowInput[] {
  return rows.slice(Math.max(0, Math.min(rows.length, Math.trunc(completed))));
}

export function savePublishDraft(channel: AggregatorChannel, value: unknown): void {
  try {
    const store = readStore();
    const draft = sanitizeDraft(channel, value);
    if (draft) store[channel] = draft;
    else delete store[channel];
    if (Object.keys(store).length) globalThis.localStorage?.setItem(PUBLISH_DRAFT_STORAGE_KEY, JSON.stringify(store));
    else globalThis.localStorage?.removeItem(PUBLISH_DRAFT_STORAGE_KEY);
  } catch { /* storage can be disabled, full or unavailable */ }
}

export function clearPublishDraft(channel: AggregatorChannel): void {
  try {
    const store = readStore();
    delete store[channel];
    if (Object.keys(store).length) globalThis.localStorage?.setItem(PUBLISH_DRAFT_STORAGE_KEY, JSON.stringify(store));
    else globalThis.localStorage?.removeItem(PUBLISH_DRAFT_STORAGE_KEY);
  } catch { /* storage can be disabled, full or unavailable */ }
}

function resolvedIdentity(form: Record<string, unknown>, savedIdentity: AggregatorIdentity): AggregatorIdentity {
  return identityOf(form.identity) ?? savedIdentity;
}

export function buildPublishDraftIfDirty(channel: AggregatorChannel, form: unknown, savedIdentity: AggregatorIdentity): PublishDraft | null {
  if (!ownObject(form)) return null;
  const identity = resolvedIdentity(form, savedIdentity), identityChanged = !sameIdentity(identity, savedIdentity);
  switch (channel) {
    case 'shop': {
      const names = clipped(form.names, 4000);
      return names.trim() || identityChanged ? { channel, names, ...(identityChanged ? { identity } : {}) } : null;
    }
    case 'vegetable_price': {
      const vegetables = (Array.isArray(form.vegetables) ? form.vegetables : []).slice(0, 50).filter(ownObject).map(row => {
        return {
          starCode: normalizeStarCode(clipped(row.starCode, 64)),
          authorName: clipped(row.authorName, 30),
          gameUid: clipped(row.gameUid ?? row.authorUid, 9),
          cropName: crop(row.cropName),
          price: clipped(row.price, 32),
          note: clipped(row.note, 500),
        };
      });
      const changed = vegetables.some(row => row.starCode !== savedIdentity.starCode
        || row.authorName !== savedIdentity.authorName
        || row.gameUid !== savedIdentity.authorUid
        || row.cropName !== '小麦' || !!row.price.trim() || !!row.note.trim());
      return vegetables.length > 1 || changed ? { channel, vegetables: vegetables.length ? vegetables : [defaultVegetable(savedIdentity)] } : null;
    }
    case 'featured_flower': {
      const flowers = (Array.isArray(form.flowers) ? form.flowers : []).slice(0, 50).filter(ownObject)
        .map(row => ({ flower: flower(row.flower), starCode: normalizeStarCode(clipped(row.starCode, 64)) }));
      const baseline = flowers.length === 1 && flowers[0].flower === FEATURED_FLOWER_TYPES[0] && flowers[0].starCode === savedIdentity.starCode;
      return flowers.length > 1 || !baseline ? { channel, flowers: flowers.length ? flowers : [{ flower: FEATURED_FLOWER_TYPES[0], starCode: savedIdentity.starCode }] } : null;
    }
    case 'consignment': {
      const consignments = (Array.isArray(form.consignments) ? form.consignments : []).slice(0, 50).filter(ownObject)
        .map(row => ({ itemName: clipped(row.itemName, 100), itemCount: typeof row.itemCount === 'string' ? clipped(row.itemCount, 16) : '1' }));
      const content = consignments.length > 1 || consignments.some(row => !!row.itemName.trim() || row.itemCount.trim() !== '1');
      return content || identityChanged ? { channel, consignments: consignments.length ? consignments : [{ itemName: '', itemCount: '1' }], ...(identityChanged ? { identity } : {}) } : null;
    }
    case 'wanted': {
      const itemName = clipped(form.itemName, 100), itemCount = typeof form.itemCount === 'string' ? clipped(form.itemCount, 16) : '1', post = clipped(form.post, 2048);
      return itemName.trim() || post.trim() || itemCount.trim() !== '1' || identityChanged
        ? { channel, itemName, itemCount, post, ...(identityChanged ? { identity } : {}) } : null;
    }
  }
}

export function hasUnsavedPublishDraft(channel: AggregatorChannel, form: unknown, savedIdentity: AggregatorIdentity): boolean {
  return buildPublishDraftIfDirty(channel, form, savedIdentity) !== null;
}
