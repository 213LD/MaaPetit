import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import clsx from 'clsx';
import { Tooltip } from './Tooltip';

export interface SelectDropdownOption {
  value: string;
  /** Plain accessible text for screen readers, aria-label, and fallback display. */
  label: string;
  /** Optional rich visual content rendered inside trigger/option instead of plain `label`. */
  renderLabel?: ReactNode;
  /** Optional secondary caption shown in the open menu (e.g. window class or incompatibility reason). */
  description?: string;
  /** Optional leading element (status dot, icon, etc.). */
  leading?: ReactNode;
  disabled?: boolean;
  disabledReason?: string;
}

export interface DropdownPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: 'top' | 'bottom';
}

export interface ComputeDropdownPositionInput {
  triggerRect: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right' | 'width'>;
  viewportWidth: number;
  viewportHeight: number;
  viewportTopOffset?: number;
  minWidth?: number;
  maxMenuHeight?: number;
  align?: 'start' | 'end';
}

/**
 * Pure positioning calculator for portaled select menus:
 * - Respects top chrome offset (e.g. 32px Windows Tauri custom titlebar) and visual viewport bounds.
 * - Never enforces an artificial min-height that overflows small/keyboard-shrunk viewports.
 */
export function computeDropdownPosition({
  triggerRect,
  viewportWidth,
  viewportHeight,
  viewportTopOffset = 0,
  minWidth = 160,
  maxMenuHeight = 260,
  align = 'end',
}: ComputeDropdownPositionInput): DropdownPosition | null {
  if (triggerRect.bottom < viewportTopOffset || triggerRect.top > viewportHeight) {
    return null;
  }

  const margin = 8;
  const offset = 4;
  const safeTop = Math.max(margin, viewportTopOffset + 4);
  const maxAllowedWidth = Math.max(0, viewportWidth - margin * 2);
  const targetWidth = Math.min(Math.max(triggerRect.width, minWidth), maxAllowedWidth);

  let left = align === 'start' ? triggerRect.left : triggerRect.right - targetWidth;
  if (left < margin) {
    left = Math.max(margin, triggerRect.left);
  }
  if (left + targetWidth > viewportWidth - margin) {
    left = Math.max(margin, viewportWidth - targetWidth - margin);
  }

  const spaceBelow = Math.max(0, viewportHeight - triggerRect.bottom - offset - margin);
  const spaceAbove = Math.max(0, triggerRect.top - offset - safeTop);
  const shouldFlip = spaceBelow < Math.min(200, maxMenuHeight) && spaceAbove > spaceBelow;

  if (shouldFlip) {
    return {
      bottom: Math.max(margin, viewportHeight - triggerRect.top + offset),
      left,
      width: targetWidth,
      maxHeight: Math.min(maxMenuHeight, spaceAbove),
      placement: 'top',
    };
  }

  return {
    top: triggerRect.bottom + offset,
    left,
    width: targetWidth,
    maxHeight: Math.min(maxMenuHeight, spaceBelow),
    placement: 'bottom',
  };
}

/**
 * Owner-scoped registry of open portaled select menus so parent popovers (e.g. ConnectPopover)
 * treat ONLY menus opened by themselves as inside clicks, never menus from unrelated overlays.
 */
const ownedMenuElements = new Map<string, Set<HTMLElement>>();

export function registerOwnedSelectMenu(ownerId: string, el: HTMLElement): () => void {
  let set = ownedMenuElements.get(ownerId);
  if (!set) {
    set = new Set();
    ownedMenuElements.set(ownerId, set);
  }
  set.add(el);
  return () => {
    const current = ownedMenuElements.get(ownerId);
    if (!current) return;
    current.delete(el);
    if (current.size === 0) {
      ownedMenuElements.delete(ownerId);
    }
  };
}

export function isTargetInsideOwnedSelectMenu(ownerId: string, target: Node | null): boolean {
  if (!target) return false;
  const set = ownedMenuElements.get(ownerId);
  if (!set) return false;
  for (const el of set) {
    if (el.contains(target)) return true;
  }
  return false;
}

