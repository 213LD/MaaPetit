import type { AggregatorItem } from '@/types/aggregator';

export type ShopFilterGroupKey =
  | 'categories'
  | 'subcategories'
  | 'itemTypes'
  | 'colors'
  | 'materials'
  | 'styles'
  | 'qualities';

export interface AggregatorShopFilters {
  categories: readonly string[];
  subcategories: readonly string[];
  itemTypes: readonly string[];
  colors: readonly string[];
  materials: readonly string[];
  styles: readonly string[];
  qualities: readonly string[];
}

export interface AggregatorShopFacets {
  categories: string[];
  subcategories: string[];
  itemTypes: string[];
  colors: string[];
  materials: string[];
  styles: string[];
  qualities: string[];
  showSubcategories: boolean;
  showItemTypes: boolean;
}

export interface AggregatorShopActiveChip {
  group: ShopFilterGroupKey;
  value: string;
}

export interface ParsedShopItemMetadata {
  category: string;
  subcategory: string;
  itemType: string;
  colors: string[];
  materials: string[];
  styles: string[];
  quality: string;
}

export const EMPTY_SHOP_FILTERS: AggregatorShopFilters = {
  categories: [],
  subcategories: [],
  itemTypes: [],
  colors: [],
  materials: [],
  styles: [],
  qualities: [],
};

export const EMPTY_SHOP_FACETS: AggregatorShopFacets = {
  categories: [],
  subcategories: [],
  itemTypes: [],
  colors: [],
  materials: [],
  styles: [],
  qualities: [],
  showSubcategories: false,
  showItemTypes: false,
};

export const SHOP_FILTER_GROUP_ORDER: readonly ShopFilterGroupKey[] = [
  'categories',
  'subcategories',
  'itemTypes',
  'colors',
  'materials',
  'styles',
  'qualities',
] as const;

/** Core shop top-level categories kept visible as stable entry points on unaggregated page-1 views. */
export const CORE_SHOP_CATEGORIES: readonly string[] = ['家具', '服饰', '种子', '杂货'] as const;

const MULTI_TAG_SPLIT_RE = /[|｜、,，/]+/;

const PREFERRED_ORDER: Record<ShopFilterGroupKey, readonly string[]> = {
  categories: ['家具', '服饰', '种子', '杂货', '材料', '图纸', '围栏', '菜品', '食物'],
  subcategories: [
    // Furniture
    '起居', '基础家具', '功能家具', '硬装', '户外布设', '装饰物', '绿植', '其他',
    // Clothing
    '上装', '下装', '连体装', '鞋子', '袜子', '饰品', '头部饰品',
  ],
  itemTypes: [],
  colors: [
    '白色', '黑色', '灰色', '棕色', '红色', '粉色', '橙色', '黄色',
    '绿色', '青色', '蓝色', '紫色', '金色', '银色', '彩色',
  ],
  materials: [
    '木制', '布艺', '金属', '石制', '陶瓷', '玻璃', '纸制', '藤草',
    '塑料', '毛绒', '毛线', '皮革', '牛仔布', '橡胶',
  ],
  styles: ['青春', '浪漫', '运动', '趣味', '帅气', '职业', '古典', '艺术'],
  qualities: ['白色', '绿色', '蓝色', '紫色', '金色', '橙色', '红色'],
};

/** Optional visual swatch backgrounds for color filter pills (display-only hint). */
export const SHOP_COLOR_SWATCHES: Readonly<Record<string, string>> = {
  白色: '#f8fafc',
  黑色: '#1e293b',
  灰色: '#94a3b8',
  棕色: '#92400e',
  红色: '#ef4444',
  粉色: '#f472b6',
  橙色: '#fb923c',
  黄色: '#facc15',
  绿色: '#4ade80',
  青色: '#22d3ee',
  蓝色: '#60a5fa',
  紫色: '#a78bfa',
  金色: '#eab308',
  银色: '#cbd5e1',
  彩色: 'conic-gradient(from 0deg, #f87171, #facc15, #4ade80, #60a5fa, #c084fc, #f87171)',
};

function singleTagValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Parse single- or multi-value catalog attribute strings such as "|白色|橙色|" or "帅气、职业",
 * merging an optional fallback column (e.g. `catalog_color`) while deduplicating in order.
 */
