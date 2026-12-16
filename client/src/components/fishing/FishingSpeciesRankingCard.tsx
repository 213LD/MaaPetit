import { useState, type MouseEvent as ReactMouseEvent } from 'react';
import clsx from 'clsx';
import { ChevronDown, ChevronUp, Crown, Filter } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { FishAvatar } from '@/components/fishing/FishAvatar';
import { RarityStarPill } from '@/components/fishing/FishingCuteDecor';
import { RadiantBadge } from '@/components/fishing/RadiantBadge';
import type { FishRankingItem } from '@/utils/fishingDashboard';
import {
  calcWeightedUnitPrice,
  formatDough,
  formatUnitDough,
  lookupFishPriceInfo,
  type FishingProfitSettings,
} from '@/utils/fishingProfit';
import { localizedCreatureName } from '@/utils/handbookCreatures';

export interface FishingSpeciesRankingCardProps {
  items: FishRankingItem[];
  fishFilter: string;
  profitSettings: FishingProfitSettings;
  onSelectSpecies: (name: string, active: boolean, event: ReactMouseEvent<HTMLButtonElement>) => void;
  onFilterSpecies: (name: string, active: boolean) => void;
  className?: string;
}

const DEFAULT_VISIBLE_ROWS = 6;

const RANK_BADGE_STYLE = [
  'bg-amber-400/20 text-[#9a5508] ring-1 ring-amber-400/50 dark:bg-amber-400/20 dark:text-amber-200 dark:ring-amber-300/40',
  'bg-slate-400/20 text-slate-700 ring-1 ring-slate-400/45 dark:bg-slate-300/18 dark:text-slate-200 dark:ring-slate-300/35',
  'bg-orange-400/20 text-[#9a3412] ring-1 ring-orange-400/45 dark:bg-orange-400/20 dark:text-orange-200 dark:ring-orange-300/35',
] as const;

