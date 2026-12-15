import { useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import {
  DEFAULT_FISHING_PROFIT_SETTINGS,
  DEFAULT_STAR_WEIGHTS,
  formatDough,
  normalizeStarWeights,
  STAR_WEIGHT_PRESETS,
  type FishingProfitSettings,
  type RadiantPolicy,
} from '@/utils/fishingProfit';
import { HARVEST_KIND_META, type HarvestKind, type HarvestProfitEstimate } from '@/utils/harvestStats';
import { Segmented } from './ui/FeaturePage';

export interface HarvestProfitCardProps {
  kind: HarvestKind;
  title: string;
  subtitle?: string;
  headerAside?: ReactNode;
  estimate: HarvestProfitEstimate;
  settings: FishingProfitSettings;
  onChangeSettings: (next: FishingProfitSettings) => void;
  emptyHint?: string;
  className?: string;
}

export function HarvestProfitCard({
  kind,
  title,
  subtitle,
  headerAside,
  estimate,
  settings,
  onChangeSettings,
  emptyHint,
  className,
}: HarvestProfitCardProps) {
  const { t, i18n } = useTranslation();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const meta = HARVEST_KIND_META[kind];

  const normalized = normalizeStarWeights(settings.starWeights);
  const pct1 = Math.round(normalized.p1 * 100);
  const pct2 = Math.round(normalized.p2 * 100);
  const pct3 = Math.max(0, 100 - pct1 - pct2);
  const weightSum = settings.starWeights.star1 + settings.starWeights.star2 + settings.starWeights.star3;
  const hasAnyPriced = estimate.pricedCount > 0;

  const totalForShare = Math.max(1, estimate.directWeighted);
  const goldShare = Math.round((estimate.byRarity.gold.directWeighted / totalForShare) * 100);
  const purpleShare = Math.round((estimate.byRarity.purple.directWeighted / totalForShare) * 100);
  const normalShare = hasAnyPriced ? Math.max(0, 100 - goldShare - purpleShare) : 0;

  const updateWeights = (key: 'star1' | 'star2' | 'star3', raw: string) => {
    const parsed = Number(raw);
    const val = Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : 0;
    onChangeSettings({
      ...settings,
      starWeights: { ...settings.starWeights, [key]: val },
    });
  };

  const handleRadiantPolicyChange = (radiantPolicy: RadiantPolicy) => {
    onChangeSettings({ ...settings, radiantPolicy });
  };

  const handleReset = () => {
    onChangeSettings({
      ...DEFAULT_FISHING_PROFIT_SETTINGS,
      starWeights: { ...DEFAULT_STAR_WEIGHTS },
    });
  };

  return (
    <section className={clsx('mp-card shrink-0', className)}>
      <div className="mp-card-head flex-wrap">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <h2 className="mp-card-title">{title}</h2>
          {subtitle && <span className="text-xs text-text-muted">{subtitle}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {headerAside}
          <button
            type="button"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((prev) => !prev)}
            className={clsx(
              'mp-btn mp-btn-sm tabular-nums',
              settingsOpen && '!border-accent !bg-[var(--mp-accent-soft)] !text-accent font-semibold',
            )}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>{t('stats.harvest.profit.toggle', { ratio: `${pct1}:${pct2}:${pct3}` })}</span>
          </button>
        </div>
      </div>

      <div className="p-4 space-y-3">
        {settingsOpen && (
          <div className="rounded-[8px] border border-border bg-bg-canvas p-3.5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-border">
              <span className="font-semibold text-text-primary">{t('stats.harvest.profit.settingsTitle')}</span>
              <button
                type="button"
                onClick={handleReset}
                className="mp-btn mp-btn-sm mp-btn-ghost !h-7 !px-2 !text-xs"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{t('stats.harvest.profit.reset')}</span>
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-text-secondary">
                  {t('stats.harvest.profit.weightsLabel', { p1: pct1, p2: pct2, p3: pct3 })}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {STAR_WEIGHT_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() =>
                        onChangeSettings({
                          ...settings,
                          starWeights: { ...preset.weights },
                        })
                      }
                      className="rounded-md border border-border bg-bg-elevated px-2 py-0.5 text-[11px] text-text-secondary hover:border-accent hover:text-accent"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {(['star1', 'star2', 'star3'] as const).map((field, idx) => (
                  <label key={field} className="flex items-center gap-1.5 rounded-[6px] border border-border bg-bg-elevated px-2 py-1">
                    <span className="text-text-muted shrink-0">{idx + 1}★</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={settings.starWeights[field]}
                      onChange={(e) => updateWeights(field, e.target.value)}
                      className="w-full bg-transparent text-right font-semibold tabular-nums text-text-primary outline-none"
                    />
                  </label>
                ))}
              </div>
              {weightSum <= 0 && (
                <p className="text-[11px] text-warning">{t('stats.harvest.profit.weightsZero')}</p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="font-medium text-text-secondary">{t('stats.harvest.profit.radiantPolicy')}</span>
              <Segmented
                label={t('stats.harvest.profit.radiantPolicy')}
                value={settings.radiantPolicy}
                onChange={handleRadiantPolicyChange}
                options={[
                  ['keep', t('stats.harvest.profit.radiantKeep')],
                  ['sell_star3', t('stats.harvest.profit.radiantSell')],
                ] as const}
              />
            </div>
          </div>
        )}

        {!hasAnyPriced ? (
          <p className="text-xs text-text-muted">
            {emptyHint ?? t(`stats.harvest.kinds.${kind}.profitEmpty`)}
          </p>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-[8px] border border-border bg-bg-canvas p-3">
                <div className="text-xs text-text-muted">{t('stats.harvest.profit.expected', { p1: pct1, p2: pct2, p3: pct3 })}</div>
                <div className="mt-1 flex items-baseline gap-1 text-xl font-bold tabular-nums text-text-primary">
                  <span>≈ {formatDough(estimate.directWeighted)}</span>
                  <span className="text-xs font-medium text-text-secondary">{t('stats.harvest.common.coins')}</span>
                </div>
                <div className="mt-1 text-[11px] text-text-muted tabular-nums">
                  {t('stats.harvest.profit.pricedCount', {
                    n: estimate.pricedCount.toLocaleString(i18n.language),
                    unit: meta.unit,
                  })}
                  {estimate.weightedPerHour !== null &&
                    t('stats.harvest.profit.perHour', { value: formatDough(estimate.weightedPerHour) })}
                </div>
              </div>

              <div className="rounded-[8px] border border-border bg-bg-canvas p-3">
                <div className="text-xs text-text-muted">{t('stats.harvest.profit.range')}</div>
                <div className="mt-1 flex items-baseline gap-1 text-lg font-bold tabular-nums text-text-primary">
                  <span>{formatDough(estimate.directMin)}</span>
                  <span className="text-xs font-normal text-text-muted">~</span>
                  <span>{formatDough(estimate.directMax)}</span>
                  <span className="text-xs font-medium text-text-secondary">{t('stats.harvest.common.coins')}</span>
                </div>
                <div className="mt-1 text-[11px] text-text-muted tabular-nums">
                  {t('stats.harvest.profit.rangeHint')}
                </div>
              </div>

              <div className="rounded-[8px] border border-border bg-bg-canvas p-3">
                <div className="text-xs text-text-muted">{t('stats.harvest.profit.shareTitle')}</div>
                <div className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full bg-border">
                  {goldShare > 0 && (
                    <div
                      className="h-full bg-amber-500"
                      style={{ width: `${goldShare}%` }}
                      title={t('stats.harvest.profit.shareGold', { pct: goldShare })}
                    />
                  )}
                  {purpleShare > 0 && (
                    <div
                      className="h-full bg-purple-500"
                      style={{ width: `${purpleShare}%` }}
                      title={t('stats.harvest.profit.sharePurple', { pct: purpleShare })}
                    />
                  )}
                  {normalShare > 0 && (
                    <div
                      className="h-full bg-slate-400/70"
                      style={{ width: `${normalShare}%` }}
                      title={t('stats.harvest.profit.shareNormal', { pct: normalShare })}
                    />
                  )}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums text-text-muted">
                  <span className="font-semibold text-[#b45309] dark:text-amber-300">{t('stats.harvest.profit.shareGoldShort', { pct: goldShare })}</span>
                  <span className="font-semibold text-[#7c3aed] dark:text-purple-300">{t('stats.harvest.profit.sharePurpleShort', { pct: purpleShare })}</span>
                  <span>{t('stats.harvest.profit.shareNormal', { pct: normalShare })}</span>
                  {estimate.radiantKeptCount > 0 && (
                    <span className="text-[#c026d3] dark:text-fuchsia-300">
                      {t('stats.harvest.profit.radiantKept', { n: estimate.radiantKeptCount, unit: meta.unit })}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
