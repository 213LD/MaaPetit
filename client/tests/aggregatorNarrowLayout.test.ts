import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AggregatorPage from '../src/components/AggregatorPage';
import { aggregatorWindowKey } from '../src/services/aggregatorService';
import type { AggregatorChannel, AggregatorItem } from '../src/types/aggregator';

const fixture = vi.hoisted(() => ({
  channel: 'shop' as AggregatorChannel,
  activePanel: 'channel' as 'channel' | 'favorites' | 'subscriptions',
  view: 'card' as 'card' | 'list',
  isMobile: true,
  isBelowLg: true,
  response: null as unknown,
  owners: {} as Record<string, string>,
  offers: [] as string[],
  favorites: [] as { itemName: string; catalogCategory?: string; catalogQuality?: string; addedAt: number }[],
  now: Date.parse('2026-12-14T14:00:00+08:00'),
}));

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (initial === 'shop') return [fixture.channel, vi.fn()];
      if (initial === 'channel') return [fixture.activePanel, vi.fn()];
      return actual.useState(initial as never);
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));

vi.mock('../src/hooks/useIsMobile', () => ({
  useIsMobile: () => fixture.isMobile,
  useMediaQuery: () => fixture.isBelowLg,
}));

vi.mock('../src/components/aggregator/useAggregatorFeed', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/components/aggregator/useAggregatorFeed')>();
  return {
    ...actual,
    useAggregatorFeed: () => ({
      response: fixture.response,
      loading: false,
      error: '',
      reset: false,
      now: fixture.now,
      status: null,
      crops: ['番茄', '辣椒', '小麦'],
      load: vi.fn(),
      updateItem: vi.fn(),
      resetPending: false,
    }),
  };
});

vi.mock('../src/services/aggregatorService', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/aggregatorService')>();
  return {
    ...actual,
    getAggregatorOwnerTokens: () => fixture.owners,
  };
});

vi.mock('../src/components/aggregator/aggregatorUtils', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/components/aggregator/aggregatorUtils')>();
  return {
    ...actual,
    loadSavedViewMode: () => fixture.view,
    getMyWantedOfferIds: () => fixture.offers,
  };
});

vi.mock('../src/components/aggregator/aggregatorFavorites', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/components/aggregator/aggregatorFavorites')>();
  return {
    ...actual,
    loadAggregatorFavorites: () => fixture.favorites,
  };
});

function makeResponse(endpoint: string, items: AggregatorItem[]) {
  return {
    endpoint,
    windowKey: aggregatorWindowKey(endpoint as 'shop_items', fixture.now),
    cooldownUntil: 0,
    source: 'network_fresh',
    stale: false,
    data: { items, pagination: { total: items.length } },
  };
}

beforeEach(() => {
  fixture.channel = 'shop';
  fixture.activePanel = 'channel';
  fixture.view = 'card';
  fixture.isMobile = true;
  fixture.isBelowLg = true;
  fixture.response = null;
  fixture.owners = {};
  fixture.offers = [];
  fixture.favorites = [];
});

