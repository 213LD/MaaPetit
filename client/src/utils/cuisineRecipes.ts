/**
 * 《星布谷地》（Petit Planet）料理食谱数据、体力性价比与手头食材反查引擎。
 *
 * 收录全量 165 道料理（简单菜 / 招牌菜 / 宴客菜 / 自由烹饪 / 秘制菜 / 奇迹盛宴 / 神秘料理），涵盖：
 * - 厨具分类：煮锅、烤箱、榨汁机及随原菜/特殊触发
 * - 恢复力气（体力）、按各槽位合规候选最低价之和计算的菜品材料价及力气/碎钱性价比
 * - 劳作与探索增益 Buff：钓鱼之力、轻盈潜行、大力敲伐、大力播洒、快速翻土、快乐传递及神秘的味道
 * - 手头食材反查（支持父类隐含匹配与普通/特优/顶级品质模式）
 */

import i18n from '@/i18n';
import recipeData from '@resource-data/cuisine_recipes.json';
import { isVietnameseLanguage, localizedPackName, matchesHandbookQuery, vietnameseName } from './handbook';
import { EXTRA_COOKING_LOCALES, resolveExtraCookingLocale, type CookingLocaleTables } from './cuisineRecipesLocales';
import {
  calculateRecipeMaterialCost,
  type RecipeSlotSelections,
  type SlotPriceDetail,
  type SlotSelections,
} from './materialPrices';
import {
  EN_APPLIANCE_LABELS,
  EN_BUFF_FAMILIES,
  EN_BUFF_LABELS,
  EN_CATEGORY_LABELS,
  EN_DETAIL_NOTES,
  EN_NOTES,
  EN_PANTRY_GROUPS,
  EN_PANTRY_OPTION_LABELS,
  EN_PANTRY_PRESETS,
  EN_QUALITY_LABELS,
  EN_RECIPE_NAMES,
  EN_SLOT_LABELS,
  EN_TAG_LABELS,
} from './cuisineRecipesEn';
import {
  VI_APPLIANCE_LABELS,
  VI_BUFF_FAMILIES,
  VI_BUFF_LABELS,
  VI_CATEGORY_LABELS,
  VI_DETAIL_NOTES,
  VI_NOTES,
  VI_PANTRY_GROUPS,
  VI_PANTRY_OPTION_LABELS,
  VI_PANTRY_PRESETS,
  VI_QUALITY_LABELS,
  VI_SLOT_LABELS,
  VI_TAG_LABELS,
} from './cuisineRecipesVi';

export type CookingApplianceId = 'pot' | 'oven' | 'juicer' | 'any';

export type DishCategoryId =
  | 'simple'
  | 'signature'
  | 'banquet'
  | 'free'
  | 'secret'
  | 'miracle'
  | 'mysterious';

export type DishQuality = 'normal' | 'purple' | 'gold';

export type IngredientQuality = 'normal' | 'purple' | 'gold';

export type BuffFamilyId =
  | 'fishing'
  | 'stealth'
  | 'chop'
  | 'sow'
  | 'till'
  | 'happy'
  | 'mystery'
  | 'none';

export type BuffTier = 1 | 2 | 3;

export type IngredientId =
  | 'any_fish'
  | 'freshwater_fish'
  | 'sea_fish'
  | 'any_seafood'
  | 'shrimp'
  | 'crab'
  | 'shellfish'
  | 'lobster'
  | 'sea_urchin'
  | 'any_grain'
  | 'wheat'
  | 'rice'
  | 'milk'
  | 'egg'
  | 'meat'
  | 'any_veg'
  | 'red_veg'
  | 'green_veg'
  | 'yellow_veg'
  | 'tomato'
  | 'carrot'
  | 'potato'
  | 'cucumber'
  | 'cabbage'
  | 'chili'
  | 'garlic'
  | 'eggplant'
  | 'corn'
  | 'bamboo_shoot'
  | 'mushroom'
  | 'any_fruit'
  | 'red_fruit'
  | 'green_fruit'
  | 'yellow_fruit'
  | 'blue_fruit'
  | 'apple'
  | 'strawberry'
  | 'melon'
  | 'pineapple'
  | 'mango'
  | 'avocado'
  | 'cactus_fruit'
  | 'plum'
  | 'blueberry'
  | 'dragon_fruit'
  | 'passion_fruit'
  | 'flower'
  | 'veg_dish'
  | 'meat_dish';

export type PantryGroupId = 'fish' | 'seafood' | 'grain_dairy' | 'vegetable' | 'fruit_flower';

