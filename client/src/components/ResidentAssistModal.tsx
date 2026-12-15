import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  BookOpen,
  Bug,
  ChevronsUp,
  ClipboardList,
  Compass,
  CookingPot,
  Fish,
  Footprints,
  Gift,
  Hammer,
  Hand,
  MessageSquareMore,
  Music,
  Rabbit,
  RotateCcw,
  Shell,
  Sparkles,
  Utensils,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import {
  getExplorationStatusLabel,
  setExplorationEnabled,
  useExplorationStore,
} from '@/services/explorationService';
import {
  explorationFeatures,
  type ExplorationCategory,
  type ExplorationFeature,
} from '@/types/exploration';
import { SwitchTrack } from './ui/SwitchTrack';

export interface AssistItemMeta {
  key: ExplorationFeature;
  category: ExplorationCategory;
  icon: LucideIcon;
}

export type PickupMode = 'tap' | 'hold' | 'step_forward';
const PICKUP_MODES: readonly PickupMode[] = ['tap', 'hold', 'step_forward'];

export function getResidentAssistMasterPose({
  containerWidth,
  containerHeight,
  anchorX,
  anchorY,
  controlWidth,
  controlHeight,
  enabled,
}: {
  containerWidth: number;
  containerHeight: number;
  anchorX: number;
  anchorY: number;
  controlWidth: number;
  controlHeight: number;
  enabled: boolean;
}) {
  const scale = enabled ? 1 : 1.35;
  const x = enabled ? anchorX : (containerWidth - controlWidth * scale) / 2;
  const y = enabled ? anchorY : (containerHeight - controlHeight * scale) / 2;
  return {
    x: Math.round(x * 1000) / 1000,
    y: Math.round(y * 1000) / 1000,
    scale,
  };
}

export const ASSIST_ITEMS: readonly AssistItemMeta[] = [
  { key: 'AssistDialogue', category: 'explore', icon: MessageSquareMore },
  { key: 'AssistPickup', category: 'explore', icon: Hand },
  { key: 'AssistAutoJump', category: 'explore', icon: ChevronsUp },
  { key: 'AssistAutoSprint', category: 'explore', icon: Rabbit },
  { key: 'AssistAutoEat', category: 'explore', icon: Utensils },
  { key: 'AssistFishing', category: 'activity', icon: Fish },
  { key: 'AssistAutoCatch', category: 'activity', icon: Shell },
  { key: 'AssistAutoBug', category: 'activity', icon: Bug },
  { key: 'AssistHarvestStats', category: 'activity', icon: ClipboardList },
  { key: 'AssistRhythm', category: 'activity', icon: Music },
  { key: 'AssistCooking', category: 'activity', icon: CookingPot },
  { key: 'AssistCrafting', category: 'activity', icon: Hammer },
  { key: 'AssistFootprints', category: 'claim', icon: Footprints },
  { key: 'AssistEncyclopedia', category: 'claim', icon: BookOpen },
];

interface CategoryMeta {
  id: ExplorationCategory;
  icon: LucideIcon;
  badgeTone: string;
  countTone: string;
}

const CATEGORIES: readonly CategoryMeta[] = [
  {
    id: 'explore',
    icon: Compass,
    badgeTone: 'bg-sky-500/16 text-sky-700 dark:text-sky-300',
    countTone: 'bg-sky-500/16 text-sky-700 dark:text-sky-300',
  },
  {
    id: 'activity',
    icon: Fish,
    badgeTone: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
    countTone: 'bg-emerald-500/16 text-emerald-700 dark:text-emerald-300',
  },
  {
    id: 'claim',
    icon: Gift,
    badgeTone: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
    countTone: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
  },
];

export interface ResidentAssistModalProps {
  open: boolean;
  onClose: () => void;
  hotkeyLabel: string;
  /** Desktop sidebar mounts this as a full-bleed page; mobile keeps modal overlay. */
  variant?: 'modal' | 'page';
}

