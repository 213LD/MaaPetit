import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { CookingWorkbenchModal } from '@/components/CookingWorkbenchModal';
import { getRecipeSourceShortTag, getZeroSlotHint } from '@/components/CookingCatalogCards';
import { CUISINE_RECIPES, getBuffFamilyLabel, getQualityLabel } from '@/utils/cuisineRecipes';
import zhTW from '@/i18n/locales/zh-TW';

const fixture = vi.hoisted(() => ({ layout: 'grid' as 'grid' | 'list' }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (initial === 'grid') return [fixture.layout, vi.fn()];
      return actual.useState(initial as never);
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, defaultOrParams?: string | Record<string, unknown>) => {
      if (typeof defaultOrParams === 'string') return defaultOrParams;
      if (defaultOrParams && typeof defaultOrParams === 'object') {
        const parts = Object.entries(defaultOrParams).map(([k, v]) => `${k}=${String(v)}`);
        return parts.length > 0 ? `${key}(${parts.join(',')})` : key;
      }
      return key;
    },
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('@/components/handbook/HandbookItemIcon', () => ({
  HandbookItemIcon: ({ name, size }: { name: string; size?: number }) =>
    createElement('span', { 'data-icon': name, 'data-size': size }),
}));

describe('CookingWorkbenchModal Artideck UI sizing & specs', () => {
  it('aligns quality, no-buff, and zh-TW terminology with Artideck spec', () => {
    expect(getQualityLabel('normal')).toBe('蓝色');
    expect(getQualityLabel('purple')).toBe('紫色');
    expect(getQualityLabel('gold')).toBe('金色');
    expect(getBuffFamilyLabel('none')).toBe('纯回体');

    expect(zhTW.cookingWorkbench.staminaShort).toBe('力氣');
    expect(zhTW.cookingWorkbench.staminaPerCoinUnit).toBe('力氣／碎錢');
    expect(zhTW.cookingWorkbench.listColStamina).toBe('回復力氣');
    expect(zhTW.cookingWorkbench.listColCostEff).toBe('材料價 / CP值');
  });

  it('covers 150/165 recipes with source short tags (including zh-TW NPC fallback) and formats 0-slot hints', () => {
    const mockT = ((key: string, params?: Record<string, unknown>) => {
      if (key === 'cookingWorkbench.sourceQuest') return '任务获得';
      if (key === 'cookingWorkbench.sourceStarGiftDay') return '星礼节';
      if (key === 'cookingWorkbench.sourceBirthday') return `${params?.name}生日`;
      if (key === 'cookingWorkbench.miracleEmptyHint') return `制作任意${params?.tag}概率触发`;
      if (key === 'cookingWorkbench.mysteriousEmptyHint') return '异常搭配概率产出';
      return key;
    }) as unknown as TFunction;

    const covered = CUISINE_RECIPES.filter((r) => getRecipeSourceShortTag(r, 'zh-CN', mockT) !== null);
    expect(covered).toHaveLength(150);

    const byName = new Map(CUISINE_RECIPES.map((r) => [r.name, r]));
    expect(getRecipeSourceShortTag(byName.get('梦幻水果烤虾拼盘')!, 'zh-CN', mockT)).toBe('Lv.8');
    expect(getRecipeSourceShortTag(byName.get('潮汐优格')!, 'zh-CN', mockT)).toBe('纳蕾娜');
    expect(getRecipeSourceShortTag(byName.get('潮汐优格')!, 'zh-TW', mockT)).toBe('納蕾娜');
    expect(getRecipeSourceShortTag(byName.get('潮汐优格')!, 'en-US', mockT)).toBe('Nerina');
    expect(getRecipeSourceShortTag(byName.get('奇迹盛宴大烤串')!, 'zh-CN', mockT)).toBe('Lv.4+');
    expect(getRecipeSourceShortTag(byName.get('原香醇麦蛋糕')!, 'zh-CN', mockT)).toBe('莫白生日');
    expect(getRecipeSourceShortTag(byName.get('阳光菠菠蛋糕')!, 'zh-TW', mockT)).toBe('格連生日');
    expect(getRecipeSourceShortTag(byName.get('甜饼果茶')!, 'zh-CN', mockT)).toBe('任务获得');
    expect(getRecipeSourceShortTag(byName.get('姜饼曲奇')!, 'zh-CN', mockT)).toBe('星礼节');
    expect(getRecipeSourceShortTag(byName.get('家常什锦砂锅')!, 'zh-CN', mockT)).toBeNull();
    expect(getRecipeSourceShortTag(byName.get('神秘的菜')!, 'zh-CN', mockT)).toBeNull();

    expect(getZeroSlotHint(byName.get('奇迹盛宴大烤串')!, mockT)).toBe('制作任意烧烤概率触发');
    expect(getZeroSlotHint(byName.get('神秘的菜')!, mockT)).toBe('异常搭配概率产出');
  });

  it('renders Artideck minmax(285px,1fr) grid with 72x72 quality thumbs, 26x26 corner checks, and clickable static chips', () => {
    fixture.layout = 'grid';
    const html = renderToStaticMarkup(
      createElement(CookingWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-cooking-grid="true"');
    expect(html).toContain('grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2');
    expect(html).toContain('w-[72px] h-[72px] rounded-[10px] p-1');
    expect(html).toContain('mp-cook-thumb-gold');
    expect(html).toContain('mp-cook-thumb-purple');
    expect(html).toContain('mp-cook-thumb-normal');
    expect(html).toContain('data-size="64"');
    expect(html).toContain('mp-cook-check off absolute -top-[7px] -right-[7px] z-10');
    expect(html).toContain('px-[clamp(14px,5cqi,18px)]');
    expect(html).toContain('cookingWorkbench.costFollowsBase');
    expect(html).toContain('cookingWorkbench.applianceAnyCard');
    expect(html).toContain('cookingWorkbench.miracleEmptyHint(tag=烧烤)');
    expect(html).toContain('cookingWorkbench.mysteriousEmptyHint');
    expect(html).not.toContain('cookingWorkbench.buffGuaranteed');
    // Normal ingredient chips do not block the card-wide click overlay
    expect(html).toContain('<span class="mp-cook-ing-chip">');
    // Rare purple/gold chips retain tooltip + pointer affordance
    expect(html).toContain('mp-cook-ing-chip relative z-10 cursor-pointer is-gold');
    expect(html).toContain('mp-cook-ing-chip relative z-10 cursor-pointer is-purple');
  });

  it('renders single-DOM container-query list rows with L1 7-col headers and zero duplicated card nodes', () => {
    fixture.layout = 'list';
    const html = renderToStaticMarkup(
      createElement(CookingWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-cooking-list-stage="true"');
    expect(html).toContain('mp-cook-list-stage');
    expect(html).toContain('cookingWorkbench.listColDish');
    expect(html).toContain('cookingWorkbench.appliance');
    expect(html).toContain('cookingWorkbench.listColIngredients');
    expect(html).toContain('cookingWorkbench.buff');
    expect(html).toContain('cookingWorkbench.listColStamina');
    expect(html).toContain('cookingWorkbench.listColCostEff');
    expect(html).toContain('cookingWorkbench.listColOwned');
    // Exactly 1 single-DOM row and 1 icon per recipe (no 3x L1/L2/Mobile DOM duplication)
    const rowMatches = html.match(/data-cooking-list-row="/g) ?? [];
    const econMatches = html.match(/data-cooking-row-econ="/g) ?? [];
    expect(rowMatches).toHaveLength(CUISINE_RECIPES.length);
    expect(econMatches).toHaveLength(CUISINE_RECIPES.length);
    expect(html).toContain('cookingWorkbench.costFollowsBase');
  });
});