export function findNextEnabledOptionIndex(
  options: readonly Pick<SelectDropdownOption, 'disabled'>[],
  startIndex: number,
  step: 1 | -1,
): number {
  const len = options.length;
  if (len === 0) return -1;
  for (let i = 0; i < len; i++) {
    const idx = (startIndex + step * i + len * 2) % len;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

function readTitlebarOffsetPx(): number {
  if (typeof document === 'undefined') return 0;
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue('--mp-titlebar-height')
    .trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function useDropdownPosition({
  open,
  triggerRef,
  menuRef,
  onClose,
  minWidth = 180,
  maxMenuHeight = 260,
  align = 'end',
  ownerId,
}: {
  open: boolean;
  triggerRef: React.RefObject<HTMLElement | null>;
  menuRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  minWidth?: number;
  maxMenuHeight?: number;
  align?: 'start' | 'end';
  ownerId?: string;
}) {
  const [position, setPosition] = useState<DropdownPosition | null>(null);
  const [hasWallpaper, setHasWallpaper] = useState(false);
  const [portalZClass, setPortalZClass] = useState('z-[145]');

  const updatePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl) return;

    const rect = triggerEl.getBoundingClientRect();
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const viewportWidth = vv ? vv.width : window.innerWidth;
    const viewportHeight = vv ? vv.height : window.innerHeight;
    const nextPos = computeDropdownPosition({
      triggerRect: rect,
      viewportWidth,
      viewportHeight,
      viewportTopOffset: readTitlebarOffsetPx(),
      minWidth,
      maxMenuHeight,
      align,
    });

    if (!nextPos) {
      onClose();
      return;
    }

    setPosition(nextPos);
    setHasWallpaper(Boolean(triggerEl.closest('.has-background-image')));
    setPortalZClass(triggerEl.closest('[data-mp-blocking-modal="true"]') ? 'z-[160]' : 'z-[145]');
  }, [triggerRef, minWidth, maxMenuHeight, align, onClose]);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    updatePosition();
  }, [open, updatePosition]);

  // Register menu element with ownerId while open
  useLayoutEffect(() => {
    if (!open || !ownerId || !menuRef.current) return;
    return registerOwnedSelectMenu(ownerId, menuRef.current);
  }, [open, ownerId, menuRef, position]);

  useEffect(() => {
    if (!open) return;

    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      if (target instanceof Node && triggerRef.current && target.contains(triggerRef.current)) {
        onClose();
      }
    };

    const handleResize = () => updatePosition();

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      onClose();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        triggerRef.current?.focus();
      }
    };

    window.addEventListener('resize', handleResize);
    window.visualViewport?.addEventListener('resize', handleResize);
    window.addEventListener('scroll', handleScroll, true);
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.removeEventListener('resize', handleResize);
      window.visualViewport?.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleScroll, true);
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, updatePosition, triggerRef, menuRef, onClose]);

  return { position, hasWallpaper, portalZClass };
}

export interface SelectDropdownProps {
  value: string;
  options: readonly SelectDropdownOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  title?: string;
  className?: string;
  triggerClassName?: string;
  /** A borderless trigger for toolbars. The menu and keyboard behavior stay the same. */
  compactTrigger?: { content: ReactNode; tooltip?: ReactNode };
  minMenuWidth?: number;
  maxMenuHeight?: number;
  align?: 'start' | 'end';
  /** Associates the portaled menu with a parent popover (e.g. 'connect-popover') for scoped outside-click handling. */
  ownerId?: string;
  /** Optional leading icon rendered inside the trigger button when selected option has no `leading`. */
  triggerLeading?: ReactNode;
}

/**
 * Unified Artideck single-select dropdown:
 * - Keeps DOM focus on the trigger (`role="combobox"` + `aria-activedescendant`) so it cooperates
 *   cleanly with `useModalFocusTrap` and `ConnectPopover` without stealing focus from dialogs opened on commit.
 * - Supports per-option `disabled` + `disabledReason`, strictly controlled `value` (no silent fallback to options[0]),
 *   owner-scoped outside-click protection, Escape consumption via `preventDefault()`, and wallpaper glass inheritance.
 */
