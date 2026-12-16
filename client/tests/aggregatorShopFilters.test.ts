import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AggregatorFetchResponse, AggregatorItem, AggregatorListData } from '../src/types/aggregator';
import {
  clearShopFilterGroup,
  collectAggregatorShopFacets,
  CORE_SHOP_CATEGORIES,
  countActiveShopAttributeFilters,
  countActiveShopFilters,
  EMPTY_SHOP_FILTERS,
  extractShopItemMetadata,
  filterAggregatorShopItems,
  formatShopClassificationBadge,
  listActiveShopFilterChips,
  parseShopMultiTags,
  removeShopFilterChip,
  toggleShopFilterValue,
  type AggregatorShopFilters,
} from '../src/components/aggregator/aggregatorShopFilters';
import { buildAggregatorPageView } from '../src/components/aggregator/aggregatorUtils';
import { AggregatorShopFilterBar } from '../src/components/aggregator/AggregatorShopFilterBar';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));

const FIXTURE_ITEMS: AggregatorItem[] = [
  {
    id: 'cloth-1',
    item_name: '冬日雪宴发饰',
    catalog_category: '服饰',
    catalog_subcategory: '饰品',
    catalog_item_type: '头饰',
    catalog_color: '蓝色',
    catalog_colors: '|蓝色|粉色|',
    catalog_material: '布艺',
    catalog_materials: '|布艺|',
    catalog_style: '浪漫',
    catalog_quality: '紫色',
    created_at: '2026-12-16T09:00:00+08:00',
  },
  {
    id: 'cloth-2',
    item_name: '冬日绒毛帽',
    catalog_category: '服饰',
    catalog_subcategory: '饰品',
    catalog_item_type: '帽子',
    catalog_color: '粉色',
    catalog_colors: '|粉色|白色|',
    catalog_material: '布艺',
    catalog_materials: '|布艺|毛绒|',
    catalog_style: '青春',
    catalog_quality: '蓝色',
    created_at: '2026-12-16T09:01:00+08:00',
  },
  {
    id: 'cloth-3',
    item_name: '黑色西装外套',
    catalog_category: '服饰',
    catalog_subcategory: '上装',
    catalog_item_type: '外套',
    catalog_color: '黑色',
    catalog_colors: '|黑色|',
    catalog_material: '布艺',
    catalog_materials: '|布艺|',
    catalog_style: '帅气、职业',
    catalog_quality: '白色',
    created_at: '2026-12-16T09:02:00+08:00',
  },
  {
    id: 'furn-1',
    item_name: '红伞之森圆凳',
    catalog_category: '家具',
    catalog_subcategory: '起居',
    catalog_item_type: '单人椅',
    catalog_color: '白色',
    catalog_colors: '|白色|橙色|',
    catalog_material: '木制',
    catalog_materials: '|木制|',
    catalog_style: '',
    catalog_quality: '紫色',
    created_at: '2026-12-16T09:03:00+08:00',
  },
  {
    id: 'furn-2',
    item_name: '假日大嘴缸',
    catalog_category: '家具',
    catalog_subcategory: '户外布设',
    catalog_item_type: '水景',
    catalog_color: '白色',
    catalog_colors: '|白色|黄色|',
    catalog_material: '塑料',
    catalog_materials: '|塑料|',
    catalog_style: '',
    catalog_quality: '蓝色',
    created_at: '2026-12-16T09:04:00+08:00',
  },
  {
    id: 'furn-3',
    item_name: '田园木隔板',
    catalog_category: '家具',
    catalog_subcategory: '硬装',
    catalog_item_type: '隔板',
    catalog_color: '棕色',
    catalog_colors: '|棕色|',
    catalog_material: '木制',
    catalog_materials: '|木制|石制|',
    catalog_style: '',
    catalog_quality: '白色',
    created_at: '2026-12-16T09:05:00+08:00',
  },
  {
    id: 'seed-1',
    item_name: '白雏菊种子',
    catalog_category: '种子',
    catalog_subcategory: null,
    catalog_item_type: null,
    catalog_colors: null,
    catalog_materials: null,
    catalog_style: null,
    catalog_quality: null,
    created_at: '2026-12-16T09:06:00+08:00',
  },
];

