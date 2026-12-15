import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { FlowerWorkbenchModal } from '@/components/FlowerWorkbenchModal';

const fixture = vi.hoisted(() => ({ layout: 'grid' as 'grid' | 'list', family: 'moon_rose' as 'moon_rose' | 'petunia' }));

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (initial === 'grid') return [fixture.layout, vi.fn()];
      if (initial === 'moon_rose') return [fixture.family, vi.fn()];
      return actual.useState(initial as never);
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, defaultOrParams?: string | Record<string, unknown>) => {
      if (typeof defaultOrParams === 'string') return defaultOrParams;
      if (defaultOrParams && 'price' in defaultOrParams) return `${key}:${defaultOrParams.price}`;
      return key;
    },
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('@/components/handbook/HandbookItemIcon', () => ({
  HandbookItemIcon: ({ name, size }: { name: string; size?: number }) =>
    createElement('span', { 'data-icon': name, 'data-size': size }),
}));

describe('FlowerWorkbenchModal Artideck UI sizing', () => {
  it('renders adaptive minmax(285px,1fr) grid with 72x72 quality-tinted thumbs and 26x26 corner checks', () => {
    fixture.layout = 'grid';
    const html = renderToStaticMarkup(
      createElement(FlowerWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(html).toContain('data-flower-grid="true"');
    expect(html).toContain('grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2');
    expect(html).toContain('w-[72px] h-[72px] rounded-[10px] p-1 border');
    expect(html).toContain('data-size="64"');
    expect(html).toContain('-top-[7px] -right-[7px] z-10');
    expect(html).toContain('text-[16px] font-bold leading-[22px]');
    expect(html).toContain('px-[clamp(14px,5cqi,18px)]');
  });

  it('renders L1 i18n headers, L2 price, unified parent chips, and pendingFormula fallback in list view', () => {
    fixture.layout = 'list';
    const roseHtml = renderToStaticMarkup(
      createElement(FlowerWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );

    expect(roseHtml).toContain('data-flower-list-stage="true"');
    expect(roseHtml).toContain('flowerWorkbench.listColFlower');
    expect(roseHtml).toContain('flowerWorkbench.listColFormulaSource');
    expect(roseHtml).toContain('flowerWorkbench.listColPrice');
    expect(roseHtml).toContain('flowerWorkbench.listColAction');
    // L2 narrow card retains price and bordered parent chips
    expect(roseHtml).toContain('data-flower-l2-price=');
    expect(roseHtml).toContain('flowerWorkbench.priceCoins:');
    expect(roseHtml).toContain('data-flower-l2-footer=');

    // Petunia has gen-1 hybrids without breeding formulas; L2 footer must fall back to pendingFormula, not baseParent
    fixture.family = 'petunia';
    const petuniaHtml = renderToStaticMarkup(
      createElement(FlowerWorkbenchModal, {
        open: true,
        onClose: () => {},
        variant: 'page',
      }),
    );
    fixture.family = 'moon_rose';
    expect(petuniaHtml).toContain('data-flower-list-row="light_purple"');
    const l2FooterMatch = petuniaHtml.match(/data-flower-l2-footer="light_purple"[^>]*>([\s\S]*?)<\/div>/);
    expect(l2FooterMatch?.[1]).toContain('handbook.pendingFormula');
    expect(l2FooterMatch?.[1]).not.toContain('flowerWorkbench.baseParent');
  });
});
