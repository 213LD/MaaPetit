import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { StarseaWorkbenchModal } from '@/components/StarseaWorkbenchModal';

const fixture = vi.hoisted(() => ({ view: 'grid' as 'grid' | 'list' }));

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (initial === 'map') return [fixture.view, vi.fn()];
      return actual.useState(initial as never);
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, defaultOrParams?: string | Record<string, unknown>) =>
      typeof defaultOrParams === 'string' ? defaultOrParams : key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('@/components/handbook/HandbookItemIcon', () => ({
  HandbookItemIcon: ({ name, size }: { name: string; size?: number }) =>
    createElement('span', { 'data-icon': name, 'data-size': size }),
}));

describe('StarseaWorkbenchModal Artideck UI sizing', () => {
  it('renders adaptive minmax(285px,1fr) grid with 72x72 thumbs and unclipped 26x26 corner checks', () => {
    fixture.view = 'grid';
    const html = renderToStaticMarkup(
      createElement(StarseaWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-starsea-grid="true"');
    expect(html).toContain('grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2');
    expect(html).toContain('w-[72px] h-[72px] rounded-[10px] p-1 border');
    expect(html).toContain('data-size="64"');
    expect(html).toContain('-top-[7px] -right-[7px] z-20 w-[26px] h-[26px] rounded-full');
    expect(html).toContain('text-[16px] font-bold leading-[22px]');
    expect(html).toContain('px-[clamp(14px,5cqi,18px)]');
  });

  it('renders L1 i18n headers and L2 specialty chips parity in list view', () => {
    fixture.view = 'list';
    const html = renderToStaticMarkup(
      createElement(StarseaWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-starsea-list-stage="true"');
    expect(html).toContain('handbook.starsea');
    expect(html).toContain('handbook.specialties');
    expect(html).toContain('handbook.starseaColStatus');
    expect(html).toContain('data-starsea-l2-specs=');
  });
});