export type PantryQualityMode = 'ignore' | 'normal_only' | 'up_to_purple';

export type RecipeSortMode = 'default' | 'stamina_desc' | 'efficiency_desc' | 'price_desc';

export interface IngredientSlot {
  /** 该槽位接受的任意一种食材或类别 ID */
  accepts: IngredientId[];
  /** 面向用户的槽位展示名 */
  label: string;
  /** 最低品质要求（普通 / 特优紫 / 顶级金） */
  quality: IngredientQuality;
  /** 是否为泛类别槽位（如蔬菜类、鱼类） */
  isCategory: boolean;
}

export interface CuisineRecipe {
  id: string;
  name: string;
  category: DishCategoryId;
  appliance: CookingApplianceId;
  quality: DishQuality;
  /** 恢复力气数值 */
  stamina: number | null;
  ingredients: IngredientSlot[];
  tags: string[];
  buffFamily: BuffFamilyId;
  buffTier: BuffTier | null;
  buffLabel: string;
  /** 增益触发概率（百分比，如 25 / 30 / 40 / 100；无概率型词条为 null） */
  buffChance: number | null;
  note: string;
}

export interface PantryOption {
  id: IngredientId;
  label: string;
  group: PantryGroupId;
  isCategory?: boolean;
  /** 拥有该食材时自动满足的父类/泛类标签 */
  implies: IngredientId[];
}

export interface PantryPreset {
  id: string;
  label: string;
  description: string;
  ingredients: IngredientId[];
  qualityMode: PantryQualityMode;
}

export interface RecipeFilterOptions {
  query?: string;
  appliance?: CookingApplianceId | 'all';
  category?: DishCategoryId | 'all';
  buffFamily?: BuffFamilyId | 'all';
  quality?: DishQuality | 'all';
  zeroRareOnly?: boolean;
  sortBy?: RecipeSortMode;
  /** 用户自定义槽位选择（影响材料价与性价比排序） */
  slotSelections?: RecipeSlotSelections;
}

export interface PantryMatchResult {
  craftable: CuisineRecipe[];
  almostReady: Array<{
    recipe: CuisineRecipe;
    missingSlots: IngredientSlot[];
  }>;
}

/** 旧版本曾使用的菜名 ID 到公测正式名称的迁移映射，防止已有本地收集记录丢失 */
export const LEGACY_RECIPE_ID_MAP: Readonly<Record<string, string>> = {
  '恬恬莓米酿': '恬恬米果酿',
  '绵密麦奶': '绵绵麦奶',
  '菠香烤鱼串': '菠香煨鱼串',
  '甜瓜花茶': '甜瓜珍色花茶',
  '梦幻双色升鱼宴': '梦幻双色升鱼筵',
  '田园蔬烩披萨': '田园蔬荟披萨',
  '水果烤虾拼盘': '梦幻水果烤虾拼盘',
  '梦幻仙凤龙虾锅': '鲜风龙虾锅',
  '方便露营烤鱼': '露营方便烤鱼',
};

export const COOKING_APPLIANCES: ReadonlyArray<{ id: CookingApplianceId; label: string }> = [
  { id: 'pot', label: '煮锅' },
  { id: 'oven', label: '烤箱' },
  { id: 'juicer', label: '榨汁机' },
  { id: 'any', label: '不限 / 特殊' },
];

export const DISH_CATEGORIES: ReadonlyArray<{ id: DishCategoryId; label: string; hint: string }> = [
  { id: 'simple', label: '简单菜', hint: '2 份食材，门槛低、适合日常回体续航' },
  { id: 'signature', label: '招牌菜', hint: '3 份食材，中阶高回体与一至三阶增益' },
  { id: 'banquet', label: '宴客菜', hint: '4 份食材，高回复力气与二至三阶强力增益' },
  { id: 'free', label: '自由烹饪', hint: '任意 2 份素/荤食材即出什锦，挂机零食谱自给' },
  { id: 'secret', label: '秘制菜', hint: '友邻秘方、生日赠礼或活动/任务解锁的专属食谱' },
  { id: 'miracle', label: '奇迹盛宴', hint: '烹饪 Lv.4 后制作对应类型菜肴概率变身，回复 +180 力气' },
  { id: 'mysterious', label: '神秘料理', hint: '无固定食材，异常或特殊搭配产出的趣味料理' },
];

export const DISH_QUALITIES: ReadonlyArray<{ id: DishQuality; label: string; short: string }> = [
  { id: 'normal', label: '蓝色品质', short: '蓝色' },
  { id: 'purple', label: '紫色品质', short: '紫色' },
  { id: 'gold', label: '金色品质', short: '金色' },
];

