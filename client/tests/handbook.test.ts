import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import en from '@/i18n/locales/en-US';
import ja from '@/i18n/locales/ja-JP';
import ko from '@/i18n/locales/ko-KR';
import zh from '@/i18n/locales/zh-CN';
import tw from '@/i18n/locales/zh-TW';
import { CROP_CATALOG } from '@/utils/cropPlanting';
import { CUISINE_RECIPES } from '@/utils/cuisineRecipes';
import { FLOWER_FAMILIES, FLOWER_RECIPES, getFamilyColorTiers, getFamilyRecipes, getFlowerIconName } from '@/utils/flowerHybrid';
import { daysUntilBirthday, readKnownProgress } from '@/utils/handbook';
import { cookingDetails, cookingItems, cuisineByName, recipeUsesItem } from '@/utils/handbookCooking';
import { creatures, creatureSets, filterCreatures, type CreatureFilters } from '@/utils/handbookCreatures';
import { cropDetails, recipesForCrop } from '@/utils/handbookCrops';
import { flowerTargets } from '@/utils/handbookFlowers';
import { resolveHandbookIcon } from '@/utils/handbookIcons';
import { HandbookItemIcon } from '@/components/handbook/HandbookItemIcon';
import { filterNeighbors, getCompanions, neighbors } from '@/utils/handbookNeighbors';
import { filterIslets, galaxies, getIsletCreatureIds, getIsletTiers, getSimilarIslets, isletById, islets, isletsForCreature, regions, starItems, starMaps } from '@/utils/handbookStarsea';

afterEach(() => vi.unstubAllGlobals());

