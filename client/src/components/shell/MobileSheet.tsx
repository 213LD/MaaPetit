import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { Maximize2, Minimize2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useModalFocusTrap } from '@/components/ui/Modal';

export interface MobileSheetProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  headerRight?: ReactNode;
  /** Optional expandable mode (default 62dvh <-> expanded 88dvh, e.g., Logs Sheet). */
  expandable?: boolean;
  defaultExpanded?: boolean;
  /** Max height when not expandable (default: '78dvh'). */
  maxHeight?: string;
  /** Fixed height when expandable is false (optional). */
  height?: string;
  /** Custom z-index class; default z-[140] keeps portaled z-[145] dropdowns & z-[150+] dialogs above the sheet. */
  zIndexClass?: string;
  /** Whether to hide the default header row (when children render their own header). */
  hideHeader?: boolean;
  /** Optional className for the scrollable body container. */
  bodyClassName?: string;
  /** Optional className for the sheet panel itself. */
  panelClassName?: string;
  /** Accessible label override; when omitted and title is rendered, aria-labelledby references the title element. */
  ariaLabel?: string;
  /** Optional ref to focus when the sheet opens (defaults to first focusable element inside the sheet). */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Set data-mp-blocking-modal="true" when nested selects should elevate to z-[160]. */
  blockingModal?: boolean;
  children: ReactNode;
}

const DISMISS_DRAG_PX = 76;

/**
 * Lightweight zero-dependency mobile bottom sheet.
 * - Always constrained to `max-w-[100vw]` so even `<375px` viewports never clip the sheet or close button.
 * - Joins the global modal focus trap stack (`useModalFocusTrap`) for Tab cycling, focus restore, and stacked Escape handling.
 * - Supports pointer drag-to-dismiss on the grabber/header, backdrop click, and safe-area padding.
 */
