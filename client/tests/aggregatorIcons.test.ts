import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import paths from '../src/data/aggregatorWikiIcons.json';
import { buildAggregatorIconUrl, resolveAggregatorItemIcons, WIKI_ICON_BASE, WIKI_ICON_PATH } from '../src/components/aggregator/aggregatorIcons';
import { AggregatorItemVisual, getItemVisualLayout } from '../src/components/aggregator/AggregatorItemVisual';

const state = vi.hoisted(() => ({ failed: new Set<string>(), update: vi.fn() }));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useState: (initial: unknown) => initial instanceof Function ? [state.failed, state.update] : actual.useState(initial as never) };
});
const labels = (name: string) => resolveAggregatorItemIcons('shop', name).map(icon => icon.label);
describe('Wiki index provenance and path safety', () => {
  it('uses only relative CDN paths, with no BOM, binary data or forbidden metadata', () => {
    const file = readFileSync(new URL('../src/data/aggregatorWikiIcons.json', import.meta.url));
    expect(file.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    expect(Object.keys(paths).length).toBeGreaterThan(3500);
    for (const [name, path] of Object.entries(paths)) {
      expect(WIKI_ICON_PATH.test(path), name).toBe(true);
      expect(name).not.toMatch(/^(友邻故事|历程图标|插画|Bg|立绘|图标|Img|Xbgd|动作[:：])/i);
      expect(name).toMatch(/[^\x00-\x7f]/);
    }
  });
  it('selects the bare 256px pepper and requested seed instead of crop/recipe prefixed art', () => {
    expect(paths['辣椒']).toBe('3/3c/654s6pol7k2y0jbp01uf3scrxpr61z4.png');
    expect(paths['辣椒']).not.toBe('9/97/swbrv6hunqcaj91x3mejds0llc8vjde.png');
    expect(paths['塔法花树种子']).toBe('e/e7/p9un5b57a3crp8niuatl4m12wrwsj3c.png');
    expect(paths['烈火萝萝']).toBe('0/00/ra0onor7wibrdx3ui6ygeexwgj8ya5u.png');
  });
});
describe('four-stage controlled item matching', () => {
  it.each([
    ['塔法花树种子', ['塔法花树种子']], ['紫色创可贴 150', ['紫色创可贴']],
    ['复古绿色风衣￥900', ['复古绿色风衣']], ['原木3r/个', ['原木']],
    ['碎木（说明文字）', ['碎木']], ['求石英*5', ['石英']],
    ['问苗六级，黄瓜种子，草莓种子', ['黄瓜种子', '草莓种子']],
    ['烈火萝萝、酥脆茄盒、果味爆米花', ['烈火萝萝', '酥脆茄盒', '果味爆米花']],
    ['1水稻1小麦或者做好的菜品也可', ['水稻', '小麦']],
  ])('matches %s in source order without overlapping shorter names', (input, expected) => {
    expect(labels(input as string)).toEqual(expected);
  });
  it('preserves merged crop order and flower aliases/color normalization', () => {
    expect(resolveAggregatorItemIcons('vegetable_price', { crops: [{ crop: '辣椒' }, { crop: '水稻' }] }).map(i => i.label)).toEqual(['辣椒', '水稻']);
    expect(resolveAggregatorItemIcons('featured_flower', { flower: '绿色向日葵' })[0].label).toBe('绿向日葵');
    for (const [flower, name] of Object.entries({ 雏菊: '黄雏菊', 月季: '粉月季', 百合: '白百合', 帝王花: '红帝王花', 向日葵: '黄向日葵', 朱顶红: '红朱顶红' })) expect(resolveAggregatorItemIcons('featured_flower', { flower })[0].label).toBe(name);
  });
  it.each(['互刷寄售架次数', '求好友互赞', '种子', '家具', '服饰', '围栏', '连衣裙', '连体裤', '物品', 'unknown item', 'https://evil.example/a.png'])('does not infer generic/social/unknown icons for %s', input => {
    expect(labels(input)).toEqual([]);
  });
  it('returns local-first safe URLs, deduplicates repeats and isolates cached results from callers', () => {
    const first = resolveAggregatorItemIcons('wanted', '原木、原木、水稻');
    expect(first.map(i => i.label)).toEqual(['原木', '水稻']);
    expect(first.every(i => i.url === buildAggregatorIconUrl('/api', i.label, paths[i.label as keyof typeof paths]))).toBe(true);
    expect(first.every(i => i.fallbackUrl.startsWith(WIKI_ICON_BASE) && WIKI_ICON_PATH.test(i.fallbackUrl.slice(WIKI_ICON_BASE.length)))).toBe(true);
    first[0].label = 'mutated'; expect(resolveAggregatorItemIcons('wanted', '原木、原木、水稻')[0].label).toBe('原木');
  });
});
describe('large card/list visual and error fallback', () => {
  const icons = resolveAggregatorItemIcons('shop', '小麦、水稻、辣椒、原木、石英、碎木');
  it('uses one, two, three/four and overflow layouts with accessible lazy images', () => {
    for (const count of [1, 2, 3, 4, 6]) {
      state.failed = new Set();
      const html = renderToStaticMarkup(createElement(AggregatorItemVisual, { icons: icons.slice(0, count) }));
      expect(html).toContain('loading="lazy"'); expect(html).toContain('decoding="async"'); expect(html).toContain('referrerPolicy="no-referrer"');
      expect(html).toContain('w-[72px] h-[72px] rounded-[10px] p-1');
      if (count === 1) expect(html).toContain('w-full h-full');
      expect(html.match(/<img/g)).toHaveLength(count > 4 ? 3 : count);
      if (count === 6) expect(html).toContain('+3');
      if (count === 3) expect(html).toContain('col-span-2 justify-self-center');
    }
    const listHtml = renderToStaticMarkup(createElement(AggregatorItemVisual, { icons: icons.slice(0, 1), variant: 'list' }));
    expect(listHtml).toContain('w-[50px] h-[50px] @[1120px]:w-[54px] @[1120px]:h-[54px] @[1400px]:w-[58px] @[1400px]:h-[58px] rounded-[9px] p-[3px]');
    expect(listHtml).toContain('w-full h-full');
    const listTwoHtml = renderToStaticMarkup(createElement(AggregatorItemVisual, { icons: icons.slice(0, 2), variant: 'list' }));
    expect(listTwoHtml).toContain('w-[50px] h-[50px] @[1120px]:w-[54px] @[1120px]:h-[54px] @[1400px]:w-[58px] @[1400px]:h-[58px] rounded-[9px] p-[3px]');
    expect(listTwoHtml).toContain('w-5 h-5 @[1120px]:w-[22px] @[1120px]:h-[22px] @[1400px]:w-6 @[1400px]:h-6');
    expect(getItemVisualLayout(icons, 'list').shown).toHaveLength(3);
    expect(getItemVisualLayout(icons, 'list').remaining).toBe(3);
  });
  it('onError tries fallback once, then hides failed images and falls back to neutral card placeholder or empty list slot', async () => {
    state.failed = new Set(); state.update.mockClear();
    const tree = AggregatorItemVisual({ icons });
    const images = tree!.props.children[0];
    const target = { hidden: false, isConnected: true, src: icons[0].url, dataset: {} as Record<string, string> };
    await images[0].props.onError({ currentTarget: target });
    expect(target.dataset.fallbackAttempted).toBe('true');
    expect(target.src).toBe(icons[0].fallbackUrl);
    expect(target.hidden).toBe(false);
    await images[0].props.onError({ currentTarget: target });
    expect(target.hidden).toBe(true);
    const next = state.update.mock.calls[0][0](new Set()); expect(next.has(icons[0].url)).toBe(true);
    state.failed = new Set(icons.map(i => i.url));
    expect(renderToStaticMarkup(createElement(AggregatorItemVisual, { icons }))).toContain('data-item-visual-empty="true"');
    expect(renderToStaticMarkup(createElement(AggregatorItemVisual, { icons, variant: 'list' }))).toBe('');
    state.failed = new Set();
    expect(renderToStaticMarkup(createElement(AggregatorItemVisual, { icons: [] }))).toContain('data-item-visual-empty="true"');
    expect(renderToStaticMarkup(createElement(AggregatorItemVisual, { icons: [], variant: 'list' }))).toBe('');
  });
});
