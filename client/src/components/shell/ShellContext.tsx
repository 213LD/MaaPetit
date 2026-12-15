import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useAppStore } from '@/stores/appStore';
import type { PageView } from '@/stores/types';
import type { CropWorkbenchTab } from '@/components/CropWorkbenchModal';
import type { FlowerColorId, FlowerFamilyId } from '@/utils/flowerHybrid';

export interface FlowerJumpTarget {
  family: FlowerFamilyId;
  color: FlowerColorId;
  openDetail?: boolean;
}

export interface StarseaJumpTarget {
  id?: string;
  highlight?: string;
}

export interface WorkbenchBackEntry {
  fromPage: PageView;
  label: string;
  restore?: () => void;
}

export interface ShellContextValue {
  /** Per-instance transient focused task id for the desktop right detail pane. */
  selectedTaskByInstance: Record<string, string | null>;
  getSelectedTaskId: (instanceId: string | undefined) => string | null;
  setSelectedTaskId: (instanceId: string, taskId: string | null) => void;

  /** Collapsible bottom logs drawer on the desktop main workspace. */
  logsOpen: boolean;
  setLogsOpen: (open: boolean) => void;
  toggleLogs: () => void;

  /** Desktop connection popover visibility (lifecycle stays mounted persistently). */
  connectPopoverOpen: boolean;
  setConnectPopoverOpen: (open: boolean) => void;
  toggleConnectPopover: (anchor?: HTMLElement | null) => void;
  connectAnchorRef: RefObject<HTMLButtonElement | null>;
  activeConnectAnchorEl: HTMLElement | null;

  /** Narrow desktop temporary expanded sidebar overlay. */
  sidebarExpandedOverlay: boolean;
  setSidebarExpandedOverlay: (open: boolean) => void;

  /** Desktop navigation rail collapsed state (shared by sidebar and status bar). */
  sidebarCollapsed: boolean;
  toggleSidebarCollapsed: () => void;

  /** Mobile (<768px) slide-out navigation drawer state. */
  mobileDrawerOpen: boolean;
  setMobileDrawerOpen: (open: boolean) => void;
  toggleMobileDrawer: () => void;

  /** Add-task panel open state shared between Toolbar host and main workspace. */
  showAddTaskPanel: boolean;
  setShowAddTaskPanel: (open: boolean) => void;
  toggleAddTaskPanel: () => void;

  /** Cross-workbench navigation parameters across all 6 planning & handbook workbenches. */
  cropInitialTab: CropWorkbenchTab;
  cropJumpSeq: number;
  openCropPage: (tab?: CropWorkbenchTab, fromEntry?: WorkbenchBackEntry | null) => void;

  flowerJumpTarget: FlowerJumpTarget | null;
  flowerJumpSeq: number;
  openFlowerPage: (target?: FlowerJumpTarget | null, fromEntry?: WorkbenchBackEntry | null) => void;
  clearFlowerJumpTarget: () => void;

  cookingJumpRecipeId: string | null;
  cookingJumpSeq: number;
  openCookingPage: (recipeId?: string | null, fromEntry?: WorkbenchBackEntry | null) => void;
  clearCookingJumpRecipeId: () => void;

  neighborJumpId: string | null;
  neighborJumpSeq: number;
  openNeighborPage: (neighborId?: string | null, fromEntry?: WorkbenchBackEntry | null) => void;
  clearNeighborJumpId: () => void;

  creatureJumpId: string | null;
  creatureJumpSeq: number;
  openCreaturePage: (creatureId?: string | null, fromEntry?: WorkbenchBackEntry | null) => void;
  clearCreatureJumpId: () => void;

  starseaJumpTarget: StarseaJumpTarget | null;
  starseaJumpSeq: number;
  openStarseaPage: (target?: StarseaJumpTarget | null, fromEntry?: WorkbenchBackEntry | null) => void;
  clearStarseaJumpTarget: () => void;

