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
import { matchesPinyinQuery } from './pinyinSearch';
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
  EN_NOTES,
  EN_PANTRY_GROUPS,
  EN_PANTRY_OPTION_LABELS,
  EN_PANTRY_PRESETS,
  EN_QUALITY_LABELS,
  EN_RECIPE_NAMES,
  EN_SLOT_LABELS,
  EN_TAG_LABELS,
} from './cuisineRecipesEn';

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
  { id: 'normal', label: '普通品质', short: '普通' },
  { id: 'purple', label: '特优品质(紫)', short: '特优·紫' },
  { id: 'gold', label: '顶级品质(金)', short: '顶级·金' },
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
  { id: 'none', label: '纯回体无词条', summary: '专注回复力气，常用于日常挂机自动吃食物' },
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

export const CUISINE_RECIPES: ReadonlyArray<CuisineRecipe> = [
  {
    "id": "和煦花果茶",
    "name": "和煦花果茶",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 30,
    "ingredients": [
      {
        "accepts": [
          "any_fruit",
          "flower"
        ],
        "label": "水果类/鲜花",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "flower"
        ],
        "label": "鲜花",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "菌菇汤",
    "name": "菌菇汤",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 30,
    "ingredients": [
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜",
      "汤羹"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "馥郁瓜果茶",
    "name": "馥郁瓜果茶",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 30,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "天然沙拉",
    "name": "天然沙拉",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "any_fruit",
          "flower"
        ],
        "label": "水果类/鲜花",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "肉饼蒸蛋",
    "name": "肉饼蒸蛋",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤菜",
      "汤羹"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "乡蔬小麦面",
    "name": "乡蔬小麦面",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "乡野粥",
    "name": "乡野粥",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "时鱼汤",
    "name": "时鱼汤",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "汤羹"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "暖暖阳汤面",
    "name": "暖暖阳汤面",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "海胆龙虾汤",
    "name": "海胆龙虾汤",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "sea_urchin"
        ],
        "label": "海胆",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "lobster"
        ],
        "label": "龙虾",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤菜",
      "汤羹"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "炒鲜蔬",
    "name": "炒鲜蔬",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜",
      "炒菜"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 25
  },
  {
    "id": "番茄龙虾汤",
    "name": "番茄龙虾汤",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "lobster"
        ],
        "label": "龙虾",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "汤羹"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 25
  },
  {
    "id": "菌菇鲜鱼羹",
    "name": "菌菇鲜鱼羹",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "汤羹"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "谷物粥",
    "name": "谷物粥",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "",
    "buffChance": 25
  },
  {
    "id": "靓仔鱼虾汤",
    "name": "靓仔鱼虾汤",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "sea_fish"
        ],
        "label": "海鱼",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "shrimp"
        ],
        "label": "虾类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "汤羹"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "拾贝粥",
    "name": "拾贝粥",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "shellfish"
        ],
        "label": "贝类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "汤汁番茄鱼",
    "name": "汤汁番茄鱼",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "freshwater_fish"
        ],
        "label": "淡水鱼",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炒菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "海鲜粥",
    "name": "海鲜粥",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "炒蟹贝",
    "name": "炒蟹贝",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "crab"
        ],
        "label": "蟹类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "shellfish"
        ],
        "label": "贝类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "炒菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "蒸海鲜",
    "name": "蒸海鲜",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "炖菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "鲜果叻沙海鲜",
    "name": "鲜果叻沙海鲜",
    "category": "simple",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炒菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "四时蔬果汤",
    "name": "四时蔬果汤",
    "category": "simple",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜",
      "汤羹"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "胡萝卜炖肉",
    "name": "胡萝卜炖肉",
    "category": "simple",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "carrot"
        ],
        "label": "胡萝卜",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "炖菜"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "沁凉水果面",
    "name": "沁凉水果面",
    "category": "simple",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "菠萝烩饭",
    "name": "菠萝烩饭",
    "category": "simple",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "pineapple"
        ],
        "label": "菠萝",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "蔬山土豆泥",
    "name": "蔬山土豆泥",
    "category": "simple",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "potato"
        ],
        "label": "土豆",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "果香鱼壶",
    "name": "果香鱼壶",
    "category": "simple",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炖菜"
    ],
    "buffFamily": "fishing",
    "buffTier": 1,
    "buffLabel": "钓鱼之力一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "海鲜大铺面",
    "name": "海鲜大铺面",
    "category": "simple",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 1,
    "buffLabel": "轻盈潜行一阶",
    "note": "",
    "buffChance": 30
  },
  {
    "id": "绚烂果汁",
    "name": "绚烂果汁",
    "category": "simple",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 30,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "恬恬米果酿",
    "name": "恬恬米果酿",
    "category": "simple",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "烈火萝萝",
    "name": "烈火萝萝",
    "category": "simple",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "pineapple"
        ],
        "label": "菠萝",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "carrot"
        ],
        "label": "胡萝卜",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "甘蔬米酪",
    "name": "甘蔬米酪",
    "category": "simple",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "花果罐罐奶",
    "name": "花果罐罐奶",
    "category": "simple",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit",
          "flower"
        ],
        "label": "水果类/鲜花",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "青蔬果汁",
    "name": "青蔬果汁",
    "category": "simple",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "绵绵麦奶",
    "name": "绵绵麦奶",
    "category": "simple",
    "appliance": "juicer",
    "quality": "purple",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "炽汁多果烤串",
    "name": "炽汁多果烤串",
    "category": "simple",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 30,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜",
      "烧烤"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "烤米布丁",
    "name": "烤米布丁",
    "category": "simple",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "",
    "buffChance": 25
  },
  {
    "id": "番茄烤薯饼",
    "name": "番茄烤薯饼",
    "category": "simple",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "potato"
        ],
        "label": "土豆",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜",
      "炸物"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "麦烘蛋糕",
    "name": "麦烘蛋糕",
    "category": "simple",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "菠香煨鱼串",
    "name": "菠香煨鱼串",
    "category": "simple",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "pineapple"
        ],
        "label": "菠萝",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "蔬风烤鱼",
    "name": "蔬风烤鱼",
    "category": "simple",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "freshwater_fish"
        ],
        "label": "淡水鱼",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "鱼香焗饭",
    "name": "鱼香焗饭",
    "category": "simple",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "果酥烤鱼",
    "name": "果酥烤鱼",
    "category": "simple",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "fishing",
    "buffTier": 1,
    "buffLabel": "钓鱼之力一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "海烩焗饭",
    "name": "海烩焗饭",
    "category": "simple",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 1,
    "buffLabel": "轻盈潜行一阶",
    "note": "",
    "buffChance": 30
  },
  {
    "id": "莓果拌拌碗",
    "name": "莓果拌拌碗",
    "category": "signature",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "dragon_fruit"
        ],
        "label": "火龙果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "blueberry"
        ],
        "label": "蓝莓",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "happy",
    "buffTier": 1,
    "buffLabel": "快乐传递一阶",
    "note": "",
    "buffChance": null
  },
  {
    "id": "果蔬沙拉",
    "name": "果蔬沙拉",
    "category": "signature",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "cucumber"
        ],
        "label": "黄瓜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "carrot"
        ],
        "label": "胡萝卜",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "无限卷心暖汤锅",
    "name": "无限卷心暖汤锅",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "cabbage"
        ],
        "label": "卷心菜",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "garlic"
        ],
        "label": "大蒜",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "汤羹"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "刺锅海胆蒸蛋",
    "name": "刺锅海胆蒸蛋",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "sea_urchin"
        ],
        "label": "海胆",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "crab"
        ],
        "label": "蟹类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤菜",
      "炒菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 1,
    "buffLabel": "轻盈潜行一阶",
    "note": "",
    "buffChance": 30
  },
  {
    "id": "满满大烩菜",
    "name": "满满大烩菜",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "corn"
        ],
        "label": "玉米",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜",
      "炒菜"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "甜瓜珍色花茶",
    "name": "甜瓜珍色花茶",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "melon"
        ],
        "label": "甜瓜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "melon"
        ],
        "label": "甜瓜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "flower"
        ],
        "label": "鲜花",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "番笋红宋汤",
    "name": "番笋红宋汤",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "bamboo_shoot"
        ],
        "label": "竹笋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "potato"
        ],
        "label": "土豆",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜",
      "炖菜"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "茄茄擂辣饭",
    "name": "茄茄擂辣饭",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "eggplant"
        ],
        "label": "茄子",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "chili"
        ],
        "label": "辣椒",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "莎莎酱辣卷饼",
    "name": "莎莎酱辣卷饼",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "chili"
        ],
        "label": "辣椒",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "健康金玉沙拉",
    "name": "健康金玉沙拉",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "cucumber"
        ],
        "label": "黄瓜",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "cabbage"
        ],
        "label": "卷心菜",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "恰卡贝羹",
    "name": "恰卡贝羹",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "chili"
        ],
        "label": "辣椒",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "shellfish"
        ],
        "label": "贝类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "汤羹"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "珍蟹腌笃鲜",
    "name": "珍蟹腌笃鲜",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "crab"
        ],
        "label": "蟹类",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "bamboo_shoot"
        ],
        "label": "竹笋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "bamboo_shoot"
        ],
        "label": "竹笋",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "汤羹"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "裹裹虾炸鱼",
    "name": "裹裹虾炸鱼",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "shrimp"
        ],
        "label": "虾类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "炸物"
    ],
    "buffFamily": "fishing",
    "buffTier": 1,
    "buffLabel": "钓鱼之力一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "鲜笃鱼汤",
    "name": "鲜笃鱼汤",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "bamboo_shoot"
        ],
        "label": "竹笋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "汤羹"
    ],
    "buffFamily": "fishing",
    "buffTier": 1,
    "buffLabel": "钓鱼之力一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "握鱼大手卷",
    "name": "握鱼大手卷",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "sea_fish"
        ],
        "label": "海鱼",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "purple",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "晶彩蒸鱼饭",
    "name": "晶彩蒸鱼饭",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "freshwater_fish"
        ],
        "label": "淡水鱼",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "fishing",
    "buffTier": 2,
    "buffLabel": "钓鱼之力二阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "辣龙虾过海",
    "name": "辣龙虾过海",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "chili"
        ],
        "label": "辣椒",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "lobster"
        ],
        "label": "龙虾",
        "quality": "purple",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "炖菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 2,
    "buffLabel": "轻盈潜行二阶",
    "note": "",
    "buffChance": 30
  },
  {
    "id": "鱼蔬大拉面",
    "name": "鱼蔬大拉面",
    "category": "signature",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "梦幻三仙过海鱼",
    "name": "梦幻三仙过海鱼",
    "category": "signature",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 130,
    "ingredients": [
      {
        "accepts": [
          "sea_fish"
        ],
        "label": "海鱼",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "炸物"
    ],
    "buffFamily": "fishing",
    "buffTier": 3,
    "buffLabel": "钓鱼之力三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻锦绣香蔬宴",
    "name": "梦幻锦绣香蔬宴",
    "category": "signature",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 140,
    "ingredients": [
      {
        "accepts": [
          "bamboo_shoot"
        ],
        "label": "竹笋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "flower"
        ],
        "label": "鲜花",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜",
      "炒菜"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "塔法果一杯",
    "name": "塔法果一杯",
    "category": "signature",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "cactus_fruit"
        ],
        "label": "仙人掌果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "avocado"
        ],
        "label": "牛油果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "mango"
        ],
        "label": "芒果",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "禾夏果一杯",
    "name": "禾夏果一杯",
    "category": "signature",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "apple"
        ],
        "label": "苹果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "plum"
        ],
        "label": "李子",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "melon"
        ],
        "label": "甜瓜",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "禾夏米麦奶",
    "name": "禾夏米麦奶",
    "category": "signature",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "多彩萃蔬汁",
    "name": "多彩萃蔬汁",
    "category": "signature",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "red_fruit"
        ],
        "label": "红色水果",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "green_veg"
        ],
        "label": "绿色蔬菜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "yellow_fruit"
        ],
        "label": "黄色水果",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "禾夏果米酿",
    "name": "禾夏果米酿",
    "category": "signature",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "apple"
        ],
        "label": "苹果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "plum"
        ],
        "label": "李子",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "漫香果麦奶",
    "name": "漫香果麦奶",
    "category": "signature",
    "appliance": "juicer",
    "quality": "purple",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "happy",
    "buffTier": 1,
    "buffLabel": "快乐传递一阶",
    "note": "",
    "buffChance": null
  },
  {
    "id": "火龙果芒酪酪",
    "name": "火龙果芒酪酪",
    "category": "signature",
    "appliance": "juicer",
    "quality": "purple",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "dragon_fruit"
        ],
        "label": "火龙果",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "mango"
        ],
        "label": "芒果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "莓莓花乳",
    "name": "莓莓花乳",
    "category": "signature",
    "appliance": "juicer",
    "quality": "purple",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "strawberry"
        ],
        "label": "草莓",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "flower"
        ],
        "label": "鲜花",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "happy",
    "buffTier": 1,
    "buffLabel": "快乐传递一阶",
    "note": "",
    "buffChance": null
  },
  {
    "id": "珍蔬麦饮",
    "name": "珍蔬麦饮",
    "category": "signature",
    "appliance": "juicer",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "蘑菇果蔬烤串",
    "name": "蘑菇果蔬烤串",
    "category": "signature",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 40,
    "ingredients": [
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜",
      "烧烤"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "酥脆茄盒",
    "name": "酥脆茄盒",
    "category": "signature",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 45,
    "ingredients": [
      {
        "accepts": [
          "eggplant"
        ],
        "label": "茄子",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炸物"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "果味爆米花",
    "name": "果味爆米花",
    "category": "signature",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "corn"
        ],
        "label": "玉米",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "red_fruit"
        ],
        "label": "红色水果",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "yellow_fruit"
        ],
        "label": "黄色水果",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "草莓奶蛋糕",
    "name": "草莓奶蛋糕",
    "category": "signature",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "strawberry"
        ],
        "label": "草莓",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "happy",
    "buffTier": 1,
    "buffLabel": "快乐传递一阶",
    "note": "",
    "buffChance": null
  },
  {
    "id": "香米糕",
    "name": "香米糕",
    "category": "signature",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "happy",
    "buffTier": 1,
    "buffLabel": "快乐传递一阶",
    "note": "",
    "buffChance": null
  },
  {
    "id": "田园蔬荟披萨",
    "name": "田园蔬荟披萨",
    "category": "signature",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "cucumber"
        ],
        "label": "黄瓜",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 25
  },
  {
    "id": "番茄炸鱼披萨",
    "name": "番茄炸鱼披萨",
    "category": "signature",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "fishing",
    "buffTier": 1,
    "buffLabel": "钓鱼之力一阶",
    "note": "",
    "buffChance": 25
  },
  {
    "id": "蒜香流心奶面包",
    "name": "蒜香流心奶面包",
    "category": "signature",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "garlic"
        ],
        "label": "大蒜",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "海岸风情烤串",
    "name": "海岸风情烤串",
    "category": "signature",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "stealth",
    "buffTier": 1,
    "buffLabel": "轻盈潜行一阶",
    "note": "",
    "buffChance": 30
  },
  {
    "id": "花香蜜瓜派",
    "name": "花香蜜瓜派",
    "category": "signature",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "melon"
        ],
        "label": "甜瓜",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "flower"
        ],
        "label": "鲜花",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "蓝莓厚乳松饼",
    "name": "蓝莓厚乳松饼",
    "category": "signature",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "blueberry"
        ],
        "label": "蓝莓",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "炙鱼烤虾贝",
    "name": "炙鱼烤虾贝",
    "category": "signature",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "sea_fish"
        ],
        "label": "海鱼",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "shrimp"
        ],
        "label": "虾类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "shellfish"
        ],
        "label": "贝类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "烧烤"
    ],
    "buffFamily": "fishing",
    "buffTier": 1,
    "buffLabel": "钓鱼之力一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "美味海风披萨",
    "name": "美味海风披萨",
    "category": "signature",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 110,
    "ingredients": [
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "梦幻奇迹蒜龙虾",
    "name": "梦幻奇迹蒜龙虾",
    "category": "signature",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 140,
    "ingredients": [
      {
        "accepts": [
          "lobster"
        ],
        "label": "龙虾",
        "quality": "gold",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "garlic"
        ],
        "label": "大蒜",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "stealth",
    "buffTier": 3,
    "buffLabel": "轻盈潜行三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "年糕蔬菇面",
    "name": "年糕蔬菇面",
    "category": "banquet",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "",
    "buffChance": 25
  },
  {
    "id": "外婆菜饭",
    "name": "外婆菜饭",
    "category": "banquet",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 110,
    "ingredients": [
      {
        "accepts": [
          "carrot"
        ],
        "label": "胡萝卜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "cabbage"
        ],
        "label": "卷心菜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "云果最爱料理",
    "buffChance": 40
  },
  {
    "id": "多果流彩捞饭",
    "name": "多果流彩捞饭",
    "category": "banquet",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 110,
    "ingredients": [
      {
        "accepts": [
          "yellow_fruit"
        ],
        "label": "黄色水果",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "green_fruit"
        ],
        "label": "绿色水果",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "red_fruit"
        ],
        "label": "红色水果",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "happy",
    "buffTier": 2,
    "buffLabel": "快乐传递二阶",
    "note": "",
    "buffChance": null
  },
  {
    "id": "鲜风龙虾锅",
    "name": "鲜风龙虾锅",
    "category": "banquet",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 120,
    "ingredients": [
      {
        "accepts": [
          "lobster"
        ],
        "label": "龙虾",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "freshwater_fish"
        ],
        "label": "淡水鱼",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "shellfish"
        ],
        "label": "贝类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "炖菜"
    ],
    "buffFamily": "fishing",
    "buffTier": 2,
    "buffLabel": "钓鱼之力二阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "梦幻双色升鱼筵",
    "name": "梦幻双色升鱼筵",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 140,
    "ingredients": [
      {
        "accepts": [
          "freshwater_fish"
        ],
        "label": "淡水鱼",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "green_veg"
        ],
        "label": "绿色蔬菜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "red_veg"
        ],
        "label": "红色蔬菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炖菜"
    ],
    "buffFamily": "fishing",
    "buffTier": 3,
    "buffLabel": "钓鱼之力三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻海胆丛林筵",
    "name": "梦幻海胆丛林筵",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 150,
    "ingredients": [
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "potato"
        ],
        "label": "土豆",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "sea_urchin"
        ],
        "label": "海胆",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 2,
    "buffLabel": "轻盈潜行二阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻卷心仙春卷",
    "name": "梦幻卷心仙春卷",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 160,
    "ingredients": [
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "cabbage"
        ],
        "label": "卷心菜",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "fishing",
    "buffTier": 3,
    "buffLabel": "钓鱼之力三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻海岸虾鱼筵",
    "name": "梦幻海岸虾鱼筵",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "shrimp"
        ],
        "label": "虾类",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炒菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 3,
    "buffLabel": "轻盈潜行三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻胡萝卜浓汤",
    "name": "梦幻胡萝卜浓汤",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "potato"
        ],
        "label": "土豆",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "carrot"
        ],
        "label": "胡萝卜",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "汤羹"
    ],
    "buffFamily": "till",
    "buffTier": 3,
    "buffLabel": "快速翻土三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻茄鲞丸子宴",
    "name": "梦幻茄鲞丸子宴",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "bamboo_shoot"
        ],
        "label": "竹笋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "eggplant"
        ],
        "label": "茄子",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "炸物"
    ],
    "buffFamily": "chop",
    "buffTier": 3,
    "buffLabel": "大力敲伐三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻金玉满堂饭",
    "name": "梦幻金玉满堂饭",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "till",
    "buffTier": 3,
    "buffLabel": "快速翻土三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻全家福塔可",
    "name": "梦幻全家福塔可",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [
      {
        "accepts": [
          "shrimp"
        ],
        "label": "虾类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "corn"
        ],
        "label": "玉米",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 3,
    "buffLabel": "轻盈潜行三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻舒身沙拉",
    "name": "梦幻舒身沙拉",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [
      {
        "accepts": [
          "chili"
        ],
        "label": "辣椒",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "shrimp"
        ],
        "label": "虾类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "cucumber"
        ],
        "label": "黄瓜",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "sow",
    "buffTier": 3,
    "buffLabel": "大力播洒三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻鱼鲜寿司",
    "name": "梦幻鱼鲜寿司",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "fishing",
    "buffTier": 3,
    "buffLabel": "钓鱼之力三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻炝爆辣鲜饭",
    "name": "梦幻炝爆辣鲜饭",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 190,
    "ingredients": [
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "chili"
        ],
        "label": "辣椒",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "sow",
    "buffTier": 3,
    "buffLabel": "大力播洒三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻番茄汤汁面",
    "name": "梦幻番茄汤汁面",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 190,
    "ingredients": [
      {
        "accepts": [
          "garlic"
        ],
        "label": "大蒜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "till",
    "buffTier": 3,
    "buffLabel": "快速翻土三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻蒜辣蟹肉煲",
    "name": "梦幻蒜辣蟹肉煲",
    "category": "banquet",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 190,
    "ingredients": [
      {
        "accepts": [
          "garlic"
        ],
        "label": "大蒜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "chili"
        ],
        "label": "辣椒",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "crab"
        ],
        "label": "蟹类",
        "quality": "gold",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炖菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 3,
    "buffLabel": "轻盈潜行三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "树果一号派对",
    "name": "树果一号派对",
    "category": "banquet",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "mango"
        ],
        "label": "芒果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "plum"
        ],
        "label": "李子",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "avocado"
        ],
        "label": "牛油果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "apple"
        ],
        "label": "苹果",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "梦幻甜瓜莓梦汁",
    "name": "梦幻甜瓜莓梦汁",
    "category": "banquet",
    "appliance": "juicer",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "strawberry"
        ],
        "label": "草莓",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "blueberry"
        ],
        "label": "蓝莓",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "apple"
        ],
        "label": "苹果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "melon"
        ],
        "label": "甜瓜",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻百香溢满杯",
    "name": "梦幻百香溢满杯",
    "category": "banquet",
    "appliance": "juicer",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "blueberry"
        ],
        "label": "蓝莓",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "mango"
        ],
        "label": "芒果",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "melon"
        ],
        "label": "甜瓜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "passion_fruit"
        ],
        "label": "百香果",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "sow",
    "buffTier": 2,
    "buffLabel": "大力播洒二阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "三色果米糕",
    "name": "三色果米糕",
    "category": "banquet",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 100,
    "ingredients": [
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "green_fruit"
        ],
        "label": "绿色水果",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "red_fruit"
        ],
        "label": "红色水果",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "yellow_fruit"
        ],
        "label": "黄色水果",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "sow",
    "buffTier": 2,
    "buffLabel": "大力播洒二阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "时蔬烧烤派对",
    "name": "时蔬烧烤派对",
    "category": "banquet",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 100,
    "ingredients": [
      {
        "accepts": [
          "potato"
        ],
        "label": "土豆",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "tomato"
        ],
        "label": "番茄",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "carrot"
        ],
        "label": "胡萝卜",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "cucumber"
        ],
        "label": "黄瓜",
        "quality": "purple",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜",
      "烧烤"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "三色蔬焗饭",
    "name": "三色蔬焗饭",
    "category": "banquet",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 110,
    "ingredients": [
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "green_veg"
        ],
        "label": "绿色蔬菜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "red_veg"
        ],
        "label": "红色蔬菜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "yellow_veg"
        ],
        "label": "黄色蔬菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "sow",
    "buffTier": 2,
    "buffLabel": "大力播洒二阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "梦幻水果烤虾拼盘",
    "name": "梦幻水果烤虾拼盘",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 140,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "shrimp"
        ],
        "label": "虾类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "shrimp"
        ],
        "label": "虾类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "stealth",
    "buffTier": 2,
    "buffLabel": "轻盈潜行二阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻星莓漫游派",
    "name": "梦幻星莓漫游派",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "shellfish"
        ],
        "label": "贝类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "blueberry"
        ],
        "label": "蓝莓",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "chop",
    "buffTier": 3,
    "buffLabel": "大力敲伐三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻海贝海鲜烩",
    "name": "梦幻海贝海鲜烩",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "lobster"
        ],
        "label": "龙虾",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "crab"
        ],
        "label": "蟹类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "shellfish"
        ],
        "label": "贝类",
        "quality": "gold",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "炖菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 3,
    "buffLabel": "轻盈潜行三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻草莓奶蛋糕",
    "name": "梦幻草莓奶蛋糕",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "strawberry"
        ],
        "label": "草莓",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "chop",
    "buffTier": 3,
    "buffLabel": "大力敲伐三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻蒜蓉海鲜咖",
    "name": "梦幻蒜蓉海鲜咖",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "lobster"
        ],
        "label": "龙虾",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "crab"
        ],
        "label": "蟹类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "garlic"
        ],
        "label": "大蒜",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "stealth",
    "buffTier": 3,
    "buffLabel": "轻盈潜行三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻麦千层汉堡",
    "name": "梦幻麦千层汉堡",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 170,
    "ingredients": [
      {
        "accepts": [
          "cabbage"
        ],
        "label": "卷心菜",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "sow",
    "buffTier": 3,
    "buffLabel": "大力播洒三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻冲击土豆派",
    "name": "梦幻冲击土豆派",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "meat"
        ],
        "label": "肉",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "potato"
        ],
        "label": "土豆",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "sow",
    "buffTier": 3,
    "buffLabel": "大力播洒三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻流心火蛋糕",
    "name": "梦幻流心火蛋糕",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "dragon_fruit"
        ],
        "label": "火龙果",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "sow",
    "buffTier": 3,
    "buffLabel": "大力播洒三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "梦幻流心菠萝挞",
    "name": "梦幻流心菠萝挞",
    "category": "banquet",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "pineapple"
        ],
        "label": "菠萝",
        "quality": "gold",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "sow",
    "buffTier": 3,
    "buffLabel": "大力播洒三阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "家常什锦砂锅",
    "name": "家常什锦砂锅",
    "category": "free",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 30,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炖菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "珍稀什锦砂锅",
    "name": "珍稀什锦砂锅",
    "category": "free",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炖菜"
    ],
    "buffFamily": "fishing",
    "buffTier": 1,
    "buffLabel": "钓鱼之力一阶",
    "note": "",
    "buffChance": 25
  },
  {
    "id": "梦幻什锦砂锅",
    "name": "梦幻什锦砂锅",
    "category": "free",
    "appliance": "pot",
    "quality": "gold",
    "stamina": 110,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炖菜"
    ],
    "buffFamily": "stealth",
    "buffTier": 2,
    "buffLabel": "轻盈潜行二阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "家常什锦饮",
    "name": "家常什锦饮",
    "category": "free",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 30,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "珍稀什锦饮",
    "name": "珍稀什锦饮",
    "category": "free",
    "appliance": "juicer",
    "quality": "purple",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "梦幻什锦饮",
    "name": "梦幻什锦饮",
    "category": "free",
    "appliance": "juicer",
    "quality": "gold",
    "stamina": 110,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "sow",
    "buffTier": 2,
    "buffLabel": "大力播洒二阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "家常什锦烧烤",
    "name": "家常什锦烧烤",
    "category": "free",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 30,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "珍稀什锦烧烤",
    "name": "珍稀什锦烧烤",
    "category": "free",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "fishing",
    "buffTier": 1,
    "buffLabel": "钓鱼之力一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "梦幻什锦烧烤",
    "name": "梦幻什锦烧烤",
    "category": "free",
    "appliance": "oven",
    "quality": "gold",
    "stamina": 110,
    "ingredients": [
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "gold",
        "isCategory": true
      },
      {
        "accepts": [
          "veg_dish",
          "meat_dish"
        ],
        "label": "素菜/荤菜",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "烧烤"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "",
    "buffChance": 100
  },
  {
    "id": "甜饼果茶",
    "name": "甜饼果茶",
    "category": "secret",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 35,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "任务「最重要的消费者」获得",
    "buffChance": null
  },
  {
    "id": "新春汤圆",
    "name": "新春汤圆",
    "category": "secret",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "任务「花灯寄福」获得",
    "buffChance": null
  },
  {
    "id": "羊羊得意糕",
    "name": "羊羊得意糕",
    "category": "secret",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "任务「大年初四，起灶来」获得",
    "buffChance": null
  },
  {
    "id": "年有余庆羹",
    "name": "年有余庆羹",
    "category": "secret",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "荤素菜",
      "汤羹"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "任务「星球团圆宴」获得",
    "buffChance": null
  },
  {
    "id": "新春饺子",
    "name": "新春饺子",
    "category": "secret",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "任务「星球团圆宴」获得",
    "buffChance": null
  },
  {
    "id": "竹香苹果冰",
    "name": "竹香苹果冰",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 60,
    "ingredients": [
      {
        "accepts": [
          "bamboo_shoot"
        ],
        "label": "竹笋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "通过云果获得食谱",
    "buffChance": 40
  },
  {
    "id": "冬虫夏草煲",
    "name": "冬虫夏草煲",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "bamboo_shoot"
        ],
        "label": "竹笋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_veg"
        ],
        "label": "蔬菜类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "素菜",
      "炖菜"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "通过多杰朗获得食谱",
    "buffChance": 40
  },
  {
    "id": "地三鲜",
    "name": "地三鲜",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "potato"
        ],
        "label": "土豆",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "eggplant"
        ],
        "label": "茄子",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "chili"
        ],
        "label": "辣椒",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "素菜",
      "炒菜"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "通过鹤玉获得食谱",
    "buffChance": 40
  },
  {
    "id": "斑斓桃包",
    "name": "斑斓桃包",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "green_fruit"
        ],
        "label": "绿色水果",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "till",
    "buffTier": 1,
    "buffLabel": "快速翻土一阶",
    "note": "通过蛮蛮获得食谱",
    "buffChance": 40
  },
  {
    "id": "橙香桃包",
    "name": "橙香桃包",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "yellow_fruit"
        ],
        "label": "黄色水果",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "通过蛮蛮获得食谱",
    "buffChance": 40
  },
  {
    "id": "独角仙米面包",
    "name": "独角仙米面包",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "rice"
        ],
        "label": "水稻",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "通过伊佐奇获得食谱",
    "buffChance": 40
  },
  {
    "id": "蓝莓桃包",
    "name": "蓝莓桃包",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "blue_fruit"
        ],
        "label": "蓝色水果",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "通过蛮蛮获得食谱",
    "buffChance": 40
  },
  {
    "id": "卡拉红汁炖肉",
    "name": "卡拉红汁炖肉",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "meat_dish"
        ],
        "label": "荤菜",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "炖菜"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "通过哈佩诺获得食谱；荤菜可用特优(紫)虾、蟹或鱼类",
    "buffChance": 40
  },
  {
    "id": "轰炸大菇肉",
    "name": "轰炸大菇肉",
    "category": "secret",
    "appliance": "pot",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "mushroom"
        ],
        "label": "蘑菇",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_seafood"
        ],
        "label": "海鲜",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "荤素菜",
      "炸物"
    ],
    "buffFamily": "chop",
    "buffTier": 2,
    "buffLabel": "大力敲伐二阶",
    "note": "通过热贝尔获得食谱",
    "buffChance": 40
  },
  {
    "id": "潮汐优格",
    "name": "潮汐优格",
    "category": "secret",
    "appliance": "juicer",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "shellfish"
        ],
        "label": "贝类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "饮品"
    ],
    "buffFamily": "till",
    "buffTier": 2,
    "buffLabel": "快速翻土二阶",
    "note": "通过纳蕾娜获得食谱",
    "buffChance": 40
  },
  {
    "id": "姜饼曲奇",
    "name": "姜饼曲奇",
    "category": "secret",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "egg"
        ],
        "label": "蛋",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "星礼节任务获得",
    "buffChance": null
  },
  {
    "id": "庆祝时刻蛋糕",
    "name": "庆祝时刻蛋糕",
    "category": "secret",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 50,
    "ingredients": [
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      },
      {
        "accepts": [
          "any_grain"
        ],
        "label": "谷物类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "",
    "buffChance": null
  },
  {
    "id": "云朵小饼干",
    "name": "云朵小饼干",
    "category": "secret",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 70,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "happy",
    "buffTier": 2,
    "buffLabel": "快乐传递二阶",
    "note": "通过绵朵莉获得食谱",
    "buffChance": null
  },
  {
    "id": "琉璃水果派",
    "name": "琉璃水果派",
    "category": "secret",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "chop",
    "buffTier": 1,
    "buffLabel": "大力敲伐一阶",
    "note": "",
    "buffChance": 40
  },
  {
    "id": "百果甜甜圈",
    "name": "百果甜甜圈",
    "category": "secret",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "purple",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "happy",
    "buffTier": 2,
    "buffLabel": "快乐传递二阶",
    "note": "通过缇卡获得食谱",
    "buffChance": null
  },
  {
    "id": "红穗绛桃包",
    "name": "红穗绛桃包",
    "category": "secret",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 80,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "red_fruit"
        ],
        "label": "红色水果",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "sow",
    "buffTier": 1,
    "buffLabel": "大力播洒一阶",
    "note": "通过蛮蛮获得食谱",
    "buffChance": 40
  },
  {
    "id": "原香醇麦蛋糕",
    "name": "原香醇麦蛋糕",
    "category": "secret",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "莫白生日赠礼获得",
    "buffChance": null
  },
  {
    "id": "阳光菠菠蛋糕",
    "name": "阳光菠菠蛋糕",
    "category": "secret",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "pineapple"
        ],
        "label": "菠萝",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "格连生日赠礼获得",
    "buffChance": null
  },
  {
    "id": "露营方便烤鱼",
    "name": "露营方便烤鱼",
    "category": "secret",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "purple",
        "isCategory": true
      },
      {
        "accepts": [
          "any_fish"
        ],
        "label": "鱼类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "荤菜",
      "烧烤"
    ],
    "buffFamily": "fishing",
    "buffTier": 2,
    "buffLabel": "钓鱼之力二阶",
    "note": "通过萨飞里获得食谱",
    "buffChance": 40
  },
  {
    "id": "鲜莓慕雪蛋糕",
    "name": "鲜莓慕雪蛋糕",
    "category": "secret",
    "appliance": "oven",
    "quality": "purple",
    "stamina": 90,
    "ingredients": [
      {
        "accepts": [
          "strawberry"
        ],
        "label": "草莓",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "wheat"
        ],
        "label": "小麦",
        "quality": "purple",
        "isCategory": false
      },
      {
        "accepts": [
          "milk"
        ],
        "label": "奶",
        "quality": "normal",
        "isCategory": false
      },
      {
        "accepts": [
          "any_fruit"
        ],
        "label": "水果类",
        "quality": "normal",
        "isCategory": true
      }
    ],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "艾莎莎尼生日赠礼获得",
    "buffChance": null
  },
  {
    "id": "奇迹盛宴丰年饭",
    "name": "奇迹盛宴丰年饭",
    "category": "miracle",
    "appliance": "any",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [],
    "tags": [
      "主食"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "烹饪 Lv.4 后制作任意主食概率触发",
    "buffChance": null
  },
  {
    "id": "奇迹盛宴大烤串",
    "name": "奇迹盛宴大烤串",
    "category": "miracle",
    "appliance": "any",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [],
    "tags": [
      "烧烤"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "烹饪 Lv.4 后制作任意烧烤概率触发",
    "buffChance": null
  },
  {
    "id": "奇迹盛宴大锅炖",
    "name": "奇迹盛宴大锅炖",
    "category": "miracle",
    "appliance": "any",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [],
    "tags": [
      "炖菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "烹饪 Lv.4 后制作任意炖菜概率触发",
    "buffChance": null
  },
  {
    "id": "奇迹盛宴极火炒",
    "name": "奇迹盛宴极火炒",
    "category": "miracle",
    "appliance": "any",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [],
    "tags": [
      "炒菜"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "烹饪 Lv.4 后制作任意炒菜概率触发",
    "buffChance": null
  },
  {
    "id": "奇迹盛宴炸串碗",
    "name": "奇迹盛宴炸串碗",
    "category": "miracle",
    "appliance": "any",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [],
    "tags": [
      "炸物"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "烹饪 Lv.4 后制作任意炸物概率触发",
    "buffChance": null
  },
  {
    "id": "奇迹盛宴瓦罐汤",
    "name": "奇迹盛宴瓦罐汤",
    "category": "miracle",
    "appliance": "any",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [],
    "tags": [
      "汤羹"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "烹饪 Lv.4 后制作任意汤羹概率触发",
    "buffChance": null
  },
  {
    "id": "奇迹盛宴甜点塔",
    "name": "奇迹盛宴甜点塔",
    "category": "miracle",
    "appliance": "any",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [],
    "tags": [
      "甜点"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "烹饪 Lv.4 后制作任意甜点概率触发",
    "buffChance": null
  },
  {
    "id": "奇迹盛宴畅饮桶",
    "name": "奇迹盛宴畅饮桶",
    "category": "miracle",
    "appliance": "any",
    "quality": "gold",
    "stamina": 180,
    "ingredients": [],
    "tags": [
      "饮品"
    ],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "烹饪 Lv.4 后制作任意饮品概率触发",
    "buffChance": null
  },
  {
    "id": "神秘的菜",
    "name": "神秘的菜",
    "category": "mysterious",
    "appliance": "pot",
    "quality": "normal",
    "stamina": 10,
    "ingredients": [],
    "tags": [],
    "buffFamily": "mystery",
    "buffTier": null,
    "buffLabel": "神秘的味道",
    "note": "无固定食材，异常或特殊搭配产出",
    "buffChance": 100
  },
  {
    "id": "神秘的果汁",
    "name": "神秘的果汁",
    "category": "mysterious",
    "appliance": "juicer",
    "quality": "normal",
    "stamina": 10,
    "ingredients": [],
    "tags": [],
    "buffFamily": "mystery",
    "buffTier": null,
    "buffLabel": "神秘的味道",
    "note": "无固定食材，异常或特殊搭配产出",
    "buffChance": 100
  },
  {
    "id": "神秘的烘焙",
    "name": "神秘的烘焙",
    "category": "mysterious",
    "appliance": "oven",
    "quality": "normal",
    "stamina": 10,
    "ingredients": [],
    "tags": [],
    "buffFamily": "mystery",
    "buffTier": null,
    "buffLabel": "神秘的味道",
    "note": "无固定食材，异常或特殊搭配产出",
    "buffChance": 100
  },
  {
    "id": "神秘的茶",
    "name": "神秘的茶",
    "category": "mysterious",
    "appliance": "any",
    "quality": "normal",
    "stamina": 10,
    "ingredients": [],
    "tags": [],
    "buffFamily": "none",
    "buffTier": null,
    "buffLabel": "",
    "note": "无固定食材，异常或特殊搭配产出",
    "buffChance": null
  }
];

function isZhLocale(): boolean {
  return (i18n.language || '').toLowerCase().startsWith('zh');
}

export function getApplianceLabel(appliance: CookingApplianceId): string {
  if (!isZhLocale()) return EN_APPLIANCE_LABELS[appliance] ?? appliance;
  return COOKING_APPLIANCES.find((a) => a.id === appliance)?.label ?? appliance;
}

export function getCategoryLabel(category: DishCategoryId): string {
  if (!isZhLocale()) return EN_CATEGORY_LABELS[category]?.label ?? category;
  return DISH_CATEGORIES.find((c) => c.id === category)?.label ?? category;
}

export function getCategoryHint(category: DishCategoryId): string {
  if (!isZhLocale()) return EN_CATEGORY_LABELS[category]?.hint ?? '';
  return DISH_CATEGORIES.find((c) => c.id === category)?.hint ?? '';
}

export function getQualityLabel(quality: DishQuality): string {
  if (!isZhLocale()) return EN_QUALITY_LABELS[quality]?.short ?? quality;
  return DISH_QUALITIES.find((q) => q.id === quality)?.short ?? quality;
}

export function getBuffFamilyLabel(family: BuffFamilyId): string {
  if (!isZhLocale()) return EN_BUFF_FAMILIES[family]?.label ?? family;
  return BUFF_FAMILIES.find((b) => b.id === family)?.label ?? family;
}

export function getBuffFamilySummary(family: BuffFamilyId): string {
  if (!isZhLocale()) return EN_BUFF_FAMILIES[family]?.summary ?? '';
  return BUFF_FAMILIES.find((b) => b.id === family)?.summary ?? '';
}

export function getPantryGroupLabel(group: PantryGroupId): string {
  if (!isZhLocale()) return EN_PANTRY_GROUPS[group] ?? group;
  return PANTRY_GROUPS.find((g) => g.id === group)?.label ?? group;
}

export function getPantryOptionLabel(option: PantryOption): string {
  if (!isZhLocale()) return EN_PANTRY_OPTION_LABELS[option.id] ?? option.label;
  return option.label;
}

export function getPantryPresetLabel(preset: PantryPreset): string {
  if (!isZhLocale()) return EN_PANTRY_PRESETS[preset.id]?.label ?? preset.label;
  return preset.label;
}

export function getPantryPresetDescription(preset: PantryPreset): string {
  if (!isZhLocale()) return EN_PANTRY_PRESETS[preset.id]?.description ?? preset.description;
  return preset.description;
}

export function getRecipeName(recipe: CuisineRecipe): string {
  if (!isZhLocale()) return EN_RECIPE_NAMES[recipe.name] ?? recipe.name;
  return recipe.name;
}

export function getRecipeBuffLabel(recipe: CuisineRecipe): string {
  if (!recipe.buffLabel) return '';
  if (!isZhLocale()) return EN_BUFF_LABELS[recipe.buffLabel] ?? recipe.buffLabel;
  return recipe.buffLabel;
}

export function getRecipeTagLabel(tag: string): string {
  if (!isZhLocale()) return EN_TAG_LABELS[tag] ?? tag;
  return tag;
}

export function getSlotLabel(slot: IngredientSlot): string {
  if (!isZhLocale()) return EN_SLOT_LABELS[slot.label] ?? slot.label;
  return slot.label;
}

export function getRecipeNote(recipe: CuisineRecipe): string {
  if (!recipe.note) return '';
  if (!isZhLocale()) return EN_NOTES[recipe.note] ?? recipe.note;
  return recipe.note;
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
      const matched = matchesPinyinQuery(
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
