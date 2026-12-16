import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  BookOpen,
  ExternalLink,
  Images,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { GAME_ICONS } from '@/assets/gameIcons';
import { useAppStore } from '@/stores/appStore';
import { nextDailyResetCountdown } from '@/stores/accountStateStore';
import type { PageView } from '@/stores/types';
import { useIsMobile } from '@/hooks/useIsMobile';
import { isTauri } from '@/utils/paths';
import { openDocsPage } from '@/utils/docsLinks';
import { useModalFocusTrap } from '@/components/ui/Modal';
import { SelectionIndicator } from '@/components/ui/SelectionIndicator';
import { useShell } from './ShellContext';

interface SidebarNavItem {
  page: PageView;
  labelKey: string;
  fallback: string;
  iconSrc?: string;
  icon?: LucideIcon;
  desktopOnly?: boolean;
}

const PLANNING_ITEMS: SidebarNavItem[] = [
  { page: 'crop', labelKey: 'quickAssist.cropTileTitle', fallback: '作物与堆肥', iconSrc: GAME_ICONS.wheat },
  { page: 'flower', labelKey: 'quickAssist.flowerTileTitle', fallback: '花朵杂交', iconSrc: GAME_ICONS.flower },
  { page: 'cooking', labelKey: 'quickAssist.cookingTileTitle', fallback: '料理食谱', iconSrc: GAME_ICONS.dish },
];

const HANDBOOK_ITEMS: SidebarNavItem[] = [
  { page: 'neighbor', labelKey: 'handbook.neighbors', fallback: '友邻手册', iconSrc: GAME_ICONS.npc },
  { page: 'creature', labelKey: 'handbook.creatures', fallback: '生物手册', iconSrc: GAME_ICONS.shell },
  { page: 'starsea', labelKey: 'handbook.starsea', fallback: '星海探索', iconSrc: GAME_ICONS.starsea },
];

const COMMUNITY_TOOL_ITEMS: SidebarNavItem[] = [
  { page: 'aggregator', labelKey: 'aggregator.tabTitle', fallback: '聚合站', iconSrc: GAME_ICONS.ticket },
  {
    page: 'assist',
    labelKey: 'residentAssist.title',
    fallback: '常驻辅助',
    iconSrc: GAME_ICONS.plan,
    desktopOnly: true,
  },
  {
    page: 'album',
    labelKey: 'photoAlbum.navTitle',
    fallback: '本地相册',
    icon: Images,
    desktopOnly: true,
  },
  { page: 'statistics', labelKey: 'redesign.nav.statistics', fallback: '统计', iconSrc: GAME_ICONS.cards },
];

/** 导航分组标题：展开时显示文字，收起为图标栏时退化为一条居中细横线，保持分组间距节奏一致。 */
function NavGroupHeading({ label, collapsed }: { label: string; collapsed: boolean }) {
  if (collapsed) {
    return (
      <div className="h-5 flex items-center justify-center" aria-hidden="true">
        <span className="mp-nav-group-rule" />
      </div>
    );
  }
  return (
    <div className="px-2 h-5 flex items-center text-[12px] font-semibold text-text-muted tracking-[0.01em]">
      {label}
    </div>
  );
}

