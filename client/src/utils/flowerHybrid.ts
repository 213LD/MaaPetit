/**
 * 《星布谷地》（Petit Planet）花朵杂交数据、路线反查、网格判定与最优阵型计算引擎。
 *
 * 杂交规则：
 * - 花朵九宫格（周围 8 邻域，含斜角）至少存在 1 个空位时，才会参与当天杂交判定；仅当周围 8 格全满（3×3 实心包围）时受阻；
 * - 满足空位条件的花朵会与其九宫格 8 邻域内所有可配对的同花系花朵各产生 1 次判定，新花苞落在周围 8 邻域的有效空位上；
 * - 浇水加成（核验自客户端官方配置表 BFlowerGuestWaterParticipCfg / BFlowerNpcWaterParticipCfg）：
 *   好友帮浇水 1~4 次：+10% / +25% / +35% / +45%
 *   友邻(NPC)帮浇水 1~4 次：+15% / +25% / +35% / +50%
 */

import i18n from '@/i18n';
import {
  localizedFlowerFamilyName,
  localizedPackName,
  resolveHandbookPackLocale,
  VI_FLOWER_FAMILY_NAMES,
  vietnameseName,
} from './handbook';

export type FlowerCategoryId = 'permanent' | 'starsea' | 'seasonal';

export type FlowerFamilyId =
  | 'daisy'
  | 'moon_rose'
  | 'lily'
  | 'sunflower'
  | 'king_protea'
  | 'amaryllis'
  | 'dahlia'
  | 'bellflower'
  | 'violet'
  | 'canna'
  | 'portulaca'
  | 'agapanthus'
  | 'winter_adonis'
  | 'petunia';

export type FlowerColorId =
  | 'white'
  | 'yellow'
  | 'teal'
  | 'champagne'
  | 'lime'
  | 'deep_violet'
  | 'pink'
  | 'blue'
  | 'mauve'
  | 'cream'
  | 'black_velvet'
  | 'golden_yellow'
  | 'red'
  | 'tangerine'
  | 'green'
  | 'pastel_pink'
  | 'purple'
  | 'blush'
  | 'russet'
  | 'sunset'
  | 'orange'
  | 'canary'
  | 'amethyst'
  | 'coral'
  | 'sky_blue'
  | 'rose_pink'
  | 'starlace'
  | 'fuchsia'
  | 'primrose'
  | 'twilight'
  | 'night_star'
  | 'saffron'
  | 'blue_and_white'
  | 'baby_blue'
  | 'frostwhite'
  | 'jade_gold'
  | 'pink_sunset'
  | 'light_purple'
  | 'morning_glory'
  | 'light_blue';

export interface FlowerFamilyDef {
  id: FlowerFamilyId;
  name: string;
  category: FlowerCategoryId;
}

export interface FlowerRecipe {
  id: string;
  family: FlowerFamilyId;
  parentA: FlowerColorId;
  parentB: FlowerColorId;
  result: FlowerColorId;
}

export interface FlowerPlantCell {
  family: FlowerFamilyId;
  color: FlowerColorId;
}

export type BoundaryMode = 'open_grass' | 'walled';
export type SpaceMode = 'unbounded' | 'custom';
export type QuantityMode = 'fixed_pair' | 'auto_split' | 'unlimited';
export type SolveObjective = 'max_judgments' | 'max_expected';

export interface CellEvalResult {
  judgments: number;
  targetJudgments: number;
  byproductJudgments: number;
  openNeighborCount: number;
  blocked: boolean;
  producedColors: FlowerColorId[];
}

export interface GardenEvaluationOptions {
  obstacles?: ReadonlyArray<boolean>;
  boundaryMode?: BoundaryMode;
  targetFamily?: FlowerFamilyId;
  targetColor?: FlowerColorId;
  /** 多配方混种时可同时指定多个目标产出花色（优先级高于 targetColor） */
  targetColors?: ReadonlyArray<FlowerColorId>;
}

export interface GardenEvaluation {
  totalJudgments: number;
  targetJudgments: number;
  byproductJudgments: number;
  plantedCount: number;
  blockedCount: number;
  obstacleCount: number;
  playableCount: number;
  activeSpawnSlots: number;
  boundingBoxRows: number;
  boundingBoxCols: number;
  perCell: CellEvalResult[];
  outcomeCounts: Array<{
    family: FlowerFamilyId;
    color: FlowerColorId;
    judgments: number;
    isTarget: boolean;
  }>;
}

export interface YieldDistributionBin {
  count: number;
  label: string;
  prob: number;
}

export interface PerTargetYield {
  family: FlowerFamilyId;
  color: FlowerColorId;
  judgments: number;
  expectedYield: number;
}

export interface YieldEstimate {
  baseRate: number;
  guestBonusPct: number;
  npcBonusPct: number;
  effectiveRate: number;
  rawExpectedTarget: number;
  expectedTargetYield: number;
  collisionLoss: number;
  atLeastOneProb: number;
  activeSpawnSlots: number;
  distribution: YieldDistributionBin[];
  perTargetYields: PerTargetYield[];
}

export interface SolveLayoutParams {
  family: FlowerFamilyId;
  parentA: FlowerColorId;
  parentB: FlowerColorId;
  targetColor: FlowerColorId;
  spaceMode: SpaceMode;
  rows: number;
  cols: number;
  obstacles?: ReadonlyArray<boolean>;
  boundaryMode: BoundaryMode;
  quantityMode: QuantityMode;
  countA: number;
  countB: number;
  totalCount: number;
  strictNoByproduct: boolean;
  objective: SolveObjective;
  effectiveRate: number;
}

export interface SolveLayoutResult {
  rows: number;
  cols: number;
  cells: Array<FlowerPlantCell | null>;
  obstacles: boolean[];
  boundaryMode: BoundaryMode;
  usedA: number;
  usedB: number;
  unusedA: number;
  unusedB: number;
  bestSplit?: { countA: number; countB: number };
}

export type MultiRecipeTopologyKind = 'single' | 'star' | 'chain' | 'disconnected';

export interface MultiRecipeTopology {
  kind: MultiRecipeTopologyKind;
  hubColor?: FlowerColorId;
  parentColors: FlowerColorId[];
  targetColors: FlowerColorId[];
}

export interface SolveMultiRecipeParams {
  family: FlowerFamilyId;
  recipes: ReadonlyArray<FlowerRecipe>;
  /** 目标花色的优先级，数字越大越优先。同级目标沿用均衡分配。 */
  targetRanks?: Partial<Record<FlowerColorId, number>>;
  spaceMode: SpaceMode;
  rows: number;
  cols: number;
  obstacles?: ReadonlyArray<boolean>;
  boundaryMode: BoundaryMode;
  quantityMode: QuantityMode;
  /** 每种亲本花色的株数预算（仅 fixed_pair 模式生效） */
  colorCounts: Partial<Record<FlowerColorId, number>>;
  totalCount: number;
  strictNoByproduct: boolean;
  objective: SolveObjective;
  effectiveRate: number;
}

export interface SolveMultiRecipeResult {
  rows: number;
  cols: number;
  cells: Array<FlowerPlantCell | null>;
  obstacles: boolean[];
  boundaryMode: BoundaryMode;
  parentColors: FlowerColorId[];
  usedByColor: Partial<Record<FlowerColorId, number>>;
  unusedByColor: Partial<Record<FlowerColorId, number>>;
  totalUsed: number;
  totalUnused: number;
  bestSplitByColor?: Partial<Record<FlowerColorId, number>>;
}

export interface BreedingTreeNode {
  family: FlowerFamilyId;
  color: FlowerColorId;
  isBase: boolean;
  recipes: Array<{
    recipe: FlowerRecipe;
    parentA: BreedingTreeNode;
    parentB: BreedingTreeNode;
  }>;
}

export const FLOWER_CATEGORIES: ReadonlyArray<{ id: FlowerCategoryId | 'all'; label: string }> = [
  { id: 'all', label: '全部花系' },
  { id: 'permanent', label: '常驻花卉' },
  { id: 'starsea', label: '星海花种' },
  { id: 'seasonal', label: '赛季限定' },
];

export const FLOWER_FAMILIES: readonly FlowerFamilyDef[] = [
  { id: 'daisy', name: '雏菊', category: 'permanent' },
  { id: 'moon_rose', name: '月季', category: 'permanent' },
  { id: 'lily', name: '百合', category: 'permanent' },
  { id: 'sunflower', name: '向日葵', category: 'permanent' },
  { id: 'king_protea', name: '帝王花', category: 'permanent' },
  { id: 'amaryllis', name: '朱顶红', category: 'permanent' },
  { id: 'dahlia', name: '小丽花', category: 'starsea' },
  { id: 'bellflower', name: '风铃草', category: 'starsea' },
  { id: 'violet', name: '紫罗兰', category: 'starsea' },
  { id: 'canna', name: '美人蕉', category: 'starsea' },
  { id: 'portulaca', name: '大花马齿苋', category: 'starsea' },
  { id: 'agapanthus', name: '百子莲', category: 'starsea' },
  { id: 'petunia', name: '矮牵牛', category: 'permanent' },
  { id: 'winter_adonis', name: '冰凌花', category: 'seasonal' },
];

export const WATER_BONUS_INFO = {
  guest: [
    { count: 1, percent: 10 },
    { count: 2, percent: 25 },
    { count: 3, percent: 35 },
    { count: 4, percent: 45 },
  ],
  npc: [
    { count: 1, percent: 15 },
    { count: 2, percent: 25 },
    { count: 3, percent: 35 },
    { count: 4, percent: 50 },
  ],
} as const;

const FAMILY_COLOR_NAMES: Partial<Record<FlowerFamilyId, Partial<Record<FlowerColorId, string>>>> = {
  bellflower: { coral: '浅粉', sky_blue: '淡蓝', rose_pink: '绯粉', starlace: '星漫' },
  amaryllis: { orange: '橘' },
  winter_adonis: { sky_blue: '浅蓝' },
  agapanthus: { baby_blue: '摇蓝' },
  portulaca: { sunset: '绮霞' },
  violet: { fuchsia: '嫣红', primrose: '鹅黄', twilight: '嫣夜', black_velvet: '雾绒' },
};

const COLOR_NAMES: Record<FlowerColorId, string> = {
  white: '白',
  yellow: '黄',
  teal: '青',
  champagne: '香槟',
  lime: '青夏',
  deep_violet: '堇紫',
  pink: '粉',
  blue: '蓝',
  mauve: '紫霞',
  cream: '奶黄',
  black_velvet: '黑绒',
  golden_yellow: '灿黄',
  red: '红',
  tangerine: '炽橙',
  green: '绿',
  pastel_pink: '淡粉',
  purple: '紫',
  blush: '奶桃',
  russet: '瑰茶',
  sunset: '炽霞',
  orange: '橙',
  canary: '雀黄',
  amethyst: '嫣紫',
  coral: '浅粉',
  sky_blue: '淡蓝',
  rose_pink: '绯粉',
  starlace: '星漫',
  fuchsia: '嫣红',
  primrose: '鹅黄',
  twilight: '嫣夜',
  night_star: '星什',
  saffron: '炽金',
  blue_and_white: '蓝白',
  baby_blue: '宝蓝',
  frostwhite: '寒霜',
  jade_gold: '玉金',
  pink_sunset: '霞粉',
  light_purple: '浅紫',
  morning_glory: '朝颜',
  light_blue: '浅蓝',
};

export const COLOR_SWATCHES: Record<FlowerColorId, { bg: string; fg: string; accent?: string }> = {
  white: { bg: '#f4f6f9', fg: '#2b3340' },
  yellow: { bg: '#f5d24e', fg: '#3d2d06' },
  teal: { bg: '#3cb8a8', fg: '#ffffff' },
  champagne: { bg: '#ead2a8', fg: '#443012' },
  lime: { bg: '#9ad85c', fg: '#1f360a' },
  deep_violet: { bg: '#5a3f9c', fg: '#ffffff' },
  pink: { bg: '#f398b8', fg: '#4a1428' },
  blue: { bg: '#4b8be8', fg: '#ffffff' },
  mauve: { bg: '#a478c4', fg: '#ffffff' },
  cream: { bg: '#f7e7a8', fg: '#47360d' },
  black_velvet: { bg: '#2b2633', fg: '#f4e6ff', accent: '#7c4d94' },
  golden_yellow: { bg: '#f4b728', fg: '#3e2902' },
  red: { bg: '#dc4545', fg: '#ffffff' },
  tangerine: { bg: '#f27830', fg: '#ffffff' },
  green: { bg: '#4aa865', fg: '#ffffff' },
  pastel_pink: { bg: '#f8bdd0', fg: '#4c1b2c' },
  purple: { bg: '#8458c9', fg: '#ffffff' },
  blush: { bg: '#f7b6a8', fg: '#4e2018' },
  russet: { bg: '#a84d3a', fg: '#ffffff' },
  sunset: { bg: '#e86652', fg: '#ffffff', accent: '#f5b74c' },
  orange: { bg: '#ee8833', fg: '#ffffff' },
  canary: { bg: '#f7df65', fg: '#3f3205' },
  amethyst: { bg: '#a855c9', fg: '#ffffff' },
  coral: { bg: '#f49a96', fg: '#4d1917' },
  sky_blue: { bg: '#88c9f9', fg: '#14334d' },
  rose_pink: { bg: '#e35d8a', fg: '#ffffff' },
  starlace: { bg: '#7aa7f5', fg: '#ffffff', accent: '#f6d687' },
  fuchsia: { bg: '#d63e78', fg: '#ffffff' },
  primrose: { bg: '#f4e684', fg: '#3d3408' },
  twilight: { bg: '#504282', fg: '#ffffff', accent: '#e089b8' },
  night_star: { bg: '#2f3d73', fg: '#f8e6a2', accent: '#80b6ff' },
  saffron: { bg: '#e89d22', fg: '#3c2503' },
  blue_and_white: { bg: '#7cb5f2', fg: '#162d47', accent: '#ffffff' },
  baby_blue: { bg: '#4c96e6', fg: '#ffffff' },
  frostwhite: { bg: '#dceeff', fg: '#1e3954' },
  jade_gold: { bg: '#b4c964', fg: '#2b340c', accent: '#f0c659' },
  light_purple: { bg: '#d9c2ee', fg: '#42295f' },
  morning_glory: { bg: '#a873ce', fg: '#251135' },
  light_blue: { bg: '#afd9f7', fg: '#193957' },
  pink_sunset: { bg: '#f07fa4', fg: '#ffffff', accent: '#f7bc6c' },
};

const RAW_RECIPES: ReadonlyArray<[FlowerFamilyId, FlowerColorId, FlowerColorId, FlowerColorId]> = [
  ['daisy', 'white', 'yellow', 'pastel_pink'],
  ['daisy', 'teal', 'teal', 'lime'],
  ['daisy', 'pastel_pink', 'lime', 'deep_violet'],

  ['moon_rose', 'pink', 'blue', 'mauve'],
  ['moon_rose', 'teal', 'teal', 'cream'],
  ['moon_rose', 'mauve', 'mauve', 'black_velvet'],

  ['lily', 'yellow', 'white', 'golden_yellow'],
  ['lily', 'teal', 'teal', 'mauve'],
  ['lily', 'mauve', 'mauve', 'black_velvet'],

  ['sunflower', 'yellow', 'red', 'tangerine'],
  ['sunflower', 'green', 'green', 'cream'],
  ['sunflower', 'tangerine', 'cream', 'pastel_pink'],

  ['king_protea', 'purple', 'white', 'blush'],
  ['king_protea', 'red', 'red', 'russet'],
  ['king_protea', 'russet', 'russet', 'sunset'],

  ['amaryllis', 'red', 'white', 'blush'],
  ['amaryllis', 'orange', 'orange', 'canary'],
  ['amaryllis', 'canary', 'canary', 'lime'],

  ['dahlia', 'yellow', 'teal', 'cream'],
  ['dahlia', 'yellow', 'orange', 'pastel_pink'],
  ['dahlia', 'cream', 'pastel_pink', 'blush'],
  ['dahlia', 'pastel_pink', 'pastel_pink', 'amethyst'],

  ['bellflower', 'white', 'white', 'coral'],
  ['bellflower', 'yellow', 'teal', 'sky_blue'],
  ['bellflower', 'yellow', 'coral', 'rose_pink'],
  ['bellflower', 'rose_pink', 'sky_blue', 'starlace'],

  ['violet', 'purple', 'pink', 'fuchsia'],
  ['violet', 'pink', 'teal', 'primrose'],
  ['violet', 'purple', 'fuchsia', 'twilight'],
  ['violet', 'twilight', 'twilight', 'black_velvet'],
  ['violet', 'primrose', 'twilight', 'night_star'],

  ['canna', 'red', 'orange', 'blush'],
  ['canna', 'yellow', 'yellow', 'saffron'],
  ['canna', 'saffron', 'saffron', 'jade_gold'],
  ['canna', 'blush', 'jade_gold', 'champagne'],

  ['portulaca', 'purple', 'white', 'fuchsia'],
  ['portulaca', 'purple', 'yellow', 'tangerine'],
  ['portulaca', 'white', 'fuchsia', 'blush'],
  ['portulaca', 'yellow', 'blush', 'sunset'],
  ['portulaca', 'blush', 'blush', 'pink_sunset'],

  ['agapanthus', 'blue', 'white', 'blue_and_white'],
  ['agapanthus', 'purple', 'white', 'blush'],
  ['agapanthus', 'white', 'blue_and_white', 'baby_blue'],
  ['agapanthus', 'purple', 'blush', 'black_velvet'],

  ['winter_adonis', 'orange', 'white', 'cream'],
  ['winter_adonis', 'red', 'white', 'blush'],
  ['winter_adonis', 'white', 'cream', 'sky_blue'],
  ['winter_adonis', 'white', 'sky_blue', 'frostwhite'],
];

export const FLOWER_RECIPES: readonly FlowerRecipe[] = RAW_RECIPES.map(
  ([family, parentA, parentB, result], idx) => ({
    id: `${family}:${parentA}+${parentB}->${result}#${idx}`,
    family,
    parentA,
    parentB,
    result,
  }),
);

export function flowerKey(family: FlowerFamilyId, color: FlowerColorId): string {
  return `${family}:${color}`;
}

const EN_FLOWER_CATEGORIES: Record<FlowerCategoryId | 'all', string> = {
  all: 'All Families',
  permanent: 'Permanent',
  starsea: 'Starsea',
  seasonal: 'Seasonal',
};

const VI_FLOWER_CATEGORIES: Record<FlowerCategoryId | 'all', string> = {
  all: 'Tất cả họ hoa',
  permanent: 'Thường trú',
  starsea: 'Biển Sao',
  seasonal: 'Theo mùa',
};