export const BUFF_FAMILIES: ReadonlyArray<{
  id: BuffFamilyId;
  label: string;
  summary: string;
}> = [
  { id: 'fishing', label: '钓鱼之力', summary: '提升钓鱼手感和咬钩/拉杆容错，适合海岸与街市钓鱼' },
  { id: 'stealth', label: '轻盈潜行', summary: '潜行时不易惊动生物，适合赶海与捕虫' },
  { id: 'chop', label: '大力敲伐', summary: '提升砍树、敲矿等采集敲伐效率' },
  { id: 'sow', label: '大力播洒', summary: '提升农田播种、浇水与照料效率' },
  { id: 'till', label: '快速翻土', summary: '加快开垦与翻土节奏，适合大片种田' },
  { id: 'happy', label: '快乐传递', summary: '赠送有趣的食物给他人可恢复体力并共享部分效果' },
  { id: 'mystery', label: '神秘的味道', summary: '神秘料理附带的趣味负面状态（持续 180 秒，上厕所可缓解）' },
  { id: 'none', label: '纯回体', summary: '专注回复力气，常用于日常挂机自动吃食物' },
];

export const PANTRY_GROUPS: ReadonlyArray<{ id: PantryGroupId; label: string }> = [
  { id: 'fish', label: '鱼类（钓鱼）' },
  { id: 'seafood', label: '海鲜（赶海）' },
  { id: 'grain_dairy', label: '谷物与蛋奶肉' },
  { id: 'vegetable', label: '蔬菜与菌菇' },
  { id: 'fruit_flower', label: '水果与鲜花' },
];

