/**
 * 《星布谷地》（Petit Planet）鱼类品质目录与统计高亮辅助。
 *
 * 覆盖游戏全量 142 种鱼类的固有品质（金色顶级 / 紫色特优 / 普通），同时兼容：
 * - OCR 常见繁简/形近字变体（如「赤紅」→「赤魟」、「虎河豚」→「虎河鲀」）；
 * - 未来新版本新增鱼种的运行时起鱼品质回退（来自统计账本记录的 `fish_rarity`）。
 */

import i18n from '@/i18n';

export type FishRarity = 'gold' | 'purple' | 'normal';

const GOLD_FISH_NAMES = new Set<string>([
  '红月雷龙',
  '哲罗鲑',
  '金鳟',
  '红鲑',
  '小盾鳢',
  '暗雷龙',
  '草绳恐龙鱼',
  '蓝翼蓝珍珠',
  '暴君银板',
  '费氏舌鳎',
  '彩虹雷龙',
  '亚东鲑',
  '电光毒药灯',
  '鳇鱼',
  '巨骨舌鱼',
  '鳄雀鳝',
  '银龙鱼',
  '多鳞沙粒魟',
  '白斑狗鱼',
  '黑斑狗鱼',
  '大头蚓鳗',
  '青衣鱼',
  '花尾燕魟',
  '月亮鱼',
  '美丽月蝶鱼',
  '红薄荷神仙鱼',
  '豹纹魟',
  '黄金蝶鱼',
  '黄鳍金枪鱼',
  '虹彩鹦嘴鱼',
  '鞭尾魟',
  '蓝鳍金枪鱼',
  '香拟花鮨',
  '皇帝星斑',
  '彩虹仙女龙鱼',
  '海草龙鱼',
  '翻车鲀',
  '黑斑条尾魟',
  '孔雀鲆',
  '黑鲔',
  '黄金突额隆头鱼',
  '金黄突额隆头鱼',
]);

const PURPLE_FISH_NAMES = new Set<string>([
  '三色锦鲤',
  '虹鳟',
  '斑腰单孔鲀',
  '金球鲀',
  '一眉道人鱼',
  '红纹刺鳅',
  '玫瑰鿕',
  '太阳鱼',
  '青鳉',
  '阴影钝鲈',
  '白云金丝鱼',
  '黄金鳉',
  '青竹鱼',
  '红绿灯鱼',
  '地图鱼',
  '黑珍珠鱂',
  '帝王三间鱼',
  '红钻吸鳅',
  '鹿斑浅黄锦鲤',
  '彩石鳑鲏',
  '红纹鳜',
  '花鳅',
  '七彩水晶旗',
  '大马哈鱼',
  '池沼公鱼',
  '樱鳟',
  '翡翠斑马鱼',
  '彩虹鱥',
  '闪光银板',
  '糖果斑点鳅',
  '薄荷炫彩灯鱼',
  '伯氏妊丽鱼',
  '雪丽旗鳉',
  '带纹狗鱼',
  '写鲤',
  '黑鱼',
  '蓝唐王鱼',
  '宅泥鱼',
  '黑带软棘鱼',
  '松毬鱼',
  '主刺盖鱼',
  '大黄鱼',
  '花鮨',
  '烛光鱼',
  '黄身海猪鱼',
  '青点鹦嘴鱼',
  '横带唇鱼',
  '甲尻鱼',
  '蓝刺尾鱼',
  '革鲹',
  '红点石斑鱼',
  '四线拉隆鱼',
  '箱鲀',
  '小丑鱼',
  '双带狐狸鱼',
  '角鳎',
  '鳕鱼',
  '虎河鲀',
  '小鳞犬牙鱼',
  '赤魟',
  '云纹蛇鳝',
  '东星斑',
  '帝王鲑',
  '真多棘鳞鲀',
  '半光密光鳃鱼',
  '狮鲆',
  '豹鳎',
  '蓝斑条尾魟',
]);

const NORMAL_FISH_NAMES = new Set<string>([
  '草鱼',
  '食蚊鱼',
  '青鱼',
  '罗非鱼',
  '彩虹鲷',
  '香鱼',
  '水虎鱼',
  '蛇仔鱼',
  '马口鱼',
  '蓝刀鱼',
  '淡黑镊丽鱼',
  '银鱼',
  '暗纹东方鲀',
  '鲫鱼',
  '淡红墨头鱼',
  '红衫鱼',
  '金翅雀鲷',
  '银鲳',
  '沙丁鱼',
  '蓝带荷包鱼',
  '鲑鱼',
  '小黄鱼',
  '鳀鱼',
  '遮目鱼',
  '潜水艇河鲀',
  '多宝鱼',
  '裸胸鳝',
  '弓纹刺盖鱼',
  '大牙斑鲆',
  '黄脚立',
  '角扳机鲀',
  '老虎斑',
  '云果的草鱼',
]);