const EXTRA_FLOWER_CATEGORIES: Record<'zh-TW' | 'ja' | 'ko', Record<FlowerCategoryId | 'all', string>> = {
  'zh-TW': {
    all: '全部花系',
    permanent: '常駐',
    starsea: '星海',
    seasonal: '季節限定',
  },
  ja: {
    all: 'すべての花',
    permanent: '常設',
    starsea: '星の海',
    seasonal: '季節限定',
  },
  ko: {
    all: '모든 꽃 계열',
    permanent: '상시',
    starsea: '별바다',
    seasonal: '시즌 한정',
  },
};

const EXTRA_COLOR_NAMES: Record<'zh-TW' | 'ja' | 'ko', Record<FlowerColorId, string>> = {
  'zh-TW': {
    white: '白',
    yellow: '黃',
    teal: '青',
    champagne: '香檳',
    lime: '青檸',
    deep_violet: '深紫',
    pink: '粉',
    blue: '藍',
    mauve: '紫霞',
    cream: '奶黃',
    black_velvet: '黑絨',
    golden_yellow: '金黃',
    red: '紅',
    tangerine: '橘',
    green: '綠',
    pastel_pink: '淺粉',
    purple: '紫',
    blush: '粉橘',
    russet: '紅褐',
    sunset: '晚霞',
    orange: '橙',
    canary: '鵝黃',
    amethyst: '紫晶',
    coral: '珊瑚',
    sky_blue: '天藍',
    rose_pink: '玫瑰粉',
    starlace: '星紗',
    fuchsia: '桃紅',
    primrose: '櫻草',
    twilight: '暮紫',
    night_star: '夜星',
    saffron: '番紅',
    blue_and_white: '青花',
    baby_blue: '淺藍',
    frostwhite: '霜白',
    jade_gold: '翠金',
    pink_sunset: '粉霞',
    light_purple: '淡紫',
    morning_glory: '朝顏',
    light_blue: '淡藍',
  },
  ja: {
    white: '白',
    yellow: '黄',
    teal: '青緑',
    champagne: 'シャンパン',
    lime: 'ライム',
    deep_violet: '濃紫',
    pink: 'ピンク',
    blue: '青',
    mauve: 'モーブ',
    cream: 'クリーム',
    black_velvet: '黒ベルベット',
    golden_yellow: '黄金',
    red: '赤',
    tangerine: 'ミカン',
    green: '緑',
    pastel_pink: '淡ピンク',
    purple: '紫',
    blush: 'ピーチ',
    russet: '赤茶',
    sunset: '夕焼け',
    orange: 'オレンジ',
    canary: 'カナリア',
    amethyst: 'アメジスト',
    coral: 'コーラル',
    sky_blue: '空色',
    rose_pink: 'ローズピンク',
    starlace: 'スターレース',
    fuchsia: 'フューシャ',
    primrose: 'プリムローズ',
    twilight: 'トワイライト',
    night_star: '夜星',
    saffron: 'サフラン',
    blue_and_white: '青白',
    baby_blue: 'サファイア',
    frostwhite: '霜白',
    jade_gold: '翡翠金',
    pink_sunset: 'ピンク夕焼け',
    light_purple: '薄紫',
    morning_glory: '朝顔',
    light_blue: '水色',
  },
  ko: {
    white: '하양',
    yellow: '노랑',
    teal: '청록',
    champagne: '샴페인',
    lime: '라임',
    deep_violet: '진보라',
    pink: '분홍',
    blue: '파랑',
    mauve: '모브',
    cream: '크림',
    black_velvet: '블랙 벨벳',
    golden_yellow: '황금',
    red: '빨강',
    tangerine: '귤빛',
    green: '초록',
    pastel_pink: '연분홍',
    purple: '보라',
    blush: '피치',
    russet: '적갈',
    sunset: '노을',
    orange: '주황',
    canary: '카나리아',
    amethyst: '자수정',
    coral: '코랄',
    sky_blue: '하늘',
    rose_pink: '로즈핑크',
    starlace: '스타레이스',
    fuchsia: '푸시아',
    primrose: '프림로즈',
    twilight: '황혼',
    night_star: '밤별',
    saffron: '사프란',
    blue_and_white: '청백',
    baby_blue: '사파이어',
    frostwhite: '서리백',
    jade_gold: '비취금',
    pink_sunset: '분홍 노을',
    light_purple: '연보라',
    morning_glory: '나팔꽃',
    light_blue: '연파랑',
  },
};

const EN_FLOWER_FAMILY_NAMES: Record<FlowerFamilyId, string> = {
  daisy: 'Daisy',
  moon_rose: 'Moon Rose',
  lily: 'Lily',
  sunflower: 'Sunflower',
  king_protea: 'King Protea',
  amaryllis: 'Amaryllis',
  dahlia: 'Dahlia',
  bellflower: 'Bellflower',
  violet: 'Violet',
  canna: 'Canna',
  portulaca: 'Portulaca',
  agapanthus: 'Agapanthus',
  winter_adonis: 'Winter Adonis',
  petunia: 'Petunia',
};

const EN_FAMILY_COLOR_NAMES: Partial<Record<FlowerFamilyId, Partial<Record<FlowerColorId, string>>>> = {
  bellflower: { coral: 'Soft Pink', sky_blue: 'Pale Blue', rose_pink: 'Rose Pink', starlace: 'Starlace' },
  amaryllis: { orange: 'Tangerine' },
  winter_adonis: { sky_blue: 'Ice Blue' },
  agapanthus: { baby_blue: 'Cradle Blue' },
  portulaca: { sunset: 'Rosy Sunset' },
  violet: { fuchsia: 'Fuchsia', primrose: 'Primrose', twilight: 'Twilight', black_velvet: 'Mist Velvet' },
};

const EN_COLOR_NAMES: Record<FlowerColorId, string> = {
  white: 'White',
  yellow: 'Yellow',
  teal: 'Teal',
  champagne: 'Champagne',
  lime: 'Lime',
  deep_violet: 'Deep Violet',
  pink: 'Pink',
  blue: 'Blue',
  mauve: 'Mauve',
  cream: 'Cream',
  black_velvet: 'Black Velvet',
  golden_yellow: 'Golden',
  red: 'Red',
  tangerine: 'Tangerine',
  green: 'Green',
  pastel_pink: 'Pastel Pink',
  purple: 'Purple',
  blush: 'Blush Peach',
  russet: 'Russet',
  sunset: 'Sunset',
  orange: 'Orange',
  canary: 'Canary',
  amethyst: 'Amethyst',
  coral: 'Coral',
  sky_blue: 'Sky Blue',
  rose_pink: 'Rose Pink',
  starlace: 'Starlace',
  fuchsia: 'Fuchsia',
  primrose: 'Primrose',
  twilight: 'Twilight',
  night_star: 'Night Star',
  saffron: 'Saffron',
  blue_and_white: 'Blue & White',
  baby_blue: 'Sapphire',
  frostwhite: 'Frostwhite',
  jade_gold: 'Jade Gold',
  pink_sunset: 'Pink Sunset',
  light_purple: 'Light Purple',
  morning_glory: 'Morning Glory',
  light_blue: 'Light Blue',
};

function isZhLocale(): boolean {
  return (i18n.language || '').toLowerCase().startsWith('zh');
}

export function getFlowerCategoryLabel(id: FlowerCategoryId | 'all'): string {
  const packLocale = resolveHandbookPackLocale(i18n.language || 'zh-CN');
  if (packLocale === 'vi') return VI_FLOWER_CATEGORIES[id];
  if (packLocale === 'zh-TW' || packLocale === 'ja' || packLocale === 'ko') {
    return EXTRA_FLOWER_CATEGORIES[packLocale][id];
  }
  if (packLocale === 'en') return EN_FLOWER_CATEGORIES[id];
  return FLOWER_CATEGORIES.find((c) => c.id === id)?.label ?? id;
}

export function getFamilyDef(family: FlowerFamilyId): FlowerFamilyDef {
  return FLOWER_FAMILIES.find((f) => f.id === family) ?? FLOWER_FAMILIES[0];
}

export function getFamilyName(family: FlowerFamilyId): string {
  const lang = i18n.language || 'zh-CN';
  const packLocale = resolveHandbookPackLocale(lang);
  if (packLocale === 'vi' && VI_FLOWER_FAMILY_NAMES[family]) return VI_FLOWER_FAMILY_NAMES[family];
  if (packLocale === 'zh-TW' || packLocale === 'ja' || packLocale === 'ko') {
    return localizedFlowerFamilyName(family, lang) ?? EN_FLOWER_FAMILY_NAMES[family] ?? getFamilyDef(family).name;
  }
  if (packLocale === 'en') return EN_FLOWER_FAMILY_NAMES[family] ?? family;
  return getFamilyDef(family).name;
}

const viColorBaseCache = new Map<FlowerFamilyId, readonly string[]>();

/**
 * Word prefixes shared by at least two official Vietnamese variant names of a family, longest first.
 * The wiki names are not uniform (e.g. "Hoa Huệ Tây Đào Sữa" vs "Huệ Tây Cam", "Cây Hoa Chuông Lam Nhạt").
 */
function viColorBases(family: FlowerFamilyId): readonly string[] {
  const cached = viColorBaseCache.get(family);
  if (cached) return cached;
  const counts = new Map<string, number>();
  for (const { color } of getFamilyColorTiers(family)) {
    const words = vietnameseName(getFlowerZhDisplayName(family, color))?.split(' ') ?? [];
    for (let length = 1; length < words.length; length++) {
      const prefix = words.slice(0, length).join(' ');
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
  }
  const bases = [...counts].filter(([, count]) => count >= 2).map(([prefix]) => prefix);
  const familyName = VI_FLOWER_FAMILY_NAMES[family];
  if (familyName && !bases.includes(familyName)) bases.push(familyName);
  bases.sort((a, b) => b.split(' ').length - a.split(' ').length);
  viColorBaseCache.set(family, bases);
  return bases;
}

function viColorName(family: FlowerFamilyId, color: FlowerColorId): string | undefined {
  const variant = vietnameseName(getFlowerZhDisplayName(family, color));
  if (!variant) return undefined;
  const padded = ` ${variant} `;
  for (const base of viColorBases(family)) {
    const index = padded.indexOf(` ${base} `);
    if (index < 0) continue;
    const rest = padded.slice(index + base.length + 2).trim();
    if (rest) return rest;
  }
  // The plain family flower (purple violet) has no colour word in its official name.
  return family === 'violet' && color === 'purple' ? 'Tím' : undefined;
}

export function getColorName(family: FlowerFamilyId, color: FlowerColorId): string {
  const lang = i18n.language || 'zh-CN';
  const packLocale = resolveHandbookPackLocale(lang);
  if (packLocale === 'vi') {
    const vi = viColorName(family, color);
    if (vi) return vi;
  }
  if (packLocale === 'zh-TW' || packLocale === 'ja' || packLocale === 'ko') {
    const variant = localizedPackName(getFlowerZhDisplayName(family, color), lang);
    const famName = localizedFlowerFamilyName(family, lang);
    if (variant && famName && variant.endsWith(famName) && variant.length > famName.length) {
      const stripped = variant.slice(0, variant.length - famName.length).replace(/[の\s・]+$/, '').trim();
      if (stripped) return stripped;
    }
    return EXTRA_COLOR_NAMES[packLocale][color];
  }
  if (!isZhLocale()) {
    return EN_FAMILY_COLOR_NAMES[family]?.[color] ?? EN_COLOR_NAMES[color];
  }
  return FAMILY_COLOR_NAMES[family]?.[color] ?? COLOR_NAMES[color];
}

export function getFlowerDisplayName(family: FlowerFamilyId, color: FlowerColorId): string {
  const lang = i18n.language || 'zh-CN';
  const packLocale = resolveHandbookPackLocale(lang);
  if (packLocale === 'vi') {
    // Vietnamese puts the colour after the flower name.
    return vietnameseName(getFlowerZhDisplayName(family, color)) ?? `${getFamilyName(family)} ${getColorName(family, color)}`;
  }
  if (packLocale === 'zh-TW' || packLocale === 'ja' || packLocale === 'ko') {
    const official = localizedPackName(getFlowerZhDisplayName(family, color), lang);
    if (official) return official;
    return packLocale === 'ko'
      ? `${getColorName(family, color)} ${getFamilyName(family)}`
      : `${getColorName(family, color)}${getFamilyName(family)}`;
  }
  if (!isZhLocale()) {
    return `${getColorName(family, color)} ${getFamilyName(family)}`;
  }
  return getFlowerIconName(family, color);
}

export function getFlowerIconName(family: FlowerFamilyId, color: FlowerColorId): string {
  if (family === 'violet' && color === 'purple') return getFamilyDef(family).name;
  const label = FAMILY_COLOR_NAMES[family]?.[color] ?? COLOR_NAMES[color];
  return `${label}${getFamilyDef(family).name}`;
}

/** Always returns the Chinese wiki-key flower name for exact ItemIcon lookup regardless of active UI locale. */
export function getFlowerZhDisplayName(family: FlowerFamilyId, color: FlowerColorId): string {
  if (family === 'violet' && color === 'purple') {
    return getFamilyDef(family).name;
  }
  const colorZh = FAMILY_COLOR_NAMES[family]?.[color] ?? COLOR_NAMES[color];
  return `${colorZh}${getFamilyDef(family).name}`;
}

export function getFamilyRecipes(family: FlowerFamilyId): FlowerRecipe[] {
  return FLOWER_RECIPES.filter((r) => r.family === family);
}

const FLOWER_COLOR_TIERS: Partial<Record<FlowerFamilyId, ReadonlyArray<{ color: FlowerColorId; generation: number }>>> = {
  petunia: [
    { color: 'white', generation: 0 },
    { color: 'red', generation: 0 },
    { color: 'purple', generation: 0 },
    { color: 'light_purple', generation: 1 },
    { color: 'morning_glory', generation: 1 },
    { color: 'light_blue', generation: 1 },
  ],
};

/** 获取某花系的全部颜色及其杂交代数（0=基础色，1=一代，2=二代…） */
export function getFamilyColorTiers(
  family: FlowerFamilyId,
): Array<{ color: FlowerColorId; generation: number }> {
  const registered = FLOWER_COLOR_TIERS[family];
  if (registered) return registered.map((entry) => ({ ...entry }));
  const recipes = getFamilyRecipes(family);
  const allColors = new Set<FlowerColorId>();
  const resultColors = new Set<FlowerColorId>();
  for (const r of recipes) {
    allColors.add(r.parentA);
    allColors.add(r.parentB);
    allColors.add(r.result);
    resultColors.add(r.result);
  }
  const gen = new Map<FlowerColorId, number>();
  for (const c of allColors) {
    if (!resultColors.has(c)) gen.set(c, 0);
  }
  for (let pass = 0; pass < 6; pass++) {
    for (const r of recipes) {
      const ga = gen.get(r.parentA);
      const gb = gen.get(r.parentB);
      if (ga !== undefined && gb !== undefined) {
        const next = Math.max(ga, gb) + 1;
        const prev = gen.get(r.result);
        if (prev === undefined || next < prev) {
          gen.set(r.result, next);
        }
      }
    }
  }
  return Array.from(allColors)
    .map((color) => ({ color, generation: gen.get(color) ?? 1 }))
    .sort((a, b) => a.generation - b.generation);
}

/** 递归构建目标花色的多代繁育路径树 */
export function buildBreedingTree(
  family: FlowerFamilyId,
  color: FlowerColorId,
  visited: Set<FlowerColorId> = new Set(),
): BreedingTreeNode {
  const recipes = getFamilyRecipes(family).filter((r) => r.result === color);
  if (recipes.length === 0 || visited.has(color)) {
    const registeredTier = FLOWER_COLOR_TIERS[family]?.find((tier) => tier.color === color);
    return { family, color, isBase: recipes.length === 0 && (!registeredTier || registeredTier.generation === 0), recipes: [] };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(color);
  return {
    family,
    color,
    isBase: false,
    recipes: recipes.map((recipe) => ({
      recipe,
      parentA: buildBreedingTree(family, recipe.parentA, nextVisited),
      parentB: buildBreedingTree(family, recipe.parentB, nextVisited),
    })),
  };
}

function findMatchingRecipes(
  a: FlowerPlantCell,
  b: FlowerPlantCell,
): FlowerRecipe[] {
  if (a.family !== b.family) return [];
  return FLOWER_RECIPES.filter(
    (r) =>
      r.family === a.family &&
      ((r.parentA === a.color && r.parentB === b.color) ||
        (r.parentA === b.color && r.parentB === a.color)),
  );
}

/** 根据官方浇水次数表查询加成百分比（0~4 次） */
export function getWaterBonusPct(type: 'guest' | 'npc', count: number): number {
  const clamped = Math.max(0, Math.min(4, Math.floor(count)));
  if (clamped === 0) return 0;
  return WATER_BONUS_INFO[type][clamped - 1].percent;
}

/** 结合可调基础参考概率与官方浇水倍率，计算单次判定参考成功率 */
export function computeEffectiveBreedingRate(
  baseRate: number,
  guestWaterCount: number,
  npcWaterCount: number,
): number {
  const safeBase = Math.max(0.005, Math.min(0.5, baseRate));
  const guestPct = getWaterBonusPct('guest', guestWaterCount);
  const npcPct = getWaterBonusPct('npc', npcWaterCount);
  return Math.min(0.95, safeBase * (1 + (guestPct + npcPct) / 100));
}

/** 检查一条异色配方是否存在「亲本自交串色」副产物风险 */
export function getRecipeByproductColors(
  family: FlowerFamilyId,
  parentA: FlowerColorId,
  parentB: FlowerColorId,
  targetColor: FlowerColorId,
): FlowerColorId[] {
  const colors = new Set<FlowerColorId>();
  const candidates: Array<[FlowerColorId, FlowerColorId]> =
    parentA === parentB
      ? [[parentA, parentA]]
      : [
          [parentA, parentA],
          [parentB, parentB],
          [parentA, parentB],
        ];
  for (const [c1, c2] of candidates) {
    for (const r of FLOWER_RECIPES) {
      if (
        r.family === family &&
        ((r.parentA === c1 && r.parentB === c2) || (r.parentA === c2 && r.parentB === c1)) &&
        r.result !== targetColor
      ) {
        colors.add(r.result);
      }
    }
  }
  return Array.from(colors);
}

const NEIGHBOR_DIRS_8: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [-1, 0],
  [-1, 1],
  [0, -1],
  [0, 1],
  [1, -1],
  [1, 0],
  [1, 1],
];

/** 按游戏真实规则计算整块花田的杂交判定次数、串色副产物与产出分布 */
export function evaluateGarden(
  rows: number,
  cols: number,
  cells: ReadonlyArray<FlowerPlantCell | null>,
  options: GardenEvaluationOptions = {},
): GardenEvaluation {
  const total = rows * cols;
  const obstacles = options.obstacles;
  const boundaryMode: BoundaryMode = options.boundaryMode ?? 'walled';
  const targetColorSet =
    options.targetColors && options.targetColors.length > 0
      ? new Set<FlowerColorId>(options.targetColors)
      : options.targetColor !== undefined
        ? new Set<FlowerColorId>([options.targetColor])
        : null;
  const hasTarget = options.targetFamily !== undefined && targetColorSet !== null;

  const perCell: CellEvalResult[] = new Array(total);
  let totalJudgments = 0;
  let targetJudgments = 0;
  let byproductJudgments = 0;
  let plantedCount = 0;
  let blockedCount = 0;
  let obstacleCount = 0;
  let minR = rows;
  let maxR = -1;
  let minC = cols;
  let maxC = -1;

  const activeSpawnKeys = new Set<string>();
  const outcomeMap = new Map<
    string,
    { family: FlowerFamilyId; color: FlowerColorId; judgments: number; isTarget: boolean }
  >();

  const isEmpty = (r: number, c: number): boolean => {
    if (r < 0 || r >= rows || c < 0 || c >= cols) {
      return boundaryMode === 'open_grass';
    }
    const idx = r * cols + c;
    return !obstacles?.[idx] && cells[idx] === null;
  };

  for (let i = 0; i < total; i++) {
    if (obstacles?.[i]) {
      obstacleCount++;
      perCell[i] = {
        judgments: 0,
        targetJudgments: 0,
        byproductJudgments: 0,
        openNeighborCount: 0,
        blocked: false,
        producedColors: [],
      };
      continue;
    }
    const plant = cells[i];
    if (!plant) {
      perCell[i] = {
        judgments: 0,
        targetJudgments: 0,
        byproductJudgments: 0,
        openNeighborCount: 0,
        blocked: false,
        producedColors: [],
      };
      continue;
    }
    plantedCount++;
    const r = Math.floor(i / cols);
    const c = i % cols;
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (c < minC) minC = c;
    if (c > maxC) maxC = c;

    const openNeighborCoords: Array<[number, number]> = [];
    for (const [dr, dc] of NEIGHBOR_DIRS_8) {
      const er = r + dr;
      const ec = c + dc;
      if (isEmpty(er, ec)) openNeighborCoords.push([er, ec]);
    }

    if (openNeighborCoords.length === 0) {
      blockedCount++;
      perCell[i] = {
        judgments: 0,
        targetJudgments: 0,
        byproductJudgments: 0,
        openNeighborCount: 0,
        blocked: true,
        producedColors: [],
      };
      continue;
    }

    let count = 0;
    let cellTarget = 0;
    let cellByproduct = 0;
    const produced = new Set<FlowerColorId>();

    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        const nIdx = nr * cols + nc;
        if (obstacles?.[nIdx]) continue;
        const neighbor = cells[nIdx];
        if (!neighbor) continue;
        const matches = findMatchingRecipes(plant, neighbor);
        if (matches.length === 0) continue;
        count++;
        totalJudgments++;

        let matchedTarget = false;
        for (const m of matches) {
          const isT =
            !hasTarget ||
            (m.family === options.targetFamily && (targetColorSet?.has(m.result) ?? false));
          if (isT) matchedTarget = true;
          produced.add(m.result);
          const key = flowerKey(m.family, m.result);
          const existing = outcomeMap.get(key);
          if (existing) {
            existing.judgments++;
          } else {
            outcomeMap.set(key, {
              family: m.family,
              color: m.result,
              judgments: 1,
              isTarget: isT,
            });
          }
        }
        if (matchedTarget) {
          cellTarget++;
          targetJudgments++;
        } else {
          cellByproduct++;
          byproductJudgments++;
        }
      }
    }

    if (count > 0) {
      for (const [er, ec] of openNeighborCoords) {
        activeSpawnKeys.add(`${er},${ec}`);
      }
    }

    perCell[i] = {
      judgments: count,
      targetJudgments: cellTarget,
      byproductJudgments: cellByproduct,
      openNeighborCount: openNeighborCoords.length,
      blocked: false,
      producedColors: Array.from(produced),
    };
  }

  const outcomeCounts = Array.from(outcomeMap.values()).sort((a, b) => {
    if (a.isTarget !== b.isTarget) return a.isTarget ? -1 : 1;
    return b.judgments - a.judgments;
  });

  return {
    totalJudgments,
    targetJudgments: hasTarget ? targetJudgments : totalJudgments,
    byproductJudgments: hasTarget ? byproductJudgments : 0,
    plantedCount,
    blockedCount,
    obstacleCount,
    playableCount: total - obstacleCount,
    activeSpawnSlots: activeSpawnKeys.size,
    boundingBoxRows: maxR >= minR ? maxR - minR + 1 : 0,
    boundingBoxCols: maxC >= minC ? maxC - minC + 1 : 0,
    perCell,
    outcomeCounts,
  };
}

