import { useId, useRef, type CSSProperties, type MouseEvent, type ReactNode, type RefObject } from 'react';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { ModalPortal, useModalFocusTrap } from './Modal';

export interface DialogFrameProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** Optional non-truncating inline metadata placed next to the title (e.g. expiry badge). */
  headerMeta?: ReactNode;
  /** Optional compact action controls placed immediately left of the close button. */
  headerActions?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  /** Right-aligned action bar (conventionally `.mp-btn.mp-btn-sm` buttons). */
  footer?: ReactNode;
  /** When true, blocks Escape, backdrop click and close button dismissal. */
  busy?: boolean;
  /** Whether clicking directly on the backdrop dismisses the dialog. Defaults to true. */
  closeOnBackdrop?: boolean;
  /** Called when a backdrop click is blocked because closeOnBackdrop is false. */
  onBackdropBlocked?: () => void;
  /** Target desktop dialog width in pixels (clamped automatically to calc(100vw - 32px)). */
  width?: number;
  /** Optional portal scope class such as `aggregator-surface`. */
  surfaceClassName?: string;
  className?: string;
  bodyClassName?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  hideCloseButton?: boolean;
  closeLabel?: string;
  testId?: string;
}

export function DialogFrame({
  open,
  onClose,
  title,
  headerMeta,
  headerActions,
  description,
  children,
  footer,
  busy = false,
  closeOnBackdrop = true,
  onBackdropBlocked,
  width = 480,
  surfaceClassName,
  className,
  bodyClassName,
  initialFocusRef,
  hideCloseButton = false,
  closeLabel = 'Close',
  testId,
}: DialogFrameProps) {
  const titleId = useId();
  const descriptionId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const backdropMouseDownRef = useRef(false);

  const handleClose = () => {
    if (!busy) onClose();
  };

  const handleBackdropMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    backdropMouseDownRef.current = event.target === event.currentTarget;
  };

  const handleBackdropClick = (event: MouseEvent<HTMLDivElement>) => {
    const beganOnBackdrop = backdropMouseDownRef.current;
    backdropMouseDownRef.current = false;
    if (!beganOnBackdrop || event.target !== event.currentTarget || busy) return;
    if (closeOnBackdrop) onClose();
    else onBackdropBlocked?.();
  };

  useModalFocusTrap({
    active: open,
    containerRef,
    initialFocusRef: initialFocusRef ?? containerRef,
    onEscape: handleClose,
  });

  if (!open) return null;

  const panelStyle = {
    '--mp-dialog-width': `${width}px`,
  } as CSSProperties;

  return (
    <ModalPortal>
      <div
        data-mp-blocking-modal="true"
        data-testid={testId}
        className={clsx(
          'fixed inset-x-0 bottom-0 top-[var(--mp-titlebar-height,0px)] z-[150] flex items-center justify-center p-4',
          surfaceClassName,
        )}
        style={{ backgroundColor: 'var(--color-backdrop, rgba(15, 23, 42, 0.36))' }}
        onMouseDown={handleBackdropMouseDown}
        onClick={handleBackdropClick}
      >
        <div
          ref={containerRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-busy={busy || undefined}
          aria-labelledby={titleId}
          aria-describedby={description ? descriptionId : undefined}
          style={panelStyle}
          className={clsx(
            'mp-dialog-panel mxu-overlay-surface flex flex-col overflow-hidden outline-none focus:outline-none',
            className,
          )}
        >
          <div className="flex items-start justify-between gap-4 px-5 pt-4 pb-3 border-b border-border shrink-0">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
                <h2
                  id={titleId}
                  className="text-[16px] font-semibold leading-6 text-text-primary truncate min-w-0"
                >
                  {title}
                </h2>
                {headerMeta && <div className="shrink-0">{headerMeta}</div>}
              </div>
              {description && (
                <p id={descriptionId} className="mt-1 text-xs leading-5 text-text-secondary">
                  {description}
                </p>
              )}
            </div>
            {(headerActions || !hideCloseButton) && (
              <div className="flex items-center gap-1 shrink-0">
                {headerActions}
                {!hideCloseButton && (
                  <button
                    type="button"
                    onClick={handleClose}
                    disabled={busy}
                    aria-label={closeLabel}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
            )}
          </div>

          <div className={clsx('flex-1 min-h-0 overflow-y-auto px-5 py-4', bodyClassName)}>
            {children}
          </div>

          {footer && (
            <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-border bg-bg-panel/60 shrink-0">
              {footer}
            </div>
          )}
        </div>
      </div>
    </ModalPortal>
  );
}
