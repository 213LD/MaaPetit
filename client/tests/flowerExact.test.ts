import { describe, expect, it } from 'vitest';
import { exactFlowerCandidate } from '@/utils/flowerExact';
import {
  estimateYieldDistribution,
  evaluateGarden,
  getFamilyRecipes,
  type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';

const small: SolveMultiRecipeParams = {
  family: 'dahlia',
  recipes: getFamilyRecipes('dahlia').filter(r => r.result === 'blush'),
  spaceMode: 'custom',
  rows: 3,
  cols: 3,
  boundaryMode: 'open_grass',
  obstacles: Array.from({ length: 9 }, (_, i) => i === 4),
  quantityMode: 'fixed_pair',
  colorCounts: { cream: 4, pastel_pink: 4 },
  totalCount: 8,
  strictNoByproduct: true,
  objective: 'max_expected',
  effectiveRate: 0.08,
};

describe('exact flower candidates', () => {
  it('finds the strict optimum around a central obstacle without wasting either parent', () => {
    const cells = exactFlowerCandidate(small, 'quick')!;
    const options = { ...small, targetFamily: small.family, targetColor: 'blush' as const };
    const ev = evaluateGarden(3, 3, cells, options);
    const est = estimateYieldDistribution(3, 3, cells, {
      ...options, baseRate: 0.08, guestWaterCount: 0, npcWaterCount: 0,
    });
    expect(cells[4]).toBeNull();
    expect(cells.filter(c => c?.color === 'cream')).toHaveLength(4);
    expect(cells.filter(c => c?.color === 'pastel_pink')).toHaveLength(4);
    expect(ev).toMatchObject({ targetJudgments: 16, byproductJudgments: 0, blockedCount: 0 });
    expect(est.expectedTargetYield).toBeCloseTo(1.235801, 6);
  });

  it('respects a shared total and preserves the higher ranked goal when only one pair fits', () => {
    const params: SolveMultiRecipeParams = {
      ...small,
      family: 'winter_adonis',
      recipes: getFamilyRecipes('winter_adonis').slice(0, 2),
      targetRanks: { blush: 2, cream: 1 },
      quantityMode: 'auto_split',
      totalCount: 2,
      objective: 'max_judgments',
    };
    const cells = exactFlowerCandidate(params, 'quick')!;
    expect(cells.flatMap(c => c ? [c.color] : []).sort()).toEqual(['red', 'white']);
    expect(exactFlowerCandidate({ ...params, totalCount: 1 }, 'quick')).toBeNull();
  });

  it('keeps a spawn slot for self-crossing in an enclosed garden with unlimited stock', () => {
    const params: SolveMultiRecipeParams = {
      ...small,
      family: 'moon_rose',
      recipes: getFamilyRecipes('moon_rose').filter(r => r.result === 'cream'),
      boundaryMode: 'walled',
      quantityMode: 'unlimited',
      objective: 'max_judgments',
      obstacles: [],
    };
    const cells = exactFlowerCandidate(params, 'quick')!;
    const ev = evaluateGarden(3, 3, cells, { ...params, targetFamily: params.family, targetColor: 'cream' });
    expect(ev.targetJudgments).toBe(24);
    expect(ev.activeSpawnSlots).toBeGreaterThan(0);
  });

  it('uses the larger deep search budget on a four-parent chain', () => {
    const params: SolveMultiRecipeParams = {
      ...small,
      family: 'portulaca',
      recipes: getFamilyRecipes('portulaca').slice(0, 3),
      colorCounts: { purple: 2, white: 2, yellow: 2, fuchsia: 2 },
      cols: 4,
      obstacles: Array.from({ length: 12 }, (_, i) => [0, 3, 5, 10].includes(i)),
    };
    expect(exactFlowerCandidate(params, 'quick')).toBeNull();
    const cells = exactFlowerCandidate(params, 'deep')!;
    const ev = evaluateGarden(3, 4, cells, {
      ...params, targetFamily: params.family, targetColors: params.recipes.map(r => r.result),
    });
    expect(ev).toMatchObject({ targetJudgments: 16, byproductJudgments: 0, blockedCount: 0 });
  });

  it('skips unbounded, impossible, and expensive searches without inventing stock', () => {
    expect(exactFlowerCandidate({ ...small, spaceMode: 'unbounded' }, 'deep')).toBeNull();
    expect(exactFlowerCandidate({ ...small, colorCounts: { cream: 0 } }, 'quick')).toBeNull();
    expect(exactFlowerCandidate({ ...small, obstacles: Array(9).fill(true) }, 'quick')).toBeNull();
    // Same eight playable cells as above, but far more work for each full board scan.
    const obstacles = Array.from({ length: 32 * 32 }, (_, i) => i >= 8);
    expect(exactFlowerCandidate({ ...small, rows: 32, cols: 32, obstacles }, 'deep')).toBeNull();
  });
});
