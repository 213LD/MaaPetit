import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, MapPin, X } from 'lucide-react';
import clsx from 'clsx';
import { useHandbookProgress } from '@/hooks/useHandbookProgress';
import { handbookName, neighborText } from '@/utils/handbook';
import { creatureById } from '@/utils/handbookCreatures';
import { getCompanions, neighborById } from '@/utils/handbookNeighbors';
import { flowerTargets } from '@/utils/handbookFlowers';
import type { FlowerFamilyId, FlowerColorId } from '@/utils/flowerHybrid';
import {
  filterIslets,
  galaxies,
  getIsletCreatureCount,
  getIsletCreatureGroups,
  getIsletTiers,
  getSimilarIslets,
  isletById,
  isletsForCreature,
  regions,
  starItems,
  starMaps,
  type Islet,
} from '@/utils/handbookStarsea';
import { DialogFrame } from './ui/DialogFrame';
import { useIsMobile } from '@/hooks/useIsMobile';
import { MobileSheet } from './shell/MobileSheet';
import {
  HandbookCard,
  HandbookChoice,
  HandbookLink,
  HandbookModal,
  HandbookProgressPill,
  HandbookSearch,
  HandbookSection,
  handbookControl,
  handbookGrid,
} from './handbook/HandbookUI';
import { HandbookItemIcon } from './handbook/HandbookItemIcon';
import { StarseaMap } from './handbook/StarseaMap';

const IDS = new Set(isletById.keys());
type StarView = 'map' | 'grid' | 'list';

function starseaThumbClass(plus: boolean | undefined, highlighted: boolean) {
  if (highlighted) {
    return 'bg-[var(--mp-accent-soft)] border-[var(--mp-selected-border)]';
  }
  if (plus) {
    return 'bg-[#fff8e6] border-[#f3d796] dark:bg-[rgba(245,177,74,0.14)] dark:border-[rgba(245,177,74,0.38)]';
  }
  return 'bg-[#edf5ff] border-[#c5ddfc] dark:bg-[rgba(96,165,250,0.16)] dark:border-[rgba(96,165,250,0.36)]';
}

interface Props {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  backBanner?: ReactNode;
  initialIsletId?: string | null;
  initialHighlightCreatureId?: string | null;
  jumpSeq?: number;
  onJumpToCreature?: (id: string) => void;
  onJumpToFlower?: (family: FlowerFamilyId, color: FlowerColorId) => void;
  onJumpToNeighbor?: (id: string) => void;
}

type DetailProps = Pick<Props, 'onJumpToCreature' | 'onJumpToFlower' | 'onJumpToNeighbor'> & {
  islet: Islet;
  visited: boolean;
  compact?: boolean;
  hideHeader?: boolean;
  getRegion: (region: string) => string;
  onVisit: () => void;
  onHighlight: (id: string) => void;
  onSelect: (islet: Islet) => void;
  onCloseDrawer?: () => void;
};

