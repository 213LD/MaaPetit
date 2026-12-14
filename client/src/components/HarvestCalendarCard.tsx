import clsx from 'clsx';
import { CalendarDays } from 'lucide-react';
import { SelectDropdown } from './ui/SelectDropdown';
import { type HarvestDayDoc, type HarvestKindMeta } from '@/utils/harvestStats';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

export interface HarvestCalendarCardProps {
  meta: HarvestKindMeta;
  daysMap: Record<string, HarvestDayDoc>;
  monthDays: string[];
  leadingEmptyCells: number;
  selectedDay: string;
  todayKey: string;
  speciesFilter: string;
  onSpeciesFilterChange: (next: string) => void;
  availableSpecies: [string, number][];
  maxDayValue: number;
  monthGold: number;
  monthPurple: number;
  monthRadiant: number;
  onSelectedDayChange: (next: string) => void;
}

export function HarvestCalendarCard({
  meta,
  daysMap,
  monthDays,
  leadingEmptyCells,
  selectedDay,
  todayKey,
  speciesFilter,
  onSpeciesFilterChange,
  availableSpecies,
  maxDayValue,
  monthGold,
  monthPurple,
  monthRadiant,
  onSelectedDayChange,
}: HarvestCalendarCardProps) {
  return (
    <section className="mp-card p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
          <CalendarDays className="h-4 w-4 text-accent" />
          <span>月度记录日历</span>
        </div>
        {availableSpecies.length > 0 && (
          <SelectDropdown
            ariaLabel={`筛选${meta.speciesLabel}`}
            value={speciesFilter}
            onChange={onSpeciesFilterChange}
            align="end"
            minMenuWidth={168}
            className="max-w-[168px]"
            triggerClassName="!h-7 !rounded-[6px] !border-border-strong !bg-bg-canvas !px-2 !text-xs !text-text-primary"
            options={[
              { value: 'all', label: `全部${meta.speciesLabel}` },
              ...availableSpecies.map(([name, qty]) => ({
                value: name,
                label: `${name} (${qty})`,
              })),
            ]}
          />
        )}
      </div>

      <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-text-muted">
        {WEEKDAYS.map((wd) => (
          <div key={wd} className="py-1">
            {wd}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-1.5">
        {Array.from({ length: leadingEmptyCells }, (_, idx) => (
          <div key={`pad-${idx}`} className="h-11" />
        ))}
        {monthDays.map((day) => {
          const doc = daysMap[day];
          const count =
            speciesFilter === 'all' ? doc?.summary?.catches ?? 0 : doc?.species?.[speciesFilter] ?? 0;
          const hasRare =
            (doc?.summary?.gold_rarity_catches ?? 0) > 0 || (doc?.summary?.radiant_catches ?? 0) > 0;
          const isSelected = day === selectedDay;
          const isToday = day === todayKey;
          const ratio = maxDayValue > 0 ? count / maxDayValue : 0;
          const heatClass =
            count <= 0
              ? 'bg-bg-canvas/60 text-text-muted'
              : ratio >= 0.7
                ? 'bg-accent/22 text-text-primary font-semibold'
                : ratio >= 0.35
                  ? 'bg-accent/12 text-text-primary'
                  : 'bg-accent/6 text-text-primary';

          return (
            <button
              key={day}
              type="button"
              onClick={() => onSelectedDayChange(day)}
              className={clsx(
                'relative h-11 rounded-[7px] border flex flex-col items-center justify-center transition-colors tabular-nums',
                heatClass,
                isSelected
                  ? 'border-accent ring-1 ring-accent/50'
                  : isToday
                    ? 'border-border-strong'
                    : 'border-transparent hover:border-border-strong',
              )}
              title={`${day}：${count} ${meta.unit}`}
            >
              <span className="text-xs leading-tight">{Number(day.slice(-2))}</span>
              <span className="text-[10px] leading-tight text-text-secondary">
                {count > 0 ? `${count}${meta.unit}` : '·'}
              </span>
              {hasRare && count > 0 && (
                <span
                  className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-amber-500"
                  aria-hidden="true"
                />
              )}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border text-[11px] text-text-muted tabular-nums">
        <span>按 06:00 游戏日统计</span>
        <span>
          本月 金 {monthGold} · 紫 {monthPurple} · 焕彩 {monthRadiant}
        </span>
      </div>
    </section>
  );
}