describe('handbook catalog integration', () => {
  it('resolves exact names, aliases and unknown icons without guessing by substring', () => {
    expect(resolveHandbookIcon('  和煦花果茶  ')?.label).toBe('和煦花果茶');
    for (const color of ['白', '紫', '嫣红', '炽橙', '奶桃', '霞粉', '绮霞', '黄']) {
      expect(resolveHandbookIcon(`${color}马齿苋`)?.label).toBe(`${color}大花马齿苋`);
    }
    expect(resolveHandbookIcon('紫紫罗兰')?.label).toBe('紫罗兰');
    for (const plant of ['银杏树', '栀子花丛', '杜鹃花丛', '龙血树', '仙人掌', '迎客松', '沙漠玫瑰丛', '鹤望兰丛', '南天竹丛']) {
      expect(resolveHandbookIcon(plant)?.label).toBe(`${plant}种子`);
    }
    expect(resolveHandbookIcon('不存在的和煦花果茶')).toBeNull();
    expect(resolveHandbookIcon('constructor')).toBeNull();
  });

  it('indexes all workbench icons from the existing wiki table', () => {
    const names = [
      ...CUISINE_RECIPES.map((recipe) => recipe.name),
      ...Object.values(cookingItems).map((item) => item.name),
      ...FLOWER_FAMILIES.flatMap(({ id }) => getFamilyColorTiers(id).map(({ color }) => getFlowerIconName(id, color))),
      ...CROP_CATALOG.flatMap((crop) => [crop.name, ...crop.fruits.map((fruit) => fruit.name)]),
      ...Object.values(cropDetails).map((crop) => crop.seedName),
      ...neighbors.map((neighbor) => neighbor.names['zh-CN']),
      ...creatures.map((creature) => creature.names['zh-CN']),
      ...Object.values(starItems).map((item) => item['zh-CN']),
    ];
    expect(names.filter((name) => !resolveHandbookIcon(name))).toEqual([]);
  });

  it('uses the canonical Wiki file hash path for every creature portrait', async () => {
    const { default: iconPaths } = await import('@/data/aggregatorWikiIcons.json');
    for (const creature of creatures) {
      const name = creature.names['zh-CN'];
      const hash = createHash('md5').update(name + '.png').digest('hex');
      expect(iconPaths[name], name).toMatch(new RegExp('^' + hash[0] + '/' + hash.slice(0, 2) + '/'));
    }
  });

  it('renders a clear image placeholder for an unmapped handbook item', () => {
    const markup = renderToStaticMarkup(
      createElement(HandbookItemIcon, { name: '未收录的手册图片' }),
    );
    expect(markup).toContain('lucide-image-off');
    expect(markup).not.toContain('<img');
  });

  it('keeps the 165 existing recipes, with 146 enriched recipes and price-sorted slots', () => {
    expect(CUISINE_RECIPES).toHaveLength(165);
    expect(CUISINE_RECIPES.filter((recipe) => cookingDetails[recipe.name])).toHaveLength(146);
    expect(Object.keys(cookingItems)).toHaveLength(395);
    const tea = cuisineByName.get('和煦花果茶')!;
    const [first, second] = cookingDetails[tea.name].slotItems;
    expect(first).toHaveLength(128);
    expect(second).toHaveLength(93);
    expect(first.map((id) => cookingItems[id].price)).toEqual(first.map((id) => cookingItems[id].price).sort((a, b) => a - b));
    expect(recipeUsesItem(tea, '30161')).toBe(true);
    expect(recipeUsesItem(tea, 'nonexistent')).toBe(false);
  });

  it('adds six petunia colors without inventing breeding formulas', () => {
    expect(FLOWER_FAMILIES).toHaveLength(14);
    expect(FLOWER_FAMILIES.flatMap(({ id }) => getFamilyColorTiers(id))).toHaveLength(93);
    expect(getFamilyColorTiers('petunia')).toEqual([
      { color: 'white', generation: 0 }, { color: 'red', generation: 0 }, { color: 'purple', generation: 0 },
      { color: 'light_purple', generation: 1 }, { color: 'morning_glory', generation: 1 }, { color: 'light_blue', generation: 1 },
    ]);
    expect(getFamilyRecipes('petunia')).toEqual([]);
    expect(FLOWER_RECIPES.every((recipe) => recipe.family !== 'petunia')).toBe(true);
  });

  it('matches direct and category-based recipe slots to crop fruits and returns real recipe IDs', () => {
    expect(CROP_CATALOG).toHaveLength(17);
    expect(CROP_CATALOG.flatMap((crop) => crop.fruits)).toHaveLength(153);
    expect(CROP_CATALOG.flatMap((crop) => crop.mutants)).toHaveLength(68);
    const wheat = recipesForCrop(30212);
    expect(wheat.map((recipe) => recipe.id)).toEqual(expect.arrayContaining([
      '乡蔬小麦面', '海鲜大铺面', '暖暖阳汤面', '沁凉水果面',
    ]));
    expect(wheat.some((recipe) => recipe.name === '汤汁番茄鱼')).toBe(false);
    expect(recipesForCrop(-1)).toEqual([]);
    expect(CROP_CATALOG.filter((crop) => recipesForCrop(crop.seedId).length === 0)).toEqual([]);
  });

  it('keeps all ten neighbors and resolves their recipes and encounters', () => {
    expect(neighbors).toHaveLength(10);
    expect(filterNeighbors('manna', 'all', new Set()).map(({ id }) => id)).toEqual(['manna']);
    expect(filterNeighbors('', 'owned', new Set(['manna', 'unknown'])).map(({ id }) => id)).toEqual(['manna']);
    for (const neighbor of neighbors) {
      expect(cuisineByName.has(neighbor.recipe.names['zh-CN'])).toBe(true);
      expect(neighbor.encounterIsletIds.every((id) => isletById.get(id)?.neighbors.includes(neighbor.id))).toBe(true);
    }
    const companions = getCompanions('ore');
    expect(companions.map(({ rank }) => rank)).toEqual([2, 2, 1, 1, 1]);
  });

  it('scopes shared home creatures and applies all creature filters together', () => {
    expect(creatures).toHaveLength(317);
    expect(creatureSets.size).toBe(27);
    const filters: CreatureFilters = {
      area: 'hexia', query: 'Fire Eel', kind: 'fish', progress: 'all', season: 'spring', time: 'night', weather: 'rain', rank: '2',
    };
    expect(filterCreatures(filters, new Set()).map((item) => item.id)).toEqual(['41009']);
    expect(filterCreatures({ ...filters, area: 'tafa' }, new Set())).toHaveLength(1);
    expect(filterCreatures({ ...filters, area: 'starsea' }, new Set())).toHaveLength(0);
    expect(filterCreatures({ ...filters, time: 'day' }, new Set())).toHaveLength(0);
    expect(filterCreatures({ ...filters, progress: 'owned' }, new Set(['41009']))).toHaveLength(1);
  });

  it('keeps the star map coordinates, specialty links and bidirectional creature matches', () => {
    expect(galaxies).toHaveLength(2);
    expect(regions).toHaveLength(3);
    expect(islets).toHaveLength(45);
    expect(Object.keys(starItems)).toHaveLength(167);
    expect(starMaps['hexia-h84'].verified).toBe(false);
    for (const region of regions) {
      const map = starMaps[region.id];
      expect(filterIslets(region.id, '')).toHaveLength(12);
      expect(Object.keys(map.points)).toEqual(expect.arrayContaining(region.isletIds));
      expect(map.gates.every((gate) => Boolean(starMaps[gate.to]))).toBe(true);
    }
    const flowerLinks = islets.flatMap((islet) => islet.specialties.flatMap(({ link }) => link?.kind === 'flower' ? [link.id] : []));
    expect(flowerLinks.filter((link) => !flowerTargets.has(link))).toEqual([]);
    const ore = isletById.get('ashen-ore')!;
    const creatureId = getIsletCreatureIds(ore)[0];
    expect(isletsForCreature(creatureId)).toContain(ore);
    expect(getSimilarIslets(ore).every(({ islet, common }) => islet.id !== ore.id && common > 0)).toBe(true);
    expect(filterIslets('hexia-h83', '灰矿屿')).toContain(ore);
    expect(getIsletTiers(ore)).toEqual([55, 35, 10]);
    expect(getIsletTiers(isletById.get('insect-chorus')!)).toEqual([]);
    expect(getIsletTiers(isletById.get('fenced-yard-luca')!)).toEqual([55, 35, 10]);
    expect(getIsletTiers(isletById.get('fjord')!)).toEqual([55, 35, 8, 2]);
  });

  it('filters malformed storage and computes birthdays using calendar days', () => {
    const getItem = vi.fn(() => '["manna", 11, "unknown", "manna", null]');
    vi.stubGlobal('localStorage', { getItem });
    expect([...readKnownProgress('key', new Set(['manna']))]).toEqual(['manna']);
    getItem.mockReturnValueOnce('{');
    expect(readKnownProgress('key', new Set(['manna'])).size).toBe(0);
    expect(daysUntilBirthday(2, 22, new Date(2026, 1, 22, 22))).toBe(0);
    expect(daysUntilBirthday(1, 1, new Date(2026, 11, 31))).toBe(1);
    expect(daysUntilBirthday(2, 29, new Date(2027, 11, 31))).toBe(60);
  });

  it('keeps all five handbook locale leaf keys and interpolation variables in sync', () => {
    function signature(value: object, prefix = ''): Record<string, string[]> {
      return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
        const path = prefix + key;
        if (typeof entry === 'string') return [[path, (entry.match(/\{\{\s*\w+\s*\}\}/g) ?? [])
          .map((token) => token.slice(2, -2).trim()).sort()]];
        return Object.entries(signature(entry, path + '.'));
      }));
    }

    for (const locale of [en, ja, ko, tw]) {
      expect(signature(locale.handbook)).toEqual(signature(zh.handbook));
    }
  });
});