describe('Issue #535 narrow-screen aggregator card density and hierarchy', () => {
  it('uses container-query grid breakpoints, compact shop favorite/owner buttons, and hides empty mobile placeholders', () => {
    fixture.channel = 'shop';
    fixture.owners = { 'shop-1': 'tok-shop-1' };
    fixture.response = makeResponse('shop_items', [
      {
        id: 'shop-1',
        item_name: '复古绿色风衣（长款双排扣配金色徽章限定典藏版）',
        item_count: 2,
        price: 1280,
        catalog_category: '服饰',
        catalog_quality: '稀有',
        notes: '岛上一直开着，来之前可以点个赞，商店在广场右边第二排。',
        author_name: '星谷旅人超长昵称测试截断效果',
        star_code: 'AB12CD34',
        author_uid: '123456789',
        likes: 12,
        created_at: '2026-12-14T13:55:00+08:00',
      },
      {
        id: 'shop-empty-icon',
        item_name: '纯文字自定义未收录杂项测试商品',
        item_count: 1,
        price: 300,
        star_code: 'ZX98CV76',
        created_at: '2026-12-14T13:50:00+08:00',
      },
    ]);

    const html = renderToStaticMarkup(createElement(AggregatorPage));

    // Container query on #aggregator-panel and Artideck auto-fill grid keep 1-5 responsive columns cleanly sized
    expect(html).toContain('@container');
    expect(html).toContain('grid-cols-[repeat(auto-fill,minmax(min(285px,100%),1fr))] gap-4');
    // Card horizontal padding resolves 5cqi against the card @container rather than self-querying #aggregator-panel
    expect(html).toContain('<article data-aggregator-card="shop" class="mp-card @container !rounded-[10px] flex flex-col min-w-0 hover:border-border-strong transition-colors"><div class="flex-1 min-w-0 py-3.5 px-[clamp(14px,5cqi,18px)] flex flex-col gap-3">');

    // Card visuals match Artideck 72×72 card thumb spec (inner 64×64)
    expect(html).toContain('w-[72px] h-[72px] rounded-[10px] p-1');
    // Empty visual placeholder is hidden below sm so narrow cards reclaim horizontal space
    expect(html).toContain('data-item-visual-empty="true"');
    expect(html).toContain('hidden sm:flex shrink-0 w-[72px] h-[72px] rounded-[10px]');

    // Card structure keeps price badge prominent, author+time aligned, and shop like+favorite+close using compact buttons
    expect(html).toContain('data-aggregator-card="shop"');
    expect(html).toContain('aggregator.price');
    expect(html).toContain('1280');
    expect(html).toContain('aggregator.addFavorite');
    expect(html).toContain('aggregator.closePost');
    expect(html).toContain('!px-2 sm:!px-2.5 !py-1 !min-h-8 text-xs whitespace-nowrap');
    expect(html).toContain('line-clamp-2 lg:line-clamp-3');
    expect(html).toContain('<time');
  });

  it('applies container-query grid and compact actions to the PR #561 favorites tab', () => {
    fixture.activePanel = 'favorites';
    fixture.favorites = [
      { itemName: '复古绿色风衣', catalogCategory: '服饰', catalogQuality: '稀有', addedAt: fixture.now },
      { itemName: '纯文字自定义未收录收藏项', addedAt: fixture.now },
    ];

    const html = renderToStaticMarkup(createElement(AggregatorPage));
    expect(html).toContain('data-aggregator-favorite-card="true"');
    expect(html).toContain('grid-cols-[repeat(auto-fill,minmax(min(285px,100%),1fr))] gap-4');
    expect(html).not.toContain('grid-cols-1 md:grid-cols-2 xl:grid-cols-3');
    expect(html).toContain('aggregator.searchFavorite');
    expect(html).toContain('aggregator.removeFavorite');
    expect(html).toContain('!px-2 sm:!px-2.5 !py-1 !min-h-8 text-xs whitespace-nowrap');
  });

  it('keeps multi-button consignment and wanted cards wrapped cleanly with header status badges', () => {
    fixture.channel = 'consignment';
    fixture.owners = { 'cons-own': 'tok-1' };
    fixture.response = makeResponse('consignment_items', [
      {
        id: 'cons-own',
        item_name: '草莓奶油蛋糕礼盒豪华限定款',
        item_count: 5,
        price: 980,
        status: 'active',
        star_code: 'CD56EF78',
        author_uid: '987654321',
        likes: 4,
        created_at: '2026-12-14T13:45:00+08:00',
      },
      {
        id: 'cons-closed',
        item_name: '原木桌椅套装',
        item_count: 1,
        price: 260,
        status: 'sold_out',
        star_code: 'GH90IJ12',
        created_at: '2026-12-14T13:40:00+08:00',
      },
    ]);

    const consHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(consHtml).toContain('data-aggregator-card="consignment"');
    expect(consHtml).toContain('aggregator.mine');
    expect(consHtml).toContain('aggregator.soldOut');
    expect(consHtml).toContain('common.delete');
    expect(consHtml).toContain('aggregator.hide');
    // Closed card surfaces status pill in header cleanly without duplicating completed text inline
    expect(consHtml.match(/aggregator\.completed/g)).toHaveLength(1);

    fixture.channel = 'wanted';
    fixture.owners = { 'want-own': 'tok-2' };
    fixture.offers = ['want-offered'];
    fixture.response = makeResponse('wanted_items', [
      {
        id: 'want-own',
        item_name: '急求石英、碎木与优质小麦种子',
        item_count: 10,
        price: 450,
        offer_count: 3,
        star_code: 'MN34OP56',
        created_at: '2026-12-14T13:30:00+08:00',
      },
      {
        id: 'want-offered',
        item_name: '求购番茄和辣椒若干',
        item_count: 6,
        star_code: 'QR78ST90',
        created_at: '2026-12-14T13:20:00+08:00',
      },
    ]);

    const wantedHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(wantedHtml).toContain('data-aggregator-card="wanted"');
    expect(wantedHtml).toContain('aggregator.viewHelpers');
    expect(wantedHtml).toContain('aggregator.offered');
    expect(wantedHtml).toContain('aggregator.withdraw');
  });

  it('omits empty footer action divider on closed featured_flower cards', () => {
    fixture.channel = 'featured_flower';
    fixture.response = makeResponse('featured_flowers', [
      {
        id: 'flower-closed',
        flower: '红帝王花',
        status: 'closed',
        author_name: '花房主理人',
        star_code: 'FL12AB34',
        created_at: '2026-12-14T13:10:00+08:00',
      },
    ]);

    const cardHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(cardHtml).toContain('data-aggregator-card="featured_flower"');
    expect(cardHtml).toContain('aggregator.completed');
    expect(cardHtml).not.toContain('pt-[9px] border-t border-border/60 min-w-0');

    fixture.view = 'list';
    const listHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(listHtml).toContain('data-aggregator-list-row="featured_flower"');
    expect(listHtml).not.toContain('pt-[9px] border-t border-border/60 min-w-0');
  });

  it('uses stacked list rows below lg (mobile & 768-1023px) and keeps desktop table at lg+', () => {
    fixture.channel = 'vegetable_price';
    fixture.response = makeResponse('vegetable_prices', [
      {
        id: 'veg-1',
        author_name: '菜市场大户',
        star_code: 'VEG12345',
        author_uid: '345678901',
        crops_data: '番茄:48',
        likes: 15,
        created_at: '2026-12-14T13:58:00+08:00',
      },
      {
        id: 'veg-2',
        author_name: '菜市场大户',
        star_code: 'VEG12345',
        author_uid: '345678901',
        crops_data: '辣椒:27',
        likes: 4,
        created_at: '2026-12-14T13:56:00+08:00',
      },
    ]);

    const cardHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(cardHtml).toContain('data-aggregator-card="vegetable_price"');
    expect(cardHtml).toContain('data-vegetable-record="veg-1"');
    expect(cardHtml).toContain('data-vegetable-record="veg-2"');
    expect(cardHtml).toContain('aggregator.reportRiskAction');

    // Mobile (<768px) list view renders stacked rows without table overflow
    fixture.view = 'list';
    fixture.isMobile = true;
    fixture.isBelowLg = true;
    const mobileListHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(mobileListHtml).toContain('data-aggregator-compact-list="true"');
    expect(mobileListHtml).not.toContain('<table');

    // Narrow desktop / tablet (768-1023px: isMobile=false, isBelowLg=true) also uses stacked rows instead of squeezing 4 table columns
    fixture.isMobile = false;
    fixture.isBelowLg = true;
    const tabletListHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(tabletListHtml).toContain('data-aggregator-compact-list="true"');
    expect(tabletListHtml).not.toContain('<table');

    // Desktop lg+ (>=1024px) preserves the full desktop table with min-w-[720px]
    fixture.isMobile = false;
    fixture.isBelowLg = false;
    const desktopListHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(desktopListHtml).toContain('<table');
    expect(desktopListHtml).toContain('min-w-[720px]');
  });

  it('keeps mobile search bar full-width on row 1 and aligns 768px wrapped toolbar to top', () => {
    fixture.channel = 'shop';
    fixture.response = makeResponse('shop_items', [{ id: 's1', item_name: '小麦', price: 100 }]);

    fixture.isMobile = true;
    fixture.isBelowLg = true;
    const mobileHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(mobileHtml).not.toContain('w-[122px] shrink-0');
    expect(mobileHtml).toContain('w-[140px] shrink-0');

    fixture.isMobile = false;
    fixture.isBelowLg = true;
    const desktopHtml = renderToStaticMarkup(createElement(AggregatorPage));
    expect(desktopHtml).toContain('flex-wrap lg:flex-nowrap items-start lg:items-center');
    // 顶部三个图标按钮统一走 mp-header-action 契约（32px 方形 + 视觉隐藏标签），
    // 不再各用 hidden lg:inline（display:none 会连读屏名称一起移除）。
    // t 在测试里直接返回 key，因此渲染产物中的标签文本就是 i18n key。
    expect(desktopHtml).toContain('mp-btn mp-btn-sm mp-header-action"');
    expect(desktopHtml).toContain('mp-header-action-label">aggregator.identityTitle');
    expect(desktopHtml).toContain('mp-header-action-label">aggregator.myPosts.title');
    expect(desktopHtml).not.toContain('hidden lg:inline">aggregator.identityTitle');
    expect(desktopHtml).not.toContain('hidden lg:inline">aggregator.myPosts.title');
  });

  it('drops the 375px shell min-width floor when rendering the aggregator page so 320px viewports stay overflow-free', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const shellSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/shell/DesktopAppShell.tsx'),
      'utf8',
    );
    expect(shellSource).toContain("currentPage === 'aggregator' ? 'min-w-0' : 'min-w-[375px] md:min-w-0'");
  });
});
