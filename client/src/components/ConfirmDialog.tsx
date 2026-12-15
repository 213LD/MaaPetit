import { useEffect, useRef, type ReactNode } from 'react';
import clsx from 'clsx';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';

export function ConfirmDialog({
  open,
  title,
  message,
  children,
  confirmText,
  secondaryConfirmText,
  cancelText,
  destructive,
  confirmDisabled,
  confirmOnEnter = true,
  secondaryConfirmDisabled,
  secondaryDestructive,
  onConfirm,
  onSecondaryConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message?: string;
  children?: ReactNode;
  confirmText: string;
  secondaryConfirmText?: string;
  cancelText: string;
  destructive?: boolean;
  confirmDisabled?: boolean;
  confirmOnEnter?: boolean;
  secondaryConfirmDisabled?: boolean;
  secondaryDestructive?: boolean;
  onConfirm: () => void;
  onSecondaryConfirm?: () => void;
  onCancel: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  const isTopModal = useModalFocusTrap({
    active: open,
    containerRef: panelRef,
    initialFocusRef: cancelBtnRef,
    onEscape: onCancel,
  });

  // ConfirmDialog 特有的 Enter 快捷确认；Escape 和 Tab 循环由通用模态 hook 处理（仅栈顶响应）。
  useEffect(() => {
    if (!open || !confirmOnEnter) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || !isTopModal()) return;

      const active = document.activeElement as HTMLElement | null;
      const tag = active?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if (!confirmDisabled) {
        e.preventDefault();
        onConfirm();
        return;
      }

      if (secondaryConfirmText && onSecondaryConfirm && !secondaryConfirmDisabled) {
        e.preventDefault();
        onSecondaryConfirm();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [
    open,
    isTopModal,
    confirmOnEnter,
    onConfirm,
    confirmDisabled,
    secondaryConfirmText,
    onSecondaryConfirm,
    secondaryConfirmDisabled,
  ]);

  if (!open) return null;

  return (
    <ModalPortal>
      <div
        data-mp-blocking-modal="true"
        className="fixed inset-x-0 bottom-0 top-[var(--mp-titlebar-height,0px)] z-[155] flex items-center justify-center p-4"
        style={{ backgroundColor: 'var(--color-backdrop, rgba(15, 23, 42, 0.36))' }}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onCancel();
        }}
      >
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          style={{ '--mp-dialog-width': '400px' } as React.CSSProperties}
          className="mp-dialog-panel mxu-overlay-surface overflow-hidden flex flex-col"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="px-5 pt-4 pb-3 border-b border-border flex-shrink-0">
            <h3 className="text-[15px] font-semibold text-text-primary">{title}</h3>
            {message && <p className="mt-1.5 text-sm text-text-secondary leading-5">{message}</p>}
          </div>

          {children && <div className="px-5 py-4 overflow-auto flex-1 min-h-0">{children}</div>}

          <div className="px-5 py-3 flex justify-end gap-2 border-t border-border bg-bg-panel/60 flex-shrink-0">
            <button
              type="button"
              onClick={onCancel}
              ref={cancelBtnRef}
              className="mp-btn mp-btn-sm"
            >
              {cancelText}
            </button>
            {secondaryConfirmText && onSecondaryConfirm && (
              <button
                type="button"
                onClick={onSecondaryConfirm}
                disabled={secondaryConfirmDisabled}
                className={clsx(
                  'mp-btn mp-btn-sm',
                  secondaryDestructive ? 'mp-btn-danger' : 'mp-btn-primary',
                )}
              >
                {secondaryConfirmText}
              </button>
            )}
            <button
              type="button"
              onClick={onConfirm}
              disabled={confirmDisabled}
              className={clsx(
                'mp-btn mp-btn-sm',
                destructive ? 'mp-btn-danger' : 'mp-btn-primary',
              )}
            >
              {confirmText}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