describe('Issue #695 aggregator shop multi-condition item filtering', () => {
  it('parses pipe-delimited and punctuation-delimited multi-tag fields with fallback deduplication', () => {
    expect(parseShopMultiTags('|蓝色|粉色|', '蓝色')).toEqual(['蓝色', '粉色']);
    expect(parseShopMultiTags('', '白色')).toEqual(['白色']);
    expect(parseShopMultiTags('帅气、职业')).toEqual(['帅气', '职业']);
    expect(parseShopMultiTags(' 布艺 | 毛绒 | 布艺 ')).toEqual(['布艺', '毛绒']);
    expect(parseShopMultiTags(null, undefined)).toEqual([]);

    const meta = extractShopItemMetadata(FIXTURE_ITEMS[0]);
    expect(meta).toEqual({
      category: '服饰',
      subcategory: '饰品',
      itemType: '头饰',
      colors: ['蓝色', '粉色'],
      materials: ['布艺'],
      styles: ['浪漫'],
      quality: '紫色',
    });
    expect(formatShopClassificationBadge({ subcategory: '饰品', itemType: '头饰' })).toEqual(['饰品', '头饰']);
    expect(formatShopClassificationBadge({ subcategory: '上装', itemType: '上装' })).toEqual(['上装']);
  });

  it('matches any tag on multi-color, multi-material, and multi-style items (OR within group, AND across groups)', () => {
    // 冬日雪宴发饰 has colors 蓝色 & 粉色: both single-color queries match it.
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, { ...EMPTY_SHOP_FILTERS, colors: ['蓝色'] }).map(i => i.id))
      .toEqual(['cloth-1']);
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, { ...EMPTY_SHOP_FILTERS, colors: ['粉色'] }).map(i => i.id))
      .toEqual(['cloth-1', 'cloth-2']);
    // OR within colors group: 蓝色 OR 棕色
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, { ...EMPTY_SHOP_FILTERS, colors: ['蓝色', '棕色'] }).map(i => i.id))
      .toEqual(['cloth-1', 'furn-3']);
    // Multi-material item (木制|石制) matches 石制 alone
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, { ...EMPTY_SHOP_FILTERS, materials: ['石制'] }).map(i => i.id))
      .toEqual(['furn-3']);
    // Multi-style item (帅气、职业) matches 职业 alone
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, { ...EMPTY_SHOP_FILTERS, styles: ['职业'] }).map(i => i.id))
      .toEqual(['cloth-3']);

    // Full Issue #695 combinations:
    // 服饰 -> 饰品 -> 头饰 -> 蓝色 -> 浪漫
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, {
      ...EMPTY_SHOP_FILTERS,
      categories: ['服饰'],
      subcategories: ['饰品'],
      itemTypes: ['头饰'],
      colors: ['蓝色'],
      styles: ['浪漫'],
    }).map(i => i.id)).toEqual(['cloth-1']);

    // 家具 -> 起居 -> 单人椅 -> 橙色 -> 木制
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, {
      ...EMPTY_SHOP_FILTERS,
      categories: ['家具'],
      subcategories: ['起居'],
      itemTypes: ['单人椅'],
      colors: ['橙色'],
      materials: ['木制'],
    }).map(i => i.id)).toEqual(['furn-1']);

    // 家具 -> 户外布设 -> 白色
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, {
      ...EMPTY_SHOP_FILTERS,
      categories: ['家具'],
      subcategories: ['户外布设'],
      colors: ['白色'],
    }).map(i => i.id)).toEqual(['furn-2']);

    // 家具 -> 硬装 -> 棕色 + 木制
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, {
      ...EMPTY_SHOP_FILTERS,
      categories: ['家具'],
      subcategories: ['硬装'],
      colors: ['棕色'],
      materials: ['木制'],
    }).map(i => i.id)).toEqual(['furn-3']);
  });

  it('dynamically exposes subcategories, item types, and attributes based on selected category', () => {
    const allFacets = collectAggregatorShopFacets(FIXTURE_ITEMS, EMPTY_SHOP_FILTERS);
    expect(allFacets.categories).toEqual(['家具', '服饰', '种子']);
    expect(allFacets.showSubcategories).toBe(false);
    expect(allFacets.showItemTypes).toBe(false);

    // Selecting 家具 reveals furniture subcategories and hides styles (furniture has no styles).
    const furnFacets = collectAggregatorShopFacets(FIXTURE_ITEMS, { ...EMPTY_SHOP_FILTERS, categories: ['家具'] });
    expect(furnFacets.showSubcategories).toBe(true);
    expect(furnFacets.subcategories).toEqual(['起居', '硬装', '户外布设']);
    expect(furnFacets.showItemTypes).toBe(false);
    expect(furnFacets.styles).toEqual([]);
    expect(furnFacets.materials).toEqual(['木制', '石制', '塑料']);

    // Selecting 家具 -> 起居 reveals 二级分类 单人椅.
    const livingFacets = collectAggregatorShopFacets(FIXTURE_ITEMS, {
      ...EMPTY_SHOP_FILTERS,
      categories: ['家具'],
      subcategories: ['起居'],
    });
    expect(livingFacets.showItemTypes).toBe(true);
    expect(livingFacets.itemTypes).toEqual(['单人椅']);

    // Selecting 服饰 reveals clothing subcategories and clothing styles.
    const clothFacets = collectAggregatorShopFacets(FIXTURE_ITEMS, { ...EMPTY_SHOP_FILTERS, categories: ['服饰'] });
    expect(clothFacets.showSubcategories).toBe(true);
    expect(clothFacets.subcategories).toEqual(['上装', '饰品']);
    expect(clothFacets.styles).toEqual(['青春', '浪漫', '帅气', '职业']);

    // Selecting 服饰 -> 饰品 narrows itemTypes to 头饰 & 帽子 while keeping all clothing-accessory colors visible.
    const accFacets = collectAggregatorShopFacets(FIXTURE_ITEMS, {
      ...EMPTY_SHOP_FILTERS,
      categories: ['服饰'],
      subcategories: ['饰品'],
      colors: ['蓝色'],
    });
    expect(accFacets.showItemTypes).toBe(true);
    expect(accFacets.itemTypes).toEqual(['帽子', '头饰']);
    expect(accFacets.colors).toContain('蓝色');
    expect(accFacets.colors).toContain('粉色');
  });

  it('prunes impossible downstream filters on category switch and supports single-chip removal', () => {
    let state: AggregatorShopFilters = {
      ...EMPTY_SHOP_FILTERS,
      categories: ['服饰'],
      subcategories: ['饰品'],
      itemTypes: ['头饰'],
      colors: ['白色', '蓝色'],
      styles: ['浪漫'],
    };
    expect(countActiveShopFilters(state)).toBe(6);
    expect(countActiveShopAttributeFilters(state)).toBe(5);
    expect(listActiveShopFilterChips(state)).toHaveLength(6);

    // Removing a single chip (蓝色) keeps everything else intact.
    state = removeShopFilterChip(state, 'colors', '蓝色', FIXTURE_ITEMS);
    expect(state.colors).toEqual(['白色']);
    expect(state.styles).toEqual(['浪漫']);

    // Adding 家具 then removing 服饰 cascades away 服饰-only subcategory/itemType/style while preserving shared 白色.
    state = toggleShopFilterValue(state, 'categories', '家具', FIXTURE_ITEMS);
    state = toggleShopFilterValue(state, 'categories', '服饰', FIXTURE_ITEMS);
    expect(state.categories).toEqual(['家具']);
    expect(state.subcategories).toEqual([]);
    expect(state.itemTypes).toEqual([]);
    expect(state.styles).toEqual([]);
    expect(state.colors).toEqual(['白色']);

    // Clearing categories also clears subcategories & itemTypes.
    state = toggleShopFilterValue(state, 'subcategories', '起居', FIXTURE_ITEMS);
    state = toggleShopFilterValue(state, 'itemTypes', '单人椅', FIXTURE_ITEMS);
    state = clearShopFilterGroup(state, 'categories', FIXTURE_ITEMS);
    expect(state.categories).toEqual([]);
    expect(state.subcategories).toEqual([]);
    expect(state.itemTypes).toEqual([]);
  });

  it('preserves explicit attribute filters within supported dimensions when narrowing subcategories or itemTypes', () => {
    // User selected 粉色 under 服饰 -> 饰品, then narrows to 外套 / 帽子 where sample has no matching color:
    // keep 粉色 so the list honestly shows 0 results instead of silently dropping the color filter.
    let state: AggregatorShopFilters = {
      ...EMPTY_SHOP_FILTERS,
      categories: ['服饰'],
      subcategories: ['饰品'],
      colors: ['蓝色'],
      styles: ['浪漫'],
    };
    state = toggleShopFilterValue(state, 'itemTypes', '帽子', FIXTURE_ITEMS);
    expect(state.itemTypes).toEqual(['帽子']);
    expect(state.colors).toEqual(['蓝色']);
    expect(state.styles).toEqual(['浪漫']);
    expect(filterAggregatorShopItems(FIXTURE_ITEMS, state)).toEqual([]);

    // Switching subcategory from 饰品 to 上装 drops饰品-only itemType (帽子) but preserves color/style picks.
    state = toggleShopFilterValue(state, 'subcategories', '上装', FIXTURE_ITEMS);
    state = toggleShopFilterValue(state, 'subcategories', '饰品', FIXTURE_ITEMS);
    expect(state.subcategories).toEqual(['上装']);
    expect(state.itemTypes).toEqual([]);
    expect(state.colors).toEqual(['蓝色']);
    expect(state.styles).toEqual(['浪漫']);

    // Switching category from 服饰 to 家具 drops styles (unsupported by furniture) while keeping color 粉色.
    const pinkCloth: AggregatorShopFilters = {
      ...EMPTY_SHOP_FILTERS,
      categories: ['服饰'],
      colors: ['粉色'],
      styles: ['浪漫'],
    };
    const withFurn = toggleShopFilterValue(pinkCloth, 'categories', '家具', FIXTURE_ITEMS);
    const onlyFurn = toggleShopFilterValue(withFurn, 'categories', '服饰', FIXTURE_ITEMS);
    expect(onlyFurn.categories).toEqual(['家具']);
    expect(onlyFurn.styles).toEqual([]);
    expect(onlyFurn.colors).toEqual(['粉色']);

    // Switching to 种子 (which structurally lacks color/material/style/quality) clears unsupported dimensions.
    const withSeed = toggleShopFilterValue(onlyFurn, 'categories', '种子', FIXTURE_ITEMS);
    const onlySeed = toggleShopFilterValue(withSeed, 'categories', '家具', FIXTURE_ITEMS);
    expect(onlySeed.categories).toEqual(['种子']);
    expect(onlySeed.colors).toEqual([]);
  });

  it('keeps core shop category pills available on single-category page-1 snapshots when defaultCategories is provided', () => {
    const furnitureOnlyPage = FIXTURE_ITEMS.filter(item => item.catalog_category === '家具');
    const coldFacets = collectAggregatorShopFacets(furnitureOnlyPage, EMPTY_SHOP_FILTERS, {
      defaultCategories: CORE_SHOP_CATEGORIES,
    });
    expect(coldFacets.categories).toEqual(['家具', '服饰', '种子', '杂货']);
    expect(coldFacets.showSubcategories).toBe(false);

    // Empty item list does not fabricate category pills.
    const emptyFacets = collectAggregatorShopFacets([], EMPTY_SHOP_FILTERS, {
      defaultCategories: CORE_SHOP_CATEGORIES,
    });
    expect(emptyFacets.categories).toEqual([]);
  });

  it('combines keyword/pinyin search with catalog filters and re-paginates accurately via buildAggregatorPageView', () => {
    const now = Date.parse('2026-12-16T10:00:00+08:00');
    const resp = {
      endpoint: 'shop_items',
      cacheKey: 'shop_items:test',
      source: 'network_fresh',
      stale: false,
      degradedReason: null,
      fetchedAt: now,
      expiresAt: now + 60_000,
      cooldownUntil: 0,
      etag: null,
      upstreamStatus: 200,
      windowKey: '2026-12-16',
      data: {
        items: FIXTURE_ITEMS,
        pagination: { page: 1, limit: 50, total: FIXTURE_ITEMS.length, upstreamTotal: 500 },
      },
    } as AggregatorFetchResponse<AggregatorListData>;

    // Keyword '冬日' + 粉色 + 布艺 matches cloth-1 and cloth-2, then paginates 1 per page.
    const page1 = buildAggregatorPageView('shop', resp, {
      search: '冬日',
      shopFilters: { ...EMPTY_SHOP_FILTERS, categories: ['服饰'], colors: ['粉色'], materials: ['布艺'] },
      localOrder: 'recent',
      page: 1,
      limit: 1,
      localSearchPaginated: true,
      now,
    });
    expect(page1.baseItems.map(i => i.id)).toEqual(['cloth-1', 'cloth-2']);
    expect(page1.total).toBe(2);
    expect(page1.totalPages).toBe(2);
    expect(page1.items.map(i => i.id)).toEqual(['cloth-2']);

    // Pinyin 'dongri' + 浪漫 matches cloth-1 only.
    const pinyinFiltered = buildAggregatorPageView('shop', resp, {
      search: 'dongri',
      shopFilters: { ...EMPTY_SHOP_FILTERS, styles: ['浪漫'] },
      localOrder: 'recent',
      page: 1,
      limit: 24,
      localSearchPaginated: true,
      now,
    });
    expect(pinyinFiltered.items.map(i => i.id)).toEqual(['cloth-1']);
    expect(pinyinFiltered.total).toBe(1);
  });

  it('renders localized filter bar with dynamic rows, active chips, and scope hint', () => {
    const furnFilters: AggregatorShopFilters = {
      ...EMPTY_SHOP_FILTERS,
      categories: ['家具'],
      subcategories: ['起居'],
      colors: ['橙色'],
      materials: ['木制'],
    };
    const facets = collectAggregatorShopFacets(FIXTURE_ITEMS, furnFilters);
    const html = renderToStaticMarkup(createElement(AggregatorShopFilterBar, {
      filters: furnFilters,
      facets,
      expanded: true,
      isMobile: false,
      loading: false,
      aggregated: true,
      scannedCount: 300,
      upstreamTotal: 5000,
      matchedCount: 1,
      onToggleExpanded: vi.fn(),
      onToggleTag: vi.fn(),
      onClearGroup: vi.fn(),
      onRemoveChip: vi.fn(),
      onClearAll: vi.fn(),
    }));

    expect(html).toContain('data-testid="aggregator-shop-filter-bar"');
    expect(html).toContain('aggregator.catalogCategory.furniture');
    expect(html).toContain('data-shop-filter-row="subcategories"');
    expect(html).toContain('data-shop-filter-row="itemTypes"');
    expect(html).toContain('data-shop-filter-row="colors"');
    expect(html).toContain('data-shop-filter-row="materials"');
    // Furniture has no styles -> style row is omitted dynamically.
    expect(html).not.toContain('data-shop-filter-row="styles"');
    expect(html).toContain('data-shop-active-chip="categories:家具"');
    expect(html).toContain('data-shop-active-chip="colors:橙色"');
    expect(html).toContain('data-testid="shop-filter-clear-all"');
    expect(html).toContain('aggregator.itemFilter.scopeHint');
  });
});