  /** Cross-module back stack (sidebar root clicks clear it; cross-jumps push onto it). */
  backStack: WorkbenchBackEntry[];
  pushBackEntry: (entry: WorkbenchBackEntry) => void;
  popBackEntry: () => void;
  clearBackStack: () => void;
  aggregatorInitialPanel: 'channel' | SubscriptionPanel;
  navigateRootPage: (page: PageView, panel?: SubscriptionPanel) => void;

  /** Persistent portal slots for unique Toolbar & ConnectionPanel hosts. */
  toolbarSlotEl: HTMLDivElement | null;
  setToolbarSlotEl: (el: HTMLDivElement | null) => void;
  connectionSlotEl: HTMLDivElement | null;
  setConnectionSlotEl: (el: HTMLDivElement | null) => void;
}

const ShellContext = createContext<ShellContextValue | null>(null);

export interface ShellProviderProps {
  showAddTaskPanel: boolean;
  setShowAddTaskPanel: (open: boolean) => void;
  children: ReactNode;
}

export function ShellProvider({
  showAddTaskPanel,
  setShowAddTaskPanel,
  children,
}: ShellProviderProps) {
  const setCurrentPage = useAppStore((s) => s.setCurrentPage);

  const [selectedTaskByInstance, setSelectedTaskByInstance] = useState<
    Record<string, string | null>
  >({});
  const [logsOpen, setLogsOpen] = useState(false);
  const [connectPopoverOpen, setConnectPopoverOpen] = useState(false);
  const [activeConnectAnchorEl, setActiveConnectAnchorEl] = useState<HTMLElement | null>(null);
  const [sidebarExpandedOverlay, setSidebarExpandedOverlay] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const [cropInitialTab, setCropInitialTab] = useState<CropWorkbenchTab>('handbook');
  const [cropJumpSeq, setCropJumpSeq] = useState(0);
  const [flowerJumpTarget, setFlowerJumpTarget] = useState<FlowerJumpTarget | null>(null);
  const [flowerJumpSeq, setFlowerJumpSeq] = useState(0);
  const [cookingJumpRecipeId, setCookingJumpRecipeId] = useState<string | null>(null);
  const [cookingJumpSeq, setCookingJumpSeq] = useState(0);
  const [neighborJumpId, setNeighborJumpId] = useState<string | null>(null);
  const [neighborJumpSeq, setNeighborJumpSeq] = useState(0);
  const [creatureJumpId, setCreatureJumpId] = useState<string | null>(null);
  const [creatureJumpSeq, setCreatureJumpSeq] = useState(0);
  const [starseaJumpTarget, setStarseaJumpTarget] = useState<StarseaJumpTarget | null>(null);
  const [starseaJumpSeq, setStarseaJumpSeq] = useState(0);
  const [backStack, setBackStack] = useState<WorkbenchBackEntry[]>([]);
  const backStackRef = useRef<WorkbenchBackEntry[]>([]);
  const connectPopoverOpenRef = useRef(connectPopoverOpen);
  connectPopoverOpenRef.current = connectPopoverOpen;

  const [toolbarSlotEl, setToolbarSlotEl] = useState<HTMLDivElement | null>(null);
  const [connectionSlotEl, setConnectionSlotEl] = useState<HTMLDivElement | null>(null);
  const connectAnchorRef = useRef<HTMLButtonElement | null>(null);

  const getSelectedTaskId = useCallback(
    (instanceId: string | undefined) => {
      if (!instanceId) return null;
      return selectedTaskByInstance[instanceId] ?? null;
    },
    [selectedTaskByInstance],
  );

  const setSelectedTaskId = useCallback((instanceId: string, taskId: string | null) => {
    setSelectedTaskByInstance((prev) =>
      prev[instanceId] === taskId ? prev : { ...prev, [instanceId]: taskId },
    );
  }, []);

  const toggleLogs = useCallback(() => setLogsOpen((prev) => !prev), []);
  const toggleSidebarCollapsed = useCallback(() => setSidebarCollapsed((prev) => !prev), []);
  const toggleMobileDrawer = useCallback(() => setMobileDrawerOpen((prev) => !prev), []);
  const toggleConnectPopover = useCallback((anchor?: HTMLElement | null) => {
    const next = !connectPopoverOpenRef.current;
    connectPopoverOpenRef.current = next;
    setConnectPopoverOpen(next);
    if (next && anchor) {
      setActiveConnectAnchorEl(anchor);
    } else if (next) {
      setActiveConnectAnchorEl(null);
    }
  }, []);
  const toggleAddTaskPanel = useCallback(
    () => setShowAddTaskPanel(!showAddTaskPanel),
    [showAddTaskPanel, setShowAddTaskPanel],
  );

  const pushBackEntry = useCallback((entry: WorkbenchBackEntry) => {
    const next = [...backStackRef.current.slice(-11), entry];
    backStackRef.current = next;
    setBackStack(next);
  }, []);

  const clearBackStack = useCallback(() => {
    backStackRef.current = [];
    setBackStack([]);
  }, []);

  const popBackEntry = useCallback(() => {
    const prev = backStackRef.current;
    if (prev.length === 0) return;
    const top = prev[prev.length - 1];
    const next = prev.slice(0, -1);
    backStackRef.current = next;
    setBackStack(next);
    if (top.restore) {
      top.restore();
    } else {
      setCurrentPage(top.fromPage);
    }
  }, [setCurrentPage]);

  const [aggregatorInitialPanel, setAggregatorInitialPanel] = useState<'channel' | SubscriptionPanel>('channel');
  const navigateRootPage = useCallback(
    (page: PageView, panel?: SubscriptionPanel) => {
      setAggregatorInitialPanel(panel ?? 'channel');
      backStackRef.current = [];
      setBackStack([]);
      setFlowerJumpTarget(null);
      setCookingJumpRecipeId(null);
      setNeighborJumpId(null);
      setCreatureJumpId(null);
      setStarseaJumpTarget(null);
      setMobileDrawerOpen(false);
      setCurrentPage(page);
    },
    [setCurrentPage],
  );

  const openCropPage = useCallback(
    (tab: CropWorkbenchTab = 'handbook', fromEntry: WorkbenchBackEntry | null = null) => {
      if (fromEntry) pushBackEntry(fromEntry);
      setCropInitialTab(tab);
      setCropJumpSeq((s) => s + 1);
      setCurrentPage('crop');
    },
    [pushBackEntry, setCurrentPage],
  );

  const openFlowerPage = useCallback(
    (target: FlowerJumpTarget | null = null, fromEntry: WorkbenchBackEntry | null = null) => {
      if (fromEntry) pushBackEntry(fromEntry);
      setFlowerJumpTarget(target ? { ...target } : null);
      setFlowerJumpSeq((s) => s + 1);
      setCurrentPage('flower');
    },
    [pushBackEntry, setCurrentPage],
  );

  const openCookingPage = useCallback(
    (recipeId: string | null = null, fromEntry: WorkbenchBackEntry | null = null) => {
      if (fromEntry) pushBackEntry(fromEntry);
      setCookingJumpRecipeId(recipeId);
      setCookingJumpSeq((s) => s + 1);
      setCurrentPage('cooking');
    },
    [pushBackEntry, setCurrentPage],
  );

  const openNeighborPage = useCallback(
    (neighborId: string | null = null, fromEntry: WorkbenchBackEntry | null = null) => {
      if (fromEntry) pushBackEntry(fromEntry);
      setNeighborJumpId(neighborId);
      setNeighborJumpSeq((s) => s + 1);
      setCurrentPage('neighbor');
    },
    [pushBackEntry, setCurrentPage],
  );

  const openCreaturePage = useCallback(
    (creatureId: string | null = null, fromEntry: WorkbenchBackEntry | null = null) => {
      if (fromEntry) pushBackEntry(fromEntry);
      setCreatureJumpId(creatureId);
      setCreatureJumpSeq((s) => s + 1);
      setCurrentPage('creature');
    },
    [pushBackEntry, setCurrentPage],
  );

  const openStarseaPage = useCallback(
    (target: StarseaJumpTarget | null = null, fromEntry: WorkbenchBackEntry | null = null) => {
      if (fromEntry) pushBackEntry(fromEntry);
      setStarseaJumpTarget(target ? { ...target } : null);
      setStarseaJumpSeq((s) => s + 1);
      setCurrentPage('starsea');
    },
    [pushBackEntry, setCurrentPage],
  );

  const clearFlowerJumpTarget = useCallback(() => setFlowerJumpTarget(null), []);
  const clearCookingJumpRecipeId = useCallback(() => setCookingJumpRecipeId(null), []);
  const clearNeighborJumpId = useCallback(() => setNeighborJumpId(null), []);
  const clearCreatureJumpId = useCallback(() => setCreatureJumpId(null), []);
  const clearStarseaJumpTarget = useCallback(() => setStarseaJumpTarget(null), []);

  const value = useMemo<ShellContextValue>(
    () => ({
      selectedTaskByInstance,
      getSelectedTaskId,
      setSelectedTaskId,
      logsOpen,
      setLogsOpen,
      toggleLogs,
      connectPopoverOpen,
      setConnectPopoverOpen,
      toggleConnectPopover,
      connectAnchorRef,
      activeConnectAnchorEl,
      sidebarExpandedOverlay,
      setSidebarExpandedOverlay,
      sidebarCollapsed,
      toggleSidebarCollapsed,
      mobileDrawerOpen,
      setMobileDrawerOpen,
      toggleMobileDrawer,
      showAddTaskPanel,
      setShowAddTaskPanel,
      toggleAddTaskPanel,
      cropInitialTab,
      cropJumpSeq,
      openCropPage,
      flowerJumpTarget,
      flowerJumpSeq,
      openFlowerPage,
      clearFlowerJumpTarget,
      cookingJumpRecipeId,
      cookingJumpSeq,
      openCookingPage,
      clearCookingJumpRecipeId,
      neighborJumpId,
      neighborJumpSeq,
      openNeighborPage,
      clearNeighborJumpId,
      creatureJumpId,
      creatureJumpSeq,
      openCreaturePage,
      clearCreatureJumpId,
      starseaJumpTarget,
      starseaJumpSeq,
      openStarseaPage,
      clearStarseaJumpTarget,
      backStack,
      pushBackEntry,
      popBackEntry,
      clearBackStack,
      aggregatorInitialPanel,
      navigateRootPage,
      toolbarSlotEl,
      setToolbarSlotEl,
      connectionSlotEl,
      setConnectionSlotEl,
    }),
    [
      selectedTaskByInstance,
      getSelectedTaskId,
      setSelectedTaskId,
      logsOpen,
      toggleLogs,
      connectPopoverOpen,
      toggleConnectPopover,
      activeConnectAnchorEl,
      sidebarExpandedOverlay,
      sidebarCollapsed,
      toggleSidebarCollapsed,
      mobileDrawerOpen,
      toggleMobileDrawer,
      showAddTaskPanel,
      setShowAddTaskPanel,
      toggleAddTaskPanel,
      cropInitialTab,
      cropJumpSeq,
      openCropPage,
      flowerJumpTarget,
      flowerJumpSeq,
      openFlowerPage,
      clearFlowerJumpTarget,
      cookingJumpRecipeId,
      cookingJumpSeq,
      openCookingPage,
      clearCookingJumpRecipeId,
      neighborJumpId,
      neighborJumpSeq,
      openNeighborPage,
      clearNeighborJumpId,
      creatureJumpId,
      creatureJumpSeq,
      openCreaturePage,
      clearCreatureJumpId,
      starseaJumpTarget,
      starseaJumpSeq,
      openStarseaPage,
      clearStarseaJumpTarget,
      backStack,
      pushBackEntry,
      popBackEntry,
      clearBackStack,
      aggregatorInitialPanel,
      navigateRootPage,
      toolbarSlotEl,
      connectionSlotEl,
    ],
  );

  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

export function useShell(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) {
    throw new Error('useShell must be used inside ShellProvider');
  }
  return ctx;
}

export function useOptionalShell(): ShellContextValue | null {
  return useContext(ShellContext);
}

type SubscriptionPanel = 'subscriptions' | 'priceSubscriptions';
