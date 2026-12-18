/** 种花看板与排阵计算器共用的库存和配方判定。 */
import {
  FLOWER_FAMILIES,
  FLOWER_RECIPES,
  flowerKey,
  getFamilyColorTiers,
  getFlowerIconName,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerRecipe,
} from './flowerHybrid';
import { getFlowerDisplayName } from './flowerLabels';

export type FlowerInventory = Record<string, number>;
export const MAX_FLOWER_STOCK = 99;
export const FLOWER_INVENTORY_KEY = 'maapetit-flower-inventory-v1';
export const KNOWN_FLOWER_KEYS = new Set(FLOWER_FAMILIES.flatMap(({ id }) =>
  getFamilyColorTiers(id).map(({ color }) => flowerKey(id, color)),
));

export function clampQty(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_FLOWER_STOCK, Math.trunc(value)));
}

export function updateFlowerStock(
  inventory: FlowerInventory, family: FlowerFamilyId, color: FlowerColorId, value: number,
): FlowerInventory {
  const key = flowerKey(family, color);
  const qty = clampQty(value);
  if ((inventory[key] ?? 0) === qty) return inventory;
  const next = { ...inventory };
  if (qty === 0) delete next[key];
  else next[key] = qty;
  return next;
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

/** Use the same language-independent names for both scanning and placing flowers. */
export function mergeFlowerScan(inventory: FlowerInventory, counts: Record<string, unknown>) {
  const next = { ...inventory };
  const capped: string[] = [];
  let matched = 0;
  for (const { id } of FLOWER_FAMILIES) {
    for (const { color } of getFamilyColorTiers(id)) {
      const name = getFlowerIconName(id, color);
      const qty = counts[name];
      if (typeof qty !== 'number' || !Number.isSafeInteger(qty) || qty <= 0) continue;
      next[flowerKey(id, color)] = clampQty(qty);
      if (qty > MAX_FLOWER_STOCK) capped.push(`${getFlowerDisplayName(id, color)} ×${qty}`);
      matched++;
    }
  }
  return { next, matched, capped };
}

function hasParents({ parentA, parentB }: FlowerRecipe, a: number, b: number) {
  return parentA === parentB ? a >= 2 : a >= 1 && b >= 1;
}

type ParentCounts = Partial<Record<FlowerColorId, number>>;

/** 看板改过的花色以最新库存为准，保留其余试算值（包括 0）。 */
export function syncParentDraft(
  family: FlowerFamilyId, parents: readonly FlowerColorId[], draft: ParentCounts,
  previous: FlowerInventory, next: FlowerInventory,
) {
  const changed = (color: FlowerColorId) => {
    const key = flowerKey(family, color);
    return previous[key] !== next[key];
  };
  const overrides = (Object.keys(draft) as FlowerColorId[]).filter(changed);
  const remaining = overrides.length ? { ...draft } : draft;
  for (const color of overrides) delete remaining[color];
  return { affectsPlan: parents.some(changed), remaining };
}

/** 只预览当前可见亲本。任一数量超限时，不生成可保存的库存。 */
export function getParentStockUpdate(
  inventory: FlowerInventory, family: FlowerFamilyId, visible: ParentCounts,
) {
  let pending = inventory;
  for (const color of Object.keys(visible) as FlowerColorId[]) {
    const count = visible[color]!;
    if (count > MAX_FLOWER_STOCK) return { pending: null, exceedsStockLimit: true };
    pending = updateFlowerStock(pending, family, color, count);
  }
  return { pending: pending === inventory ? null : pending, exceedsStockLimit: false };
}

/** 输入区保留全部亲本，求解器只接收满足数量要求的配方和对应亲本。 */
export function getInventoryLayoutInputs(
  recipes: readonly FlowerRecipe[],
  inventory: FlowerInventory,
  draft: ParentCounts = {},
  limit = Infinity,
) {
  const displayCounts: ParentCounts = {};
  const editedCounts: ParentCounts = {};
  const cappedStock = new Map<FlowerColorId, number>();
  const colorCounts: ParentCounts = {};
  const available: FlowerRecipe[] = [];
  const missing: FlowerRecipe[] = [];
  const count = (family: FlowerFamilyId, color: FlowerColorId) => {
    const stock = inventory[flowerKey(family, color)] ?? 0;
    const value = Math.min(limit, draft[color] ?? stock);
    if (draft[color] === undefined && stock > limit) cappedStock.set(color, stock);
    // 上限只约束试算，未手动修改的库存不能因截断而被写回。
    if (draft[color] !== undefined && draft[color] !== stock) editedCounts[color] = value;
    return value;
  };
  for (const recipe of recipes) {
    const { family, parentA, parentB } = recipe;
    const a = count(family, parentA);
    const b = count(family, parentB);
    displayCounts[parentA] = a;
    displayCounts[parentB] = b;
    if (!hasParents(recipe, a, b)) {
      missing.push(recipe);
      continue;
    }
    available.push(recipe);
    colorCounts[parentA] = a;
    colorCounts[parentB] = b;
  }
  return { displayCounts, editedCounts, cappedStock, colorCounts, recipes: available, missing };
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
    const { family, parentA, parentB } = recipe;
    const a = inventory[flowerKey(family, parentA)] ?? 0;
    const b = inventory[flowerKey(family, parentB)] ?? 0;
    if (!hasParents(recipe, a, b)) continue;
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
