import { ChevronDown, Loader2, SlidersHorizontal, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { catalogAttributeLabel } from './aggregatorLocale';
import {
  countActiveShopAttributeFilters,
  listActiveShopFilterChips,
  SHOP_COLOR_SWATCHES,
  type AggregatorShopFacets,
  type AggregatorShopFilters,
  type ShopFilterGroupKey,
} from './aggregatorShopFilters';

interface AggregatorShopFilterBarProps {
  filters: AggregatorShopFilters;
  facets: AggregatorShopFacets;
  expanded: boolean;
  isMobile: boolean;
  loading: boolean;
  aggregated: boolean;
  scannedCount: number;
  upstreamTotal: number;
  matchedCount: number;
  onToggleExpanded: () => void;
  onToggleTag: (group: ShopFilterGroupKey, value: string) => void;
  onClearGroup: (group: ShopFilterGroupKey) => void;
  onRemoveChip: (group: ShopFilterGroupKey, value: string) => void;
  onClearAll: () => void;
}

const pillBase = 'inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer';
const pillActive = 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold';
const pillIdle = 'border-border bg-bg-canvas text-text-secondary hover:text-text-primary hover:border-border-strong';

function ColorDot({ color }: { color: string }) {
  const swatch = SHOP_COLOR_SWATCHES[color];
  if (!swatch) return null;
  const needsRing = color === '白色' || color === '银色';
  return (
    <span
      aria-hidden="true"
      className={`w-2.5 h-2.5 rounded-full shrink-0 ${needsRing ? 'ring-1 ring-border-strong' : 'ring-1 ring-black/15 dark:ring-white/20'}`}
      style={{ background: swatch }}
    />
  );
}

export function AggregatorShopFilterBar({
  filters,
  facets,
  expanded,
  isMobile,
  loading,
  aggregated,
  scannedCount,
  upstreamTotal,
  matchedCount,
  onToggleExpanded,
  onToggleTag,
  onClearGroup,
  onRemoveChip,
  onClearAll,
}: AggregatorShopFilterBarProps) {
  const { t } = useTranslation();
  const activeChips = listActiveShopFilterChips(filters);
  const attributeCount = countActiveShopAttributeFilters(filters);

  const detailRows: { group: ShopFilterGroupKey; options: string[] }[] = [];
  if (facets.showSubcategories && facets.subcategories.length > 0) {
    detailRows.push({ group: 'subcategories', options: facets.subcategories });
  }
  if (facets.showItemTypes && facets.itemTypes.length > 0) {
    detailRows.push({ group: 'itemTypes', options: facets.itemTypes });
  }
  if (facets.colors.length > 0) {
    detailRows.push({ group: 'colors', options: facets.colors });
  }
  if (facets.materials.length > 0) {
    detailRows.push({ group: 'materials', options: facets.materials });
  }
  if (facets.styles.length > 0) {
    detailRows.push({ group: 'styles', options: facets.styles });
  }
  if (facets.qualities.length > 0) {
    detailRows.push({ group: 'qualities', options: facets.qualities });
  }

  const hasAnyContent = facets.categories.length > 0 || detailRows.length > 0 || activeChips.length > 0 || expanded;
  if (!hasAnyContent) return null;

  const isTruncatedScope = aggregated && upstreamTotal > scannedCount && scannedCount > 0;

  return (
    <section
      data-testid="aggregator-shop-filter-bar"
      aria-label={t('aggregator.itemFilter.title')}
      className="shrink-0 rounded-[10px] border border-border bg-bg-elevated px-3 py-2 md:px-3.5 md:py-2.5 shadow-[var(--mp-card-shadow)] flex flex-col gap-2 min-w-0"
    >
      {/* Row 1: Primary category tabs + attribute drawer toggle */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div
          data-tab-wheel-scroll={isMobile ? 'true' : undefined}
          aria-label={t('aggregator.itemFilter.groups.categories')}
          className={`flex items-center gap-1.5 min-w-0 flex-1 ${isMobile ? 'overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden' : 'flex-wrap'}`}
        >
          <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-text-muted whitespace-nowrap shrink-0 mr-0.5">
            <SlidersHorizontal className="w-3.5 h-3.5 text-text-muted shrink-0" />
            <span>{t('aggregator.itemFilter.groups.categories')}</span>
          </span>
          <button
            type="button"
            data-shop-filter-group="categories"
            data-shop-filter-value="__all__"
            aria-pressed={filters.categories.length === 0}
            className={`${pillBase} ${filters.categories.length === 0 ? pillActive : pillIdle}`}
            onClick={() => onClearGroup('categories')}
          >
            {t('aggregator.all')}
          </button>
          {facets.categories.map((cat) => {
            const selected = filters.categories.includes(cat);
            return (
              <button
                key={cat}
                type="button"
                data-shop-filter-group="categories"
                data-shop-filter-value={cat}
                aria-pressed={selected}
                className={`${pillBase} ${selected ? pillActive : pillIdle}`}
                onClick={() => onToggleTag('categories', cat)}
              >
                {catalogAttributeLabel('categories', cat, t)}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          data-testid="shop-filter-expand-btn"
          aria-expanded={expanded}
          className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[7px] border text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            expanded || attributeCount > 0
              ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent'
              : 'border-border bg-bg-canvas text-text-secondary hover:text-text-primary hover:border-border-strong'
          }`}
          onClick={onToggleExpanded}
        >
          <span>{expanded ? t('aggregator.itemFilter.collapse') : t('aggregator.itemFilter.expand')}</span>
          {attributeCount > 0 && (
            <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-accent text-on-accent text-[10px] font-bold tabular-nums leading-none">
              {attributeCount}
            </span>
          )}
          <ChevronDown className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {/* Row 2: Dynamic hierarchical subcategories & attribute tags */}
      {expanded && (
        <div
          data-testid="shop-filter-details"
          className="pt-2 border-t border-border/70 flex flex-col gap-2 min-w-0"
        >
          {loading && detailRows.length === 0 && (
            <div role="status" className="inline-flex items-center gap-1.5 text-xs text-text-muted py-0.5">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
              <span>{t('aggregator.itemFilter.scanning')}</span>
            </div>
          )}
          {detailRows.map(({ group, options }) => {
            const selectedValues = filters[group];
            const groupLabel = t(`aggregator.itemFilter.groups.${group}`);
            return (
              <div
                key={group}
                data-shop-filter-row={group}
                aria-label={groupLabel}
                className="flex flex-col sm:flex-row sm:items-start gap-1.5 sm:gap-2 min-w-0"
              >
                <span className="text-[11.5px] font-medium text-text-muted sm:w-[60px] sm:pt-0.5 shrink-0 whitespace-nowrap">
                  {groupLabel}
                </span>
                <div
                  data-tab-wheel-scroll={isMobile ? 'true' : undefined}
                  className={`flex items-center gap-1.5 min-w-0 flex-1 ${isMobile ? 'overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden' : 'flex-wrap'}`}
                >
                  <button
                    type="button"
                    data-shop-filter-group={group}
                    data-shop-filter-value="__all__"
                    aria-pressed={selectedValues.length === 0}
                    className={`${pillBase} ${selectedValues.length === 0 ? pillActive : pillIdle}`}
                    onClick={() => onClearGroup(group)}
                  >
                    {t('aggregator.all')}
                  </button>
                  {options.map((tag) => {
                    const selected = selectedValues.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        data-shop-filter-group={group}
                        data-shop-filter-value={tag}
                        aria-pressed={selected}
                        className={`${pillBase} ${selected ? pillActive : pillIdle}`}
                        onClick={() => onToggleTag(group, tag)}
                      >
                        {group === 'colors' && <ColorDot color={tag} />}
                        <span>{catalogAttributeLabel(group, tag, t)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Row 3: Active filter chips + scope / match count summary */}
      {(activeChips.length > 0 || (expanded && (loading || isTruncatedScope))) && (
        <div
          data-testid="shop-filter-active-bar"
          className="pt-2 border-t border-dashed border-border/70 flex flex-wrap items-center justify-between gap-2 min-w-0"
        >
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {activeChips.length > 0 && (
              <>
                <span className="text-[11.5px] font-medium text-text-muted shrink-0">
                  {t('aggregator.itemFilter.activeSummary')}
                </span>
                {activeChips.map(({ group, value }) => {
                  const groupLabel = t(`aggregator.itemFilter.groups.${group}`);
                  const valueLabel = catalogAttributeLabel(group, value, t);
                  const chipLabel = `${groupLabel}: ${valueLabel}`;
                  return (
                    <button
                      key={`${group}:${value}`}
                      type="button"
                      data-shop-active-chip={`${group}:${value}`}
                      aria-label={t('aggregator.itemFilter.removeFilter', { label: chipLabel })}
                      className="inline-flex items-center gap-1 h-6 pl-2 pr-1.5 rounded-full border border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent text-[11.5px] font-medium hover:brightness-95 transition-all cursor-pointer"
                      onClick={() => onRemoveChip(group, value)}
                    >
                      {group === 'colors' && <ColorDot color={value} />}
                      <span className="text-text-secondary font-normal">{groupLabel}</span>
                      <span>{valueLabel}</span>
                      <X className="w-3 h-3 shrink-0 opacity-75" />
                    </button>
                  );
                })}
                <button
                  type="button"
                  data-testid="shop-filter-clear-all"
                  className="inline-flex items-center gap-1 h-6 px-2 rounded-full border border-border bg-bg-canvas text-[11.5px] text-text-secondary hover:text-text-primary hover:border-border-strong transition-colors cursor-pointer"
                  onClick={onClearAll}
                >
                  <X className="w-3 h-3 shrink-0" />
                  <span>{t('aggregator.itemFilter.clearAll')}</span>
                </button>
              </>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[11.5px] text-text-muted tabular-nums ml-auto">
            {loading ? (
              <span className="inline-flex items-center gap-1">
                <Loader2 className="w-3 h-3 animate-spin text-accent shrink-0" />
                <span>{t('aggregator.itemFilter.scanning')}</span>
              </span>
            ) : isTruncatedScope ? (
              <span>{t('aggregator.itemFilter.scopeHint', { scanned: scannedCount, total: upstreamTotal })}</span>
            ) : activeChips.length > 0 ? (
              <span>{t('aggregator.itemFilter.scopeExact', { matched: matchedCount })}</span>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