export const FISH_TRAD_TO_SIMP: Readonly<Record<string, string>> = {
  魚: '鱼',
  鮭: '鲑',
  鯧: '鲳',
  鱒: '鳟',
  鯉: '鲤',
  鱸: '鲈',
  鰻: '鳗',
  鰍: '鳅',
  鮪: '鲔',
  鯛: '鲷',
  鱖: '鳜',
  鱈: '鳕',
  鯽: '鲫',
  鱔: '鳝',
  鰉: '鳇',
  鰭: '鳍',
  紅: '红',
  藍: '蓝',
  黃: '黄',
  銀: '银',
  東: '东',
  雲: '云',
  紋: '纹',
  龍: '龙',
  鱷: '鳄',
  帶: '带',
  麗: '丽',
  點: '点',
  線: '线',
  鱗: '鳞',
  雙: '双',
  條: '条',
  頭: '头',
  體: '体',
  烏: '乌',
  鰣: '鲥',
  魨: '鲀',
  鮃: '鲆',
  鰨: '鳎',
  鰺: '鲹',
  鱂: '鳉',
  鯷: '鳀',
  鰟: '鳑',
  鮍: '鲏',
  鱧: '鳢',
  鸚: '鹦',
  鰓: '鳃',
  馬: '马',
  羅: '罗',
  燈: '灯',
  燭: '烛',
  櫻: '樱',
  單: '单',
  圖: '图',
  寶: '宝',
  寫: '写',
  淺: '浅',
  蓋: '盖',
  軟: '软',
  鈍: '钝',
  錦: '锦',
  鑷: '镊',
  鑽: '钻',
  間: '间',
  陰: '阴',
  陽: '阳',
  電: '电',
  額: '额',
  齒: '齿',
  藥: '药',
  車: '车',
  豬: '猪',
  費: '费',
  獅: '狮',
  橫: '横',
  擬: '拟',
  繩: '绳',
  鉤: '钩',
  閃: '闪',
  圓: '圆',
  吳: '吴',
  紀: '纪',
  釘: '钉',
};

const OCR_FISH_ALIASES: Record<string, string> = {
  赤红: '赤魟',
  赤钉: '赤魟',
  赤杠: '赤魟',
  赤缸: '赤魟',
  花尾燕红: '花尾燕魟',
  花尾燕钉: '花尾燕魟',
  花尾燕杠: '花尾燕魟',
  豹纹红: '豹纹魟',
  鞭尾红: '鞭尾魟',
  黑斑条尾红: '黑斑条尾魟',
  蓝斑条尾红: '蓝斑条尾魟',
  多鳞沙粒红: '多鳞沙粒魟',
  虎河豚: '虎河鲀',
  翻车豚: '翻车鲀',
  金球豚: '金球鲀',
  箱豚: '箱鲀',
  斑腰单孔豚: '斑腰单孔鲀',
  真多棘鳞豚: '真多棘鳞鲀',
  暗纹东方豚: '暗纹东方鲀',
  角扳机豚: '角扳机鲀',
  潜水艇河豚: '潜水艇河鲀',
  松球鱼: '松毬鱼',
  黑珍珠鳉: '黑珍珠鱂',
  红杉鱼: '红衫鱼',
  玫瑰䰾: '玫瑰鿕',
  玫瑰鲃: '玫瑰鿕',
  玫瑰鲏: '玫瑰鿕',
  彩石螃鲏: '彩石鳑鲏',
  彩石螃皱: '彩石鳑鲏',
  彩石鳑皱: '彩石鳑鲏',
  彩石旁鲏: '彩石鳑鲏',
  彩石旁皱: '彩石鳑鲏',
  彩虹鳞: '彩虹鱥',
  黄金鲽鱼: '黄金蝶鱼',
  彩虹鳅: '彩虹鱥',
  花鲻: '花鮨',
  豹鲽: '豹鳎',
  青鳝: '青鳉',
  鰶鱼: '鳀鱼',
};

export function normalizeFishLookupName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  if (
    GOLD_FISH_NAMES.has(trimmed) ||
    PURPLE_FISH_NAMES.has(trimmed) ||
    NORMAL_FISH_NAMES.has(trimmed)
  ) {
    return trimmed;
  }
  let simplified = '';
  for (const ch of trimmed) {
    simplified += FISH_TRAD_TO_SIMP[ch] ?? ch;
  }
  return OCR_FISH_ALIASES[simplified] ?? simplified;
}