export function ResidentAssistModal({
  open,
  onClose,
  hotkeyLabel,
  variant = 'modal',
}: ResidentAssistModalProps) {
  const { t } = useTranslation();
  const explorationSettings = useAppStore((state) => state.explorationSettings);
  const showAssistDisabledIndicator = useAppStore((state) => state.showAssistDisabledIndicator);
  const pickupModeOption = useAppStore((state) => state.globalOptionValues.AssistPickupMode);
  const pickupMode: PickupMode =
    pickupModeOption?.type === 'select' &&
    (pickupModeOption.caseName === 'hold' || pickupModeOption.caseName === 'step_forward')
      ? pickupModeOption.caseName
      : 'tap';
  const { enabled: assistEnabled, status: assistStatus, error: assistError } =
    useExplorationStore();
  const isPage = variant === 'page';
  const pageRef = useRef<HTMLDivElement>(null);
  const masterSlotRef = useRef<HTMLSpanElement>(null);
  const masterControlRef = useRef<HTMLDivElement>(null);
  const [masterPose, setMasterPose] = useState<ReturnType<
    typeof getResidentAssistMasterPose
  > | null>(null);

  useLayoutEffect(() => {
    if (!open || !isPage) return;
    const updatePose = () => {
      const page = pageRef.current;
      const slot = masterSlotRef.current;
      const control = masterControlRef.current;
      if (!page || !slot || !control) return;
      const pageRect = page.getBoundingClientRect();
      const slotRect = slot.getBoundingClientRect();
      setMasterPose(
        getResidentAssistMasterPose({
          containerWidth: pageRect.width,
          containerHeight: pageRect.height,
          anchorX: slotRect.left - pageRect.left,
          anchorY: slotRect.top - pageRect.top,
          controlWidth: control.offsetWidth,
          controlHeight: control.offsetHeight,
          enabled: assistEnabled,
        }),
      );
    };
    updatePose();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePose) : null;
    if (pageRef.current) observer?.observe(pageRef.current);
    if (masterSlotRef.current) observer?.observe(masterSlotRef.current);
    if (masterControlRef.current) observer?.observe(masterControlRef.current);
    return () => observer?.disconnect();
  }, [open, isPage, assistEnabled]);

  useEffect(() => {
    if (!open || isPage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, isPage, onClose]);

  const selectedCount = useMemo(
    () => ASSIST_ITEMS.filter((item) => !!explorationSettings[item.key]).length,
    [explorationSettings],
  );
  const totalCount = ASSIST_ITEMS.length;

  if (!open) return null;

  const handleSelectPickupMode = (mode: PickupMode) => {
    useAppStore.getState().setGlobalOptionValue('AssistPickupMode', {
      type: 'select',
      caseName: mode,
    });
  };

  const handleToggleFeature = (feature: ExplorationFeature, next: boolean) => {
    const store = useAppStore.getState();
    store.setExplorationFeature(feature, next);
    if (!next && useExplorationStore.getState().enabled) {
      const stillAny = explorationFeatures.some(
        ({ key }) => key !== feature && !!store.explorationSettings[key],
      );
      if (!stillAny) {
        setExplorationEnabled(false);
      }
    }
  };

  const handleToggleMaster = (next: boolean) => {
    if (!next) {
      setExplorationEnabled(false);
      return;
    }
    const store = useAppStore.getState();
    const hasAny = explorationFeatures.some(({ key }) => !!store.explorationSettings[key]);
    if (!hasAny) {
      handleResetDefaults();
    }
    setExplorationEnabled(true);
  };

  const handleToggleCategory = (category: ExplorationCategory, enableAll: boolean) => {
    const store = useAppStore.getState();
    const items = ASSIST_ITEMS.filter((item) => item.category === category);
    for (const item of items) {
      store.setExplorationFeature(item.key, enableAll);
    }
    if (!enableAll && useExplorationStore.getState().enabled) {
      const updated = useAppStore.getState().explorationSettings;
      const stillAny = explorationFeatures.some(({ key }) => !!updated[key]);
      if (!stillAny) {
        setExplorationEnabled(false);
      }
    }
  };

  const handleDisableAll = () => {
    const store = useAppStore.getState();
    for (const item of ASSIST_ITEMS) {
      store.setExplorationFeature(item.key, false);
    }
    if (useExplorationStore.getState().enabled) {
      setExplorationEnabled(false);
    }
  };

  const handleResetDefaults = () => {
    const store = useAppStore.getState();
    for (const feature of explorationFeatures) {
      store.setExplorationFeature(feature.key, feature.defaultValue);
    }
  };

  const headerContent = isPage ? (
    <header className="mp-page-header">
      <div className="mp-page-header-left">
        <h1 className="mp-page-title">{t('redesign.nav.assist')}</h1>
        <span
          className={clsx(
            'mp-pill shrink-0',
            assistEnabled
              ? assistStatus === 'error'
                ? 'mp-pill-warn'
                : 'mp-pill-ok'
              : 'mp-pill-neutral',
          )}
        >
          <span
            className={clsx(
              'h-1.5 w-1.5 rounded-full',
              assistEnabled
                ? assistStatus === 'running'
                  ? 'bg-success animate-pulse'
                  : assistStatus === 'error'
                    ? 'bg-warning'
                    : 'bg-success'
                : 'bg-text-muted/70',
            )}
          />
          <span>
            {getExplorationStatusLabel(assistStatus)} · {selectedCount}/{totalCount}
          </span>
        </span>
      </div>

      <div className="mp-page-header-right">
        <button
          type="button"
          onClick={handleResetDefaults}
          title={t('residentAssist.resetDefaults')}
          className="mp-btn mp-btn-sm mp-header-action"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span className="mp-header-action-label">{t('residentAssist.resetDefaults')}</span>
        </button>
        <button
          type="button"
          onClick={handleDisableAll}
          disabled={selectedCount === 0}
          className="mp-btn mp-btn-sm"
        >
          <span>{t('residentAssist.disableAll')}</span>
        </button>
        <span className="w-px h-4 bg-border-strong mx-0.5 hidden md:inline-block" aria-hidden="true" />
        <span className="hidden md:inline-flex h-8 items-center gap-1.5 text-xs text-text-secondary">
          <kbd className="mp-kbd">{hotkeyLabel}</kbd>
        </span>
        <span
          ref={masterSlotRef}
          aria-hidden="true"
          className="invisible flex items-center gap-4 text-[13px] font-medium whitespace-nowrap"
        >
          <span>{t('residentAssist.masterSwitchLabel')}</span>
          <SwitchTrack checked={assistEnabled} />
        </span>
      </div>
    </header>
  ) : (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-bg-primary/60 px-5 py-3.5">
      <div className="flex min-w-0 items-center gap-3">
        <div
          className={clsx(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors',
            assistEnabled
              ? assistStatus === 'error'
                ? 'bg-warning/15 text-warning'
                : 'bg-accent/15 text-accent'
              : 'bg-bg-tertiary text-text-secondary',
          )}
        >
          <Sparkles className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="text-[15px] font-semibold tracking-tight text-text-primary">
              {t('residentAssist.modalTitle')}
            </h2>
            <span className="mp-kbd">{hotkeyLabel}</span>
            <span
              className={clsx(
                'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-semibold leading-none',
                assistEnabled
                  ? assistStatus === 'running'
                    ? 'bg-accent/18 text-accent'
                    : assistStatus === 'error'
                      ? 'bg-warning/18 text-warning'
                      : 'bg-bg-tertiary text-text-secondary'
                  : 'bg-bg-tertiary text-text-secondary',
              )}
            >
              <span
                className={clsx(
                  'h-1.5 w-1.5 rounded-full',
                  assistEnabled
                    ? assistStatus === 'running'
                      ? 'bg-accent animate-pulse'
                      : assistStatus === 'error'
                        ? 'bg-warning'
                        : 'bg-text-secondary'
                    : 'bg-text-secondary/70',
                )}
              />
              {getExplorationStatusLabel(assistStatus)}
            </span>
          </div>
          <p className="mt-1 text-xs text-text-secondary">
            {t('residentAssist.modalSubtitle', {
              selected: selectedCount,
              total: totalCount,
            })}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2.5">
        <label
          className={clsx(
            'relative flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors',
            assistEnabled
              ? assistStatus === 'error'
                ? 'border-warning/45 bg-warning/12 text-warning'
                : 'border-accent/40 bg-accent/12 text-accent'
              : 'border-border/80 bg-bg-secondary text-text-primary hover:border-accent/35 hover:bg-bg-hover',
            selectedCount === 0 && !assistEnabled && 'opacity-50 cursor-not-allowed',
          )}
          title={t('residentAssist.masterTooltip')}
        >
          <span>{t('residentAssist.masterSwitchLabel')}</span>
          <input
            type="checkbox"
            role="switch"
            className="peer sr-only"
            disabled={selectedCount === 0 && !assistEnabled}
            checked={assistEnabled}
            onChange={(event) => handleToggleMaster(event.target.checked)}
          />
          <SwitchTrack checked={assistEnabled} />
        </label>
        <button
          type="button"
          onClick={onClose}
          className="rounded-xl p-1.5 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
          aria-label={t('residentAssist.closeConfig')}
        >
          <X className="h-5 w-5" />
        </button>
      </div>
    </div>
  );

  const bodyContent = (
    <>
      {headerContent}

      {/* 错误提示栏 */}
      {assistError && (
        <div className="shrink-0 border-b border-warning/30 bg-warning/10 px-5 sm:px-7 py-2 text-xs text-warning">
          {assistError}
        </div>
      )}

      {/* 主体：桌面端 Chapter 8 三张白卡 + 2 列 1px 分割线网格 / 移动端分组卡片 */}
      <div
        className={clsx(
          'flex-1 min-h-0 overflow-y-auto',
          isPage ? 'px-6 py-4' : 'p-4 sm:p-5',
        )}
      >
        <div className={clsx(isPage ? 'w-full space-y-3' : 'space-y-3.5')}>
          {CATEGORIES.map((category) => {
            const GroupIcon = category.icon;
            const items = ASSIST_ITEMS.filter((item) => item.category === category.id);
            const groupSelected = items.filter((item) => !!explorationSettings[item.key]).length;
            const allOn = groupSelected === items.length;
            return (
              <section
                key={category.id}
                className={clsx(
                  isPage
                    ? 'mp-card'
                    : 'rounded-xl border border-border/70 bg-bg-primary/45 p-3.5 space-y-2.5',
                )}
              >
                <div
                  className={clsx(
                    isPage
                      ? 'mp-card-head !py-2.5'
                      : 'flex flex-wrap items-center justify-between gap-2 px-0.5',
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {!isPage && (
                      <span
                        className={clsx(
                          'flex h-6 w-6 shrink-0 items-center justify-center rounded-lg self-center',
                          category.badgeTone,
                        )}
                      >
                        <GroupIcon className="h-3.5 w-3.5" />
                      </span>
                    )}
                    <h2 className="mp-card-title">
                      {t(`residentAssist.groups.${category.id}.title`)}
                    </h2>
                    <span className="hidden truncate text-xs text-text-muted sm:inline">
                      {t(`residentAssist.groups.${category.id}.desc`)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={clsx(
                        'mp-pill',
                        groupSelected > 0 ? 'mp-pill-accent' : 'mp-pill-neutral',
                      )}
                    >
                      {groupSelected}/{items.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleToggleCategory(category.id, !allOn)}
                      className="mp-btn mp-btn-sm mp-btn-ghost !h-7 !px-2 text-xs"
                    >
                      {allOn
                        ? t('residentAssist.disableGroup')
                        : t('residentAssist.enableGroup')}
                    </button>
                  </div>
                </div>

                <div
                  className={clsx(
                    isPage
                      ? 'grid grid-cols-1 md:grid-cols-2'
                      : 'grid grid-cols-1 sm:grid-cols-2 gap-2.5',
                  )}
                >
                  {items.map((item, idx) => {
                    const Icon = item.icon;
                    const checked = !!explorationSettings[item.key];
                    const isLive = assistEnabled && checked;
                    const itemLabel = t(`residentAssist.features.${item.key}.label`);
                    const itemHint = t(`residentAssist.features.${item.key}.hint`);
                    const totalRows = Math.ceil(items.length / 2);
                    const rowIndex = Math.floor(idx / 2);
                    const isLastRow = rowIndex === totalRows - 1;
                    const isLeftCol = idx % 2 === 0;
                    return (
                      <div
                        key={item.key}
                        onClick={() => handleToggleFeature(item.key, !checked)}
                        className={clsx(
                          'relative flex cursor-pointer items-center justify-between gap-3 transition-colors',
                          isPage
                            ? clsx(
                                'px-4 py-2.5',
                                idx < items.length - 1 && 'border-b border-border',
                                isLastRow && 'md:border-b-0',
                                isLeftCol && 'md:border-r md:border-border',
                                checked
                                  ? isLive && assistStatus === 'error'
                                    ? 'bg-warning/10'
                                    : 'bg-[var(--mp-accent-soft)]/50'
                                  : 'bg-bg-elevated hover:bg-bg-hover/50',
                              )
                            : clsx(
                                'items-start rounded-xl border p-3',
                                checked
                                  ? isLive && assistStatus === 'error'
                                    ? 'border-warning/45 bg-warning/10'
                                    : 'border-accent/40 bg-accent/8'
                                  : 'border-border/70 bg-bg-secondary/80 hover:border-border-strong hover:bg-bg-hover/65',
                              ),
                        )}
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          {!isPage && (
                            <div
                              className={clsx(
                                'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                                checked
                                  ? isLive && assistStatus === 'error'
                                    ? 'bg-warning/18 text-warning'
                                    : category.badgeTone
                                  : 'bg-bg-tertiary text-text-secondary',
                              )}
                            >
                              <Icon className="h-4 w-4" />
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={clsx(
                                  'leading-5 text-text-primary',
                                  isPage
                                    ? checked
                                      ? 'text-[13.5px] font-semibold'
                                      : 'text-[13.5px] font-medium'
                                    : 'text-[13px] font-semibold',
                                )}
                              >
                                {itemLabel}
                              </span>
                              {isLive && assistStatus === 'running' && (
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                              )}
                            </div>
                            <p
                              className={clsx(
                                'mt-0.5 text-xs leading-[18px] text-text-muted',
                                isPage && 'line-clamp-2',
                              )}
                              title={itemHint}
                            >
                              {itemHint}
                            </p>
                            {item.key === 'AssistPickup' && (
                              <div
                                className="mt-2 flex flex-wrap gap-1.5"
                                onClick={(event) => event.stopPropagation()}
                              >
                                {PICKUP_MODES.map((mode) => {
                                  const active = pickupMode === mode;
                                  return (
                                    <button
                                      key={mode}
                                      type="button"
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        handleSelectPickupMode(mode);
                                      }}
                                      className={clsx(
                                        'h-6 rounded-full border px-2.5 text-xs font-medium transition-colors',
                                        active
                                          ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent font-semibold'
                                          : 'border-border bg-bg-canvas text-text-secondary hover:border-accent/40 hover:text-text-primary',
                                      )}
                                    >
                                      {t(`residentAssist.features.AssistPickupModes.${mode}`)}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="shrink-0">
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label={itemLabel}
                            className="peer sr-only"
                            checked={checked}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) =>
                              handleToggleFeature(item.key, event.target.checked)
                            }
                          />
                          <SwitchTrack checked={checked} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      </div>

      {/* 弹窗底栏（桌面独立页已将恢复默认/全部关闭放至顶部操作栏） */}
      {!isPage && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-bg-primary/60 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleResetDefaults}
              className="inline-flex items-center gap-1.5 rounded-xl border border-border/80 bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary/90 transition-colors hover:border-accent/45 hover:text-accent"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t('residentAssist.resetDefaults')}
            </button>
            <button
              type="button"
              onClick={handleDisableAll}
              disabled={selectedCount === 0}
              className="rounded-xl border border-border/80 bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary/90 transition-colors hover:border-warning/45 hover:text-warning disabled:opacity-45"
            >
              {t('residentAssist.disableAll')}
            </button>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden text-xs text-text-secondary md:inline">
              {t('residentAssist.expandedSaveHint')}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="mp-btn mp-btn-sm mp-btn-primary"
            >
              {t('residentAssist.done')}
            </button>
          </div>
        </div>
      )}
    </>
  );

  if (isPage) {
    return (
      <div
        ref={pageRef}
        className="mp-assist-page relative flex h-full min-h-0 flex-col bg-bg-canvas"
        data-assist-enabled={assistEnabled}
      >
        <div
          className="mp-assist-page-content relative flex flex-1 min-h-0 flex-col"
          inert={!assistEnabled}
        >
          {bodyContent}
        </div>
        <div className="mp-assist-disabled-scrim" aria-hidden="true" />
        <div
          ref={masterControlRef}
          data-testid="resident-assist-master-switch"
          data-master-placement={assistEnabled ? 'header' : 'center'}
          className="mp-assist-master-switch"
          style={{
            visibility: masterPose ? 'visible' : 'hidden',
            transform: masterPose
              ? `translate3d(${masterPose.x}px, ${masterPose.y}px, 0) scale(${masterPose.scale})`
              : undefined,
          }}
        >
          <label
            className="flex w-full cursor-pointer items-center justify-between gap-4 text-[13px] font-medium text-text-primary whitespace-nowrap"
            title={t('residentAssist.masterTooltip')}
          >
            <span>{t('residentAssist.masterSwitchLabel')}</span>
            <input
              type="checkbox"
              role="switch"
              data-testid="resident-assist-master-input"
              className="peer sr-only"
              checked={assistEnabled}
              onChange={(event) => handleToggleMaster(event.target.checked)}
            />
            <SwitchTrack checked={assistEnabled} />
          </label>
          {!assistEnabled && (
            <label
              className="mp-assist-disabled-indicator-option"
              title={t('settings.showAssistDisabledIndicatorHint')}
            >
              <span>{t('settings.showAssistDisabledIndicator')}</span>
              <input
                type="checkbox"
                role="switch"
                data-testid="assist-disabled-indicator-switch"
                aria-checked={showAssistDisabledIndicator}
                aria-label={t('settings.showAssistDisabledIndicator')}
                className="peer sr-only"
                checked={showAssistDisabledIndicator}
                onChange={(event) =>
                  useAppStore.getState().setShowAssistDisabledIndicator(event.target.checked)
                }
              />
              <SwitchTrack checked={showAssistDisabledIndicator} compact />
            </label>
          )}
        </div>
      </div>
    );
  }

  return createPortal(
    <div
      className="fixed inset-x-0 bottom-0 top-[var(--mp-titlebar-height,0px)] z-[130] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('residentAssist.modalTitle')}
        className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-2xl"
      >
        {bodyContent}
      </div>
    </div>,
    document.body,
  );
}
