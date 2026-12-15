import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { NeighborWorkbenchModal } from '@/components/NeighborWorkbenchModal';

const fixture = vi.hoisted(() => ({ layout: 'grid' as 'grid' | 'list' }));

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (initial === 'grid') return [fixture.layout, vi.fn()];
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

describe('NeighborWorkbenchModal Artideck UI sizing', () => {
  it('renders adaptive minmax(285px,1fr) grid with 72x72 circular portraits and 26x26 corner checks', () => {
    fixture.layout = 'grid';
    const html = renderToStaticMarkup(
      createElement(NeighborWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-neighbor-grid="true"');
    expect(html).toContain('grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2');
    expect(html).toContain('w-[72px] h-[72px] rounded-full p-1');
    expect(html).toContain('data-size="64"');
    expect(html).toContain('-top-[7px] -right-[7px] z-10 w-[26px] h-[26px] rounded-full');
    expect(html).toContain('text-[16px] font-bold leading-[22px]');
    expect(html).toContain('px-[clamp(14px,5cqi,18px)]');
  });

  it('renders L1 i18n headers and L2 birthday countdown parity in list view', () => {
    fixture.layout = 'list';
    const html = renderToStaticMarkup(
      createElement(NeighborWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-neighbor-list-stage="true"');
    expect(html).toContain('handbook.neighborColNeighbor');
    expect(html).toContain('handbook.neighborColHobbies');
    expect(html).toContain('handbook.signatureRecipe');
    expect(html).toContain('handbook.neighborColBirthday');
    expect(html).toContain('hidden @[940px]:flex items-center justify-center relative z-10');
    expect(html).toContain('data-neighbor-l2-countdown=');
  });
});
