import { afterEach, describe, expect, it, vi } from 'vitest';
const dialogHook = vi.hoisted(() => ({ refs: [] as Array<{ current: unknown }>, index: 0 }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'test-dialog-id',
    useRef: (initial: unknown) => {
      const idx = dialogHook.index++;
      if (!dialogHook.refs[idx]) dialogHook.refs[idx] = { current: initial };
      return dialogHook.refs[idx];
    },
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/Modal', () => ({ ModalPortal: ({ children }: { children: unknown }) => children, useModalFocusTrap: vi.fn() }));
import type { AggregatorChannel, AggregatorIdentity } from '../src/market/contract';
import {
  PUBLISH_DRAFT_STORAGE_KEY, buildPublishDraftIfDirty, clearPublishDraft, hasUnsavedPublishDraft,
  loadPublishDraft, resolvePublishDraftIdentity, retainUnsentVegetableRows, savePublishDraft,
} from '../src/components/aggregator/aggregatorDraft';
import { FEATURED_FLOWER_TYPES } from '../src/components/aggregator/aggregatorUtils';
import cn from '../src/i18n/locales/zh-CN';
import tw from '../src/i18n/locales/zh-TW';
import en from '../src/i18n/locales/en-US';
import ja from '../src/i18n/locales/ja-JP';
import ko from '../src/i18n/locales/ko-KR';
import { AggregatorDialog } from '../src/components/aggregator/AggregatorDialog';

const saved: AggregatorIdentity = { starCode: 'AB12CD34', authorName: 'Saved', authorUid: '123456789' };
let storage: Map<string, string>;
function useStorage() {
  storage = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
}
afterEach(() => vi.unstubAllGlobals());

describe('R96 backdrop mouse gesture', () => {
  const mouse = (target: object, currentTarget: object) => ({ target, currentTarget }) as never;
  const backdropOf = (closeOnBackdrop: boolean, callbacks: { onClose: () => void; onBackdropBlocked?: () => void; busy?: boolean }) => {
    dialogHook.refs = [];
    dialogHook.index = 0;
    const dialogEl = AggregatorDialog({ title: 'Publish', closeOnBackdrop, children: null, ...callbacks }) as {
      type: (props: Record<string, unknown>) => { props: { children: { props: Record<string, (e: unknown) => void> } } };
      props: Record<string, unknown>;
    };
    const rendered = typeof dialogEl.type === 'function' ? dialogEl.type(dialogEl.props) : dialogEl;
    return (rendered as { props: { children: { props: Record<string, (e: unknown) => void> } } }).props.children.props;
  };
  it('closes for direct down and click on an untouched backdrop', () => {
    const onClose = vi.fn(), backdrop = backdropOf(true, { onClose });
    backdrop.onMouseDown(mouse(backdrop, backdrop)); backdrop.onClick(mouse(backdrop, backdrop));
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('ignores a selection that starts in the editor and releases on the backdrop', () => {
    const onClose = vi.fn(), onBackdropBlocked = vi.fn(), backdrop = backdropOf(false, { onClose, onBackdropBlocked });
    backdrop.onMouseDown(mouse({}, backdrop)); backdrop.onClick(mouse(backdrop, backdrop));
    expect(onClose).not.toHaveBeenCalled(); expect(onBackdropBlocked).not.toHaveBeenCalled();
  });
  it('blocks direct clicks for a dirty form and ignores clicks while busy', () => {
    const onClose = vi.fn(), onBackdropBlocked = vi.fn(), backdrop = backdropOf(false, { onClose, onBackdropBlocked });
    backdrop.onMouseDown(mouse(backdrop, backdrop)); backdrop.onClick(mouse(backdrop, backdrop));
    expect(onBackdropBlocked).toHaveBeenCalledOnce(); expect(onClose).not.toHaveBeenCalled();
    const busyBackdrop = backdropOf(false, { onClose, onBackdropBlocked, busy: true });
    busyBackdrop.onMouseDown(mouse(busyBackdrop, busyBackdrop)); busyBackdrop.onClick(mouse(busyBackdrop, busyBackdrop));
    expect(onBackdropBlocked).toHaveBeenCalledOnce();
  });
});

describe('R96 dirty detection', () => {
  const defaults: Record<AggregatorChannel, unknown> = {
    shop: { names: '', identity: saved },
    vegetable_price: { vegetables: [{ starCode: saved.starCode, authorName: saved.authorName, gameUid: saved.authorUid, cropName: '小麦', price: '', note: '' }] },
    featured_flower: { flowers: [{ flower: FEATURED_FLOWER_TYPES[0], starCode: saved.starCode }] },
    consignment: { consignments: [{ itemName: '', itemCount: '1' }], identity: saved },
    wanted: { itemName: '', itemCount: '1', post: '', identity: saved },
  };
  it('does not treat a nonempty saved identity as an untouched draft in all five channels', () => {
    for (const channel of Object.keys(defaults) as AggregatorChannel[]) {
      expect(hasUnsavedPublishDraft(channel, defaults[channel], saved), channel).toBe(false);
      expect(buildPublishDraftIfDirty(channel, defaults[channel], saved), channel).toBeNull();
    }
  });
  it('detects content, additional rows and explicit identity changes in all five channels', () => {
    const dirty: Record<AggregatorChannel, unknown> = {
      shop: { names: 'pear', identity: saved },
      vegetable_price: { vegetables: [{ starCode: saved.starCode, authorName: saved.authorName, gameUid: saved.authorUid, cropName: '小麦', price: '6', note: '' }] },
      featured_flower: { flowers: [{ flower: FEATURED_FLOWER_TYPES[1], starCode: saved.starCode }] },
      consignment: { consignments: [{ itemName: 'wood', itemCount: '1' }], identity: saved },
      wanted: { itemName: '', itemCount: '2', post: '', identity: saved },
    };
    for (const channel of Object.keys(dirty) as AggregatorChannel[]) expect(hasUnsavedPublishDraft(channel, dirty[channel], saved), channel).toBe(true);
    expect(hasUnsavedPublishDraft('shop', { names: '', identity: { ...saved, authorName: 'Changed' } }, saved)).toBe(true);
    const defaultRow = { starCode: saved.starCode, authorName: saved.authorName, gameUid: saved.authorUid, cropName: '小麦', price: '', note: '' };
    expect(hasUnsavedPublishDraft('vegetable_price', { vegetables: [defaultRow, { starCode: 'CD34EF56', authorName: 'Friend', gameUid: '', cropName: '辣椒', price: '', note: '' }] }, saved)).toBe(true);
  });
});

describe('R96 storage and recovery', () => {
  it('keeps the five channel drafts independent while clearing only the selected channel', () => {
    useStorage();
    const data: Record<AggregatorChannel, unknown> = {
      shop: { names: 'pear' }, vegetable_price: { vegetables: [{ ...saved, gameUid: saved.authorUid, cropName: '小麦', price: '6', note: '' }] },
      featured_flower: { flowers: [{ flower: '雏菊', starCode: saved.starCode }, { flower: '月季', starCode: 'CD34EF56' }] },
      consignment: { consignments: [{ itemName: 'wood', itemCount: '2' }] }, wanted: { itemName: 'stone', itemCount: '1', post: '' },
    };
    for (const channel of Object.keys(data) as AggregatorChannel[]) savePublishDraft(channel, data[channel]);
    for (const channel of Object.keys(data) as AggregatorChannel[]) expect(loadPublishDraft(channel)?.channel).toBe(channel);
    clearPublishDraft('shop'); expect(loadPublishDraft('shop')).toBeNull(); expect(loadPublishDraft('wanted')).not.toBeNull();
  });
  it('uses the latest saved identity for a content-only restored draft', () => {
    useStorage();
    const draft = buildPublishDraftIfDirty('shop', { names: 'pear\napple', identity: saved }, saved)!;
    expect('identity' in draft && draft.identity).toBeFalsy();
    savePublishDraft('shop', draft);
    const later = { starCode: 'CD34EF56', authorName: 'Latest', authorUid: '987654321' };
    expect(resolvePublishDraftIdentity(loadPublishDraft('shop'), later)).toEqual(later);
    savePublishDraft('shop', { names: 'pear', identity: { ...saved, authorName: 'Edited' } });
    expect(resolvePublishDraftIdentity(loadPublishDraft('shop'), later).authorName).toBe('Edited');
  });
  it('preserves an intentionally cleared identity draft even when every identity field is empty', () => {
    useStorage();
    const cleared = { starCode: '', authorName: '', authorUid: '' };
    expect(hasUnsavedPublishDraft('shop', { names: '', identity: cleared }, saved)).toBe(true);
    savePublishDraft('shop', buildPublishDraftIfDirty('shop', { names: '', identity: cleared }, saved));
    expect(loadPublishDraft('shop')).toMatchObject({ channel: 'shop', names: '', identity: cleared });
    expect(resolvePublishDraftIdentity(loadPublishDraft('shop'), saved)).toEqual(cleared);
    const goods = { consignments: [{ itemName: '', itemCount: '1' }], identity: cleared };
    expect(hasUnsavedPublishDraft('consignment', goods, saved)).toBe(true);
    savePublishDraft('consignment', buildPublishDraftIfDirty('consignment', goods, saved));
    expect(loadPublishDraft('consignment')).toMatchObject({ identity: cleared });
  });
  it('clears storage when empty and safely ignores corrupt, prototype and throwing storage', () => {
    useStorage(); storage.set(PUBLISH_DRAFT_STORAGE_KEY, '{broken'); expect(loadPublishDraft('shop')).toBeNull();
    storage.set(PUBLISH_DRAFT_STORAGE_KEY, '{"__proto__":{"polluted":true},"shop":{"names":"pear"}}');
    expect(loadPublishDraft('shop')).toBeNull(); expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    savePublishDraft('shop', { names: 'pear' }); clearPublishDraft('shop'); expect(storage.has(PUBLISH_DRAFT_STORAGE_KEY)).toBe(false);
    vi.stubGlobal('localStorage', { getItem: () => { throw Error('denied'); }, setItem: () => { throw Error('full'); }, removeItem: () => { throw Error('denied'); } });
    expect(() => loadPublishDraft('wanted')).not.toThrow(); expect(() => savePublishDraft('shop', { names: 'pear' })).not.toThrow(); expect(() => clearPublishDraft('shop')).not.toThrow();
  });
  it('sanitizes length, row count, crop and flower enumerations and counts', () => {
    useStorage();
    savePublishDraft('shop', { names: 'x'.repeat(5000), identity: { starCode: 'ab-12cd34', authorName: 'n'.repeat(40), authorUid: '123456789012' } });
    expect(loadPublishDraft('shop')).toMatchObject({ names: 'x'.repeat(4000), identity: { starCode: 'AB12CD34', authorName: 'n'.repeat(30), authorUid: '123456789' } });
    savePublishDraft('vegetable_price', { vegetables: Array.from({ length: 55 }, (_, i) => ({ ...saved, gameUid: saved.authorUid, cropName: i ? '小麦' : '__proto__', price: '6'.repeat(50), note: 'n'.repeat(600) })) });
    const vegetables = loadPublishDraft('vegetable_price');
    expect(vegetables?.channel === 'vegetable_price' && vegetables.vegetables).toHaveLength(50);
    if (vegetables?.channel === 'vegetable_price') expect(vegetables.vegetables[0]).toMatchObject({ cropName: '小麦', price: '6'.repeat(32), note: 'n'.repeat(500) });
    savePublishDraft('featured_flower', { flowers: [{ flower: 'invalid', starCode: saved.starCode }] });
    expect(loadPublishDraft('featured_flower')).toMatchObject({ flowers: [{ flower: FEATURED_FLOWER_TYPES[0], starCode: saved.starCode }] });
    savePublishDraft('consignment', { consignments: [{ itemName: 'x'.repeat(120), itemCount: '2'.repeat(20) }] });
    expect(loadPublishDraft('consignment')).toMatchObject({ consignments: [{ itemName: 'x'.repeat(100), itemCount: '2'.repeat(16) }] });
    savePublishDraft('wanted', { itemName: 'x'.repeat(120), itemCount: '', post: 'p'.repeat(2100), identity: saved });
    expect(loadPublishDraft('wanted')).toMatchObject({ itemName: 'x'.repeat(100), itemCount: '', post: 'p'.repeat(2048) });
  });
  it('retains the unsent vegetable rows after partial completion', () => {
    const rows = [6, 12, 18].map((price, i) => ({ starCode: saved.starCode, authorName: saved.authorName, gameUid: saved.authorUid, cropName: '小麦', price: String(price), note: String(i) }));
    const remaining = retainUnsentVegetableRows(rows, 1);
    expect(remaining).toEqual(rows.slice(1));
    expect(buildPublishDraftIfDirty('vegetable_price', { vegetables: remaining }, saved)).toMatchObject({ channel: 'vegetable_price', vegetables: rows.slice(1) });
  });
  it('does not leak hidden authorUid and clears dirty state after the saved identity UID changes', () => {
    useStorage();
    const oldIdentity: AggregatorIdentity = { starCode: 'AB12CD34', authorName: 'Saved', authorUid: '111111111' };
    const original = { starCode: oldIdentity.starCode, authorName: oldIdentity.authorName, gameUid: oldIdentity.authorUid, cropName: '小麦', price: '12', note: '' };
    savePublishDraft('vegetable_price', buildPublishDraftIfDirty('vegetable_price', { vegetables: [original] }, oldIdentity));
    const recovered = loadPublishDraft('vegetable_price');
    expect(recovered?.channel).toBe('vegetable_price');
    if (!recovered || recovered.channel !== 'vegetable_price') throw new Error('vegetable draft was not restored');
    expect(Object.keys(recovered.vegetables[0]).sort()).toEqual(['authorName', 'cropName', 'gameUid', 'note', 'price', 'starCode']);
    const currentIdentity = { ...oldIdentity, authorUid: '222222222' };
    const edited = { ...recovered.vegetables[0], gameUid: currentIdentity.authorUid, price: '' };
    expect(hasUnsavedPublishDraft('vegetable_price', { vegetables: [edited] }, currentIdentity)).toBe(false);
    expect(buildPublishDraftIfDirty('vegetable_price', { vegetables: [edited] }, currentIdentity)).toBeNull();
  });
});

describe('R96 locale parity', () => {
  it('has matching nonempty restore, clear and backdrop strings in all five locales', () => {
    for (const locale of [cn, tw, en, ja, ko]) for (const key of ['draftRestored', 'clearDraft', 'backdropCloseHint'] as const) {
      expect(locale.aggregator[key].trim()).not.toBe('');
    }
  });
});
