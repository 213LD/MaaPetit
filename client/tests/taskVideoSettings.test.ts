import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import zh from '../src/i18n/locales/zh-CN';
import { TaskVideoSettings } from '../src/components/settings/TaskVideoSettings';

const initial = vi.hoisted(() => ({ preview: false, record: false, clips: 5, minutes: 5, bytes: 12648448, movies: ['test.mp4'] }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (v: unknown) => actual.useState(v === undefined ? initial : v),
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => zh.debug[key.split('.')[1] as keyof typeof zh.debug] }),
}));
vi.mock('@/components/ConfirmDialog', () => ({ ConfirmDialog: () => null }));
vi.mock('@/components/ui/HelpTip', () => ({ HelpTip: () => null }));
vi.mock('@/utils/paths', () => ({ isTauri: () => true, detectPlatform: () => 'windows' }));

describe('task video controls', () => {
  it('hides all video controls and existing recordings outside developer mode', () => {
    initial.preview = true;
    initial.record = true;
    expect(renderToStaticMarkup(createElement(TaskVideoSettings, { devMode: false }))).toBe('');
  });

  it('shows two unchecked switches on entering developer mode', () => {
    initial.preview = initial.record = false;
    const html = renderToStaticMarkup(createElement(TaskVideoSettings, { devMode: true }));
    expect(html.match(/aria-checked="false"/g)).toHaveLength(2);
    expect(html).not.toContain('type="number"');
  });

  it('moves file actions before the recording switch and hides the limits row when off', () => {
    initial.preview = true;
    initial.record = false;
    const html = renderToStaticMarkup(createElement(TaskVideoSettings, { devMode: true }));
    expect(html).toContain('实时视频悬浮窗');
    expect(html.indexOf('保存最近调试视频')).toBeGreaterThan(html.indexOf('实时视频悬浮窗'));
    expect(html).not.toContain('type="number"');
    expect(html.match(/class="mp-set-row[ "]/g)).toHaveLength(2);
    expect(html).toMatch(/保存最近调试视频.*打开文件夹.*清理视频文件.*aria-label="保存最近调试视频"/);
  });

  it('shows both saved limits independently of the preview', () => {
    initial.preview = false;
    initial.record = true;
    initial.clips = 3;
    initial.minutes = 8;
    const html = renderToStaticMarkup(createElement(TaskVideoSettings, { devMode: true }));
    expect(html).toContain('保留数量');
    expect(html).toContain('每份时长');
    expect(html).toContain('value="3"');
    expect(html).toContain('value="8"');
    expect(html).toContain('12.1 MB');
    expect(html).toContain('mp-pill mp-pill-neutral');
    expect(html).toMatch(/aria-label="保存最近调试视频".*每份时长.*打开文件夹.*清理视频文件/);
    expect(html).toContain('mp-btn-ghost text-error');
  });
});