export function DesktopSidebar() {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const {
    navigateRootPage,
    mobileDrawerOpen,
    setMobileDrawerOpen,
    sidebarCollapsed,
    toggleSidebarCollapsed,
  } = useShell();
  const drawerRef = useRef<HTMLElement>(null);
  const tauriRuntime = isTauri();
  const [now, setNow] = useState(() => Date.now());
  const closeDrawer = useCallback(() => setMobileDrawerOpen(false), [setMobileDrawerOpen]);

  const { currentPage, instances, language } = useAppStore(
    useShallow((state) => ({
      currentPage: state.currentPage,
      instances: state.instances,
      language: state.language,
    })),
  );

  useEffect(() => {
    if (!isMobile && mobileDrawerOpen) {
      setMobileDrawerOpen(false);
    }
  }, [isMobile, mobileDrawerOpen, setMobileDrawerOpen]);

  useEffect(() => {
    if (!isMobile || !mobileDrawerOpen) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [isMobile, mobileDrawerOpen]);

  useModalFocusTrap({
    active: isMobile && mobileDrawerOpen,
    containerRef: drawerRef,
    onEscape: closeDrawer,
  });

  const runningCount = useMemo(
    () => instances.filter((inst) => inst.isRunning).length,
    [instances],
  );

  const visibleTools = useMemo(
    () => COMMUNITY_TOOL_ITEMS.filter((item) => !item.desktopOnly || tauriRuntime),
    [tauriRuntime],
  );

  const resetCountdown = nextDailyResetCountdown(now);

  const renderNavItem = (item: SidebarNavItem, mobileRow = false, collapsed = false) => {
    const active = currentPage === item.page;
    const label = t(item.labelKey, item.fallback);
    return (
      <button
        key={item.page}
        type="button"
        onClick={() => navigateRootPage(item.page)}
        aria-current={active ? 'page' : undefined}
        data-selection-key={item.page}
        title={collapsed ? label : undefined}
        className={clsx(
          'w-full rounded-[8px] flex items-center text-[13px] transition-colors select-none text-left focus-visible:outline-2 focus-visible:outline-accent',
          mobileRow ? 'h-10' : 'h-8',
          collapsed ? 'justify-center px-0' : 'gap-2 px-2',
          active
            ? 'text-accent font-semibold'
            : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary font-medium',
        )}
      >
        {item.iconSrc ? (
          <img
            src={item.iconSrc}
            alt=""
            aria-hidden="true"
            className="w-[18px] h-[18px] shrink-0 object-contain select-none"
          />
        ) : item.icon ? (
          <item.icon
            className={clsx(
              'w-[17px] h-[17px] shrink-0',
              active ? 'text-accent' : 'text-text-muted',
            )}
            strokeWidth={1.8}
            aria-hidden="true"
          />
        ) : null}
        <span className={collapsed ? 'sr-only' : 'flex-1 min-w-0 truncate'}>{label}</span>
      </button>
    );
  };

  const navContent = (mobileRow: boolean, collapsed = false) => (
    <nav className="relative z-[1] flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-4">
      {/* Pinned primary entry: 自动流 */}
      <div>
        <button
          id={mobileRow ? 'mobile-sidebar-autoflow-entry' : 'sidebar-autoflow-entry'}
          type="button"
          onClick={() => navigateRootPage('main')}
          aria-current={currentPage === 'main' ? 'page' : undefined}
          data-selection-key="main"
          title={collapsed ? t('redesign.nav.instances', '自动流') : undefined}
          className={clsx(
            'w-full rounded-[8px] flex items-center text-[14px] transition-colors text-left focus-visible:outline-2 focus-visible:outline-accent',
            mobileRow ? 'h-10' : 'h-9',
            collapsed ? 'relative justify-center px-0' : 'gap-2 px-2',
            currentPage === 'main'
              ? 'text-accent font-semibold'
              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary font-medium',
          )}
        >
          <img
            src={GAME_ICONS.footprint}
            alt=""
            aria-hidden="true"
            className="w-[18px] h-[18px] shrink-0 object-contain select-none"
          />
          <span className={collapsed ? 'sr-only' : 'flex-1 min-w-0 truncate'}>
            {t('redesign.nav.instances', '自动流')}
          </span>
          {runningCount > 0 &&
            (collapsed ? (
              <>
                <span
                  className="absolute right-1 top-1 w-1.5 h-1.5 rounded-full bg-accent task-running-indicator"
                  aria-hidden="true"
                />
                <span className="sr-only">{t('redesign.nav.running', '运行中')}</span>
              </>
            ) : (
              <span
                className="inline-flex items-center gap-1 px-1.5 h-5 rounded-full bg-[var(--mp-accent-soft)] border border-[var(--mp-selected-border)] text-accent text-[12px] font-semibold tabular-nums shrink-0"
                title={t('redesign.nav.running')}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-accent task-running-indicator" />
                <span>{runningCount > 1 ? runningCount : t('redesign.nav.running', '运行中')}</span>
              </span>
            ))}
        </button>
      </div>

      {/* Group 1: 规划 */}
      <div className="space-y-1">
        <NavGroupHeading label={t('redesign.nav.planning', '规划')} collapsed={collapsed} />
        <div className="space-y-1">
          {PLANNING_ITEMS.map((item) => renderNavItem(item, mobileRow, collapsed))}
        </div>
      </div>

      {/* Group 2: 图鉴 */}
      <div className="space-y-1">
        <NavGroupHeading label={t('handbook.menu', '图鉴')} collapsed={collapsed} />
        <div className="space-y-1">
          {HANDBOOK_ITEMS.map((item) => renderNavItem(item, mobileRow, collapsed))}
        </div>
      </div>

      {/* Group 3: 社区与工具 */}
      <div className="space-y-1">
        <NavGroupHeading
          label={t('redesign.nav.communityAndTools', '社区与工具')}
          collapsed={collapsed}
        />
        <div className="space-y-1">
          {visibleTools.map((item) => renderNavItem(item, mobileRow, collapsed))}
        </div>
      </div>

      {/* External shortcut: 文档中心 */}
      <div className="mt-auto pt-2">
        <button
          type="button"
          data-testid={mobileRow ? 'mobile-sidebar-docs-entry' : 'sidebar-docs-entry'}
          onClick={() => {
            if (mobileRow) closeDrawer();
            void openDocsPage('', language);
          }}
          title={
            collapsed
              ? t('docs.center', '文档中心')
              : t('docs.openCenterHint', '在浏览器中打开在线文档中心')
          }
          aria-label={collapsed ? t('docs.center', '文档中心') : undefined}
          className={clsx(
            'w-full rounded-[8px] flex items-center text-[13px] transition-colors select-none text-left focus-visible:outline-2 focus-visible:outline-accent text-text-secondary hover:bg-bg-hover hover:text-text-primary font-medium',
            mobileRow ? 'h-10' : 'h-8',
            collapsed ? 'justify-center px-0' : 'gap-2 px-2',
          )}
        >
          <BookOpen
            className="w-[17px] h-[17px] shrink-0 text-text-muted"
            strokeWidth={1.8}
            aria-hidden="true"
          />
          <span className={collapsed ? 'sr-only' : 'flex-1 min-w-0 truncate'}>
            {t('docs.center', '文档中心')}
          </span>
          <ExternalLink
            className={clsx('w-3 h-3 shrink-0 text-text-muted/75', collapsed && 'hidden')}
            strokeWidth={1.8}
            aria-hidden="true"
          />
        </button>
      </div>
    </nav>
  );

  if (isMobile) {
    if (!mobileDrawerOpen) return null;

    return createPortal(
      <div className="fixed inset-0 z-[140] flex select-none" data-testid="mobile-nav-drawer">
        {/* Dimmed backdrop */}
        <div
          aria-hidden="true"
          onClick={() => setMobileDrawerOpen(false)}
          className="absolute inset-0 bg-black/45 transition-opacity"
        />

        {/* Slide-out drawer constrained to min(212px, 70vw) so <375px still leaves ample tappable backdrop */}
        <aside
          ref={drawerRef}
          role="dialog"
          aria-modal="true"
          aria-label={t('redesign.nav.sidebarLabel', 'Navigation')}
          className="relative z-10 w-[min(212px,70vw)] max-w-[100vw] h-full bg-bg-chrome border-r border-border-chrome shadow-[var(--mp-shadow-dialog)] flex flex-col min-h-0"
        >
          {/* Drawer header */}
          <div className="h-[52px] shrink-0 px-3 border-b border-border-chrome flex items-center justify-between gap-2">
            <div className="pl-2 flex items-center gap-2 min-w-0">
              <img
                src="/favicon.png"
                alt=""
                aria-hidden="true"
                className="w-[18px] h-[18px] rounded-[4px] shrink-0 object-cover select-none"
              />
              <span className="text-[14px] font-semibold text-text-primary truncate">MaaPetit</span>
            </div>
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(false)}
              aria-label={t('common.close')}
              title={t('common.close')}
              className="w-8 h-8 rounded-[8px] inline-flex items-center justify-center text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <SelectionIndicator containerRef={drawerRef} activeKey={currentPage} variant="nav" />
          {navContent(true)}

          {/* Drawer footer: Settings + Daily Reset moved out of mobile StatusBar */}
          <div className="relative z-[1] shrink-0 border-t border-border-chrome px-3 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] flex flex-col gap-2">
            <button
              type="button"
              onClick={() => navigateRootPage('settings')}
              aria-current={currentPage === 'settings' ? 'page' : undefined}
              data-selection-key="settings"
              className={clsx(
                'w-full h-10 px-2 rounded-[8px] flex items-center gap-2 text-[13px] transition-colors text-left focus-visible:outline-2 focus-visible:outline-accent',
                currentPage === 'settings'
                  ? 'text-accent font-semibold'
                  : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary font-medium',
              )}
            >
              <Settings
                className={clsx(
                  'w-4 h-4 shrink-0',
                  currentPage === 'settings' ? 'text-accent' : 'text-text-muted',
                )}
                strokeWidth={1.75}
              />
              <span className="flex-1 min-w-0 truncate">{t('settings.title', '设置')}</span>
            </button>
            <div className="px-2 flex items-center justify-between gap-2 text-[12px] text-text-muted tabular-nums">
              <span className="truncate">{t('redesign.status.dailyReset', { time: resetCountdown })}</span>
            </div>
          </div>
        </aside>
      </div>,
      document.body,
    );
  }

  return (
    <aside
      id="desktop-sidebar"
      data-collapsed={sidebarCollapsed ? 'true' : 'false'}
      ref={drawerRef}
      aria-label={t('redesign.nav.sidebarLabel', 'Navigation')}
      className={clsx(
        'relative shrink-0 bg-bg-chrome border-r border-border-chrome flex flex-col min-h-0 select-none',
        sidebarCollapsed
          ? 'w-[var(--mp-sidebar-collapsed-width)]'
          : 'w-[var(--mp-sidebar-width)]',
      )}
    >
      <SelectionIndicator containerRef={drawerRef} activeKey={currentPage} variant="nav" />
      {/* Top pinned flow entry + 3 semantic groups (expanded 180px / collapsed icon rail) */}
      {navContent(false, sidebarCollapsed)}

      {/* Match the collapsed log drawer: h-10 header plus the 1px top border. */}
      <div className="relative z-[1] h-[calc(var(--spacing)*10+1px)] shrink-0 border-t border-border-chrome px-3 flex items-center">
        <button
          type="button"
          onClick={() => navigateRootPage('settings')}
          aria-current={currentPage === 'settings' ? 'page' : undefined}
          data-selection-key="settings"
          title={sidebarCollapsed ? t('settings.title', '设置') : undefined}
          className={clsx(
            'w-full h-8 rounded-[8px] flex items-center text-[13px] transition-colors text-left focus-visible:outline-2 focus-visible:outline-accent',
            sidebarCollapsed ? 'justify-center px-0' : 'gap-2 px-2',
            currentPage === 'settings'
              ? 'text-accent font-semibold'
              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary font-medium',
          )}
        >
          <Settings
            className={clsx(
              'w-4 h-4 shrink-0',
              currentPage === 'settings' ? 'text-accent' : 'text-text-muted',
            )}
            strokeWidth={1.75}
          />
          <span className={sidebarCollapsed ? 'sr-only' : 'flex-1 min-w-0 truncate'}>
            {t('settings.title', '设置')}
          </span>
        </button>
      </div>

      <div className="mp-sidebar-toggle-zone">
        <button
          type="button"
          onClick={toggleSidebarCollapsed}
          aria-label={
            sidebarCollapsed
              ? t('redesign.nav.expandSidebar', '展开侧边栏')
              : t('redesign.nav.collapseSidebar', '收起侧边栏')
          }
          aria-expanded={!sidebarCollapsed}
          aria-controls="desktop-sidebar"
          title={
            sidebarCollapsed
              ? t('redesign.nav.expandSidebar', '展开侧边栏')
              : t('redesign.nav.collapseSidebar', '收起侧边栏')
          }
          data-testid="sidebar-collapse-toggle"
          className="mp-sidebar-toggle"
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen className="w-3.5 h-3.5" />
          ) : (
            <PanelLeftClose className="w-3.5 h-3.5" />
          )}
        </button>
      </div>
    </aside>
  );
}
