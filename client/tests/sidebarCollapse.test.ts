import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/maapetit.css', import.meta.url), 'utf8');
const shell = readFileSync(
  new URL('../src/components/shell/ShellContext.tsx', import.meta.url),
  'utf8',
);
const sidebar = readFileSync(
  new URL('../src/components/shell/DesktopSidebar.tsx', import.meta.url),
  'utf8',
);
const statusBar = readFileSync(
  new URL('../src/components/shell/StatusBar.tsx', import.meta.url),
  'utf8',
);
const appShell = readFileSync(
  new URL('../src/components/shell/DesktopAppShell.tsx', import.meta.url),
  'utf8',
);
const connectPopover = readFileSync(
  new URL('../src/components/shell/ConnectPopover.tsx', import.meta.url),
  'utf8',
);

const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const LOCALE_FILES = ['zh-CN', 'en-US', 'zh-TW', 'ja-JP', 'ko-KR'] as const;

describe('desktop navigation collapse', () => {
  it('defines the collapsed width and hover-revealed seam handle styles', () => {
    expect(css).toMatch(/--mp-sidebar-collapsed-width:\s*56px;/);
    expect(css).toMatch(/\.mp-sidebar-toggle-zone\s*\{[^}]*left:\s*100%;[^}]*width:\s*12px;/s);
    expect(css).toMatch(/\.mp-sidebar-toggle\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s);
    expect(css).toMatch(
      /\.mp-sidebar-toggle-zone:hover\s+\.mp-sidebar-toggle,\s*\.mp-sidebar-toggle-zone:focus-within\s+\.mp-sidebar-toggle\s*\{[^}]*opacity:\s*1;/s,
    );
    expect(css).toMatch(
      /@media\s*\(any-hover:\s*none\)\s*\{\s*\.mp-sidebar-toggle\s*\{[^}]*opacity:\s*1;/s,
    );
  });

  it('animates the rail width and cross-fades the two states instead of snapping', () => {
    expect(css).toMatch(/--mp-rail-duration:\s*240ms;/);
    expect(css).toMatch(/\.mp-nav-rail\s*\{[^}]*transition:\s*width var\(--mp-rail-duration\) var\(--mp-ease\);/s);
    // Expanded-only content fades out first, collapsed-only markers fade in after the rail settles.
    expect(css).toMatch(
      /\.mp-nav-fade\s*\{[^}]*transition:\s*opacity 160ms var\(--mp-ease\) 90ms,\s*max-width var\(--mp-rail-duration\) var\(--mp-ease\);/s,
    );
    expect(css).toMatch(
      /\.mp-nav-shell\[data-nav-collapsed='true'\] \.mp-nav-fade\s*\{[^}]*max-width:\s*0;[^}]*opacity:\s*0;[^}]*transition:\s*opacity 100ms var\(--mp-ease\) 0ms,/s,
    );
    expect(css).toMatch(
      /\.mp-nav-shell\[data-nav-collapsed='true'\] \.mp-nav-fade-collapsed\s*\{[^}]*opacity:\s*1;[^}]*transition:\s*opacity 120ms var\(--mp-ease\) 110ms;/s,
    );
    // The seam handle swaps its two direction glyphs by opacity over one grid cell.
    expect(css).toMatch(/\.mp-nav-swap\s*\{[^}]*grid-area:\s*1 \/ 1;/s);
    expect(css).toMatch(/\.mp-nav-swap-collapsed\s*\{[^}]*grid-area:\s*1 \/ 1;[^}]*opacity:\s*0;/s);
  });

  it('drops the collapse motion when the app switch or the system preference turns it off', () => {
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*:is\(\.mp-nav-rail,[\s\S]*?transition:\s*none !important;/s,
    );
    expect(css).toMatch(
      /html\[data-mp-motion='off'\]\s*:is\(\.mp-nav-rail,[\s\S]*?transition:\s*none !important;/s,
    );
    expect(css).toMatch(
      /:is\(\.mp-nav-rail,[\s\S]*?\.mp-nav-swap,\s*\.mp-nav-swap-collapsed\)\s*\{\s*transition:\s*none !important;/s,
    );
  });

  it('scopes the shared collapse rhythm to one shell wrapper', () => {
    expect(appShell).toContain('sidebarCollapsed,');
    expect(appShell).toContain('mp-nav-shell h-full min-w-0 flex min-h-0');
    expect(appShell).toContain("data-nav-collapsed={sidebarCollapsed ? 'true' : 'false'}");
    expect(appShell).toContain('flex-1 min-w-0 flex flex-col min-h-0');
    expect(appShell).toMatch(/<\/main>\s*<StatusBar \/>/s);
    expect(sidebar).toContain('mp-nav-rail relative shrink-0');
  });

  it('does not change the seam handle or sidebar geometry by window width', () => {
    expect(css).not.toContain('[data-narrow');
    expect(css).not.toContain('[data-overlay');
  });

  it('uses the breakpoint only for automatic collapse and lets manual toggles override it', () => {
    expect(shell).toContain("export const NAV_AUTO_COLLAPSE_QUERY = '(max-width: 1023px)';");
    expect(shell).toContain('const autoCollapsed = useMediaQuery(NAV_AUTO_COLLAPSE_QUERY);');
    expect(shell).toContain('const [sidebarCollapsed, setSidebarCollapsed] = useState(autoCollapsed);');
    expect(shell).toMatch(
      /useEffect\(\(\) => \{\s*setSidebarCollapsed\(autoCollapsed\);\s*\}, \[autoCollapsed\]\);/,
    );
    expect(shell).toMatch(
      /const toggleSidebarCollapsed = useCallback\(\s*\(\) => setSidebarCollapsed\(\(prev\) => !prev\),\s*\[\],\s*\);/,
    );
    for (const removed of [
      'narrowNav',
      'sidebarExpandedOverlay',
      'setSidebarExpandedOverlay',
      'setManualCollapsed',
      'NARROW_NAV_QUERY',
    ]) {
      expect(shell).not.toContain(removed);
    }
  });

  it('no longer ships the mobile drawer state or the hamburger trigger', () => {
    for (const removed of ['mobileDrawerOpen', 'setMobileDrawerOpen', 'toggleMobileDrawer']) {
      expect(shell).not.toContain(removed);
    }
    expect(sidebar).not.toContain('createPortal');
    expect(sidebar).not.toContain('mobile-nav-drawer');
    expect(sidebar).not.toContain('mobile-sidebar-autoflow-entry');

    const triggerPath = join(SRC_DIR, 'components/shell/MobileNavTrigger.tsx');
    expect(existsSync(triggerPath)).toBe(false);

    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => readFileSync(file, 'utf8').includes('MobileNavTrigger'))
      .map((file) => relative(SRC_DIR, file));
    expect(offenders).toEqual([]);
  });

  it('keeps one inline sidebar with no narrow-window overlay panel', () => {
    expect(sidebar).toContain('id="desktop-sidebar"');
    expect(sidebar).toContain("data-collapsed={collapsed ? 'true' : 'false'}");
    expect(sidebar).toContain("? 'w-[var(--mp-sidebar-collapsed-width)]'");
    expect(sidebar).toContain(": 'w-[var(--mp-sidebar-width)]'");
    expect(sidebar).toContain('const collapsed = sidebarCollapsed;');
    for (const removed of [
      'data-narrow',
      'data-overlay',
      'useModalFocusTrap',
      'fixed inset-0 z-0 bg-black/25',
      'absolute inset-y-0 left-0 z-10 w-[var(--mp-sidebar-width)]',
      'role={overlayOpen ?',
    ]) {
      expect(sidebar).not.toContain(removed);
    }
  });

  it('keeps the seam toggle and localizes both of its directions', () => {
    expect(sidebar).toContain('const {');
    expect(sidebar).toMatch(/navigateRootPage,\s*sidebarCollapsed,\s*toggleSidebarCollapsed,/);
    expect(sidebar).toContain('<div className="mp-sidebar-toggle-zone">');
    expect(sidebar).toContain('data-testid="sidebar-collapse-toggle"');
    expect(sidebar).toContain("t('redesign.nav.expandSidebar', '展开侧边栏')");
    expect(sidebar).toContain("t('redesign.nav.collapseSidebar', '收起侧边栏')");
    expect(sidebar).toContain('aria-expanded={!collapsed}');
    expect(sidebar).toContain('aria-controls="desktop-sidebar"');
    // Both glyphs stay mounted and cross-fade, so the handle never reflows mid-animation.
    expect(sidebar).toContain('<PanelLeftClose className="mp-nav-swap w-3.5 h-3.5" aria-hidden="true" />');
    expect(sidebar).toContain(
      '<PanelLeftOpen className="mp-nav-swap-collapsed w-3.5 h-3.5" aria-hidden="true" />',
    );
  });

  it('asks the navigation indicator to visit entries in their rendered order', () => {
    expect(sidebar).toMatch(
      /<SelectionIndicator\s+containerRef={asideRef}\s+activeKey={currentPage}\s+variant="nav"\s+traverseOrdered\s+\/>/s,
    );
  });

  it('renders every entry through the one shared rail row instead of per-state utility swaps', () => {
    expect(sidebar).toContain("const RAIL_ROW = 'mp-nav-row';");
    expect(sidebar).toContain("const RAIL_ICON = 'w-[18px] h-[18px] shrink-0';");
    expect(sidebar).toContain("const RAIL_GLYPH = 'w-[17px] h-[17px] shrink-0';");
    expect(sidebar).toContain("const RAIL_LABEL = 'mp-nav-fade flex-1 min-w-0 truncate';");
    expect(sidebar).toContain('title={collapsed ? label : undefined}');
    expect(sidebar).toContain('<span className={RAIL_LABEL}>{label}</span>');
    expect(sidebar).toContain("<span className={RAIL_LABEL}>{t('settings.title', '设置')}</span>");
    expect(sidebar).toContain("<NavGroupHeading label={t('redesign.nav.planning', '规划')} />");
    // Expanded and collapsed states now share one row layout, so the label never enters/leaves the DOM.
    expect(sidebar).not.toContain("'sr-only' : 'flex-1 min-w-0 truncate'");
    expect(sidebar).not.toContain("collapsed ? RAIL_ROW");
    expect(sidebar).not.toContain("'w-4 h-4 shrink-0'");
    expect(css).toMatch(/\.mp-nav-row\s*\{[^}]*height:\s*2rem;[^}]*padding-inline:\s*7px;[^}]*gap:\s*8px;/s);
    expect(css).toMatch(
      /\.mp-nav-shell\[data-nav-collapsed='true'\] \.mp-nav-row\s*\{[^}]*padding-inline:\s*7px 0;[^}]*gap:\s*0;/s,
    );
    // The pinned 自动流 entry keeps its taller expanded row and interpolates down to 32px.
    expect(sidebar).toContain('mp-nav-row mp-nav-row-primary');
    expect(css).toMatch(/\.mp-nav-row-primary\s*\{[^}]*height:\s*2\.25rem;/s);
    expect(css).toMatch(
      /\.mp-nav-shell\[data-nav-collapsed='true'\] \.mp-nav-row-primary\s*\{[^}]*height:\s*2rem;/s,
    );
    // Both running-states stay mounted and cross-fade rather than swapping JSX branches.
    expect(sidebar).toContain(
      'mp-nav-fade-collapsed absolute right-1 top-1 w-1.5 h-1.5 rounded-full bg-accent task-running-indicator',
    );
    expect(sidebar).toContain('mp-nav-fade mp-nav-fade-badge');
    expect(css).toMatch(/\.mp-nav-fade-badge\s*\{\s*--mp-nav-fade-open:\s*96px;/s);
  });

  it('turns collapsed group headings into a centered hairline instead of removing them', () => {
    expect(sidebar).toContain('function NavGroupHeading({ label }: { label: string })');
    expect(sidebar).toContain('className="mp-nav-fade absolute inset-y-0 left-2 right-0 flex items-center');
    expect(sidebar).toContain('mp-nav-fade-collapsed absolute inset-0 flex items-center justify-center');
    expect(sidebar).toContain('<span className="mp-nav-group-rule" />');
    expect(sidebar).not.toContain('{!collapsed && (');
    expect(css).toMatch(
      /\.mp-nav-group-rule\s*\{[^}]*width:\s*20px;[^}]*height:\s*1px;[^}]*background:\s*var\(--color-border-strong\);/s,
    );
  });

  it('matches the sidebar chrome surface for the collapse handle', () => {
    expect(css).toMatch(
      /\.mp-sidebar-toggle\s*\{[^}]*border:\s*1px\s+solid\s+var\(--color-border-chrome\);[^}]*background:\s*var\(--mxu-bg-chrome,\s*var\(--color-bg-chrome\)\);/s,
    );
    expect(css).not.toMatch(/\.mp-sidebar-toggle\s*\{[^}]*background:\s*var\(--mp-btn-bg\);/s);
  });

  it('keeps the desktop connection control usable and state-colored in the sidebar footer', () => {
    expect(sidebar).toContain('id="connection-panel"');
    expect(sidebar).toContain('data-connect-trigger="true"');
    expect(sidebar).toContain('onClick={(event) => toggleConnectPopover(event.currentTarget)}');
    expect(sidebar).toContain('connectionPill.className');
    expect(sidebar).toContain('connectionPill.dotClassName');
    expect(sidebar).toContain("'mp-nav-conn'");
    expect(sidebar).toContain("<span className={clsx(RAIL_LABEL, 'relative z-[1]')}>{connectionPill.label}</span>");
    expect(sidebar).toContain('aria-label={connectionPill.label}');
    expect(sidebar).toContain('shrink-0 px-3 py-1 flex flex-col gap-1');
    expect(statusBar).not.toContain('id="connection-panel"');
    expect(statusBar).not.toContain('mp-nav-seam');
    expect(statusBar).not.toContain('mp-conn-pill');
  });

  it('removes the docs shortcut and footer divider while keeping standard nav spacing', () => {
    expect(sidebar).not.toContain('data-testid="sidebar-docs-entry"');
    expect(sidebar).not.toContain('openDocsPage');
    expect(sidebar).not.toContain('border-t border-border-chrome');
    expect(sidebar).toContain('px-3 py-1 flex flex-col gap-1');
  });

  it('uses the current connection state as the connection tooltip text', () => {
    expect(sidebar).toContain('content={connectionPill.label}');
    expect(sidebar).toContain('aria-label={connectionPill.label}');
    expect(sidebar).not.toContain('deviceLabel');
    expect(sidebar).not.toContain('connectionTitle');
    expect(sidebar).not.toContain("t('controller.idleStandbyHint')");
  });

  it('lets the selection highlight sweep over the connection row without hiding its contents', () => {
    expect(sidebar).toContain('<div className="shrink-0 px-3 py-1 flex flex-col gap-1">');
    expect(sidebar).not.toContain('relative z-[1] shrink-0 px-3 py-1 flex flex-col gap-1');
    expect(sidebar).toContain("clsx(RAIL_ICON, 'relative z-[1] flex items-center justify-center')");
    expect(sidebar).toContain("clsx(RAIL_LABEL, 'relative z-[1]')");
    expect(sidebar).toContain('mp-nav-fade relative z-[1] inline-flex shrink-0 items-center');
    // The selectable settings row stays above the indicator, just like the nav items.
    const settingsButton = sidebar.slice(sidebar.indexOf('data-selection-key="settings"'));
    expect(settingsButton).toContain("'relative z-[1]'");
    // Filter would create a stacking context and bring the status surface back over the indicator.
    expect(css).not.toMatch(/\.mp-nav-conn\s*\{[^}]*filter/s);
    expect(css).not.toMatch(/\.mp-nav-conn:hover\s*\{[^}]*filter:/s);
  });

  it('uses a nav-shaped rounded rectangle and brighter connected state for the connection row', () => {
    expect(sidebar).toContain('rounded-[8px] flex items-center text-[13px]');
    expect(sidebar).toContain('mp-nav-row');
    expect(css).toMatch(/\.mp-conn-pill-ok\s*\{[^}]*--mp-conn-surface:\s*color-mix\(in srgb, #34d399 18%/s);
    expect(css).toMatch(/\.mp-conn-pill-ok\s*\{[^}]*--mp-conn-ink:\s*#059669;/s);
    expect(css).toMatch(/\.mp-conn-dot-ok\s*\{[^}]*background-color:\s*#10b981;/s);
    expect(css).not.toContain('.mp-nav-seam');
    expect(css).not.toContain('.mp-conn-pill {');
  });

  it('colors only the status dot until the connection row is focused or open', () => {
    expect(css).toMatch(/\.mp-nav-conn\s*\{[^}]*color:\s*var\(--color-text-secondary\);/s);
    expect(css).toMatch(
      /\.mp-nav-conn:is\(:focus-visible, \[aria-expanded='true'\]\)\s*\{[^}]*background:\s*var\(--mp-conn-surface/s,
    );
    expect(css).toMatch(
      /\.mp-nav-conn:is\(:focus-visible, \[aria-expanded='true'\]\)\s*\{[^}]*color:\s*var\(--mp-conn-ink/s,
    );
    expect(css).toMatch(/\.mp-nav-conn:hover\s*\{[^}]*background:\s*var\(--color-bg-hover\)/s);
    expect(css).not.toMatch(/\.mp-conn-pill-ok\s*\{[^}]*background:/s);
    expect(css).not.toContain('.mp-conn-pill-ok.open');
    expect(sidebar).not.toContain("connectPopoverOpen && 'open'");
    expect(sidebar).toContain('aria-expanded={connectPopoverOpen}');
  });

  it('keeps the daily-reset readout on the narrow status bar now that the drawer is gone', () => {
    // The removed mobile drawer was the only <768px readout; assert the narrow status bar carries it.
    const mobileBranch = statusBar.slice(
      statusBar.indexOf('if (isMobile) {'),
      statusBar.indexOf('return (\n    <footer className="h-8'),
    );
    expect(mobileBranch).toContain("t('redesign.status.dailyReset', { time: resetCountdown })");
    expect(mobileBranch).toContain('<IntegrityBadge compact />');
    expect(mobileBranch).not.toContain('connection-panel');
    expect(mobileBranch).not.toContain('mp-conn-pill');
  });

  it('repositions the open connection popover when the sidebar width changes', () => {
    expect(connectPopover).toMatch(/connectAnchorRef,[\s\S]*sidebarCollapsed,/);
    expect(connectPopover).toMatch(/setConnectionSlotEl,\s*sidebarCollapsed,\s*\]\);/);
  });

  it('drops the hamburger label from every shipped dictionary', () => {
    for (const locale of LOCALE_FILES) {
      const source = readFileSync(
        new URL(`../src/i18n/locales/${locale}.ts`, import.meta.url),
        'utf8',
      );
      expect(source, locale).not.toContain('openMenu');
    }
  });
});
