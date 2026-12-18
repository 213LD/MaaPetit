import { describe, expect, it } from 'vitest';
import {
  canToggleMultiRecipe,
  computeEffectiveBreedingRate,
  estimateYieldDistribution,
  evaluateGarden,
  getFamilyRecipes,
  getMultiRecipeByproductColors,
  getMultiRecipeTopology,
  solveMultiRecipeFlowerLayout,
  solveOptimalFlowerLayout,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerPlantCell,
} from '@/utils/flowerHybrid';

function plant(color: FlowerColorId, family: FlowerFamilyId = 'moon_rose'): FlowerPlantCell {
  return { family, color };
}

describe('flowerHybrid 8-neighbor (3x3) spawn and blocking rules', () => {
  it('does not block a flower when only its 4 orthogonal neighbors are occupied but a diagonal tile is empty', () => {
    // In this 4x5 layout (open grass outside), cell (2, 2) has all 4 orthogonal neighbors
    // occupied (up=pink, down=pink, left=blue, right=pink) while its top-right diagonal
    // (1, 3) is empty.
    const P = plant('pink');
    const B = plant('blue');
    const cells: Array<FlowerPlantCell | null> = [
      null, B, B, null, null,
      null, P, P, null, null,
      null, B, B, P,    null,
      null, P, P, P,    null,
    ];

    const ev = evaluateGarden(4, 5, cells, {
      boundaryMode: 'open_grass',
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    const centerIdx = 2 * 5 + 2;
    expect(ev.blockedCount).toBe(0);
    expect(ev.perCell[centerIdx].blocked).toBe(false);
    expect(ev.perCell[centerIdx].openNeighborCount).toBe(1);
    expect(ev.perCell[centerIdx].targetJudgments).toBe(6);

    // Filling the last empty diagonal (1, 3) completes the 3x3 block around (2, 2),
    // which must now block (2, 2).
    const full3x3 = [...cells];
    full3x3[1 * 5 + 3] = P;
    const evBlocked = evaluateGarden(4, 5, full3x3, {
      boundaryMode: 'open_grass',
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    expect(evBlocked.blockedCount).toBe(1);
    expect(evBlocked.perCell[centerIdx].blocked).toBe(true);
    expect(evBlocked.perCell[centerIdx].openNeighborCount).toBe(0);
    expect(evBlocked.perCell[centerIdx].targetJudgments).toBe(0);
  });

  it('allows diagonal budding slots in a walled 3x3 ring and preserves slot-collision bounds', () => {
    const T = plant('teal');
    const ring: Array<FlowerPlantCell | null> = [
      T, T, T,
      T, null, T,
      T, T, T,
    ];

    const ev = evaluateGarden(3, 3, ring, {
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'cream',
    });

    // All 8 outer flowers touch the central empty tile (4 orthogonally + 4 diagonally).
    expect(ev.blockedCount).toBe(0);
    expect(ev.activeSpawnSlots).toBe(1);
    for (let i = 0; i < 9; i++) {
      if (i === 4) continue;
      expect(ev.perCell[i].openNeighborCount).toBe(1);
      expect(ev.perCell[i].blocked).toBe(false);
    }

    const est = estimateYieldDistribution(3, 3, ring, {
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'cream',
      baseRate: 0.1,
      guestWaterCount: 4,
      npcWaterCount: 4,
    });
    expect(computeEffectiveBreedingRate(0.1, 4, 4)).toBeCloseTo(0.195, 6);
    const probSum = est.distribution.reduce((s, b) => s + b.prob, 0);
    expect(probSum).toBeCloseTo(1, 6);
    expect(est.expectedTargetYield).toBeLessThanOrEqual(1.0001);
    expect(est.collisionLoss).toBeGreaterThan(1);
    expect(est.atLeastOneProb).toBeCloseTo(1 - est.distribution[0].prob, 6);
  });

  it('keeps 4 diagonal empty corners active for a plus-shaped cluster', () => {
    const P = plant('pink');
    const B = plant('blue');
    const cells: Array<FlowerPlantCell | null> = [
      null, P, null,
      P,    B, P,
      null, P, null,
    ];

    const ev = evaluateGarden(3, 3, cells, {
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    const center = ev.perCell[4];
    expect(ev.blockedCount).toBe(0);
    expect(center.blocked).toBe(false);
    expect(center.openNeighborCount).toBe(4);
    expect(center.targetJudgments).toBe(4);
    expect(ev.activeSpawnSlots).toBe(4);
  });

  it('solves asymmetric 1A + 8B without boxing A into a full 3x3', () => {
    const res = solveOptimalFlowerLayout({
      family: 'moon_rose',
      parentA: 'pink',
      parentB: 'blue',
      targetColor: 'mauve',
      spaceMode: 'unbounded',
      rows: 7,
      cols: 7,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      countA: 1,
      countB: 8,
      totalCount: 9,
      strictNoByproduct: false,
      objective: 'max_judgments',
      effectiveRate: 0.08,
    });
    const ev = evaluateGarden(res.rows, res.cols, res.cells, {
      obstacles: res.obstacles,
      boundaryMode: res.boundaryMode,
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    expect(ev.targetJudgments).toBe(14);
    expect(ev.blockedCount).toBe(0);
    expect(res.usedA).toBe(1);
    expect(res.usedB).toBe(7);
    expect(res.unusedB).toBe(1);
  });

  it.each([
    // The final pass frees a better spot for the isolated white flower.
    { white: 92, maxUsedWhite: 75, minChecks: 300, minYield: 18.7086 },
    // No move improves the score here. Save the 78th white flower instead.
    { white: 86, maxUsedWhite: 77, minChecks: 304, minYield: 18.8634 },
  ])('relocates or saves an isolated flower with 23 orange and $white white winter adonis', ({
    white, maxUsedWhite, minChecks, minYield,
  }) => {
    const res = solveOptimalFlowerLayout({
      family: 'winter_adonis',
      parentA: 'orange',
      parentB: 'white',
      targetColor: 'cream',
      spaceMode: 'unbounded',
      rows: 7,
      cols: 7,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      countA: 23,
      countB: white,
      totalCount: 23 + white,
      strictNoByproduct: true,
      objective: 'max_expected',
      effectiveRate: 0.08,
    });
    const options = {
      boundaryMode: res.boundaryMode,
      targetFamily: 'winter_adonis',
      targetColor: 'cream',
      baseRate: 0.08,
      guestWaterCount: 0,
      npcWaterCount: 0,
    } as const;
    const ev = evaluateGarden(res.rows, res.cols, res.cells, options);
    const est = estimateYieldDistribution(res.rows, res.cols, res.cells, options);

    expect(ev.targetJudgments).toBeGreaterThanOrEqual(minChecks);
    expect(est.expectedTargetYield).toBeGreaterThanOrEqual(minYield);
    expect(ev.blockedCount).toBe(0);
    expect(ev.byproductJudgments).toBe(0);
    expect(res.usedB).toBeLessThanOrEqual(maxUsedWhite);
    expect(res.cells.every((cell, i) => !cell || ev.perCell[i].targetJudgments > 0)).toBe(true);
    expect(res.cells.filter((cell) => cell?.color === 'orange')).toHaveLength(res.usedA);
    expect(res.cells.filter((cell) => cell?.color === 'white')).toHaveLength(res.usedB);
    expect(res.unusedA).toBe(23 - res.usedA);
    expect(res.unusedB).toBe(white - res.usedB);
  });

  it('uses 8-neighbor density in walled 5x5 fill mode with zero blocked flowers and strict byproduct guard', () => {
    const walled5x5 = solveOptimalFlowerLayout({
      family: 'moon_rose',
      parentA: 'pink',
      parentB: 'blue',
      targetColor: 'mauve',
      spaceMode: 'custom',
      rows: 5,
      cols: 5,
      boundaryMode: 'walled',
      quantityMode: 'unlimited',
      countA: 25,
      countB: 25,
      totalCount: 25,
      strictNoByproduct: false,
      objective: 'max_judgments',
      effectiveRate: 0.08,
    });
    const ev5x5 = evaluateGarden(5, 5, walled5x5.cells, {
      obstacles: walled5x5.obstacles,
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    expect(ev5x5.blockedCount).toBe(0);
    expect(ev5x5.plantedCount).toBeGreaterThanOrEqual(21);
    expect(ev5x5.targetJudgments).toBeGreaterThanOrEqual(74);

    // In walled 6x6 fill mode, 3x3 center-hole tiling achieves 8/9 density (32/36 flowers, 0 blocked).
    const walled6x6 = solveOptimalFlowerLayout({
      family: 'moon_rose',
      parentA: 'teal',
      parentB: 'teal',
      targetColor: 'cream',
      spaceMode: 'custom',
      rows: 6,
      cols: 6,
      boundaryMode: 'walled',
      quantityMode: 'unlimited',
      countA: 36,
      countB: 0,
      totalCount: 36,
      strictNoByproduct: false,
      objective: 'max_judgments',
      effectiveRate: 0.08,
    });
    const ev6x6 = evaluateGarden(6, 6, walled6x6.cells, {
      obstacles: walled6x6.obstacles,
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'cream',
    });
    expect(ev6x6.blockedCount).toBe(0);
    expect(ev6x6.plantedCount).toBe(32);

    const strictViolet = solveOptimalFlowerLayout({
      family: 'violet',
      parentA: 'primrose',
      parentB: 'twilight',
      targetColor: 'night_star',
      spaceMode: 'unbounded',
      rows: 7,
      cols: 7,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      countA: 5,
      countB: 5,
      totalCount: 10,
      strictNoByproduct: true,
      objective: 'max_judgments',
      effectiveRate: 0.08,
    });
    const evStrict = evaluateGarden(strictViolet.rows, strictViolet.cols, strictViolet.cells, {
      obstacles: strictViolet.obstacles,
      boundaryMode: strictViolet.boundaryMode,
      targetFamily: 'violet',
      targetColor: 'night_star',
    });

    expect(evStrict.byproductJudgments).toBe(0);
    expect(evStrict.blockedCount).toBe(0);
    expect(evStrict.targetJudgments).toBeGreaterThanOrEqual(20);
  });

  it('does not regress on larger canvases (16x16 vs 16x15/15x16/11x11) for max_expected and max_judgments', () => {
    const rate = computeEffectiveBreedingRate(0.08, 4, 0);

    const solveCase = (
      rows: number,
      cols: number,
      objective: 'max_expected' | 'max_judgments',
      countA = 11,
      countB = 22,
      family: FlowerFamilyId = 'winter_adonis',
      parentA: FlowerColorId = 'orange',
      parentB: FlowerColorId = 'white',
      targetColor: FlowerColorId = 'cream',
    ) => {
      const res = solveOptimalFlowerLayout({
        family,
        parentA,
        parentB,
        targetColor,
        spaceMode: 'custom',
        rows,
        cols,
        boundaryMode: 'open_grass',
        quantityMode: 'fixed_pair',
        countA,
        countB,
        totalCount: countA + countB,
        strictNoByproduct: false,
        objective,
        effectiveRate: rate,
      });
      const ev = evaluateGarden(res.rows, res.cols, res.cells, {
        obstacles: res.obstacles,
        boundaryMode: res.boundaryMode,
        targetFamily: family,
        targetColor,
      });
      const est = estimateYieldDistribution(res.rows, res.cols, res.cells, {
        obstacles: res.obstacles,
        boundaryMode: res.boundaryMode,
        targetFamily: family,
        targetColor,
        baseRate: 0.08,
        guestWaterCount: 4,
        npcWaterCount: 0,
      });
      return { res, ev, est };
    };

    // Skewed 1:2 budget (11 orange + 22 white winter_adonis): larger canvases must not lose to smaller ones.
    const exp11x11 = solveCase(11, 11, 'max_expected');
    const exp14x14 = solveCase(14, 14, 'max_expected');
    const exp15x16 = solveCase(15, 16, 'max_expected');
    const exp16x15 = solveCase(16, 15, 'max_expected');
    const exp16x16 = solveCase(16, 16, 'max_expected');

    for (const item of [exp11x11, exp14x14, exp15x16, exp16x15, exp16x16]) {
      expect(item.ev.blockedCount).toBe(0);
      expect(item.ev.byproductJudgments).toBe(0);
    }
    expect(exp16x16.est.expectedTargetYield).toBeGreaterThanOrEqual(10.5);
    expect(exp16x16.est.expectedTargetYield).toBeGreaterThanOrEqual(
      exp11x11.est.expectedTargetYield - 1e-6,
    );
    expect(exp16x16.est.expectedTargetYield).toBeGreaterThanOrEqual(
      exp16x15.est.expectedTargetYield - 1e-6,
    );
    expect(exp16x16.est.expectedTargetYield).toBeGreaterThanOrEqual(
      exp15x16.est.expectedTargetYield - 1e-6,
    );
    expect(exp16x15.est.expectedTargetYield).toBeCloseTo(exp15x16.est.expectedTargetYield, 4);

    // max_judgments transpose symmetry & monotonicity on large canvases.
    const jdg15x16 = solveCase(15, 16, 'max_judgments');
    const jdg16x15 = solveCase(16, 15, 'max_judgments');
    const jdg16x16 = solveCase(16, 16, 'max_judgments');
    expect(jdg16x16.ev.targetJudgments).toBeGreaterThanOrEqual(120);
    expect(jdg16x16.ev.targetJudgments).toBeGreaterThanOrEqual(jdg15x16.ev.targetJudgments);
    expect(jdg16x16.ev.targetJudgments).toBeGreaterThanOrEqual(jdg16x15.ev.targetJudgments);
    expect(jdg15x16.ev.targetJudgments).toBe(jdg16x15.ev.targetJudgments);

    // Balanced 15+15 and 20+20 budgets must also not drop past 13x13.
    const bal11 = solveCase(11, 11, 'max_expected', 15, 15, 'moon_rose', 'pink', 'blue', 'mauve');
    const bal16 = solveCase(16, 16, 'max_expected', 15, 15, 'moon_rose', 'pink', 'blue', 'mauve');
    expect(bal16.est.expectedTargetYield).toBeGreaterThanOrEqual(
      bal11.est.expectedTargetYield - 1e-6,
    );

    // Self-cross budget (25 teal) must stay consistent on 11x11, 14x14, 16x15, and 16x16.
    const self11 = solveCase(11, 11, 'max_expected', 25, 0, 'moon_rose', 'teal', 'teal', 'cream');
    const self16 = solveCase(16, 16, 'max_expected', 25, 0, 'moon_rose', 'teal', 'teal', 'cream');
    expect(self16.est.expectedTargetYield).toBeGreaterThanOrEqual(
      self11.est.expectedTargetYield - 1e-6,
    );
  });

  it('supports shared-hub multi-color stars (3-5 colors) and 4-color chains with per-target yields', () => {
    const rate = computeEffectiveBreedingRate(0.08, 4, 0);

    // 1. Winter Adonis 5-color full star (all 4 recipes share white)
    const winterRecs = getFamilyRecipes('winter_adonis');
    const starTopo = getMultiRecipeTopology(winterRecs);
    expect(starTopo.kind).toBe('star');
    expect(starTopo.hubColor).toBe('white');
    expect(starTopo.parentColors).toHaveLength(5);
    expect(starTopo.targetColors).toHaveLength(4);

    const starRes = solveMultiRecipeFlowerLayout({
      family: 'winter_adonis',
      recipes: winterRecs,
      spaceMode: 'custom',
      rows: 14,
      cols: 14,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      colorCounts: { white: 12, orange: 6, red: 6, cream: 6, sky_blue: 6 },
      totalCount: 36,
      strictNoByproduct: false,
      objective: 'max_expected',
      effectiveRate: rate,
    });
    const starEv = evaluateGarden(starRes.rows, starRes.cols, starRes.cells, {
      obstacles: starRes.obstacles,
      boundaryMode: starRes.boundaryMode,
      targetFamily: 'winter_adonis',
      targetColors: starTopo.targetColors,
    });
    const starEst = estimateYieldDistribution(starRes.rows, starRes.cols, starRes.cells, {
      obstacles: starRes.obstacles,
      boundaryMode: starRes.boundaryMode,
      targetFamily: 'winter_adonis',
      targetColors: starTopo.targetColors,
      baseRate: 0.08,
      guestWaterCount: 4,
      npcWaterCount: 0,
    });
    expect(starEv.blockedCount).toBe(0);
    expect(starEv.byproductJudgments).toBe(0);
    expect(starEst.perTargetYields).toHaveLength(4);
    const starSum = starEst.perTargetYields.reduce((s, item) => s + item.expectedYield, 0);
    expect(starSum).toBeCloseTo(starEst.expectedTargetYield, 6);
    for (const item of starEst.perTargetYields) {
      expect(item.expectedYield).toBeGreaterThan(2.0);
    }

    // 2. Violet 4-color chain (teal - pink - purple - fuchsia)
    const violetRecs = getFamilyRecipes('violet');
    const chainRecs = [violetRecs[1], violetRecs[0], violetRecs[2]];
    const chainTopo = getMultiRecipeTopology(chainRecs);
    expect(chainTopo.kind).toBe('chain');
    expect(chainTopo.parentColors).toHaveLength(4);
    expect(canToggleMultiRecipe([violetRecs[1], violetRecs[0]], violetRecs[2])).toBe(true);
    // Removing the middle bridge recipe would disconnect teal+pink from purple+fuchsia.
    expect(canToggleMultiRecipe(chainRecs, violetRecs[0])).toBe(false);

    const chainRes = solveMultiRecipeFlowerLayout({
      family: 'violet',
      recipes: chainRecs,
      spaceMode: 'custom',
      rows: 14,
      cols: 14,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      colorCounts: { teal: 6, pink: 8, purple: 8, fuchsia: 6 },
      totalCount: 28,
      strictNoByproduct: false,
      objective: 'max_expected',
      effectiveRate: rate,
    });
    const chainEv = evaluateGarden(chainRes.rows, chainRes.cols, chainRes.cells, {
      obstacles: chainRes.obstacles,
      boundaryMode: chainRes.boundaryMode,
      targetFamily: 'violet',
      targetColors: chainTopo.targetColors,
    });
    const chainEst = estimateYieldDistribution(chainRes.rows, chainRes.cols, chainRes.cells, {
      obstacles: chainRes.obstacles,
      boundaryMode: chainRes.boundaryMode,
      targetFamily: 'violet',
      targetColors: chainTopo.targetColors,
      baseRate: 0.08,
      guestWaterCount: 4,
      npcWaterCount: 0,
    });
    expect(chainEv.blockedCount).toBe(0);
    expect(chainEv.byproductJudgments).toBe(0);
    expect(chainEst.perTargetYields).toHaveLength(3);
    expect(chainEst.expectedTargetYield).toBeGreaterThanOrEqual(9.5);
    const chainSum = chainEst.perTargetYields.reduce((s, item) => s + item.expectedYield, 0);
    expect(chainSum).toBeCloseTo(chainEst.expectedTargetYield, 6);

    // 3. Portulaca 3-color star with byproduct-risk secondary color under strictNoByproduct
    const portRecs = getFamilyRecipes('portulaca');
    const portStar = [portRecs[1], portRecs[3]]; // purple+yellow->tangerine, yellow+blush->sunset (blush+blush->pink_sunset)
    expect(getMultiRecipeByproductColors(portStar)).toContain('pink_sunset');
    const portRes = solveMultiRecipeFlowerLayout({
      family: 'portulaca',
      recipes: portStar,
      spaceMode: 'custom',
      rows: 14,
      cols: 14,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      colorCounts: { yellow: 10, purple: 8, blush: 8 },
      totalCount: 26,
      strictNoByproduct: true,
      objective: 'max_expected',
      effectiveRate: rate,
    });
    const portEv = evaluateGarden(portRes.rows, portRes.cols, portRes.cells, {
      obstacles: portRes.obstacles,
      boundaryMode: portRes.boundaryMode,
      targetFamily: 'portulaca',
      targetColors: ['tangerine', 'sunset'],
    });
    expect(portEv.byproductJudgments).toBe(0);
    expect(portEv.blockedCount).toBe(0);
    expect(portEv.outcomeCounts.filter((o) => o.isTarget)).toHaveLength(2);

    // 4. 5-color star in auto_split with small totalCount (5 and 6) must still include every selected color
    for (const smallTotal of [5, 6]) {
      const smallStar = solveMultiRecipeFlowerLayout({
        family: 'winter_adonis',
        recipes: winterRecs,
        spaceMode: 'unbounded',
        rows: 7,
        cols: 7,
        boundaryMode: 'open_grass',
        quantityMode: 'auto_split',
        colorCounts: {},
        totalCount: smallTotal,
        strictNoByproduct: false,
        objective: 'max_expected',
        effectiveRate: rate,
      });
      expect(smallStar.totalUsed).toBe(smallTotal);
      for (const col of starTopo.parentColors) {
        expect(smallStar.usedByColor[col]).toBeGreaterThanOrEqual(1);
        expect(smallStar.bestSplitByColor?.[col]).toBeGreaterThanOrEqual(1);
      }
      const smallEv = evaluateGarden(smallStar.rows, smallStar.cols, smallStar.cells, {
        obstacles: smallStar.obstacles,
        boundaryMode: smallStar.boundaryMode,
        targetFamily: 'winter_adonis',
        targetColors: starTopo.targetColors,
      });
      expect(smallEv.outcomeCounts.filter((o) => o.isTarget)).toHaveLength(4);
    }
  });
});
