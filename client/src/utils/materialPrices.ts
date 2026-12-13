/**
 * 《星布谷地》（Petit Planet）全量材料价格目录与料理槽位材料价计算引擎。
 *
 * 数据源（与 Python/Rust 端共享同一份 JSON）：
 * - `resource/data/material_prices.json`：616 条材料的回收价（生物含 1/2/3 星三档）与商店购买价；
 * - `resource/data/cooking_ingredients.json`：49 个槽位标签的显式「做菜可用食材表」。
 *
 * 料理槽位材料价口径（取合规候选中的最低价，不取均值）：
 * - 普通档槽位走做菜可用食材表：采摘材料 + 基础花优先；无采摘来源的标签（谷物、颜色蔬菜、
 *   具体作物等）回退普通培育作物；鱼鲜类为全部普通 1 星成员；瘦小作物不计入；
 * - 紫/金槽位不走食材表，按材料目录严格取特优(q2)/顶级(q3)成员；
 * - 商店直售食材（肉/蛋/奶）按购买价（10 碎钱），其余按 1 星回收价。
 */

import rawMaterialPrices from '@resource-data/material_prices.json';
import rawCookingIngredients from '@resource-data/cooking_ingredients.json';
import type { IngredientId, IngredientSlot } from './cuisineRecipes';
import { matchesPinyinText } from './pinyinSearch';

export type MaterialCategory =
  | 'aquatic'
  | 'coastal'
  | 'terrestrial'
  | 'crop'
  | 'flower'
  | 'forage'
  | 'env_plant'
  | 'material';

/** 游戏内原始品质档：0=基础/瘦小/普通生物，1=普通作物/进阶花/常规材料，2=特优(紫)，3=顶级(金) */
export type MaterialQuality = 0 | 1 | 2 | 3;

export type MaterialStar = 1 | 2 | 3;

export interface MaterialPriceEntry {
  readonly id: number;
  readonly name: string;
  readonly category: MaterialCategory;
  readonly quality: MaterialQuality;
  /** 回收价（碎钱）：无星级材料为 [基础价]，生物类为 [1星, 2星, 3星] */
  readonly sellPrices: readonly [number] | readonly [number, number, number];
  /** 商店购买价（碎钱），仅肉/蛋/奶等商店直售材料有值 */
  readonly buyPrice?: number;
  /** 可匹配的料理槽位标签 ID（与 cuisineRecipes.ts 的 IngredientId 对齐） */
  readonly cookingTags?: readonly IngredientId[];
  /** 中文名无声调全拼（小写，用于搜索） */
  readonly pinyin: string;
  /** 中文名拼音首字母串（小写，用于搜索） */
  readonly pinyinInitials: string;
}

/** 单道菜的用户自定义槽位选择：槽位下标（字符串键） -> 材料 ID */
export type SlotSelections = Record<string, number>;

/** 全部菜品的自定义选择：菜谱 id -> 槽位选择 */
export type RecipeSlotSelections = Record<string, SlotSelections>;

interface RawMaterialPricesFile {
  readonly version: string;
  readonly items: readonly MaterialPriceEntry[];
}

export interface SlotPriceDetail {
  readonly slot: IngredientSlot;
  readonly candidates: readonly MaterialPriceEntry[];
  /** 本槽位计入的材料价（合规候选最低价） */
  readonly price: number | null;
  readonly minPrice: number | null;
  readonly maxPrice: number | null;
}

export interface RecipeMaterialCostResult {
  readonly total: number | null;
  readonly slots: readonly SlotPriceDetail[];
}

const dataset = rawMaterialPrices as unknown as RawMaterialPricesFile;

export const MATERIAL_PRICES_VERSION: string = dataset.version;

export const MATERIAL_PRICES: ReadonlyArray<MaterialPriceEntry> = dataset.items;

interface RawCookingIngredientsFile {
  readonly version: string;
  readonly slots: Readonly<Record<string, { readonly materialIds: readonly number[] }>>;
}

const cookingTable = rawCookingIngredients as unknown as RawCookingIngredientsFile;

export const COOKING_INGREDIENTS_VERSION: string = cookingTable.version;