export function parseShopMultiTags(primary: unknown, fallback?: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const ingest = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    for (const part of raw.split(MULTI_TAG_SPLIT_RE)) {
      const cleaned = part.trim();
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
    }
  };
  ingest(primary);
  ingest(fallback);
  return out;
}

export function extractShopItemMetadata(item: AggregatorItem): ParsedShopItemMetadata {
  return {
    category: singleTagValue(item.catalog_category),
    subcategory: singleTagValue(item.catalog_subcategory),
    itemType: singleTagValue(item.catalog_item_type),
    colors: parseShopMultiTags(item.catalog_colors, item.catalog_color),
    materials: parseShopMultiTags(item.catalog_materials, item.catalog_material),
    styles: parseShopMultiTags(item.catalog_style),
    quality: singleTagValue(item.catalog_quality),
  };
}

/** Concise classification breadcrumb for cards (deduplicating identical subcategory/itemType). */
export function formatShopClassificationBadge(meta: Pick<ParsedShopItemMetadata, 'subcategory' | 'itemType'>): string[] {
  const parts: string[] = [];
  if (meta.subcategory) parts.push(meta.subcategory);
  if (meta.itemType && meta.itemType !== meta.subcategory) parts.push(meta.itemType);
  return parts;
}

function sortTags(group: ShopFilterGroupKey, values: Iterable<string>): string[] {
  const preferred = PREFERRED_ORDER[group];
  const rank = new Map<string, number>();
  preferred.forEach((value, idx) => rank.set(value, idx));
  return [...new Set(values)].sort((a, b) => {
    const ra = rank.get(a);
    const rb = rank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b, 'zh-CN');
  });
}

function normalizeGroup(values: readonly string[]): Set<string> {
  return new Set(values.map(singleTagValue).filter(Boolean));
}

export function hasActiveShopFilters(filters: AggregatorShopFilters): boolean {
  return SHOP_FILTER_GROUP_ORDER.some((group) => filters[group].some((v) => singleTagValue(v).length > 0));
}

export function countActiveShopFilters(filters: AggregatorShopFilters): number {
  let count = 0;
  for (const group of SHOP_FILTER_GROUP_ORDER) {
    count += normalizeGroup(filters[group]).size;
  }
  return count;
}

export function countActiveShopAttributeFilters(filters: AggregatorShopFilters): number {
  const attrGroups: readonly ShopFilterGroupKey[] = [
    'subcategories',
    'itemTypes',
    'colors',
    'materials',
    'styles',
    'qualities',
  ];
  let count = 0;
  for (const group of attrGroups) {
    count += normalizeGroup(filters[group]).size;
  }
  return count;
}

export function listActiveShopFilterChips(filters: AggregatorShopFilters): AggregatorShopActiveChip[] {
  const chips: AggregatorShopActiveChip[] = [];
  for (const group of SHOP_FILTER_GROUP_ORDER) {
    for (const value of normalizeGroup(filters[group])) {
      chips.push({ group, value });
    }
  }
  return chips;
}

function matchesSingle(selected: ReadonlySet<string>, value: string): boolean {
  return selected.size === 0 || (value.length > 0 && selected.has(value));
}

function matchesMulti(selected: ReadonlySet<string>, values: readonly string[]): boolean {
  return selected.size === 0 || values.some((value) => selected.has(value));
}

/**
 * Multi-condition shop item filter:
 * - Multiple values selected within the same group are OR-matched.
 * - Multi-tag items (e.g. "|蓝色|粉色|") match if ANY of their tags is selected.
 * - Different filter groups are AND-combined.
 */
export function filterAggregatorShopItems(
  items: readonly AggregatorItem[],
  filters: AggregatorShopFilters,
): AggregatorItem[] {
  const categories = normalizeGroup(filters.categories);
  const subcategories = normalizeGroup(filters.subcategories);
  const itemTypes = normalizeGroup(filters.itemTypes);
  const colors = normalizeGroup(filters.colors);
  const materials = normalizeGroup(filters.materials);
  const styles = normalizeGroup(filters.styles);
  const qualities = normalizeGroup(filters.qualities);

  if (
    !categories.size
    && !subcategories.size
    && !itemTypes.size
    && !colors.size
    && !materials.size
    && !styles.size
    && !qualities.size
  ) {
    return [...items];
  }

  return items.filter((item) => {
    const meta = extractShopItemMetadata(item);
    return (
      matchesSingle(categories, meta.category)
      && matchesSingle(subcategories, meta.subcategory)
      && matchesSingle(itemTypes, meta.itemType)
      && matchesMulti(colors, meta.colors)
      && matchesMulti(materials, meta.materials)
      && matchesMulti(styles, meta.styles)
      && matchesSingle(qualities, meta.quality)
    );
  });
}

