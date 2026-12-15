import { migrateSharedTab } from '@/utils/spotFishingMigration';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Download,
  FileText,
  History,
  Minus,
  Pencil,
  Plus,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { GAME_ICONS } from '@/assets/gameIcons';
import { useAppStore } from '@/stores/appStore';
import {
  generateId,
  initializeAllOptionValues,
  isBackgroundModeEnabled,
  isTaskBackgroundAllowed,
  isTaskCompatible,
  sanitizeOptionValues,
} from '@/stores/helpers';
import { TaskList, AddTaskPanel, LogsPanel } from '@/components';
import { EmptyInstanceGuide } from '@/components/TaskList';
import { TaskDetailPanel } from '@/components/TaskItem';
import { ContextMenu, useContextMenu, type MenuItem } from '@/components/ContextMenu';
import {
  FlowTabCloseController,
  getFlowTabCloseVisualState,
  INITIAL_FLOW_TAB_CLOSE_SNAPSHOT,
  type FlowTabCloseSnapshot,
} from '@/components/shell/flowTabCloseState';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { getInterfaceLangKey } from '@/i18n';
import { resolveI18nText } from '@/services/contentResolver';
import { isTaskAvailable } from '@/utils/developerTasks';
import { decryptPasswordOptionValues } from '@/utils/passwordOptionValues';
import { stripPlaintextSecretsForDegradedImport } from '@/utils/lockedSecrets';
import {
  exportFileWithToast,
  exportWithToast,
  getImportErrorType,
  importTabConfigFromClipboard,
  importTabConfigFromFile,
} from '@/utils/tabExportImport';
import { getAllMxuSpecialTasks, getAllMxuSpecialTasksOptions } from '@/types/specialTasks';
import type { SavedTask } from '@/types/config';
import type { PresetItem } from '@/types/interface';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useShell } from './ShellContext';
import { MobileNavTrigger } from './MobileNavTrigger';
import { MobileSheet } from './MobileSheet';

const LazyRecentlyClosedPanel = lazy(async () => {
  const module = await import('@/components/RecentlyClosedPanel');
  return { default: module.RecentlyClosedPanel };
});

const QUEUE_WIDTH_STORAGE_KEY = 'maapetit-queue-width-v2';
const LOGS_HEIGHT_STORAGE_KEY = 'maapetit-logs-height-v2';
const DEFAULT_QUEUE_WIDTH = 320;
const MIN_QUEUE_WIDTH = 260;
const MAX_QUEUE_WIDTH = 440;
const DEFAULT_LOGS_HEIGHT = 256;
const MIN_LOGS_HEIGHT = 160;
const MAX_LOGS_HEIGHT = 480;

function readStoredPx(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, Math.round(parsed)));
  } catch {
    return fallback;
  }
}

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export interface TabRailScrollCalcInput {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  itemLeft: number;
  itemWidth: number;
  padding?: number;
}

/** Compute the target horizontal scrollLeft to bring a flow tab fully into view inside the rail. */
export function computeTabRailScrollLeftForItem({
  scrollLeft,
  clientWidth,
  scrollWidth,
  itemLeft,
  itemWidth,
  padding = 12,
}: TabRailScrollCalcInput): number {
  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  if (maxScroll <= 0 || clientWidth <= 0 || itemWidth <= 0) {
    return 0;
  }
  const current = Math.max(0, Math.min(maxScroll, scrollLeft));
  const itemRight = itemLeft + itemWidth;
  if (itemLeft < current) {
    return Math.max(0, Math.min(maxScroll, itemLeft - padding));
  }
  if (itemRight > current + clientWidth) {
    return Math.max(0, Math.min(maxScroll, itemRight - clientWidth + padding));
  }
  return current;
}

/** Translate vertical mouse-wheel deltas into horizontal scroll offsets when the rail overflows. */
export function computeTabRailWheelScrollDelta(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
): number {
  if (deltaY === 0) return 0;
  if (deltaX !== 0 && Math.abs(deltaX) >= Math.abs(deltaY)) return 0;
  const scale = deltaMode === 1 ? 24 : deltaMode === 2 ? 160 : 1;
  return deltaY * scale;
}

export interface FlowTabCloseState {
  openInstanceCount: number;
  isRunning: boolean;
  isEditing: boolean;
  isClosing: boolean;
}

/** Whether a desktop flow tab can be closed without stopping or losing the last flow. */
export function canCloseFlowTab({
  openInstanceCount,
  isRunning,
  isEditing,
  isClosing,
}: FlowTabCloseState): boolean {
  return openInstanceCount > 1 && !isRunning && !isEditing && !isClosing;
}

export interface FlowQuickPickItem {
  id: string;
  name: string;
  isRunning: boolean;
}

export interface FlowQuickPickMenuProps {
  instances: FlowQuickPickItem[];
  activeInstanceId: string | null | undefined;
  closingTabIds: string[];
  closeLabel: string;
  onSelect: (id: string) => void;
  onCloseInstance: (inst: FlowQuickPickItem) => void;
  onContextMenu?: (e: React.MouseEvent, id: string) => void;
}