/**
 * 基于空位碰撞模型 + 精确泊松二项分布（Poisson-Binomial DP），
 * 估算当前阵型在给定参考概率与浇水加成下的次日目标花色产出期望与概率分布。
 */
export function estimateYieldDistribution(
  rows: number,
  cols: number,
  cells: ReadonlyArray<FlowerPlantCell | null>,
  options: GardenEvaluationOptions & {
    baseRate: number;
    guestWaterCount: number;
    npcWaterCount: number;
  },
): YieldEstimate {
  const boundaryMode: BoundaryMode = options.boundaryMode ?? 'walled';
  const obstacles = options.obstacles;
  const guestBonusPct = getWaterBonusPct('guest', options.guestWaterCount);
  const npcBonusPct = getWaterBonusPct('npc', options.npcWaterCount);
  const effectiveRate = computeEffectiveBreedingRate(
    options.baseRate,
    options.guestWaterCount,
    options.npcWaterCount,
  );
  const evalResult = evaluateGarden(rows, cols, cells, options);
  const targetColorSet =
    options.targetColors && options.targetColors.length > 0
      ? new Set<FlowerColorId>(options.targetColors)
      : options.targetColor !== undefined
        ? new Set<FlowerColorId>([options.targetColor])
        : null;
  const hasTarget = options.targetFamily !== undefined && targetColorSet !== null;

  const isEmpty = (r: number, c: number): boolean => {
    if (r < 0 || r >= rows || c < 0 || c >= cols) {
      return boundaryMode === 'open_grass';
    }
    const idx = r * cols + c;
    return !obstacles?.[idx] && cells[idx] === null;
  };

  // 为每个可出苗空位累积「落入任意新花概率」以及「各目标花色 vs 副产物到达强度」
  const slotMap = new Map<
    string,
    {
      noHit: number;
      lambdaTarget: number;
      lambdaByproduct: number;
      lambdaByTarget: Map<string, { family: FlowerFamilyId; color: FlowerColorId; lambda: number }>;
    }
  >();

  for (let i = 0; i < rows * cols; i++) {
    const info = evalResult.perCell[i];
    if (!info || info.blocked || info.judgments <= 0 || info.openNeighborCount <= 0) continue;
    const plant = cells[i];
    if (!plant) continue;
    const r = Math.floor(i / cols);
    const c = i % cols;
    const d = info.openNeighborCount;
    const hitPerRoll = Math.min(0.9999, effectiveRate / d);
    const negLogNoHit = -Math.log(1 - hitPerRoll);
    const factorAll = Math.pow(1 - hitPerRoll, info.judgments);
    const lTarget = info.targetJudgments * negLogNoHit;
    const lByproduct = info.byproductJudgments * negLogNoHit;

    // 按实际邻域配对细分每个目标花色的到达强度
    const cellTargetCounts = new Map<string, { family: FlowerFamilyId; color: FlowerColorId; count: number }>();
    if (info.targetJudgments > 0) {
      for (const [dr, dc] of NEIGHBOR_DIRS_8) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        const nIdx = nr * cols + nc;
        if (obstacles?.[nIdx]) continue;
        const neighbor = cells[nIdx];
        if (!neighbor) continue;
        const matches = findMatchingRecipes(plant, neighbor);
        for (const m of matches) {
          const isT =
            !hasTarget ||
            (m.family === options.targetFamily && (targetColorSet?.has(m.result) ?? false));
          if (!isT) continue;
          const tk = flowerKey(m.family, m.result);
          const curEntry = cellTargetCounts.get(tk);
          if (curEntry) curEntry.count++;
          else cellTargetCounts.set(tk, { family: m.family, color: m.result, count: 1 });
        }
      }
    }

    for (const [dr, dc] of NEIGHBOR_DIRS_8) {
      const er = r + dr;
      const ec = c + dc;
      if (!isEmpty(er, ec)) continue;
      const key = `${er},${ec}`;
      let slot = slotMap.get(key);
      if (slot) {
        slot.noHit *= factorAll;
        slot.lambdaTarget += lTarget;
        slot.lambdaByproduct += lByproduct;
      } else {
        slot = {
          noHit: factorAll,
          lambdaTarget: lTarget,
          lambdaByproduct: lByproduct,
          lambdaByTarget: new Map(),
        };
        slotMap.set(key, slot);
      }
      for (const [tk, entry] of cellTargetCounts) {
        const addL = entry.count * negLogNoHit;
        const prev = slot.lambdaByTarget.get(tk);
        if (prev) prev.lambda += addL;
        else slot.lambdaByTarget.set(tk, { family: entry.family, color: entry.color, lambda: addL });
      }
    }
  }

  const slotTargetProbs: number[] = [];
  const perTargetExpMap = new Map<string, { family: FlowerFamilyId; color: FlowerColorId; exp: number }>();
  for (const slot of slotMap.values()) {
    const totalLambda = slot.lambdaTarget + slot.lambdaByproduct;
    if (totalLambda <= 0 || slot.lambdaTarget <= 0) continue;
    const anyProb = 1 - slot.noHit;
    const targetProb = anyProb * (slot.lambdaTarget / totalLambda);
    if (targetProb > 1e-9) {
      slotTargetProbs.push(Math.min(1, targetProb));
    }
    for (const [tk, entry] of slot.lambdaByTarget) {
      const share = anyProb * (entry.lambda / totalLambda);
      const prev = perTargetExpMap.get(tk);
      if (prev) prev.exp += share;
      else perTargetExpMap.set(tk, { family: entry.family, color: entry.color, exp: share });
    }
  }

  // 精确泊松二项分布 DP：O(E^2)，E <= 60 时耗时 < 0.05ms
  let dp = [1];
  for (const pe of slotTargetProbs) {
    const next = new Array<number>(dp.length + 1).fill(0);
    const oneMinus = 1 - pe;
    for (let k = 0; k < dp.length; k++) {
      next[k] += dp[k] * oneMinus;
      next[k + 1] += dp[k] * pe;
    }
    dp = next;
  }

  const expectedTargetYield = slotTargetProbs.reduce((s, p) => s + p, 0);
  const rawExpectedTarget = evalResult.targetJudgments * effectiveRate;
  const collisionLoss = Math.max(0, rawExpectedTarget - expectedTargetYield);
  const atLeastOneProb = dp.length > 1 ? Math.max(0, Math.min(1, 1 - dp[0])) : 0;

  // 合并展示柱状桶：0, 1, 2, ..., maxBin+
  const maxExplicit = Math.min(5, Math.max(3, dp.length - 1));
  const distribution: YieldDistributionBin[] = [];
  for (let k = 0; k < maxExplicit; k++) {
    distribution.push({
      count: k,
      label: `${k}`,
      prob: dp[k] ?? 0,
    });
  }
  let tailProb = 0;
  for (let k = maxExplicit; k < dp.length; k++) {
    tailProb += dp[k];
  }
  if (dp.length - 1 > maxExplicit) {
    distribution.push({
      count: maxExplicit,
      label: `${maxExplicit}+`,
      prob: tailProb,
    });
  } else if (maxExplicit < dp.length) {
    distribution.push({
      count: maxExplicit,
      label: `${maxExplicit}`,
      prob: tailProb,
    });
  }

  const perTargetYields: PerTargetYield[] = evalResult.outcomeCounts
    .filter((o) => o.isTarget)
    .map((o) => ({
      family: o.family,
      color: o.color,
      judgments: o.judgments,
      expectedYield: perTargetExpMap.get(flowerKey(o.family, o.color))?.exp ?? 0,
    }));

  return {
    baseRate: options.baseRate,
    guestBonusPct,
    npcBonusPct,
    effectiveRate,
    rawExpectedTarget,
    expectedTargetYield,
    collisionLoss,
    atLeastOneProb,
    activeSpawnSlots: slotMap.size,
    distribution,
    perTargetYields,
  };
}

interface CandidateScore {
  targetJudgments: number;
  checksByRank?: number[];
  byproductJudgments: number;
  expectedYield: number;
  planted: number;
  bboxArea: number;
  bboxPerim: number;
}

/** 判断两个候选阵型谁更优（支持最高判定 / 最高期望，严格防串色，以及同分避串色/少撞格/少废株/紧凑度排序） */
function isBetterScore(
  a: CandidateScore,
  b: CandidateScore,
  strictNoByproduct: boolean,
  objective: SolveObjective,
): boolean {
  if (strictNoByproduct) {
    const aValid = a.byproductJudgments === 0;
    const bValid = b.byproductJudgments === 0;
    if (aValid !== bValid) return aValid;
    if (!aValid && a.byproductJudgments !== b.byproductJudgments) {
      return a.byproductJudgments < b.byproductJudgments;
    }
  }

  const differentYield = Math.abs(a.expectedYield - b.expectedYield) > 1e-6;
  if (objective === 'max_expected' && differentYield) return a.expectedYield > b.expectedYield;
  if (a.targetJudgments !== b.targetJudgments) return a.targetJudgments > b.targetJudgments;
  if (a.byproductJudgments !== b.byproductJudgments) {
    return a.byproductJudgments < b.byproductJudgments;
  }
  // 链式混种不能任意互换亲本。同等总判定和串色下，按目标优先级逐档比较。
  if (a.checksByRank && b.checksByRank) {
    for (let i = a.checksByRank.length - 1; i > 0; i--) {
      if (a.checksByRank[i] !== b.checksByRank[i]) return a.checksByRank[i] > b.checksByRank[i];
    }
  }
  if (differentYield) return a.expectedYield > b.expectedYield;

  if (a.planted !== b.planted) return a.planted < b.planted;
  if (a.bboxArea !== b.bboxArea) return a.bboxArea < b.bboxArea;
  if (a.bboxPerim !== b.bboxPerim) return a.bboxPerim < b.bboxPerim;
  return false;
}

interface FastEvalContext {
  rows: number;
  cols: number;
  openGrass: boolean;
  selfCross: boolean;
  aByproduct: boolean;
  bByproduct: boolean;
  effectiveRate: number;
  oneMinusHitByOpen: Float64Array;
  negLogByOpen: Float64Array;
  padCols: number;
  slotNoHit: Float64Array;
  slotLambdaT: Float64Array;
  slotLambdaB: Float64Array;
  touchedSlots: Int32Array;
}

function createFastEvalContext(
  rows: number,
  cols: number,
  openGrass: boolean,
  selfCross: boolean,
  aByproduct: boolean,
  bByproduct: boolean,
  effectiveRate: number,
): FastEvalContext {
  const padRows = rows + 2;
  const padCols = cols + 2;
  const padTotal = padRows * padCols;
  const slotNoHit = new Float64Array(padTotal);
  slotNoHit.fill(1);
  const clampedRate = Math.max(0.005, Math.min(0.95, effectiveRate));
  const oneMinusHitByOpen = new Float64Array(9);
  const negLogByOpen = new Float64Array(9);
  for (let d = 1; d <= 8; d++) {
    const h = Math.min(0.9999, clampedRate / d);
    oneMinusHitByOpen[d] = 1 - h;
    negLogByOpen[d] = -Math.log(1 - h);
  }
  return {
    rows,
    cols,
    openGrass,
    selfCross,
    aByproduct,
    bByproduct,
    effectiveRate: clampedRate,
    oneMinusHitByOpen,
    negLogByOpen,
    padCols,
    slotNoHit,
    slotLambdaT: new Float64Array(padTotal),
    slotLambdaB: new Float64Array(padTotal),
    touchedSlots: new Int32Array(padTotal),
  };
}

const NEIGHBOR_DR8 = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);
const NEIGHBOR_DC8 = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);

/** 高速零分配评估函数（grid: -1=障碍, 0=空位, 1=A, 2=B） */
function fastEvaluateGrid(grid: Int8Array, ctx: FastEvalContext): CandidateScore {
  const {
    rows,
    cols,
    openGrass,
    selfCross,
    aByproduct,
    bByproduct,
    oneMinusHitByOpen,
    negLogByOpen,
    padCols,
    slotNoHit,
    slotLambdaT,
    slotLambdaB,
    touchedSlots,
  } = ctx;

  let targetJudgments = 0;
  let byproductJudgments = 0;
  let planted = 0;
  let minR = rows;
  let maxR = -1;
  let minC = cols;
  let maxC = -1;
  let touchedCount = 0;

  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const v = grid[rowOff + c];
      if (v <= 0) continue;
      planted++;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;

      let openCnt = 0;
      let openMask = 0;
      let cellT = 0;
      let cellB = 0;
      const wantTarget = selfCross ? 1 : v === 1 ? 2 : 1;
      const hasSelfByproduct = !selfCross && (v === 1 ? aByproduct : bByproduct);

      for (let di = 0; di < 8; di++) {
        const nr = r + NEIGHBOR_DR8[di];
        const nc = c + NEIGHBOR_DC8[di];
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) {
          if (openGrass) {
            openCnt++;
            openMask |= 1 << di;
          }
          continue;
        }
        const nv = grid[nr * cols + nc];
        if (nv === 0) {
          openCnt++;
          openMask |= 1 << di;
        } else if (nv > 0) {
          if (nv === wantTarget) {
            cellT++;
          } else if (hasSelfByproduct && nv === v) {
            cellB++;
          }
        }
      }

      if (openCnt === 0 || (cellT === 0 && cellB === 0)) continue;
      targetJudgments += cellT;
      byproductJudgments += cellB;

      const negLogNoHit = negLogByOpen[openCnt];
      const baseNoHit = oneMinusHitByOpen[openCnt];
      const rolls = cellT + cellB;
      let factorAll = baseNoHit;
      for (let k = 1; k < rolls; k++) factorAll *= baseNoHit;
      const lT = cellT * negLogNoHit;
      const lB = cellB * negLogNoHit;

      const pr = r + 1;
      const pc = c + 1;
      for (let di = 0; di < 8; di++) {
        if ((openMask & (1 << di)) === 0) continue;
        const si = (pr + NEIGHBOR_DR8[di]) * padCols + (pc + NEIGHBOR_DC8[di]);
        if (slotLambdaT[si] === 0 && slotLambdaB[si] === 0) touchedSlots[touchedCount++] = si;
        slotNoHit[si] *= factorAll;
        slotLambdaT[si] += lT;
        slotLambdaB[si] += lB;
      }
    }
  }

  let expectedYield = 0;
  for (let t = 0; t < touchedCount; t++) {
    const si = touchedSlots[t];
    const totalL = slotLambdaT[si] + slotLambdaB[si];
    if (totalL > 0 && slotLambdaT[si] > 0) {
      expectedYield += (1 - slotNoHit[si]) * (slotLambdaT[si] / totalL);
    }
    slotNoHit[si] = 1;
    slotLambdaT[si] = 0;
    slotLambdaB[si] = 0;
  }

  const bboxRows = maxR >= minR ? maxR - minR + 1 : 0;
  const bboxCols = maxC >= minC ? maxC - minC + 1 : 0;

  return {
    targetJudgments,
    byproductJudgments,
    expectedYield,
    planted,
    bboxArea: bboxRows * bboxCols,
    bboxPerim: bboxRows + bboxCols,
  };
}