const MATERIAL_BY_ID = new Map<number, MaterialPriceEntry>(
  MATERIAL_PRICES.map((entry) => [entry.id, entry]),
);

const MATERIAL_BY_NAME = new Map<string, MaterialPriceEntry>(
  MATERIAL_PRICES.map((entry) => [entry.name, entry]),
);

const COOKABLE_MATERIALS: ReadonlyArray<{
  entry: MaterialPriceEntry;
  tags: ReadonlySet<IngredientId>;
}> = MATERIAL_PRICES.filter((e) => e.cookingTags && e.cookingTags.length > 0).map((entry) => ({
  entry,
  tags: new Set(entry.cookingTags),
}));

/** 按游戏物品 ID 查询材料价格条目 */
export function getMaterialById(id: number): MaterialPriceEntry | undefined {
  return MATERIAL_BY_ID.get(id);
}

/** 按中文名称查询材料价格条目 */
export function getMaterialByName(name: string): MaterialPriceEntry | undefined {
  return MATERIAL_BY_NAME.get(name);
}

/** 获取指定星级的回收价（碎钱）；无星级材料忽略星级返回基础回收价 */
export function getMaterialSellPrice(
  entry: MaterialPriceEntry,
  star: MaterialStar = 1,
): number {
  if (entry.sellPrices.length === 3) {
    return entry.sellPrices[star - 1];
  }
  return entry.sellPrices[0];
}

/**
 * 获取料理计算口径下的材料单价（碎钱）：
 * - 商店直售食材（肉/蛋/奶）按购买价（10 碎钱）
 * - 其余材料按指定星级回收价（默认 1 星）
 */
export function getMaterialCookingCost(
  entry: MaterialPriceEntry,
  star: MaterialStar = 1,
): number {
  if (entry.buyPrice !== undefined) {
    return entry.buyPrice;
  }
  return getMaterialSellPrice(entry, star);
}

/** 做菜可用食材表：标签 -> 材料条目（按表内顺序，去重） */
const COOKING_SLOT_MATERIALS = new Map<IngredientId, readonly MaterialPriceEntry[]>(
  Object.entries(cookingTable.slots).map(([tag, def]) => {
    const entries: MaterialPriceEntry[] = [];
    for (const id of def.materialIds) {
      const entry = MATERIAL_BY_ID.get(id);
      if (entry) entries.push(entry);
    }
    return [tag as IngredientId, entries];
  }),
);

function minQualityOf(slot: IngredientSlot): MaterialQuality {
  if (slot.quality === 'gold') return 3;
  if (slot.quality === 'purple') return 2;
  return 0;
}

/** 按槽位**最低**品质要求筛选（紫槽接受特优与顶级，金槽仅顶级） */
function filterByMinQuality(slot: IngredientSlot): readonly MaterialPriceEntry[] {
  const minQuality = minQualityOf(slot);
  const matched: MaterialPriceEntry[] = [];
  for (const { entry, tags } of COOKABLE_MATERIALS) {
    if (entry.quality < minQuality) continue;
    if (slot.accepts.some((id) => tags.has(id))) {
      matched.push(entry);
    }
  }
  return matched;
}

// 槽位对象在菜谱数据中是稳定的模块常量，用 WeakMap 缓存计算结果，
// 避免每张卡片每次渲染重复扫描可烹饪材料表。
const SLOT_PRICING_CACHE = new WeakMap<IngredientSlot, readonly MaterialPriceEntry[]>();
const SLOT_CANDIDATE_CACHE = new WeakMap<IngredientSlot, readonly MaterialPriceEntry[]>();

/**
 * 槽位的默认计价候选（决定「不指定」时的最低价）：
 * - 普通档槽位取做菜可用食材表（多标签槽位取并集，采摘优先口径）；
 * - 紫/金槽位按材料目录取达到最低品质要求的成员（最低价仍落在紫档）。
 */
