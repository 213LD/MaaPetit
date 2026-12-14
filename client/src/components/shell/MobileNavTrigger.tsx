import { useTranslation } from 'react-i18next';
import { Menu } from 'lucide-react';
import clsx from 'clsx';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useOptionalShell } from './ShellContext';

export interface MobileNavTriggerProps {
  className?: string;
}

/**
 * Shared mobile-only hamburger button embedded at the start of each page's `.mp-page-header`.
 * Returns `null` on desktop (`>=768px`) or outside ShellProvider so desktop layout is untouched.
 */
export function MobileNavTrigger({ className }: MobileNavTriggerProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const shell = useOptionalShell();

  if (!isMobile || !shell) return null;

  return (
    <button
      type="button"
      data-testid="mobile-nav-trigger"
      onClick={shell.toggleMobileDrawer}
      aria-expanded={shell.mobileDrawerOpen}
      aria-label={t('redesign.nav.sidebarLabel', '打开导航菜单')}
      title={t('redesign.nav.sidebarLabel', '打开导航菜单')}
      className={clsx(
        'relative w-9 h-9 rounded-[8px] border border-border-strong bg-bg-elevated text-text-secondary',
        'inline-flex items-center justify-center shrink-0 shadow-[var(--mp-shadow-ctrl)]',
        'hover:bg-bg-hover hover:text-text-primary active:scale-[0.98] transition-colors',
        className,
      )}
    >
      <Menu className="w-[18px] h-[18px]" strokeWidth={1.9} />
    </button>
  );
}