/** 在指定画布与数量预算 (maxA, maxB) 内求解最优阵型（核心底层求解器） */
function solveOnCanvas(
  rows: number,
  cols: number,
  obstacles: ReadonlyArray<boolean>,
  openGrass: boolean,
  selfCross: boolean,
  aByproduct: boolean,
  bByproduct: boolean,
  maxA: number,
  maxB: number,
  unlimitedQuantity: boolean,
  strictNoByproduct: boolean,
  objective: SolveObjective,
  effectiveRate: number,
  fastProbe = false,
): { grid: Int8Array; score: CandidateScore; usedA: number; usedB: number } {
  const total = rows * cols;
  const ctx = createFastEvalContext(
    rows,
    cols,
    openGrass,
    selfCross,
    aByproduct,
    bByproduct,
    effectiveRate,
  );

  const playable: number[] = [];
  for (let i = 0; i < total; i++) {
    if (!obstacles[i]) playable.push(i);
  }

  const baseGrid = new Int8Array(total);
  for (let i = 0; i < total; i++) {
    if (obstacles[i]) baseGrid[i] = -1;
  }

  const effMaxA = unlimitedQuantity ? playable.length : Math.min(playable.length, Math.max(0, maxA));
  const effMaxB = selfCross
    ? 0
    : unlimitedQuantity
      ? playable.length
      : Math.min(playable.length, Math.max(0, maxB));

  if (playable.length === 0 || (effMaxA === 0 && effMaxB === 0)) {
    return { grid: baseGrid, score: fastEvaluateGrid(baseGrid, ctx), usedA: 0, usedB: 0 };
  }

  // 计算可种区域重心，用于居中构造
  let centerR = 0;
  let centerC = 0;
  for (const idx of playable) {
    centerR += Math.floor(idx / cols);
    centerC += idx % cols;
  }
  centerR /= playable.length;
  centerC /= playable.length;

  const playableSortedCenter = [...playable].sort((ia, ib) => {
    const da = Math.hypot(Math.floor(ia / cols) - centerR, (ia % cols) - centerC);
    const db = Math.hypot(Math.floor(ib / cols) - centerR, (ib % cols) - centerC);
    return da - db;
  });

  const countColors = (g: Int8Array): [number, number] => {
    let a = 0;
    let b = 0;
    for (let i = 0; i < total; i++) {
      if (g[i] === 1) a++;
      else if (g[i] === 2) b++;
    }
    return [a, b];
  };

  /** 将任意初始晶格修剪到 (effMaxA, effMaxB) 预算内 */
  const fitToBudget = (raw: Int8Array): Int8Array => {
    const g = new Int8Array(raw);
    let [ua, ub] = countColors(g);
    const excess = Math.max(0, ua - effMaxA) + Math.max(0, ub - effMaxB);
    if (excess === 0) return g;

    // 大画布或超额较多时保留紧凑核心；若两色配比偏斜，优先保留紧邻稀缺色的另一色以避免外围孤立废株
    if (playable.length > 64 || excess > 16) {
      if (!selfCross && effMaxA !== effMaxB && effMaxA > 0 && effMaxB > 0) {
        const scarceCol = effMaxA < effMaxB ? 1 : 2;
        const abundCol = scarceCol === 1 ? 2 : 1;
        const maxScarce = Math.min(effMaxA, effMaxB);
        const maxAbund = Math.max(effMaxA, effMaxB);

        let keptScarce = 0;
        const abundCandidates: Array<{ idx: number; adj: number; rank: number }> = [];
        for (let rank = 0; rank < playableSortedCenter.length; rank++) {
          const idx = playableSortedCenter[rank];
          const v = g[idx];
          if (v === scarceCol) {
            if (keptScarce < maxScarce) keptScarce++;
            else g[idx] = 0;
          } else if (v === abundCol) {
            abundCandidates.push({ idx, adj: 0, rank });
          }
        }
        if (abundCandidates.length > maxAbund) {
          for (const item of abundCandidates) {
            const r = Math.floor(item.idx / cols);
            const c = item.idx % cols;
            let adj = 0;
            for (let di = 0; di < 8; di++) {
              const nr = r + NEIGHBOR_DR8[di];
              const nc = c + NEIGHBOR_DC8[di];
              if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && g[nr * cols + nc] === scarceCol) {
                adj++;
              }
            }
            item.adj = adj;
          }
          abundCandidates.sort((x, y) => (y.adj !== x.adj ? y.adj - x.adj : x.rank - y.rank));
          for (let i = maxAbund; i < abundCandidates.length; i++) {
            g[abundCandidates[i].idx] = 0;
          }
        }
        return g;
      }

      let keptA = 0;
      let keptB = 0;
      for (const idx of playableSortedCenter) {
        const v = g[idx];
        if (v === 1) {
          if (keptA < effMaxA) keptA++;
          else g[idx] = 0;
        } else if (v === 2) {
          if (keptB < effMaxB) keptB++;
          else g[idx] = 0;
        }
      }
      return g;
    }

    // 小画布小超额时贪心删掉边际贡献最小的对应花色
    while (ua > effMaxA || ub > effMaxB) {
      const targetColor = ua > effMaxA ? 1 : 2;
      let bestIdx = -1;
      let bestSc: CandidateScore | null = null;
      for (const idx of playable) {
        if (g[idx] !== targetColor) continue;
        g[idx] = 0;
        const sc = fastEvaluateGrid(g, ctx);
        g[idx] = targetColor;
        if (!bestSc || isBetterScore(sc, bestSc, strictNoByproduct, objective)) {
          bestSc = sc;
          bestIdx = idx;
        }
      }
      if (bestIdx === -1) break;
      g[bestIdx] = 0;
      if (targetColor === 1) ua--;
      else ub--;
    }
    return g;
  };

  /** 从空画布贪心生长构造（覆盖 1A+7B 环形、不规则地形、紧凑团块等各种非对称场景） */
  const buildGreedySeed = (
    startIdx: number,
    preferOpposite: boolean,
    stepObjective: SolveObjective = objective,
  ): Int8Array => {
    const g = new Int8Array(baseGrid);
    let ua = 0;
    let ub = 0;

    // 先放第一株花（异色时优先放稀缺的那一色到中心）
    const firstColor = selfCross ? 1 : effMaxA <= effMaxB && effMaxA > 0 ? 1 : effMaxB > 0 ? 2 : 1;
    g[startIdx] = firstColor;
    if (firstColor === 1) ua++;
    else ub++;

    let bestGrid = new Int8Array(g);
    let bestScore = fastEvaluateGrid(g, ctx);
    const nearMark = new Uint8Array(total);
    const markNear = (idx: number) => {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      const r0 = Math.max(0, r - 2);
      const r1 = Math.min(rows - 1, r + 2);
      const c0 = Math.max(0, c - 2);
      const c1 = Math.min(cols - 1, c + 2);
      for (let nr = r0; nr <= r1; nr++) {
        const rowOff = nr * cols;
        for (let nc = c0; nc <= c1; nc++) {
          nearMark[rowOff + nc] = 1;
        }
      }
    };
    markNear(startIdx);

    const maxSteps = Math.min(playable.length, effMaxA + effMaxB);
    for (let step = 1; step < maxSteps; step++) {
      const tryColors: number[] = [];
      if (selfCross) {
        if (ua < effMaxA) tryColors.push(1);
      } else {
        if (ua < effMaxA) tryColors.push(1);
        if (ub < effMaxB) tryColors.push(2);
      }
      if (tryColors.length === 0) break;

      // 只考虑已有花朵的 2 格邻域内空位，若全为空则考虑全部可种位
      const candidateCells: number[] = [];
      for (const idx of playableSortedCenter) {
        if (g[idx] === 0 && nearMark[idx] === 1) {
          candidateCells.push(idx);
        }
      }
      const pool = candidateCells.length > 0 ? candidateCells : playableSortedCenter;

      let chosenIdx = -1;
      let chosenColor = 0;
      let chosenScore: CandidateScore | null = null;
      let chosenDist = Infinity;

      for (const idx of pool) {
        if (g[idx] !== 0) continue;
        const dist = Math.hypot(Math.floor(idx / cols) - centerR, (idx % cols) - centerC);
        for (const col of tryColors) {
          g[idx] = col;
          const sc = fastEvaluateGrid(g, ctx);
          g[idx] = 0;

          let better = false;
          if (!chosenScore) {
            better = true;
          } else if (isBetterScore(sc, chosenScore, strictNoByproduct, stepObjective)) {
            better = true;
          } else if (
            !isBetterScore(chosenScore, sc, strictNoByproduct, stepObjective) &&
            (preferOpposite
              ? col !== firstColor && chosenColor === firstColor
              : dist < chosenDist)
          ) {
            better = true;
          }

          if (better) {
            chosenScore = sc;
            chosenIdx = idx;
            chosenColor = col;
            chosenDist = dist;
          }
        }
      }

      if (chosenIdx === -1 || !chosenScore) break;
      g[chosenIdx] = chosenColor;
      markNear(chosenIdx);
      if (chosenColor === 1) ua++;
      else ub++;

      if (isBetterScore(chosenScore, bestScore, strictNoByproduct, objective)) {
        bestScore = chosenScore;
        bestGrid = new Int8Array(g);
      }
    }

    return bestGrid;
  };

  // 构建多起点候选集合
  const candidates: Int8Array[] = [];
  const makeLatticeSeed = (
    isEmptyFn: (r: number, c: number) => boolean,
    colorFn: (r: number, c: number) => number,
  ) => {
    const g = new Int8Array(baseGrid);
    for (const idx of playable) {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      g[idx] = isEmptyFn(r, c) ? 0 : selfCross ? 1 : colorFn(r, c);
    }
    candidates.push(unlimitedQuantity ? g : fitToBudget(g));
  };

  const budgetTotal = selfCross ? effMaxA : effMaxA + effMaxB;
  const effBudget = Math.min(playable.length, budgetTotal);
  const hasObstacles = playable.length < total;
  const skewedSmall = !selfCross && Math.min(effMaxA, effMaxB) <= 6 && budgetTotal <= 60;
  const scarceColor = selfCross ? 1 : effMaxA <= effMaxB ? 1 : 2;
  const abundColor = scarceColor === 1 ? 2 : 1;

  // 起点 1：贪心生长（中小株数、偏斜配比或含地形障碍时效果最佳；期望目标下额外构造紧凑高判定贪心核以防拉出细长单链）
  if (!fastProbe && (budgetTotal <= 36 || skewedSmall || (hasObstacles && playable.length <= 121))) {
    candidates.push(buildGreedySeed(playableSortedCenter[0], true, objective));
    if (objective === 'max_expected' && budgetTotal <= 36) {
      candidates.push(buildGreedySeed(playableSortedCenter[0], true, 'max_judgments'));
    }
    if (playableSortedCenter.length > 2 && budgetTotal <= 28) {
      candidates.push(buildGreedySeed(playableSortedCenter[0], false, objective));
    }
  } else if (fastProbe && (budgetTotal <= 24 || skewedSmall)) {
    candidates.push(buildGreedySeed(playableSortedCenter[0], true, objective));
  }

  // 起点 2：开放草地下高效的 2 行 / 2 列紧凑条带（保持行列转置对称）
  if (openGrass && rows >= 2 && cols >= 2) {
    if (budgetTotal <= cols * 2) {
      const startR = Math.max(0, Math.floor((rows - 2) / 2));
      const stripCols = Math.min(cols, Math.max(2, Math.ceil(budgetTotal / 2)));
      const startC = Math.max(0, Math.floor((cols - stripCols) / 2));
      const inRowStrip = (r: number, c: number) =>
        r >= startR && r < startR + 2 && c >= startC && c < startC + stripCols;
      makeLatticeSeed((r, c) => !inRowStrip(r, c), (r) => ((r - startR) % 2 === 0 ? 1 : 2));
      makeLatticeSeed((r, c) => !inRowStrip(r, c), (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    }
    if (budgetTotal <= rows * 2) {
      const startC = Math.max(0, Math.floor((cols - 2) / 2));
      const stripRows = Math.min(rows, Math.max(2, Math.ceil(budgetTotal / 2)));
      const startR = Math.max(0, Math.floor((rows - stripRows) / 2));
      const inColStrip = (r: number, c: number) =>
        r >= startR && r < startR + stripRows && c >= startC && c < startC + 2;
      makeLatticeSeed((r, c) => !inColStrip(r, c), (_, c) => ((c - startC) % 2 === 0 ? 1 : 2));
      makeLatticeSeed((r, c) => !inColStrip(r, c), (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    }
  }

  // 起点 2.5：对角 3 格宽无受阻花带（九宫格 8 邻域下中心线仍有 2 个对角空位，零受阻且低撞格；含 1:1 与 1:2 配比及周期平行带）
  if (rows >= 3 && cols >= 3) {
    const mainOff = Math.round(centerC - centerR) - 1;
    const antiOff = Math.round(centerR + centerC) - 1;

    // 单条居中对角 3 宽花带（主对角 + 反对角，含 ±1 偏移以消除奇偶画布重心对两端截断的影响）
    for (const off of [mainOff, mainOff + 1]) {
      makeLatticeSeed(
        (r, c) => {
          const d = c - r - off;
          return d < 0 || d > 2;
        },
        (r) => (r % 2 === 0 ? 1 : 2),
      );
    }
    makeLatticeSeed(
      (r, c) => {
        const d = r + c - antiOff;
        return d < 0 || d > 2;
      },
      (r) => (r % 2 === 0 ? 1 : 2),
    );
    if (!selfCross) {
      for (const parity of [0, 1] as const) {
        makeLatticeSeed(
          (r, c) => {
            const d = c - r - mainOff;
            return d < 0 || d > 2;
          },
          (r, c) => {
            const d = c - r - mainOff;
            return r % 2 === parity && (d === 0 || d === 2) ? scarceColor : abundColor;
          },
        );
        makeLatticeSeed(
          (r, c) => {
            const d = r + c - antiOff;
            return d < 0 || d > 2;
          },
          (r, c) => {
            const d = r + c - antiOff;
            return r % 2 === parity && (d === 0 || d === 2) ? scarceColor : abundColor;
          },
        );
      }
    }

    // 4 格宽无受阻对角棋盘带（八邻域下 4 宽对角内侧格仍可向斜外侧出苗，零受阻，均衡配比高产）
    if (!selfCross && rows >= 4 && cols >= 4) {
      const mainOff4 = Math.round(centerC - centerR) - 2;
      const antiOff4 = Math.round(centerR + centerC) - 2;
      makeLatticeSeed(
        (r, c) => {
          const d = c - r - mainOff4;
          return d < 0 || d > 3;
        },
        (r, c) => ((r + c) % 2 === 0 ? 1 : 2),
      );
      makeLatticeSeed(
        (r, c) => {
          const d = r + c - antiOff4;
          return d < 0 || d > 3;
        },
        (r, c) => ((r + c) % 2 === 0 ? 1 : 2),
      );
    }

    // 1:2 错位 AA / BBBB 紧凑斜带（每株稀缺色平均接触 5.5 株优势色，零受阻且双侧开阔出苗）
    if (!selfCross && Math.max(effMaxA, effMaxB) > Math.min(effMaxA, effMaxB)) {
      const shiftH = Math.round(centerC - centerR / 2) - 2;
      const shiftV = Math.round(centerR - centerC / 2) - 2;
      for (const parity of [0, 1] as const) {
        makeLatticeSeed(
          (r, c) => {
            const base = Math.floor((r + parity) / 2) + shiftH;
            const isScarceRow = (r + parity) % 2 === 1;
            return isScarceRow ? c < base + 1 || c > base + 2 : c < base || c > base + 3;
          },
          (r) => ((r + parity) % 2 === 1 ? scarceColor : abundColor),
        );
        makeLatticeSeed(
          (r, c) => {
            const base = Math.floor((c + parity) / 2) + shiftV;
            const isScarceCol = (c + parity) % 2 === 1;
            return isScarceCol ? r < base + 1 || r > base + 2 : r < base || r > base + 3;
          },
          (_, c) => ((c + parity) % 2 === 1 ? scarceColor : abundColor),
        );
      }
    }

    // 周期 3/4 密度平行对角花带（每 3 宽花带隔 1 条对角空道，适合大株数与填满模式）
    makeLatticeSeed(
      (r, c) => (((c - r - mainOff) % 4) + 4) % 4 === 3,
      (r) => (r % 2 === 0 ? 1 : 2),
    );
    if (!selfCross) {
      makeLatticeSeed(
        (r, c) => (((c - r - mainOff) % 4) + 4) % 4 === 3,
        (r, c) => {
          const d4 = (((c - r - mainOff) % 4) + 4) % 4;
          return r % 2 === 0 && (d4 === 0 || d4 === 2) ? scarceColor : abundColor;
        },
      );
    }
  }

  // 起点 3：3×3 中心留空晶格（九宫格 8 邻域出苗下理论最高密度 8/9，无受阻花株；包含转置对称相位）
  for (const [sr, sc] of [
    [1, 1],
    [0, 0],
    [1, 2],
    [2, 1],
  ] as const) {
    makeLatticeSeed(
      (r, c) => r % 3 === sr && c % 3 === sc,
      (r, c) => ((r + c) % 2 === 0 ? 1 : 2),
    );
    makeLatticeSeed((r, c) => r % 3 === sr && c % 3 === sc, (r) => (r % 2 === 0 ? 1 : 2));
    if (!selfCross) {
      makeLatticeSeed((r, c) => r % 3 === sr && c % 3 === sc, (_, c) => (c % 2 === 0 ? 1 : 2));
    }
  }

  // 起点 4：经典骑士稀疏空位晶格（兼顾更高空位冗余与更低撞格损耗）
  for (let shift = 0; shift < 5; shift += 2) {
    makeLatticeSeed((r, c) => (r + 2 * c) % 5 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    makeLatticeSeed((r, c) => (r + 2 * c) % 5 === shift, (r) => (r % 2 === 0 ? 1 : 2));
    if (!selfCross) {
      makeLatticeSeed((r, c) => (r + 2 * c) % 5 === shift, (_, c) => (c % 2 === 0 ? 1 : 2));
    }
  }

  // 起点 5：3 行/列空位通道 + 全相位棋盘格（适合封闭边界与严格防串色，消除画布奇偶相位偏差）
  for (let shift = 0; shift < 3; shift++) {
    makeLatticeSeed((r) => r % 3 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    makeLatticeSeed((_, c) => c % 3 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
  }
  for (const emptyParity of [0, 1] as const) {
    makeLatticeSeed((r, c) => (r + c) % 2 === emptyParity, (r) => (r % 2 === 0 ? 1 : 2));
    if (!selfCross) {
      makeLatticeSeed((r, c) => (r + c) % 2 === emptyParity, (r) => (r % 2 === 1 ? 1 : 2));
      makeLatticeSeed((r, c) => (r + c) % 2 === emptyParity, (_, c) => (c % 2 === 0 ? 1 : 2));
      makeLatticeSeed((r, c) => (r + c) % 2 === emptyParity, (_, c) => (c % 2 === 1 ? 1 : 2));
    }
  }

  // 按实际种植规模而非空白画布面积决定起点数与迭代轮次，避免画布扩大反而降低搜索深度
  const maxSeeds = fastProbe ? 2 : effBudget <= 48 ? 4 : effBudget <= 120 ? 3 : 2;
  const maxPasses = fastProbe ? 2 : effBudget <= 48 ? 5 : effBudget <= 120 ? 3 : 2;
  const scoredSeeds = candidates
    .map((g) => ({ g, sc: fastEvaluateGrid(g, ctx) }))
    .sort((x, y) => (isBetterScore(x.sc, y.sc, strictNoByproduct, objective) ? -1 : 1));

  const seenKeys = new Set<string>();
  const topSeeds: Array<{ g: Int8Array; sc: CandidateScore }> = [];
  for (const item of scoredSeeds) {
    const key = item.g.join(',');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    topSeeds.push(item);
    if (topSeeds.length >= maxSeeds) break;
  }

  let globalBestGrid = topSeeds[0].g;
  let globalBestScore = topSeeds[0].sc;

  const singleValues: number[] = selfCross ? [0, 1] : [0, 1, 2];
  const activeMark = new Uint8Array(total);

  for (const seed of topSeeds) {
    const cur = new Int8Array(seed.g);
    let curScore = seed.sc;
    let [ua, ub] = countColors(cur);

    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;

      // 移动 1：单格调整（在预算允许范围内删除、添加或变色）
      for (const idx of playableSortedCenter) {
        const orig = cur[idx];
        let bestVal = orig;
        let localBest = curScore;

        for (const v of singleValues) {
          if (v === orig) continue;
          const nextUa = ua - (orig === 1 ? 1 : 0) + (v === 1 ? 1 : 0);
          const nextUb = ub - (orig === 2 ? 1 : 0) + (v === 2 ? 1 : 0);
          if (nextUa > effMaxA || nextUb > effMaxB) continue;

          cur[idx] = v;
          const sc = fastEvaluateGrid(cur, ctx);
          if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
            localBest = sc;
            bestVal = v;
          }
        }
        cur[idx] = bestVal;
        if (bestVal !== orig) {
          ua = ua - (orig === 1 ? 1 : 0) + (bestVal === 1 ? 1 : 0);
          ub = ub - (orig === 2 ? 1 : 0) + (bestVal === 2 ? 1 : 0);
          curScore = localBest;
          improved = true;
        }
      }

      // 移动 2：固定数量下的位置挪动（按已种株数与活跃空位决定搜索范围，不再因画布总格数大而关闭）
      if (!unlimitedQuantity) {
        const plantedList: number[] = [];
        activeMark.fill(0);
        for (const idx of playableSortedCenter) {
          if (cur[idx] > 0) {
            plantedList.push(idx);
            const pr = Math.floor(idx / cols);
            const pc = idx % cols;
            const r0 = Math.max(0, pr - 2);
            const r1 = Math.min(rows - 1, pr + 2);
            const c0 = Math.max(0, pc - 2);
            const c1 = Math.min(cols - 1, pc + 2);
            for (let nr = r0; nr <= r1; nr++) {
              const rowOff = nr * cols;
              for (let nc = c0; nc <= c1; nc++) {
                activeMark[rowOff + nc] = 1;
              }
            }
          }
        }

        const activeEmpties: number[] = [];
        for (const idx of playableSortedCenter) {
          if (cur[idx] === 0 && activeMark[idx] === 1) {
            activeEmpties.push(idx);
          }
        }

        const useGlobalRelocate = plantedList.length * activeEmpties.length <= 2200;
        if (useGlobalRelocate) {
          for (const fromIdx of plantedList) {
            const col = cur[fromIdx];
            if (col <= 0) continue;
            let bestTo = -1;
            let localBest = curScore;
            cur[fromIdx] = 0;
            for (const toIdx of activeEmpties) {
              if (cur[toIdx] !== 0) continue;
              cur[toIdx] = col;
              const sc = fastEvaluateGrid(cur, ctx);
              cur[toIdx] = 0;
              if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
                localBest = sc;
                bestTo = toIdx;
              }
            }
            if (bestTo !== -1) {
              cur[bestTo] = col;
              curScore = localBest;
              improved = true;
            } else {
              cur[fromIdx] = col;
            }
          }
        } else if (plantedList.length <= 160) {
          const allowFringeGlobal = activeEmpties.length <= 160;
          const strictSparseHollow =
            objective === 'max_expected' &&
            strictNoByproduct &&
            (aByproduct || bByproduct) &&
            activeEmpties.length <= 160;
          for (const fromIdx of plantedList) {
            const col = cur[fromIdx];
            if (col <= 0) continue;
            const fr = Math.floor(fromIdx / cols);
            const fc = fromIdx % cols;
            let wantTargetNeighbors = 0;
            if (allowFringeGlobal) {
              const wantCol = selfCross ? 1 : col === 1 ? 2 : 1;
              for (let di = 0; di < 8; di++) {
                const nr = fr + NEIGHBOR_DR8[di];
                const nc = fc + NEIGHBOR_DC8[di];
                if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && cur[nr * cols + nc] === wantCol) {
                  wantTargetNeighbors++;
                }
              }
            }

            let bestTo = -1;
            let localBest = curScore;
            cur[fromIdx] = 0;
            if (
              (allowFringeGlobal && wantTargetNeighbors <= 1) ||
              (strictSparseHollow && col === scarceColor)
            ) {
              for (const toIdx of activeEmpties) {
                if (toIdx === fromIdx || cur[toIdx] !== 0) continue;
                cur[toIdx] = col;
                const sc = fastEvaluateGrid(cur, ctx);
                cur[toIdx] = 0;
                if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
                  localBest = sc;
                  bestTo = toIdx;
                }
              }
            } else {
              const r0 = Math.max(0, fr - 2);
              const r1 = Math.min(rows - 1, fr + 2);
              const c0 = Math.max(0, fc - 2);
              const c1 = Math.min(cols - 1, fc + 2);
              for (let nr = r0; nr <= r1; nr++) {
                const rowOff = nr * cols;
                for (let nc = c0; nc <= c1; nc++) {
                  const toIdx = rowOff + nc;
                  if (toIdx === fromIdx || cur[toIdx] !== 0) continue;
                  cur[toIdx] = col;
                  const sc = fastEvaluateGrid(cur, ctx);
                  cur[toIdx] = 0;
                  if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
                    localBest = sc;
                    bestTo = toIdx;
                  }
                }
              }
            }
            if (bestTo !== -1) {
              cur[bestTo] = col;
              curScore = localBest;
              improved = true;
            } else {
              cur[fromIdx] = col;
            }
          }
        }
      }

      // 移动 3：异色 A/B 互换位置（不改变总株数，专治配色局部极值；大株数时退化为邻域互换而不跳过）
      if (!selfCross) {
        const aList: number[] = [];
        const bList: number[] = [];
        for (const idx of playableSortedCenter) {
          if (cur[idx] === 1) aList.push(idx);
          else if (cur[idx] === 2) bList.push(idx);
        }
        const pairCount = aList.length * bList.length;
        if (pairCount > 0 && pairCount <= 500) {
          for (const ai of aList) {
            if (cur[ai] !== 1) continue;
            let bestBi = -1;
            let localBest = curScore;
            for (const bi of bList) {
              if (cur[bi] !== 2) continue;
              cur[ai] = 2;
              cur[bi] = 1;
              const sc = fastEvaluateGrid(cur, ctx);
              cur[ai] = 1;
              cur[bi] = 2;
              if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
                localBest = sc;
                bestBi = bi;
              }
            }
            if (bestBi !== -1) {
              cur[ai] = 2;
              cur[bestBi] = 1;
              curScore = localBest;
              improved = true;
            }
          }
        } else if (pairCount > 500 && aList.length <= 120 && bList.length <= 120) {
          for (const ai of aList) {
            if (cur[ai] !== 1) continue;
            const ar = Math.floor(ai / cols);
            const ac = ai % cols;
            const r0 = Math.max(0, ar - 3);
            const r1 = Math.min(rows - 1, ar + 3);
            const c0 = Math.max(0, ac - 3);
            const c1 = Math.min(cols - 1, ac + 3);
            let bestBi = -1;
            let localBest = curScore;
            for (let nr = r0; nr <= r1; nr++) {
              const rowOff = nr * cols;
              for (let nc = c0; nc <= c1; nc++) {
                const bi = rowOff + nc;
                if (cur[bi] !== 2) continue;
                cur[ai] = 2;
                cur[bi] = 1;
                const sc = fastEvaluateGrid(cur, ctx);
                cur[ai] = 1;
                cur[bi] = 2;
                if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
                  localBest = sc;
                  bestBi = bi;
                }
              }
            }
            if (bestBi !== -1) {
              cur[ai] = 2;
              cur[bestBi] = 1;
              curScore = localBest;
              improved = true;
            }
          }
        }
      }

      if (!improved) break;
    }

    // 填满模式兜底清障：移除偶发残留的 3×3 全包围受阻花株（受阻花本身 0 判定，清除后还能释放出苗空位）
    if (unlimitedQuantity) {
      for (const idx of playableSortedCenter) {
        const orig = cur[idx];
        if (orig <= 0) continue;
        const r = Math.floor(idx / cols);
        const c = idx % cols;
        let hasOpen = false;
        for (let di = 0; di < 8; di++) {
          const nr = r + NEIGHBOR_DR8[di];
          const nc = c + NEIGHBOR_DC8[di];
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) {
            if (openGrass) {
              hasOpen = true;
              break;
            }
          } else if (cur[nr * cols + nc] === 0) {
            hasOpen = true;
            break;
          }
        }
        if (!hasOpen) {
          cur[idx] = 0;
          const sc = fastEvaluateGrid(cur, ctx);
          if (isBetterScore(sc, curScore, strictNoByproduct, objective)) {
            curScore = sc;
          } else {
            cur[idx] = orig;
          }
        }
      }
    }

    if (isBetterScore(curScore, globalBestScore, strictNoByproduct, objective)) {
      globalBestScore = curScore;
      globalBestGrid = new Int8Array(cur);
    }
  }

  // 最后一轮挪动或换色后，重新检查当前阵型。只处理八邻域无花的孤株，
  // 避免误删自身没有判定、但仍可作为邻株亲本的花。
  const hasNeighbor = (idx: number, color?: number) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    return NEIGHBOR_DIRS_8.some(([dr, dc]) => {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) return false;
      const neighbor = globalBestGrid[nr * cols + nc];
      return color === undefined ? neighbor > 0 : neighbor === color;
    });
  };
  for (const from of playableSortedCenter) {
    const color = globalBestGrid[from];
    if (color <= 0 || hasNeighbor(from)) continue;

    // 移除孤株不影响其他花的判定或出苗空位。同分时省下一株，增益时再放回。
    globalBestGrid[from] = 0;
    globalBestScore = fastEvaluateGrid(globalBestGrid, ctx);
    const partner = selfCross ? 1 : color === 1 ? 2 : 1;
    let bestTo = -1;
    for (const to of playableSortedCenter) {
      if (globalBestGrid[to] !== 0 || !hasNeighbor(to, partner)) continue;
      globalBestGrid[to] = color;
      const score = fastEvaluateGrid(globalBestGrid, ctx);
      globalBestGrid[to] = 0;
      if (isBetterScore(score, globalBestScore, strictNoByproduct, objective)) {
        globalBestScore = score;
        bestTo = to;
      }
    }
    if (bestTo !== -1) globalBestGrid[bestTo] = color;
  }

  const [usedA, usedB] = countColors(globalBestGrid);
  return { grid: globalBestGrid, score: globalBestScore, usedA, usedB };
}

