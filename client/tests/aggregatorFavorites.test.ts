import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isAggregatorFavorite,
  loadAggregatorFavorites,
  MAX_FAVORITES,
  normalizeFavoriteName,
  toggleAggregatorFavorite,
} from '../src/components/aggregator/aggregatorFavorites';

const storageKey = 'maapetit.aggregator.favorites';
let values: Map<string, string>;

beforeEach(() => {
  values = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('aggregator item favorites', () => {
  it('normalizes product names and toggles the same item on and off', () => {
    expect(normalizeFavoriteName('  ＡＢ  ')).toBe('ab');
    const saved = toggleAggregatorFavorite([], {
      itemName: '  复古吊灯 ',
      catalogCategory: '家具',
      catalogQuality: '蓝色',
    });

    expect(isAggregatorFavorite(saved, '复古吊灯')).toBe(true);
    expect(toggleAggregatorFavorite(saved, { itemName: '复古吊灯' })).toEqual([]);
    expect(JSON.parse(values.get(storageKey) ?? 'null')).toEqual([]);
  });

  it('toggles a shared item favorite from any matching listing', () => {
    const saved = toggleAggregatorFavorite([], { itemName: '玻璃花瓶', catalogCategory: '家具' });
    const duplicate = toggleAggregatorFavorite(saved, {
      itemName: ' 玻璃花瓶 ',
      catalogCategory: '服饰',
    });

    expect(duplicate).toEqual([]);
    expect(JSON.parse(values.get(storageKey) ?? 'null')).toEqual([]);
  });

  it('uses the same 64 code-point name normalization when saving and checking favorites', () => {
    const longName = `${'x'.repeat(63)}😀tail`;
    const saved = toggleAggregatorFavorite([], { itemName: longName });

    expect(Array.from(saved[0].itemName)).toHaveLength(64);
    expect(saved[0].itemName.endsWith('😀')).toBe(true);
    expect(isAggregatorFavorite(saved, longName)).toBe(true);
    expect(toggleAggregatorFavorite(saved, { itemName: longName })).toEqual([]);
  });

  it('caps favorites at 500 and places newly added items first', () => {
    const older = toggleAggregatorFavorite([], { itemName: 'older' });
    const first = toggleAggregatorFavorite(older, { itemName: 'newest' });
    expect(first.map(favorite => favorite.itemName)).toEqual(['newest', 'older']);

    const atLimit = Array.from({ length: MAX_FAVORITES }, (_, index) => ({ itemName: `item-${index}` }));
    values.set(storageKey, JSON.stringify(atLimit));
    const capped = toggleAggregatorFavorite(loadAggregatorFavorites(), { itemName: 'one-too-many' });

    expect(capped).toHaveLength(MAX_FAVORITES);
    expect(isAggregatorFavorite(capped, 'one-too-many')).toBe(false);
  });

  it('remains usable when localStorage reads or writes throw', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage read blocked'); },
      setItem: () => { throw new Error('storage write blocked'); },
    });

    expect(loadAggregatorFavorites()).toEqual([]);
    const saved = toggleAggregatorFavorite([], { itemName: '桌上摆件' });
    expect(isAggregatorFavorite(saved, '桌上摆件')).toBe(true);
  });

  it('ignores malformed entries and strips publisher, code, and listing fields from stored records', () => {
    values.set(storageKey, JSON.stringify([
      { itemName: '桌上摆件', authorName: 'fixture', starCode: 'AB12CD34', id: 'listing-1' },
      { itemName: ' 桌上摆件 ', catalogQuality: '蓝色', authorName: 'other' },
      { itemName: 5 },
      null,
    ]));

    expect(loadAggregatorFavorites()).toEqual([{ itemName: '桌上摆件' }]);
  });
});
