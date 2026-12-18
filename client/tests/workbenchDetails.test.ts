import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CookingWorkbenchModal } from '@/components/CookingWorkbenchModal';
import { CropWorkbenchModal } from '@/components/CropWorkbenchModal';
import { FlowerWorkbenchModal } from '@/components/FlowerWorkbenchModal';
import { CreatureWorkbenchModal } from '@/components/CreatureWorkbenchModal';
import { NeighborWorkbenchModal } from '@/components/NeighborWorkbenchModal';
import { StarseaWorkbenchModal } from '@/components/StarseaWorkbenchModal';
import { islets } from '@/utils/handbookStarsea';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { count?: number; id?: string }) => {
      if (key === 'handbook.back') return '返回列表';
      if (key === 'handbook.creatureCount') return `生物条目 ${params?.count}`;
      if (key === 'handbook.unlistedCreature') return `未收录于生物图鉴 · 原始 ID #${params?.id}`;
      return key;
    },
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));
vi.mock('@/components/handbook/HandbookItemIcon', () => ({ HandbookItemIcon: () => null }));

const BACK = '返回列表';
let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
let onClose: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  dom = makeWorkbenchDom();
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  onClose = vi.fn();
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  // React detects native input-event support on initial import.
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function render(element: React.ReactElement) {
  await React.act(async () => root.render(element));
  dom.flushFrames();
}

const buttons = () => dom.document.body.elements('button');
const text = (element: WorkbenchElement) => element.textContent.trim();

function button(match: string | RegExp) {
  const target = buttons().find((entry) => typeof match === 'string' ? text(entry) === match : match.test(text(entry)));
  expect(target, `button ${match}`).toBeDefined();
  return target!;
}

async function click(target: WorkbenchElement) {
  await React.act(async () => target.click());
  dom.flushFrames();
}

async function escape() {
  await React.act(async () => dom.document.escape());
  dom.flushFrames();
}

function expectBackCount(count: number) {
  const back = buttons().filter((entry) => text(entry) === BACK);
  expect(back).toHaveLength(count);
  if (count === 1) expect(dom.document.activeElement).toBe(back[0]);
  expect(dom.pendingFrames()).toBe(0);
}

describe('workbench detail navigation', () => {
  it('keeps a single recipe back button across repeat entry, related recipes and Escape', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose }));
    expectBackCount(0);

    await click(button(/和煦花果茶/));
    expectBackCount(1);
    await click(button(BACK));
    expectBackCount(0);

    await click(button(/和煦花果茶/));
    expectBackCount(1);
    const related = dom.document.body.elements('section').find((section) =>
      section.elements('h3').some((heading) => text(heading) === 'handbook.relatedRecipes'));
    expect(related).toBeDefined();
    const next = related!.elements('button')[0];
    await click(next);
    expect(dom.document.body.elements('h3').some((heading) => text(heading) === text(next))).toBe(true);
    expectBackCount(1);

    await escape();
    expectBackCount(0);
    expect(onClose).not.toHaveBeenCalled();
    await escape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  });

  it('uses readable foregrounds for the cooking tab, sort, filters and no-buff label', async () => {
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose }));
    for (const label of [
      'cookingWorkbench.tabCatalog', 'cookingWorkbench.sortDefault',
      'cookingWorkbench.category', 'cookingWorkbench.pureStamina',
    ]) {
      const element = dom.document.body.elements().find((entry) => text(entry) === label);
      expect(element, label).toBeDefined();
      let current: WorkbenchElement | null = element!;
      while (current && !/(^| )text-(accent|on-accent|text-\w+)( |$)/.test(current.className)) {
        current = current.parentNode as WorkbenchElement | null;
      }
      expect(current?.className, label).toMatch(/(^| )text-text-(primary|secondary)( |$)/);
    }
  });

  it('uses high-contrast pills and active styles for handbook cards and selected controls', async () => {
    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose }));
    const badge = dom.document.body.elements('span').find((element) => text(element).includes('敲矿高手'));
    expect(badge?.className).toContain('mp-pill');
    const selected = buttons().filter((element) => element.getAttribute('aria-pressed') === 'true');
    expect(selected).toHaveLength(2);
    for (const control of selected) {
      expect(control.className).toContain('is-active');
    }
  });

  it('mounts and removes the flower detail back button on repeated opens', async () => {
    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose }));
    expectBackCount(0);
    for (let i = 0; i < 3; i++) {
      await click(button(/粉月季/));
      expectBackCount(1);
      await escape();
      expectBackCount(0);
    }
    expect(onClose).not.toHaveBeenCalled();
  });

  it('mounts and removes the crop detail back button on repeated opens', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    expectBackCount(0);
    for (let i = 0; i < 3; i++) {
      await click(button(/^小麦$/));
      expectBackCount(1);
      await click(button(BACK));
      expectBackCount(0);
    }
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['neighbor', () => React.createElement(NeighborWorkbenchModal, { open: true, onClose, initialNeighborId: 'manna' })],
    ['creature', () => React.createElement(CreatureWorkbenchModal, { open: true, onClose, initialCreatureId: '41009' })],
    ['starsea', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose, initialIsletId: 'insect-chorus' })],
  ] as const)('removes the back button from the %s list', async (_name, element) => {
    await render(element());
    expectBackCount(1);
    await escape();
    expectBackCount(0);
    expect(onClose).not.toHaveBeenCalled();
  });
});