export const PANTRY_OPTIONS: ReadonlyArray<PantryOption> = [
  // 鱼类
  { id: 'any_fish', label: '任意鱼类', group: 'fish', isCategory: true, implies: ['meat_dish'] },
  { id: 'freshwater_fish', label: '淡水鱼', group: 'fish', isCategory: true, implies: ['any_fish', 'meat_dish'] },
  { id: 'sea_fish', label: '海鱼', group: 'fish', isCategory: true, implies: ['any_fish', 'meat_dish'] },
  // 海鲜
  { id: 'any_seafood', label: '任意海鲜', group: 'seafood', isCategory: true, implies: ['meat_dish'] },
  { id: 'shrimp', label: '虾类', group: 'seafood', isCategory: true, implies: ['any_seafood', 'meat_dish'] },
  { id: 'crab', label: '蟹类', group: 'seafood', isCategory: true, implies: ['any_seafood', 'meat_dish'] },
  { id: 'shellfish', label: '贝类', group: 'seafood', isCategory: true, implies: ['any_seafood', 'meat_dish'] },
  { id: 'lobster', label: '龙虾', group: 'seafood', implies: ['any_seafood', 'meat_dish'] },
  { id: 'sea_urchin', label: '海胆', group: 'seafood', implies: ['any_seafood', 'meat_dish'] },
  // 谷物与蛋奶肉
  { id: 'any_grain', label: '任意谷物', group: 'grain_dairy', isCategory: true, implies: ['veg_dish'] },
  { id: 'wheat', label: '小麦', group: 'grain_dairy', implies: ['any_grain', 'veg_dish'] },
  { id: 'rice', label: '水稻', group: 'grain_dairy', implies: ['any_grain', 'veg_dish'] },
  { id: 'milk', label: '奶', group: 'grain_dairy', implies: ['veg_dish'] },
  { id: 'egg', label: '蛋', group: 'grain_dairy', implies: ['meat_dish'] },
  { id: 'meat', label: '肉', group: 'grain_dairy', implies: ['meat_dish'] },
  // 蔬菜与菌菇
  { id: 'any_veg', label: '任意蔬菜', group: 'vegetable', isCategory: true, implies: ['veg_dish'] },
  { id: 'red_veg', label: '红色蔬菜', group: 'vegetable', isCategory: true, implies: ['any_veg', 'veg_dish'] },
  { id: 'green_veg', label: '绿色蔬菜', group: 'vegetable', isCategory: true, implies: ['any_veg', 'veg_dish'] },
  { id: 'yellow_veg', label: '黄色蔬菜', group: 'vegetable', isCategory: true, implies: ['any_veg', 'veg_dish'] },
  { id: 'tomato', label: '番茄', group: 'vegetable', implies: ['red_veg', 'any_veg', 'veg_dish'] },
  { id: 'carrot', label: '胡萝卜', group: 'vegetable', implies: ['any_veg', 'veg_dish'] },
  { id: 'potato', label: '土豆', group: 'vegetable', implies: ['yellow_veg', 'any_veg', 'veg_dish'] },
  { id: 'cucumber', label: '黄瓜', group: 'vegetable', implies: ['green_veg', 'any_veg', 'veg_dish'] },
  { id: 'cabbage', label: '卷心菜', group: 'vegetable', implies: ['green_veg', 'any_veg', 'veg_dish'] },
  { id: 'chili', label: '辣椒', group: 'vegetable', implies: ['red_veg', 'any_veg', 'veg_dish'] },
  { id: 'garlic', label: '大蒜', group: 'vegetable', implies: ['any_veg', 'veg_dish'] },
  { id: 'eggplant', label: '茄子', group: 'vegetable', implies: ['any_veg', 'veg_dish'] },
  { id: 'corn', label: '玉米', group: 'vegetable', implies: ['yellow_veg', 'any_veg', 'veg_dish'] },
  { id: 'bamboo_shoot', label: '竹笋', group: 'vegetable', implies: ['green_veg', 'any_veg', 'veg_dish'] },
  { id: 'mushroom', label: '蘑菇', group: 'vegetable', isCategory: true, implies: ['veg_dish'] },
  // 水果与鲜花
  { id: 'any_fruit', label: '任意水果', group: 'fruit_flower', isCategory: true, implies: ['veg_dish'] },
  { id: 'red_fruit', label: '红色水果', group: 'fruit_flower', isCategory: true, implies: ['any_fruit', 'veg_dish'] },
  { id: 'green_fruit', label: '绿色水果', group: 'fruit_flower', isCategory: true, implies: ['any_fruit', 'veg_dish'] },
  { id: 'yellow_fruit', label: '黄色水果', group: 'fruit_flower', isCategory: true, implies: ['any_fruit', 'veg_dish'] },
  { id: 'blue_fruit', label: '蓝色水果', group: 'fruit_flower', isCategory: true, implies: ['any_fruit', 'veg_dish'] },
  { id: 'apple', label: '苹果', group: 'fruit_flower', implies: ['red_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'strawberry', label: '草莓', group: 'fruit_flower', implies: ['red_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'dragon_fruit', label: '火龙果', group: 'fruit_flower', implies: ['red_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'melon', label: '甜瓜', group: 'fruit_flower', implies: ['green_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'pineapple', label: '菠萝', group: 'fruit_flower', implies: ['yellow_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'mango', label: '芒果', group: 'fruit_flower', implies: ['yellow_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'avocado', label: '牛油果', group: 'fruit_flower', implies: ['green_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'cactus_fruit', label: '仙人掌果', group: 'fruit_flower', implies: ['red_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'plum', label: '李子', group: 'fruit_flower', implies: ['any_fruit', 'veg_dish'] },
  { id: 'blueberry', label: '蓝莓', group: 'fruit_flower', implies: ['blue_fruit', 'any_fruit', 'veg_dish'] },
  { id: 'passion_fruit', label: '百香果', group: 'fruit_flower', implies: ['any_fruit', 'veg_dish'] },
  { id: 'flower', label: '鲜花', group: 'fruit_flower', isCategory: true, implies: ['veg_dish'] },
];

export const QUICK_PANTRY_PRESETS: ReadonlyArray<PantryPreset> = [
  {
    id: 'fishing_loop',
    label: '钓鱼巡逻自给',
    description: '仅用普通鱼获即可做出的挂机补给菜（零稀有材料）',
    ingredients: ['any_fish', 'freshwater_fish', 'sea_fish'],
    qualityMode: 'normal_only',
  },
  {
    id: 'beachcombing_loop',
    label: '赶海巡逻自给',
    description: '仅用普通海鲜/虾蟹贝即可做出的体力补给菜',
    ingredients: ['any_seafood', 'shrimp', 'crab', 'shellfish', 'lobster', 'sea_urchin'],
    qualityMode: 'normal_only',
  },
  {
    id: 'fishing_plus_farm',
    label: '鱼获 + 常见作物',
    description: '钓鱼搭配小麦/水稻/番茄，解锁钓鱼之力与高性价比主食',
    ingredients: ['any_fish', 'freshwater_fish', 'sea_fish', 'wheat', 'rice', 'tomato', 'any_veg'],
    qualityMode: 'up_to_purple',
  },
  {
    id: 'farm_basics',
    label: '农田基础作物',
    description: '仅普通谷物、常见蔬果与蘑菇可做的日常料理',
    ingredients: ['wheat', 'rice', 'tomato', 'carrot', 'potato', 'cucumber', 'any_veg', 'any_fruit', 'mushroom'],
    qualityMode: 'normal_only',
  },
];

const PANTRY_OPTION_MAP: ReadonlyMap<IngredientId, PantryOption> = new Map(
  PANTRY_OPTIONS.map((opt) => [opt.id, opt]),
);

const SEARCH_SYNONYM_MAP: Readonly<Record<string, string>> = {
  '水稻': '稻米',
  '淡水鱼': '河鱼',
};

export const CUISINE_RECIPES: ReadonlyArray<CuisineRecipe> = recipeData as ReadonlyArray<CuisineRecipe>;

function isZhLocale(): boolean {
  return (i18n.language || '').toLowerCase().startsWith('zh');
}

function isViLocale(): boolean {
  return isVietnameseLanguage(i18n.language || '');
}

function extraCooking(): CookingLocaleTables | null {
  const loc = resolveExtraCookingLocale(i18n.language || 'zh-CN');
  return loc ? EXTRA_COOKING_LOCALES[loc] : null;
}

/** Official localized game name for a Chinese item/recipe name in the active UI language. */
function localizedGameName(zhName: string): string | undefined {
  const lang = i18n.language || 'zh-CN';
  if (isViLocale()) return vietnameseName(zhName);
  return localizedPackName(zhName, lang);
}

/** Vietnamese label from a community table, only when the UI is Vietnamese (falls back to English). */
function viLabel<K extends string, V>(table: Partial<Record<K, V>>, key: K): V | undefined {
  return isViLocale() ? table[key] : undefined;
}

export function getApplianceLabel(appliance: CookingApplianceId): string {
  const extra = extraCooking();
  if (extra) return extra.appliances[appliance] ?? appliance;
  if (!isZhLocale()) return (viLabel(VI_APPLIANCE_LABELS, appliance) ?? EN_APPLIANCE_LABELS[appliance]) ?? appliance;
  return COOKING_APPLIANCES.find((a) => a.id === appliance)?.label ?? appliance;
}

export function getCategoryLabel(category: DishCategoryId): string {
  const extra = extraCooking();
  if (extra) return extra.categories[category]?.label ?? category;
  if (!isZhLocale()) return (viLabel(VI_CATEGORY_LABELS, category) ?? EN_CATEGORY_LABELS[category])?.label ?? category;
  return DISH_CATEGORIES.find((c) => c.id === category)?.label ?? category;
}

export function getCategoryHint(category: DishCategoryId): string {
  const extra = extraCooking();
  if (extra) return extra.categories[category]?.hint ?? '';
  if (!isZhLocale()) return (viLabel(VI_CATEGORY_LABELS, category) ?? EN_CATEGORY_LABELS[category])?.hint ?? '';
  return DISH_CATEGORIES.find((c) => c.id === category)?.hint ?? '';
}

export function getQualityLabel(quality: DishQuality): string {
  const extra = extraCooking();
  if (extra) return extra.qualities[quality]?.short ?? quality;
  if (!isZhLocale()) return (viLabel(VI_QUALITY_LABELS, quality) ?? EN_QUALITY_LABELS[quality])?.short ?? quality;
  return DISH_QUALITIES.find((q) => q.id === quality)?.short ?? quality;
}

export function getBuffFamilyLabel(family: BuffFamilyId): string {
  const extra = extraCooking();
  if (extra) return extra.buffFamilies[family]?.label ?? family;
  if (!isZhLocale()) return (viLabel(VI_BUFF_FAMILIES, family) ?? EN_BUFF_FAMILIES[family])?.label ?? family;
  return BUFF_FAMILIES.find((b) => b.id === family)?.label ?? family;
}

export function getBuffFamilySummary(family: BuffFamilyId): string {
  const extra = extraCooking();
  if (extra) return extra.buffFamilies[family]?.summary ?? '';
  if (!isZhLocale()) return (viLabel(VI_BUFF_FAMILIES, family) ?? EN_BUFF_FAMILIES[family])?.summary ?? '';
  return BUFF_FAMILIES.find((b) => b.id === family)?.summary ?? '';
}

export function getPantryGroupLabel(group: PantryGroupId): string {
  const extra = extraCooking();
  if (extra) return extra.pantryGroups[group] ?? group;
  if (!isZhLocale()) return viLabel(VI_PANTRY_GROUPS, group) ?? EN_PANTRY_GROUPS[group] ?? group;
  return PANTRY_GROUPS.find((g) => g.id === group)?.label ?? group;
}

export function getPantryOptionLabel(option: PantryOption): string {
  const extra = extraCooking();
  if (extra) return localizedGameName(option.label) ?? extra.pantryOptions[option.id] ?? option.label;
  if (!isZhLocale()) return localizedGameName(option.label) ?? viLabel(VI_PANTRY_OPTION_LABELS, option.id) ?? EN_PANTRY_OPTION_LABELS[option.id] ?? option.label;
  return option.label;
}

export function getPantryPresetLabel(preset: PantryPreset): string {
  const extra = extraCooking();
  if (extra) return extra.pantryPresets[preset.id]?.label ?? preset.label;
  if (!isZhLocale()) return (viLabel(VI_PANTRY_PRESETS, preset.id) ?? EN_PANTRY_PRESETS[preset.id])?.label ?? preset.label;
  return preset.label;
}

export function getPantryPresetDescription(preset: PantryPreset): string {
  const extra = extraCooking();
  if (extra) return extra.pantryPresets[preset.id]?.description ?? preset.description;
  if (!isZhLocale()) return (viLabel(VI_PANTRY_PRESETS, preset.id) ?? EN_PANTRY_PRESETS[preset.id])?.description ?? preset.description;
  return preset.description;
}

export function getRecipeName(recipe: CuisineRecipe): string {
  const extra = extraCooking();
  if (extra) return localizedGameName(recipe.name) ?? EN_RECIPE_NAMES[recipe.name] ?? recipe.name;
  if (!isZhLocale()) return localizedGameName(recipe.name) ?? EN_RECIPE_NAMES[recipe.name] ?? recipe.name;
  return recipe.name;
}

export function getRecipeBuffLabel(recipe: CuisineRecipe): string {
  if (!recipe.buffLabel) return '';
  const extra = extraCooking();
  if (extra) return extra.buffLabels[recipe.buffLabel] ?? recipe.buffLabel;
  if (!isZhLocale()) return viLabel(VI_BUFF_LABELS, recipe.buffLabel) ?? EN_BUFF_LABELS[recipe.buffLabel] ?? recipe.buffLabel;
  return recipe.buffLabel;
}

export function getRecipeTagLabel(tag: string): string {
  const extra = extraCooking();
  if (extra) return extra.tagLabels[tag] ?? tag;
  if (!isZhLocale()) return viLabel(VI_TAG_LABELS, tag) ?? EN_TAG_LABELS[tag] ?? tag;
  return tag;
}

export function getSlotLabel(slot: IngredientSlot): string {
  const extra = extraCooking();
  if (extra) return localizedGameName(slot.label) ?? extra.slotLabels[slot.label] ?? slot.label;
  if (!isZhLocale()) return localizedGameName(slot.label) ?? viLabel(VI_SLOT_LABELS, slot.label) ?? EN_SLOT_LABELS[slot.label] ?? slot.label;
  return slot.label;
}

export function getRecipeNote(recipe: CuisineRecipe): string {
  if (!recipe.note) return '';
  const extra = extraCooking();
  if (extra) return extra.notes[recipe.note] ?? EN_NOTES[recipe.note] ?? recipe.note;
  if (!isZhLocale()) return viLabel(VI_NOTES, recipe.note) ?? EN_NOTES[recipe.note] ?? recipe.note;
  return recipe.note;
}

/** Handbook detail note (cookingDetails.json `notes`) for the UI language. */
export function getRecipeDetailNote(note: string): string {
  const extra = extraCooking();
  if (extra) return extra.detailNotes[note] ?? note;
  if (isZhLocale()) return note;
  return viLabel(VI_DETAIL_NOTES, note) ?? EN_DETAIL_NOTES[note] ?? note;
}

/** 菜谱是否全部只需普通品质食材（不含紫/金品质材料且有固定配方） */
export function isZeroRareRecipe(recipe: CuisineRecipe): boolean {
  if (recipe.ingredients.length === 0) return false;
  return recipe.ingredients.every((slot) => slot.quality === 'normal');
}

/** 菜谱所需的最高食材品质 */
export function getMaxIngredientQuality(recipe: CuisineRecipe): IngredientQuality {
  if (recipe.ingredients.some((s) => s.quality === 'gold')) return 'gold';
  if (recipe.ingredients.some((s) => s.quality === 'purple')) return 'purple';
  return 'normal';
}

export type { SlotPriceDetail, SlotSelections, RecipeSlotSelections } from './materialPrices';

const RECIPE_COST_CACHE_LIMIT = 512;
const recipeCostCache = new Map<string, ReturnType<typeof calculateRecipeMaterialCost>>();

/** 规范化选择键：槽位下标升序，避免对象键顺序不同产生重复缓存项 */
function selectionCacheKey(selections?: SlotSelections): string {
  if (!selections) return '';
  return Object.keys(selections)
    .sort((a, b) => Number(a) - Number(b))
    .map((slotIndex) => `${slotIndex}:${selections[slotIndex]}`)
    .join(',');
}

function getRecipeMaterialCostResult(recipe: CuisineRecipe, selections?: SlotSelections) {
  const cacheKey = `${recipe.id}|${selectionCacheKey(selections)}`;
  let cached = recipeCostCache.get(cacheKey);
  if (!cached) {
    cached = calculateRecipeMaterialCost(recipe.ingredients, selections);
    // 简单的 FIFO 上限：正常使用组合数远小于该值，防止极端交互下无限增长
    if (recipeCostCache.size >= RECIPE_COST_CACHE_LIMIT) {
      const oldestKey = recipeCostCache.keys().next().value;
      if (oldestKey !== undefined) recipeCostCache.delete(oldestKey);
    }
    recipeCostCache.set(cacheKey, cached);
  }
  return cached;
}

/**
 * 按所有槽位最低材料价之和计算的菜品材料价（碎钱）。
 * selections 为用户自定义槽位选择（槽位下标 -> 材料 ID），被指定的槽位取该材料单价。
 * 神秘料理、奇迹盛宴等无固定配方槽位的料理返回 null。
 */
export function getRecipeMaterialCost(
  recipe: CuisineRecipe,
  selections?: SlotSelections,
): number | null {
  return getRecipeMaterialCostResult(recipe, selections).total;
}

/** 获取各槽位的材料价明细（用于悬浮说明与校验）；被指定的槽位候选仅含指定材料 */
export function getRecipeMaterialCostBreakdown(
  recipe: CuisineRecipe,
  selections?: SlotSelections,
): readonly SlotPriceDetail[] {
  return getRecipeMaterialCostResult(recipe, selections).slots;
}

/** 格式化材料价显示（保留最多 1 位小数，整数省略 .0） */
export function formatMaterialCost(cost: number): string {
  const rounded = Math.round(cost * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}` : rounded.toFixed(1);
}

/** 单位碎钱恢复的力气值（恢复体力 / 材料价之和，用于性价比排序） */
export function getStaminaPerCoin(
  recipe: CuisineRecipe,
  selections?: SlotSelections,
): number | null {
  if (recipe.stamina === null) return null;
  const cost = getRecipeMaterialCost(recipe, selections);
  if (cost === null || cost <= 0) return null;
  return recipe.stamina / cost;
}

/** 格式化性价比显示（保留 2 位小数） */
export function formatStaminaPerCoin(ratio: number): string {
  return ratio.toFixed(2);
}

/** 展开用户勾选的手头食材集合，包含所有隐含父类标签（如海鱼 -> 鱼类 + 荤菜） */
export function expandPantrySelection(selected: Iterable<IngredientId>): Set<IngredientId> {
  const expanded = new Set<IngredientId>();
  for (const id of selected) {
    expanded.add(id);
    const opt = PANTRY_OPTION_MAP.get(id);
    if (opt) {
      for (const parent of opt.implies) {
        expanded.add(parent);
      }
    }
  }
  return expanded;
}

function sortRecipes(
  list: CuisineRecipe[],
  sortBy: RecipeSortMode,
  slotSelections?: RecipeSlotSelections,
): CuisineRecipe[] {
  if (sortBy === 'default') return list;
  return [...list].sort((a, b) => {
    const selA = slotSelections?.[a.id];
    const selB = slotSelections?.[b.id];
    if (sortBy === 'price_desc') {
      const pa = getRecipeMaterialCost(a, selA) ?? Number.NEGATIVE_INFINITY;
      const pb = getRecipeMaterialCost(b, selB) ?? Number.NEGATIVE_INFINITY;
      if (pa !== pb && Math.abs(pb - pa) > 1e-9) return pb - pa;
      return (b.stamina ?? -1) - (a.stamina ?? -1);
    }
    if (sortBy === 'stamina_desc') {
      const sa = a.stamina ?? -1;
      const sb = b.stamina ?? -1;
      if (sb !== sa) return sb - sa;
      return a.ingredients.length - b.ingredients.length;
    }
    const ea = getStaminaPerCoin(a, selA) ?? Number.NEGATIVE_INFINITY;
    const eb = getStaminaPerCoin(b, selB) ?? Number.NEGATIVE_INFINITY;
    if (ea !== eb && Math.abs(eb - ea) > 1e-9) return eb - ea;
    return (b.stamina ?? -1) - (a.stamina ?? -1);
  });
}

/** 按多维条件筛选与排序食谱 */
export function filterRecipes(options: RecipeFilterOptions): CuisineRecipe[] {
  const q = (options.query ?? '').trim().toLowerCase();
  const filtered = CUISINE_RECIPES.filter((recipe) => {
    if (options.appliance && options.appliance !== 'all' && recipe.appliance !== options.appliance) {
      return false;
    }
    if (options.category && options.category !== 'all' && recipe.category !== options.category) {
      return false;
    }
    if (options.buffFamily && options.buffFamily !== 'all' && recipe.buffFamily !== options.buffFamily) {
      return false;
    }
    if (options.quality && options.quality !== 'all' && recipe.quality !== options.quality) {
      return false;
    }
    if (options.zeroRareOnly && !isZeroRareRecipe(recipe)) {
      return false;
    }
    if (q) {
      // matchesHandbookQuery adds the Vietnamese names of Chinese recipe/ingredient names in the Vietnamese UI.
      const matched = matchesHandbookQuery(
        q,
        recipe.name,
        EN_RECIPE_NAMES[recipe.name],
        getApplianceLabel(recipe.appliance),
        EN_APPLIANCE_LABELS[recipe.appliance],
        getCategoryLabel(recipe.category),
        EN_CATEGORY_LABELS[recipe.category]?.label,
        recipe.buffLabel,
        EN_BUFF_LABELS[recipe.buffLabel],
        ...recipe.tags,
        ...recipe.tags.map((tag) => EN_TAG_LABELS[tag]),
        ...recipe.ingredients.map((s) => s.label),
        ...recipe.ingredients.map((s) => SEARCH_SYNONYM_MAP[s.label]),
        ...recipe.ingredients.map((s) => EN_SLOT_LABELS[s.label]),
        recipe.note,
        EN_NOTES[recipe.note],
      );
      if (!matched) return false;
    }
    return true;
  });

  return sortRecipes(filtered, options.sortBy ?? 'default', options.slotSelections);
}

function matchesQualityMode(recipe: CuisineRecipe, mode: PantryQualityMode): boolean {
  if (mode === 'ignore') return true;
  const maxQ = getMaxIngredientQuality(recipe);
  if (mode === 'normal_only') return maxQ === 'normal';
  return maxQ === 'normal' || maxQ === 'purple';
}

/** 根据手头已选食材反查立即可做与只差 1 种食材的菜谱 */
export function findCraftableRecipes(
  selected: Iterable<IngredientId>,
  qualityMode: PantryQualityMode = 'ignore',
  sortBy: RecipeSortMode = 'stamina_desc',
  appliance: CookingApplianceId | 'all' = 'all',
  slotSelections?: RecipeSlotSelections,
): PantryMatchResult {
  const expanded = expandPantrySelection(selected);
  if (expanded.size === 0) {
    return { craftable: [], almostReady: [] };
  }

  const craftable: CuisineRecipe[] = [];
  const almostReady: Array<{ recipe: CuisineRecipe; missingSlots: IngredientSlot[] }> = [];

  for (const recipe of CUISINE_RECIPES) {
    if (appliance !== 'all' && recipe.appliance !== appliance) continue;
    if (!matchesQualityMode(recipe, qualityMode)) continue;
    if (recipe.ingredients.length === 0) continue;

    const missingSlots: IngredientSlot[] = [];
    for (const slot of recipe.ingredients) {
      const satisfied = slot.accepts.some((id) => expanded.has(id));
      if (!satisfied) {
        missingSlots.push(slot);
      }
    }

    if (missingSlots.length === 0) {
      craftable.push(recipe);
    } else if (missingSlots.length === 1) {
      almostReady.push({ recipe, missingSlots });
    }
  }

  const sortedCraftable = sortRecipes(craftable, sortBy, slotSelections);
  const sortedAlmost = [...almostReady].sort((a, b) => {
    const sa = a.recipe.stamina ?? -1;
    const sb = b.recipe.stamina ?? -1;
    if (sb !== sa) return sb - sa;
    return a.recipe.ingredients.length - b.recipe.ingredients.length;
  });

  return { craftable: sortedCraftable, almostReady: sortedAlmost };
}

export function getAllRecipeIds(): string[] {
  return CUISINE_RECIPES.map((r) => r.id);
}
