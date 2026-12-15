import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { Search } from 'lucide-react';
import {
  calcCatchesPerHour,
  formatDateTime,
  formatDuration,
  RadiantBadge,
} from './FishingReportPanel';
import { HarvestProfitCard } from './HarvestProfitCard';
import { Segmented } from './ui/FeaturePage';
import { raritySortRank, type FishRarity } from '@/utils/fishRarity';
import {
  calcWeightedUnitPrice,
  formatDough,
  formatUnitDough,
  type FishingProfitSettings,
} from '@/utils/fishingProfit';
import {
  estimateHarvestProfit,
  getHarvestSpeciesRarity,
  HARVEST_KIND_META,
  lookupHarvestPriceInfo,
  type HarvestKind,
  type HarvestKindLedger,
} from '@/utils/harvestStats';
import { localizedCreatureName } from '@/utils/handbookCreatures';
import { matchesHandbookQuery } from '@/utils/handbook';

export type HarvestSpeciesRarityFilter = 'all' | 'rare' | 'gold' | 'purple' | 'radiant';
export type HarvestSpeciesSort = 'count' | 'rarity' | 'recent';

function companionDays(firstIso?: string | null, activeDaysCount = 0): number {
  if (!firstIso) return activeDaysCount;
  const start = new Date(firstIso);
  if (Number.isNaN(start.getTime())) return activeDaysCount;
  const diffDays = Math.floor((Date.now() - start.getTime()) / (24 * 3600 * 1000)) + 1;
  return Math.max(1, activeDaysCount, diffDays);
}

export interface HarvestOverviewPanelProps {
  kind: HarvestKind;
  ledger: HarvestKindLedger | undefined;
  loading: boolean;
  hasData: boolean;
  availableDaysCount: number;
  speciesQuery: string;
  onSpeciesQueryChange: (next: string) => void;
  speciesRarityFilter: HarvestSpeciesRarityFilter;
  onSpeciesRarityFilterChange: (next: HarvestSpeciesRarityFilter) => void;
  speciesSort: HarvestSpeciesSort;
  onSpeciesSortChange: (next: HarvestSpeciesSort) => void;
  profitSettings: FishingProfitSettings;
  onChangeProfitSettings: (next: FishingProfitSettings) => void;
  canOpenAssist?: boolean;
  onNavigateAssist?: () => void;
}

