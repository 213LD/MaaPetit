import { readFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { FileInput } from '@/components/FormControls';
import { openScreenshotFolder, screenshotDirectories } from '@/utils/screenshotFolder';

const mock = vi.hoisted(() => ({ desktop: true, windows: false, mkdir: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => mock.desktop, invoke: async () => mock.windows ? 'C:\\app' : '/app' }));
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: async () => mock.windows ? 'C:\\Users\\test' : '/home/test',
  resolve: (...parts: string[]) => (mock.windows ? win32 : posix).resolve(...parts),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({ mkdir: mock.mkdir }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@/utils/paths', () => ({ openDirectory: mock.open }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeEach(() => {
  mock.desktop = true;
  mock.windows = false;
  vi.clearAllMocks();
});

it.each([
  ['Cooking', 'AutoCook_MiracleFeastScreenshotDir', 'config/cooking_screenshots/miracle_feast'],
  ['Fishing', 'CoastalFishing_RadiantScreenshotDir', 'config/fishing_screenshots'],
  ['Fishing', 'InlandLakeFishing_RadiantScreenshotDir', 'config/fishing_screenshots'],
])('opens the default %s screenshot folder when blank', async (file, key, folder) => {
  const data = JSON.parse(readFileSync(new URL(`../../tasks/${file}.json`, import.meta.url), 'utf8'));
  const input = data.option[key].inputs[0];
  expect(input.input_type).toBe('directory');
  const fallback = screenshotDirectories.get(key);
  expect(fallback).toBe(folder);
  await openScreenshotFolder('   ', fallback!);
  expect(mock.mkdir).toHaveBeenCalledWith('/app/' + folder, { recursive: true });
  expect(mock.open).toHaveBeenCalledWith('/app/' + folder);
});

it.each([[' photos/鱼获 ', '/app/photos/鱼获'], ['/tmp/a b', '/tmp/a b'], ['~/fish', '/home/test/fish']])(
  'opens the configured location %s', async (value, expected) => {
    await openScreenshotFolder(value, 'unused');
    expect(mock.open).toHaveBeenCalledWith(expected);
  },
);

it.each([
  ['~\\Pictures\\shots', 'C:\\Users\\test\\Pictures\\shots'],
  ['D:\\shots', 'D:\\shots'],
  ['~', 'C:\\Users\\test'],
  ['~other\\shots', 'C:\\app\\~other\\shots'],
])('creates and opens the correct Windows directory for %s', async (value, expected) => {
  mock.windows = true;
  await openScreenshotFolder(value, 'unused');
  expect(mock.mkdir).toHaveBeenCalledWith(expected, { recursive: true });
  expect(mock.open).toHaveBeenCalledWith(expected);
});

it('never opens a file or inaccessible folder after mkdir fails', async () => {
  mock.mkdir.mockRejectedValueOnce(new Error('not a directory'));
  await expect(openScreenshotFolder('file.txt', 'unused')).rejects.toThrow();
  expect(mock.open).not.toHaveBeenCalled();
});

it('keeps Browse, exposing Open only for desktop screenshot directories', () => {
  const render = (directory: boolean) => renderToStaticMarkup(createElement(FileInput, {
    value: '', onChange: vi.fn(), directory, defaultDirectory: 'config/test',
  }));
  expect(render(true)).toContain('silentUpdate.openDirectory');
  expect(render(true)).toContain('action.browse');
  expect(render(false)).not.toContain('silentUpdate.openDirectory');
  mock.desktop = false;
  expect(render(true)).not.toContain('silentUpdate.openDirectory');
});

it('keeps Open available while editing and browsing are disabled', () => {
  const html = renderToStaticMarkup(createElement(FileInput, {
    value: '', onChange: vi.fn(), directory: true, defaultDirectory: 'config/test', disabled: true,
  }));
  const buttons = html.match(/<button[^>]*>/g) ?? [];
  expect(html).toMatch(/<input[^>]* disabled=/);
  expect(buttons.find(tag => tag.includes('aria-label="action.browse"'))).toContain(' disabled=');
  const open = buttons.find(tag => tag.includes('aria-label="silentUpdate.openDirectory"'));
  expect(open).toBeDefined();
  expect(open).not.toContain(' disabled=');
});
