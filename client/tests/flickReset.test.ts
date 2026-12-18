import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OptionEditor } from '@/components/OptionEditor';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key }, getInterfaceLangKey: () => 'zh_cn' }));
vi.mock('@/services/hostClient', () => ({ command: vi.fn() }));
const data = vi.hoisted(() => ({ running: false }));
vi.mock('@/stores/appStore', () => ({
  useAppStore: (select: (state: unknown) => unknown) => select({
    projectInterface: {
      controller: [], resource: [],
      option: Object.fromEntries(['CoastalFishing_CastStrategy', 'InlandLakeFishing_CastStrategy', 'Other'].map(
        (key) => [key, { type: 'select', cases: [{ name: 'center_recheck' }, { name: 'flick_cast' }, { name: 'adaptive_flick' }] }],
      )),
    },
    instances: [{ id: 'other', isRunning: data.running }],
    resolveI18nText: (text: string) => text,
    interfaceTranslations: {},
  }),
}));

function render(optionKey: string, caseName: string, disabled = false) {
  return renderToStaticMarkup(createElement(OptionEditor, {
    optionKey, value: { type: 'select', caseName }, disabled,
  }));
}

describe('flick calibration reset', () => {
  it.each(['CoastalFishing_CastStrategy', 'InlandLakeFishing_CastStrategy'])('follows %s selection', (key) => {
    expect(render(key, 'center_recheck')).not.toContain('optionEditor.resetFlick');
    expect(render(key, 'flick_cast')).toContain('aria-label="optionEditor.resetFlick"');
    expect(render(key, 'adaptive_flick')).toContain('aria-label="optionEditor.resetAdaptiveFlick"');
    expect(render(key, 'adaptive_flick')).not.toContain('aria-label="optionEditor.resetFlick"');
    expect(render(key, 'flick_cast', true)).toMatch(/aria-label="optionEditor.resetFlick"[^>]*disabled/);
  });
  it('does not render for unrelated options', () => {
    expect(render('Other', 'flick_cast')).not.toContain('optionEditor.resetFlick');
  });
  it('disables reset when a different instance is running', () => {
    data.running = true;
    try {
      expect(render('InlandLakeFishing_CastStrategy', 'flick_cast')).toMatch(/title="optionEditor.flickResetBusy"[^>]*disabled/);
    } finally {
      data.running = false;
    }
  });
});
