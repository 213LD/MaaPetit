import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, MoreHorizontal } from 'lucide-react';
import clsx from 'clsx';
import { useDropdownPosition } from '../ui/SelectDropdown';

export interface AggregatorTabItem {
  id: string;
  domId: string;
  label: string;
  icon?: ReactNode;
  badge?: number;
}

export interface TabRailLayoutInput {
  tabWidths: readonly number[];
  availableWidth: number;
  compactTriggerWidth: number;
  activeTriggerWidth?: number;
  activeIndex: number;
  gap?: number;
  railPadding?: number;
}

export interface TabRailLayoutResult {
  visibleCount: number;
  hasOverflow: boolean;
  activeInOverflow: boolean;
}

/**
 * Pure Priority+ overflow tab layout calculator:
 * - When all tabs fit in `availableWidth`, renders every tab horizontally with no dropdown.
 * - When space is insufficient (e.g. narrower desktop window or longer localized labels),
 *   keeps as many unclipped leading tabs visible as fit and moves remaining tabs into the
 *   overflow dropdown.
 * - When the active tab is itself in the overflow set, reserves `activeTriggerWidth` so
 *   the active overflow trigger pill never clips or oscillates.
 */
export function computeVisibleTabCount({
  tabWidths,
  availableWidth,
  compactTriggerWidth,
  activeTriggerWidth,
  activeIndex,
  gap = 4,
  railPadding = 12,
}: TabRailLayoutInput): TabRailLayoutResult {
  const n = tabWidths.length;
  if (n === 0 || availableWidth <= 0) {
    return { visibleCount: n, hasOverflow: false, activeInOverflow: false };
  }

  let totalAll = railPadding + gap * Math.max(0, n - 1);
  for (let i = 0; i < n; i++) totalAll += tabWidths[i];
  if (totalAll <= availableWidth) {
    return { visibleCount: n, hasOverflow: false, activeInOverflow: false };
  }

  const fitWithTrigger = (triggerWidth: number): number => {
    const budget = availableWidth - railPadding - triggerWidth;
    if (budget <= 0) return 0;
    let used = 0;
    let count = 0;
    for (let i = 0; i < n; i++) {
      // Every visible tab before the overflow trigger needs its own width plus the gap before the trigger.
      const needed = used + tabWidths[i] + gap;
      if (needed <= budget) {
        used = needed;
        count++;
      } else {
        break;
      }
    }
    return count;
  };

  const compactCount = fitWithTrigger(compactTriggerWidth);
  if (activeIndex < 0 || activeIndex < compactCount) {
    return { visibleCount: compactCount, hasOverflow: true, activeInOverflow: false };
  }

  const activeCount = fitWithTrigger(
    Math.max(compactTriggerWidth, activeTriggerWidth ?? compactTriggerWidth),
  );
  return { visibleCount: activeCount, hasOverflow: true, activeInOverflow: true };
}

interface AggregatorTabRailProps {
  tabs: readonly AggregatorTabItem[];
  activeId: string;
  onSelect: (id: string) => void;
  ariaLabel: string;
  moreLabel: string;
  panelId?: string;
}

const RAIL_GAP = 4;
// 4px left + 4px right padding + 2px borders + 2px subpixel safety cushion
const RAIL_CHROME_PX = 12;

