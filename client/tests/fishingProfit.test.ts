import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  calcCoinsPerHour,
  calcWeightedUnitPrice,
  DEFAULT_FISHING_PROFIT_SETTINGS,
  DEFAULT_STAR_WEIGHTS,
  estimateFishingProfit,
  FISHING_PROFIT_STORAGE_KEY,
  getEffectiveSoupMultiplier,
  loadFishingProfitSettings,
  lookupFishPriceInfo,
  normalizeStarWeights,
  saveFishingProfitSettings,
} from '@/utils/fishingProfit';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fishingProfit estimation engine', () => {
  it('uses 65:30:5 star weights and normal_only soup scope by default', () => {
    expect(DEFAULT_STAR_WEIGHTS).toEqual({ star1: 65, star2: 30, star3: 5 });
    expect(DEFAULT_FISHING_PROFIT_SETTINGS.soupScope).toBe('normal_only');
    expect(DEFAULT_FISHING_PROFIT_SETTINGS.radiantPolicy).toBe('keep');
    expect(getEffectiveSoupMultiplier(DEFAULT_FISHING_PROFIT_SETTINGS)).toBe(1.2);

    // 草鱼: [14, 15, 18] => 14*0.65 + 15*0.30 + 18*0.05 = 14.5
    const carp = lookupFishPriceInfo('草鱼')!;
    expect(carp).not.toBeNull();
    expect(carp.sellPrices).toEqual([14, 15, 18]);
    expect(carp.soupEligible).toBe(true);
    expect(calcWeightedUnitPrice(carp.sellPrices, DEFAULT_STAR_WEIGHTS)).toBeCloseTo(14.5, 6);
  });

  it('normalizes arbitrary star weights and falls back safely when all zero', () => {
    expect(normalizeStarWeights({ star1: 130, star2: 60, star3: 10 })).toEqual({
      p1: 0.65,
      p2: 0.3,
      p3: 0.05,
    });
    expect(normalizeStarWeights({ star1: 0, star2: 0, star3: 0 })).toEqual({
      p1: 0.65,
      p2: 0.3,
      p3: 0.05,
    });
  });

  it('resolves OCR aliases and Traditional Chinese names to canonical aquatic prices', () => {
    expect(lookupFishPriceInfo('虎河豚')?.canonicalName).toBe('虎河鲀');
    expect(lookupFishPriceInfo('赤紅')?.canonicalName).toBe('赤魟');
    expect(lookupFishPriceInfo('红杉鱼')?.canonicalName).toBe('红衫鱼');
    expect(lookupFishPriceInfo('黄金突额隆头鱼')?.canonicalName).toBe('金黄突额隆头鱼');
    expect(lookupFishPriceInfo('不存在的神秘鱼')).toBeNull();
  });

  it('cooks only normal fish into 2-fish 时鱼汤 pots by default and sells purple/gold fish raw', () => {
    // 草鱼 [14, 15, 18] -> 14.5; 鲫鱼 [17, 19, 22] -> 17*0.65 + 19*0.3 + 22*0.05 = 17.85
    // 虹鳟 (purple) [38, 42, 49] -> 38*0.65 + 42*0.3 + 49*0.05 = 39.75
    // 红月雷龙 (gold) [180, 198, 234] -> 180*0.65 + 198*0.3 + 234*0.05 = 188.1
    const result = estimateFishingProfit({
      fish: {
        草鱼: 1,
        鲫鱼: 2,
        虹鳟: 2,
        红月雷龙: 1,
      },
      durationSecs: 3600,
    });

    // Normal fish count = 3 (1 草鱼 + 2 鲫鱼) -> 1 pot using the 2 鲫鱼 (cheapest 1 草鱼 left raw)
    expect(result.soupPotCount).toBe(1);
    expect(result.cookedFishCount).toBe(2);
    expect(result.directSoldFishCount).toBe(4);
    expect(result.pricedCount).toBe(6);

    const expectedDirect = 14.5 + 2 * 17.85 + 2 * 39.75 + 188.1;
    const expectedGain = 2 * 17.85 * 0.2;
    expect(result.directWeighted).toBeCloseTo(expectedDirect, 6);
    expect(result.soupNetGainWeighted).toBeCloseTo(expectedGain, 6);
    expect(result.soupStrategyWeighted).toBeCloseTo(expectedDirect + expectedGain, 6);
    expect(result.directCoinsPerHour).toBe(Math.round(expectedDirect));
    expect(result.soupCoinsPerHour).toBe(Math.round(expectedDirect + expectedGain));

    // Gold and purple remain direct-sold under normal_only
    expect(result.byRarity.gold.directWeighted).toBeCloseTo(188.1, 6);
    expect(result.byRarity.gold.soupTotalWeighted).toBeCloseTo(188.1, 6);
    expect(result.byRarity.purple.directWeighted).toBeCloseTo(2 * 39.75, 6);
    expect(result.byRarity.purple.soupTotalWeighted).toBeCloseTo(2 * 39.75, 6);
    expect(result.byRarity.normal.soupTotalWeighted).toBeCloseTo(14.5 + 2 * 17.85 * 1.2, 6);
  });

  it('respects soup eligibility under all_eligible and excludes toxic/non-cookable fish from soup', () => {
    // 虹鳟 is soup-eligible; 赤魟 and 鳇鱼 are NOT soup-eligible (not in any_fish)
    expect(lookupFishPriceInfo('虹鳟')?.soupEligible).toBe(true);
    expect(lookupFishPriceInfo('赤魟')?.soupEligible).toBe(false);
    expect(lookupFishPriceInfo('鳇鱼')?.soupEligible).toBe(false);

    const result = estimateFishingProfit(
      {
        fish: {
          虹鳟: 2,
          赤魟: 2,
          鳇鱼: 2,
        },
      },
      {
        ...DEFAULT_FISHING_PROFIT_SETTINGS,
        soupScope: 'all_eligible',
        soupTier: 'skilled', // 1.15x
      },
    );

    expect(result.soupPotCount).toBe(1);
    expect(result.cookedFishCount).toBe(2);
    expect(result.directSoldFishCount).toBe(4);
    expect(result.soupNetGainWeighted).toBeCloseTo(2 * 39.75 * 0.15, 6);
  });

  it('handles radiant fish policy (keep vs sell_star3) and unidentified catches cleanly', () => {
    const kept = estimateFishingProfit({
      fish: { 红月雷龙: 2, 未知鱼种: 3 },
      radiantFish: { 红月雷龙: 1 },
      unidentifiedCatches: 4,
    });
    expect(kept.excludedRadiantCount).toBe(1);
    expect(kept.pricedCount).toBe(1);
    expect(kept.unpricedCount).toBe(7); // 3 unknown + 4 unidentified
    expect(kept.directWeighted).toBeCloseTo(188.1, 6);

    const soldStar3 = estimateFishingProfit(
      {
        fish: { 红月雷龙: 2 },
        radiantFish: { 红月雷龙: 1 },
      },
      {
        ...DEFAULT_FISHING_PROFIT_SETTINGS,
        radiantPolicy: 'sell_star3',
        soupScope: 'all_eligible',
      },
    );
    // 1 regular (188.1) + 1 radiant at 3-star (234), neither paired into a 2-fish pot since only 1 regular
    expect(soldStar3.excludedRadiantCount).toBe(0);
    expect(soldStar3.pricedCount).toBe(2);
    expect(soldStar3.soupPotCount).toBe(0);
    expect(soldStar3.directWeighted).toBeCloseTo(188.1 + 234, 6);
  });

  it('guards short durations in hourly coin calculation and persists settings safely', () => {
    expect(calcCoinsPerHour(500, 29)).toBe(0);
    expect(calcCoinsPerHour(500, 1800)).toBe(1000);

    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, val: string) => {
        store.set(key, val);
      },
    });

    const custom = {
      starWeights: { star1: 50, star2: 35, star3: 15 },
      soupTier: 'custom' as const,
      customSoupMultiplier: 1.25,
      soupScope: 'all_eligible' as const,
      radiantPolicy: 'sell_star3' as const,
    };
    saveFishingProfitSettings(custom);
    expect(loadFishingProfitSettings()).toEqual(custom);

    store.set(FISHING_PROFIT_STORAGE_KEY, '{invalid-json');
    expect(loadFishingProfitSettings()).toEqual(DEFAULT_FISHING_PROFIT_SETTINGS);
  });
});