export function FlowQuickPickMenu({
  instances,
  activeInstanceId,
  closingTabIds,
  closeLabel,
  onSelect,
  onCloseInstance,
  onContextMenu,
}: FlowQuickPickMenuProps) {
  const closingSet = useMemo(() => new Set(closingTabIds), [closingTabIds]);
  const openCount = useMemo(
    () => instances.filter((item) => !closingSet.has(item.id)).length,
    [instances, closingSet],
  );

  return (
    <>
      {instances.map((inst) => {
        const active = inst.id === activeInstanceId;
        const isClosing = closingSet.has(inst.id);
        const canClose = openCount > 1 && !inst.isRunning && !isClosing;
        return (
          <div
            key={inst.id}
            onMouseDown={(e) => {
              if (e.button === 1 && canClose) e.preventDefault();
            }}
            onContextMenu={onContextMenu ? (e) => onContextMenu(e, inst.id) : undefined}
            onAuxClick={(e) => {
              if (e.button !== 1 || !canClose) return;
              e.preventDefault();
              e.stopPropagation();
              onCloseInstance(inst);
            }}
            className={clsx(
              'group w-full h-8 px-1 rounded-[6px] transition-colors flex items-center gap-1',
              active
                ? 'bg-[var(--mp-selected-bg)] text-accent font-semibold'
                : 'text-text-primary hover:bg-bg-hover',
              isClosing && 'opacity-50 pointer-events-none',
            )}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => onSelect(inst.id)}
              className="flex-1 min-w-0 h-full px-1.5 text-left text-[13px] flex items-center gap-2 rounded-[4px]"
            >
              {inst.isRunning && (
                <span className="w-1.5 h-1.5 rounded-full bg-accent task-running-indicator shrink-0" />
              )}
              <span className="flex-1 truncate">{inst.name}</span>
              {active && <Check className="w-3.5 h-3.5 shrink-0" />}
            </button>
            {canClose && (
              <button
                type="button"
                data-testid={`quick-pick-close-${inst.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseInstance(inst);
                }}
                aria-label={`${closeLabel} ${inst.name}`}
                title={closeLabel}
                className="w-6 h-6 rounded-[4px] inline-flex items-center justify-center text-text-muted hover:text-error hover:bg-error/10 transition-colors shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

/** Persist per-instance run start timestamps globally across route switches and unmounted periods. */
const instanceRunStartedAt = new Map<string, number>();

function syncInstanceRunTimestamps(instances: Array<{ id: string; isRunning: boolean }>) {
  const runningIds = new Set<string>();
  for (const inst of instances) {
    if (inst.isRunning) {
      runningIds.add(inst.id);
      if (!instanceRunStartedAt.has(inst.id)) {
        instanceRunStartedAt.set(inst.id, Date.now());
      }
    } else {
      instanceRunStartedAt.delete(inst.id);
    }
  }
  for (const id of Array.from(instanceRunStartedAt.keys())) {
    if (!runningIds.has(id)) {
      instanceRunStartedAt.delete(id);
    }
  }
}

syncInstanceRunTimestamps(useAppStore.getState().instances);
useAppStore.subscribe((state) => state.instances, syncInstanceRunTimestamps);

type CloseConfirmData = { ids: string[]; name?: string } | null;

function resolvePresetIcon(preset: PresetItem): string {
  const name = preset.name.toLowerCase();
  const icon = preset.icon?.toLowerCase();
  if (name.includes('daily') || icon === 'gift') return GAME_ICONS.gift;
  if (name.includes('bazaar') || name.includes('bridge')) return GAME_ICONS.starsea;
  if (name.includes('fish') || icon === 'fish' || icon === 'compass') return GAME_ICONS.fish;
  if (name.includes('cook')) return GAME_ICONS.dish;
  if (name.includes('crop') || name.includes('market')) return GAME_ICONS.wheat;
  if (name.includes('flower')) return GAME_ICONS.flower;
  return GAME_ICONS.plan;
}

export function DesktopMainWorkspace() {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const {
    showAddTaskPanel,
    setShowAddTaskPanel,
    toggleAddTaskPanel,
    setToolbarSlotEl,
    getSelectedTaskId,
    setSelectedTaskId,
    logsOpen,
    setLogsOpen,
    toggleLogs,
  } = useShell();

  const {
    activeInstanceId,
    instances,
    instanceTaskRunStatus,
    projectInterface,
    interfaceTranslations,
    language,
    selectedController,
    selectedResource,
    setSelectedController,
    setSelectedResource,
    globalOptionValues,
    selectAllTasks,
    setActiveInstance,
    createInstance,
    applyPreset,
    renameInstance,
    duplicateInstance,
    reorderInstances,
    updateInstance,
    startTabCloseAnimation,
    closingTabIds,
    confirmBeforeDelete,
    recentlyClosed,
    devMode,
  } = useAppStore(
    useShallow((state) => ({
      activeInstanceId: state.activeInstanceId,
      instances: state.instances,
      instanceTaskRunStatus: state.instanceTaskRunStatus,
      projectInterface: state.projectInterface,
      interfaceTranslations: state.interfaceTranslations,
      language: state.language,
      selectedController: state.selectedController,
      selectedResource: state.selectedResource,
      setSelectedController: state.setSelectedController,
      setSelectedResource: state.setSelectedResource,
      globalOptionValues: state.globalOptionValues,
      selectAllTasks: state.selectAllTasks,
      setActiveInstance: state.setActiveInstance,
      createInstance: state.createInstance,
      applyPreset: state.applyPreset,
      renameInstance: state.renameInstance,
      duplicateInstance: state.duplicateInstance,
      reorderInstances: state.reorderInstances,
      updateInstance: state.updateInstance,
      startTabCloseAnimation: state.startTabCloseAnimation,
      closingTabIds: state.closingTabIds,
      confirmBeforeDelete: state.confirmBeforeDelete,
      recentlyClosed: state.recentlyClosed,
      devMode: state.devMode,
    })),
  );

  const activeInstance = useMemo(
    () => instances.find((i) => i.id === activeInstanceId) ?? instances[0] ?? null,
    [instances, activeInstanceId],
  );
  const closingTabSet = useMemo(() => new Set(closingTabIds), [closingTabIds]);
  const openInstanceCount = instances.filter((instance) => !closingTabSet.has(instance.id)).length;

  const langKey = getInterfaceLangKey(language);
  const translations = interfaceTranslations[langKey];

  // Instance tab rail overflow, quick-pick, inline rename, add-flow dropdown & recently closed popover
  const tabRailRef = useRef<HTMLDivElement>(null);
  const tabItemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [splitContainerEl, setSplitContainerEl] = useState<HTMLDivElement | null>(null);
  const addFlowBtnRef = useRef<HTMLButtonElement>(null);
  const addFlowMenuRef = useRef<HTMLDivElement>(null);
  const quickPickBtnRef = useRef<HTMLButtonElement>(null);
  const quickPickMenuRef = useRef<HTMLDivElement>(null);
  const recentBtnRef = useRef<HTMLButtonElement>(null);

  const [railOverflow, setRailOverflow] = useState(false);
  const [railFadeLeft, setRailFadeLeft] = useState(false);
  const [railFadeRight, setRailFadeRight] = useState(false);
  const [addFlowOpen, setAddFlowOpen] = useState(false);
  const [addFlowPos, setAddFlowPos] = useState({ top: 56, left: 200 });
  const [quickPickOpen, setQuickPickOpen] = useState(false);
  const [quickPickPos, setQuickPickPos] = useState({ top: 56, left: 200 });
  const [showRecentlyClosed, setShowRecentlyClosed] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [mobileFlowSheetOpen, setMobileFlowSheetOpen] = useState(false);
  const [closeConfirm, setCloseConfirm] = useState<CloseConfirmData>(null);
  const { state: menuState, show: showMenu, hide: hideMenu } = useContextMenu();

  const closableFlowTabIds = useMemo(() => {
    if (isMobile) return new Set<string>();
    const ids = new Set<string>();
    for (const item of instances) {
      if (
        canCloseFlowTab({
          openInstanceCount,
          isRunning: item.isRunning,
          isEditing: editingId === item.id,
          isClosing: closingTabSet.has(item.id),
        })
      ) {
        ids.add(item.id);
      }
    }
    return ids;
  }, [isMobile, instances, openInstanceCount, closingTabSet, editingId]);

  const currentActiveFlowId = activeInstance?.id ?? null;
  const flowTabCloseContextRef = useRef({
    activeId: currentActiveFlowId,
    closableIds: closableFlowTabIds,
  });

  const [flowTabCloseSnapshot, setFlowTabCloseSnapshot] = useState<FlowTabCloseSnapshot>(
    INITIAL_FLOW_TAB_CLOSE_SNAPSHOT,
  );
  const flowTabCloseControllerRef = useRef<FlowTabCloseController | null>(null);
  if (!flowTabCloseControllerRef.current) {
    flowTabCloseControllerRef.current = new FlowTabCloseController(
      () => flowTabCloseContextRef.current,
      setFlowTabCloseSnapshot,
    );
  }
  const prevActiveFlowIdRef = useRef<string | null>(currentActiveFlowId);

  useLayoutEffect(() => {
    flowTabCloseContextRef.current = {
      activeId: currentActiveFlowId,
      closableIds: closableFlowTabIds,
    };
    const controller = flowTabCloseControllerRef.current;
    if (!controller) return;
    const prevId = prevActiveFlowIdRef.current;
    if (prevId !== currentActiveFlowId) {
      prevActiveFlowIdRef.current = currentActiveFlowId;
      controller.handleActiveChange(prevId, currentActiveFlowId);
    }
    controller.syncContext();
  }, [currentActiveFlowId, closableFlowTabIds]);

  useEffect(() => {
    const controller = flowTabCloseControllerRef.current;
    return () => {
      controller?.dispose();
    };
  }, []);

  // Clear breakpoint-specific popovers/sheets/context menu/inline edit when crossing the 768px threshold
  useEffect(() => {
    setAddFlowOpen(false);
    setQuickPickOpen(false);
    setMobileFlowSheetOpen(false);
    setEditingId(null);
    hideMenu();
  }, [isMobile, hideMenu]);

  // Resizable Queue width (260–440px clamped to available width) & Logs drawer height (160–min(480px, 60vh))
  const [queueWidth, setQueueWidth] = useState(() =>
    readStoredPx(QUEUE_WIDTH_STORAGE_KEY, DEFAULT_QUEUE_WIDTH, MIN_QUEUE_WIDTH, MAX_QUEUE_WIDTH),
  );
  const [logsHeight, setLogsHeight] = useState(() =>
    readStoredPx(LOGS_HEIGHT_STORAGE_KEY, DEFAULT_LOGS_HEIGHT, MIN_LOGS_HEIGHT, MAX_LOGS_HEIGHT),
  );
  const [containerWidth, setContainerWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const [narrowPane, setNarrowPane] = useState<'queue' | 'detail'>('queue');

  const isNarrowSplit = isMobile || containerWidth < 680;
  const maxAllowedQueueWidth = Math.max(
    MIN_QUEUE_WIDTH,
    Math.min(MAX_QUEUE_WIDTH, containerWidth - 280),
  );
  const effectiveQueueWidth = Math.max(
    MIN_QUEUE_WIDTH,
    Math.min(queueWidth, maxAllowedQueueWidth),
  );

  // Measure split container width for responsive clamping (re-subscribes when transitioning 0 <-> 1+ flows)
  useEffect(() => {
    const el = splitContainerEl;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && Number.isFinite(width)) setContainerWidth(Math.round(width));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [splitContainerEl]);

  // In narrow split mode, automatically switch to detail pane when AddTaskPanel opens (e.g. Onboarding step 5)
  useEffect(() => {
    if (showAddTaskPanel && isNarrowSplit) {
      setNarrowPane('detail');
    }
  }, [showAddTaskPanel, isNarrowSplit]);

  // Measure horizontal tab rail overflow
  const updateRailFade = useCallback(() => {
    const el = tabRailRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 4;
    setRailOverflow(overflow);
    setRailFadeLeft(overflow && el.scrollLeft > 4);
    setRailFadeRight(overflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  const tabLayoutSignature = useMemo(
    () => instances.map((inst) => `${inst.id}:${inst.name}:${inst.isRunning ? 1 : 0}`).join('\u0001'),
    [instances],
  );

  useEffect(() => {
    if (isMobile) return;
    updateRailFade();
    const rafId = window.requestAnimationFrame(updateRailFade);
    const el = tabRailRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return () => window.cancelAnimationFrame(rafId);
    }
    const ro = new ResizeObserver(updateRailFade);
    ro.observe(el);
    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [tabLayoutSignature, isMobile, updateRailFade]);

  // Close the overflow quick-pick dropdown once all flow tabs fit inside the rail again
  useEffect(() => {
    if (!railOverflow && quickPickOpen) {
      setQuickPickOpen(false);
    }
  }, [railOverflow, quickPickOpen]);

  // Support vertical mouse-wheel scrolling along the horizontal flow tab rail
  useEffect(() => {
    if (isMobile || instances.length === 0) return;
    const el = tabRailRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 1) return;
      const delta = computeTabRailWheelScrollDelta(event.deltaX, event.deltaY, event.deltaMode);
      if (delta === 0) return;
      event.preventDefault();
      const nextScrollLeft = Math.max(0, Math.min(maxScroll, el.scrollLeft + delta));
      if (nextScrollLeft !== el.scrollLeft) {
        el.scrollLeft = nextScrollLeft;
        updateRailFade();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isMobile, instances.length, updateRailFade]);

  // Ensure a flow tab (and its close button) scrolls fully into view inside the rail
  const scrollTabIntoView = useCallback(
    (tabId: string) => {
      const rail = tabRailRef.current;
      const tab = tabItemRefs.current.get(tabId);
      if (!rail || !tab) return;
      const railRect = rail.getBoundingClientRect();
      const tabRect = tab.getBoundingClientRect();
      const nextScrollLeft = computeTabRailScrollLeftForItem({
        scrollLeft: rail.scrollLeft,
        clientWidth: rail.clientWidth,
        scrollWidth: rail.scrollWidth,
        itemLeft: rail.scrollLeft + (tabRect.left - railRect.left),
        itemWidth: tabRect.width,
      });
      if (Math.abs(nextScrollLeft - rail.scrollLeft) > 0.5) {
        rail.scrollLeft = nextScrollLeft;
      }
      updateRailFade();
    },
    [updateRailFade],
  );

  // Ensure the active flow tab (and its close button) scrolls into view when created or switched
  const activeTabId = activeInstance?.id ?? null;
  useEffect(() => {
    if (isMobile || !activeTabId) return;
    const rafId = window.requestAnimationFrame(() => scrollTabIntoView(activeTabId));
    return () => window.cancelAnimationFrame(rafId);
  }, [activeTabId, instances.length, railOverflow, isMobile, scrollTabIntoView]);

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!addFlowOpen && !quickPickOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        addFlowOpen &&
        !addFlowMenuRef.current?.contains(target) &&
        !addFlowBtnRef.current?.contains(target)
      ) {
        setAddFlowOpen(false);
      }
      if (
        quickPickOpen &&
        !quickPickMenuRef.current?.contains(target) &&
        !quickPickBtnRef.current?.contains(target)
      ) {
        setQuickPickOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAddFlowOpen(false);
        setQuickPickOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [addFlowOpen, quickPickOpen]);

  const handleQueueResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = effectiveQueueWidth;
      const onMove = (moveEvt: PointerEvent) => {
        const delta = moveEvt.clientX - startX;
        const next = Math.max(
          MIN_QUEUE_WIDTH,
          Math.min(maxAllowedQueueWidth, Math.round(startWidth + delta)),
        );
        setQueueWidth(next);
      };
      const onUp = (upEvt: PointerEvent) => {
        const delta = upEvt.clientX - startX;
        const next = Math.max(
          MIN_QUEUE_WIDTH,
          Math.min(maxAllowedQueueWidth, Math.round(startWidth + delta)),
        );
        setQueueWidth(next);
        try {
          window.localStorage.setItem(QUEUE_WIDTH_STORAGE_KEY, String(next));
        } catch {}
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [effectiveQueueWidth, maxAllowedQueueWidth],
  );

  const handleLogsResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startY = event.clientY;
      const startHeight = logsHeight;
      const maxH = Math.min(MAX_LOGS_HEIGHT, Math.round(window.innerHeight * 0.6));
      const onMove = (moveEvt: PointerEvent) => {
        const delta = startY - moveEvt.clientY;
        const next = Math.max(MIN_LOGS_HEIGHT, Math.min(maxH, Math.round(startHeight + delta)));
        setLogsHeight(next);
      };
      const onUp = (upEvt: PointerEvent) => {
        const delta = startY - upEvt.clientY;
        const next = Math.max(MIN_LOGS_HEIGHT, Math.min(maxH, Math.round(startHeight + delta)));
        setLogsHeight(next);
        try {
          window.localStorage.setItem(LOGS_HEIGHT_STORAGE_KEY, String(next));
        } catch {}
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [logsHeight],
  );

  const handleResetQueueWidth = useCallback(() => {
    setQueueWidth(DEFAULT_QUEUE_WIDTH);
    try {
      window.localStorage.setItem(QUEUE_WIDTH_STORAGE_KEY, String(DEFAULT_QUEUE_WIDTH));
    } catch {}
  }, []);

  const handleResetLogsHeight = useCallback(() => {
    setLogsHeight(DEFAULT_LOGS_HEIGHT);
    try {
      window.localStorage.setItem(LOGS_HEIGHT_STORAGE_KEY, String(DEFAULT_LOGS_HEIGHT));
    } catch {}
  }, []);

  const handleOpenAddFlowMenu = () => {
    if (addFlowOpen) {
      setAddFlowOpen(false);
      return;
    }
    const rect = addFlowBtnRef.current?.getBoundingClientRect();
    if (rect) {
      setAddFlowPos({
        top: Math.round(rect.bottom + 6),
        left: Math.min(Math.round(rect.left), Math.max(12, window.innerWidth - 292)),
      });
    }
    setQuickPickOpen(false);
    setAddFlowOpen(true);
  };

  const handleOpenQuickPick = () => {
    if (quickPickOpen) {
      setQuickPickOpen(false);
      return;
    }
    const rect = quickPickBtnRef.current?.getBoundingClientRect();
    if (rect) {
      setQuickPickPos({
        top: Math.round(rect.bottom + 6),
        left: Math.min(Math.round(rect.left), Math.max(12, window.innerWidth - 252)),
      });
    }
    setAddFlowOpen(false);
    setQuickPickOpen(true);
  };

  const handleCreateBlankFlow = () => {
    const id = createInstance(t('instance.defaultName'), false, { blank: true });
    setActiveInstance(id);
    setAddFlowOpen(false);
  };

  const handleCreateFromPreset = (presetName: string, presetLabel: string) => {
    const id = createInstance(presetLabel, true, { blank: true });
    applyPreset(id, presetName);
    setActiveInstance(id);
    setAddFlowOpen(false);
  };

  const handleImportNewFlow = async (source: 'clipboard' | 'file') => {
    setAddFlowOpen(false);
    const projectName = projectInterface?.name;
    if (!projectName || !projectInterface) return;
    try {
      const result =
        source === 'file'
          ? await importTabConfigFromFile(projectName)
          : await importTabConfigFromClipboard(projectName);
      if (!result) return;
      const { tabName } = result;
      const migration = migrateSharedTab(result.payload, useAppStore.getState());
      const { payload } = migration;
      const specialTaskDefs = getAllMxuSpecialTasks().map((item) => item.taskDef);
      const specialTaskOptions = getAllMxuSpecialTasksOptions();
      const mergedDefs = [...projectInterface.task, ...specialTaskDefs];
      const mergedOptions = { ...projectInterface.option, ...specialTaskOptions };
      const importedTasks = payload.selectedTasks
        .map((task) => {
          const taskDef = mergedDefs.find((d) => d.name === task.taskName);
          if (!taskDef) return null;
          const defaultValues =
            taskDef.option && mergedOptions
              ? initializeAllOptionValues(taskDef.option, mergedOptions)
              : {};
          const cleanedValues = mergedOptions
            ? decryptPasswordOptionValues(
                sanitizeOptionValues(task.optionValues, mergedOptions),
                mergedOptions,
                projectName,
              )
            : {};
          return {
            ...task,
            id: generateId(),
            optionValues: { ...defaultValues, ...cleanedValues },
            expanded: true,
          };
        })
        .filter((task): task is SavedTask & { expanded: boolean } => task !== null);

      const degradedImport =
        useAppStore.getState().lockedSecrets.length > 0
          ? stripPlaintextSecretsForDegradedImport(importedTasks, payload.preActions, mergedOptions)
          : { tasks: importedTasks, preActions: payload.preActions, stripped: false };
      if (degradedImport.stripped) {
        toast.warning(t('config.lockedImportSecretsStripped'));
      }
      const displayName = tabName || t('instance.defaultName');
      const newId = createInstance(displayName, true, { blank: true });
      updateInstance(newId, {
        selectedTasks: degradedImport.tasks,
        ...(payload.controllerName !== undefined && { controllerName: payload.controllerName }),
        ...(payload.resourceName !== undefined && { resourceName: payload.resourceName }),
        ...(degradedImport.preActions !== undefined && { preActions: degradedImport.preActions }),
      });
      if (payload.controllerName) {
        setSelectedController(newId, payload.controllerName);
      }
      if (payload.resourceName) {
        setSelectedResource(newId, payload.resourceName);
      }
      setActiveInstance(newId);
      if (migration.migrated) {
        toast.warning(t('config.spotFishingRetired', { names: displayName }));
      } else {
        toast.success(t('preset.importSuccess', '已导入配置并创建自动流'));
      }
    } catch (err) {
      const errorType = getImportErrorType(err);
      if (errorType === 'project_mismatch') {
        toast.error(t('preset.importProjectMismatch'));
      } else if (errorType === 'unsupported_version') {
        toast.error(t('preset.importVersionUnsupported', { projectName }));
      } else {
        toast.error(t('preset.importFailed', '导入配置失败，请检查内容格式'));
      }
    }
  };

  const handleRequestCloseInstances = (ids: string[], singleName?: string) => {
    const closingSet = new Set(closingTabIds);
    const closable = ids.filter((id) => {
      if (closingSet.has(id)) return false;
      const target = instances.find((item) => item.id === id);
      return target && !target.isRunning;
    });
    const remainingOpenCount = instances.filter((item) => !closingSet.has(item.id)).length;
    const maxClosable = Math.max(0, remainingOpenCount - 1);
    const allowedClosable = closable.slice(0, maxClosable);
    if (allowedClosable.length === 0) return;
    if (confirmBeforeDelete) {
      setCloseConfirm({
        ids: allowedClosable,
        name: allowedClosable.length === 1 ? singleName : undefined,
      });
    } else {
      allowedClosable.forEach((id) => startTabCloseAnimation(id));
    }
  };

  const handleSaveRename = () => {
    if (editingId && editName.trim()) {
      renameInstance(editingId, editName.trim());
    }
    setEditingId(null);
  };

  const handleExportFlowToClipboard = useCallback(
    (inst: (typeof instances)[number]) => {
      const projectName = projectInterface?.name;
      if (!projectName || inst.selectedTasks.length === 0) return;
      exportWithToast(
        inst,
        projectName,
        t('preset.exportShareHint', { projectName, tabName: inst.name }),
        t('preset.exportShareFooter', { projectName }),
        {
          success: t('preset.exportSuccess'),
          failed: t('preset.exportFailed'),
        },
        projectInterface?.option,
      );
    },
    [projectInterface?.name, projectInterface?.option, t],
  );

  const handleExportFlowToFile = useCallback(
    (inst: (typeof instances)[number]) => {
      const projectName = projectInterface?.name;
      if (!projectName || inst.selectedTasks.length === 0) return;
      exportFileWithToast(
        inst,
        projectName,
        t('preset.exportShareHint', { projectName, tabName: inst.name }),
        t('preset.exportShareFooter', { projectName }),
        {
          success: t('preset.exportFileSuccess'),
          failed: t('preset.exportFileFailed'),
        },
        projectInterface?.option,
      );
    },
    [projectInterface?.name, projectInterface?.option, t],
  );

  const openInstanceContextMenu = (e: React.MouseEvent, instId: string) => {
    const instIndex = instances.findIndex((item) => item.id === instId);
    const inst = instances[instIndex];
    if (!inst) return;
    const projectName = projectInterface?.name;
    const otherClosableIds = instances
      .filter((item) => item.id !== inst.id && !item.isRunning)
      .map((item) => item.id);
    const rightClosableIds = instances
      .slice(instIndex + 1)
      .filter((item) => !item.isRunning)
      .map((item) => item.id);
    const items: MenuItem[] = [
      {
        id: 'rename',
        label: t('contextMenu.renameInstance', '重命名'),
        shortcut: '双击',
        onClick: () => {
          setEditingId(inst.id);
          setEditName(inst.name);
        },
      },
      {
        id: 'duplicate',
        label: t('contextMenu.duplicateInstance', '复制自动流'),
        onClick: () => duplicateInstance(inst.id),
      },
      { id: 'div-move', label: '', divider: true },
      {
        id: 'move-left',
        label: t('contextMenu.moveLeft', '向左移动'),
        disabled: instIndex <= 0,
        onClick: () => reorderInstances(instIndex, instIndex - 1),
      },
      {
        id: 'move-right',
        label: t('contextMenu.moveRight', '向右移动'),
        disabled: instIndex >= instances.length - 1,
        onClick: () => reorderInstances(instIndex, instIndex + 1),
      },
      { id: 'div-export', label: '', divider: true },
      {
        id: 'export-clipboard',
        label: t('contextMenu.exportToClipboard', '复制配置到剪贴板'),
        disabled: !projectName || inst.selectedTasks.length === 0,
        onClick: () => handleExportFlowToClipboard(inst),
      },
      {
        id: 'export-file',
        label: t('contextMenu.exportToTxt', '导出配置为 TXT'),
        disabled: !projectName || inst.selectedTasks.length === 0,
        onClick: () => handleExportFlowToFile(inst),
      },
      { id: 'div-close', label: '', divider: true },
      {
        id: 'close',
        label: t('common.close', '关闭'),
        disabled: instances.length <= 1 || inst.isRunning,
        danger: true,
        onClick: () => handleRequestCloseInstances([inst.id], inst.name),
      },
      {
        id: 'close-others',
        label: t('contextMenu.closeOtherTabs', '关闭其他自动流'),
        disabled: otherClosableIds.length === 0,
        onClick: () => handleRequestCloseInstances(otherClosableIds),
      },
      {
        id: 'close-right',
        label: t('contextMenu.closeTabsToRight', '关闭右侧自动流'),
        disabled: rightClosableIds.length === 0,
        onClick: () => handleRequestCloseInstances(rightClosableIds),
      },
    ];
    showMenu(e, items);
  };

  const tasks = useMemo(
    () =>
      (activeInstance?.selectedTasks ?? []).filter((task) =>
        isTaskAvailable(
          projectInterface?.task.find((def) => def.name === task.taskName),
          devMode,
        ),
      ),
    [activeInstance?.selectedTasks, projectInterface, devMode],
  );
  const storedSelectedId = getSelectedTaskId(activeInstance?.id);

  // Resolve and validate desktop focus per instance; fall back to running task or first task
  const resolvedSelectedTask = useMemo(() => {
    if (!activeInstance || tasks.length === 0) return null;
    if (storedSelectedId) {
      const exact = tasks.find((task) => task.id === storedSelectedId);
      if (exact) return exact;
    }
    const statusMap = instanceTaskRunStatus[activeInstance.id];
    if (statusMap) {
      const running = tasks.find((task) => statusMap[task.id] === 'running');
      if (running) return running;
    }
    return tasks[0] ?? null;
  }, [activeInstance, tasks, storedSelectedId, instanceTaskRunStatus]);

  useEffect(() => {
    if (!activeInstance) return;
    const targetId = resolvedSelectedTask?.id ?? null;
    if (storedSelectedId !== targetId) {
      setSelectedTaskId(activeInstance.id, targetId);
    }
  }, [activeInstance, resolvedSelectedTask, storedSelectedId, setSelectedTaskId]);

  const isRunning = Boolean(activeInstance?.isRunning);
  const prevRunningRef = useRef(isRunning);
  const activeId = activeInstance?.id;
  const [runElapsedSec, setRunElapsedSec] = useState(() => {
    if (!activeId || !isRunning) return 0;
    const started = instanceRunStartedAt.get(activeId);
    return started ? Math.max(0, Math.floor((Date.now() - started) / 1000)) : 0;
  });

  useEffect(() => {
    const runningIds = new Set<string>();
    for (const inst of instances) {
      if (inst.isRunning) {
        runningIds.add(inst.id);
        if (!instanceRunStartedAt.has(inst.id)) {
          instanceRunStartedAt.set(inst.id, Date.now());
        }
      } else {
        instanceRunStartedAt.delete(inst.id);
      }
    }
    for (const id of Array.from(instanceRunStartedAt.keys())) {
      if (!runningIds.has(id)) {
        instanceRunStartedAt.delete(id);
      }
    }
  }, [instances]);

  // Auto-open log drawer when starting execution
  useEffect(() => {
    if (isRunning && !prevRunningRef.current) {
      setLogsOpen(true);
    }
    prevRunningRef.current = isRunning;
  }, [isRunning, setLogsOpen]);

  useEffect(() => {
    if (!isRunning || !activeId) {
      setRunElapsedSec(0);
      return;
    }
    if (!instanceRunStartedAt.has(activeId)) {
      instanceRunStartedAt.set(activeId, Date.now());
    }
    const updateElapsed = () => {
      const startedAt = instanceRunStartedAt.get(activeId);
      setRunElapsedSec(startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0);
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, activeId]);

  const enabledCount = useMemo(
    () => tasks.filter((task) => task.enabled || task.runOnce).length,
    [tasks],
  );

  const instanceId = activeInstance?.id ?? '';
  const currentControllerName =
    selectedController[instanceId] ||
    activeInstance?.controllerName ||
    projectInterface?.controller[0]?.name;
  const currentResourceName =
    selectedResource[instanceId] ||
    activeInstance?.resourceName ||
    projectInterface?.resource[0]?.name;
  const isBackgroundMode = isBackgroundModeEnabled(globalOptionValues, projectInterface);

  const allEnabled = useMemo(() => {
    if (tasks.length === 0) return false;
    const compatible = tasks.filter((task) => {
      const def = projectInterface?.task.find((td) => td.name === task.taskName);
      return (
        isTaskCompatible(def, currentControllerName, currentResourceName) &&
        isTaskBackgroundAllowed(task.taskName, isBackgroundMode)
      );
    });
    return compatible.length > 0 && compatible.every((task) => task.enabled);
  }, [tasks, projectInterface, currentControllerName, currentResourceName, isBackgroundMode]);

  const someEnabled = enabledCount > 0 && !allEnabled;

  const statusMap = activeInstance ? instanceTaskRunStatus[activeInstance.id] : undefined;
  const runProgress = useMemo(() => {
    if (!isRunning) return null;
    const map = statusMap ?? {};
    const activeTasks = tasks.filter((task) => task.enabled || task.runOnce || map[task.id]);
    const total = Math.max(activeTasks.length, 1);
    const completed = activeTasks.filter(
      (task) => map[task.id] === 'succeeded' || map[task.id] === 'failed',
    ).length;
    const currentIndex = Math.min(completed + 1, total);
    return { currentIndex, completed, total };
  }, [isRunning, statusMap, tasks]);

  const presets = projectInterface?.preset ?? [];
  const hasFlows = instances.length > 0;

  return (
    <div key="main-view" className="flex-1 min-h-0 flex flex-col overflow-hidden bg-bg-canvas">
      {/* Chapter 8 Scheme A 56px Page Header (Mobile: compact 52px header with ☰ + flow picker + ⋯ + Start/Stop) */}
      <header className={clsx('mp-page-header', !isMobile && '!px-5')}>
        <div
          id="tab-bar-area"
          className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden"
        >
          <MobileNavTrigger />
          {isMobile ? (
            hasFlows && activeInstance ? (
              <button
                type="button"
                data-testid="mobile-flow-picker"
                onClick={() => setMobileFlowSheetOpen(true)}
                aria-expanded={mobileFlowSheetOpen}
                aria-label={t('redesign.nav.instances', '切换自动流')}
                className="h-8 px-2.5 rounded-[8px] border border-border bg-bg-panel text-[13px] font-semibold text-text-primary inline-flex items-center gap-1.5 min-w-0 max-w-full hover:bg-bg-hover transition-colors"
              >
                {activeInstance.isRunning && (
                  <span className="w-2 h-2 rounded-full bg-accent task-running-indicator shrink-0" />
                )}
                <span className="truncate">{activeInstance.name}</span>
                <ChevronDown className="w-3.5 h-3.5 text-text-muted shrink-0" />
              </button>
            ) : (
              <span className="mp-page-title">
                {t('redesign.nav.instances', '自动流')}
              </span>
            )
          ) : hasFlows ? (
            <div className="mp-rail min-w-0">
              <div className="relative min-w-0 flex-1 overflow-hidden flex items-center">
                <div
                  ref={tabRailRef}
                  onScroll={updateRailFade}
                  role="tablist"
                  aria-label={t('redesign.nav.instances', '自动流')}
                  className="mp-rail-scroll mp-flow-rail-scroll"
                >
                  {instances.map((inst) => {
                    const isActive = inst.id === activeInstance?.id;
                    const isEditing = editingId === inst.id;
                    const isClosing = closingTabSet.has(inst.id);
                    const canClose = canCloseFlowTab({
                      openInstanceCount,
                      isRunning: inst.isRunning,
                      isEditing,
                      isClosing,
                    });
                    const isClosable = closableFlowTabIds.has(inst.id);
                    const { isVisible: isCloseVisible, isArmed: isCloseArmed } =
                      getFlowTabCloseVisualState(flowTabCloseSnapshot, {
                        id: inst.id,
                        isActive,
                        isClosable,
                      });
                    return (
                      <div
                        key={inst.id}
                        ref={(node) => {
                          if (node) {
                            tabItemRefs.current.set(inst.id, node);
                          } else {
                            tabItemRefs.current.delete(inst.id);
                          }
                        }}
                        data-instance-id={inst.id}
                        role="tab"
                        aria-selected={isActive}
                        onMouseDown={(e) => {
                          if (e.button === 1 && canClose) e.preventDefault();
                        }}
                        onAuxClick={(e) => {
                          if (e.button !== 1 || !canClose) return;
                          e.preventDefault();
                          e.stopPropagation();
                          handleRequestCloseInstances([inst.id], inst.name);
                        }}
                        onPointerEnter={() => {
                          flowTabCloseControllerRef.current?.handlePointerEnter(inst.id);
                        }}
                        onPointerLeave={() => {
                          flowTabCloseControllerRef.current?.handlePointerLeave(inst.id);
                        }}
                        onPointerDown={() => {
                          flowTabCloseControllerRef.current?.handlePointerDown(inst.id);
                        }}
                        onClick={() => {
                          if (isClosing || isEditing) return;
                          setActiveInstance(inst.id);
                        }}
                        onDoubleClick={(e) => {
                          if (isClosing) return;
                          if ((e.target as HTMLElement | null)?.closest('.mp-rail-tab-close')) return;
                          e.stopPropagation();
                          setEditingId(inst.id);
                          setEditName(inst.name);
                        }}
                        onContextMenu={(e) => {
                          if (isClosing) {
                            e.preventDefault();
                            return;
                          }
                          openInstanceContextMenu(e, inst.id);
                        }}
                        className={clsx(
                          'group mp-rail-tab max-w-[168px]',
                          isActive && 'active',
                          !isEditing && (canClose || isClosing) && 'mp-rail-tab-closable',
                          isCloseVisible && 'is-close-visible',
                          isCloseArmed && 'is-close-armed',
                        )}
                      >
                        {isEditing ? (
                          <input
                            type="text"
                            value={editName}
                            autoFocus
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setEditName(e.target.value)}
                            onBlur={handleSaveRename}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              if (e.key === 'Enter') handleSaveRename();
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                setEditingId(null);
                              }
                            }}
                            className="w-28 h-6 px-1.5 text-xs rounded-[4px] border border-accent bg-bg-elevated text-text-primary focus:outline-none"
                          />
                        ) : (
                          <>
                            {inst.isRunning && (
                              <span className="w-2 h-2 rounded-full bg-accent task-running-indicator shrink-0" />
                            )}
                            <span
                              className={clsx(
                                'truncate',
                                isClosable && 'mp-rail-tab-label',
                              )}
                            >
                              {inst.name}
                            </span>
                            {canClose && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleRequestCloseInstances([inst.id], inst.name);
                                }}
                                aria-label={t('common.close')}
                                title={t('common.close')}
                                className="mp-rail-tab-close w-4 h-4 rounded text-text-muted"
                              >
                                <X className="w-3.5 h-3.5" strokeWidth={2} />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
                {railFadeLeft && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-0 w-4 bg-gradient-to-r from-[var(--color-bg-panel)] to-transparent"
                  />
                )}
                {railFadeRight && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-[var(--color-bg-panel)] to-transparent"
                  />
                )}
              </div>

              {/* Conditional quick-pick dropdown inside rail when overflowing */}
              {railOverflow && (
                <button
                  ref={quickPickBtnRef}
                  type="button"
                  onClick={handleOpenQuickPick}
                  aria-expanded={quickPickOpen}
                  aria-label={t('redesign.nav.instances', '切换自动流')}
                  title={t('redesign.nav.instances', '切换自动流')}
                  className="w-6 h-7 rounded-[4px] inline-flex items-center justify-center text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors shrink-0"
                >
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          ) : (
            <span className="text-[14px] font-semibold text-text-primary">
              {t('redesign.nav.instances', '自动流')}
            </span>
          )}
        </div>

        {/* Right Header Cluster: Desktop [+ 新建自动流] [↺ 最近关闭] | Progress + Schedule + Start/Stop; Mobile [↺] + [⏰] + [Start/Stop] */}
        <div className={clsx('mp-page-header-right', isMobile && '!gap-1.5')}>
          {isMobile ? (
            recentlyClosed.length > 0 && (
              <button
                ref={recentBtnRef}
                type="button"
                data-testid="mobile-recently-closed"
                onClick={() => setShowRecentlyClosed((v) => !v)}
                aria-expanded={showRecentlyClosed}
                aria-label={t('recentlyClosed.title', '最近关闭')}
                title={t('recentlyClosed.title', '最近关闭')}
                className={clsx(
                  'mp-icon-btn relative',
                  showRecentlyClosed && '!border-accent !bg-[var(--mp-accent-soft)] !text-accent',
                )}
              >
                <History className="w-3.5 h-3.5" />
              </button>
            )
          ) : (
            <>
              {hasFlows && (
                <button
                  ref={addFlowBtnRef}
                  type="button"
                  onClick={handleOpenAddFlowMenu}
                  aria-expanded={addFlowOpen}
                  title={t('redesign.nav.newInstance', '新建自动流')}
                  className={clsx(
                    'mp-header-action h-8 px-2 rounded-[8px] inline-flex items-center gap-1 text-[13px] font-medium transition-colors whitespace-nowrap shrink-0',
                    addFlowOpen
                      ? 'bg-bg-panel text-text-primary'
                      : 'text-text-secondary hover:bg-bg-panel hover:text-text-primary',
                  )}
                >
                  <Plus className="w-3.5 h-3.5 shrink-0" />
                  <span className="mp-header-action-label">
                    {t('redesign.nav.newInstance', '新建自动流')}
                  </span>
                </button>
              )}

              {recentlyClosed.length > 0 && (
                <button
                  ref={recentBtnRef}
                  type="button"
                  onClick={() => setShowRecentlyClosed((v) => !v)}
                  aria-expanded={showRecentlyClosed}
                  title={t('recentlyClosed.title', '最近关闭')}
                  className={clsx(
                    'mp-header-action h-8 px-2 rounded-[8px] inline-flex items-center gap-1 text-[13px] font-medium transition-colors whitespace-nowrap shrink-0',
                    showRecentlyClosed
                      ? 'bg-bg-panel text-text-primary'
                      : 'text-text-secondary hover:bg-bg-panel hover:text-text-primary',
                  )}
                >
                  <History className="w-3.5 h-3.5 shrink-0" />
                  <span className="mp-header-action-label">
                    {t('recentlyClosed.title', '最近关闭')}
                  </span>
                </button>
              )}

              {hasFlows && <span className="w-px h-4 bg-border-strong mx-1 shrink-0" aria-hidden="true" />}

              {hasFlows && isRunning && runProgress && (
                <div className="hidden xl:inline-flex items-center gap-2 text-[12px] text-text-secondary tabular-nums whitespace-nowrap mr-1">
                  <span className="w-2 h-2 rounded-full bg-accent task-running-indicator shrink-0" />
                  <span className="font-semibold text-accent">{t('redesign.nav.running')}</span>
                  <span className="text-text-muted">·</span>
                  <span>
                    {runProgress.currentIndex}/{runProgress.total}
                  </span>
                  <span className="text-text-muted">·</span>
                  <span className="font-mono text-text-muted">{formatElapsed(runElapsedSec)}</span>
                </div>
              )}

              {hasFlows && isNarrowSplit && (
                <div className="mp-segmented shrink-0">
                  <button
                    type="button"
                    onClick={() => setNarrowPane('queue')}
                    className={clsx('mp-seg-item !h-7 !px-2 text-xs', narrowPane === 'queue' && 'active')}
                  >
                    队列
                  </button>
                  <button
                    type="button"
                    onClick={() => setNarrowPane('detail')}
                    className={clsx('mp-seg-item !h-7 !px-2 text-xs', narrowPane === 'detail' && 'active')}
                  >
                    配置
                  </button>
                </div>
              )}
            </>
          )}

          {/* Portal destination for persistent desktop Toolbar header actions (Desktop: Schedule + Start/Stop; Mobile: Compact Schedule + Start/Stop) */}
          <div
            ref={setToolbarSlotEl}
            className={clsx('inline-flex items-center gap-1.5 md:gap-2 shrink-0', !hasFlows && 'hidden')}
          />
        </div>
      </header>

      {/* Mobile unified Queue / Detail subbar (Q4: single-pane switch across entire 375–767px range) */}
      {isMobile && hasFlows && (
        <div className="h-10 shrink-0 px-3 border-b border-border bg-bg-canvas flex items-center justify-between gap-2">
          <div className="mp-segmented shrink-0">
            <button
              type="button"
              onClick={() => setNarrowPane('queue')}
              className={clsx('mp-seg-item !h-7 !px-2.5 text-xs', narrowPane === 'queue' && 'active')}
            >
              {t('redesign.mobile.queueTab', '队列')} · {tasks.length}
            </button>
            <button
              type="button"
              onClick={() => setNarrowPane('detail')}
              className={clsx('mp-seg-item !h-7 !px-2.5 text-xs', narrowPane === 'detail' && 'active')}
            >
              {t('redesign.mobile.configTab', '配置')}
            </button>
          </div>
          {isRunning && runProgress ? (
            <div className="inline-flex items-center gap-1.5 text-xs text-text-secondary tabular-nums min-w-0">
              <span className="font-semibold text-accent shrink-0">
                {runProgress.currentIndex}/{runProgress.total}
              </span>
              <span className="font-mono text-text-muted shrink-0">{formatElapsed(runElapsedSec)}</span>
            </div>
          ) : narrowPane === 'detail' ? (
            <span className="text-xs text-text-muted tabular-nums truncate">
              {t('redesign.mobile.selectedCount', {
                selected: enabledCount,
                total: tasks.length,
                defaultValue: `${enabledCount}/${tasks.length} 已选`,
              })}
            </span>
          ) : null}
        </div>
      )}

      {/* Zero-Flows Empty State (Chapter 8 m1-05-empty-no-flows.html) */}
      {!hasFlows ? (
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-6 md:px-8 md:py-10 flex flex-col items-center justify-center gap-6 md:gap-8">
          <div className="flex flex-col items-center text-center gap-3 max-w-[440px]">
            <span className="w-12 h-12 rounded-[8px] bg-bg-panel inline-flex items-center justify-center">
              <img src={GAME_ICONS.footprint} alt="" aria-hidden="true" className="w-7 h-7 object-contain" />
            </span>
            <h2 className="text-[18px] font-semibold leading-6 text-text-primary">还没有自动流</h2>
            <p className="text-sm text-text-muted leading-5">
              新建一个空白自动流自由编排任务，或从下方内置预设一键开始
            </p>
            <div className="pt-1">
              <button type="button" onClick={handleCreateBlankFlow} className="mp-btn mp-btn-sm mp-btn-primary">
                <Plus className="w-4 h-4" />
                <span>{t('redesign.nav.blankInstance', '新建空白自动流')}</span>
              </button>
            </div>
          </div>

          {presets.length > 0 && (
            <div className="w-full max-w-[640px] flex flex-col gap-3">
              <div className="flex items-center justify-between px-1 text-xs font-semibold text-text-muted">
                <span>{t('preset.fromPreset', '从内置预设新建')}</span>
                <span className="font-normal">新建后可随时增删任务与修改参数</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {presets.map((preset) => {
                  const label = resolveI18nText(preset.label, translations) || preset.name;
                  const desc = preset.description ? resolveI18nText(preset.description, translations) : '';
                  return (
                    <button
                      key={preset.name}
                      type="button"
                      onClick={() => handleCreateFromPreset(preset.name, label)}
                      className="rounded-[8px] border border-border bg-bg-elevated p-4 flex items-center justify-between gap-3 text-left hover:border-[var(--mp-selected-border)] hover:bg-[var(--mp-accent-soft)] transition-colors"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <img
                          src={resolvePresetIcon(preset)}
                          alt=""
                          aria-hidden="true"
                          className="w-6 h-6 shrink-0 object-contain"
                        />
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-text-primary truncate">{label}</div>
                          {desc && <div className="text-xs text-text-muted mt-0.5 truncate">{desc}</div>}
                        </div>
                      </div>
                      <span className="text-xs text-text-muted tabular-nums shrink-0">
                        {preset.task.length} 项
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Split Workspace: Resizable Queue column (default 320px, 260–440px) + Fluid Detail/AddTask Pane */}
          <div ref={setSplitContainerEl} className="flex-1 min-h-0 flex overflow-hidden relative">
        {(!isNarrowSplit || narrowPane === 'queue') && (
          <section
            id="task-queue-area"
            aria-label={t('taskList.title', 'Task Queue')}
            style={isNarrowSplit ? undefined : { width: `${effectiveQueueWidth}px` }}
            className={clsx(
              'shrink-0 border-r border-border flex flex-col min-h-0 bg-bg-canvas overflow-hidden',
              isNarrowSplit && 'flex-1 w-full border-r-0',
            )}
          >
            {/* 44px .queue-head */}
            <div className="h-11 shrink-0 px-4 border-b border-border flex items-center justify-between gap-2 text-[13px] text-text-secondary select-none">
              {isRunning && runProgress ? (
                <>
                  <span className="tabular-nums text-[12.5px] text-text-secondary truncate">
                    {t('redesign.task.selectedRunInOrder', {
                      selected: enabledCount,
                      total: tasks.length,
                      defaultValue: `${enabledCount}/${tasks.length} 已选 · 按顺序执行`,
                    })}
                  </span>
                  {!isMobile && (
                    <span className="tabular-nums text-[12px] text-text-muted shrink-0">
                      {t('redesign.task.completedProgress', {
                        completed: runProgress.completed,
                        total: runProgress.total,
                        defaultValue: `已完成 ${runProgress.completed}/${runProgress.total}`,
                      })}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={!activeInstance || tasks.length === 0 || isRunning}
                    onClick={() => activeInstance && selectAllTasks(activeInstance.id, !allEnabled)}
                    className="inline-flex items-center gap-2.5 text-[13px] text-text-secondary hover:text-text-primary disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                    title={allEnabled ? t('taskList.deselectAll') : t('taskList.selectAll')}
                  >
                    <span
                      className={clsx(
                        'w-4 h-4 rounded-[4px] inline-flex items-center justify-center border transition-colors shrink-0',
                        allEnabled || someEnabled
                          ? 'bg-accent border-accent text-on-accent'
                          : 'bg-bg-elevated border-border-strong',
                      )}
                    >
                      {allEnabled ? (
                        <Check className="w-3 h-3 stroke-[2.5]" />
                      ) : someEnabled ? (
                        <Minus className="w-3 h-3 stroke-[2.5]" />
                      ) : null}
                    </span>
                    <span className="tabular-nums">
                      {t('redesign.mobile.selectedCount', {
                        selected: enabledCount,
                        total: tasks.length,
                        defaultValue: `${enabledCount}/${tasks.length} 已选`,
                      })}
                    </span>
                  </button>

                  <button
                    id="add-task-button"
                    type="button"
                    onClick={() => {
                      toggleAddTaskPanel();
                      if (isNarrowSplit) setNarrowPane('detail');
                    }}
                    className={clsx(
                      'inline-flex items-center gap-[5px] text-[13px] leading-5 font-semibold px-2 py-[3px] rounded-[6px] transition-colors whitespace-nowrap',
                      showAddTaskPanel
                        ? 'bg-[var(--mp-selected-bg)] text-text-primary'
                        : 'text-accent hover:bg-bg-hover',
                    )}
                    title={t('taskList.addTask')}
                  >
                    <Plus className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                    <span>{t('taskList.addTask')}</span>
                  </button>
                </>
              )}
            </div>

            <TaskList
              desktopMode
              selectedTaskId={showAddTaskPanel ? null : (resolvedSelectedTask?.id ?? null)}
              onSelectTask={(taskId) => {
                if (showAddTaskPanel) setShowAddTaskPanel(false);
                if (activeInstance) setSelectedTaskId(activeInstance.id, taskId);
                if (isNarrowSplit) setNarrowPane('detail');
              }}
            />
          </section>
        )}

        {/* Draggable vertical queue resize handle (Chapter 8: 8px hit-area, 2px blue hover guide, double-click reset) */}
        {!isNarrowSplit && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('taskList.title', '调整队列宽度')}
            title="拖拽调整队列宽度，双击复位"
            onPointerDown={handleQueueResizePointerDown}
            onDoubleClick={handleResetQueueWidth}
            className="mp-resize-v"
          />
        )}

        {(!isNarrowSplit || narrowPane === 'detail') && (
          <section
            aria-label={
              showAddTaskPanel
                ? t('taskList.addTask')
                : tasks.length === 0
                  ? t('preset.emptyTitle')
                  : t('taskItem.options', 'Task Options')
            }
            className="flex-1 min-w-0 flex flex-col min-h-0 bg-bg-canvas overflow-hidden"
          >
            {showAddTaskPanel ? (
              <AddTaskPanel desktopMode onDone={() => setShowAddTaskPanel(false)} />
            ) : activeInstance && tasks.length === 0 ? (
              <EmptyInstanceGuide
                instanceId={activeInstance.id}
                variant="pane"
                disabled={isRunning}
                onAddTask={() => setShowAddTaskPanel(true)}
              />
            ) : (
              activeInstance && (
                <TaskDetailPanel
                  instanceId={activeInstance.id}
                  task={resolvedSelectedTask}
                  runElapsedSec={runElapsedSec}
                  runProgress={runProgress}
                />
              )
            )}
          </section>
        )}
      </div>

      {/* Collapsible + Resizable bottom logs drawer aligned flush with 40px sidebar footer */}
      <LogsPanel
        drawerMode
        drawerOpen={logsOpen}
        onToggleDrawer={toggleLogs}
        drawerHeight={logsHeight}
        onResizeDrawerPointerDown={handleLogsResizePointerDown}
        onResetDrawerHeight={handleResetLogsHeight}
      />
        </>
      )}

      {/* Single-level + 新建自动流 dropdown (Chapter 8 m1-14: blank + presets + clipboard/TXT import) */}
      {!isMobile &&
        addFlowOpen &&
        createPortal(
          <div
            ref={addFlowMenuRef}
            role="menu"
            style={{ top: addFlowPos.top, left: addFlowPos.left }}
            className="fixed z-[160] w-[280px] rounded-[8px] border border-border-strong bg-bg-elevated p-1 shadow-[var(--mp-shadow-popover)]"
          >
            <button
              type="button"
              role="menuitem"
              onClick={handleCreateBlankFlow}
              className="w-full h-9 px-2 rounded-[4px] text-left text-[13px] font-semibold text-text-primary hover:bg-bg-hover transition-colors flex items-center gap-2"
            >
              <Plus className="w-4 h-4 text-text-secondary shrink-0" />
              <span>{t('redesign.nav.blankInstance', '新建空白自动流')}</span>
            </button>
            {presets.length > 0 && (
              <>
                <div className="my-1 h-px bg-border" />
                <div className="px-2 py-1 text-[12px] font-semibold text-text-muted">
                  {t('preset.fromPreset', '从内置预设新建')}
                </div>
                {presets.map((preset) => {
                  const label = resolveI18nText(preset.label, translations) || preset.name;
                  return (
                    <button
                      key={preset.name}
                      type="button"
                      role="menuitem"
                      onClick={() => handleCreateFromPreset(preset.name, label)}
                      className="w-full h-9 px-2 rounded-[4px] text-left text-[13px] text-text-primary hover:bg-bg-hover transition-colors flex items-center justify-between gap-2"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <img
                          src={resolvePresetIcon(preset)}
                          alt=""
                          aria-hidden="true"
                          className="w-5 h-5 shrink-0 object-contain"
                        />
                        <span className="truncate">{label}</span>
                      </span>
                      <span className="text-xs text-text-muted tabular-nums shrink-0">
                        {preset.task.length} 项
                      </span>
                    </button>
                  );
                })}
              </>
            )}
            <div className="my-1 h-px bg-border" />
            <div className="px-2 py-1 text-[12px] font-semibold text-text-muted">导入配置新建</div>
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleImportNewFlow('clipboard')}
              className="w-full h-9 px-2 rounded-[4px] text-left text-[13px] text-text-primary hover:bg-bg-hover transition-colors flex items-center gap-2"
            >
              <ClipboardPaste className="w-4 h-4 text-text-secondary shrink-0" />
              <span>{t('contextMenu.importFromClipboard', '从剪贴板导入')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleImportNewFlow('file')}
              className="w-full h-9 px-2 rounded-[4px] text-left text-[13px] text-text-primary hover:bg-bg-hover transition-colors flex items-center gap-2"
            >
              <FileText className="w-4 h-4 text-text-secondary shrink-0" />
              <span>{t('contextMenu.importFromTxt', '从 TXT 文件导入')}</span>
            </button>
          </div>,
          document.body,
        )}

      {/* Overflow quick-pick dropdown */}
      {!isMobile &&
        quickPickOpen &&
        createPortal(
          <div
            ref={quickPickMenuRef}
            role="menu"
            style={{ top: quickPickPos.top, left: quickPickPos.left }}
            className="fixed z-[160] w-[240px] max-h-[300px] overflow-y-auto rounded-[8px] border border-border bg-bg-elevated p-1 shadow-[var(--mp-shadow-popover)]"
          >
            <FlowQuickPickMenu
              instances={instances}
              activeInstanceId={activeInstance?.id}
              closingTabIds={closingTabIds}
              closeLabel={t('common.close')}
              onSelect={(id) => {
                setActiveInstance(id);
                setQuickPickOpen(false);
                window.requestAnimationFrame(() => scrollTabIntoView(id));
              }}
              onCloseInstance={(inst) => {
                if (confirmBeforeDelete) {
                  setQuickPickOpen(false);
                }
                handleRequestCloseInstances([inst.id], inst.name);
              }}
              onContextMenu={(e, id) => {
                setQuickPickOpen(false);
                openInstanceContextMenu(e, id);
              }}
            />
          </div>,
          document.body,
        )}

      {/* Mobile Flow Switcher & Management Bottom Sheet */}
      {isMobile && mobileFlowSheetOpen && (
        <MobileSheet
          open
          onClose={() => {
            setMobileFlowSheetOpen(false);
            setEditingId(null);
          }}
          title={t('redesign.nav.instances', '切换与管理自动流')}
          maxHeight="80dvh"
        >
          <div className="divide-y divide-border">
            {hasFlows && (
              <div className="p-3 space-y-1">
                <div className="px-2 pb-1 text-xs font-semibold text-text-muted">
                  {t('redesign.mobile.currentFlowsHint', '当前自动流（点击切换）')}
                </div>
                {instances.map((inst) => {
                  const isActive = inst.id === activeInstance?.id;
                  const isEditingThis = editingId === inst.id;
                  return (
                    <div
                      key={inst.id}
                      className={clsx(
                        'min-h-10 px-2.5 py-1.5 rounded-[8px] flex items-center gap-2 transition-colors',
                        isActive
                          ? 'bg-[var(--mp-selected-bg)] text-accent font-semibold'
                          : 'text-text-primary hover:bg-bg-hover',
                      )}
                    >
                      {isEditingThis ? (
                        <div className="flex-1 flex items-center gap-1.5 min-w-0">
                          <input
                            type="text"
                            value={editName}
                            autoFocus
                            onChange={(e) => setEditName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              if (e.key === 'Enter') handleSaveRename();
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                setEditingId(null);
                              }
                            }}
                            className="flex-1 min-w-0 h-8 px-2 text-[13px] rounded-[6px] border border-accent bg-bg-elevated text-text-primary focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={handleSaveRename}
                            className="h-8 px-2.5 rounded-[6px] bg-accent text-on-accent text-xs font-semibold shrink-0"
                          >
                            {t('common.save', '保存')}
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setActiveInstance(inst.id);
                              setMobileFlowSheetOpen(false);
                            }}
                            className="flex-1 min-w-0 flex items-center gap-2 text-left text-[13px]"
                          >
                            <span
                              className={clsx(
                                'w-2 h-2 rounded-full shrink-0',
                                inst.isRunning
                                  ? 'bg-accent task-running-indicator'
                                  : isActive
                                    ? 'bg-accent'
                                    : 'bg-border-strong',
                              )}
                            />
                            <span className="truncate">{inst.name}</span>
                            {inst.isRunning && (
                              <span className="text-xs font-medium text-accent shrink-0">
                                {t('redesign.nav.running', '运行中')}
                              </span>
                            )}
                          </button>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              aria-label={t('contextMenu.rename', '重命名')}
                              onClick={() => {
                                setEditingId(inst.id);
                                setEditName(inst.name);
                              }}
                              className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-text-muted hover:bg-bg-hover hover:text-text-primary"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            {instances.length > 1 && !inst.isRunning && (
                              <button
                                type="button"
                                aria-label={t('common.close')}
                                onClick={() => {
                                  setMobileFlowSheetOpen(false);
                                  handleRequestCloseInstances([inst.id], inst.name);
                                }}
                                className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-text-muted hover:bg-error/10 hover:text-error"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Active flow management actions (duplicate / reorder / export) */}
            {activeInstance && (
              <div className="p-3 space-y-1">
                <div className="px-2 pb-1 text-xs font-semibold text-text-muted truncate">
                  {t('redesign.mobile.activeFlowActions', {
                    name: activeInstance.name,
                    defaultValue: `当前自动流 · ${activeInstance.name}`,
                  })}
                </div>
                {(() => {
                  const activeIndex = instances.findIndex((item) => item.id === activeInstance.id);
                  const exportDisabled =
                    !projectInterface?.name || activeInstance.selectedTasks.length === 0;
                  return (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          duplicateInstance(activeInstance.id);
                          setMobileFlowSheetOpen(false);
                        }}
                        className="w-full h-10 px-2.5 rounded-[8px] flex items-center gap-2.5 text-[13px] font-medium text-text-primary hover:bg-bg-hover text-left"
                      >
                        <Copy className="w-4 h-4 text-text-secondary shrink-0" />
                        <span>{t('contextMenu.duplicateInstance', '复制自动流')}</span>
                      </button>
                      {instances.length > 1 && (
                        <div className="grid grid-cols-2 gap-1.5 pt-0.5 pb-1">
                          <button
                            type="button"
                            disabled={activeIndex <= 0}
                            onClick={() => reorderInstances(activeIndex, activeIndex - 1)}
                            className="h-9 px-2.5 rounded-[8px] border border-border bg-bg-panel/60 text-xs font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed inline-flex items-center justify-center gap-1.5"
                          >
                            <ArrowUp className="w-3.5 h-3.5 text-text-secondary shrink-0" />
                            <span>{t('contextMenu.moveUp', '上移')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={activeIndex < 0 || activeIndex >= instances.length - 1}
                            onClick={() => reorderInstances(activeIndex, activeIndex + 1)}
                            className="h-9 px-2.5 rounded-[8px] border border-border bg-bg-panel/60 text-xs font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed inline-flex items-center justify-center gap-1.5"
                          >
                            <ArrowDown className="w-3.5 h-3.5 text-text-secondary shrink-0" />
                            <span>{t('contextMenu.moveDown', '下移')}</span>
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        disabled={exportDisabled}
                        onClick={() => {
                          setMobileFlowSheetOpen(false);
                          handleExportFlowToClipboard(activeInstance);
                        }}
                        className="w-full h-10 px-2.5 rounded-[8px] flex items-center gap-2.5 text-[13px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed text-left"
                      >
                        <ClipboardCopy className="w-4 h-4 text-text-secondary shrink-0" />
                        <span>{t('contextMenu.exportToClipboard', '复制配置到剪贴板')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={exportDisabled}
                        onClick={() => {
                          setMobileFlowSheetOpen(false);
                          handleExportFlowToFile(activeInstance);
                        }}
                        className="w-full h-10 px-2.5 rounded-[8px] flex items-center gap-2.5 text-[13px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed text-left"
                      >
                        <Download className="w-4 h-4 text-text-secondary shrink-0" />
                        <span>{t('contextMenu.exportToTxt', '导出配置为 TXT')}</span>
                      </button>
                    </>
                  );
                })()}
              </div>
            )}

            {/* Create new flow (blank / presets / import) */}
            <div className="p-3 space-y-1">
              <div className="px-2 pb-1 text-xs font-semibold text-text-muted">
                {t('redesign.nav.newInstance', '新建自动流')}
              </div>
              <button
                type="button"
                onClick={() => {
                  setMobileFlowSheetOpen(false);
                  handleCreateBlankFlow();
                }}
                className="w-full h-10 px-2.5 rounded-[8px] flex items-center gap-2.5 text-[13px] font-semibold text-accent hover:bg-bg-hover text-left"
              >
                <Plus className="w-4 h-4 shrink-0" />
                <span>{t('redesign.nav.blankInstance', '新建空白自动流')}</span>
              </button>
              {presets.map((preset) => {
                const label = resolveI18nText(preset.label, translations) || preset.name;
                return (
                  <button
                    key={preset.name}
                    type="button"
                    onClick={() => {
                      setMobileFlowSheetOpen(false);
                      handleCreateFromPreset(preset.name, label);
                    }}
                    className="w-full h-10 px-2.5 rounded-[8px] flex items-center justify-between gap-2 text-[13px] text-text-primary hover:bg-bg-hover text-left"
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <img
                        src={resolvePresetIcon(preset)}
                        alt=""
                        aria-hidden="true"
                        className="w-5 h-5 shrink-0 object-contain"
                      />
                      <span className="truncate">{label}</span>
                    </span>
                    <span className="text-xs text-text-muted tabular-nums shrink-0">
                      {preset.task.length} 项
                    </span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => {
                  setMobileFlowSheetOpen(false);
                  void handleImportNewFlow('clipboard');
                }}
                className="w-full h-10 px-2.5 rounded-[8px] flex items-center gap-2.5 text-[13px] text-text-primary hover:bg-bg-hover text-left"
              >
                <ClipboardPaste className="w-4 h-4 text-text-secondary shrink-0" />
                <span>{t('contextMenu.importFromClipboard', '从剪贴板导入')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileFlowSheetOpen(false);
                  void handleImportNewFlow('file');
                }}
                className="w-full h-10 px-2.5 rounded-[8px] flex items-center gap-2.5 text-[13px] text-text-primary hover:bg-bg-hover text-left"
              >
                <FileText className="w-4 h-4 text-text-secondary shrink-0" />
                <span>{t('contextMenu.importFromTxt', '从 TXT 文件导入')}</span>
              </button>
            </div>
          </div>
        </MobileSheet>
      )}

      {/* Recently Closed Panel */}
      {showRecentlyClosed && (
        <Suspense fallback={null}>
          <LazyRecentlyClosedPanel
            anchorRef={recentBtnRef}
            onClose={() => setShowRecentlyClosed(false)}
          />
        </Suspense>
      )}

      {/* Flat text-only context menu for flow tabs */}
      {menuState.isOpen && (
        <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
      )}

      {/* Close confirmation dialog */}
      {closeConfirm && (
        <ConfirmDialog
          open
          title={t('confirm.closeTabTitle', '关闭自动流')}
          message={
            closeConfirm.name
              ? t('confirm.closeTabMessage', {
                  name: closeConfirm.name,
                  defaultValue: `确定要关闭「${closeConfirm.name}」吗？关闭后可在「最近关闭」中恢复。`,
                })
              : `确定要关闭选中的 ${closeConfirm.ids.length} 个自动流吗？关闭后可在「最近关闭」中恢复。`
          }
          confirmText={t('common.confirm')}
          cancelText={t('common.cancel')}
          onConfirm={() => {
            closeConfirm.ids.forEach((id) => startTabCloseAnimation(id));
            setCloseConfirm(null);
          }}
          onCancel={() => setCloseConfirm(null)}
        />
      )}
    </div>
  );
}