/**
 * 空间 + 数量双约束最优杂交阵型求解器。
 * 支持：不限空间（无限草地自动紧凑裁剪）、自由圈定地形（含障碍物 + 开放/封闭边界切换）、
 * 指定亲本数量、按总株数自动配比 A:B、避串色/严格防串色，以及最高判定 / 最高期望双目标。
 */
export function solveOptimalFlowerLayout(params: SolveLayoutParams): SolveLayoutResult {
  const selfCross = params.parentA === params.parentB;
  const aByproduct =
    !selfCross &&
    FLOWER_RECIPES.some(
      (r) =>
        r.family === params.family &&
        r.parentA === params.parentA &&
        r.parentB === params.parentA &&
        r.result !== params.targetColor,
    );
  const bByproduct =
    !selfCross &&
    FLOWER_RECIPES.some(
      (r) =>
        r.family === params.family &&
        r.parentA === params.parentB &&
        r.parentB === params.parentB &&
        r.result !== params.targetColor,
    );

  const unbounded = params.spaceMode === 'unbounded';
  const effectiveQuantityMode: QuantityMode =
    unbounded && params.quantityMode === 'unlimited' ? 'fixed_pair' : params.quantityMode;
  const openGrass = unbounded ? true : params.boundaryMode === 'open_grass';

  const targetTotal =
    effectiveQuantityMode === 'auto_split'
      ? Math.max(2, params.totalCount)
      : selfCross
        ? Math.max(1, params.countA)
        : Math.max(1, params.countA) + Math.max(1, params.countB);

  const needsSparse = params.strictNoByproduct && (aByproduct || bByproduct);
  const areaFactor = needsSparse ? 2.6 : params.objective === 'max_expected' ? 2.2 : 1.8;
  const baseSide = Math.ceil(Math.sqrt(targetTotal * areaFactor)) + 3;
  const workRows = unbounded
    ? Math.max(6, Math.min(32, baseSide))
    : Math.max(3, Math.min(20, params.rows));
  const workCols = unbounded
    ? targetTotal <= 22
      ? Math.max(7, Math.min(14, Math.max(workRows, Math.ceil(targetTotal / 2) + 2)))
      : Math.max(7, Math.min(32, baseSide))
    : Math.max(3, Math.min(20, params.cols));
  const workObstacles = unbounded
    ? new Array<boolean>(workRows * workCols).fill(false)
    : Array.from({ length: workRows * workCols }, (_, i) => Boolean(params.obstacles?.[i]));

  let bestSolution: {
    grid: Int8Array;
    score: CandidateScore;
    usedA: number;
    usedB: number;
    reqA: number;
    reqB: number;
  } | null = null;

  if (!selfCross && effectiveQuantityMode === 'auto_split') {
    const N = Math.max(2, params.totalCount);
    const minA = Math.max(1, Math.floor(N / 3));
    const maxA = aByproduct === bByproduct ? Math.floor(N / 2) : N - minA;
    const tested = new Set<number>();

    const trySplit = (ca: number, fastProbe = false) => {
      const cb = N - ca;
      if (ca < minA || ca > maxA || cb < 1) return;
      if (fastProbe && tested.has(ca)) return;
      tested.add(ca);
      const sol = solveOnCanvas(
        workRows,
        workCols,
        workObstacles,
        openGrass,
        false,
        aByproduct,
        bByproduct,
        ca,
        cb,
        false,
        params.strictNoByproduct,
        params.objective,
        params.effectiveRate,
        fastProbe,
      );
      if (
        !bestSolution ||
        isBetterScore(sol.score, bestSolution.score, params.strictNoByproduct, params.objective)
      ) {
        bestSolution = { ...sol, reqA: ca, reqB: cb };
      }
    };

    if (maxA - minA <= 6) {
      for (let ca = minA; ca <= maxA; ca++) {
        trySplit(ca, maxA - minA > 3);
      }
      if (maxA - minA > 3 && bestSolution) {
        const peakA = (bestSolution as { reqA: number }).reqA;
        trySplit(peakA, false);
      }
    } else {
      const coarse = new Set<number>([minA, maxA, Math.floor(N / 2)]);
      const midCeil = Math.ceil(N / 2);
      if (midCeil >= minA && midCeil <= maxA) coarse.add(midCeil);
      const probes = 5;
      for (let k = 1; k < probes; k++) {
        coarse.add(Math.round(minA + ((maxA - minA) * k) / probes));
      }
      for (const ca of coarse) {
        trySplit(ca, true);
      }
      const peakA = (bestSolution as { reqA: number } | null)?.reqA ?? Math.floor(N / 2);
      for (let delta = -2; delta <= 2; delta++) {
        trySplit(peakA + delta, delta !== 0);
      }
      const finalPeakA = (bestSolution as { reqA: number } | null)?.reqA ?? peakA;
      trySplit(finalPeakA, false);
    }
  } else {
    const reqA = Math.max(0, params.countA);
    const reqB = selfCross ? 0 : Math.max(0, params.countB);
    const sol = solveOnCanvas(
      workRows,
      workCols,
      workObstacles,
      openGrass,
      selfCross,
      aByproduct,
      bByproduct,
      reqA,
      reqB,
      effectiveQuantityMode === 'unlimited',
      params.strictNoByproduct,
      params.objective,
      params.effectiveRate,
    );
    bestSolution = { ...sol, reqA, reqB };
  }

  if (!bestSolution) {
    return {
      rows: workRows,
      cols: workCols,
      cells: new Array(workRows * workCols).fill(null),
      obstacles: workObstacles,
      boundaryMode: openGrass ? 'open_grass' : 'walled',
      usedA: 0,
      usedB: 0,
      unusedA: 0,
      unusedB: 0,
    };
  }

  // 不限空间模式：自动紧凑裁剪到花朵外接矩形（最小 3×3）
  if (unbounded) {
    let minR = workRows;
    let maxR = -1;
    let minC = workCols;
    let maxC = -1;
    for (let r = 0; r < workRows; r++) {
      for (let c = 0; c < workCols; c++) {
        if (bestSolution.grid[r * workCols + c] > 0) {
          if (r < minR) minR = r;
          if (r > maxR) maxR = r;
          if (c < minC) minC = c;
          if (c > maxC) maxC = c;
        }
      }
    }
    const rawR = maxR >= minR ? maxR - minR + 1 : 3;
    const rawC = maxC >= minC ? maxC - minC + 1 : 3;
    const outRows = Math.max(2, rawR);
    const outCols = Math.max(2, rawC);
    const padTop = Math.floor((outRows - rawR) / 2);
    const padLeft = Math.floor((outCols - rawC) / 2);
    const outCells = new Array<FlowerPlantCell | null>(outRows * outCols).fill(null);

    if (maxR >= minR) {
      for (let r = minR; r <= maxR; r++) {
        for (let c = minC; c <= maxC; c++) {
          const v = bestSolution.grid[r * workCols + c];
          if (v > 0) {
            const nr = r - minR + padTop;
            const nc = c - minC + padLeft;
            outCells[nr * outCols + nc] = {
              family: params.family,
              color: v === 1 ? params.parentA : params.parentB,
            };
          }
        }
      }
    }

    return {
      rows: outRows,
      cols: outCols,
      cells: outCells,
      obstacles: new Array<boolean>(outRows * outCols).fill(false),
      boundaryMode: 'open_grass',
      usedA: bestSolution.usedA,
      usedB: bestSolution.usedB,
      unusedA: Math.max(0, bestSolution.reqA - bestSolution.usedA),
      unusedB: Math.max(0, bestSolution.reqB - bestSolution.usedB),
      bestSplit:
        !selfCross && effectiveQuantityMode === 'auto_split'
          ? { countA: bestSolution.reqA, countB: bestSolution.reqB }
          : undefined,
    };
  }

  const outCells = Array.from(bestSolution.grid, (v) =>
    v <= 0 ? null : { family: params.family, color: v === 1 ? params.parentA : params.parentB },
  );

  return {
    rows: workRows,
    cols: workCols,
    cells: outCells,
    obstacles: workObstacles,
    boundaryMode: openGrass ? 'open_grass' : 'walled',
    usedA: bestSolution.usedA,
    usedB: bestSolution.usedB,
    unusedA:
      effectiveQuantityMode === 'unlimited'
        ? 0
        : Math.max(0, bestSolution.reqA - bestSolution.usedA),
    unusedB:
      effectiveQuantityMode === 'unlimited'
        ? 0
        : Math.max(0, bestSolution.reqB - bestSolution.usedB),
    bestSplit:
      !selfCross && effectiveQuantityMode === 'auto_split'
        ? { countA: bestSolution.reqA, countB: bestSolution.reqB }
        : undefined,
  };
}