export function HarvestOverviewPanel({
  kind,
  ledger,
  loading,
  hasData,
  availableDaysCount,
  speciesQuery,
  onSpeciesQueryChange,
  speciesRarityFilter,
  onSpeciesRarityFilterChange,
  speciesSort,
  onSpeciesSortChange,
  profitSettings,
  onChangeProfitSettings,
  canOpenAssist = false,
  onNavigateAssist,
}: HarvestOverviewPanelProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const meta = HARVEST_KIND_META[kind];
  const kt = (key: string, options?: Record<string, unknown>) => t(`stats.harvest.kinds.${kind}.${key}`, options);
  const fmt = (value: number) => value.toLocaleString(lang);

  const overview = useMemo(() => {
    const tDoc = ledger?.totals;
    const catches = tDoc?.total_catches ?? 0;
    const radiant = tDoc?.total_radiant_catches ?? 0;
    const newCatches = tDoc?.total_new_catches ?? 0;
    const duration = tDoc?.total_duration_secs ?? 0;
    const sessions = tDoc?.total_sessions ?? 0;
    const activeDays = tDoc?.active_days ?? 0;
    const bestCph = tDoc?.best_catches_per_hour ?? 0;
    const avgCph = calcCatchesPerHour(catches, duration);
    const daysWithUser = companionDays(tDoc?.first_recorded_at, activeDays);

    const rows = Object.entries(tDoc?.species ?? {}).map(([name, info]) => ({
      name,
      displayName: localizedCreatureName(name, lang),
      count: info.count ?? 0,
      radiantCount: info.radiant_count ?? 0,
      lastCaughtAt: info.last_caught_at ?? null,
      rarity: getHarvestSpeciesRarity(name, kind, info.rarity) as FishRarity,
    }));

    let goldCount = 0;
    let purpleCount = 0;
    let goldSpecies = 0;
    let purpleSpecies = 0;
    let namedTotal = 0;
    const speciesMap: Record<string, number> = {};
    const rarityMap: Record<string, string> = {};
    const radiantMap: Record<string, number> = {};
    for (const item of rows) {
      namedTotal += item.count;
      if (item.count > 0) speciesMap[item.name] = item.count;
      if (item.rarity !== 'normal') rarityMap[item.name] = item.rarity;
      if (item.radiantCount > 0) radiantMap[item.name] = item.radiantCount;
      if (item.rarity === 'gold') {
        goldCount += item.count;
        goldSpecies += 1;
      } else if (item.rarity === 'purple') {
        purpleCount += item.count;
        purpleSpecies += 1;
      }
    }

    const query = speciesQuery.trim().toLowerCase();
    const filteredRows = rows
      .filter((item) => {
        if (speciesRarityFilter === 'rare' && item.rarity === 'normal') return false;
        if (speciesRarityFilter === 'gold' && item.rarity !== 'gold') return false;
        if (speciesRarityFilter === 'purple' && item.rarity !== 'purple') return false;
        if (speciesRarityFilter === 'radiant' && item.radiantCount <= 0) return false;
        if (
          query &&
          !item.name.toLowerCase().includes(query) &&
          !matchesHandbookQuery(query, item.displayName)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (speciesSort === 'rarity') {
          const ra = raritySortRank(a.rarity);
          const rb = raritySortRank(b.rarity);
          if (ra !== rb) return ra - rb;
        } else if (speciesSort === 'recent') {
          const ta = a.lastCaughtAt ?? '';
          const tb = b.lastCaughtAt ?? '';
          if (tb !== ta) return tb.localeCompare(ta);
        }
        return b.count - a.count || a.displayName.localeCompare(b.displayName, lang);
      });

    const profitEstimate = estimateHarvestProfit(
      kind,
      {
        species: speciesMap,
        speciesRarity: rarityMap,
        radiantSpecies: radiantMap,
        unidentifiedCatches: tDoc?.total_unidentified_catches ?? 0,
        durationSecs: duration,
      },
      profitSettings,
    );

    return {
      catches,
      radiant,
      newCatches,
      duration,
      sessions,
      activeDays,
      daysWithUser,
      bestCph,
      avgCph,
      totalSpecies: rows.length,
      namedTotal,
      goldCount: Math.max(goldCount, tDoc?.total_gold_rarity_catches ?? 0),
      purpleCount: Math.max(purpleCount, tDoc?.total_purple_catches ?? 0),
      goldSpecies,
      purpleSpecies,
      filteredRows,
      profitEstimate,
      hasAny: availableDaysCount > 0 || catches > 0 || sessions > 0,
    };
  }, [
    availableDaysCount,
    kind,
    lang,
    ledger?.totals,
    profitSettings,
    speciesQuery,
    speciesRarityFilter,
    speciesSort,
  ]);

  return (
    <div className="w-full flex flex-col gap-4 shrink-0 lg:flex-1 lg:min-h-0">
      {/* 4 张核心 KPI 白卡（赶海 / 捕虫累计总览） */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 shrink-0">
        <div className="mp-card p-3 sm:p-4 flex flex-col gap-2">
          <span className="text-xs font-medium text-text-muted">{kt('totalHarvest')}</span>
          <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
            <span>{fmt(overview.catches)}</span>
            <span className="text-[13px] font-medium text-text-secondary">{meta.unit}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted tabular-nums">
            <span className="font-semibold text-[#b45309] dark:text-amber-300">
              {t('stats.harvest.common.goldCount', { n: fmt(overview.goldCount) })}
            </span>
            <span>·</span>
            <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
              {t('stats.harvest.common.purpleCount', { n: fmt(overview.purpleCount) })}
            </span>
            <span>·</span>
            <span className="font-semibold text-[#c026d3] dark:text-fuchsia-300">
              {t('stats.harvest.common.radiantCount', { n: fmt(overview.radiant) })}
            </span>
            {overview.newCatches > 0 && (
              <>
                <span>·</span>
                <span>{t('stats.harvest.common.newCount', { n: overview.newCatches })}</span>
              </>
            )}
          </div>
        </div>

        <div className="mp-card p-3 sm:p-4 flex flex-col gap-2">
          <span className="text-xs font-medium text-text-muted">{t('stats.harvest.overview.durationTitle')}</span>
          <div className="text-lg sm:text-2xl font-bold leading-6 sm:leading-7 tabular-nums text-text-primary">
            {formatDuration(overview.duration)}
          </div>
          <div className="text-xs text-text-muted tabular-nums">
            {overview.avgCph > 0
              ? t('stats.harvest.overview.cphLine', {
                  avg: overview.avgCph,
                  unit: meta.unit,
                  best:
                    overview.bestCph > 0
                      ? t('stats.harvest.common.perHour', { value: overview.bestCph, unit: meta.unit })
                      : '—',
                })
              : t('stats.harvest.overview.cphLine', {
                  avg: 0,
                  unit: meta.unit,
                  best: t('stats.harvest.common.perHour', { value: 0, unit: meta.unit }),
                })}
          </div>
        </div>

        <div className="mp-card p-3 sm:p-4 flex flex-col gap-2">
          <span className="text-xs font-medium text-text-muted">{t('stats.harvest.overview.sessionsTitle')}</span>
          <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
            <span>{fmt(overview.sessions)}</span>
            <span className="text-[13px] font-medium text-text-secondary">{t('stats.harvest.overview.sessionsUnit')}</span>
          </div>
          <div className="text-xs text-text-muted tabular-nums">
            {overview.activeDays > 0
              ? t('stats.harvest.overview.daysLine', { days: overview.daysWithUser, active: overview.activeDays })
              : t('stats.harvest.overview.daysLine', { days: 0, active: 0 })}
          </div>
        </div>

        <div className="mp-card p-3 sm:p-4 flex flex-col gap-2">
          <span className="text-xs font-medium text-text-muted">{kt('speciesCollection')}</span>
          <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
            <span>{overview.totalSpecies}</span>
            <span className="text-[13px] font-medium text-text-secondary">{t('stats.harvest.common.speciesUnit')}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted tabular-nums">
            <span className="font-semibold text-[#b45309] dark:text-amber-300">
              {t('stats.harvest.overview.goldSpecies', { n: overview.goldSpecies })}
            </span>
            <span>·</span>
            <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
              {t('stats.harvest.overview.purpleSpecies', { n: overview.purpleSpecies })}
            </span>
            <span>·</span>
            <span>
              {t('stats.harvest.overview.identifiedCount', { n: fmt(overview.namedTotal), unit: meta.unit })}
            </span>
          </div>
        </div>
      </div>

      {!loading && !overview.hasAny ? (
        <section className="flex-1 min-h-56 rounded-[8px] border border-dashed border-border-strong bg-bg-elevated flex flex-col items-center justify-center text-center gap-3 p-8">
          <h2 className="text-base font-bold text-text-primary">{meta.emptyTitle}</h2>
          <p className="text-[13px] leading-5 text-text-muted max-w-[440px]">{meta.emptyHint}</p>
          {canOpenAssist && onNavigateAssist && (
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button type="button" onClick={onNavigateAssist} className="mp-btn mp-btn-sm mp-btn-primary">
                {t('stats.harvest.common.openAssist')}
              </button>
            </div>
          )}
        </section>
      ) : (
        <>
          <HarvestProfitCard
            kind={kind}
            title={kt('totalProfitTitle')}
            estimate={overview.profitEstimate}
            settings={profitSettings}
            onChangeSettings={onChangeProfitSettings}
          />

          <section className="mp-card flex flex-col shrink-0">
            <div className="mp-card-head flex-wrap">
              <h2 className="mp-card-title">{kt('speciesRanking')}</h2>
              <div className="flex flex-wrap items-center gap-2 min-w-0 w-full sm:w-auto">
                <div className="relative w-full sm:w-44">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                  <input
                    type="text"
                    value={speciesQuery}
                    onChange={(e) => onSpeciesQueryChange(e.target.value)}
                    placeholder={kt('searchPlaceholder')}
                    className="w-full h-8 rounded-[8px] border border-border-strong bg-bg-elevated pl-8 pr-2.5 text-xs text-text-primary outline-none focus:border-accent"
                  />
                </div>
                <Segmented
                  label={t('stats.harvest.overview.rarityFilterLabel')}
                  value={speciesRarityFilter}
                  onChange={onSpeciesRarityFilterChange}
                  options={[
                    ['all', t('stats.harvest.overview.filterAll')],
                    ['rare', t('stats.harvest.rarity.rare')],
                    ['gold', t('stats.harvest.rarity.gold')],
                    ['purple', t('stats.harvest.rarity.purple')],
                    ['radiant', t('stats.harvest.rarity.radiant')],
                  ] as const}
                />
                <Segmented
                  label={t('stats.harvest.overview.sortLabel')}
                  value={speciesSort}
                  onChange={onSpeciesSortChange}
                  options={[
                    ['count', t('stats.harvest.overview.sortCount')],
                    ['rarity', t('stats.harvest.overview.sortRarity')],
                    ['recent', t('stats.harvest.overview.sortRecent')],
                  ] as const}
                />
              </div>
            </div>

            {loading && !hasData ? (
              <div className="py-10 text-center text-sm text-text-muted">{t('stats.harvest.common.loading')}</div>
            ) : overview.filteredRows.length === 0 ? (
              <div className="p-8 text-center text-xs text-text-muted">
                {speciesQuery || speciesRarityFilter !== 'all'
                  ? kt('noMatch')
                  : kt('noRecords')}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="mp-table table-fixed w-full min-w-[600px]">
                  <colgroup>
                    <col className="w-[34%]" />
                    <col className="w-[18%]" />
                    <col className="w-[24%]" />
                    <col className="w-[24%]" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th className="!pl-4">{t('stats.harvest.overview.colName')}</th>
                      <th>{t('stats.harvest.overview.colRarity')}</th>
                      <th className="r">{t('stats.harvest.overview.colCount')}</th>
                      <th className="r !pr-4">{t('stats.harvest.overview.colLast')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.filteredRows.map((row) => {
                      const sharePct =
                        overview.namedTotal > 0
                          ? Math.round((row.count / overview.namedTotal) * 1000) / 10
                          : 0;
                      const priceInfo = lookupHarvestPriceInfo(row.name, kind, row.rarity);
                      const unitWeighted = priceInfo
                        ? calcWeightedUnitPrice(priceInfo.sellPrices, profitSettings.starWeights)
                        : null;
                      const rowPriceTitle =
                        priceInfo && unitWeighted !== null
                          ? t('stats.harvest.overview.rowPriceTitle', {
                              name: row.displayName,
                              price: formatUnitDough(unitWeighted),
                              p1: priceInfo.sellPrices[0],
                              p2: priceInfo.sellPrices[1],
                              p3: priceInfo.sellPrices[2],
                              total: formatDough(unitWeighted * row.count),
                            })
                          : undefined;
                      return (
                        <tr key={row.name} title={rowPriceTitle}>
                          <td className="!pl-4">
                            <span className="inline-flex items-center gap-2 font-medium text-text-primary">
                              <span>{row.displayName}</span>
                              <RadiantBadge count={row.radiantCount} />
                            </span>
                          </td>
                          <td>
                            <span
                              className={clsx(
                                'mp-pill',
                                row.rarity === 'gold'
                                  ? 'mp-pill-gold'
                                  : row.rarity === 'purple'
                                    ? 'mp-pill-purple'
                                    : 'mp-pill-neutral',
                              )}
                            >
                              {t(`stats.harvest.rarity.${row.rarity === 'gold' || row.rarity === 'purple' ? row.rarity : 'normal'}`)}
                            </span>
                          </td>
                          <td className="r tabular-nums">
                            <span className="font-semibold text-text-primary">
                              {fmt(row.count)}
                            </span>
                            <span className="inline-block w-12 text-xs text-text-muted ml-2">
                              {sharePct}%
                            </span>
                          </td>
                          <td className="r !pr-4 font-mono text-xs text-text-muted tabular-nums">
                            {formatDateTime(row.lastCaughtAt)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
