/** 种花看板与排阵计算器共用的库存和配方判定。 */
import {
  FLOWER_FAMILIES,
  FLOWER_RECIPES,
  flowerKey,
  getFamilyColorTiers,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerRecipe,
} from './flowerHybrid';

export type FlowerInventory = Record<string, number>;
export const FLOWER_INVENTORY_KEY = 'maapetit-flower-inventory-v1';
export const KNOWN_FLOWER_KEYS = new Set(FLOWER_FAMILIES.flatMap(({ id }) =>
  getFamilyColorTiers(id).map(({ color }) => flowerKey(id, color)),
));

export function clampQty(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(99, Math.trunc(value)));
}

export function readInventory(): FlowerInventory {
  try {
    const raw = localStorage.getItem(FLOWER_INVENTORY_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next: FlowerInventory = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!KNOWN_FLOWER_KEYS.has(key) || typeof value !== 'number') continue;
      const qty = clampQty(value);
      if (qty > 0) next[key] = qty;
    }
    return next;
  } catch {
    return {};
  }
}

function hasParents({ family, parentA, parentB }: FlowerRecipe, inventory: FlowerInventory) {
  const a = inventory[flowerKey(family, parentA)] ?? 0;
  return parentA === parentB ? a >= 2 : a >= 1 && (inventory[flowerKey(family, parentB)] ?? 0) >= 1;
}

/** 保留所有已选亲本的库存显示，只把当前有足够亲本的配方交给求解器。 */
export function getInventoryLayoutInputs(recipes: readonly FlowerRecipe[], inventory: FlowerInventory) {
  const colorCounts: Partial<Record<FlowerColorId, number>> = {};
  for (const { family, parentA, parentB } of recipes) {
    colorCounts[parentA] = inventory[flowerKey(family, parentA)] ?? 0;
    colorCounts[parentB] = inventory[flowerKey(family, parentB)] ?? 0;
  }
  return { colorCounts, recipes: recipes.filter(recipe => hasParents(recipe, inventory)) };
}

export interface BreedRecommendation {
  /** 去重键：family:父本+母本->子代 */
  id: string;
  family: FlowerFamilyId;
  parentA: FlowerColorId;
  parentB: FlowerColorId;
  result: FlowerColorId;
  /** 自交：两个父本是同一个颜色，需要持有 2 朵 */
  selfCross: boolean;
  recipe: FlowerRecipe;
}

/**
 * 按库存算出可执行的杂交组合。
 *
 * 规则：两个父本各消耗 1 朵；自交需要同一颜色持有 2 朵。数量不够的组合不出现。
 */
export function buildBreedRecommendations(inventory: FlowerInventory): BreedRecommendation[] {
  const seen = new Set<string>();
  const list: BreedRecommendation[] = [];
  for (const recipe of FLOWER_RECIPES) {
    if (!hasParents(recipe, inventory)) continue;
    const selfCross = recipe.parentA === recipe.parentB;
    const id = `${recipe.family}:${recipe.parentA}+${recipe.parentB}->${recipe.result}`;
    if (seen.has(id)) continue;
    seen.add(id);
    list.push({
      id,
      family: recipe.family,
      parentA: recipe.parentA,
      parentB: recipe.parentB,
      result: recipe.result,
      selfCross,
      recipe,
    });
  }
  return list;
}