/** 分析同一花系下多条目标配方的亲本连接拓扑（单配方 / 共享亲本星形 / 链式或复合连通 / 非连通） */
export function getMultiRecipeTopology(recipes: ReadonlyArray<FlowerRecipe>): MultiRecipeTopology {
  if (recipes.length === 0) {
    return { kind: 'single', parentColors: [], targetColors: [] };
  }
  const targetColors = Array.from(new Set(recipes.map((r) => r.result)));
  if (recipes.length === 1) {
    const r = recipes[0];
    const parents = r.parentA === r.parentB ? [r.parentA] : [r.parentA, r.parentB];
    return { kind: 'single', parentColors: parents, targetColors };
  }

  // 统计各亲本出现次数（度）与无向邻接表
  const degree = new Map<FlowerColorId, number>();
  const adj = new Map<FlowerColorId, Set<FlowerColorId>>();
  const addNode = (c: FlowerColorId) => {
    if (!adj.has(c)) adj.set(c, new Set());
    degree.set(c, (degree.get(c) ?? 0) + 1);
  };
  for (const r of recipes) {
    addNode(r.parentA);
    if (r.parentB !== r.parentA) {
      addNode(r.parentB);
      adj.get(r.parentA)!.add(r.parentB);
      adj.get(r.parentB)!.add(r.parentA);
    }
  }

  // 按参与配方数降序排列亲本（公共亲本排在最前，便于 UI 展示）
  const parentColors = Array.from(adj.keys()).sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0));

  // 检查是否所有非自交配方共享同一个公共亲本（星形）
  const hasSelfCross = recipes.some((r) => r.parentA === r.parentB);
  if (!hasSelfCross) {
    for (const candidateHub of parentColors) {
      if (recipes.every((r) => r.parentA === candidateHub || r.parentB === candidateHub)) {
        return {
          kind: 'star',
          hubColor: candidateHub,
          parentColors: [candidateHub, ...parentColors.filter((c) => c !== candidateHub)],
          targetColors,
        };
      }
    }
  }

  // BFS 检查亲本图是否连通
  const visited = new Set<FlowerColorId>();
  const queue: FlowerColorId[] = [parentColors[0]];
  visited.add(parentColors[0]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return {
    kind: visited.size === parentColors.length ? 'chain' : 'disconnected',
    parentColors,
    targetColors,
  };
}

/** 判断候选配方能否加入当前已选配方集合并保持亲本连通（支持星形与链式混种） */
export function canToggleMultiRecipe(
  selectedRecipes: ReadonlyArray<FlowerRecipe>,
  candidate: FlowerRecipe,
): boolean {
  if (selectedRecipes.length === 0) return true;
  if (selectedRecipes.some((r) => r.id === candidate.id)) {
    if (selectedRecipes.length <= 1) return false;
    // 移除后剩余配方需保持连通
    const remaining = selectedRecipes.filter((r) => r.id !== candidate.id);
    return getMultiRecipeTopology(remaining).kind !== 'disconnected';
  }
  if (selectedRecipes[0].family !== candidate.family) return false;
  const parentSet = new Set<FlowerColorId>();
  for (const r of selectedRecipes) {
    parentSet.add(r.parentA);
    parentSet.add(r.parentB);
  }
  return parentSet.has(candidate.parentA) || parentSet.has(candidate.parentB);
}

/** 检查多配方混种组合中，已选亲本两两组合是否会触发目标集合之外的串色副产物 */
export function getMultiRecipeByproductColors(recipes: ReadonlyArray<FlowerRecipe>): FlowerColorId[] {
  if (recipes.length === 0) return [];
  const family = recipes[0].family;
  const targetSet = new Set<FlowerColorId>(recipes.map((r) => r.result));
  const parentSet = new Set<FlowerColorId>();
  for (const r of recipes) {
    parentSet.add(r.parentA);
    parentSet.add(r.parentB);
  }
  const parents = Array.from(parentSet);
  const byproducts = new Set<FlowerColorId>();
  for (let i = 0; i < parents.length; i++) {
    for (let j = i; j < parents.length; j++) {
      const c1 = parents[i];
      const c2 = parents[j];
      for (const r of FLOWER_RECIPES) {
        if (
          r.family === family &&
          ((r.parentA === c1 && r.parentB === c2) || (r.parentA === c2 && r.parentB === c1)) &&
          !targetSet.has(r.result)
        ) {
          byproducts.add(r.result);
        }
      }
    }
  }
  return Array.from(byproducts);
}

interface FastMultiEvalContext {
  rows: number;
  cols: number;
  openGrass: boolean;
  numColors: number;
  stride: number;
  /** 0=无配方, 1=目标配方, 2=副产物配方 */
  pairRel: Int8Array;
  pairRanks: Uint8Array;
  rankCount: number;
  neighborRanks: Uint8Array;
  oneMinusHitByOpen: Float64Array;
  negLogByOpen: Float64Array;
  padCols: number;
  slotNoHit: Float64Array;
  slotLambdaT: Float64Array;
  slotLambdaB: Float64Array;
  touchedSlots: Int32Array;
}

function createFastMultiEvalContext(
  rows: number,
  cols: number,
  openGrass: boolean,
  family: FlowerFamilyId,
  parentColors: ReadonlyArray<FlowerColorId>,
  targetColorSet: ReadonlySet<FlowerColorId>,
  effectiveRate: number,
  targetRanks: SolveMultiRecipeParams['targetRanks'],
): FastMultiEvalContext {
  const numColors = parentColors.length;
  const stride = numColors + 1;
  const pairRel = new Int8Array(stride * stride);
  const pairRanks = new Uint8Array(pairRel.length);
  const levels = [...new Set([...targetColorSet].map(c => targetRanks?.[c] ?? 0))].sort((a, b) => a - b);
  const famRecipes = getFamilyRecipes(family);
  for (let i = 0; i < numColors; i++) {
    for (let j = i; j < numColors; j++) {
      const c1 = parentColors[i];
      const c2 = parentColors[j];
      let rel = 0;
      for (const r of famRecipes) {
        if ((r.parentA === c1 && r.parentB === c2) || (r.parentA === c2 && r.parentB === c1)) {
          if (targetColorSet.has(r.result)) {
            rel = 1;
            const rank = levels.indexOf(targetRanks?.[r.result] ?? 0);
            pairRanks[(i + 1) * stride + (j + 1)] = rank;
            pairRanks[(j + 1) * stride + (i + 1)] = rank;
            break;
          }
          rel = 2;
        }
      }
      pairRel[(i + 1) * stride + (j + 1)] = rel;
      pairRel[(j + 1) * stride + (i + 1)] = rel;
    }
  }

  const padRows = rows + 2;
  const padCols = cols + 2;
  const padTotal = padRows * padCols;
  const slotNoHit = new Float64Array(padTotal);
  slotNoHit.fill(1);
  const clampedRate = Math.max(0.005, Math.min(0.95, effectiveRate));
  const oneMinusHitByOpen = new Float64Array(9);
  const negLogByOpen = new Float64Array(9);
  for (let d = 1; d <= 8; d++) {
    const h = Math.min(0.9999, clampedRate / d);
    oneMinusHitByOpen[d] = 1 - h;
    negLogByOpen[d] = -Math.log(1 - h);
  }
  return {
    rows,
    cols,
    openGrass,
    numColors,
    stride,
    pairRel,
    pairRanks,
    rankCount: levels.length,
    neighborRanks: new Uint8Array(8),
    oneMinusHitByOpen,
    negLogByOpen,
    padCols,
    slotNoHit,
    slotLambdaT: new Float64Array(padTotal),
    slotLambdaB: new Float64Array(padTotal),
    touchedSlots: new Int32Array(padTotal),
  };
}

/** 通用 K 色高速评估函数（grid: -1=障碍, 0=空位, 1..K=亲本色索引） */
function fastEvaluateMultiGrid(
  grid: Int8Array,
  ctx: FastMultiEvalContext,
  checksByRank = ctx.rankCount > 1 ? new Array<number>(ctx.rankCount) : undefined,
): CandidateScore {
  const {
    rows,
    cols,
    openGrass,
    stride,
    pairRel,
    pairRanks,
    neighborRanks,
    oneMinusHitByOpen,
    negLogByOpen,
    padCols,
    slotNoHit,
    slotLambdaT,
    slotLambdaB,
    touchedSlots,
  } = ctx;

  checksByRank?.fill(0);
  let targetJudgments = 0;
  let byproductJudgments = 0;
  let planted = 0;
  let minR = rows;
  let maxR = -1;
  let minC = cols;
  let maxC = -1;
  let touchedCount = 0;

  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const v = grid[rowOff + c];
      if (v <= 0) continue;
      planted++;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;

      let openCnt = 0;
      let openMask = 0;
      let cellT = 0;
      let cellB = 0;
      const vOff = v * stride;

      for (let di = 0; di < 8; di++) {
        const nr = r + NEIGHBOR_DR8[di];
        const nc = c + NEIGHBOR_DC8[di];
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) {
          if (openGrass) {
            openCnt++;
            openMask |= 1 << di;
          }
          continue;
        }
        const nv = grid[nr * cols + nc];
        if (nv === 0) {
          openCnt++;
          openMask |= 1 << di;
        } else if (nv > 0) {
          const rel = pairRel[vOff + nv];
          if (rel === 1) {
            if (checksByRank) neighborRanks[cellT] = pairRanks[vOff + nv];
            cellT++;
          } else if (rel === 2) cellB++;
        }
      }

      if (openCnt === 0 || (cellT === 0 && cellB === 0)) continue;
      if (checksByRank) {
        for (let k = 0; k < cellT; k++) checksByRank[neighborRanks[k]]++;
      }
      targetJudgments += cellT;
      byproductJudgments += cellB;

      const negLogNoHit = negLogByOpen[openCnt];
      const baseNoHit = oneMinusHitByOpen[openCnt];
      const rolls = cellT + cellB;
      let factorAll = baseNoHit;
      for (let k = 1; k < rolls; k++) factorAll *= baseNoHit;
      const lT = cellT * negLogNoHit;
      const lB = cellB * negLogNoHit;

      const pr = r + 1;
      const pc = c + 1;
      for (let di = 0; di < 8; di++) {
        if ((openMask & (1 << di)) === 0) continue;
        const si = (pr + NEIGHBOR_DR8[di]) * padCols + (pc + NEIGHBOR_DC8[di]);
        if (slotLambdaT[si] === 0 && slotLambdaB[si] === 0) touchedSlots[touchedCount++] = si;
        slotNoHit[si] *= factorAll;
        slotLambdaT[si] += lT;
        slotLambdaB[si] += lB;
      }
    }
  }

  let expectedYield = 0;
  for (let t = 0; t < touchedCount; t++) {
    const si = touchedSlots[t];
    const totalL = slotLambdaT[si] + slotLambdaB[si];
    if (totalL > 0 && slotLambdaT[si] > 0) {
      expectedYield += (1 - slotNoHit[si]) * (slotLambdaT[si] / totalL);
    }
    slotNoHit[si] = 1;
    slotLambdaT[si] = 0;
    slotLambdaB[si] = 0;
  }

  const bboxRows = maxR >= minR ? maxR - minR + 1 : 0;
  const bboxCols = maxC >= minC ? maxC - minC + 1 : 0;

  return {
    targetJudgments,
    checksByRank,
    byproductJudgments,
    expectedYield,
    planted,
    bboxArea: bboxRows * bboxCols,
    bboxPerim: bboxRows + bboxCols,
  };
}

