import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { SelectionIndicator } from './SelectionIndicator';
import { findNextEnabledOptionIndex } from './SelectDropdown';
import { computeTabRailWheelScrollDelta } from '@/utils/tabBarWheelScroll';
import {
  computeTabRailScrollLeftForItem,
  resolveTabRailWheelTarget,
} from './tabRailScroll';

export type TabRailMode = 'readonly' | 'editable';

export interface TabRailCloseState {
  /** Whether the close button is currently available. */
  canClose: boolean;
  /** Whether the tab can visually reserve room for a close affordance. */
  isClosable?: boolean;
  isClosing?: boolean;
  isCloseVisible?: boolean;
  isCloseArmed?: boolean;
}

export interface TabRailItem<T extends string> {
  id: T;
  content: ReactNode;
  ariaLabel?: string;
  domId?: string;
  controls?: string;
  disabled?: boolean;
  title?: string;
  isRunning?: boolean;
  close?: TabRailCloseState;
}

export interface TabRailEditingState<T extends string> {
  id: T;
  value: string;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}

export interface TabRailEditableOptions<T extends string> {
  editing: TabRailEditingState<T> | null;
  closeLabel: string;
  renameHint?: string;
  onStartEdit?: (id: T) => void;
  onClose?: (id: T) => void;
  onContextMenu?: (id: T, event: ReactMouseEvent<HTMLElement>) => void;
  onPointerEnter?: (id: T) => void;
  onPointerLeave?: (id: T) => void;
  onPointerDown?: (id: T) => void;
}

export interface TabRailProps<T extends string> {
  mode?: TabRailMode;
  items: readonly TabRailItem<T>[];
  activeId: T | null;
  onSelect: (id: T) => void;
  ariaLabel: string;
  className?: string;
  scrollClassName?: string;
  showEdgeFades?: boolean;
  layoutKey?: string;
  /** Increment to reveal the current tab again even when the active id did not change. */
  revealToken?: number;
  trailing?: ReactNode;
  editable?: TabRailEditableOptions<T>;
  onOverflowChange?: (overflow: boolean) => void;
}

const isClosingItem = <T extends string>(item: TabRailItem<T>) => Boolean(item.close?.isClosing);
const isDisabledItem = <T extends string>(item: TabRailItem<T>) =>
  Boolean(item.disabled || isClosingItem(item));

/**
 * Shared horizontal tab rail:
 * - The mouse wheel scrolls the rail itself and never changes the active tab.
 * - Selection is controlled and animated with SelectionIndicator.
 * - "readonly" is the page-navigation style; "editable" is the automatic-flow style.
 * - Page-owned business actions stay in callbacks; the rail owns only display/interaction state.
 */
