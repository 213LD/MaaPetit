import { describe, expect, it } from 'vitest';
import i18n from '@/i18n';
import details from '@/data/handbook/flowerDetails.json';
import { KNOWN_FLOWER_KEYS, mergeFlowerScan } from '@/utils/flowerBoard';
import { exceedsPlacementLimit, placementCells } from '@/utils/flowerPlan';

describe('flower placement', () => {
  it.each([
    [13, 13, false], [13, 9, false], [9, 13, false],
    [14, 9, false], [9, 15, false], [15, 15, false],
    [16, 9, true], [9, 16, true], [16, 16, true],
  ] as const)('checks each side of a %i×%i layout independently', (rows, cols, exceeds) => {
    expect(exceedsPlacementLimit(rows, cols)).toBe(exceeds);
  });

  it('keeps absolute grid indexes while leaving obstacles and empty cells alone', () => {
    const flower = { family: 'winter_adonis', color: 'cream' } as const;
    expect(placementCells([null, flower, flower, null], [false, true, false, false]))
      .toEqual([null, null, '奶黄冰凌花', null]);
  });

  it('matches all handbook colors to the identifiers used by the board', () => {
    const totals = Object.fromEntries(Object.keys(details.variants).map(name =>
      [name.replace('马齿苋', '大花马齿苋'), 5]));
    const { next, matched } = mergeFlowerScan({}, totals);
    expect(matched).toBe(Object.keys(totals).length);
    expect(new Set(Object.keys(next))).toEqual(KNOWN_FLOWER_KEYS);
  });

  it('only replaces recognized positive counts, retaining unsighted colors on repeat scans', () => {
    const original = { 'winter_adonis:white': 42, 'winter_adonis:cream': 4, 'lily:white': 2 };
    const counts = { 白百合: 54, 奶黄冰凌花: 9, 白冰凌花: 0, 红冰凌花: -1, 未知: 22, 青百合: '7' };
    const { next, matched } = mergeFlowerScan(original, counts);
    expect(next).toEqual({ 'winter_adonis:white': 42, 'winter_adonis:cream': 9, 'lily:white': 54 });
    expect(matched).toBe(2);
    expect(mergeFlowerScan(next, counts).next).toEqual(next);
    expect(original['lily:white']).toBe(2);
  });

  it.each([['zh-CN', '白百合'], ['en-US', 'White Lily']])('localizes over-limit counts for %s', (language, name) => {
    const original = i18n.language;
    try {
      i18n.language = language;
      expect(mergeFlowerScan({}, { 白百合: 112 }))
        .toEqual({ next: { 'lily:white': 99 }, matched: 1, capped: [`${name} ×112`] });
    } finally {
      i18n.language = original;
    }
  });
});