function IsletDetails({
  islet,
  visited,
  compact = false,
  hideHeader = false,
  getRegion,
  onVisit,
  onHighlight,
  onSelect,
  onCloseDrawer,
  onJumpToCreature,
  onJumpToFlower,
  onJumpToNeighbor,
}: DetailProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const name = handbookName(islet.names, locale);
  const sectionId = useId();
  const creatureGroups = getIsletCreatureGroups(islet);
  const creatureCount = getIsletCreatureCount(islet);
  const levels = getIsletTiers(islet);
  const companion = getCompanions(islet.type);
  const encounters = islet.neighbors.flatMap((id) => {
    const neighbor = neighborById.get(id);
    return neighbor ? [{ neighbor, hobby: '', rank: 0 }] : [];
  });
  const group = companion.length ? companion : encounters;
  const galaxy = galaxies.find((entry) => entry.id === islet.galaxy);
  const label = (key: string) => t(`handbook.labels.${key}`, { defaultValue: key });
  const goTo = (section: string) =>
    document.getElementById(sectionId + section)?.scrollIntoView({ block: 'nearest' });
  const summaries = [
    { id: 'creatures', label: t('handbook.creatureCount', { count: creatureCount }) },
    { id: 'specialties', label: t('handbook.specialtyCount', { count: islet.specialties.length }) },
    {
      id: 'companions',
      label: group[0]
        ? handbookName(group[0].neighbor.names, locale) + (group[0].hobby ? ' · ' + neighborText(group[0].hobby, locale) : '')
        : t('handbook.companions'),
    },
  ];

  if (compact) {
    return (
      <div className="flex flex-col h-full min-h-0">
        {/* Sticky non-nested Drawer Header (omitted inside MobileSheet where Sheet header carries title/subtitle/action) */}
        {!hideHeader && (
          <header className="shrink-0 flex items-start justify-between gap-2 border-b border-border px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-accent">
                {getRegion(islet.region ?? 'encounter')} · {label(islet.type)}
                {islet.plus ? t('handbook.plusSuffix') : ''}
              </p>
              <h3 className="mt-1 text-base font-bold text-text-primary leading-tight truncate">
                {name}
              </h3>
              {islet.unlockVisits != null && (
                <p className="mt-0.5 text-xs text-text-secondary">
                  {t('handbook.unlockVisits', { count: islet.unlockVisits })}
                </p>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                aria-pressed={visited}
                onClick={onVisit}
                className={clsx(
                  'mp-btn mp-btn-sm',
                  visited &&
                    '!border-success/45 !bg-success/12 !text-success font-semibold',
                )}
              >
                {visited && <Check className="w-3.5 h-3.5 shrink-0" />}
                <span>{t(visited ? 'handbook.visited' : 'handbook.markVisited')}</span>
              </button>
              {onCloseDrawer && (
                <button
                  type="button"
                  onClick={onCloseDrawer}
                  aria-label={t('common.close')}
                  className="mp-icon-btn !w-8 !h-8"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </header>
        )}

        {/* Scrollable flat Drawer Body (zero nested boxes) */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-5">
          {hideHeader && islet.unlockVisits != null && (
            <p className="text-xs text-text-secondary">
              {t('handbook.unlockVisits', { count: islet.unlockVisits })}
            </p>
          )}
          {/* 能遇到的生物 */}
          <section id={sectionId + 'creatures'} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-text-secondary">
                {t('handbook.isletCreatures')}
              </h4>
              <span className="text-xs text-text-muted tabular-nums">
                {t('handbook.creatureCount', { count: creatureCount })}
              </span>
            </div>
            {creatureGroups.map(
              ({ kind, entries }) =>
                entries.length > 0 && (
                  <div key={kind} className="space-y-1.5">
                    {creatureGroups.filter((g) => g.entries.length > 0).length > 1 && (
                      <div className="text-xs font-medium text-text-muted">
                        {label(kind)} ({entries.length})
                      </div>
                    )}
                    <div className="flex flex-col gap-1.5">
                      {entries.map(({ id, creature, names }, index) => (
                        <div
                          key={`${id}-${index}`}
                          data-creature-id={id}
                          className="mp-dex-link-row"
                        >
                          {creature ? (
                            <>
                              <button
                                type="button"
                                onClick={onJumpToCreature ? () => onJumpToCreature(id) : undefined}
                                className="flex items-center gap-2 min-w-0 flex-1 text-left"
                              >
                                <HandbookItemIcon name={creature.names['zh-CN']} size={22} />
                                <span className="font-medium text-text-primary truncate">
                                  {handbookName(creature.names, locale)}
                                </span>
                                {creature.rank === 3 && (
                                  <span className="mp-pill gold shrink-0">{label('gold')}</span>
                                )}
                                {creature.rank === 2 && (
                                  <span className="mp-pill purple shrink-0">{label('purple')}</span>
                                )}
                              </button>
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => onHighlight(id)}
                                  title={`${t('handbook.highlightMap')} · ${t('handbook.otherIslets', {
                                    count: Math.max(0, isletsForCreature(id).length - 1),
                                  })}`}
                                  className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-xs text-text-secondary hover:bg-bg-panel hover:text-accent transition-colors"
                                >
                                  <MapPin className="w-3 h-3 shrink-0" />
                                  <span>{t('handbook.locateOnIslet')}</span>
                                </button>
                                {onJumpToCreature && (
                                  <button
                                    type="button"
                                    onClick={() => onJumpToCreature(id)}
                                    aria-label={handbookName(creature.names, locale)}
                                    className="p-0.5 text-text-muted hover:text-text-primary"
                                  >
                                    <ChevronRight className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            </>
                          ) : (
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              {names && <HandbookItemIcon name={names['zh-CN']} size={22} />}
                              <span className="font-medium text-text-primary truncate">
                                {names ? handbookName(names, locale) : `#${id}`}
                              </span>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ),
            )}
            {creatureCount === 0 && (
              <p className="text-xs text-text-muted">{t('handbook.noResults')}</p>
            )}
          </section>

          {/* 岛屿特产与花卉 */}
          {islet.specialties.length > 0 && (
            <section id={sectionId + 'specialties'} className="space-y-2 pt-3 border-t border-border">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-text-secondary">
                  {t('handbook.specialties')}
                </h4>
                <span className="text-xs text-text-muted tabular-nums">
                  {t('handbook.specialtyCount', { count: islet.specialties.length })}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {islet.specialties.map(({ itemId, kind, link }) => {
                  const item = starItems[itemId];
                  const target = link?.kind === 'flower' ? flowerTargets.get(link.id) : undefined;
                  if (!item) return null;
                  const interactive = Boolean(target && onJumpToFlower);
                  return (
                    <button
                      key={itemId}
                      type="button"
                      disabled={!interactive}
                      onClick={
                        target && onJumpToFlower
                          ? () => onJumpToFlower(target.family, target.color)
                          : undefined
                      }
                      className={clsx(
                        'mp-dex-chip',
                        interactive && 'cursor-pointer hover:border-accent/45',
                        !interactive && 'cursor-default',
                      )}
                    >
                      <HandbookItemIcon name={item['zh-CN']} size={16} />
                      <span>{handbookName(item, locale)}</span>
                      {!target && (
                        <span className="text-text-muted">
                          {label(kind === 'ore' ? 'mineral' : kind)}
                        </span>
                      )}
                      {interactive && <ChevronRight className="w-3.5 h-3.5 text-text-muted" />}
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* 推荐同行友邻 */}
          {group.length > 0 && (
            <section id={sectionId + 'companions'} className="space-y-2 pt-3 border-t border-border">
              <h4 className="text-xs font-semibold text-text-secondary">
                {t('handbook.companions')}
              </h4>
              <div className="flex flex-wrap gap-1.5">
                {group.map(({ neighbor, hobby, rank }) => (
                  <button
                    key={neighbor.id}
                    type="button"
                    onClick={onJumpToNeighbor ? () => onJumpToNeighbor(neighbor.id) : undefined}
                    className={clsx('mp-dex-chip', rank === 2 && 'active')}
                  >
                    <HandbookItemIcon name={neighbor.names['zh-CN']} size={16} rounded />
                    <span>
                      {handbookName(neighbor.names, locale)}
                      {hobby ? ` · ${neighborText(hobby, locale)}` : ''}
                    </span>
                    {onJumpToNeighbor && <ChevronRight className="w-3.5 h-3.5 text-text-muted" />}
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* 相似星屿 */}
          {getSimilarIslets(islet).length > 0 && (
            <section className="space-y-2 pt-3 border-t border-border">
              <h4 className="text-xs font-semibold text-text-secondary">
                {t('handbook.similarIslets')}
              </h4>
              <div className="flex flex-wrap gap-1.5">
                {getSimilarIslets(islet).map(({ islet: candidate, common }) => (
                  <button
                    key={candidate.id}
                    type="button"
                    onClick={() => onSelect(candidate)}
                    className="mp-dex-chip"
                  >
                    <span>{handbookName(candidate.names, locale)}</span>
                    <span className="text-text-muted">· {common}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <section className="space-y-3 rounded-[8px] border border-border bg-bg-elevated p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-accent">
              {getRegion(islet.region ?? 'encounter')} · {label(islet.type)}
              {islet.plus ? ' +' : ''}
            </p>
            <h3 className={compact ? 'text-lg font-bold' : 'text-xl font-bold'}>{name}</h3>
            <p className="text-xs text-text-secondary">
              {islet.names.en} · {islet.names['zh-TW']}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              className={handbookControl}
              aria-pressed={visited}
              onClick={onVisit}
            >
              {t(visited ? 'handbook.visited' : 'handbook.markVisited')}
            </button>
            {onCloseDrawer && (
              <button
                type="button"
                onClick={onCloseDrawer}
                aria-label={t('common.close')}
                className="mp-icon-btn !w-8 !h-8"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
        {islet.unlockVisits != null && (
          <p className="text-xs text-text-secondary">
            {t('handbook.unlockVisits', { count: islet.unlockVisits })}
          </p>
        )}
        <div className={compact ? 'flex flex-wrap gap-1.5' : 'grid grid-cols-1 gap-2 sm:grid-cols-3'}>
          {summaries.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={handbookControl}
              onClick={() => goTo(entry.id)}
            >
              {entry.label} ↓
            </button>
          ))}
        </div>
      </section>

      <HandbookSection id={sectionId + 'creatures'} title={t('handbook.isletCreatures')}>
        {creatureGroups.map(
          ({ kind, entries }) =>
            entries.length > 0 && (
              <div key={kind} className="space-y-2">
                <h4 className="text-xs font-semibold text-text-secondary">
                  {label(kind)} ({entries.length})
                </h4>
                <div className={compact ? 'grid grid-cols-1 gap-2' : 'grid gap-2 sm:grid-cols-2 lg:grid-cols-3'}>
                  {entries.map(({ id, creature, names }, index) => (
                    <article
                      key={`${id}-${index}`}
                      data-creature-id={id}
                      className="min-w-0 space-y-1.5 rounded-[8px] border border-border bg-bg-canvas p-2.5"
                    >
                      {creature ? (
                        <>
                          <HandbookLink
                            icon={creature.names['zh-CN']}
                            onClick={onJumpToCreature && (() => onJumpToCreature(id))}
                          >
                            {handbookName(creature.names, locale)} ›
                          </HandbookLink>
                          <button
                            type="button"
                            className="block text-xs font-medium text-text-secondary hover:text-accent hover:underline"
                            onClick={() => onHighlight(id)}
                          >
                            {t('handbook.highlightMap')} ·{' '}
                            {t('handbook.otherIslets', {
                              count: Math.max(0, isletsForCreature(id).length - 1),
                            })}
                          </button>
                        </>
                      ) : (
                        <>
                          <div className="flex items-center gap-2 text-sm font-semibold text-text-primary">
                            {names && <HandbookItemIcon name={names['zh-CN']} size={28} />}
                            <span className="min-w-0 [overflow-wrap:anywhere]">
                              {names ? handbookName(names, locale) : `#${id}`}
                            </span>
                          </div>
                          <p className="text-xs text-text-secondary">
                            {t('handbook.unlistedCreature', { id })}
                          </p>
                        </>
                      )}
                    </article>
                  ))}
                </div>
              </div>
            ),
        )}
        {creatureCount === 0 && (
          <p className="text-sm text-text-secondary">{t('handbook.noResults')}</p>
        )}
      </HandbookSection>

      <HandbookSection id={sectionId + 'specialties'} title={t('handbook.specialties')}>
        <div className="flex flex-wrap gap-2">
          {islet.specialties.map(({ itemId, kind, link }) => {
            const item = starItems[itemId];
            const target = link?.kind === 'flower' ? flowerTargets.get(link.id) : undefined;
            return (
              item && (
                <HandbookLink
                  key={itemId}
                  icon={item['zh-CN']}
                  onClick={
                    target && onJumpToFlower
                      ? () => onJumpToFlower(target.family, target.color)
                      : undefined
                  }
                >
                  {handbookName(item, locale)} · {label(kind === 'ore' ? 'mineral' : kind)}{' '}
                  {target && ' ›'}
                </HandbookLink>
              )
            );
          })}
        </div>
        {!islet.specialties.length && (
          <p className="text-sm text-text-secondary">{t('handbook.noResults')}</p>
        )}
      </HandbookSection>

      <HandbookSection id={sectionId + 'companions'} title={t('handbook.companions')}>
        <div className="flex flex-wrap gap-2">
          {group.map(({ neighbor, hobby, rank }) => (
            <HandbookLink
              key={neighbor.id}
              icon={neighbor.names['zh-CN']}
              active={rank === 2}
              onClick={onJumpToNeighbor && (() => onJumpToNeighbor(neighbor.id))}
            >
              {handbookName(neighbor.names, locale)} {rank === 2 && '☆'} {hobby && `· ${neighborText(hobby, locale)}`}
            </HandbookLink>
          ))}
        </div>
        {!group.length && <p className="text-sm text-text-secondary">{t('handbook.noResults')}</p>}
      </HandbookSection>

      {levels.length > 0 && (
        <HandbookSection title={t('handbook.isletTiers')}>
          <div className="flex h-2 overflow-hidden rounded-full bg-bg-tertiary" aria-hidden="true">
            {levels.map((pct, index) => (
              <div
                key={index}
                style={{ width: `${pct}%` }}
                className={['bg-accent', 'bg-success', 'bg-warning', 'bg-text-secondary'][index]}
              />
            ))}
          </div>
          <p className="text-xs text-text-secondary">
            {levels.map((pct, index) => t('handbook.isletTier', { tier: index + 1, pct })).join(' · ')}
          </p>
          {islet.levels !== levels && (
            <p className="text-xs text-text-secondary">{t('handbook.isletTierEstimate')}</p>
          )}
        </HandbookSection>
      )}

      <HandbookSection title={t('handbook.similarIslets')}>
        <div className="flex flex-wrap gap-2">
          {getSimilarIslets(islet).map(({ islet: candidate, common }) => (
            <HandbookLink key={candidate.id} onClick={() => onSelect(candidate)}>
              {handbookName(candidate.names, locale)} ·{' '}
              {t('handbook.sharedCreatures', { count: common })}
            </HandbookLink>
          ))}
        </div>
      </HandbookSection>

      {galaxy && (
        <HandbookSection title={handbookName(galaxy.names, locale)}>
          <p className="text-sm font-semibold">
            {galaxy.landform} · {galaxy.tree}
          </p>
          <p className="whitespace-pre-line text-xs text-text-secondary">{galaxy.desc}</p>
        </HandbookSection>
      )}
    </div>
  );
}

export function StarseaWorkbenchModal({
  open,
  onClose,
  navigationBack,
  variant = 'modal',
  backBanner,
  initialIsletId,
  initialHighlightCreatureId,
  jumpSeq,
  ...links
}: Props) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const isPage = variant === 'page';
  const initial = initialIsletId ? isletById.get(initialIsletId) : undefined;
  const [selected, setSelected] = useState<string | null>(initial?.id ?? null);
  const [highlight, setHighlight] = useState(initialHighlightCreatureId ?? null);
  const [region, setRegion] = useState(initial ? initial.region ?? 'encounter' : regions[0].id);
  const [view, setView] = useState<StarView>(
    isPage
      ? initial && !initial.region
        ? 'grid'
        : 'map'
      : initial && !initialHighlightCreatureId
        ? 'grid'
        : 'map',
  );
  const isMobile = useIsMobile();
  const [query, setQuery] = useState('');
  const detailSectionId = useId();
  const { owned, saveFailed, toggle } = useHandbookProgress('maapetit-starsea-visited-v1', IDS, open);

  const lastAppliedJumpSeqRef = useRef<number>(0);
  const initializedModalRef = useRef(false);

  // Sync second/subsequent deep-link targets when Starsea workbench is already mounted
  useEffect(() => {
    if (!open) return;
    if (isPage && jumpSeq !== undefined) {
      if (jumpSeq === 0 || jumpSeq === lastAppliedJumpSeqRef.current) return;
      lastAppliedJumpSeqRef.current = jumpSeq;
    } else if (!isPage) {
      if (initializedModalRef.current) return;
      initializedModalRef.current = true;
    }
    if (initialIsletId) {
      const target = isletById.get(initialIsletId);
      if (target) {
        setQuery('');
        setRegion(target.region ?? 'encounter');
        setSelected(target.id);
        setView(
          isPage
            ? target.region
              ? 'map'
              : 'grid'
            : !initialHighlightCreatureId
              ? 'grid'
              : 'map',
        );
      }
    }
    if (initialHighlightCreatureId !== undefined) {
      if (initialHighlightCreatureId) setQuery('');
      setHighlight(initialHighlightCreatureId ?? null);
      if (initialHighlightCreatureId) setView('map');
    }
  }, [open, isPage, jumpSeq, initialIsletId, initialHighlightCreatureId]);

  // Escape closes non-blocking right drawer in page mode (ignored if a higher blocking modal is active)
  useEffect(() => {
    if (!open || !isPage || !selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      if (document.querySelector('[data-mp-blocking-modal="true"]')) return;
      setSelected(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, isPage, selected]);

  const map = starMaps[region];
  const effectiveView = !map && view === 'map' ? 'grid' : view;
  const visible = filterIslets(region, query);
  const islet = selected ? isletById.get(selected) : undefined;
  const fullRegion = filterIslets(region, '');
  const highlightCreature = highlight ? creatureById.get(highlight) : undefined;
  const highlighted = new Set(
    highlightCreature ? isletsForCreature(highlightCreature.id).map((item) => item.id) : [],
  );
  const detailMode = !isPage && Boolean(islet && effectiveView !== 'map');

  const getRegion = (id: string) => {
    const definition = regions.find((entry) => entry.id === id);
    return definition ? handbookName(definition.names, locale) : t('handbook.encounters');
  };
  const changeRegion = (id: string) => {
    setRegion(id);
    setSelected(null);
    setQuery('');
  };
  const selectIslet = (item: Islet) => {
    setRegion(item.region ?? 'encounter');
    setSelected(item.id);
    setQuery('');
    if (!isPage) {
      requestAnimationFrame(() =>
        document.getElementById(detailSectionId)?.scrollIntoView({ block: 'start' }),
      );
    }
  };
  const showHighlight = (id: string) => {
    setHighlight(id);
    setView('map');
    if (!map) {
      const next = isletsForCreature(id).find((entry) => entry.region);
      if (next) selectIslet(next);
    }
  };

  if (isPage) {
    const regionTabs = [...regions.map((entry) => entry.id), 'encounter'];
    const viewModes = map ? (['map', 'grid', 'list'] as const) : (['grid', 'list'] as const);
    return (
      <HandbookModal
        open={open}
        onClose={onClose}
        variant="page"
        backBanner={backBanner}
        noBodyPadding
        title={t('handbook.starsea')}
        saveFailed={saveFailed}
        headerLeft={
          !isMobile ? (
            <div className="mp-rail" role="tablist" aria-label={t('handbook.labels.area')}>
              <div className="mp-rail-scroll">
                {regionTabs.map((id) => {
                  const active = region === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => changeRegion(id)}
                      className={clsx('mp-rail-tab', active && 'is-active')}
                    >
                      <span>
                        {getRegion(id)} ({filterIslets(id, '').length})
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : undefined
        }
        headerExtra={
          <>
            {!isMobile && (
              <HandbookProgressPill
                label={t('handbook.isletVisitPill', '星屿探访')}
                current={owned.size}
                total={IDS.size}
              />
            )}
            <div className="mp-segmented" role="group" aria-label={t('handbook.layout')}>
              {viewModes.map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={effectiveView === id}
                  onClick={() => {
                    setView(id);
                    setSelected(null);
                  }}
                  className={clsx('mp-segmented-item', effectiveView === id && 'is-active')}
                >
                  {t(`handbook.${id}`)}
                </button>
              ))}
            </div>
          </>
        }
      >
        {isMobile && (
          <div className="shrink-0 border-b border-border bg-bg-canvas px-3 py-2">
            <div className="mp-rail w-full" role="tablist" aria-label={t('handbook.labels.area')}>
              <div className="mp-rail-scroll">
                {regionTabs.map((id) => {
                  const active = region === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => changeRegion(id)}
                      className={clsx('mp-rail-tab', active && 'is-active')}
                    >
                      <span>
                        {getRegion(id)} ({filterIslets(id, '').length})
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left Stage: Search + Region visited count + Option B Map (or Grid/List for encounters) */}
          <div className="flex-1 min-w-0 flex flex-col overflow-y-auto px-3 py-3 md:px-6 md:py-4 gap-3.5">
            <div className="rounded-[10px] border border-border bg-bg-elevated px-3.5 py-2.5 shadow-[var(--mp-card-shadow)] flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2.5 flex-1 min-w-[200px] max-w-[360px]">
                <HandbookSearch
                  value={query}
                  onChange={(value) => {
                    setQuery(value);
                    setSelected(null);
                  }}
                />
              </div>
              <span className="text-xs text-text-muted tabular-nums whitespace-nowrap">
                {t('handbook.visitedCount', {
                  count: fullRegion.filter((item) => owned.has(item.id)).length,
                  total: fullRegion.length,
                })}
              </span>
            </div>

            {highlightCreature && (
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-accent/35 bg-[var(--mp-accent-soft)] px-3 py-2 text-xs">
                <span>
                  {t('handbook.highlighting', {
                    name: handbookName(highlightCreature.names, locale),
                    count: highlighted.size,
                  })}
                </span>
                <button
                  type="button"
                  className={handbookControl}
                  onClick={() => setHighlight(null)}
                >
                  {t('handbook.clear')}
                </button>
              </div>
            )}

            {map && effectiveView === 'map' ? (
              <StarseaMap
                map={map}
                regionId={region}
                name={getRegion(region)}
                stationLabel={t('handbook.station')}
                islets={visible}
                selected={selected}
                visited={owned}
                highlighted={highlighted}
                getName={(item) => handbookName(item.names, locale)}
                getRegion={getRegion}
                onSelect={(id) => setSelected((prev) => (prev === id ? null : id))}
                onGate={changeRegion}
              />
            ) : visible.length ? (
              effectiveView === 'grid' ? (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2 items-stretch" data-starsea-grid="true">
                  {visible.map((item) => {
                    const displayName = handbookName(item.names, locale);
                    const iconName = starItems[item.specialties[0]?.itemId]?.['zh-CN'] ?? item.names['zh-CN'];
                    const isVisited = owned.has(item.id);
                    const isHl = highlighted.has(item.id);
                    const creatureCount = getIsletCreatureCount(item);
                    const typeLabel = isHl
                      ? t('handbook.highlightMap')
                      : t(`handbook.labels.${item.type}`, { defaultValue: item.type });
                    const specialtyNames = item.specialties
                      .slice(0, 2)
                      .map((spec) => {
                        const entry = starItems[spec.itemId];
                        return entry ? handbookName(entry, locale) : '';
                      })
                      .filter(Boolean);

                    return (
                      <div key={item.id} className="relative @container min-w-0 flex flex-col">
                        <button
                          type="button"
                          aria-pressed={isVisited}
                          aria-label={`${t('handbook.markVisited')} · ${displayName}`}
                          title={`${t('handbook.markVisited')} · ${displayName}`}
                          onClick={() => toggle(item.id)}
                          className={clsx(
                            'absolute -top-[7px] -right-[7px] z-20 w-[26px] h-[26px] rounded-full inline-flex items-center justify-center transition-colors cursor-pointer',
                            isVisited
                              ? 'bg-accent text-on-accent shadow-[0_2px_6px_rgba(0,0,0,0.22)]'
                              : 'bg-bg-elevated border border-border text-text-muted hover:border-accent hover:text-text-primary shadow-[0_1px_3px_rgba(15,23,42,0.08)] dark:border-border-strong dark:shadow-[0_2px_6px_rgba(0,0,0,0.35)]',
                          )}
                        >
                          <Check size={14} strokeWidth={2.6} />
                        </button>

                        <article
                          data-starsea-card={item.id}
                          className={clsx(
                            'mp-starsea-aurora flex-1 min-w-0 rounded-[10px] border border-border py-3.5 px-[clamp(14px,5cqi,18px)] shadow-[var(--mp-card-shadow)] flex flex-col gap-3',
                            isHl && '!border-accent ring-1 ring-accent/35',
                          )}
                          onMouseMove={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect();
                            e.currentTarget.style.setProperty('--mx', `${e.clientX - rect.left}px`);
                            e.currentTarget.style.setProperty('--my', `${e.clientY - rect.top}px`);
                          }}
                        >
                          <div className="flex items-start gap-[clamp(16px,5.5cqi,20px)] min-w-0">
                            <div
                              className={clsx(
                                'w-[72px] h-[72px] rounded-[10px] p-1 border shrink-0 inline-flex items-center justify-center overflow-hidden',
                                starseaThumbClass(item.plus, isHl),
                              )}
                            >
                              <HandbookItemIcon name={iconName} size={64} className="!bg-transparent" />
                            </div>
                            <div className="flex-1 min-w-0 min-h-[72px] pt-[1px] flex flex-col gap-[5px]">
                              <button
                                type="button"
                                onClick={() => setSelected(item.id)}
                                className="text-[16px] font-bold leading-[22px] text-text-primary pr-3.5 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
                              >
                                {displayName}
                              </button>
                              <div className="flex items-center gap-1 whitespace-nowrap overflow-hidden">
                                <span
                                  className={clsx(
                                    'inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] text-[11px] leading-[15px] shrink-0',
                                    isHl
                                      ? 'bg-[var(--mp-accent-soft)] text-accent font-semibold'
                                      : 'bg-bg-panel text-text-secondary font-medium',
                                  )}
                                >
                                  {typeLabel}
                                </span>
                                {item.plus && (
                                  <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-[#fff8e6] text-[#925c0b] dark:bg-[rgba(245,177,74,0.14)] dark:text-[#f7ca7c] text-[11px] leading-[15px] font-semibold shrink-0">
                                    {t('handbook.advancedIslet')}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1 min-h-[18px] whitespace-nowrap overflow-hidden">
                                {specialtyNames.length > 0 ? (
                                  specialtyNames.map((specName) => (
                                    <span
                                      key={specName}
                                      className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] border border-border/80 bg-bg-canvas/80 text-[11px] leading-[15px] text-text-secondary truncate max-w-[110px]"
                                    >
                                      {specName}
                                    </span>
                                  ))
                                ) : (
                                  <span className="text-[11.5px] text-text-muted truncate">
                                    {getRegion(item.region ?? 'encounter')}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="mt-auto pt-[9px] border-t border-border/60 flex flex-col gap-2">
                            <div className="flex items-center justify-between gap-2 text-[11.5px] leading-4 text-text-secondary tabular-nums">
                              <span className="font-semibold text-text-primary">
                                {t('handbook.creatureCount', { count: creatureCount })}
                              </span>
                              <span
                                className={clsx(
                                  'inline-flex items-center h-6 px-2 rounded-[4px] text-[11.5px] font-semibold shrink-0',
                                  isVisited
                                    ? 'bg-success/15 text-success'
                                    : 'bg-bg-panel text-text-muted font-medium',
                                )}
                              >
                                {isVisited ? t('handbook.visited') : t('handbook.notVisited')}
                              </span>
                            </div>

                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                              <div
                                className="h-full rounded-full transition-all duration-300"
                                style={{
                                  width: isVisited ? '100%' : '18%',
                                  background: isVisited
                                    ? 'var(--color-success, #10b981)'
                                    : 'linear-gradient(90deg, var(--color-accent), #a855f7)',
                                }}
                              />
                            </div>
                          </div>
                        </article>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="@container w-full" data-starsea-list-stage="true">
                  <div className="hidden @[940px]:grid @[940px]:grid-cols-[262px_minmax(0,1fr)_110px_92px_38px] @[1120px]:grid-cols-[292px_minmax(0,1fr)_124px_104px_40px] @[1400px]:grid-cols-[332px_minmax(0,1fr)_140px_116px_44px] items-center gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5 px-3.5 @[1120px]:px-4 @[1400px]:px-5 pt-0.5 pb-1.5 text-[11px] font-semibold text-text-muted">
                    <span>{t('handbook.starsea')}</span>
                    <span>{t('handbook.specialties')}</span>
                    <span className="text-right">{t('handbook.creatures')}</span>
                    <span className="text-right">{t('handbook.starseaColStatus')}</span>
                    <span className="text-center">{t('handbook.visited')}</span>
                  </div>
                  <div className="flex flex-col gap-3.5 @[940px]:gap-2 pt-2 pr-2 @[940px]:pt-0 @[940px]:pr-0">
                    {visible.map((item) => {
                      const displayName = handbookName(item.names, locale);
                      const iconName = starItems[item.specialties[0]?.itemId]?.['zh-CN'] ?? item.names['zh-CN'];
                      const isVisited = owned.has(item.id);
                      const isHl = highlighted.has(item.id);
                      const creatureCount = getIsletCreatureCount(item);
                      const typeLabel = isHl
                        ? t('handbook.highlightMap')
                        : t(`handbook.labels.${item.type}`, { defaultValue: item.type });
                      const specialtyNames = item.specialties
                        .slice(0, 3)
                        .map((spec) => {
                          const entry = starItems[spec.itemId];
                          return entry ? handbookName(entry, locale) : '';
                        })
                        .filter(Boolean);
                      const checkBtnClass = clsx(
                        'w-[26px] h-[26px] rounded-full inline-flex items-center justify-center shrink-0 transition-colors cursor-pointer',
                        isVisited
                          ? 'bg-accent text-on-accent shadow-[0_2px_6px_rgba(0,0,0,0.22)]'
                          : 'bg-bg-elevated border border-border text-text-muted hover:border-accent hover:text-text-primary shadow-[0_1px_3px_rgba(15,23,42,0.08)] dark:border-border-strong dark:shadow-[0_2px_6px_rgba(0,0,0,0.35)]',
                      );

                      return (
                        <article
                          key={item.id}
                          data-starsea-list-row={item.id}
                          className={clsx(
                            'relative min-w-0 rounded-[10px] border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors py-3.5 px-4 @[940px]:py-2.5 @[940px]:px-3.5 @[1120px]:px-4 @[1400px]:px-5 flex flex-col gap-3 @[940px]:grid @[940px]:grid-cols-[262px_minmax(0,1fr)_110px_92px_38px] @[1120px]:grid-cols-[292px_minmax(0,1fr)_124px_104px_40px] @[1400px]:grid-cols-[332px_minmax(0,1fr)_140px_116px_44px] @[940px]:items-center @[940px]:gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5',
                            isHl && '!border-accent ring-1 ring-accent/35',
                          )}
                        >
                          <button
                            type="button"
                            aria-pressed={isVisited}
                            aria-label={`${t('handbook.markVisited')} · ${displayName}`}
                            title={`${t('handbook.markVisited')} · ${displayName}`}
                            onClick={() => toggle(item.id)}
                            className={clsx(checkBtnClass, 'absolute -top-[7px] -right-[7px] z-10 @[940px]:hidden')}
                          >
                            <Check size={14} strokeWidth={2.6} />
                          </button>

                          <div className="flex items-start gap-4 @[940px]:gap-3 min-w-0">
                            <div
                              className={clsx(
                                'w-[72px] h-[72px] rounded-[10px] p-1 @[940px]:w-[50px] @[940px]:h-[50px] @[1120px]:w-[54px] @[1120px]:h-[54px] @[1400px]:w-[58px] @[1400px]:h-[58px] @[940px]:rounded-[9px] @[940px]:p-[3px] shrink-0 border inline-flex items-center justify-center overflow-hidden',
                                starseaThumbClass(item.plus, isHl),
                              )}
                            >
                              <HandbookItemIcon name={iconName} size={64} className="!w-full !h-full !bg-transparent" />
                            </div>
                            <div className="flex-1 min-w-0 pt-[1px] flex flex-col gap-[5px]">
                              <button
                                type="button"
                                onClick={() => setSelected(item.id)}
                                className="text-[16px] @[940px]:text-[15px] font-bold leading-[22px] @[940px]:leading-5 text-text-primary pr-3.5 @[940px]:pr-0 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
                              >
                                {displayName}
                              </button>
                              <div className="flex flex-wrap items-center gap-1">
                                <span
                                  className={clsx(
                                    'inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] text-[11px] leading-[15px]',
                                    isHl
                                      ? 'bg-[var(--mp-accent-soft)] text-accent font-semibold'
                                      : 'bg-bg-panel text-text-secondary font-medium',
                                  )}
                                >
                                  {typeLabel}
                                </span>
                                {item.plus && (
                                  <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-[#fff8e6] text-[#925c0b] dark:bg-[rgba(245,177,74,0.14)] dark:text-[#f7ca7c] text-[11px] leading-[15px] font-semibold">
                                    {t('handbook.advancedIslet')}
                                  </span>
                                )}
                              </div>
                              {specialtyNames.length > 0 && (
                                <div
                                  data-starsea-l2-specs={item.id}
                                  className="flex @[940px]:hidden flex-wrap items-center gap-1"
                                >
                                  {specialtyNames.slice(0, 2).map((specName) => (
                                    <span
                                      key={specName}
                                      className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] border border-border/80 bg-bg-canvas/80 text-[11px] leading-[15px] text-text-secondary truncate max-w-[110px]"
                                    >
                                      {specName}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="hidden @[940px]:flex items-center flex-wrap gap-1.5 min-w-0">
                            {specialtyNames.length > 0 ? (
                              specialtyNames.map((specName) => (
                                <span
                                  key={specName}
                                  className="inline-flex items-center h-6 px-2 rounded-[4px] border border-border bg-bg-canvas text-[11.5px] font-medium text-text-primary whitespace-nowrap"
                                >
                                  {specName}
                                </span>
                              ))
                            ) : (
                              <span className="text-[11.5px] text-text-muted">—</span>
                            )}
                          </div>

                          <div className="hidden @[940px]:block text-right text-[12.5px] font-semibold text-text-primary tabular-nums whitespace-nowrap">
                            {t('handbook.creatureCount', { count: creatureCount })}
                          </div>

                          <div className="hidden @[940px]:flex justify-end">
                            <span
                              className={clsx(
                                'inline-flex items-center h-6 px-2 rounded-[4px] text-[11.5px] whitespace-nowrap',
                                isVisited
                                  ? 'bg-success/15 text-success font-semibold'
                                  : 'bg-bg-panel text-text-muted font-medium',
                              )}
                            >
                              {isVisited ? t('handbook.visited') : t('handbook.notVisited')}
                            </span>
                          </div>

                          <div className="hidden @[940px]:flex items-center justify-end relative z-10">
                            <button
                              type="button"
                              aria-pressed={isVisited}
                              aria-label={`${t('handbook.markVisited')} · ${displayName}`}
                              title={`${t('handbook.markVisited')} · ${displayName}`}
                              onClick={() => toggle(item.id)}
                              className={checkBtnClass}
                            >
                              <Check size={14} strokeWidth={2.6} />
                            </button>
                          </div>

                          <div className="mt-auto pt-[9px] border-t border-border/60 flex @[940px]:hidden items-center justify-between gap-2 text-[11.5px] leading-4 text-text-secondary tabular-nums">
                            <span className="font-semibold text-text-primary">
                              {t('handbook.creatureCount', { count: creatureCount })}
                            </span>
                            <span
                              className={clsx(
                                'inline-flex items-center h-6 px-2 rounded-[4px] text-[11.5px] shrink-0',
                                isVisited
                                  ? 'bg-success/15 text-success font-semibold'
                                  : 'bg-bg-panel text-text-muted font-medium',
                              )}
                            >
                              {isVisited ? t('handbook.visited') : t('handbook.notVisited')}
                            </span>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </div>
              )
            ) : (
              <div className="flex-1 min-h-[200px] flex items-center justify-center rounded-[8px] border border-dashed border-border bg-bg-elevated text-sm text-text-secondary">
                {t('handbook.noResults')}
              </div>
            )}
          </div>

          {/* Non-blocking right compact data-only drawer on desktop; Mobile uses bottom MobileSheet so star map stays full-width */}
          {!isMobile && map && effectiveView === 'map' && islet && (
            <aside
              aria-label={handbookName(islet.names, locale)}
              className="w-[360px] max-w-[42vw] shrink-0 border-l border-border bg-bg-elevated flex flex-col overflow-hidden"
            >
              <IsletDetails
                key={islet.id}
                islet={islet}
                visited={owned.has(islet.id)}
                compact
                getRegion={getRegion}
                onVisit={() => toggle(islet.id)}
                onSelect={selectIslet}
                onHighlight={showHighlight}
                onCloseDrawer={() => setSelected(null)}
                {...links}
              />
            </aside>
          )}
        </div>

        {/* Mobile bottom sheet for all islet details (unified single-layer header + body) */}
        {isMobile && islet && (
          <MobileSheet
            open
            onClose={() => setSelected(null)}
            title={handbookName(islet.names, locale)}
            subtitle={
              <span className="font-semibold text-accent">
                {getRegion(islet.region ?? 'encounter')} ·{' '}
                {t(`handbook.labels.${islet.type}`, { defaultValue: islet.type })}
                {islet.plus ? t('handbook.plusSuffix') : ''}
              </span>
            }
            headerRight={
              <button
                type="button"
                aria-pressed={owned.has(islet.id)}
                onClick={() => toggle(islet.id)}
                className={clsx(
                  'mp-btn mp-btn-sm',
                  owned.has(islet.id) &&
                    '!border-success/45 !bg-success/12 !text-success font-semibold',
                )}
              >
                {owned.has(islet.id) && <Check className="w-3.5 h-3.5 shrink-0" />}
                <span>{t(owned.has(islet.id) ? 'handbook.visited' : 'handbook.markVisited')}</span>
              </button>
            }
            maxHeight="72dvh"
            bodyClassName="overflow-hidden"
          >
            <IsletDetails
              key={islet.id}
              islet={islet}
              visited={owned.has(islet.id)}
              compact
              hideHeader
              getRegion={getRegion}
              onVisit={() => toggle(islet.id)}
              onSelect={selectIslet}
              onHighlight={showHighlight}
              {...links}
            />
          </MobileSheet>
        )}

        {/* Centered DialogFrame for Desktop Grid/List/Encounter islet details */}
        {!isMobile && effectiveView !== 'map' && islet && (
          <DialogFrame
            open
            onClose={() => setSelected(null)}
            title={handbookName(islet.names, locale)}
            width={760}
            closeLabel={t('common.close')}
          >
            <IsletDetails
              key={islet.id}
              islet={islet}
              visited={owned.has(islet.id)}
              getRegion={getRegion}
              onVisit={() => toggle(islet.id)}
              onSelect={selectIslet}
              onHighlight={showHighlight}
              {...links}
            />
          </DialogFrame>
        )}
      </HandbookModal>
    );
  }

  // Modal fallback (preserves 100% of upstream modal/test behavior)
  return (
    <HandbookModal
      open={open}
      onClose={onClose}
      navigationBack={navigationBack}
      onBack={selected ? () => setSelected(null) : undefined}
      title={t('handbook.starsea')}
      saveFailed={saveFailed}
    >
      <div className="space-y-4">
        {!detailMode && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <HandbookSearch
                value={query}
                onChange={(value) => {
                  setQuery(value);
                  setSelected(null);
                }}
              />
              <HandbookChoice
                value={effectiveView}
                label={t('handbook.layout')}
                onChange={(next) => {
                  setView(next);
                  setSelected(null);
                }}
                options={(map ? (['map', 'grid', 'list'] as const) : (['grid', 'list'] as const)).map(
                  (id) => ({ id, label: t(`handbook.${id}`) }),
                )}
              />
            </div>
            <HandbookChoice
              value={region}
              onChange={changeRegion}
              label={t('handbook.labels.area')}
              options={[...regions.map((entry) => entry.id), 'encounter'].map((id) => ({
                id,
                label: `${getRegion(id)} (${filterIslets(id, '').length})`,
              }))}
            />
            <p className="text-sm text-text-secondary">
              {t('handbook.visitedCount', {
                count: fullRegion.filter((item) => owned.has(item.id)).length,
                total: fullRegion.length,
              })}
            </p>
          </>
        )}
        {highlightCreature && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-accent/10 p-3 text-sm">
            {t('handbook.highlighting', {
              name: handbookName(highlightCreature.names, locale),
              count: highlighted.size,
            })}
            <button type="button" className={handbookControl} onClick={() => setHighlight(null)}>
              {t('handbook.clear')}
            </button>
          </div>
        )}
        {!detailMode &&
          (map && effectiveView === 'map' ? (
            <>
              {!map.verified && (
                <p className="text-sm text-text-secondary">{t('handbook.coordinatesPending')}</p>
              )}
              <StarseaMap
                map={map}
                regionId={region}
                name={getRegion(region)}
                stationLabel={t('handbook.station')}
                islets={visible}
                selected={selected}
                visited={owned}
                highlighted={highlighted}
                getName={(item) => handbookName(item.names, locale)}
                getRegion={getRegion}
                onSelect={(id) => {
                  setSelected(id);
                  requestAnimationFrame(() =>
                    document.getElementById(detailSectionId)?.scrollIntoView({ block: 'nearest' }),
                  );
                }}
                onGate={changeRegion}
              />
            </>
          ) : (
            <div className={effectiveView === 'grid' ? handbookGrid : 'space-y-2'}>
              {visible.map((item) => (
                <HandbookCard
                  key={item.id}
                  name={handbookName(item.names, locale)}
                  icon={starItems[item.specialties[0]?.itemId]?.['zh-CN'] ?? item.names['zh-CN']}
                  layout={effectiveView === 'list' ? 'list' : 'grid'}
                  badge={
                    highlighted.has(item.id)
                      ? t('handbook.highlightMap')
                      : t(`handbook.labels.${item.type}`, { defaultValue: item.type })
                  }
                  subtitle={t('handbook.creatureCount', { count: getIsletCreatureCount(item) })}
                  onOpen={() => setSelected(item.id)}
                  mark={{
                    checked: owned.has(item.id),
                    label: `${t('handbook.markVisited')} · ${handbookName(item.names, locale)}`,
                    onToggle: () => toggle(item.id),
                  }}
                />
              ))}
            </div>
          ))}
        {!detailMode && !visible.length && (
          <p className="text-sm text-text-secondary">{t('handbook.noResults')}</p>
        )}
        {islet && (
          <div id={detailSectionId}>
            <IsletDetails
              key={islet.id}
              islet={islet}
              visited={owned.has(islet.id)}
              getRegion={getRegion}
              onVisit={() => toggle(islet.id)}
              onSelect={selectIslet}
              onHighlight={showHighlight}
              {...links}
            />
          </div>
        )}
      </div>
    </HandbookModal>
  );
}
