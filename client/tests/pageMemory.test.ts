import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { clearLastPage, isPageView, loadLastPage, saveLastPage } from '@/utils/pageMemory';

const contents = new Map<string, string>();
const sessionStorage = {
  getItem: (key: string) => contents.get(key) ?? null,
  setItem: (key: string, value: string) => void contents.set(key, value),
  removeItem: (key: string) => void contents.delete(key),
};

beforeEach(() => {
  contents.clear();
  vi.stubGlobal('sessionStorage', sessionStorage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('remembers the page the user was on in sessionStorage', () => {
  saveLastPage('flower');

  expect(contents.get('mxu-last-page')).toBe('flower');
  expect(loadLastPage()).toBe('flower');
});

it('returns null when nothing was remembered', () => {
  expect(loadLastPage()).toBeNull();
});

it('ignores page names that no longer exist', () => {
  contents.set('mxu-last-page', 'removed-page');

  expect(loadLastPage()).toBeNull();
  expect(contents.has('mxu-last-page')).toBe(false);
});

it('accepts browser-reachable root pages', () => {
  for (const page of ['main', 'settings', 'statistics', 'crop', 'aggregator'] as const) {
    saveLastPage(page);
    expect(loadLastPage()).toBe(page);
  }
});

it('does not remember desktop-only pages in the browser', () => {
  saveLastPage('assist');
  expect(contents.has('mxu-last-page')).toBe(false);

  contents.set('mxu-last-page', 'album');
  expect(loadLastPage()).toBeNull();
  expect(contents.has('mxu-last-page')).toBe(false);
});

it('rejects values that are not page names', () => {
  expect(isPageView('main')).toBe(true);
  expect(isPageView('album')).toBe(true);
  expect(isPageView('blessing')).toBe(false);
  expect(isPageView('removed-page')).toBe(false);
  expect(isPageView(undefined)).toBe(false);
  expect(isPageView(null)).toBe(false);
});

it('forgets the page on request', () => {
  saveLastPage('statistics');
  clearLastPage();

  expect(loadLastPage()).toBeNull();
});

it('is disabled in the Tauri desktop runtime', () => {
  contents.set('mxu-last-page', 'flower');
  vi.stubGlobal('window', { __TAURI__: {} });

  expect(loadLastPage()).toBeNull();
  expect(() => saveLastPage('settings')).not.toThrow();
  expect(contents.get('mxu-last-page')).toBe('flower');
  expect(() => clearLastPage()).not.toThrow();
});

it('degrades quietly without sessionStorage', () => {
  vi.stubGlobal('sessionStorage', undefined);

  expect(loadLastPage()).toBeNull();
  expect(() => saveLastPage('main')).not.toThrow();
  expect(() => clearLastPage()).not.toThrow();
});
