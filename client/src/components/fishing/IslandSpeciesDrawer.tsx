import { memo, useMemo, useState } from 'react';
import { Fish, Sparkles } from 'lucide-react';
import clsx from 'clsx';

import { HandbookItemIcon } from '@/components/handbook/HandbookItemIcon';
import {
  splitRadiantOverlaySpecies,
  type FishingOverlayViewModel,
  type OverlayDisplaySpeciesItem,
} from '@/utils/fishingOverlayStats';

type RarityFilter = 'all' | 'radiant' | 'gold' | 'purple';

export interface IslandSpeciesDrawerProps {
  vm: FishingOverlayViewModel;
  isLight: boolean;
  clickThroughLocked: boolean;
  scopeLabel?: string;
  onInteract: () => void;
}

function formatNumber(n: number): string {
  return n.toLocaleString('zh-CN');
}

function formatOneDecimal(n: number): string {
  return Number.isFinite(n) ? n.toFixed(1) : '0.0';
}

function IslandSpeciesRow({
  item,
  isLight,
}: {
  item: OverlayDisplaySpeciesItem;
  isLight: boolean;
}) {
  const ringClass = item.isRadiant
    ? 'ring-fuchsia-400/75 bg-fuchsia-500/20 text-fuchsia-300'
    : item.rarity === 'gold'
      ? 'ring-amber-400/55 bg-amber-400/15 text-amber-300'
      : item.rarity === 'purple'
        ? 'ring-purple-400/50 bg-purple-400/15 text-purple-300'
        : isLight
          ? 'ring-sky-400/35 bg-sky-400/10 text-sky-600'
          : 'ring-sky-300/25 bg-sky-400/10 text-sky-300';

  return (
    <div
      className={clsx(
        'flex items-center justify-between gap-1.5 rounded-[9px] px-1.5 py-[3px] transition-colors',
        item.isRadiant
          ? isLight
            ? 'bg-fuchsia-500/10 ring-1 ring-fuchsia-400/35 hover:bg-fuchsia-500/15'
            : 'bg-fuchsia-500/14 ring-1 ring-fuchsia-400/35 hover:bg-fuchsia-500/20'
          : isLight
            ? 'hover:bg-slate-900/5'
            : 'hover:bg-white/[0.08]',
      )}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <HandbookItemIcon
          name={item.name}
          size={20}
          className={clsx('shrink-0 ring-1 p-0.5 !rounded-[6px]', ringClass)}
          fallbackIcon={<Fish className="h-3 w-3" />}
        />
        {item.isRadiant && (
          <span
            className={clsx(
              'inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-[0.5px] text-[8.5px] font-bold',
              isLight
                ? 'bg-fuchsia-500/18 text-fuchsia-700'
                : 'bg-fuchsia-500/30 text-fuchsia-200',
            )}
          >
            <Sparkles className="h-2 w-2" />
            焕彩
          </span>
        )}
        <span
          className={clsx(
            'truncate text-[10.5px] font-semibold',
            item.isRadiant
              ? isLight
                ? 'text-fuchsia-800'
                : 'text-fuchsia-100'
              : isLight
                ? 'text-slate-800'
                : 'text-slate-100',
          )}
          title={item.isRadiant ? `焕彩 · ${item.name}` : item.name}
        >
          {item.name}
        </span>
      </div>
      <div className="flex items-center gap-1.5 shrink-0 text-[10px] tabular-nums">
        <span
          className={clsx(
            'font-bold',
            item.isRadiant
              ? isLight
                ? 'text-fuchsia-700'
                : 'text-fuchsia-200'
              : isLight
                ? 'text-slate-800'
                : 'text-slate-100',
          )}
        >
          ×{item.count}
        </span>
        <span
          className={clsx(
            'w-[42px] text-right font-semibold',
            isLight ? 'text-amber-700' : 'text-amber-300/95',
          )}
        >
          {item.estimatedRevenue !== null ? `≈${formatNumber(item.estimatedRevenue)}` : '—'}
        </span>
      </div>
    </div>
  );
}

