import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { SelectDropdown } from '../ui/SelectDropdown';
import { Check, Compass, Pin, Plus, Scale, Trash2, X } from 'lucide-react';
import { handbookName, matchesHandbookQuery } from '@/utils/handbook';
import {
  creatureAreaFilters,
  creatureById,
  creatures,
  type Creature,
  type CreatureAreaFilter,
} from '@/utils/handbookCreatures';
import { isletById } from '@/utils/handbookStarsea';
import {
  buildTargetPlans,
  comparePlans,
  refreshPlanOwnedStats,
  type CompanionScope,
  type FarmingPlan,
  type PlanSortMode,
} from '@/utils/creaturePlanner';
import { HandbookItemIcon } from './HandbookItemIcon';
import { HandbookChoice, HandbookLink, HandbookSearch, HandbookSection } from './HandbookUI';

interface Props {
  language: string;
  isPage?: boolean;
  area: CreatureAreaFilter;
  onAreaChange: (area: CreatureAreaFilter) => void;
  owned: ReadonlySet<string>;
  targetIds: readonly string[];
  pinnedPlans: readonly FarmingPlan[];
  onToggleTarget: (id: string) => void;
  onClearTargets: () => void;
  onToggleOwned: (id: string) => void;
  onOpenCreature: (id: string) => void;
  onTogglePinPlan: (plan: FarmingPlan) => void;
  onClearPinnedPlans: () => void;
  onJumpToStarsea?: (isletId: string, highlightCreatureId?: string) => void;
}

const SEASON_OPTIONS = ['any', 'spring', 'summer', 'autumn', 'winter'] as const;
const TIME_OPTIONS = ['any', 'day', 'night'] as const;
const WEATHER_OPTIONS = ['any', 'clear', 'rain', 'snow'] as const;
const SCOPE_OPTIONS: readonly CompanionScope[] = ['same-habitat', 'all-kinds'];
const PLAN_SORT_OPTIONS: readonly PlanSortMode[] = ['coverage', 'missing', 'focused', 'rare'];
const DEFAULT_COMPANION_PREVIEW = 10;

const SELECT_CLASS =
  'h-8 rounded-[8px] border border-border bg-bg-elevated px-2.5 text-xs text-text-primary hover:border-border-strong transition-colors';

export function formatPlanTitle(
  plan: FarmingPlan,
  language: string,
  label: (key: string) => string,
): string {
  if (plan.isletId) {
    const islet = isletById.get(plan.isletId);
    const isletName = islet ? handbookName(islet.names, language) : plan.isletId;
    const scopePart = plan.habitat !== 'any'
      ? label(plan.habitat)
      : plan.kind !== 'all'
        ? label(plan.kind)
        : label('all');
    return `${label('starsea')} · ${isletName} · ${scopePart}`;
  }
  const areaLabel = plan.area === 'all'
    ? label('allAreas')
    : plan.area === 'starsea' && plan.starseaScope && plan.starseaScope !== 'any'
      ? label(plan.starseaScope)
      : label(plan.area);
  const scopePart = plan.habitat !== 'any'
    ? label(plan.habitat)
    : plan.kind !== 'all'
      ? label(plan.kind)
      : label('allHabitats');
  return `${areaLabel} · ${scopePart}`;
}

export function formatPlanConditionSummary(
  plan: FarmingPlan,
  label: (key: string) => string,
): string[] {
  const seasonText = plan.seasons.length > 0 ? plan.seasons.map(label).join(' / ') : label('yearRound');
  const timeText = plan.times.includes('all') || plan.times.length === 0
    ? label('allDay')
    : plan.times.map(label).join(' / ');
  const weatherText = plan.weathers.includes('all') || plan.weathers.length === 0
    ? label('anyWeather')
    : plan.weathers.map(label).join(' / ');
  return [seasonText, timeText, weatherText];
}

