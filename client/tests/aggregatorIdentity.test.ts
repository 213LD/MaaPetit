import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  formatAggregatorIdentityLabel,
  getAggregatorIdentity,
  getAggregatorIdentityStore,
  saveAggregatorIdentityStore,
  setAggregatorIdentity,
} from '../src/services/aggregatorService';
import cn from '../src/i18n/locales/zh-CN';
import tw from '../src/i18n/locales/zh-TW';
import en from '../src/i18n/locales/en-US';
import ja from '../src/i18n/locales/ja-JP';
import ko from '../src/i18n/locales/ko-KR';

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

describe('aggregator multi-identity storage', () => {
  it('migrates a legacy single identity automatically without losing fields', () => {
    useStorage();
    setAggregatorIdentity({ starCode: 'ab12cd34', authorName: '大号', authorUid: '123456789' });

    const store = getAggregatorIdentityStore();
    expect(store).toEqual({
      profiles: [
        { id: 'default', label: '', starCode: 'AB12CD34', authorName: '大号', authorUid: '123456789' },
      ],
      defaultId: 'default',
    });
    expect(getAggregatorIdentity()).toEqual({
      starCode: 'AB12CD34',
      authorName: '大号',
      authorUid: '123456789',
    });
  });

  it('saves multiple profiles, switches default identity, and syncs legacy key', () => {
    useStorage();
    const saved = saveAggregatorIdentityStore({
      profiles: [
        { id: 'main', label: '大号', starCode: 'ab12cd34', authorName: '旅人甲', authorUid: '123456789' },
        { id: 'alt', label: '小号', starCode: 'cd34ef56', authorName: '旅人乙', authorUid: '987654321' },
        { id: 'blank', label: '  ', starCode: '', authorName: '', authorUid: '' },
      ],
      defaultId: 'alt',
    });

    expect(saved.profiles).toHaveLength(2);
    expect(saved.defaultId).toBe('alt');
    expect(getAggregatorIdentity()).toEqual({
      starCode: 'CD34EF56',
      authorName: '旅人乙',
      authorUid: '987654321',
    });
    expect(JSON.parse(storage.get('maapetit.aggregator.identity') ?? '{}')).toEqual({
      starCode: 'CD34EF56',
      authorName: '旅人乙',
      authorUid: '987654321',
    });
  });

  it('falls back defaultId to the first remaining profile or null when cleared', () => {
    useStorage();
    saveAggregatorIdentityStore({
      profiles: [
        { id: 'p1', label: '一号', starCode: 'AB12CD34', authorName: '甲', authorUid: '' },
        { id: 'p2', label: '二号', starCode: 'CD34EF56', authorName: '乙', authorUid: '' },
      ],
      defaultId: 'missing-id',
    });
    expect(getAggregatorIdentityStore().defaultId).toBe('p1');

    const cleared = saveAggregatorIdentityStore({ profiles: [], defaultId: 'p1' });
    expect(cleared).toEqual({ profiles: [], defaultId: null });
    expect(getAggregatorIdentity()).toEqual({ starCode: '', authorName: '', authorUid: '' });
  });

  it('keeps other profiles intact when setAggregatorIdentity updates the default profile', () => {
    useStorage();
    saveAggregatorIdentityStore({
      profiles: [
        { id: 'main', label: '大号', starCode: 'AB12CD34', authorName: '甲', authorUid: '111111111' },
        { id: 'alt', label: '小号', starCode: 'CD34EF56', authorName: '乙', authorUid: '222222222' },
      ],
      defaultId: 'main',
    });

    setAggregatorIdentity({ starCode: 'EF56GH78', authorName: '新甲', authorUid: '333333333' });
    const store = getAggregatorIdentityStore();
    expect(store.profiles).toHaveLength(2);
    expect(store.profiles[0]).toEqual({
      id: 'main',
      label: '大号',
      starCode: 'EF56GH78',
      authorName: '新甲',
      authorUid: '333333333',
    });
    expect(store.profiles[1].id).toBe('alt');
  });

  it('rejects invalid profiles and tolerates corrupt storage safely', () => {
    useStorage();
    expect(() =>
      saveAggregatorIdentityStore({
        profiles: [{ id: 'bad', label: '错码', starCode: '12345678', authorName: '', authorUid: '' }],
        defaultId: 'bad',
      }),
    ).toThrow();
    expect(() =>
      saveAggregatorIdentityStore({
        profiles: [{ id: 'bad-uid', label: '错UID', starCode: 'AB12CD34', authorName: '', authorUid: '123' }],
        defaultId: 'bad-uid',
      }),
    ).toThrow();

    storage.set('maapetit.aggregator.identities', '{corrupt');
    expect(getAggregatorIdentityStore()).toEqual({ profiles: [], defaultId: null });
  });

  it('formats readable profile labels with graceful fallbacks', () => {
    expect(
      formatAggregatorIdentityLabel(
        { label: '大号', authorName: '旅人甲', starCode: 'AB12CD34', authorUid: '123456789' },
        '身份 1',
      ),
    ).toBe('大号 (旅人甲 · AB12CD34)');
    expect(
      formatAggregatorIdentityLabel(
        { label: '', authorName: '旅人乙', starCode: 'CD34EF56', authorUid: '' },
        '身份 2',
      ),
    ).toBe('旅人乙 (CD34EF56)');
    expect(
      formatAggregatorIdentityLabel(
        { label: '', authorName: '', starCode: 'AB12CD34', authorUid: '' },
        '身份 3',
      ),
    ).toBe('AB12CD34');
    expect(
      formatAggregatorIdentityLabel(
        { label: '', authorName: '', starCode: '', authorUid: '123456789' },
        '身份 4',
      ),
    ).toBe('UID 123456789');
  });

  it('provides nonempty multi-identity translations in all five locales', () => {
    const keys = [
      'identityLabel',
      'identityLabelPlaceholder',
      'identityDefault',
      'setDefaultIdentity',
      'addIdentity',
      'removeIdentity',
      'identityEmpty',
      'switchIdentity',
      'customIdentity',
      'identityItemTitle',
    ] as const;
    for (const locale of [cn, tw, en, ja, ko]) {
      for (const key of keys) {
        expect(locale.aggregator[key].trim()).not.toBe('');
      }
    }
  });
});