export function AggregatorTabRail({
  tabs,
  activeId,
  onSelect,
  ariaLabel,
  moreLabel,
  panelId = 'aggregator-panel',
}: AggregatorTabRailProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const tabProbeRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const compactTriggerProbeRef = useRef<HTMLSpanElement>(null);
  const activeTriggerProbeRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const [menuOpen, setMenuOpen] = useState(false);
  const [layout, setLayout] = useState<TabRailLayoutResult>(() => ({
    visibleCount: tabs.length,
    hasOverflow: false,
    activeInOverflow: false,
  }));

  const activeIndex = useMemo(
    () => tabs.findIndex((tab) => tab.id === activeId),
    [tabs, activeId],
  );
  const activeTab = activeIndex >= 0 ? tabs[activeIndex] : tabs[0];
  const tabsSignature = useMemo(
    () => tabs.map((tab) => `${tab.id}:${tab.label}:${tab.badge ?? ''}`).join('|'),
    [tabs],
  );

  const measure = useCallback(() => {
    tabProbeRefs.current.length = tabs.length;
    const container = containerRef.current;
    if (!container) return;
    const availableWidth = Math.floor(container.clientWidth);
    if (availableWidth <= 0) return;

    const tabWidths = tabs.map((_, idx) => {
      const el = tabProbeRefs.current[idx];
      return el ? Math.ceil(el.getBoundingClientRect().width) : 0;
    });
    if (tabWidths.some((w) => w <= 0)) return;

    const compactTriggerWidth = compactTriggerProbeRef.current
      ? Math.ceil(compactTriggerProbeRef.current.getBoundingClientRect().width)
      : 60;
    const activeTriggerWidth = activeTriggerProbeRef.current
      ? Math.ceil(activeTriggerProbeRef.current.getBoundingClientRect().width)
      : compactTriggerWidth;

    const next = computeVisibleTabCount({
      tabWidths,
      availableWidth,
      compactTriggerWidth,
      activeTriggerWidth,
      activeIndex,
      gap: RAIL_GAP,
      railPadding: RAIL_CHROME_PX,
    });

    setLayout((prev) =>
      prev.visibleCount === next.visibleCount &&
      prev.hasOverflow === next.hasOverflow &&
      prev.activeInOverflow === next.activeInOverflow
        ? prev
        : next,
    );
  }, [tabs, activeIndex]);

  useEffect(() => {
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    let active = true;
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (fonts?.ready) {
      void fonts.ready.then(() => {
        if (active) measure();
      });
    }
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [measure, tabsSignature]);

  const visibleCount = Math.min(layout.visibleCount, tabs.length);
  const visibleTabs = tabs.slice(0, visibleCount);
  const overflowTabs = tabs.slice(visibleCount);
  const hasOverflow = overflowTabs.length > 0;
  const activeIsVisible = visibleTabs.some((tab) => tab.id === activeId);
  const activeInOverflow = hasOverflow && overflowTabs.some((tab) => tab.id === activeId);

  useEffect(() => {
    if (!hasOverflow && menuOpen) setMenuOpen(false);
  }, [hasOverflow, menuOpen]);

  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const { position, hasWallpaper, portalZClass } = useDropdownPosition({
    open: menuOpen,
    triggerRef,
    menuRef,
    onClose: closeMenu,
    minWidth: 210,
    maxMenuHeight: 360,
    align: 'end',
  });

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
    if (!items || items.length === 0) return;
    const currentIndex = Array.from(items).indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    else if (event.key === 'ArrowUp') nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = items.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    items[nextIndex]?.focus();
  };

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (visibleTabs.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % visibleTabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + visibleTabs.length) % visibleTabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = visibleTabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = visibleTabs[nextIndex];
    onSelect(target.id);
    document.getElementById(target.domId)?.focus();
  };

  return (
    <div ref={containerRef} className="relative flex-1 min-w-0 flex items-center">
      {/* Off-flow measurement probes (non-interactive spans so tablist semantics stay clean) */}
      <div
        aria-hidden="true"
        className="pointer-events-none invisible fixed -top-[9999px] -left-[9999px] inline-flex items-center gap-1 whitespace-nowrap"
      >
        {tabs.map((tab, idx) => (
          <span
            key={tab.id}
            ref={(el) => {
              tabProbeRefs.current[idx] = el;
            }}
            className="mp-rail-tab font-semibold"
          >
            {tab.icon}
            <span>{tab.label}</span>
            {tab.badge !== undefined && <span className="tabular-nums">{tab.badge}</span>}
          </span>
        ))}
        <span ref={compactTriggerProbeRef} className="mp-rail-tab !px-2.5 gap-1 font-semibold">
          <MoreHorizontal className="w-3.5 h-3.5 shrink-0" />
          <span className="tabular-nums text-xs">+{tabs.length}</span>
          <ChevronDown className="w-3 h-3 shrink-0" />
        </span>
        {activeTab && (
          <span ref={activeTriggerProbeRef} className="mp-rail-tab !px-2.5 gap-1.5 font-semibold">
            {activeTab.icon}
            <span className="max-w-[160px] truncate">{activeTab.label}</span>
            {activeTab.badge !== undefined && (
              <span className="tabular-nums">{activeTab.badge}</span>
            )}
            <ChevronDown className="w-3 h-3 shrink-0" />
          </span>
        )}
      </div>

      <div
        role="tablist"
        aria-label={ariaLabel}
        data-testid="aggregator-tab-rail"
        className="mp-rail min-w-0"
      >
        <div className="inline-flex items-center gap-1 min-w-0">
          {visibleTabs.map((tab, idx) => {
            const selected = tab.id === activeId;
            return (
              <button
                key={tab.id}
                type="button"
                id={tab.domId}
                role="tab"
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected || (!activeIsVisible && idx === 0) ? 0 : -1}
                className={clsx('mp-rail-tab', selected && 'is-active')}
                onClick={() => onSelect(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, idx)}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.badge !== undefined && <span className="tabular-nums">{tab.badge}</span>}
              </button>
            );
          })}
          {hasOverflow && (
            <button
              ref={triggerRef}
              type="button"
              data-testid="aggregator-tab-overflow-trigger"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              aria-label={activeInOverflow && activeTab ? `${activeTab.label} · ${moreLabel}` : moreLabel}
              title={moreLabel}
              className={clsx(
                'mp-rail-tab !px-2.5 shrink-0',
                activeInOverflow ? 'is-active gap-1.5' : 'gap-1',
              )}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              {activeInOverflow && activeTab ? (
                <>
                  {activeTab.icon}
                  <span className="max-w-[160px] truncate">{activeTab.label}</span>
                  {activeTab.badge !== undefined && (
                    <span className="tabular-nums">{activeTab.badge}</span>
                  )}
                </>
              ) : (
                <>
                  <MoreHorizontal className="w-3.5 h-3.5 shrink-0" />
                  <span className="tabular-nums text-xs">+{overflowTabs.length}</span>
                </>
              )}
              <ChevronDown
                className={clsx(
                  'w-3 h-3 shrink-0 transition-transform duration-150',
                  menuOpen && 'rotate-180',
                )}
              />
            </button>
          )}
        </div>
      </div>

      {menuOpen &&
        position &&
        typeof document !== 'undefined' &&
        createPortal(
          (() => {
            const menuContent = (
              <div
                ref={menuRef}
                id={menuId}
                role="menu"
                aria-label={moreLabel}
                onKeyDown={handleMenuKeyDown}
                style={{
                  position: 'fixed',
                  top: position.top,
                  bottom: position.bottom,
                  left: position.left,
                  minWidth: position.width,
                  maxHeight: position.maxHeight,
                }}
                className={clsx(
                  'mxu-overlay-surface overflow-y-auto rounded-[10px] border border-border-strong bg-bg-elevated p-1 shadow-[var(--mp-shadow-popover)]',
                  portalZClass,
                )}
              >
                {overflowTabs.map((tab) => {
                  const selected = tab.id === activeId;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={clsx(
                        'w-full flex items-center justify-between gap-2.5 rounded-[7px] px-2.5 py-2 text-left text-[13px] transition-colors',
                        selected
                          ? 'bg-[var(--mp-accent-soft)] text-accent font-semibold'
                          : 'text-text-primary hover:bg-bg-hover font-medium',
                      )}
                      onClick={() => {
                        onSelect(tab.id);
                        setMenuOpen(false);
                      }}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        {tab.icon}
                        <span className="whitespace-nowrap">{tab.label}</span>
                      </span>
                      <span className="inline-flex items-center gap-1.5 shrink-0">
                        {tab.badge !== undefined && (
                          <span className="text-xs text-text-muted tabular-nums">{tab.badge}</span>
                        )}
                        {selected && <Check className="w-3.5 h-3.5 text-accent" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
            return hasWallpaper ? <div className="has-background-image">{menuContent}</div> : menuContent;
          })(),
          document.body,
        )}
    </div>
  );
}