export function CreaturePlannerPanel({
  language,
  isPage = false,
  area,
  onAreaChange,
  owned,
  targetIds,
  pinnedPlans,
  onToggleTarget,
  onClearTargets,
  onToggleOwned,
  onOpenCreature,
  onTogglePinPlan,
  onClearPinnedPlans,
  onJumpToStarsea,
}: Props) {
  const { t } = useTranslation();
  const label = (value: string) => t(`handbook.labels.${value}`, { defaultValue: value });

  const [targetQuery, setTargetQuery] = useState('');
  const [season, setSeason] = useState('any');
  const [time, setTime] = useState('any');
  const [weather, setWeather] = useState('any');
  const [companionScope, setCompanionScope] = useState<CompanionScope>('same-habitat');
  const [sortBy, setSortBy] = useState<PlanSortMode>('coverage');
  const [onlyMissingCompanions, setOnlyMissingCompanions] = useState(false);
  const [expandedPlanIds, setExpandedPlanIds] = useState<Set<string>>(() => new Set());

  const targetIdSet = useMemo(() => new Set(targetIds), [targetIds]);
  const selectedTargets = useMemo(
    () => targetIds.map((id) => creatureById.get(id)).filter((item): item is Creature => Boolean(item)),
    [targetIds],
  );

  const searchCandidates = useMemo(() => {
    const trimmed = targetQuery.trim();
    const list = trimmed
      ? creatures.filter((item) => matchesHandbookQuery(trimmed, ...Object.values(item.names)))
      : creatures.filter((item) => !owned.has(item.id) && item.rank >= 2);
    return list.slice(0, 12);
  }, [targetQuery, owned]);

  const recommendedPlans = useMemo(
    () => buildTargetPlans({
      targetIds,
      owned,
      area,
      season,
      time,
      weather,
      companionScope,
      sortBy,
      maxPlans: 24,
    }),
    [targetIds, owned, area, season, time, weather, companionScope, sortBy],
  );

  const livePinnedPlans = useMemo(
    () => pinnedPlans.map((plan) => refreshPlanOwnedStats(plan, owned, targetIds.length > 0 ? targetIds : undefined)),
    [pinnedPlans, owned, targetIds],
  );
  const pinnedIdSet = useMemo(() => new Set(livePinnedPlans.map((plan) => plan.id)), [livePinnedPlans]);
  const comparison = useMemo(() => comparePlans(livePinnedPlans), [livePinnedPlans]);

  function toggleExpanded(planId: string) {
    setExpandedPlanIds((previous) => {
      const next = new Set(previous);
      if (next.has(planId)) next.delete(planId);
      else next.add(planId);
      return next;
    });
  }

  return (
    <div className="space-y-4">
      <HandbookSection title={t('handbook.plannerTargetsTitle')}>
        <div className="flex flex-wrap items-center gap-2">
          <HandbookSearch
            value={targetQuery}
            onChange={setTargetQuery}
            placeholder={t('handbook.plannerSearchPlaceholder')}
            className="max-w-none flex-1"
          />
          {selectedTargets.length > 0 && (
            <button type="button" onClick={onClearTargets} className="mp-btn mp-btn-sm">
              <Trash2 size={13} />
              <span>{t('handbook.plannerClearTargets')}</span>
            </button>
          )}
        </div>

        {selectedTargets.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {selectedTargets.map((item) => (
              <span
                key={item.id}
                className="inline-flex items-center gap-1.5 rounded-[8px] border border-accent/45 bg-[var(--mp-selected-bg)] px-2.5 py-1 text-xs text-text-primary"
              >
                <button
                  type="button"
                  onClick={() => onOpenCreature(item.id)}
                  className="inline-flex items-center gap-1.5 text-left hover:underline"
                >
                  <HandbookItemIcon name={item.names['zh-CN']} size={20} />
                  <span className="font-semibold">{handbookName(item.names, language)}</span>
                  <span className="text-text-secondary">
                    {label(item.kind)} · {label(item.habitat)}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onToggleTarget(item.id)}
                  aria-label={`${t('handbook.removeTarget')} · ${handbookName(item.names, language)}`}
                  className="rounded p-0.5 text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                >
                  <X size={13} />
                </button>
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-text-secondary">{t('handbook.plannerNoTargets')}</p>
        )}

        <div className="flex flex-wrap gap-1.5">
          {searchCandidates.map((item) => {
            const active = targetIdSet.has(item.id);
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => onToggleTarget(item.id)}
                className={clsx('mp-dex-chip', active && 'active')}
              >
                <HandbookItemIcon name={item.names['zh-CN']} size={18} />
                <span>{handbookName(item.names, language)}</span>
                <span className="text-[11px] opacity-75">
                  {label(item.habitat)} · {'★'.repeat(item.rank)}
                </span>
                {active ? <Check size={12} /> : <Plus size={12} className="opacity-70" />}
              </button>
            );
          })}
        </div>
      </HandbookSection>

      <HandbookSection title={t('handbook.plannerOptionsTitle')}>
        {!isPage && (
          <HandbookChoice
            value={area}
            onChange={onAreaChange}
            label={label('area')}
            options={creatureAreaFilters.map((value) => ({
              id: value,
              label: value === 'all' ? label('allAreas') : label(value),
            }))}
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <SelectDropdown
            ariaLabel={label('season')}
            value={season}
            onChange={setSeason}
            align="start"
            minMenuWidth={132}
            triggerClassName={SELECT_CLASS}
            options={SEASON_OPTIONS.map((value) => ({
              value,
              label: value === 'any' ? `${label('season')}：${label(value)}` : label(value),
            }))}
          />
          <SelectDropdown
            ariaLabel={label('time')}
            value={time}
            onChange={setTime}
            align="start"
            minMenuWidth={132}
            triggerClassName={SELECT_CLASS}
            options={TIME_OPTIONS.map((value) => ({
              value,
              label: value === 'any' ? `${label('time')}：${label(value)}` : label(value),
            }))}
          />
          <SelectDropdown
            ariaLabel={label('weather')}
            value={weather}
            onChange={setWeather}
            align="start"
            minMenuWidth={132}
            triggerClassName={SELECT_CLASS}
            options={WEATHER_OPTIONS.map((value) => ({
              value,
              label: value === 'any' ? `${label('weather')}：${label(value)}` : label(value),
            }))}
          />
          <SelectDropdown
            ariaLabel={t('handbook.companionScope')}
            value={companionScope}
            onChange={(val) => setCompanionScope(val as CompanionScope)}
            align="start"
            minMenuWidth={148}
            triggerClassName={SELECT_CLASS}
            options={SCOPE_OPTIONS.map((value) => ({
              value,
              label: t(value === 'same-habitat' ? 'handbook.scopeSameHabitat' : 'handbook.scopeAllKinds'),
            }))}
          />
          <SelectDropdown
            ariaLabel={t('handbook.planSort')}
            value={sortBy}
            onChange={(val) => setSortBy(val as PlanSortMode)}
            align="start"
            minMenuWidth={148}
            triggerClassName={SELECT_CLASS}
            options={PLAN_SORT_OPTIONS.map((value) => ({
              value,
              label: t(
                value === 'coverage'
                  ? 'handbook.planSortCoverage'
                  : value === 'missing'
                    ? 'handbook.planSortMissing'
                    : value === 'focused'
                      ? 'handbook.planSortFocused'
                      : 'handbook.planSortRare',
              ),
            }))}
          />
          <label className="ml-auto inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-secondary">
            <input
              type="checkbox"
              checked={onlyMissingCompanions}
              onChange={(event) => setOnlyMissingCompanions(event.target.checked)}
              className="accent-accent"
            />
            <span>{t('handbook.onlyMissingCompanions')}</span>
          </label>
        </div>
      </HandbookSection>

      {livePinnedPlans.length > 0 && (
        <HandbookSection title={t('handbook.compareTitle', { count: livePinnedPlans.length })}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {livePinnedPlans.length < 2 ? (
              <p className="text-xs text-text-secondary">{t('handbook.compareNeedMore')}</p>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-xs text-text-secondary">
                <Scale size={14} className="text-accent" />
                {t('handbook.compareShared', { count: comparison.sharedIds.length })}
              </span>
            )}
            <button type="button" onClick={onClearPinnedPlans} className="mp-btn mp-btn-sm">
              {t('handbook.compareClear')}
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
            {livePinnedPlans.map((plan) => {
              const conditions = formatPlanConditionSummary(plan, label);
              const uniqueIds = comparison.uniqueIdsByPlan[plan.id] ?? [];
              return (
                <article
                  key={plan.id}
                  className="space-y-3 rounded-[8px] border border-border bg-bg-canvas p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h4 className="break-words text-sm font-bold text-text-primary">
                        {formatPlanTitle(plan, language, label)}
                      </h4>
                      <p className="mt-0.5 text-xs text-text-secondary">{conditions.join(' · ')}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onTogglePinPlan(plan)}
                      className="mp-btn mp-btn-sm mp-btn-ghost shrink-0 !h-7 !px-2 text-xs"
                    >
                      {t('handbook.compareRemove')}
                    </button>
                  </div>

                  <dl className="grid grid-cols-2 gap-1.5 text-xs tabular-nums">
                    <div
                      className={clsx(
                        'rounded-[6px] border p-2',
                        livePinnedPlans.length >= 2 &&
                          plan.coveredTargetIds.length === comparison.bestCoveredCount &&
                          plan.coveredTargetIds.length > 0
                          ? 'border-accent/45 bg-[var(--mp-accent-soft)]'
                          : 'border-border bg-bg-elevated',
                      )}
                    >
                      <dt className="text-text-secondary">{t('handbook.compareMetricTargets')}</dt>
                      <dd className="mt-0.5 font-semibold text-text-primary">
                        {plan.coveredTargetIds.length}/{Math.max(targetIds.length, plan.coveredTargetIds.length)}
                      </dd>
                    </div>
                    <div
                      className={clsx(
                        'rounded-[6px] border p-2',
                        livePinnedPlans.length >= 2 && plan.totalCount === comparison.smallestPoolCount
                          ? 'border-success/45 bg-[var(--mp-accent-soft)]'
                          : 'border-border bg-bg-elevated',
                      )}
                    >
                      <dt className="text-text-secondary">{t('handbook.compareMetricPool')}</dt>
                      <dd className="mt-0.5 font-semibold text-text-primary">{plan.totalCount}</dd>
                    </div>
                    <div
                      className={clsx(
                        'rounded-[6px] border p-2',
                        livePinnedPlans.length >= 2 &&
                          plan.companionMissingCount === comparison.bestCompanionMissingCount &&
                          plan.companionMissingCount > 0
                          ? 'border-accent/45 bg-[var(--mp-accent-soft)]'
                          : 'border-border bg-bg-elevated',
                      )}
                    >
                      <dt className="text-text-secondary">{t('handbook.compareMetricMissing')}</dt>
                      <dd className="mt-0.5 font-semibold text-text-primary">{plan.companionMissingCount}</dd>
                    </div>
                    <div
                      className={clsx(
                        'rounded-[6px] border p-2',
                        livePinnedPlans.length >= 2 &&
                          plan.companionRareCount === comparison.bestCompanionRareCount &&
                          plan.companionRareCount > 0
                          ? 'border-accent/45 bg-[var(--mp-accent-soft)]'
                          : 'border-border bg-bg-elevated',
                      )}
                    >
                      <dt className="text-text-secondary">{t('handbook.compareMetricRare')}</dt>
                      <dd className="mt-0.5 font-semibold text-text-primary">{plan.companionRareCount}</dd>
                    </div>
                    <div
                      className={clsx(
                        'col-span-2 rounded-[6px] border p-2',
                        livePinnedPlans.length >= 2 &&
                          plan.avgPrice === comparison.bestAvgPrice &&
                          plan.avgPrice > 0
                          ? 'border-accent/45 bg-[var(--mp-accent-soft)]'
                          : 'border-border bg-bg-elevated',
                      )}
                    >
                      <dt className="text-text-secondary">{t('handbook.compareMetricPrice')}</dt>
                      <dd className="mt-0.5 font-semibold text-text-primary">
                        {t('handbook.planAvgPrice', { price: plan.avgPrice })}
                      </dd>
                    </div>
                  </dl>

                  {livePinnedPlans.length >= 2 && (
                    <div className="space-y-1.5">
                      <p className="text-xs font-medium text-text-secondary">
                        {t('handbook.compareUnique', { count: uniqueIds.length })}
                      </p>
                      <div className="flex flex-wrap gap-1">
                        {uniqueIds.slice(0, 8).map((cid) => {
                          const item = creatureById.get(cid);
                          if (!item) return null;
                          return (
                            <button
                              key={cid}
                              type="button"
                              onClick={() => onOpenCreature(cid)}
                              className={clsx(
                                'mp-pill cursor-pointer hover:brightness-95',
                                owned.has(cid) ? 'neutral' : 'warn',
                              )}
                            >
                              <span>{handbookName(item.names, language)}</span>
                              {item.rank >= 3 && <span>★</span>}
                            </button>
                          );
                        })}
                        {uniqueIds.length > 8 && (
                          <span className="self-center text-xs text-text-muted">+{uniqueIds.length - 8}</span>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </HandbookSection>
      )}

      {selectedTargets.length > 0 && (
        <HandbookSection title={t('handbook.plannerResultsTitle', { count: recommendedPlans.length })}>
          {recommendedPlans.length === 0 ? (
            <p className="text-xs text-text-secondary">{t('handbook.plannerNoPlans')}</p>
          ) : (
            <div className="space-y-3">
              {recommendedPlans.map((plan) => {
                const pinned = pinnedIdSet.has(plan.id);
                const pinDisabled = !pinned && livePinnedPlans.length >= 3;
                const conditions = formatPlanConditionSummary(plan, label);
                const companionItems = plan.companionIds
                  .map((cid) => creatureById.get(cid))
                  .filter((item): item is Creature => Boolean(item))
                  .filter((item) => !onlyMissingCompanions || !owned.has(item.id));
                const expanded = expandedPlanIds.has(plan.id);
                const visibleCompanions = expanded ? companionItems : companionItems.slice(0, DEFAULT_COMPANION_PREVIEW);
                const targetPct = Math.round(plan.targetHitRatio * 100);

                return (
                  <article
                    key={plan.id}
                    className="space-y-3 rounded-[8px] border border-border bg-bg-canvas p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1.5">
                        <h4 className="break-words text-sm font-bold text-text-primary">
                          {formatPlanTitle(plan, language, label)}
                        </h4>
                        <div className="flex flex-wrap gap-1.5">
                          {conditions.map((cond, index) => (
                            <span key={`${plan.id}-cond-${index}`} className="mp-pill neutral">
                              {cond}
                            </span>
                          ))}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {plan.isletId && onJumpToStarsea && (
                          <button
                            type="button"
                            onClick={() => onJumpToStarsea(plan.isletId!, plan.coveredTargetIds[0])}
                            className="mp-btn mp-btn-sm"
                          >
                            <Compass size={13} />
                            <span>{t('handbook.starsea')} ›</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={pinDisabled}
                          title={pinDisabled ? t('handbook.compareLimitHint') : undefined}
                          onClick={() => onTogglePinPlan(plan)}
                          className={clsx(
                            'mp-btn mp-btn-sm',
                            pinned && 'border-accent! bg-[var(--mp-selected-bg)]! text-text-primary font-semibold',
                          )}
                        >
                          <Pin size={13} />
                          <span>{t(pinned ? 'handbook.pinnedToCompare' : 'handbook.pinCurrentScenario')}</span>
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5 tabular-nums">
                      <span className="mp-pill accent font-semibold">
                        {t('handbook.planHitTargets', { covered: plan.coveredTargetIds.length, total: selectedTargets.length })}
                      </span>
                      <span className="mp-pill neutral">
                        {t('handbook.planPoolSize', { count: plan.totalCount })}
                        {targetPct > 0 ? ` · ${t('handbook.planTargetShare', { pct: targetPct })}` : ''}
                      </span>
                      <span className="mp-pill warn">
                        {t('handbook.planCompanionMissing', { count: plan.companionMissingCount })}
                      </span>
                      <span className="mp-pill purple">
                        {t('handbook.planCompanionRare', { count: plan.companionRareCount })}
                      </span>
                      <span className="mp-pill neutral">
                        {t('handbook.planAvgPrice', { price: plan.avgPrice })}
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {plan.coveredTargetIds.map((cid) => {
                        const target = creatureById.get(cid);
                        if (!target) return null;
                        return (
                          <HandbookLink
                            key={cid}
                            icon={target.names['zh-CN']}
                            active
                            onClick={() => onOpenCreature(cid)}
                          >
                            {handbookName(target.names, language)} {owned.has(cid) && '✓'}
                          </HandbookLink>
                        );
                      })}
                    </div>

                    <div className="space-y-2 border-t border-border pt-2.5">
                      <p className="text-xs font-semibold text-text-secondary">
                        {t('handbook.planCompanionsHeading', { count: companionItems.length })}
                      </p>
                      {companionItems.length === 0 ? (
                        <p className="text-xs text-text-muted">{t('handbook.planNoCompanions')}</p>
                      ) : (
                        <>
                          <div className="flex flex-wrap gap-1.5">
                            {visibleCompanions.map((item) => {
                              const isOwned = owned.has(item.id);
                              return (
                                <div
                                  key={item.id}
                                  className={clsx(
                                    'inline-flex items-center gap-1.5 rounded-[8px] border bg-bg-elevated px-2 py-1 text-xs transition-colors',
                                    isOwned
                                      ? 'border-border text-text-secondary'
                                      : 'border-accent/35 text-text-primary',
                                  )}
                                >
                                  <button
                                    type="button"
                                    onClick={() => onOpenCreature(item.id)}
                                    className="inline-flex items-center gap-1.5 hover:underline"
                                  >
                                    <HandbookItemIcon name={item.names['zh-CN']} size={20} />
                                    <span className={clsx(!isOwned && 'font-medium')}>
                                      {handbookName(item.names, language)}
                                    </span>
                                    <span className="text-text-muted">{'★'.repeat(item.rank)}</span>
                                  </button>
                                  <button
                                    type="button"
                                    aria-pressed={isOwned}
                                    aria-label={`${t('handbook.markOwned')} · ${handbookName(item.names, language)}`}
                                    onClick={() => onToggleOwned(item.id)}
                                    className={clsx('mp-dex-check !h-5 !w-5', isOwned && 'on')}
                                  >
                                    <Check size={11} strokeWidth={2.5} />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                          {companionItems.length > DEFAULT_COMPANION_PREVIEW && (
                            <button
                              type="button"
                              onClick={() => toggleExpanded(plan.id)}
                              className="text-xs font-medium text-accent hover:underline"
                            >
                              {expanded
                                ? t('handbook.planCollapseCompanions')
                                : t('handbook.planShowMoreCompanions', { count: companionItems.length })}
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </HandbookSection>
      )}

      <p className="text-xs text-text-muted">{t('handbook.plannerDisclaimer')}</p>
    </div>
  );
}