export function MobileSheet({
  open,
  onClose,
  title,
  subtitle,
  headerRight,
  expandable = false,
  defaultExpanded = false,
  maxHeight = '78dvh',
  height,
  zIndexClass = 'z-[140]',
  hideHeader = false,
  bodyClassName,
  panelClassName,
  ariaLabel,
  initialFocusRef,
  blockingModal = false,
  children,
}: MobileSheetProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const sheetRef = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const dragStartYRef = useRef<number | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);
  const dragStartTimeRef = useRef<number>(0);

  useEffect(() => {
    if (!open) {
      setDragOffsetY(0);
      setIsDragging(false);
      dragStartYRef.current = null;
      dragPointerIdRef.current = null;
      setExpanded(defaultExpanded);
    }
  }, [open, defaultExpanded]);

  useModalFocusTrap({
    active: open,
    containerRef: sheetRef,
    initialFocusRef,
    onEscape: onClose,
  });

  const handleDragStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    if (dragPointerIdRef.current !== null) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, input, select, textarea, [role="button"]')) return;
    dragPointerIdRef.current = event.pointerId;
    dragStartYRef.current = event.clientY;
    dragStartTimeRef.current = Date.now();
    setIsDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  const handleDragMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStartYRef.current === null || dragPointerIdRef.current !== event.pointerId) return;
    const delta = Math.max(0, event.clientY - dragStartYRef.current);
    setDragOffsetY(delta);
  }, []);

  const handleDragCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragStartYRef.current = null;
    dragPointerIdRef.current = null;
    setIsDragging(false);
    setDragOffsetY(0);
  }, []);

  const handleDragEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (dragStartYRef.current === null || dragPointerIdRef.current !== event.pointerId) return;
      const delta = Math.max(0, event.clientY - dragStartYRef.current);
      const elapsed = Math.max(1, Date.now() - dragStartTimeRef.current);
      const velocity = delta / elapsed; // px per ms
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      dragStartYRef.current = null;
      dragPointerIdRef.current = null;
      setIsDragging(false);
      setDragOffsetY(0);

      if (delta >= DISMISS_DRAG_PX || (delta > 32 && velocity > 0.45)) {
        onClose();
      }
    },
    [onClose],
  );

  if (!open) return null;

  const computedHeight = expandable ? (expanded ? '88dvh' : '62dvh') : height;
  const hasVisibleTitle = !hideHeader && Boolean(title);
  const resolvedAriaLabel =
    ariaLabel ?? (hasVisibleTitle ? undefined : typeof title === 'string' ? title : t('redesign.mobile.sheetLabel', 'Panel'));

  const content = (
    <div
      className={clsx('fixed inset-0 flex flex-col justify-end', zIndexClass)}
      data-mp-blocking-modal={blockingModal ? 'true' : undefined}
    >
      {/* Dimmed backdrop */}
      <div
        aria-hidden="true"
        onClick={onClose}
        className="absolute inset-0 bg-black/45 transition-opacity"
      />

      {/* Sheet container */}
      <section
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={resolvedAriaLabel}
        aria-labelledby={!resolvedAriaLabel && hasVisibleTitle ? titleId : undefined}
        style={{
          height: computedHeight,
          maxHeight: expandable ? '90dvh' : maxHeight,
          transform: dragOffsetY > 0 ? `translateY(${dragOffsetY}px)` : undefined,
        }}
        className={clsx(
          'mxu-overlay-surface relative w-full max-w-[100vw] flex flex-col overflow-hidden',
          'rounded-t-[16px] border-t border-border-strong bg-bg-elevated shadow-[var(--mp-shadow-dialog)]',
          'pb-[env(safe-area-inset-bottom)]',
          !isDragging && 'transition-[height,transform] duration-200 ease-out',
          panelClassName,
        )}
      >
        {/* Drag handle bar */}
        <div
          onPointerDown={handleDragStart}
          onPointerMove={handleDragMove}
          onPointerUp={handleDragEnd}
          onPointerCancel={handleDragCancel}
          className="shrink-0 touch-none cursor-grab active:cursor-grabbing select-none"
        >
          <div className="flex justify-center pt-2 pb-1">
            <span className="h-1 w-9 rounded-full bg-border-strong" aria-hidden="true" />
          </div>

          {!hideHeader && (
            <div className="flex items-center justify-between gap-2 px-3.5 pb-2.5 pt-0.5 border-b border-border min-w-0">
              <div className="min-w-0 flex-1">
                {title && (
                  <div
                    id={titleId}
                    className="text-[14px] font-semibold text-text-primary truncate flex items-center gap-2"
                  >
                    {title}
                  </div>
                )}
                {subtitle && (
                  <div className="text-xs text-text-muted truncate mt-0.5">{subtitle}</div>
                )}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {headerRight}
                {expandable && (
                  <button
                    type="button"
                    onClick={() => setExpanded((prev) => !prev)}
                    aria-label={
                      expanded
                        ? t('redesign.mobile.restoreSheet', '还原半屏')
                        : t('redesign.mobile.expandSheet', '展开全屏')
                    }
                    title={
                      expanded
                        ? t('redesign.mobile.restoreSheet', '还原半屏')
                        : t('redesign.mobile.expandSheet', '展开全屏')
                    }
                    className={clsx(
                      'h-7 px-2 rounded-[6px] inline-flex items-center gap-1 text-xs font-medium transition-colors',
                      expanded
                        ? 'border border-[var(--mp-selected-border)] bg-[var(--mp-selected-bg)] text-accent'
                        : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                    )}
                  >
                    {expanded ? (
                      <>
                        <Minimize2 className="w-3.5 h-3.5 shrink-0" />
                        <span>{t('redesign.mobile.restoreShort', '还原')}</span>
                      </>
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t('common.close')}
                  title={t('common.close')}
                  className="w-8 h-8 rounded-[8px] inline-flex items-center justify-center text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>

        <div className={clsx('flex-1 min-h-0 flex flex-col overflow-y-auto', bodyClassName)}>
          {children}
        </div>
      </section>
    </div>
  );

  return createPortal(content, document.body);
}
