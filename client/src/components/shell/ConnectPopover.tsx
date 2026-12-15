import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '@/stores/appStore';
import { useIsMobile } from '@/hooks/useIsMobile';
import { isTargetInsideOwnedSelectMenu } from '@/components/ui/SelectDropdown';
import { useShell } from './ShellContext';
import { computeAnchoredPopoverStyle } from './popoverPosition';
import { MobileSheet } from './MobileSheet';

export function ConnectPopover() {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const currentPage = useAppStore((s) => s.currentPage);
  const {
    connectPopoverOpen,
    setConnectPopoverOpen,
    connectAnchorRef,
    activeConnectAnchorEl,
    setConnectionSlotEl,
    sidebarCollapsed,
  } = useShell();
  const panelRef = useRef<HTMLDivElement>(null);
  const prevPageRef = useRef(currentPage);
  const [positionStyle, setPositionStyle] = useState<CSSProperties>({ bottom: 40, left: 16 });

  useEffect(() => {
    if (prevPageRef.current !== currentPage) {
      prevPageRef.current = currentPage;
      if (connectPopoverOpen) {
        setConnectPopoverOpen(false);
      }
    }
  }, [currentPage, connectPopoverOpen, setConnectPopoverOpen]);

  useEffect(() => {
    if (!connectPopoverOpen) {
      setConnectionSlotEl(null);
      return;
    }
    if (isMobile) return;

    const updatePosition = () => {
      const anchor = activeConnectAnchorEl?.isConnected
        ? activeConnectAnchorEl
        : connectAnchorRef.current;
      if (anchor?.isConnected) {
        const rect = anchor.getBoundingClientRect();
        setPositionStyle(
          computeAnchoredPopoverStyle(rect, { panelWidth: 360, estimatedHeight: 360 }),
        );
      }
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [
    connectPopoverOpen,
    isMobile,
    activeConnectAnchorEl,
    connectAnchorRef,
    setConnectionSlotEl,
    sidebarCollapsed,
  ]);

  useEffect(() => {
    if (!connectPopoverOpen || isMobile) return;

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && panelRef.current?.contains(target)) return;
      if (target && connectAnchorRef.current?.contains(target)) return;
      if (isTargetInsideOwnedSelectMenu('connect-popover', target)) return;
      if (target?.closest?.('[data-connect-trigger="true"], [data-connection-dropdown="true"]')) {
        return;
      }
      setConnectPopoverOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') setConnectPopoverOpen(false);
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [connectPopoverOpen, isMobile, connectAnchorRef, setConnectPopoverOpen]);

  if (!connectPopoverOpen) return null;

  if (isMobile) {
    return (
      <MobileSheet
        open={connectPopoverOpen}
        onClose={() => setConnectPopoverOpen(false)}
        title={t('connection.title')}
        maxHeight="78dvh"
      >
        <div ref={setConnectionSlotEl} />
      </MobileSheet>
    );
  }

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={t('connection.title')}
      style={positionStyle}
      className="mxu-overlay-surface fixed z-40 w-[min(360px,calc(100vw-24px))] rounded-[12px] border border-border-strong bg-bg-elevated shadow-[var(--mp-shadow-popover)] overflow-hidden animate-in"
    >
      <div ref={setConnectionSlotEl} className="max-h-[min(480px,calc(100vh-110px))] overflow-y-auto" />
    </div>
  );
}
