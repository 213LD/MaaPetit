import { useState, type ReactNode } from 'react';
import clsx from 'clsx';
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
            <span>
              {pct1}:{pct2}:{pct3} · 直卖估价
            </span>
          </button>
        </div>
      </div>

      <div className="p-4 space-y-3">
        {settingsOpen && (
          <div className="rounded-[8px] border border-border bg-bg-canvas p-3.5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-border">
              <span className="font-semibold text-text-primary">收益估算参数（与渔获估算共用并自动保存）</span>
              <button
                type="button"
                onClick={handleReset}
                className="mp-btn mp-btn-sm mp-btn-ghost !h-7 !px-2 !text-xs"
              >
                <RotateCcw className="h-3 w-3" />
                <span>恢复默认</span>
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-text-secondary">
                  1★ / 2★ / 3★ 回收占比（当前归一化 {pct1}% / {pct2}% / {pct3}%）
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
                <p className="text-[11px] text-warning">权重之和为 0，已自动按默认 65/30/5 归一化估算。</p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="font-medium text-text-secondary">焕彩个体处理</span>
              <Segmented
                label="焕彩个体处理"
                value={settings.radiantPolicy}
                onChange={handleRadiantPolicyChange}
                options={
                  [
                    ['keep', '保留不计变现'],
                    ['sell_star3', '按 3★ 价直卖'],
                  ] as const
                }
              />
            </div>
          </div>
        )}

        {!hasAnyPriced ? (
          <p className="text-xs text-text-muted">
            {emptyHint ?? `暂无可估价的${meta.speciesLabel}记录，开启常驻收获统计后将自动按图鉴回收价估算碎钱。`}
          </p>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-[8px] border border-border bg-bg-canvas p-3">
                <div className="text-xs text-text-muted">期望直卖收益（{pct1}/{pct2}/{pct3}）</div>
                <div className="mt-1 flex items-baseline gap-1 text-xl font-bold tabular-nums text-text-primary">
                  <span>≈ {formatDough(estimate.directWeighted)}</span>
                  <span className="text-xs font-medium text-text-secondary">碎钱</span>
                </div>
                <div className="mt-1 text-[11px] text-text-muted tabular-nums">
                  已估价 {estimate.pricedCount.toLocaleString('zh-CN')} {meta.unit}
                  {estimate.weightedPerHour !== null && ` · 约 ${formatDough(estimate.weightedPerHour)}/时`}
                </div>
              </div>

              <div className="rounded-[8px] border border-border bg-bg-canvas p-3">
                <div className="text-xs text-text-muted">1★ 保底 — 3★ 上限区间</div>
                <div className="mt-1 flex items-baseline gap-1 text-lg font-bold tabular-nums text-text-primary">
                  <span>{formatDough(estimate.directMin)}</span>
                  <span className="text-xs font-normal text-text-muted">~</span>
                  <span>{formatDough(estimate.directMax)}</span>
                  <span className="text-xs font-medium text-text-secondary">碎钱</span>
                </div>
                <div className="mt-1 text-[11px] text-text-muted tabular-nums">
                  按图鉴 1★ / 2★ / 3★ 三档回收价计算
                </div>
              </div>

              <div className="rounded-[8px] border border-border bg-bg-canvas p-3">
                <div className="text-xs text-text-muted">品质收益占比</div>
                <div className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full bg-border">
                  {goldShare > 0 && (
                    <div
                      className="h-full bg-amber-500"
                      style={{ width: `${goldShare}%` }}
                      title={`金色 ${goldShare}%`}
                    />
                  )}
                  {purpleShare > 0 && (
                    <div
                      className="h-full bg-purple-500"
                      style={{ width: `${purpleShare}%` }}
                      title={`紫色 ${purpleShare}%`}
                    />
                  )}
                  {normalShare > 0 && (
                    <div
                      className="h-full bg-slate-400/70"
                      style={{ width: `${normalShare}%` }}
                      title={`普通 ${normalShare}%`}
                    />
                  )}
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums text-text-muted">
                  <span className="font-semibold text-[#b45309] dark:text-amber-300">金 {goldShare}%</span>
                  <span className="font-semibold text-[#7c3aed] dark:text-purple-300">紫 {purpleShare}%</span>
                  <span>普通 {normalShare}%</span>
                  {estimate.radiantKeptCount > 0 && (
                    <span className="text-[#c026d3] dark:text-fuchsia-300">
                      · 保留焕彩 {estimate.radiantKeptCount} {meta.unit}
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