export function getSlotPricingMaterials(slot: IngredientSlot): readonly MaterialPriceEntry[] {
  const cached = SLOT_PRICING_CACHE.get(slot);
  if (cached) return cached;

  let result: readonly MaterialPriceEntry[];
  if (slot.quality !== 'normal') {
    // 紫/金槽的计价候选与下拉候选是同一集合
    result = getSlotCandidateMaterials(slot);
  } else {
    const merged: MaterialPriceEntry[] = [];
    const seen = new Set<number>();
    for (const id of slot.accepts) {
      for (const entry of COOKING_SLOT_MATERIALS.get(id) ?? []) {
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          merged.push(entry);
        }
      }
    }
    result = merged;
  }
  SLOT_PRICING_CACHE.set(slot, result);
  return result;
}

/**
 * 槽位按游戏规则可放入的全部材料（用于选择下拉与自定义校验）：
 * 普通档槽位含所有品质档（含瘦小作物）；紫槽=特优及以上；金槽=顶级。
 */
export function getSlotCandidateMaterials(slot: IngredientSlot): readonly MaterialPriceEntry[] {
  const cached = SLOT_CANDIDATE_CACHE.get(slot);
  if (cached) return cached;

  let result: readonly MaterialPriceEntry[];
  if (slot.quality !== 'normal') {
    result = filterByMinQuality(slot);
  } else {
    const matched: MaterialPriceEntry[] = [];
    for (const { entry, tags } of COOKABLE_MATERIALS) {
      if (slot.accepts.some((id) => tags.has(id))) {
        matched.push(entry);
      }
    }
    result = matched;
  }
  SLOT_CANDIDATE_CACHE.set(slot, result);
  return result;
}

/** 按中文名 / 全拼 / 拼音首字母 / 中拼混输（不区分大小写、包含匹配）过滤材料列表 */
export function searchMaterials(
  query: string,
  pool: readonly MaterialPriceEntry[] = MATERIAL_PRICES,
): readonly MaterialPriceEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return pool;
  return pool.filter(
    (m) =>
      m.name.includes(q) ||
      m.pinyin.includes(q) ||
      m.pinyinInitials.includes(q) ||
      matchesPinyinText(m.name, q),
  );
}

/**
 * 计算单个料理槽位的材料价明细：
 * - 指定 selectedId 时直接取该材料单价（候选即该材料，用于悬停列举）；
 *   只接受该槽下拉候选内的材料，越界/错槽的脏数据回退为最低价；
 * - 未指定时取合规候选中的最低价。
 */
export function getSlotMaterialPrice(
  slot: IngredientSlot,
  selectedId?: number | null,
): SlotPriceDetail {
  if (selectedId != null) {
    const entry = getSlotCandidateMaterials(slot).find((m) => m.id === selectedId);
    if (entry) {
      const value = getMaterialCookingCost(entry);
      return {
        slot,
        candidates: [entry],
        price: value,
        minPrice: value,
        maxPrice: value,
      };
    }
  }
  const candidates = getSlotPricingMaterials(slot);
  if (candidates.length === 0) {
    return { slot, candidates, price: null, minPrice: null, maxPrice: null };
  }
  let minPrice = Infinity;
  let maxPrice = -Infinity;
  for (const entry of candidates) {
    const value = getMaterialCookingCost(entry);
    if (value < minPrice) minPrice = value;
    if (value > maxPrice) maxPrice = value;
  }
  return { slot, candidates, price: minPrice, minPrice, maxPrice };
}

/**
 * 计算整道食谱所有槽位的材料价之和。
 * selections 为用户自定义槽位选择（槽位下标 -> 材料 ID），被指定的槽位取该材料单价，其余取最低价。
 * 无固定槽位的料理（神秘料理 / 奇迹盛宴）返回 total: null。
 */
export function calculateRecipeMaterialCost(
  ingredients: readonly IngredientSlot[],
  selections?: SlotSelections,
): RecipeMaterialCostResult {
  if (ingredients.length === 0) {
    return { total: null, slots: [] };
  }
  const slots = ingredients.map((slot, index) => {
    const selectedId = selections ? selections[index] : undefined;
    return getSlotMaterialPrice(slot, selectedId != null ? selectedId : null);
  });
  let total = 0;
  for (const detail of slots) {
    if (detail.price === null) {
      return { total: null, slots };
    }
    total += detail.price;
  }
  return { total, slots };
}
