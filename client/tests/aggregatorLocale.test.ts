import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import enUS from '@/i18n/locales/en-US';
import viVN from '@/i18n/locales/vi-VN';
import { catalogAttributeLabel, catalogTagLabel, expandLocalizedMarketSearch, marketItemName } from '@/components/aggregator/aggregatorLocale';
import { DEFAULT_VEGETABLE_CROPS, FEATURED_FLOWER_TYPES, getChannelSiteUrl, isGametaSource } from '@/components/aggregator/aggregatorUtils';

const translator = (dict: Record<string, unknown>) => ((key: string) =>
  key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], dict) ?? key) as unknown as TFunction;

describe('community market localisation', () => {
  it('shows official Vietnamese names for market items only in the Vietnamese UI', () => {
    expect(marketItemName('行人信号灯', 'vi-VN')).toBe('Đèn Cho Người Đi Bộ');
    expect(marketItemName('灰色西装外套', 'vi-VN')).toBe('Áo Khoác Vest Xám');
    expect(marketItemName(' 碎木 ', 'vi-VN')).toBe('Mảnh Gỗ Vỡ');
    expect(marketItemName('行人信号灯', 'zh-CN')).toBe('行人信号灯');
    expect(marketItemName('行人信号灯', 'en-US')).toBe('行人信号灯');
  });

  it('keeps user-typed names without an official match unchanged', () => {
    expect(marketItemName('求互赞 好友', 'vi-VN')).toBe('求互赞 好友');
  });

  it('replaces official names inside free text, longest match first', () => {
    expect(marketItemName('热木*10', 'vi-VN')).toBe('Gỗ Lửa*10');
    expect(marketItemName('丰硕卷心菜一个', 'vi-VN')).toBe('Bắp Cải Tươi Tốt 一个');
    expect(marketItemName('灰色西装外套2件', 'vi-VN')).toBe('Áo Khoác Vest Xám2件');
    expect(marketItemName('热木*10', 'zh-CN')).toBe('热木*10');
  });

  it('covers every crop and featured flower option', () => {
    for (const name of [...DEFAULT_VEGETABLE_CROPS, ...FEATURED_FLOWER_TYPES]) {
      expect(marketItemName(name, 'vi-VN'), name).not.toMatch(/[一-鿿]/);
    }
  });

  it('translates catalog categories and qualities, passing unknown tags through', () => {
    const vi = translator(viVN), en = translator(enUS);
    expect(catalogTagLabel('家具', vi)).toBe('Nội thất');
    expect(catalogTagLabel('蓝色', vi)).toBe('Xanh lam');
    expect(catalogTagLabel('服饰', en)).toBe('Clothing');
    expect(catalogTagLabel('未知分类', en)).toBe('未知分类');
  });

  it('expands Vietnamese market queries into canonical Chinese names bounded to 64 chars', () => {
    const expanded = expandLocalizedMarketSearch('ca chua', 'vi-VN');
    expect(expanded.split('|')).toContain('番茄');
    expect(Array.from(expanded).length).toBeLessThanOrEqual(64);
    expect(expandLocalizedMarketSearch('ca chua', 'en-US')).toBe('ca chua');
    // Aliases such as 雏菊 (daisy family) must also expand via the cached index.
    expect(expandLocalizedMarketSearch('Cúc', 'vi-VN').split('|')).toContain('雏菊');
  });

  it('routes publish/site links to xbgd for CN and gameta.gg for external regions', () => {
    expect(isGametaSource('cn')).toBe(false);
    expect(isGametaSource('gameta_asia')).toBe(true);
    expect(getChannelSiteUrl('vegetable_price', 'cn', 'vi-VN')).toBe('https://xbgd.sanha2333.cn/trade/vegetable-price');
    expect(getChannelSiteUrl('vegetable_price', 'gameta_asia', 'vi-VN')).toBe('https://gameta.gg/petit-planet/vi/greenmarket/');
    expect(getChannelSiteUrl('shop', 'gameta_us', 'en-US')).toBe('https://gameta.gg/petit-planet/greenmarket/');
    expect(getChannelSiteUrl('shop', 'gameta_cht', 'zh-CN')).toBe('https://gameta.gg/petit-planet/zh-hans/greenmarket/');
    expect(getChannelSiteUrl('shop', 'gameta_cht', 'zh-TW')).toBe('https://gameta.gg/petit-planet/zh-hant/greenmarket/');
    expect(getChannelSiteUrl('shop', 'gameta_asia', 'ja-JP')).toBe('https://gameta.gg/petit-planet/ja/greenmarket/');
    expect(getChannelSiteUrl('shop', 'gameta_asia', 'ko-KR')).toBe('https://gameta.gg/petit-planet/ko/greenmarket/');
  });

  it('translates shop filter subcategories, colors, materials, and styles while passing unknown values through', () => {
    const vi = translator(viVN), en = translator(enUS);
    expect(catalogAttributeLabel('categories', '服饰', en)).toBe('Clothing');
    expect(catalogAttributeLabel('subcategories', '户外布设', en)).toBe('Outdoor');
    expect(catalogAttributeLabel('subcategories', '饰品', vi)).toBe('Phụ kiện');
    expect(catalogAttributeLabel('colors', '粉色', en)).toBe('Pink');
    expect(catalogAttributeLabel('materials', '木制', en)).toBe('Wood');
    expect(catalogAttributeLabel('styles', '浪漫', en)).toBe('Romantic');
    expect(catalogAttributeLabel('itemTypes', '头饰', en)).toBe('头饰');
    expect(catalogAttributeLabel('styles', '未知风格', vi)).toBe('未知风格');
  });
});
