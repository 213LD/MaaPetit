import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountStatusActions } from '@/components/AccountStatusActions';
import { cookingDetails, cuisineByName } from '@/utils/handbookCooking';
import { neighbors } from '@/utils/handbookNeighbors';
import { makeWorkbenchDom, WorkbenchElement } from './stubs/workbenchDom';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));
vi.mock('@/stores/appStore', () => {
  const state = { hotkeys: { toggleDialogue: 'F9' }, explorationSettings: {} };
  const useAppStore = Object.assign((selector: (value: typeof state) => unknown) => selector(state), {
    getState: () => state,
  });
  return { useAppStore };
});
vi.mock('@/services/explorationService', () => ({
  getExplorationStatusLabel: (status: string) => status,
  setExplorationEnabled: vi.fn(),
  useExplorationStore: () => ({ enabled: false, status: 'off', error: '' }),
}));
vi.mock('@/stores/accountStateStore', () => ({
  cropMarketWindowInfo: () => ({ nextLabel: '00:00', countdown: '00:00', label: 'closed' }),
  nextDailyResetCountdown: () => '00:00',
  petitServerDayKey: () => 'test-day',
}));
vi.mock('@/utils/paths', () => ({ isTauri: () => false }));
vi.mock('@/components/ResidentAssistModal', () => ({
  ASSIST_ITEMS: [],
  ResidentAssistModal: () => null,
}));
vi.mock('@/components/handbook/HandbookItemIcon', () => ({ HandbookItemIcon: () => null }));

const neighborFlow = neighbors.flatMap((source) => {
  const recipe = cuisineByName.get(source.recipe.names['zh-CN']);
  const giftReactions = recipe ? cookingDetails[recipe.name]?.giftReactions : undefined;
  const targetId = giftReactions?.flatMap(({ neighborId }) => neighborId)
    .find((id) => id !== source.id && neighbors.some((neighbor) => neighbor.id === id));
  const target = neighbors.find((neighbor) => neighbor.id === targetId);
  return recipe && target ? [{ source, recipe, target }] : [];
})[0];

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
let storage: Map<string, string>;
let localStorageMock: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'clear'>;

beforeEach(async () => {
  dom = makeWorkbenchDom();
  storage = new Map();
  localStorageMock = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
    clear: () => storage.clear(),
  };
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('HTMLElement', WorkbenchElement);
  vi.stubGlobal('localStorage', localStorageMock);
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  Object.assign(dom.document.defaultView, { HTMLElement: WorkbenchElement });
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  if (root) await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function render() {
  await React.act(async () => root.render(React.createElement(AccountStatusActions)));
  dom.flushFrames();
}

const buttons = () => dom.document.body.elements('button');
const text = (element: WorkbenchElement) => element.textContent.trim();
const headings = (tag: 'h2' | 'h3') => dom.document.body.elements(tag).map(text);

function button(match: string | RegExp) {
  const target = findButton(match);
  expect(target, `button ${match}`).toBeDefined();
  return target!;
}

function findButton(match: string | RegExp) {
  return buttons().find((entry) => typeof match === 'string' ? text(entry) === match : match.test(text(entry)));
}

function workbenchBackButton() {
  const target = findWorkbenchBackButton();
  expect(target, 'previous workbench button').toBeDefined();
  return target!;
}

function findWorkbenchBackButton() {
  return buttons().find((entry) => entry.getAttribute('aria-label') === 'handbook.backToPreviousWorkbench');
}

async function click(target: WorkbenchElement) {
  await React.act(async () => target.click());
  dom.flushFrames();
}

async function escape() {
  await React.act(async () => dom.document.escape());
  dom.flushFrames();
}

async function waitForDialog() {
  for (let elapsed = 0; elapsed < 3000; elapsed += 20) {
    if (dom.document.body.elements().some((entry) => entry.getAttribute('role') === 'dialog')) return;
    await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  }
  expect(dom.document.body.elements().some((entry) => entry.getAttribute('role') === 'dialog')).toBe(true);
}

async function waitForWorkbenchBack() {
  for (let elapsed = 0; elapsed < 3000; elapsed += 20) {
    if (findWorkbenchBackButton()) return;
    await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  }
  expect(findWorkbenchBackButton()).toBeDefined();
}

async function openNeighborFlow() {
  expect(neighborFlow).toBeDefined();
  const launcher = buttons().find((entry) => entry.getAttribute('title') === 'handbook.neighbors');
  expect(launcher, 'neighbor launcher').toBeDefined();
  launcher!.focus();
  await click(launcher!);
  await waitForDialog();
  await click(button(neighborFlow.source.names['zh-CN']));
  await click(button(new RegExp(neighborFlow.source.recipe.names['zh-CN'])));
  await click(button('handbook.recipePeekOpen'));
  await waitForWorkbenchBack();
  return launcher!;
}

describe('quick assist workbench dialog stack', () => {
  it('restores a selected neighbor after a two-workbench circular jump without overwriting saved progress', async () => {
    await render();
    const launcher = await openNeighborFlow();
    expect(workbenchBackButton()).toBeDefined();

    await click(button(new RegExp(neighborFlow.target.names['zh-CN'])));
    expect(headings('h3')).toContain(neighborFlow.target.names['zh-CN']);

    const targetMark = buttons().find((entry) => entry.getAttribute('aria-pressed') !== null);
    expect(targetMark?.getAttribute('aria-pressed')).toBe('false');
    await click(targetMark!);
    expect(JSON.parse(storage.get('maapetit-neighbor-met-v1') ?? '[]')).toContain(neighborFlow.target.id);

    await click(workbenchBackButton());
    expect(workbenchBackButton()).toBeDefined();
    await click(workbenchBackButton());
    expect(headings('h3')).toContain(neighborFlow.source.names['zh-CN']);

    const sourceMark = buttons().find((entry) => entry.getAttribute('aria-pressed') !== null);
    expect(sourceMark?.getAttribute('aria-pressed')).toBe('false');
    await click(sourceMark!);
    const saved = JSON.parse(storage.get('maapetit-neighbor-met-v1') ?? '[]') as string[];
    expect(saved).toEqual(expect.arrayContaining([neighborFlow.target.id, neighborFlow.source.id]));
    expect(launcher.isConnected).toBe(true);
  });

  it('handles Escape from nested recipe detail to the previous workbench and restores launcher focus', async () => {
    await render();
    const launcher = await openNeighborFlow();
    expect(workbenchBackButton()).toBeDefined();

    await escape();
    expect(workbenchBackButton()).toBeDefined();
    expect(headings('h3')).not.toContain(neighborFlow.recipe.name);

    await escape();
    expect(headings('h3')).toContain(neighborFlow.source.names['zh-CN']);
    expect(findWorkbenchBackButton()).toBeUndefined();

    await escape();
    expect(headings('h3')).not.toContain(neighborFlow.source.names['zh-CN']);
    await escape();
    expect(dom.document.activeElement).toBe(launcher);
  });
});