/** 通用 K 色（链式 / 含串色风险星形 / 复合多配方）花田阵型求解器 */
function solveMultiColorOnCanvas(
  ctx: FastMultiEvalContext,
  obstacles: ReadonlyArray<boolean>,
  quantityMode: QuantityMode,
  perColorBudget: Int32Array,
  totalBudget: number,
  strictNoByproduct: boolean,
  objective: SolveObjective,
  balancedGrid?: Int8Array,
): { grid: Int8Array; score: CandidateScore; counts: Int32Array } {
  const { rows, cols, openGrass, numColors: K, pairRel, stride } = ctx;
  const total = rows * cols;

  // 局部搜索复用分档计数，只为保留的候选复制快照，避免后续试探改写已有分数。
  const trialChecks = ctx.rankCount > 1 ? new Array<number>(ctx.rankCount) : undefined;
  const improvedScore = (grid: Int8Array, best: CandidateScore | null, goal = objective) => {
    const score = fastEvaluateMultiGrid(grid, ctx, trialChecks);
    if (best && !isBetterScore(score, best, strictNoByproduct, goal)) return null;
    if (trialChecks) score.checksByRank = trialChecks.slice();
    return score;
  };

  const playable: number[] = [];
  for (let i = 0; i < total; i++) {
    if (!obstacles[i]) playable.push(i);
  }
  const baseGrid = new Int8Array(total);
  for (let i = 0; i < total; i++) {
    if (obstacles[i]) baseGrid[i] = -1;
  }

  const isUnlimited = quantityMode === 'unlimited';
  const isAutoSplit = quantityMode === 'auto_split';
  const effMaxTotal = isUnlimited
    ? playable.length
    : isAutoSplit
      ? Math.min(playable.length, Math.max(K, totalBudget))
      : Math.min(
          playable.length,
          perColorBudget.reduce((s, v) => s + Math.max(0, v), 0),
        );

  const minPerColor = new Int32Array(K + 1);
  const maxPerColor = new Int32Array(K + 1);
  if (isUnlimited) {
    const floorEach = playable.length >= K * 3 ? Math.max(1, Math.floor(playable.length / (K * 3))) : 0;
    for (let c = 1; c <= K; c++) {
      minPerColor[c] = floorEach;
      maxPerColor[c] = playable.length;
    }
  } else if (isAutoSplit) {
    const floorEach = effMaxTotal >= K ? Math.max(1, Math.floor(effMaxTotal / (K * 2))) : 0;
    const capEach = Math.max(1, effMaxTotal - floorEach * (K - 1));
    for (let c = 1; c <= K; c++) {
      minPerColor[c] = floorEach;
      maxPerColor[c] = capEach;
    }
  } else {
    for (let c = 1; c <= K; c++) {
      minPerColor[c] = 0;
      maxPerColor[c] = Math.min(playable.length, Math.max(0, perColorBudget[c - 1] ?? 0));
    }
  }

  if (playable.length === 0 || effMaxTotal === 0) {
    return {
      grid: baseGrid,
      score: fastEvaluateMultiGrid(baseGrid, ctx),
      counts: new Int32Array(K + 1),
    };
  }

  let centerR = 0;
  let centerC = 0;
  for (const idx of playable) {
    centerR += Math.floor(idx / cols);
    centerC += idx % cols;
  }
  centerR /= playable.length;
  centerC /= playable.length;

  const playableSortedCenter = [...playable].sort((ia, ib) => {
    const da = Math.hypot(Math.floor(ia / cols) - centerR, (ia % cols) - centerC);
    const db = Math.hypot(Math.floor(ib / cols) - centerR, (ib % cols) - centerC);
    return da - db;
  });

  const countAll = (g: Int8Array): [Int32Array, number] => {
    const cnt = new Int32Array(K + 1);
    let sum = 0;
    for (let i = 0; i < total; i++) {
      const v = g[i];
      if (v > 0 && v <= K) {
        cnt[v]++;
        sum++;
      }
    }
    return [cnt, sum];
  };

  // BFS 二分染色目标配方图：将链式/树形 K 色拆成两组 (side0, side1)，并保持链上拓扑顺序
  const targetDeg = new Int32Array(K + 1);
  for (let c1 = 1; c1 <= K; c1++) {
    for (let c2 = 1; c2 <= K; c2++) {
      if (c1 !== c2 && pairRel[c1 * stride + c2] === 1) targetDeg[c1]++;
    }
  }
  let bfsRoot = 1;
  for (let c = 1; c <= K; c++) {
    if (targetDeg[c] === 1) {
      bfsRoot = c;
      break;
    }
  }
  const sideOf = new Int8Array(K + 1);
  sideOf.fill(-1);
  const side0: number[] = [];
  const side1: number[] = [];
  for (let start = 0; start <= K; start++) {
    const root = start === 0 ? bfsRoot : start;
    if (root < 1 || root > K || sideOf[root] !== -1) continue;
    sideOf[root] = 0;
    side0.push(root);
    const q = [root];
    while (q.length > 0) {
      const u = q.shift()!;
      for (let v = 1; v <= K; v++) {
        if (v === u || pairRel[u * stride + v] !== 1 || sideOf[v] !== -1) continue;
        sideOf[v] = sideOf[u] === 0 ? 1 : 0;
        if (sideOf[v] === 0) side0.push(v);
        else side1.push(v);
        q.push(v);
      }
    }
  }
  if (side1.length === 0 && side0.length > 1) {
    side1.push(side0.pop()!);
  }

  // 计算每色用于构造初始种子的目标配额（固定配比用给定预算；自动配比/填满按配方度数加权）
  const seedTargetBudget = new Int32Array(K + 1);
  if (isAutoSplit || isUnlimited) {
    let weightSum = 0;
    const weights = new Float64Array(K + 1);
    for (let c = 1; c <= K; c++) {
      weights[c] = Math.max(1, targetDeg[c] + (pairRel[c * stride + c] === 1 ? 1 : 0));
      weightSum += weights[c];
    }
    let assigned = 0;
    for (let c = 1; c <= K; c++) {
      const share = Math.max(minPerColor[c], Math.floor((effMaxTotal * weights[c]) / weightSum));
      seedTargetBudget[c] = share;
      assigned += share;
    }
    let idxC = 1;
    while (assigned < effMaxTotal) {
      seedTargetBudget[idxC]++;
      assigned++;
      idxC = (idxC % K) + 1;
    }
    while (assigned > effMaxTotal) {
      let bestC = -1;
      for (let c = 1; c <= K; c++) {
        if (seedTargetBudget[c] > minPerColor[c] && (bestC === -1 || seedTargetBudget[c] > seedTargetBudget[bestC])) {
          bestC = c;
        }
      }
      if (bestC === -1) break;
      seedTargetBudget[bestC]--;
      assigned--;
    }
  } else {
    for (let c = 1; c <= K; c++) seedTargetBudget[c] = maxPerColor[c];
  }

  const side0Budget = side0.reduce((s, c) => s + seedTargetBudget[c], 0);
  const side1Budget = side1.reduce((s, c) => s + seedTargetBudget[c], 0);

  /** 将二值骨架 (1=side0, 2=side1) 按空间渐变（链式分段）或交替轮询（防自交串色）映射为 K 色 */
  const mapBinarySkeletonToMulti = (
    isEmptyFn: (r: number, c: number) => boolean,
    groupFn: (r: number, c: number) => 1 | 2,
    axisMode: 'col' | 'row' | 'diag' | 'interleave',
  ): Int8Array => {
    const g = new Int8Array(baseGrid);
    const cells0: number[] = [];
    const cells1: number[] = [];
    for (const idx of playableSortedCenter) {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      if (isEmptyFn(r, c)) continue;
      if (groupFn(r, c) === 1) cells0.push(idx);
      else cells1.push(idx);
    }

    const kept0 = isUnlimited ? cells0 : cells0.slice(0, side0Budget);
    const kept1 = isUnlimited ? cells1 : cells1.slice(0, side1Budget);

    const assignGroup = (cells: number[], colors: number[]) => {
      if (cells.length === 0 || colors.length === 0) return;
      if (colors.length === 1) {
        const col = colors[0];
        const limit = isUnlimited ? cells.length : Math.min(cells.length, seedTargetBudget[col]);
        for (let i = 0; i < limit; i++) g[cells[i]] = col;
        return;
      }

      const ordered = [...cells];
      if (axisMode !== 'interleave') {
        ordered.sort((ia, ib) => {
          const ra = Math.floor(ia / cols);
          const ca = ia % cols;
          const rb = Math.floor(ib / cols);
          const cb = ib % cols;
          const ka = axisMode === 'col' ? ca * 32 + ra : axisMode === 'row' ? ra * 32 + ca : (ra + ca) * 32 + ca;
          const kb = axisMode === 'col' ? cb * 32 + rb : axisMode === 'row' ? rb * 32 + cb : (rb + cb) * 32 + cb;
          return ka - kb;
        });
      }

      const totalDesired = colors.reduce((s, col) => s + seedTargetBudget[col], 0);
      if (axisMode === 'interleave') {
        const rem = new Map<number, number>();
        for (const col of colors) {
          rem.set(
            col,
            isUnlimited
              ? Math.max(1, Math.round((cells.length * seedTargetBudget[col]) / Math.max(1, totalDesired)))
              : seedTargetBudget[col],
          );
        }
        let cursor = 0;
        for (const idx of ordered) {
          let chosen = 0;
          for (let tries = 0; tries < colors.length; tries++) {
            const col = colors[(cursor + tries) % colors.length];
            if ((rem.get(col) ?? 0) > 0) {
              chosen = col;
              rem.set(col, (rem.get(col) ?? 0) - 1);
              cursor = (cursor + tries + 1) % colors.length;
              break;
            }
          }
          if (chosen === 0) chosen = colors[cursor++ % colors.length];
          g[idx] = chosen;
        }
      } else {
        let offset = 0;
        for (let ci = 0; ci < colors.length; ci++) {
          const col = colors[ci];
          const quota =
            ci === colors.length - 1
              ? ordered.length - offset
              : isUnlimited
                ? Math.round((ordered.length * seedTargetBudget[col]) / Math.max(1, totalDesired))
                : Math.min(seedTargetBudget[col], ordered.length - offset);
          const take = Math.max(0, Math.min(quota, ordered.length - offset));
          for (let k = 0; k < take; k++) {
            g[ordered[offset + k]] = col;
          }
          offset += take;
        }
      }
    };

    assignGroup(kept0, side0);
    assignGroup(kept1, side1);
    return g;
  };

  /** K 色贪心生长种子（从度数最高的核心亲本开始逐步扩张） */
  const buildMultiGreedySeed = (stepObjective: SolveObjective): Int8Array => {
    const g = new Int8Array(baseGrid);
    const cnt = new Int32Array(K + 1);
    let planted = 0;
    let firstCol = 1;
    for (let c = 1; c <= K; c++) {
      if (seedTargetBudget[c] > 0 && (targetDeg[c] > targetDeg[firstCol] || seedTargetBudget[firstCol] === 0)) {
        firstCol = c;
      }
    }
    const startIdx = playableSortedCenter[0];
    g[startIdx] = firstCol;
    cnt[firstCol] = 1;
    planted = 1;

    let bestGrid = new Int8Array(g);
    let bestScore = fastEvaluateMultiGrid(g, ctx);
    const nearMark = new Uint8Array(total);
    const markNear = (idx: number) => {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      const r0 = Math.max(0, r - 2);
      const r1 = Math.min(rows - 1, r + 2);
      const c0 = Math.max(0, c - 2);
      const c1 = Math.min(cols - 1, c + 2);
      for (let nr = r0; nr <= r1; nr++) {
        const ro = nr * cols;
        for (let nc = c0; nc <= c1; nc++) nearMark[ro + nc] = 1;
      }
    };
    markNear(startIdx);

    const maxSteps = Math.min(playable.length, effMaxTotal);
    for (let step = 1; step < maxSteps; step++) {
      const tryColors: number[] = [];
      for (let c = 1; c <= K; c++) {
        const lim = isAutoSplit ? seedTargetBudget[c] : maxPerColor[c];
        if (cnt[c] < lim) tryColors.push(c);
      }
      if (tryColors.length === 0 || planted >= effMaxTotal) break;

      const pool: number[] = [];
      for (const idx of playableSortedCenter) {
        if (g[idx] === 0 && nearMark[idx] === 1) pool.push(idx);
      }
      const cellsToTry = pool.length > 0 ? pool : playableSortedCenter;

      let chosenIdx = -1;
      let chosenCol = 0;
      let chosenSc: CandidateScore | null = null;
      for (const idx of cellsToTry) {
        if (g[idx] !== 0) continue;
        for (const col of tryColors) {
          g[idx] = col;
          const sc = improvedScore(g, chosenSc, stepObjective);
          g[idx] = 0;
          if (sc) {
            chosenSc = sc;
            chosenIdx = idx;
            chosenCol = col;
          }
        }
      }
      if (chosenIdx === -1 || !chosenSc) break;
      g[chosenIdx] = chosenCol;
      cnt[chosenCol]++;
      planted++;
      markNear(chosenIdx);
      if (isBetterScore(chosenSc, bestScore, strictNoByproduct, objective)) {
        bestScore = chosenSc;
        bestGrid = new Int8Array(g);
      }
    }
    return bestGrid;
  };

  // 构建多色候选起点集
  const candidates: Int8Array[] = balancedGrid ? [balancedGrid] : [];
  if (!isUnlimited && effMaxTotal <= 36) {
    candidates.push(buildMultiGreedySeed(objective));
    if (objective === 'max_expected') {
      candidates.push(buildMultiGreedySeed('max_judgments'));
    }
  }

  const mainOff = Math.round(centerC - centerR) - 1;
  const mainOff4 = Math.round(centerC - centerR) - 2;
  const skeletons: Array<{
    isEmpty: (r: number, c: number) => boolean;
    group: (r: number, c: number) => 1 | 2;
    axes: ReadonlyArray<'col' | 'row' | 'diag' | 'interleave'>;
  }> = [
    // 对角 3 宽无受阻带
    {
      isEmpty: (r, c) => {
        const d = c - r - mainOff;
        return d < 0 || d > 2;
      },
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['diag', 'interleave'],
    },
    // 对角 4 宽棋盘带
    {
      isEmpty: (r, c) => {
        const d = c - r - mainOff4;
        return d < 0 || d > 3;
      },
      group: (r, c) => ((r + c) % 2 === 0 ? 1 : 2),
      axes: ['diag', 'interleave'],
    },
    // 周期 3/4 对角带
    {
      isEmpty: (r, c) => (((c - r - mainOff) % 4) + 4) % 4 === 3,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'diag', 'interleave'],
    },
    // 3×3 中心留空（高密度）
    {
      isEmpty: (r, c) => r % 3 === 1 && c % 3 === 1,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'row', 'interleave'],
    },
    // 骑士稀疏空位
    {
      isEmpty: (r, c) => (r + 2 * c) % 5 === 0,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'row', 'interleave'],
    },
    // 双相位棋盘格（适合严格防串色）
    {
      isEmpty: (r, c) => (r + c) % 2 === 0,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'row', 'interleave'],
    },
    {
      isEmpty: (r, c) => (r + c) % 2 === 1,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'interleave'],
    },
  ];

  for (const sk of skeletons) {
    for (const ax of sk.axes) {
      candidates.push(mapBinarySkeletonToMulti(sk.isEmpty, sk.group, ax));
    }
  }

  const maxSeeds = effMaxTotal <= 48 ? 4 : effMaxTotal <= 120 ? 3 : 2;
  const maxPasses = effMaxTotal <= 48 ? 5 : effMaxTotal <= 120 ? 3 : 2;
  const scoredSeeds = candidates
    .map((g) => ({ g, sc: fastEvaluateMultiGrid(g, ctx) }))
    .sort((x, y) => (isBetterScore(x.sc, y.sc, strictNoByproduct, objective) ? -1 : 1));

  const seenKeys = new Set<string>();
  const topSeeds: Array<{ g: Int8Array; sc: CandidateScore }> = [];
  for (const item of scoredSeeds) {
    const key = item.g.join(',');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    topSeeds.push(item);
    if (topSeeds.length >= maxSeeds) break;
  }

  let globalBestGrid = topSeeds[0].g;
  let globalBestScore = topSeeds[0].sc;
  const activeMark = new Uint8Array(total);

  for (const seed of topSeeds) {
    const cur = new Int8Array(seed.g);
    let curScore = seed.sc;
    const [cnt, initSum] = countAll(cur);
    let curTotal = initSum;

    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;

      // 移动 1：单格添加 / 删除 / 换色（自动配比与填满模式下同时优化 K 色比例）
      for (const idx of playableSortedCenter) {
        const orig = cur[idx];
        let bestVal = orig;
        let localBest = curScore;

        for (let v = 0; v <= K; v++) {
          if (v === orig) continue;
          if (orig > 0 && cnt[orig] - 1 < minPerColor[orig]) continue;
          if (v > 0 && cnt[v] + 1 > maxPerColor[v]) continue;
          const nextTotal = curTotal - (orig > 0 ? 1 : 0) + (v > 0 ? 1 : 0);
          if (nextTotal > effMaxTotal) continue;

          cur[idx] = v;
          const sc = improvedScore(cur, localBest);
          if (sc) {
            localBest = sc;
            bestVal = v;
          }
        }
        cur[idx] = bestVal;
        if (bestVal !== orig) {
          if (orig > 0) {
            cnt[orig]--;
            curTotal--;
          }
          if (bestVal > 0) {
            cnt[bestVal]++;
            curTotal++;
          }
          curScore = localBest;
          improved = true;
        }
      }

      // 移动 2：固定数量 / 自动配比下的位置挪动
      if (!isUnlimited) {
        const plantedList: number[] = [];
        activeMark.fill(0);
        for (const idx of playableSortedCenter) {
          if (cur[idx] > 0) {
            plantedList.push(idx);
            const pr = Math.floor(idx / cols);
            const pc = idx % cols;
            const r0 = Math.max(0, pr - 2);
            const r1 = Math.min(rows - 1, pr + 2);
            const c0 = Math.max(0, pc - 2);
            const c1 = Math.min(cols - 1, pc + 2);
            for (let nr = r0; nr <= r1; nr++) {
              const ro = nr * cols;
              for (let nc = c0; nc <= c1; nc++) activeMark[ro + nc] = 1;
            }
          }
        }
        const activeEmpties: number[] = [];
        for (const idx of playableSortedCenter) {
          if (cur[idx] === 0 && activeMark[idx] === 1) activeEmpties.push(idx);
        }

        const useGlobal = plantedList.length * activeEmpties.length <= 2000;
        if (useGlobal) {
          for (const fromIdx of plantedList) {
            const col = cur[fromIdx];
            if (col <= 0) continue;
            let bestTo = -1;
            let localBest = curScore;
            cur[fromIdx] = 0;
            for (const toIdx of activeEmpties) {
              if (cur[toIdx] !== 0) continue;
              cur[toIdx] = col;
              const sc = improvedScore(cur, localBest);
              cur[toIdx] = 0;
              if (sc) {
                localBest = sc;
                bestTo = toIdx;
              }
            }
            if (bestTo !== -1) {
              cur[bestTo] = col;
              curScore = localBest;
              improved = true;
            } else {
              cur[fromIdx] = col;
            }
          }
        } else if (plantedList.length <= 160) {
          for (const fromIdx of plantedList) {
            const col = cur[fromIdx];
            if (col <= 0) continue;
            const fr = Math.floor(fromIdx / cols);
            const fc = fromIdx % cols;
            const r0 = Math.max(0, fr - 2);
            const r1 = Math.min(rows - 1, fr + 2);
            const c0 = Math.max(0, fc - 2);
            const c1 = Math.min(cols - 1, fc + 2);
            let bestTo = -1;
            let localBest = curScore;
            cur[fromIdx] = 0;
            for (let nr = r0; nr <= r1; nr++) {
              const ro = nr * cols;
              for (let nc = c0; nc <= c1; nc++) {
                const toIdx = ro + nc;
                if (toIdx === fromIdx || cur[toIdx] !== 0) continue;
                cur[toIdx] = col;
                const sc = improvedScore(cur, localBest);
                cur[toIdx] = 0;
                if (sc) {
                  localBest = sc;
                  bestTo = toIdx;
                }
              }
            }
            if (bestTo !== -1) {
              cur[bestTo] = col;
              curScore = localBest;
              improved = true;
            } else {
              cur[fromIdx] = col;
            }
          }
        }
      }

      // 移动 3：任意两株不同色花朵互换位置（专治链式边界与配色局部极值）
      const plantedAll: number[] = [];
      for (const idx of playableSortedCenter) {
        if (cur[idx] > 0) plantedAll.push(idx);
      }
      if (plantedAll.length * plantedAll.length <= 1200) {
        for (let i = 0; i < plantedAll.length; i++) {
          const i1 = plantedAll[i];
          const c1 = cur[i1];
          if (c1 <= 0) continue;
          let bestJ = -1;
          let localBest = curScore;
          for (let j = i + 1; j < plantedAll.length; j++) {
            const i2 = plantedAll[j];
            const c2 = cur[i2];
            if (c2 <= 0 || c2 === c1) continue;
            cur[i1] = c2;
            cur[i2] = c1;
            const sc = improvedScore(cur, localBest);
            cur[i1] = c1;
            cur[i2] = c2;
            if (sc) {
              localBest = sc;
              bestJ = i2;
            }
          }
          if (bestJ !== -1) {
            const c2 = cur[bestJ];
            cur[i1] = c2;
            cur[bestJ] = c1;
            curScore = localBest;
            improved = true;
          }
        }
      } else if (plantedAll.length <= 160) {
        for (const i1 of plantedAll) {
          const c1 = cur[i1];
          if (c1 <= 0) continue;
          const r1c = Math.floor(i1 / cols);
          const c1c = i1 % cols;
          const r0 = Math.max(0, r1c - 3);
          const r1 = Math.min(rows - 1, r1c + 3);
          const c0 = Math.max(0, c1c - 3);
          const c1m = Math.min(cols - 1, c1c + 3);
          let bestJ = -1;
          let localBest = curScore;
          for (let nr = r0; nr <= r1; nr++) {
            const ro = nr * cols;
            for (let nc = c0; nc <= c1m; nc++) {
              const i2 = ro + nc;
              const c2 = cur[i2];
              if (i2 <= i1 || c2 <= 0 || c2 === c1) continue;
              cur[i1] = c2;
              cur[i2] = c1;
              const sc = improvedScore(cur, localBest);
              cur[i1] = c1;
              cur[i2] = c2;
              if (sc) {
                localBest = sc;
                bestJ = i2;
              }
            }
          }
          if (bestJ !== -1) {
            const c2 = cur[bestJ];
            cur[i1] = c2;
            cur[bestJ] = c1;
            curScore = localBest;
            improved = true;
          }
        }
      }

      if (!improved) break;
    }

    // 填满模式兜底清障
    if (isUnlimited) {
      for (const idx of playableSortedCenter) {
        const orig = cur[idx];
        if (orig <= 0 || cnt[orig] - 1 < minPerColor[orig]) continue;
        const r = Math.floor(idx / cols);
        const c = idx % cols;
        let hasOpen = false;
        for (let di = 0; di < 8; di++) {
          const nr = r + NEIGHBOR_DR8[di];
          const nc = c + NEIGHBOR_DC8[di];
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) {
            if (openGrass) {
              hasOpen = true;
              break;
            }
          } else if (cur[nr * cols + nc] === 0) {
            hasOpen = true;
            break;
          }
        }
        if (!hasOpen) {
          cur[idx] = 0;
          const sc = improvedScore(cur, curScore);
          if (sc) {
            curScore = sc;
            cnt[orig]--;
            curTotal--;
          } else {
            cur[idx] = orig;
          }
        }
      }
    }

    if (isBetterScore(curScore, globalBestScore, strictNoByproduct, objective)) {
      globalBestScore = curScore;
      globalBestGrid = new Int8Array(cur);
    }
  }

  const [finalCounts] = countAll(globalBestGrid);
  return { grid: globalBestGrid, score: globalBestScore, counts: finalCounts };
}

/**
 * 多配方 / 多色杂交阵型统一求解器（自动兼容单配方 2 色、共享亲本星形 3~5 色，以及链式混种）。
 * - 共享亲本无副产物星形：先求二色布局，再按目标优先级分配高判定位置，同级均衡；
 * - 链式混种或含副产物风险的多配方组合：走通用 K 色拓扑分段 + 局部搜索引擎。
 */
