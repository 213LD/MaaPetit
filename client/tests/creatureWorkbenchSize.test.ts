import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CreatureWorkbenchModal } from '@/components/CreatureWorkbenchModal';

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

describe('CreatureWorkbenchModal Artideck UI sizing', () => {
  it('renders adaptive minmax(285px,1fr) grid with 72x72 rank-tinted thumbs and 26x26 corner checks', () => {
    fixture.layout = 'grid';
    const html = renderToStaticMarkup(
      createElement(CreatureWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-creature-grid="true"');
    expect(html).toContain('grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2');
    expect(html).toContain('w-[72px] h-[72px] rounded-[10px] p-1 border');
    expect(html).toContain('data-size="64"');
    expect(html).toContain('-top-[7px] -right-[7px] z-10 w-[26px] h-[26px] rounded-full');
    expect(html).toContain('text-[16px] font-bold leading-[22px]');
    expect(html).toContain('px-[clamp(14px,5cqi,18px)]');
  });

  it('renders L1 i18n headers and L2 habitat location parity in list view', () => {
    fixture.layout = 'list';
    const html = renderToStaticMarkup(
      createElement(CreatureWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-creature-list-stage="true"');
    expect(html).toContain('handbook.creatures');
    expect(html).toContain('handbook.conditions');
    expect(html).toContain('handbook.creatureColPrice');
    expect(html).toContain('data-creature-l2-loc=');

    // 41080 (樱鳟): single-season (winter) + all-day -> highlight season chip, keep time chip neutral
    expect(html).toMatch(/data-creature-l1-season="41080" class="[^"]*bg-\[#fef3c7\]/);
    expect(html).toMatch(/data-creature-l1-time="41080" class="[^"]*bg-bg-panel/);
    // 41009 (红纹刺鳅): multi-season + night -> keep season chip neutral, highlight time chip
    expect(html).toMatch(/data-creature-l1-season="41009" class="[^"]*bg-bg-canvas/);
    expect(html).toMatch(/data-creature-l1-time="41009" class="[^"]*bg-\[#fef3c7\]/);
  });
});
