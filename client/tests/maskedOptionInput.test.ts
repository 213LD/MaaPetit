import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TextInput } from '@/components/FormControls';
import { MaskedOptionInput } from '@/components/OptionEditor';

vi.mock('@/i18n', () => ({
  default: {
    t: (key: string, opts?: { label?: string }) => (opts?.label ? `${key}:${opts.label}` : key),
  },
  getInterfaceLangKey: () => 'zh_cn',
}));

describe('MaskedOptionInput & sensitive TextInput', () => {
  it('keeps autocomplete off and spellcheck disabled for sensitive inputs even when revealed', () => {
    const maskedMarkup = renderToStaticMarkup(
      createElement(TextInput, {
        value: 'ABCD1234',
        onChange: () => {},
        type: 'password',
      }),
    );
    expect(maskedMarkup).toContain('type="password"');
    expect(maskedMarkup).toContain('autoComplete="off"');
    expect(maskedMarkup).toContain('spellCheck="false"');

    const revealedMarkup = renderToStaticMarkup(
      createElement(TextInput, {
        value: 'ABCD1234',
        onChange: () => {},
        type: 'text',
        sensitive: true,
      }),
    );
    expect(revealedMarkup).toContain('type="text"');
    expect(revealedMarkup).toContain('autoComplete="off"');
    expect(revealedMarkup).toContain('spellCheck="false"');
  });

  it('renders password input hidden by default with accessible reveal toggle', () => {
    const markup = renderToStaticMarkup(
      createElement(MaskedOptionInput, {
        label: '目标星空码',
        value: 'ABCD1234',
        onChange: () => {},
      }),
    );
    expect(markup).toContain('type="password"');
    expect(markup).toContain('autoComplete="off"');
    expect(markup).toContain('spellCheck="false"');
    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toContain('aria-label="taskRuntime.showInput:目标星空码"');
    expect(markup).toContain('title="taskRuntime.showInput:目标星空码"');
    expect(markup).not.toContain('disabled=""');
  });

  it('disables both the input and reveal button when disabled', () => {
    const markup = renderToStaticMarkup(
      createElement(MaskedOptionInput, {
        label: '目标星空码',
        value: 'ABCD1234',
        onChange: () => {},
        disabled: true,
      }),
    );
    expect(markup).toContain('type="password"');
    expect(markup).toContain('aria-pressed="false"');
    const disabledMatches = markup.match(/disabled=""/g) ?? [];
    expect(disabledMatches).toHaveLength(2);
  });
});