export function SelectDropdown({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = '',
  disabled = false,
  title,
  className,
  compactTrigger,
  triggerClassName,
  minMenuWidth = 180,
  maxMenuHeight = 260,
  align = 'end',
  ownerId,
  triggerLeading,
}: SelectDropdownProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const idBase = useId();
  const triggerId = `${idBase}-trigger`;
  const listboxId = `${idBase}-listbox`;

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === value),
    [options, value],
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const hasEnabledOptions = useMemo(() => options.some((opt) => !opt.disabled), [options]);
  const isDisabled = disabled || options.length === 0;

  const closeMenu = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
  }, []);

  // Close cleanly if control becomes disabled or options list invalidates active highlight
  useEffect(() => {
    if (isDisabled && open) {
      closeMenu();
    }
  }, [isDisabled, open, closeMenu]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex((prev) => {
      if (prev >= 0 && prev < options.length && !options[prev]?.disabled) return prev;
      if (selectedIndex >= 0 && !options[selectedIndex]?.disabled) return selectedIndex;
      return findNextEnabledOptionIndex(options, 0, 1);
    });
  }, [open, options, selectedIndex]);

  const { position, hasWallpaper, portalZClass } = useDropdownPosition({
    open,
    triggerRef,
    menuRef,
    onClose: closeMenu,
    minWidth: minMenuWidth,
    maxMenuHeight,
    align,
    ownerId,
  });

  // Scroll highlighted option into view inside menu without moving DOM focus
  useEffect(() => {
    if (!open || activeIndex < 0 || !menuRef.current) return;
    const el = menuRef.current.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [open, activeIndex]);

  const openMenu = useCallback(
    (initialDirection?: 'first' | 'last') => {
      if (isDisabled) return;
      let startIdx = -1;
      if (initialDirection === 'first') {
        startIdx = findNextEnabledOptionIndex(options, 0, 1);
      } else if (initialDirection === 'last') {
        startIdx = findNextEnabledOptionIndex(options, options.length - 1, -1);
      } else if (selectedIndex >= 0 && !options[selectedIndex]?.disabled) {
        startIdx = selectedIndex;
      } else {
        startIdx = findNextEnabledOptionIndex(options, 0, 1);
      }
      setActiveIndex(startIdx);
      setOpen(true);
    },
    [isDisabled, options, selectedIndex],
  );

  const commitOption = useCallback(
    (opt: SelectDropdownOption | undefined) => {
      if (!opt || opt.disabled) return;
      closeMenu();
      if (opt.value !== value) {
        onChange(opt.value);
      }
    },
    [closeMenu, onChange, value],
  );

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isDisabled) return;

    if (!open) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        openMenu(selectedIndex >= 0 ? undefined : 'first');
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        openMenu(selectedIndex >= 0 ? undefined : 'last');
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu();
      }
      return;
    }

    switch (event.key) {
      case 'Escape': {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
        break;
      }
      case 'ArrowDown': {
        event.preventDefault();
        if (!hasEnabledOptions) break;
        const start = activeIndex >= 0 ? activeIndex + 1 : 0;
        setActiveIndex(findNextEnabledOptionIndex(options, start, 1));
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        if (!hasEnabledOptions) break;
        const start = activeIndex >= 0 ? activeIndex - 1 : options.length - 1;
        setActiveIndex(findNextEnabledOptionIndex(options, start, -1));
        break;
      }
      case 'Home': {
        event.preventDefault();
        setActiveIndex(findNextEnabledOptionIndex(options, 0, 1));
        break;
      }
      case 'End': {
        event.preventDefault();
        setActiveIndex(findNextEnabledOptionIndex(options, options.length - 1, -1));
        break;
      }
      case 'Enter':
      case ' ': {
        event.preventDefault();
        if (activeIndex >= 0) {
          commitOption(options[activeIndex]);
        }
        break;
      }
      case 'Tab': {
        closeMenu();
        break;
      }
    }
  };

  const activeOptionId =
    open && activeIndex >= 0 && options[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined;
  const triggerText = selectedOption ? selectedOption.label : placeholder;
  const triggerNode = selectedOption ? (selectedOption.renderLabel ?? selectedOption.label) : placeholder;
  const effectiveLeading = selectedOption?.leading ?? triggerLeading;

  const menuContent =
    open && !isDisabled && position ? (
      <div
        id={listboxId}
        ref={menuRef}
        role="listbox"
        aria-label={ariaLabel}
        data-mp-select-menu="true"
        data-mp-select-owner={ownerId}
        style={{
          top: position.top,
          bottom: position.bottom,
          left: position.left,
          width: position.width,
          maxHeight: position.maxHeight,
        }}
        className={clsx(
          'mxu-overlay-surface fixed overflow-y-auto rounded-[10px] border border-border-strong bg-bg-elevated p-1 shadow-[var(--mp-shadow-popover)] outline-none animate-in fade-in zoom-in-95 duration-100 motion-reduce:animate-none',
          portalZClass,
        )}
      >
        {options.map((opt, index) => {
          const isSelected = opt.value === value;
          const isActive = index === activeIndex;
          const optionId = `${listboxId}-opt-${index}`;
          return (
            <button
              key={`${opt.value}-${index}`}
              id={optionId}
              type="button"
              role="option"
              tabIndex={-1}
              data-option-index={index}
              aria-selected={isSelected}
              aria-disabled={opt.disabled || undefined}
              disabled={opt.disabled}
              title={compactTrigger ? undefined : opt.disabled && opt.disabledReason ? opt.disabledReason : opt.label}
              onMouseDown={(event) => {
                // Keep DOM focus on the trigger button so ModalFocusTrap never loses focus
                // and a dialog opened inside `onChange` is never fought over focus.
                event.preventDefault();
              }}
              onMouseEnter={() => {
                if (!opt.disabled) setActiveIndex(index);
              }}
              onClick={() => commitOption(opt)}
              className={clsx(
                'w-full rounded-[6px] px-2.5 py-2 text-left text-[13px] flex items-center justify-between gap-2 transition-colors',
                opt.disabled
                  ? 'opacity-45 cursor-not-allowed text-text-muted'
                  : isSelected
                    ? 'bg-[var(--mp-selected-bg)] text-accent-hover dark:text-text-primary font-semibold'
                    : isActive
                      ? 'bg-bg-hover text-text-primary'
                      : 'text-text-primary hover:bg-bg-hover',
              )}
            >
              <span className="flex items-start gap-2 min-w-0 flex-1">
                {opt.leading && <span className="mt-0.5 shrink-0">{opt.leading}</span>}
                <span className="min-w-0 flex-1">
                  <span className="block whitespace-normal break-words leading-5">
                    {opt.renderLabel ?? opt.label}
                  </span>
                  {(opt.disabled && opt.disabledReason) || opt.description ? (
                    <span className="block text-[11.5px] font-normal text-text-muted leading-4 mt-0.5 whitespace-normal break-words">
                      {opt.disabled && opt.disabledReason ? opt.disabledReason : opt.description}
                    </span>
                  ) : null}
                </span>
              </span>
              {(compactTrigger || isSelected) && (
                <Check aria-hidden="true" className={clsx('size-3.5 text-accent shrink-0', !isSelected && 'invisible')} />
              )}
            </button>
          );
        })}
      </div>
    ) : null;

  return (
    <div className={clsx('relative', className)}>
      <Tooltip content={compactTrigger?.tooltip} className={open ? 'hidden' : undefined}>
        <button
          id={triggerId}
          ref={triggerRef}
          type="button"
          role="combobox"
          aria-label={ariaLabel && triggerText && ariaLabel !== triggerText ? `${ariaLabel}: ${triggerText}` : ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          disabled={isDisabled}
          title={title ?? (selectedOption?.disabled && selectedOption.disabledReason ? selectedOption.disabledReason : undefined)}
          onClick={() => {
            if (isDisabled) return;
            if (open) closeMenu();
            else openMenu();
          }}
          onKeyDown={handleTriggerKeyDown}
          className={clsx(
            compactTrigger
              ? 'inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-md text-text-secondary hover:bg-bg-hover hover:text-text-primary aria-expanded:bg-bg-hover aria-expanded:text-accent focus-visible:ring-1 focus-visible:ring-accent focus-visible:outline-none transition-colors'
              : 'mp-select-trigger w-full min-w-0 flex items-center justify-between gap-2 text-left transition-colors',
            isDisabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer',
            !compactTrigger && !selectedOption && 'text-text-muted',
            triggerClassName,
          )}
        >
          {compactTrigger ? compactTrigger.content : (
            <>
              <span className="flex items-center gap-2 min-w-0 flex-1">
                {effectiveLeading && <span className="shrink-0">{effectiveLeading}</span>}
                <span className="min-w-0 flex-1 truncate">{triggerNode || triggerText}</span>
              </span>
              <ChevronDown
                className={clsx(
                  'w-3.5 h-3.5 text-text-secondary shrink-0 transition-transform duration-150',
                  open && 'rotate-180',
                )}
              />
            </>
          )}
        </button>
      </Tooltip>

      {menuContent &&
        createPortal(
          hasWallpaper ? <div className="has-background-image">{menuContent}</div> : menuContent,
          document.body,
        )}
    </div>
  );
}
