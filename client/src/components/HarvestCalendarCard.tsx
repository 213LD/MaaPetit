import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import { localizedCreatureName } from '@/utils/handbookCreatures';
import { CalendarDays } from 'lucide-react';
import { SelectDropdown } from './ui/SelectDropdown';
import { type HarvestDayDoc, type HarvestKindMeta } from '@/utils/harvestStats';

/** 周一起始的星期表头；2024-01-01 为周一。 */
function weekdayHeaders(language: string): string[] {
  const formatter = new Intl.DateTimeFormat(language, { weekday: 'narrow', timeZone: 'UTC' });
  return Array.from({ length: 7 }, (_, i) => formatter.format(new Date(Date.UTC(2024, 0, 1 + i))));
}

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
  const { t, i18n } = useTranslation();
  const kind = meta.kind;
  return (
    <section className="mp-card p-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
          <CalendarDays className="h-4 w-4 text-accent" />
          <span>{t('stats.harvest.calendar.title')}</span>
        </div>
        {availableSpecies.length > 0 && (
          <SelectDropdown
            ariaLabel={t(`stats.harvest.kinds.${kind}.filterAria`)}
            value={speciesFilter}
            onChange={onSpeciesFilterChange}
            align="end"
            minMenuWidth={168}
            className="max-w-[168px]"
            triggerClassName="!h-7 !rounded-[6px] !border-border-strong !bg-bg-canvas !px-2 !text-xs !text-text-primary"
            options={[
              { value: 'all', label: t(`stats.harvest.kinds.${kind}.filterAll`) },
              ...availableSpecies.map(([name, qty]) => ({
                value: name,
                label: `${localizedCreatureName(name, i18n.language)} (${qty})`,
              })),
            ]}
          />
        )}
      </div>

      <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-text-muted">
        {weekdayHeaders(i18n.language).map((wd, idx) => (
          <div key={idx} className="py-1">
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
              title={t('stats.harvest.calendar.cellTitle', { day, n: count, unit: meta.unit })}
            >
              <span className="text-xs leading-tight">{Number(day.slice(-2))}</span>
              <span className="text-[10px] leading-tight text-text-secondary">
                {count > 0 ? t('stats.harvest.calendar.cell', { n: count, unit: meta.unit }) : '·'}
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
        <span>{t('stats.harvest.calendar.footer')}</span>
        <span>
          {t('stats.harvest.calendar.monthLine', { gold: monthGold, purple: monthPurple, radiant: monthRadiant })}
        </span>
      </div>
    </section>
  );
}