/**
 * Dynamically collect available filter options from the current base item list
 * according to the active classification hierarchy.
 *
 * Selected values remain visible in their respective groups so users can toggle or
 * multi-select within a group without chips jumping away.
 */
export interface CollectShopFacetsOptions {
  /** Fallback top-level categories to include when items exist (e.g. unaggregated page-1 cold start). */
  defaultCategories?: readonly string[];
}

export function collectAggregatorShopFacets(
  items: readonly AggregatorItem[],
  filters: AggregatorShopFilters = EMPTY_SHOP_FILTERS,
  options?: CollectShopFacetsOptions,
): AggregatorShopFacets {
  const parsed = items.map(extractShopItemMetadata);
  const selectedCategories = normalizeGroup(filters.categories);
  const selectedSubcategories = normalizeGroup(filters.subcategories);
  const selectedItemTypes = normalizeGroup(filters.itemTypes);

  const categoriesSet = new Set<string>(selectedCategories);
  if (items.length > 0 && options?.defaultCategories?.length) {
    for (const cat of options.defaultCategories) {
      const normalized = singleTagValue(cat);
      if (normalized) categoriesSet.add(normalized);
    }
  }
  for (const meta of parsed) {
    if (meta.category) categoriesSet.add(meta.category);
  }
  const categories = sortTags('categories', categoriesSet);

  const categoryScoped = selectedCategories.size
    ? parsed.filter((meta) => matchesSingle(selectedCategories, meta.category))
    : parsed;

  const subcategoriesSet = new Set<string>(selectedSubcategories);
  for (const meta of categoryScoped) {
    if (meta.subcategory) subcategoriesSet.add(meta.subcategory);
  }
  const subcategories = sortTags('subcategories', subcategoriesSet);

  const subcategoryScoped = selectedSubcategories.size
    ? categoryScoped.filter((meta) => matchesSingle(selectedSubcategories, meta.subcategory))
    : categoryScoped;

  const itemTypesSet = new Set<string>(selectedItemTypes);
  for (const meta of subcategoryScoped) {
    if (meta.itemType) itemTypesSet.add(meta.itemType);
  }
  const itemTypes = sortTags('itemTypes', itemTypesSet);

  const classificationScoped = selectedItemTypes.size
    ? subcategoryScoped.filter((meta) => matchesSingle(selectedItemTypes, meta.itemType))
    : subcategoryScoped;

  const colorsSet = new Set<string>(normalizeGroup(filters.colors));
  const materialsSet = new Set<string>(normalizeGroup(filters.materials));
  const stylesSet = new Set<string>(normalizeGroup(filters.styles));
  const qualitiesSet = new Set<string>(normalizeGroup(filters.qualities));

  for (const meta of classificationScoped) {
    for (const c of meta.colors) colorsSet.add(c);
    for (const m of meta.materials) materialsSet.add(m);
    for (const s of meta.styles) stylesSet.add(s);
    if (meta.quality) qualitiesSet.add(meta.quality);
  }

  const showSubcategories = subcategories.length > 0 && (
    selectedCategories.size > 0
    || selectedSubcategories.size > 0
    || categories.length <= 1
  );

  const showItemTypes = itemTypes.length > 0 && (
    selectedSubcategories.size > 0
    || selectedItemTypes.size > 0
    || (showSubcategories && subcategories.length === 1 && itemTypes.some((type) => type !== subcategories[0]))
  );

  return {
    categories,
    subcategories,
    itemTypes,
    colors: sortTags('colors', colorsSet),
    materials: sortTags('materials', materialsSet),
    styles: sortTags('styles', stylesSet),
    qualities: sortTags('qualities', qualitiesSet),
    showSubcategories,
    showItemTypes,
  };
}

