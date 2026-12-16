import { describe, expect, it } from 'vitest';
import {
  MAX_FERTILIZER_INPUT_ITEMS,
  evaluateFertilizerBlend,
  getFertilizerTiersForLevel,
  recommendFertilizerCombos,
} from '@/utils/cropPlanting';

describe('fertilizer tier boundaries and recommendation safety', () => {
  it.each([15, 15.5, 16])('preserves the established inclusive 15-bag threshold at %s score', score => {
    const result = evaluateFertilizerBlend(1, [{ materialId: 'grass', rank: 0, count: score * 2 }]);
    expect(result.totalScore).toBe(score);
    expect(result.outputBags).toBe(15);
    expect(result.currentTierBar).toBe(15);
    expect(result.overflowScore).toBe(score - 15);
  });

  it('uses the same threshold for displayed tiers, evaluations and next-tier distance at every level', () => {
    for (let level = 1; level <= 12; level++) {
      const tiers = getFertilizerTiersForLevel(level);
      for (let index = 1; index < tiers.length; index++) {
        const tier = tiers[index];
        const at = evaluateFertilizerBlend(level, [{ materialId: 'grass', rank: 0, count: tier.scoreBar * 2 }]);
        expect(at.outputBags, `Lv.${level}/${tier.bags}`).toBe(tier.bags);
        expect(at.currentTierBar).toBe(tier.scoreBar);
        const below = evaluateFertilizerBlend(level, [{ materialId: 'grass', rank: 0, count: tier.scoreBar * 2 - 1 }]);
        expect(below.outputBags).toBe(tiers[index - 1].bags);
        expect(below.nextTier?.scoreBar).toBe(tier.scoreBar);
        expect(below.pointsToNextTier).toBe(0.5);
      }
    }
  });

  it('adds recommendation headroom without changing the selected output tier', () => {
    for (let level = 1; level <= 12; level++) {
      for (const tier of getFertilizerTiersForLevel(level)) {
        for (const type of ['PROLIFIC', 'SUPERIOR', 'FASTER'] as const) {
          const combos = recommendFertilizerCombos(level, type, tier.bags);
          const best = combos[0];
          expect(best.evalResult.outputBags, `Lv.${level}/${type}/${tier.bags}`).toBe(tier.bags);
          if (tier.scoreBar > 0) expect(best.evalResult.totalScore).toBeGreaterThanOrEqual(tier.scoreBar + 1);
          const expectedBonus = type === 'PROLIFIC' ? 'NONE' : type;
          for (const combo of combos) {
            expect(
              combo.evalResult.totalItems,
              `Lv.${level}/${type}/${tier.bags}/${combo.id}`,
            ).toBeGreaterThan(0);
            expect(
              combo.evalResult.totalItems,
              `Lv.${level}/${type}/${tier.bags}/${combo.id}`,
            ).toBeLessThanOrEqual(MAX_FERTILIZER_INPUT_ITEMS);
            expect(combo.evalResult.exceedsItemLimit).toBe(false);
            expect(
              combo.evalResult.triggeredBonus,
              `Lv.${level}/${type}/${tier.bags}/${combo.id}`,
            ).toBe(expectedBonus);
            for (const item of combo.items) {
              expect(item.rank).toBeLessThanOrEqual(1);
            }
          }
        }
      }
    }
  });

  it('flags blends that exceed the 50-item single-batch compost limit', () => {
    const atLimit = evaluateFertilizerBlend(10, [{ materialId: 'wood_flower_ore', rank: 0, count: 50 }]);
    expect(atLimit.totalItems).toBe(50);
    expect(atLimit.exceedsItemLimit).toBe(false);

    const overLimit = evaluateFertilizerBlend(10, [{ materialId: 'wood_flower_ore', rank: 0, count: 51 }]);
    expect(overLimit.totalItems).toBe(51);
    expect(overLimit.exceedsItemLimit).toBe(true);
  });

  it('keeps Lv.10 60-bag Prolific recommendations within 50 items', () => {
    const combos = recommendFertilizerCombos(10, 'PROLIFIC', 60);
    expect(combos.length).toBeGreaterThanOrEqual(3);
    for (const combo of combos) {
      expect(combo.evalResult.outputBags).toBe(60);
      expect(combo.evalResult.totalItems).toBeLessThanOrEqual(50);
      expect(combo.evalResult.triggeredBonus).toBe('NONE');
    }
  });
});
