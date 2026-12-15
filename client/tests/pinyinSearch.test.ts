import { describe, expect, it } from 'vitest';
import { pinyin } from 'pinyin-pro';
import { CROP_CATALOG } from '@/utils/cropPlanting';
import { CUISINE_RECIPES, filterRecipes } from '@/utils/cuisineRecipes';
import { FLOWER_FAMILIES, getFamilyColorTiers, getFlowerIconName } from '@/utils/flowerHybrid';
import { matchesHandbookQuery } from '@/utils/handbook';
import { creatures, filterCreatures, type CreatureFilters } from '@/utils/handbookCreatures';
import { filterNeighbors, neighbors } from '@/utils/handbookNeighbors';
import { filterIslets, islets, starItems } from '@/utils/handbookStarsea';
import { MATERIAL_PRICES, searchMaterials } from '@/utils/materialPrices';
import { isPinyinSearchQuery, matchesPinyinQuery, matchesPinyinText } from '@/utils/pinyinSearch';
import { filterClientItems } from '@/components/aggregator/aggregatorUtils';

describe('pinyinSearch core matching', () => {
  it('uses local pinyin filtering for shop initials and keeps IDs on server search', () => {
    expect(isPinyinSearchQuery('xm')).toBe(true);
    expect(isPinyinSearchQuery('时yt')).toBe(true);
    expect(isPinyinSearchQuery('x')).toBe(false);
    expect(isPinyinSearchQuery('AB12CD34')).toBe(false);
    expect(isPinyinSearchQuery('ab12cd34')).toBe(false);
    expect(isPinyinSearchQuery('ABCDEFGH')).toBe(false);
    expect(isPinyinSearchQuery('huanggua')).toBe(true);
    expect(isPinyinSearchQuery('fenyueji')).toBe(true);
    expect(isPinyinSearchQuery('baiyueji')).toBe(true);
    expect(isPinyinSearchQuery('xiangcai')).toBe(true);
    expect(isPinyinSearchQuery('lü')).toBe(true);
    expect(isPinyinSearchQuery('lv')).toBe(true);
    expect(isPinyinSearchQuery('ü')).toBe(false);
    expect(isPinyinSearchQuery('小麦')).toBe(false);
    expect(matchesPinyinText('绿向日葵', 'lü')).toBe(true);
    expect(filterClientItems('shop', [
      { id: 1, item_name: '小麦', author_name: '云果' },
      { id: 2, item_name: '水稻', author_name: '阿莱' },
    ] as never, { search: 'xm' }).map((item) => item.id)).toEqual([1]);
    expect(filterClientItems('shop', [
      { id: 3, item_name: '水稻', description: '可去小麦田采集' },
      { id: 4, item_name: '水稻', description: '可去池塘采集' },
    ] as never, { search: 'xiaomaitian' }).map((item) => item.id)).toEqual([3]);
    expect(filterClientItems('consignment', [
      { id: 5, item_name: '时鱼汤' },
      { id: 6, item_name: '水稻' },
    ] as never, { search: 'syt' }).map((item) => item.id)).toEqual([5]);
    expect(filterClientItems('wanted', [
      { id: 7, item_name: '黑绒月季' },
      { id: 8, item_name: '小麦' },
    ] as never, { search: 'hryj' }).map((item) => item.id)).toEqual([7]);
  });

  it('supports initials, full pinyin, partial syllable prefix, spaced pinyin, and mixed Chinese+pinyin', () => {
    expect(matchesPinyinText('时鱼汤', 'syt')).toBe(true);
    expect(matchesPinyinText('时鱼汤', 'SYT')).toBe(true);
    expect(matchesPinyinText('时鱼汤', 'yt')).toBe(true);
    expect(matchesPinyinText('时鱼汤', 'shiyutang')).toBe(true);
    expect(matchesPinyinText('时鱼汤', 'shiyut')).toBe(true);
    expect(matchesPinyinText('时鱼汤', 'shi yu')).toBe(true);
    expect(matchesPinyinText('时鱼汤', '时yt')).toBe(true);
    expect(matchesPinyinText('黑绒月季', 'hryj')).toBe(true);
    expect(matchesPinyinText('黑绒月季', 'yj')).toBe(true);
    expect(matchesPinyinText('黑绒月季', 'heirong')).toBe(true);
    expect(matchesPinyinText('大花马齿苋', 'dhmcx')).toBe(true);
    expect(matchesPinyinText('大花马齿苋', 'mcx')).toBe(true);
  });

  it('supports ü via v or u, polyphones, traditional Chinese, and rare fish Hanzi', () => {
    expect(matchesPinyinText('绿向日葵', 'lxrk')).toBe(true);
    expect(matchesPinyinText('绿向日葵', 'lvxrk')).toBe(true);
    expect(matchesPinyinText('绿向日葵', 'luxrk')).toBe(true);

    // 多音字
    expect(matchesPinyinText('朝颜矮牵牛', 'zyaqn')).toBe(true);
    expect(matchesPinyinText('朝颜矮牵牛', 'cyaqn')).toBe(true);
    expect(matchesPinyinText('長吻魚', 'cwy')).toBe(true);
    expect(matchesPinyinText('長吻魚', 'zwy')).toBe(true);

    // 繁体与生僻鱼类汉字（鿕 / 䰾）
    expect(matchesPinyinText('貝殼', 'bk')).toBe(true);
    expect(matchesPinyinText('貝殼', 'beike')).toBe(true);
    expect(matchesPinyinText('玫瑰鿕', 'mgd')).toBe(true);
    expect(matchesPinyinText('玫瑰鿕', 'meiguidan')).toBe(true);
    expect(matchesPinyinText('倒刺䰾', 'dcb')).toBe(true);
    expect(matchesPinyinText('倒刺䰾', 'daociba')).toBe(true);
  });

  it('requires contiguous word-boundary matches to avoid noisy mid-word false positives', () => {
    expect(matchesPinyinText('友邻秘方、生日赠礼或活动解锁的专属食谱', 'ylsp')).toBe(false);
    expect(matchesPinyinText('友邻秘方、生日赠礼或活动解锁的专属食谱', 'ylmf')).toBe(true);
    // 防止首字母从词中间起算误命中（如 yg 不应匹配「钓[鱼高]手」，但仍可匹配「通过云果获得食谱」）
    expect(matchesPinyinText('钓鱼高手', 'yg')).toBe(false);
    expect(matchesPinyinText('钓鱼高手', 'dy')).toBe(true);
    expect(matchesPinyinText('钓鱼高手', 'dygs')).toBe(true);
    expect(matchesPinyinText('通过云果获得食谱', 'yg')).toBe(true);
    expect(matchesPinyinText('Fire Eel', 'fire')).toBe(true);
    expect(matchesPinyinText('Fire Eel', 'syt')).toBe(false);
    expect(matchesPinyinText(undefined, 'syt')).toBe(false);
    expect(matchesPinyinText('时鱼汤', '')).toBe(true);
    expect(matchesPinyinQuery('', undefined)).toBe(false);
    expect(matchesPinyinQuery('', '时鱼汤')).toBe(true);
  });

  it('covers 100% of CJK characters across all handbook catalogs with valid pinyin', () => {
    const texts = [
      ...creatures.flatMap((c) => [c.names['zh-CN'], c.names['zh-TW']]),
      ...CUISINE_RECIPES.map((r) => r.name),
      ...FLOWER_FAMILIES.flatMap(({ id }) => getFamilyColorTiers(id).map(({ color }) => getFlowerIconName(id, color))),
      ...CROP_CATALOG.flatMap((c) => [c.name, ...c.fruits.map((f) => f.name)]),
      ...neighbors.flatMap((n) => [n.names['zh-CN'], n.names['zh-TW'], n.nickname, ...n.hobbies]),
      ...islets.flatMap((i) => [i.names['zh-CN'], i.names['zh-TW']]),
      ...Object.values(starItems).flatMap((item) => [item['zh-CN'], item['zh-TW']]),
      ...MATERIAL_PRICES.map((m) => m.name),
    ];

    const missing: string[] = [];
    const seen = new Set<string>();
    for (const text of texts) {
      for (const ch of text) {
        if (!/[\u3400-\u9fff]/.test(ch) || seen.has(ch)) continue;
        seen.add(ch);
        const py = pinyin(ch, { toneType: 'none', v: true });
        if (!/^[a-z]+$/.test(py)) missing.push(ch);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('pinyin search integration across handbooks and query surfaces', () => {
  it('filters creatures by initials, full pinyin, and rare Hanzi initials', () => {
    const base: CreatureFilters = {
      area: 'all',
      query: 'hwcq',
      kind: 'fish',
      progress: 'all',
      season: 'any',
      time: 'any',
      weather: 'any',
      rank: 'any',
    };
    expect(filterCreatures(base, new Set()).map((c) => c.id)).toContain('41009'); // 红纹刺鳅
    expect(filterCreatures({ ...base, query: 'hongwenciqiu' }, new Set()).map((c) => c.id)).toContain('41009');
    expect(filterCreatures({ ...base, query: 'mgd' }, new Set()).map((c) => c.id)).toContain('41010'); // 玫瑰鿕
    expect(filterCreatures({ ...base, query: 'dcb' }, new Set()).map((c) => c.id)).toContain('41022'); // 倒刺䰾 (zh-TW)
  });

  it('filters recipes by dish name, buff, ingredient, and neighbor source initials', () => {
    expect(filterRecipes({ query: 'syt' }).map((r) => r.name)).toContain('时鱼汤');
    expect(filterRecipes({ query: 'hxhgc' }).map((r) => r.name)).toContain('和煦花果茶');
    expect(filterRecipes({ query: 'dyzl' }).length).toBeGreaterThan(0); // 钓鱼之力
    expect(filterRecipes({ query: 'yg' }).length).toBeGreaterThan(0); // 云果
  });

  it('filters neighbors, starsea islets, flowers, crops, materials, and aggregator items by pinyin initials', () => {
    expect(filterNeighbors('yg', 'all', new Set()).map((n) => n.id)).toEqual(['yunguo']); // 仅云果，不误匹配萨飞里的「钓鱼高手」
    expect(filterNeighbors('qk', 'all', new Set()).length).toBeGreaterThan(0); // 敲矿
    expect(filterNeighbors('dy', 'all', new Set()).length).toBeGreaterThan(0); // 钓鱼
    expect(filterIslets('hexia-h83', 'hky').map((i) => i.id)).toContain('ashen-ore'); // 灰矿屿
    expect(filterIslets('encounter', 'bk').map((i) => i.id)).toContain('duskshore'); // 贝壳
    expect(matchesHandbookQuery('hryj', '黑绒月季')).toBe(true);
    expect(matchesHandbookQuery('xm', '小麦')).toBe(true);
    expect(searchMaterials('三色jl').map((m) => m.name)).toContain('三色锦鲤');

    const aggItems = [
      { id: 1, title: '今日高价番茄', crops_data: '番茄:280', author_name: '云果' },
      { id: 2, title: '普通玉米', crops_data: '玉米:120', author_name: '阿莱' },
    ];
    const matchedAgg = filterClientItems('vegetable_price', aggItems as never, { search: 'fq' });
    expect(matchedAgg).toHaveLength(1);
    expect(matchedAgg[0].id).toBe(1);
  });
});