export const IslandSpeciesDrawer = memo(function IslandSpeciesDrawer({
  vm,
  isLight,
  clickThroughLocked,
  scopeLabel = '今日',
  onInteract,
}: IslandSpeciesDrawerProps) {
  const [rarityFilter, setRarityFilter] = useState<RarityFilter>('all');

  // 将炫彩/焕彩鱼与普通同种鱼彻底拆分，避免「1条炫彩 + 10条普通」被合并成「炫彩 ×11」
  const displaySpecies = useMemo(() => splitRadiantOverlaySpecies(vm.species), [vm.species]);

  const separatedCounts = useMemo(() => {
    let radiant = 0;
    let gold = 0;
    let purple = 0;
    let normal = 0;
    for (const row of displaySpecies) {
      if (row.isRadiant) {
        radiant += row.count;
      } else if (row.rarity === 'gold') {
        gold += row.count;
      } else if (row.rarity === 'purple') {
        purple += row.count;
      } else {
        normal += row.count;
      }
    }
    const total = radiant + gold + purple + normal;
    return { radiant, gold, purple, normal, total };
  }, [displaySpecies]);

  const filteredSpecies = useMemo(() => {
    return displaySpecies.filter((item) => {
      if (rarityFilter === 'all') return true;
      if (rarityFilter === 'radiant') return item.isRadiant;
      return !item.isRadiant && item.rarity === rarityFilter;
    });
  }, [displaySpecies, rarityFilter]);

  const barTotal = Math.max(1, separatedCounts.total);
  const radiantPct = (separatedCounts.radiant / barTotal) * 100;
  const goldPct = (separatedCounts.gold / barTotal) * 100;
  const purplePct = (separatedCounts.purple / barTotal) * 100;
  const normalPct = Math.max(0, 100 - radiantPct - goldPct - purplePct);

  return (
    <>
      <div
        className={clsx(
          'rounded-[15px] border px-2.5 py-2 space-y-1.5',
          isLight
            ? 'border-slate-400/25 bg-white/55'
            : 'border-white/12 bg-white/[0.055]',
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <div
            className={clsx(
              'text-[10.5px] font-semibold tabular-nums',
              isLight ? 'text-slate-700' : 'text-slate-200/90',
            )}
          >
            {scopeLabel}渔获鱼种{' '}
            <span className="opacity-70">
              ({vm.speciesCount}种 · {separatedCounts.total}条)
            </span>
          </div>

          <div className="flex items-center gap-1" data-no-drag="true">
            {(
              [
                {
                  key: 'all',
                  label: '全部',
                  activeCls: 'bg-sky-500/20 text-sky-400 border-sky-400/45',
                },
                {
                  key: 'radiant',
                  label: `焕彩${separatedCounts.radiant}`,
                  activeCls: 'bg-fuchsia-500/25 text-fuchsia-300 border-fuchsia-400/50',
                },
                {
                  key: 'gold',
                  label: `金${separatedCounts.gold}`,
                  activeCls: 'bg-amber-400/20 text-amber-300 border-amber-400/45',
                },
                {
                  key: 'purple',
                  label: `紫${separatedCounts.purple}`,
                  activeCls: 'bg-purple-400/20 text-purple-300 border-purple-400/45',
                },
              ] as const
            ).map((pill) => (
              <button
                key={pill.key}
                type="button"
                data-no-drag="true"
                onClick={(e) => {
                  e.stopPropagation();
                  onInteract();
                  setRarityFilter(pill.key);
                }}
                className={clsx(
                  'rounded-full border px-1.5 py-[1px] text-[9.5px] font-bold transition-colors tabular-nums',
                  rarityFilter === pill.key
                    ? pill.activeCls
                    : isLight
                      ? 'border-transparent text-slate-500 hover:bg-slate-900/6'
                      : 'border-transparent text-slate-400 hover:bg-white/10',
                )}
              >
                {pill.label}
              </button>
            ))}
          </div>
        </div>

        {/* 独立拆分的稀有度比例条（焕彩 / 金 / 紫 / 普通 互不重复计数） */}
        <div className="flex h-[5px] w-full overflow-hidden rounded-full bg-slate-500/20">
          {separatedCounts.total > 0 && (
            <>
              {radiantPct > 0 && (
                <div
                  style={{ width: `${Math.max(radiantPct, 2.5)}%` }}
                  className="h-full bg-fuchsia-400"
                />
              )}
              {goldPct > 0 && (
                <div
                  style={{ width: `${Math.max(goldPct, 2)}%` }}
                  className="h-full bg-amber-400"
                />
              )}
              {purplePct > 0 && (
                <div
                  style={{ width: `${Math.max(purplePct, 2)}%` }}
                  className="h-full bg-purple-400"
                />
              )}
              {normalPct > 0 && (
                <div style={{ width: `${normalPct}%` }} className="h-full bg-slate-400/65" />
              )}
            </>
          )}
        </div>

        {/* 严格限高双栏鱼种滚动区（最多 142px 高，不无限拉长） */}
        {filteredSpecies.length > 0 ? (
          <div
            data-no-drag="true"
            onWheel={onInteract}
            className="grid max-h-[142px] grid-cols-2 gap-x-2.5 gap-y-0.5 overflow-y-auto pr-0.5"
          >
            {filteredSpecies.map((sp) => (
              <IslandSpeciesRow key={sp.key} item={sp} isLight={isLight} />
            ))}
          </div>
        ) : (
          <div
            className={clsx(
              'py-4 text-center text-[11px]',
              isLight ? 'text-slate-500' : 'text-slate-400',
            )}
          >
            {displaySpecies.length === 0
              ? `${scopeLabel}暂无上鱼记录，挂机后将自动实时展示`
              : '当前筛选分类下暂无渔获'}
          </div>
        )}
      </div>

      {/* 底部摘要栏：最新上鱼 + 上鱼率/失败汇总 */}
      <div
        className={clsx(
          'flex items-center justify-between gap-2 text-[10px] tabular-nums',
          isLight ? 'text-slate-600' : 'text-slate-400',
        )}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {vm.lastCatch ? (
            <>
              <span
                className={clsx(
                  'rounded px-1 py-[0.5px] text-[9px] font-bold shrink-0',
                  isLight
                    ? 'bg-amber-500/15 text-amber-700'
                    : 'bg-amber-400/20 text-amber-300',
                )}
              >
                最新
              </span>
              <span className="shrink-0">{vm.lastCatch.timeLabel}</span>
              {vm.lastCatch.radiant && (
                <span className="rounded bg-fuchsia-500/25 px-1 py-[0.5px] text-[8.5px] font-bold text-fuchsia-300 shrink-0">
                  焕彩
                </span>
              )}
              <span
                className={clsx(
                  'truncate font-semibold',
                  vm.lastCatch.radiant
                    ? isLight
                      ? 'text-fuchsia-700'
                      : 'text-fuchsia-200'
                    : vm.lastCatch.rarity === 'gold'
                      ? isLight
                        ? 'text-amber-600'
                        : 'text-amber-300'
                      : vm.lastCatch.rarity === 'purple'
                        ? isLight
                          ? 'text-purple-600'
                          : 'text-purple-300'
                        : isLight
                          ? 'text-slate-800'
                          : 'text-slate-100',
                )}
              >
                {vm.lastCatch.name}
              </span>
            </>
          ) : (
            <span>上鱼率 {vm.totalCasts > 0 ? `${formatOneDecimal(vm.catchRatePct)}%` : '—'}</span>
          )}
        </div>

        <div className="shrink-0">
          {clickThroughLocked ? (
            <span className="text-amber-400 font-semibold">已锁穿透(Alt解锁)</span>
          ) : (
            <span>
              上鱼率 {vm.totalCasts > 0 ? `${formatOneDecimal(vm.catchRatePct)}%` : '—'} · 跑鱼{' '}
              {vm.escaped} · 超时 {vm.timeouts}
            </span>
          )}
        </div>
      </div>
    </>
  );
});