export function FishingSpeciesRankingCard({
  items,
  fishFilter,
  profitSettings,
  onSelectSpecies,
  onFilterSpecies,
  className,
}: FishingSpeciesRankingCardProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || 'zh-CN';
  const num = (val: number) => val.toLocaleString(lang);
  const T = (key: string, vars?: Record<string, unknown>) => t(`stats.fishing.dashboard.ranking.${key}`, vars);
  const [expanded, setExpanded] = useState(false);

  const maxCount = items[0]?.count ?? 1;
  const visibleItems = expanded ? items : items.slice(0, DEFAULT_VISIBLE_ROWS);
  const hasMore = items.length > DEFAULT_VISIBLE_ROWS;

  return (
    <section className={clsx('mp-card mp-fish-card flex flex-col shrink-0', className)}>
      <div className="mp-card-head flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="mp-card-title truncate">{T('title')}</h2>
          <span className="mp-pill mp-pill-neutral">
            {T('speciesCount', { n: num(items.length) })}
          </span>
        </div>
        <span className="text-xs text-text-muted hidden sm:inline">
          {T('subtitle')}
        </span>
      </div>

      <div className="p-4 flex-1 flex flex-col gap-2.5">
        {items.length === 0 ? (
          <div className="flex-1 rounded-xl border border-dashed border-border bg-bg-canvas/70 px-4 py-7 text-center text-xs text-text-muted">
            {T('empty')}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
              {visibleItems.map((item, idx) => {
                const displayName = localizedCreatureName(item.name, lang);
                const active = fishFilter === item.name;
                const barWidth = Math.max(6, Math.round((item.count / Math.max(1, maxCount)) * 100));
                const priceInfo = lookupFishPriceInfo(item.name, item.rarity);
                const unitWeighted = priceInfo
                  ? calcWeightedUnitPrice(priceInfo.sellPrices, profitSettings.starWeights)
                  : null;
                const rowTitle =
                  priceInfo && unitWeighted !== null
                    ? t('stats.fishing.panel.detail.chipTitle', {
                        name: displayName,
                        unit: formatUnitDough(unitWeighted),
                        p1: priceInfo.sellPrices[0],
                        p2: priceInfo.sellPrices[1],
                        p3: priceInfo.sellPrices[2],
                        qty: item.count,
                        total: formatDough(unitWeighted * item.count),
                      })
                    : displayName;

                const barColorClass =
                  item.rarity === 'gold'
                    ? 'bg-gradient-to-r from-amber-400 to-amber-500'
                    : item.rarity === 'purple'
                      ? 'bg-gradient-to-r from-purple-400 to-violet-500'
                      : 'bg-gradient-to-r from-sky-400 to-accent';

                return (
                  <div
                    key={item.name}
                    className={clsx(
                      'group flex items-center gap-2.5 rounded-xl border px-2.5 py-2 transition-[border-color,background-color] duration-150',
                      active
                        ? 'border-accent bg-[var(--mp-accent-soft)]'
                        : 'border-border bg-bg-canvas/75 hover:border-border-strong hover:bg-bg-elevated',
                    )}
                  >
                    {/* Rank Badge */}
                    <span
                      className={clsx(
                        'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold tabular-nums',
                        idx < 3
                          ? RANK_BADGE_STYLE[idx]
                          : 'bg-bg-panel text-text-muted',
                      )}
                    >
                      {idx === 0 ? (
                        <Crown className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        idx + 1
                      )}
                    </span>

                    {/* Clickable fish info & proportional bar */}
                    <button
                      type="button"
                      title={rowTitle}
                      onClick={(event) => onSelectSpecies(item.name, active, event)}
                      onDoubleClick={() => onFilterSpecies(item.name, active)}
                      className="flex flex-1 min-w-0 items-center gap-2.5 text-left"
                    >
                      <FishAvatar
                        name={item.name}
                        rarity={item.rarity}
                        size={30}
                        className="group-hover:scale-105 transition-transform duration-150"
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                            <span className="text-[13px] font-semibold text-text-primary whitespace-nowrap">
                              {displayName}
                            </span>
                            <RarityStarPill rarity={item.rarity} compact />
                            <RadiantBadge count={item.radiantCount} />
                          </div>
                          <div className="flex items-baseline gap-1.5 shrink-0 tabular-nums text-xs ml-auto">
                            <strong className="font-bold text-text-primary">
                              ×{num(item.count)}
                            </strong>
                            <span className="w-10 text-right text-[11px] text-text-muted">
                              {item.sharePct}%
                            </span>
                          </div>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-panel" aria-hidden="true">
                          <div
                            className={clsx('h-full rounded-full transition-[width] duration-200 ease-out', barColorClass)}
                            style={{ width: `${barWidth}%` }}
                          />
                        </div>
                      </div>
                    </button>

                    {/* Quick Filter Toggle Button */}
                    <button
                      type="button"
                      onClick={() => onFilterSpecies(item.name, active)}
                      title={active ? T('clearFilter') : T('filterByFish', { name: displayName })}
                      aria-label={active ? T('clearFilter') : T('filterByFish', { name: displayName })}
                      aria-pressed={active}
                      className={clsx(
                        'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition-[border-color,background-color,color] duration-150',
                        active
                          ? 'border-accent bg-accent text-on-accent'
                          : 'border-transparent text-text-muted hover:border-border hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      <Filter className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>

            {hasMore && (
              <button
                type="button"
                onClick={() => setExpanded((prev) => !prev)}
                className="mt-1 inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-canvas/70 py-1.5 text-xs font-medium text-text-secondary transition-[border-color,color,background-color] duration-150 hover:border-border-strong hover:bg-bg-hover hover:text-text-primary"
              >
                {expanded ? (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{T('collapse')}</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{T('expandMore', { n: items.length - DEFAULT_VISIBLE_ROWS })}</span>
                  </>
                )}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