export function TabRail<T extends string>({
  mode = 'readonly',
  items,
  activeId,
  onSelect,
  ariaLabel,
  className,
  scrollClassName,
  showEdgeFades = false,
  layoutKey,
  revealToken = 0,
  trailing,
  editable,
  onOverflowChange,
}: TabRailProps<T>) {
  const isEditable = mode === 'editable' && editable !== undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<T, HTMLElement>());
  const scrollTargetRef = useRef<number | null>(null);
  const scrollPositionRef = useRef<number | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const lastFrameRef = useRef(0);
  const overflowRef = useRef(false);
  const edgesRef = useRef({ left: false, right: false });
  const [overflow, setOverflow] = useState(false);
  const [edges, setEdges] = useState({ left: false, right: false });
  const interfaceMotionEnabled = useAppStore((state) => state.interfaceMotionEnabled);

  const updateOverflow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nextOverflow = el.scrollWidth > el.clientWidth + 4;
    const nextLeft = nextOverflow && el.scrollLeft > 4;
    const nextRight = nextOverflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    if (nextOverflow !== overflowRef.current) {
      overflowRef.current = nextOverflow;
      setOverflow(nextOverflow);
    }
    if (nextLeft !== edgesRef.current.left || nextRight !== edgesRef.current.right) {
      edgesRef.current = { left: nextLeft, right: nextRight };
      setEdges({ left: nextLeft, right: nextRight });
    }
  }, []);

  useEffect(() => {
    onOverflowChange?.(overflow);
  }, [overflow, onOverflowChange]);

  const stopScrollAnimation = useCallback(() => {
    if (animationFrameRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(animationFrameRef.current);
      }
      animationFrameRef.current = null;
    }
    scrollTargetRef.current = null;
    scrollPositionRef.current = null;
    lastFrameRef.current = 0;
  }, []);

  const animateScrollTo = useCallback(
    (rawTarget: number, immediate = false) => {
      const el = scrollRef.current;
      if (!el) return;
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      const target = Math.max(0, Math.min(maxScroll, rawTarget));
      const shouldAnimate =
        interfaceMotionEnabled &&
        typeof window !== 'undefined' &&
        (typeof window.matchMedia !== 'function' ||
          !window.matchMedia('(prefers-reduced-motion: reduce)').matches);

      if (
        immediate ||
        !shouldAnimate ||
        typeof requestAnimationFrame !== 'function'
      ) {
        stopScrollAnimation();
        if (Math.abs(el.scrollLeft - target) > 0.5) {
          el.scrollLeft = target;
        }
        updateOverflow();
        return;
      }

      scrollTargetRef.current = target;
      if (animationFrameRef.current !== null) return;
      scrollPositionRef.current = el.scrollLeft;

      const tick = (timestamp: number) => {
        const node = scrollRef.current;
        if (!node || scrollTargetRef.current === null) {
          animationFrameRef.current = null;
          scrollTargetRef.current = null;
          scrollPositionRef.current = null;
          return;
        }
        const maxNow = Math.max(0, node.scrollWidth - node.clientWidth);
        const goal = Math.max(0, Math.min(maxNow, scrollTargetRef.current));
        const current = scrollPositionRef.current ?? node.scrollLeft;
        const diff = goal - current;
        if (Math.abs(diff) < 0.5) {
          node.scrollLeft = goal;
          scrollPositionRef.current = null;
          scrollTargetRef.current = null;
          animationFrameRef.current = null;
          lastFrameRef.current = 0;
          updateOverflow();
          return;
        }
        if (lastFrameRef.current === 0) lastFrameRef.current = timestamp;
        const elapsed = Math.max(0, Math.min(64, timestamp - lastFrameRef.current));
        lastFrameRef.current = timestamp;
        const alpha = 1 - Math.exp(-Math.max(elapsed || 16, 1) / 95);
        const next = current + diff * alpha;
        scrollPositionRef.current = next;
        node.scrollLeft = next;
        updateOverflow();
        animationFrameRef.current = requestAnimationFrame(tick);
      };

      animationFrameRef.current = requestAnimationFrame(tick);
    },
    [interfaceMotionEnabled, stopScrollAnimation, updateOverflow],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) {
        stopScrollAnimation();
        return;
      }
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 1) return;
      const delta = computeTabRailWheelScrollDelta(event.deltaX, event.deltaY, event.deltaMode);
      if (delta === 0) {
        if (event.deltaX !== 0) stopScrollAnimation();
        return;
      }
      const baseTarget = scrollTargetRef.current ?? el.scrollLeft;
      const nextTarget = resolveTabRailWheelTarget(baseTarget, delta, maxScroll);
      if (nextTarget === null) return;
      event.preventDefault();
      animateScrollTo(nextTarget);
    };

    const cancelOnUserScroll = () => stopScrollAnimation();
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchstart', cancelOnUserScroll, { passive: true });
    el.addEventListener('pointerdown', cancelOnUserScroll);

    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', cancelOnUserScroll);
      el.removeEventListener('pointerdown', cancelOnUserScroll);
    };
  }, [animateScrollTo, stopScrollAnimation]);

  const itemIdSignature = items.map((item) => item.id).join('\u0001');

  useEffect(() => {
    updateOverflow();
    const el = scrollRef.current;
    if (!el) return;
    const frame =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(updateOverflow)
        : null;
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (frame !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(frame);
        }
      };
    }
    const observer = new ResizeObserver(updateOverflow);
    observer.observe(el);
    itemRefs.current.forEach((node) => observer.observe(node));
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
      observer.disconnect();
    };
  }, [itemIdSignature, updateOverflow]);

  useEffect(() => {
    if (activeId === null) return;
    const frame =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            const el = scrollRef.current;
            const item = itemRefs.current.get(activeId);
            if (
              !el ||
              !item ||
              typeof el.getBoundingClientRect !== 'function' ||
              typeof item.getBoundingClientRect !== 'function'
            ) return;
            const elRect = el.getBoundingClientRect();
            const itemRect = item.getBoundingClientRect();
            const nextScrollLeft = computeTabRailScrollLeftForItem({
              scrollLeft: el.scrollLeft,
              clientWidth: el.clientWidth,
              scrollWidth: el.scrollWidth,
              itemLeft: el.scrollLeft + (itemRect.left - elRect.left),
              itemWidth: itemRect.width,
            });
            if (Math.abs(nextScrollLeft - el.scrollLeft) > 0.5) {
              animateScrollTo(nextScrollLeft);
            }
          })
        : null;
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
    };
  }, [activeId, itemIdSignature, layoutKey, overflow, revealToken, animateScrollTo]);

  useEffect(() => stopScrollAnimation, [stopScrollAnimation]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, currentId: T) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.target !== event.currentTarget) return;
      if (isEditable && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        const currentItem = items.find((item) => item.id === currentId);
        if (
          currentItem &&
          !isDisabledItem(currentItem) &&
          editable?.editing?.id !== currentItem.id
        ) {
          onSelect(currentItem.id);
        }
        return;
      }
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();

      const currentIndex = items.findIndex((item) => item.id === currentId);
      const step: 1 | -1 = event.key === 'ArrowLeft' ? -1 : 1;
      const startIndex =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? items.length - 1
            : currentIndex + step;
      const keyboardItems = items.map((item) => ({ disabled: isDisabledItem(item) }));
      const nextIndex =
        event.key === 'Home'
          ? findNextEnabledOptionIndex(keyboardItems, 0, 1)
          : event.key === 'End'
            ? findNextEnabledOptionIndex(keyboardItems, keyboardItems.length - 1, -1)
            : findNextEnabledOptionIndex(keyboardItems, startIndex, step);
      if (nextIndex < 0) return;
      const nextItem = items[nextIndex];
      if (!nextItem) return;
      if (nextItem.id !== activeId) onSelect(nextItem.id);
      itemRefs.current.get(nextItem.id)?.focus();
    },
    [activeId, editable?.editing?.id, isEditable, items, onSelect],
  );

  const selectItem = (item: TabRailItem<T>) => {
    if (isDisabledItem(item)) return;
    if (isEditable && editable?.editing?.id === item.id) return;
    onSelect(item.id);
  };

  const activeFocusableItem = items.find(
    (item) => item.id === activeId && !isDisabledItem(item),
  );
  const focusableItemId =
    activeFocusableItem?.id ?? items.find((item) => !isDisabledItem(item))?.id ?? null;

  return (
    <div className={clsx('mp-rail min-w-0', className)} data-mp-tab-rail="">
      <div className="relative min-w-0 flex-1 overflow-hidden flex items-center">
        <div
          ref={scrollRef}
          role="tablist"
          aria-label={ariaLabel}
          className={clsx(
            'relative mp-rail-scroll mp-has-selection-indicator',
            scrollClassName,
          )}
          onScroll={updateOverflow}
        >
          <SelectionIndicator
            containerRef={scrollRef}
            activeKey={activeId ?? ''}
            variant="segmented"
            layoutKey={layoutKey}
          />
          {items.map((item) => {
            const active = item.id === activeId;
            const editing = isEditable && editable?.editing?.id === item.id;
            const editingState = editing && editable ? editable.editing : null;
            const close = item.close;
            const showClose = Boolean(isEditable && close?.canClose && !editing);
            const hasCloseLayout = Boolean(
              isEditable &&
                !editing &&
                ((close?.isClosable ?? close?.canClose) || close?.isClosing),
            );
            const setItemRef = (node: HTMLElement | null) => {
              if (node) itemRefs.current.set(item.id, node);
              else itemRefs.current.delete(item.id);
            };

            if (isEditable) {
              return (
                <div
                  key={item.id}
                  ref={setItemRef}
                  id={item.domId}
                  role="tab"
                  aria-selected={active}
                  aria-controls={item.controls}
                  aria-label={item.ariaLabel}
                  aria-disabled={item.disabled || undefined}
                  tabIndex={item.id === focusableItemId ? 0 : -1}
                  data-selection-key={item.id}
                  data-mp-tab-id={item.id}
                  className={clsx(
                    'relative z-[1] group mp-rail-tab max-w-[168px]',
                    active && 'active',
                    hasCloseLayout && 'mp-rail-tab-closable',
                    close?.isCloseVisible && 'is-close-visible',
                    close?.isCloseArmed && 'is-close-armed',
                    item.disabled && 'opacity-50 cursor-not-allowed',
                  )}
                  onClick={() => selectItem(item)}
                  onDoubleClick={(event) => {
                    if (!editable?.onStartEdit || isDisabledItem(item) || editing) return;
                    if ((event.target as HTMLElement | null)?.closest('.mp-rail-tab-close')) {
                      return;
                    }
                    event.stopPropagation();
                    editable.onStartEdit(item.id);
                  }}
                  onContextMenu={(event) => {
                    if (!isEditable) return;
                    if (close?.isClosing) {
                      event.preventDefault();
                      return;
                    }
                    if (!editable?.onContextMenu) return;
                    event.preventDefault();
                    editable.onContextMenu(item.id, event);
                  }}
                  onMouseDown={(event) => {
                    if (event.button === 1 && close?.canClose) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1 || !close?.canClose || close.isClosing) return;
                    event.preventDefault();
                    event.stopPropagation();
                    editable?.onClose?.(item.id);
                  }}
                  onPointerEnter={() => editable?.onPointerEnter?.(item.id)}
                  onPointerLeave={() => editable?.onPointerLeave?.(item.id)}
                  onPointerDown={() => editable?.onPointerDown?.(item.id)}
                  onKeyDown={(event) => handleKeyDown(event, item.id)}
                >
                  {editingState ? (
                    <input
                      type="text"
                      value={editingState.value}
                      autoFocus
                      aria-label={editable?.renameHint}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => editingState.onChange(event.target.value)}
                      onBlur={editingState.onCommit}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === 'Enter') editingState.onCommit();
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          editingState.onCancel();
                        }
                      }}
                      className="w-28 h-6 px-1.5 text-xs rounded-[4px] border border-accent bg-bg-elevated text-text-primary focus:outline-none"
                    />
                  ) : (
                    <>
                      {item.isRunning && (
                        <span className="w-2 h-2 rounded-full bg-accent task-running-indicator shrink-0" />
                      )}
                      <span
                        className={clsx('truncate', hasCloseLayout && 'mp-rail-tab-label')}
                        title={editable?.renameHint ?? item.title}
                      >
                        {item.content}
                      </span>
                      {showClose && (
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            editable?.onClose?.(item.id);
                          }}
                          aria-label={editable?.closeLabel}
                          title={editable?.closeLabel}
                          className="mp-rail-tab-close w-4 h-4 rounded text-text-muted"
                        >
                          <X className="w-3.5 h-3.5" strokeWidth={2} />
                        </button>
                      )}
                    </>
                  )}
                </div>
              );
            }

            return (
              <button
                key={item.id}
                ref={setItemRef}
                id={item.domId}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={item.controls}
                aria-label={item.ariaLabel}
                disabled={item.disabled}
                tabIndex={item.id === focusableItemId ? 0 : -1}
                title={item.title}
                data-selection-key={item.id}
                data-mp-tab-id={item.id}
                className={clsx(
                  'mp-rail-tab relative z-[1]',
                  active && 'is-active',
                )}
                onClick={() => selectItem(item)}
                onKeyDown={(event) => handleKeyDown(event, item.id)}
              >
                {item.content}
              </button>
            );
          })}
        </div>
        {showEdgeFades && overflow && (
          <>
            {edges.left && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0 w-4 bg-gradient-to-r from-[var(--color-bg-panel)] to-transparent"
              />
            )}
            {edges.right && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-[var(--color-bg-panel)] to-transparent"
              />
            )}
          </>
        )}
      </div>
      {trailing}
    </div>
  );
}