/**
 * Prune downstream selections that structurally cannot exist under the newly chosen higher-level
 * classification (e.g., switching from 服饰 to 家具 drops 服饰-only subcategories, itemTypes, and styles),
 * only when `baseItems` provides items in the new scope to verify against.
 *
 * Individual attribute picks (colors, materials, styles, qualities) within dimensions that the target
 * category supports are preserved so narrowing never silently deletes a user's active filter.
 */
function pruneDownstreamFilters(
  next: AggregatorShopFilters,
  changedGroup: ShopFilterGroupKey,
  baseItems: readonly AggregatorItem[],
): AggregatorShopFilters {
  if (!baseItems.length) return next;
  if (changedGroup !== 'categories' && changedGroup !== 'subcategories') {
    return next;
  }

  const parsed = baseItems.map(extractShopItemMetadata);
  const categories = normalizeGroup(next.categories);
  const categoryScoped = categories.size
    ? parsed.filter((meta) => matchesSingle(categories, meta.category))
    : parsed;

  // If the current page/window has no items for the chosen category at all, do not discard user picks.
  if (!categoryScoped.length) return next;

  let subcategories = [...next.subcategories];
  if (changedGroup === 'categories') {
    const validSubs = new Set(categoryScoped.map((meta) => meta.subcategory).filter(Boolean));
    subcategories = subcategories.filter((v) => validSubs.has(v));
  }

  const subSet = normalizeGroup(subcategories);
  const subcategoryScoped = subSet.size
    ? categoryScoped.filter((meta) => matchesSingle(subSet, meta.subcategory))
    : categoryScoped;

  let itemTypes = [...next.itemTypes];
  if (subcategoryScoped.length) {
    const validTypes = new Set(subcategoryScoped.map((meta) => meta.itemType).filter(Boolean));
    itemTypes = itemTypes.filter((v) => validTypes.has(v));
  }

  if (changedGroup !== 'categories') {
    return { ...next, subcategories, itemTypes };
  }

  let hasColors = false;
  let hasMaterials = false;
  let hasStyles = false;
  let hasQualities = false;
  for (const meta of categoryScoped) {
    if (meta.colors.length > 0) hasColors = true;
    if (meta.materials.length > 0) hasMaterials = true;
    if (meta.styles.length > 0) hasStyles = true;
    if (meta.quality) hasQualities = true;
  }

  return {
    ...next,
    subcategories,
    itemTypes,
    colors: hasColors ? next.colors : [],
    materials: hasMaterials ? next.materials : [],
    styles: hasStyles ? next.styles : [],
    qualities: hasQualities ? next.qualities : [],
  };
}

export function toggleShopFilterValue(
  current: AggregatorShopFilters,
  group: ShopFilterGroupKey,
  rawValue: string,
  baseItems: readonly AggregatorItem[] = [],
): AggregatorShopFilters {
  const value = singleTagValue(rawValue);
  if (!value) return current;
  const existing = current[group];
  const nextGroup = existing.includes(value)
    ? existing.filter((entry) => entry !== value)
    : [...existing, value];
  const updated: AggregatorShopFilters = {
    ...current,
    [group]: nextGroup,
  };
  return pruneDownstreamFilters(updated, group, baseItems);
}

export function clearShopFilterGroup(
  current: AggregatorShopFilters,
  group: ShopFilterGroupKey,
  baseItems: readonly AggregatorItem[] = [],
): AggregatorShopFilters {
  if (!current[group].length) return current;
  const updated: AggregatorShopFilters = {
    ...current,
    [group]: [],
    ...(group === 'categories' ? { subcategories: [], itemTypes: [] } : {}),
    ...(group === 'subcategories' ? { itemTypes: [] } : {}),
  };
  return pruneDownstreamFilters(updated, group, baseItems);
}

export function removeShopFilterChip(
  current: AggregatorShopFilters,
  group: ShopFilterGroupKey,
  rawValue: string,
  baseItems: readonly AggregatorItem[] = [],
): AggregatorShopFilters {
  const value = singleTagValue(rawValue);
  if (!value || !current[group].includes(value)) return current;
  return toggleShopFilterValue(current, group, value, baseItems);
}