export function solveMultiRecipeFlowerLayout(params: SolveMultiRecipeParams): SolveMultiRecipeResult {
  const recipes = params.recipes;
  if (recipes.length === 0) {
    const r = Math.max(3, Math.min(20, params.rows));
    const c = Math.max(3, Math.min(20, params.cols));
    return {
      rows: r,
      cols: c,
      cells: new Array(r * c).fill(null),
      obstacles: Array.from({ length: r * c }, (_, i) => Boolean(params.obstacles?.[i])),
      boundaryMode: params.spaceMode === 'unbounded' ? 'open_grass' : params.boundaryMode,
      parentColors: [],
      usedByColor: {},
      unusedByColor: {},
      totalUsed: 0,
      totalUnused: 0,
    };
  }

  const topology = getMultiRecipeTopology(recipes);
  const parentColors = topology.parentColors;
  const targetColorSet = new Set<FlowerColorId>(topology.targetColors);
  const unbounded = params.spaceMode === 'unbounded';
  const effectiveQuantityMode: QuantityMode =
    unbounded && params.quantityMode === 'unlimited' ? 'fixed_pair' : params.quantityMode;

  // 单配方：直接委托成熟的二色求解器
  if (recipes.length === 1) {
    const r0 = recipes[0];
    const selfCross = r0.parentA === r0.parentB;
    const reqA = Math.max(selfCross ? 2 : 1, params.colorCounts[r0.parentA] ?? 4);
    const reqB = selfCross ? 0 : Math.max(1, params.colorCounts[r0.parentB] ?? 4);
    const res = solveOptimalFlowerLayout({
      family: params.family,
      parentA: r0.parentA,
      parentB: r0.parentB,
      targetColor: r0.result,
      spaceMode: params.spaceMode,
      rows: params.rows,
      cols: params.cols,
      obstacles: params.obstacles,
      boundaryMode: params.boundaryMode,
      quantityMode: effectiveQuantityMode,
      countA: reqA,
      countB: reqB,
      totalCount: params.totalCount,
      strictNoByproduct: params.strictNoByproduct,
      objective: params.objective,
      effectiveRate: params.effectiveRate,
    });
    const usedByColor: Partial<Record<FlowerColorId, number>> = { [r0.parentA]: res.usedA };
    const unusedByColor: Partial<Record<FlowerColorId, number>> = { [r0.parentA]: res.unusedA };
    if (!selfCross) {
      usedByColor[r0.parentB] = res.usedB;
      unusedByColor[r0.parentB] = res.unusedB;
    }
    const bestSplitByColor: Partial<Record<FlowerColorId, number>> | undefined = res.bestSplit
      ? { [r0.parentA]: res.bestSplit.countA, [r0.parentB]: res.bestSplit.countB }
      : undefined;
    return {
      rows: res.rows,
      cols: res.cols,
      cells: res.cells,
      obstacles: res.obstacles,
      boundaryMode: res.boundaryMode,
      parentColors,
      usedByColor,
      unusedByColor,
      totalUsed: res.usedA + res.usedB,
      totalUnused: res.unusedA + res.unusedB,
      bestSplitByColor,
    };
  }

  // 检查是否满足「纯星形二部图归约」条件：共享中心亲本 H，且任意副亲本两两/自交均无配方
  const famRecipes = getFamilyRecipes(params.family);
  let canUseStarFastPath = topology.kind === 'star' && topology.hubColor !== undefined;
  let hubHasSelfByproduct = false;
  if (canUseStarFastPath && topology.hubColor) {
    const hub = topology.hubColor;
    const secondaries = parentColors.slice(1);
    for (const r of famRecipes) {
      if (r.parentA === hub && r.parentB === hub) {
        if (targetColorSet.has(r.result)) {
          canUseStarFastPath = false;
          break;
        } else {
          hubHasSelfByproduct = true;
        }
      }
    }
    if (canUseStarFastPath) {
      for (let i = 0; i < secondaries.length && canUseStarFastPath; i++) {
        for (let j = i; j < secondaries.length; j++) {
          const s1 = secondaries[i];
          const s2 = secondaries[j];
          if (
            famRecipes.some(
              (r) =>
                (r.parentA === s1 && r.parentB === s2) || (r.parentA === s2 && r.parentB === s1),
            )
          ) {
            canUseStarFastPath = false;
            break;
          }
        }
      }
    }
  }

  if (canUseStarFastPath && topology.hubColor) {
    const hub = topology.hubColor;
    const secondaries = parentColors.slice(1);
    const rankOf = (color: FlowerColorId) => {
      const recipe = recipes.find(r => r.parentA === color || r.parentB === color);
      return recipe ? params.targetRanks?.[recipe.result] ?? 0 : 0;
    };
    secondaries.sort((a, b) => rankOf(b) - rankOf(a));
    const ranks = secondaries.map(rankOf);
    const reqHub = Math.max(1, params.colorCounts[hub] ?? 4);
    const reqSecs = secondaries.map((c) => Math.max(1, params.colorCounts[c] ?? 4));
    const sumReqSecs = reqSecs.reduce((s, v) => s + v, 0);

    // 复用二色最优求解器求 (hub, 副亲本合集) 骨架
    const repSec = secondaries[0];
    const repRecipe =
      recipes.find(
        (r) => (r.parentA === hub && r.parentB === repSec) || (r.parentA === repSec && r.parentB === hub),
      ) ?? recipes[0];

    const effectiveTotal = Math.max(parentColors.length, params.totalCount);
    let baseRes = solveOptimalFlowerLayout({
      family: params.family,
      parentA: hub,
      parentB: repSec,
      targetColor: repRecipe.result,
      spaceMode: params.spaceMode,
      rows: params.rows,
      cols: params.cols,
      obstacles: params.obstacles,
      boundaryMode: params.boundaryMode,
      quantityMode: effectiveQuantityMode,
      countA: reqHub,
      countB: sumReqSecs,
      totalCount: effectiveTotal,
      strictNoByproduct: params.strictNoByproduct && hubHasSelfByproduct,
      objective: params.objective,
      effectiveRate: params.effectiveRate,
    });
    if (effectiveQuantityMode === 'auto_split' && baseRes.usedB < secondaries.length) {
      baseRes = solveOptimalFlowerLayout({
        family: params.family,
        parentA: hub,
        parentB: repSec,
        targetColor: repRecipe.result,
        spaceMode: params.spaceMode,
        rows: params.rows,
        cols: params.cols,
        obstacles: params.obstacles,
        boundaryMode: params.boundaryMode,
        quantityMode: 'fixed_pair',
        countA: Math.max(1, effectiveTotal - secondaries.length),
        countB: secondaries.length,
        totalCount: effectiveTotal,
        strictNoByproduct: params.strictNoByproduct && hubHasSelfByproduct,
        objective: params.objective,
        effectiveRate: params.effectiveRate,
      });
    }

    // 避免把没有出苗空位的受阻格当成高判定位置。
    const prioritized = ranks[0] !== ranks[ranks.length - 1];
    const perCell = prioritized ? evaluateGarden(baseRes.rows, baseRes.cols, baseRes.cells, {
      obstacles: baseRes.obstacles, boundaryMode: baseRes.boundaryMode,
      targetFamily: params.family, targetColor: repRecipe.result,
    }).perCell : undefined;
    const secCells: Array<{ idx: number; hubDeg: number }> = [];
    for (let i = 0; i < baseRes.cells.length; i++) {
      const cell = baseRes.cells[i];
      if (!cell || cell.color === hub) continue;
      if (perCell) {
        secCells.push({ idx: i, hubDeg: perCell[i].targetJudgments });
        continue;
      }
      const r = Math.floor(i / baseRes.cols);
      const c = i % baseRes.cols;
      let hubDeg = 0;
      for (let di = 0; di < 8; di++) {
        const nr = r + NEIGHBOR_DR8[di];
        const nc = c + NEIGHBOR_DC8[di];
        if (nr >= 0 && nr < baseRes.rows && nc >= 0 && nc < baseRes.cols) {
          if (baseRes.cells[nr * baseRes.cols + nc]?.color === hub) hubDeg++;
        }
      }
      secCells.push({ idx: i, hubDeg });
    }
    secCells.sort((a, b) => b.hubDeg - a.hubDeg);

    // 确定每个副亲本最终分配上限与目标权重
    const totalSecPlaced = secCells.length;
    const secQuota = new Int32Array(secondaries.length);
    if (effectiveQuantityMode === 'fixed_pair') {
      if (totalSecPlaced >= sumReqSecs) {
        secQuota.set(reqSecs);
      } else if (prioritized) {
        // 先按优先级为每个目标留一株，余位从高到低补齐，同级均分。
        secQuota.fill(1, 0, totalSecPlaced);
        for (let n = secondaries.length; n < totalSecPlaced; n++) {
          let next = -1;
          for (let k = 0; k < secondaries.length; k++) {
            if (next !== -1 && ranks[k] < ranks[next]) break;
            if (secQuota[k] >= reqSecs[k]) continue;
            if (next === -1 || secQuota[k] < secQuota[next]) next = k;
          }
          if (next === -1) break;
          secQuota[next]++;
        }
      } else {
        // 空间受限时按原配比等比缩减，确保不超预算且总和等于 totalSecPlaced
        let sumAlloc = 0;
        for (let k = 0; k < secondaries.length; k++) {
          secQuota[k] = Math.min(reqSecs[k], Math.floor((totalSecPlaced * reqSecs[k]) / Math.max(1, sumReqSecs)));
          sumAlloc += secQuota[k];
        }
        let cursor = 0;
        while (sumAlloc < totalSecPlaced) {
          if (secQuota[cursor] < reqSecs[cursor]) {
            secQuota[cursor]++;
            sumAlloc++;
          }
          cursor = (cursor + 1) % secondaries.length;
        }
      }
    } else {
      // auto_split / unlimited：将副亲本总数均匀分给各个副色
      const baseEach = Math.floor(totalSecPlaced / secondaries.length);
      let rem = totalSecPlaced - baseEach * secondaries.length;
      for (let k = 0; k < secondaries.length; k++) {
        secQuota[k] = baseEach + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
      }
    }

    const assignedCnt = new Int32Array(secondaries.length);
    const assignedDeg = new Float64Array(secondaries.length);
    const outCells = baseRes.cells.map((cell) => (cell ? { ...cell } : null));

    for (const sc of secCells) {
      let bestK = -1;
      let bestRatio = Infinity;
      for (let k = 0; k < secondaries.length; k++) {
        if (assignedCnt[k] >= secQuota[k]) continue;
        if (bestK !== -1 && ranks[k] < ranks[bestK]) break;
        const ratio = assignedDeg[k] / Math.max(1, secQuota[k]);
        if (ratio < bestRatio - 1e-9 || (Math.abs(ratio - bestRatio) <= 1e-9 && assignedCnt[k] < assignedCnt[bestK])) {
          bestRatio = ratio;
          bestK = k;
        }
      }
      if (bestK === -1) bestK = 0;
      outCells[sc.idx] = { family: params.family, color: secondaries[bestK] };
      assignedCnt[bestK]++;
      assignedDeg[bestK] += sc.hubDeg;
    }

    const usedByColor: Partial<Record<FlowerColorId, number>> = { [hub]: baseRes.usedA };
    const unusedByColor: Partial<Record<FlowerColorId, number>> = {
      [hub]: effectiveQuantityMode === 'fixed_pair' ? Math.max(0, reqHub - baseRes.usedA) : 0,
    };
    let totalUnused = unusedByColor[hub] ?? 0;
    for (let k = 0; k < secondaries.length; k++) {
      const col = secondaries[k];
      usedByColor[col] = assignedCnt[k];
      const u = effectiveQuantityMode === 'fixed_pair' ? Math.max(0, reqSecs[k] - assignedCnt[k]) : 0;
      unusedByColor[col] = u;
      totalUnused += u;
    }

    let bestSplitByColor: Partial<Record<FlowerColorId, number>> | undefined;
    if (effectiveQuantityMode === 'auto_split') {
      bestSplitByColor = { [hub]: baseRes.usedA };
      for (let k = 0; k < secondaries.length; k++) {
        bestSplitByColor[secondaries[k]] = assignedCnt[k];
      }
    }

    return {
      rows: baseRes.rows,
      cols: baseRes.cols,
      cells: outCells,
      obstacles: baseRes.obstacles,
      boundaryMode: baseRes.boundaryMode,
      parentColors,
      usedByColor,
      unusedByColor,
      totalUsed: baseRes.usedA + totalSecPlaced,
      totalUnused,
      bestSplitByColor,
    };
  }

  // 链式混种或含副产物风险的多色组合：走通用 K 色求解器
  const perColorBudget = new Int32Array(parentColors.length);
  let targetTotal = 0;
  for (let i = 0; i < parentColors.length; i++) {
    const v = Math.max(1, params.colorCounts[parentColors[i]] ?? 4);
    perColorBudget[i] = v;
    targetTotal += v;
  }
  if (effectiveQuantityMode === 'auto_split') {
    targetTotal = Math.max(parentColors.length, params.totalCount);
  }

  const openGrass = unbounded ? true : params.boundaryMode === 'open_grass';
  const byproductRisks = getMultiRecipeByproductColors(recipes);
  const needsSparse = params.strictNoByproduct && byproductRisks.length > 0;
  const areaFactor = needsSparse ? 2.6 : params.objective === 'max_expected' ? 2.2 : 1.8;
  const baseSide = Math.ceil(Math.sqrt(targetTotal * areaFactor)) + 3;
  const workRows = unbounded ? Math.max(6, Math.min(28, baseSide)) : Math.max(3, Math.min(20, params.rows));
  const workCols = unbounded ? Math.max(7, Math.min(28, baseSide)) : Math.max(3, Math.min(20, params.cols));
  const workObstacles = unbounded
    ? new Array<boolean>(workRows * workCols).fill(false)
    : Array.from({ length: workRows * workCols }, (_, i) => Boolean(params.obstacles?.[i]));

  const ctx = createFastMultiEvalContext(
    workRows,
    workCols,
    openGrass,
    params.family,
    parentColors,
    targetColorSet,
    params.effectiveRate,
    params.targetRanks,
  );
  const solve = (context: FastMultiEvalContext, balancedGrid?: Int8Array) => solveMultiColorOnCanvas(
    context,
    workObstacles,
    effectiveQuantityMode,
    perColorBudget,
    targetTotal,
    params.strictNoByproduct,
    params.objective,
    balancedGrid,
  );
  // 同分时的优先级会改变局部搜索路径。保留均衡解作为候选，避免降低首要目标。
  const balancedGrid = ctx.rankCount > 1 ? solve({ ...ctx, rankCount: 1 }).grid : undefined;
  const sol = solve(ctx, balancedGrid);

  let outRows = workRows;
  let outCols = workCols;
  let outCells: Array<FlowerPlantCell | null>;
  let outObstacles = workObstacles;

  if (unbounded) {
    let minR = workRows;
    let maxR = -1;
    let minC = workCols;
    let maxC = -1;
    for (let r = 0; r < workRows; r++) {
      for (let c = 0; c < workCols; c++) {
        if (sol.grid[r * workCols + c] > 0) {
          if (r < minR) minR = r;
          if (r > maxR) maxR = r;
          if (c < minC) minC = c;
          if (c > maxC) maxC = c;
        }
      }
    }
    const rawR = maxR >= minR ? maxR - minR + 1 : 3;
    const rawC = maxC >= minC ? maxC - minC + 1 : 3;
    outRows = Math.max(2, rawR);
    outCols = Math.max(2, rawC);
    const padTop = Math.floor((outRows - rawR) / 2);
    const padLeft = Math.floor((outCols - rawC) / 2);
    outCells = new Array<FlowerPlantCell | null>(outRows * outCols).fill(null);
    outObstacles = new Array<boolean>(outRows * outCols).fill(false);
    if (maxR >= minR) {
      for (let r = minR; r <= maxR; r++) {
        for (let c = minC; c <= maxC; c++) {
          const v = sol.grid[r * workCols + c];
          if (v > 0 && v <= parentColors.length) {
            outCells[(r - minR + padTop) * outCols + (c - minC + padLeft)] = {
              family: params.family,
              color: parentColors[v - 1],
            };
          }
        }
      }
    }
  } else {
    outCells = Array.from(sol.grid, (v) =>
      v > 0 && v <= parentColors.length
        ? { family: params.family, color: parentColors[v - 1] }
        : null,
    );
  }

  const usedByColor: Partial<Record<FlowerColorId, number>> = {};
  const unusedByColor: Partial<Record<FlowerColorId, number>> = {};
  let totalUsed = 0;
  let totalUnused = 0;
  for (let i = 0; i < parentColors.length; i++) {
    const col = parentColors[i];
    const used = sol.counts[i + 1] ?? 0;
    usedByColor[col] = used;
    totalUsed += used;
    const unused =
      effectiveQuantityMode === 'fixed_pair' ? Math.max(0, perColorBudget[i] - used) : 0;
    unusedByColor[col] = unused;
    totalUnused += unused;
  }

  let bestSplitByColor: Partial<Record<FlowerColorId, number>> | undefined;
  if (effectiveQuantityMode === 'auto_split') {
    bestSplitByColor = { ...usedByColor };
  }

  return {
    rows: outRows,
    cols: outCols,
    cells: outCells,
    obstacles: outObstacles,
    boundaryMode: openGrass ? 'open_grass' : 'walled',
    parentColors,
    usedByColor,
    unusedByColor,
    totalUsed,
    totalUnused,
    bestSplitByColor,
  };
}

/** 兼容旧调用：在封闭矩形内不限数量生成高判定最优阵型 */
export function generateOptimalLayout(
  rows: number,
  cols: number,
  family: FlowerFamilyId,
  parentA: FlowerColorId,
  parentB: FlowerColorId,
): Array<FlowerPlantCell | null> {
  const matched = FLOWER_RECIPES.find(
    (r) =>
      r.family === family &&
      ((r.parentA === parentA && r.parentB === parentB) ||
        (r.parentA === parentB && r.parentB === parentA)),
  );
  return solveOptimalFlowerLayout({
    family,
    parentA,
    parentB,
    targetColor: matched?.result ?? parentA,
    spaceMode: 'custom',
    rows,
    cols,
    boundaryMode: 'walled',
    quantityMode: 'unlimited',
    countA: rows * cols,
    countB: rows * cols,
    totalCount: rows * cols,
    strictNoByproduct: false,
    objective: 'max_judgments',
    effectiveRate: 0.08,
  }).cells;
}

/** 找出当前已解锁花色中「可直接一步杂交出、但尚未解锁」的新花配方 */
export function getNextUnlockableRecipes(ownedKeys: ReadonlySet<string>): FlowerRecipe[] {
  return FLOWER_RECIPES.filter(
    (r) =>
      ownedKeys.has(flowerKey(r.family, r.parentA)) &&
      ownedKeys.has(flowerKey(r.family, r.parentB)) &&
      !ownedKeys.has(flowerKey(r.family, r.result)),
  );
}

/** 返回全部花系的默认基础色（商店/野外可直接获得的初代花） */
export function getAllBaseFlowerKeys(): string[] {
  const keys: string[] = [];
  for (const fam of FLOWER_FAMILIES) {
    for (const tier of getFamilyColorTiers(fam.id)) {
      if (tier.generation === 0) {
        keys.push(flowerKey(fam.id, tier.color));
      }
    }
  }
  return keys;
}