function searchInput(placeholder: string): WorkbenchElement {
  const input = dom.document.body.elements('input').find((element) => element.getAttribute('placeholder') === placeholder);
  expect(input, placeholder).toBeDefined();
  return input!;
}

function expectReadablePlaceholder(input: WorkbenchElement) {
  expect(input.className.split(/\s+/)).toEqual(expect.arrayContaining([
    'placeholder:text-text-secondary',
    'placeholder:opacity-100',
  ]));
}

describe('workbench search', () => {
  it('filters and clears the shared search with a readable placeholder', async () => {
    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose }));
    const input = searchInput('handbook.search');
    const cards = () => dom.document.body.elements('article');
    expect(cards()).toHaveLength(10);

    await React.act(async () => input.input('manna'));
    expect(cards().map(text)).toEqual([expect.stringContaining('蛮蛮')]);
    expect(input.value).toBe('manna');

    await React.act(async () => input.input(''));
    expect(cards()).toHaveLength(10);
    expect(input.value).toBe('');
    expectReadablePlaceholder(input);
  });

  it('filters recipes and resets the search with the clear button', async () => {
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose }));
    const input = searchInput('cookingWorkbench.searchPlaceholder');
    const cards = () => dom.document.body.elements('article');
    expect(cards()).toHaveLength(165);

    await React.act(async () => input.input('和煦花果茶'));
    expect(cards().map(text)).toEqual([expect.stringContaining('和煦花果茶')]);

    const clear = buttons().find((element) => element.getAttribute('aria-label') === 'cookingWorkbench.clearSearch');
    expect(clear).toBeDefined();
    await click(clear!);
    expect(input.value).toBe('');
    expect(cards()).toHaveLength(165);
    expectReadablePlaceholder(input);
  });
});

describe('cooking ingredient card reverse lookup', () => {
  it.each([
    ['甜饼果茶', '小麦', ['新春饺子', '姜饼曲奇', '琉璃水果派'], ['新春汤圆', '年有余庆羹', '潮汐优格']],
    ['和煦花果茶', '苹果', ['羊羊得意糕'], ['潮汐优格', '琉璃水果派']],
  ] as const)('filters by an ingredient in %s and clears back to all recipes', async (recipe, ingredient, included, excluded) => {
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose, initialRecipeId: recipe }));
    await click(button(new RegExp(`^${ingredient} · \\d+$`)));
    expectBackCount(0);
    const cards = () => dom.document.body.elements('article').map(text);
    for (const name of included) expect(cards().some((card) => card.includes(name)), name).toBe(true);
    for (const name of excluded) expect(cards().some((card) => card.includes(name)), name).toBe(false);
    await click(button(`${ingredient} ×`));
    expect(cards()).toHaveLength(165);
  });
});