export function getFishRarity(name: string, recordedRarity?: string | null): FishRarity {
  const key = normalizeFishLookupName(name);
  if (GOLD_FISH_NAMES.has(key)) return 'gold';
  if (PURPLE_FISH_NAMES.has(key)) return 'purple';
  if (NORMAL_FISH_NAMES.has(key)) return 'normal';
  if (recordedRarity === 'gold' || recordedRarity === 'purple') {
    return recordedRarity;
  }
  return 'normal';
}

export function raritySortRank(rarity: FishRarity): number {
  if (rarity === 'gold') return 0;
  if (rarity === 'purple') return 1;
  return 2;
}

export function countFishMapByRarity(
  fishMap?: Record<string, number> | null,
  recordedRarity?: Record<string, string> | null,
): { gold: number; purple: number; normal: number } {
  let gold = 0;
  let purple = 0;
  let normal = 0;
  for (const [name, qty] of Object.entries(fishMap ?? {})) {
    if (!qty || qty <= 0) continue;
    const rarity = getFishRarity(name, recordedRarity?.[name]);
    if (rarity === 'gold') gold += qty;
    else if (rarity === 'purple') purple += qty;
    else normal += qty;
  }
  return { gold, purple, normal };
}

/** Compact count for the active UI language: Chinese keeps the `1.2w` (万) form, others use Intl compact notation. */
export function formatCompactFishCount(total: number): string {
  const language = i18n.language || 'zh-CN';
  if (total >= 10000) {
    if (language.toLowerCase().startsWith('zh')) return `${(total / 10000).toFixed(1)}w`;
    return new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }).format(total);
  }
  return total.toLocaleString(language);
}

/**
 * Dropdown option label. `name` stays the Chinese ledger key (rarity lookup); pass `displayName`
 * (e.g. `localizedCreatureName(name, i18n.language)`) to show a localized fish name.
 */
export function formatFishSelectOption(
  name: string,
  total: number,
  recordedRarity?: string | null,
  displayName: string = name,
): string {
  const rarity = getFishRarity(name, recordedRarity);
  const prefix =
    rarity === 'gold'
      ? i18n.t('stats.fishing.rarity.gold.prefix')
      : rarity === 'purple'
        ? i18n.t('stats.fishing.rarity.purple.prefix')
        : '';
  return i18n.t('stats.fishing.rarity.selectOption', {
    prefix,
    name: displayName,
    total: formatCompactFishCount(total),
  });
}

export const FISH_RARITY_META: Record<
  Exclude<FishRarity, 'normal'>,
  {
    short: string;
    label: string;
    badgeClass: string;
    chipClass: string;
    chipActiveClass: string;
    countClass: string;
    barClass: string;
    textClass: string;
  }
> = {
  gold: {
    get short() {
      return i18n.t('stats.fishing.rarity.gold.short');
    },
    get label() {
      return i18n.t('stats.fishing.rarity.gold.label');
    },
    badgeClass:
      'border border-amber-500/45 bg-amber-500/20 text-amber-700 dark:text-amber-300',
    chipClass:
      'border-amber-500/45 bg-amber-500/12 text-amber-800 hover:border-amber-500/70 hover:bg-amber-500/20 dark:text-amber-200',
    chipActiveClass:
      'border-amber-500 bg-amber-500/25 font-medium text-amber-800 ring-1 ring-amber-500/50 dark:text-amber-200',
    countClass: 'font-semibold text-amber-700 dark:text-amber-300',
    barClass: 'bg-amber-500 dark:bg-amber-400',
    textClass: 'text-amber-700 dark:text-amber-300',
  },
  purple: {
    get short() {
      return i18n.t('stats.fishing.rarity.purple.short');
    },
    get label() {
      return i18n.t('stats.fishing.rarity.purple.label');
    },
    badgeClass:
      'border border-purple-500/40 bg-purple-500/18 text-purple-700 dark:text-purple-300',
    chipClass:
      'border-purple-500/40 bg-purple-500/12 text-purple-800 hover:border-purple-500/65 hover:bg-purple-500/20 dark:text-purple-200',
    chipActiveClass:
      'border-purple-500 bg-purple-500/25 font-medium text-purple-800 ring-1 ring-purple-500/50 dark:text-purple-200',
    countClass: 'font-semibold text-purple-700 dark:text-purple-300',
    barClass: 'bg-purple-500 dark:bg-purple-400',
    textClass: 'text-purple-700 dark:text-purple-300',
  },
};