describe('MaaPetit-exclusive recipe reverse lookup', () => {
  const exclusive = CUISINE_RECIPES.filter((recipe) => !cookingDetails[recipe.name]);

  it.each([
    ['30215', ['新春饺子', '姜饼曲奇', '琉璃水果派']], // Wheat
    ['30161', ['羊羊得意糕']], // Apple, quality 0
    ['120110', ['羊羊得意糕']], // Strawberry, quality 1
    ['120112', ['羊羊得意糕', '潮汐优格', '琉璃水果派']], // Strawberry, quality 2
    ['120113', ['羊羊得意糕', '潮汐优格', '琉璃水果派']], // Strawberry, quality 3
    ['120027', ['新春汤圆', '羊羊得意糕', '年有余庆羹', '新春饺子']], // Rice
    ['120096', ['新春饺子']], // Corn also counts as grain in the cooking catalog
    ['41002', ['年有余庆羹', '新春饺子']], // Grass carp
    ['41270', ['年有余庆羹', '新春饺子']], // Salmon
    ['43029', ['潮汐优格']], // Pearl oyster
    ['43075', ['潮汐优格']], // Coconut snail
    ['2000051', ['姜饼曲奇']], // Egg
    ['2000052', ['姜饼曲奇', '琉璃水果派']], // Milk
    ['43011', []], // Shrimp
    ['43041', []], // Crab
    ['43014', []], // Sea urchin
    ['30220', []], // Tomato
    ['56216', []], // Gold-quality flower
    ['42015', []], // Listed in starsea, but not a cooking item
    ['999999999', []],
  ] as const)('matches only the expected exclusive recipes for item %s', (itemId, expected) => {
    expect(exclusive).toHaveLength(19);
    expect(exclusive.filter((recipe) => recipeUsesItem(recipe, itemId)).map((recipe) => recipe.name)).toEqual(expected);
  });

  it('leaves recipes without slots unmatched for every ingredient', () => {
    const noSlots = exclusive.filter((recipe) => recipe.ingredients.length === 0);
    expect(noSlots.filter((recipe) => recipe.category === 'miracle')).toHaveLength(8);
    expect(noSlots.filter((recipe) => recipe.category === 'mysterious')).toHaveLength(4);
    for (const recipe of noSlots) {
      expect(Object.keys(cookingItems).filter((id) => recipeUsesItem(recipe, id)), recipe.name).toEqual([]);
    }
  });

  it('uses only the exact slot lists for all 146 enriched recipes', () => {
    const enriched = CUISINE_RECIPES.filter((recipe) => cookingDetails[recipe.name]);
    expect(enriched).toHaveLength(146);
    for (const recipe of enriched) {
      const listed = [...new Set(cookingDetails[recipe.name].slotItems.flat())].sort();
      expect(Object.keys(cookingItems).filter((id) => recipeUsesItem(recipe, id)).sort(), recipe.name).toEqual(listed);
      expect(recipeUsesItem(recipe, '999999999'), recipe.name).toBe(false);
    }
  });
});

describe('starsea source references', () => {
  it.each(['贝壳', '貝殼', 'Seashell'])('finds both islets by their unresolved shore item name %s', (query) => {
    expect(filterIslets('encounter', query).map(({ id }) => id)).toContain('duskshore');
    expect(filterIslets('taffeh-t31', query).map(({ id }) => id)).toContain('bluehole-cliffs');
  });
});