describe('starsea creature references', () => {
  const creatureSection = () => dom.document.body.elements('section').find((section) =>
    section.elements('h3').some((heading) => text(heading) === 'handbook.isletCreatures'))!;

  it.each(islets)('renders every source reference under its group on $id', async (islet) => {
    const onJumpToCreature = vi.fn();
    await render(React.createElement(StarseaWorkbenchModal, {
      open: true, onClose, initialIsletId: islet.id, onJumpToCreature,
    }));
    const groups = [['fish', 'fish'], ['shore', 'shore'], ['insects', 'insect']] as const;
    const sourceCount = Object.values(islet.creatures).flat().length;
    const section = creatureSection();
    const cards = section.elements('article');
    expect.soft(text(button(/^生物条目/))).toBe(`生物条目 ${sourceCount} ↓`);
    expect.soft(cards).toHaveLength(sourceCount);
    for (const [group, label] of groups) {
      const ids = islet.creatures[group].map(String);
      if (!ids.length) continue;
      const heading = section.elements('h4').find((entry) => text(entry) === `handbook.labels.${label} (${ids.length})`);
      expect.soft(heading, group).toBeDefined();
      if (!heading) continue;
      const entries = (heading.parentNode as WorkbenchElement).elements('article');
      expect.soft(entries.map((entry) => entry.getAttribute('data-creature-id'))).toEqual(ids);
    }
    expect.soft(section.elements('p').some((entry) => text(entry) === 'handbook.noResults')).toBe(sourceCount === 0);

    await click(button(BACK));
    const gridCard = dom.document.body.elements('article').find((entry) =>
      entry.elements('span').some((span) => text(span) === islet.names['zh-CN']));
    expect.soft(gridCard && text(gridCard)).toContain(`生物条目 ${sourceCount}`);
  });

  it.each([
    ['duskshore', '42015', 0],
    ['bluehole-cliffs', '42016', 10],
  ] as const)('shows the named shore reference on %s without invalid actions', async (isletId, id, knownCount) => {
    const onJumpToCreature = vi.fn();
    await render(React.createElement(StarseaWorkbenchModal, {
      open: true, onClose, initialIsletId: isletId, onJumpToCreature,
    }));
    const section = creatureSection();
    expect(section.elements('article')).toHaveLength(knownCount + 1);
    const card = section.elements('article').find((entry) => entry.getAttribute('data-creature-id') === id)!;
    expect(text(card)).toContain('贝壳');
    expect(text(card)).toContain(`未收录于生物图鉴 · 原始 ID #${id}`);
    expect(card.elements('button')).toHaveLength(0);
    expect(card.elements('a')).toHaveLength(0);
    expect(section.elements('button').filter((entry) => text(entry).includes('handbook.highlightMap'))).toHaveLength(knownCount);
    expect(section.elements('p').some((entry) => text(entry) === 'handbook.noResults')).toBe(false);
    if (knownCount) {
      await click(section.elements('button').find((entry) => text(entry).endsWith('›'))!);
      expect(onJumpToCreature).toHaveBeenCalledWith('43004');
    }
  });
});

describe('creature planner workbench navigation', () => {
  it('plans co-occurring bycatch from creature detail and pins plans in modal variant', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await render(React.createElement(CreatureWorkbenchModal, {
      open: true, onClose, initialCreatureId: '41009',
    }));
    expectBackCount(1);

    await click(button(/handbook\.planForCreature/));
    expectBackCount(0);

    const planArticles = () => dom.document.body.elements('article');
    expect(planArticles().length).toBeGreaterThan(0);

    const pinButtons = buttons().filter((entry) => text(entry).includes('handbook.pinCurrentScenario'));
    expect(pinButtons.length).toBeGreaterThan(0);
    await click(pinButtons[0]);
    expect(buttons().some((entry) => text(entry) === 'handbook.compareClear')).toBe(true);

    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  });

  it('supports top-level page variant rail switching, dialog detail, and planner jump', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await render(React.createElement(CreatureWorkbenchModal, {
      open: true, onClose, variant: 'page', initialCreatureId: '41009', jumpSeq: 1,
    }));

    // In page variant, detail opens inside DialogFrame; clicking planForCreature closes it and activates planner mode
    await click(button(/handbook\.planForCreature/));
    expect(dom.document.body.elements('article').length).toBeGreaterThan(0);

    // Header rail switches area scope cleanly in planner mode
    const hexiaTab = buttons().find((entry) => entry.getAttribute('role') === 'tab' && text(entry).includes('handbook.labels.hexia'));
    expect(hexiaTab).toBeDefined();
    await click(hexiaTab!);
    expect(hexiaTab!.getAttribute('aria-selected')).toBe('true');

    // Mode toggle switches back to condition search with mp-dex-card grid
    await click(button('handbook.creatureBrowseTab'));
    expect(dom.document.body.elements('article').length).toBeGreaterThan(0);

    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  });
});

describe('creature album layout', () => {
  it('switches layouts, marks collection progress and opens details from a game slot', async () => {
    await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }));
    await click(button('handbook.creatureAlbum'));
    expect(dom.document.body.elements('details')).toHaveLength(27);
    expect(dom.document.body.elements('nav')).toHaveLength(0);
    await click(button('album.star'));
    expect(dom.document.body.elements('details')).toHaveLength(7);
    const first = dom.document.body.elements('details')[0];
    expect(text(first)).toContain('浪潮涌岸·沐雪');
    const mark = buttons().find((b) => b.getAttribute('aria-label') === 'handbook.markOwned · 拟海螯虾')!;
    await click(mark);
    expect(mark.getAttribute('aria-pressed')).toBe('true');
    expect(text(first)).toContain('1 / 12');
    await click(button(/^09拟海螯虾/));
    expect(button(/handbook\.planForCreature/)).toBeDefined();
    await escape();
    await click(buttons().find((b) => b.getAttribute('aria-label') === 'handbook.grid')!);
    expect(dom.document.body.elements('details')).toHaveLength(0);
    expect(dom.document.body.elements('article')).toHaveLength(36);
  });
});
