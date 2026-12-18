import i18n from '@/i18n';
import {
  localizedFlowerFamilyName,
  localizedPackName,
  resolveHandbookPackLocale,
  VI_FLOWER_FAMILY_NAMES,
  vietnameseName,
} from './handbook';
import {
  FLOWER_CATEGORIES,
  getFamilyColorTiers,
  getFamilyDef,
  getFlowerIconName,
  getFlowerZhColorName,
  getFlowerZhDisplayName,
  type FlowerCategoryId,
  type FlowerColorId,
  type FlowerFamilyId,
} from './flowerHybrid';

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
  return getFlowerZhColorName(family, color);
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
