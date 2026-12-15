import { readFileSync } from 'node:fs';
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
const connectPopover = readFileSync(
  new URL('../src/components/shell/ConnectPopover.tsx', import.meta.url),
  'utf8',
);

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

  it('shares collapsed state from ShellContext with default expanded', () => {
    expect(shell).toContain('sidebarCollapsed: boolean;');
    expect(shell).toContain('toggleSidebarCollapsed: () => void;');
    expect(shell).toContain('const [sidebarCollapsed, setSidebarCollapsed] = useState(false);');
    expect(shell).toContain(
      'const toggleSidebarCollapsed = useCallback(() => setSidebarCollapsed((prev) => !prev), []);',
    );
  });

  it('renders a localized sidebar seam toggle and icon-only collapsed items', () => {
    expect(sidebar).toMatch(/sidebarCollapsed,\s*toggleSidebarCollapsed,/);
    expect(sidebar).toContain('id="desktop-sidebar"');
    expect(sidebar).toContain("? 'w-[var(--mp-sidebar-collapsed-width)]'");
    expect(sidebar).toContain(": 'w-[var(--mp-sidebar-width)]'");
    expect(sidebar).toContain('<div className="mp-sidebar-toggle-zone">');
    expect(sidebar).toContain('data-testid="sidebar-collapse-toggle"');
    expect(sidebar).toContain("t('redesign.nav.expandSidebar', '展开侧边栏')");
    expect(sidebar).toContain("t('redesign.nav.collapseSidebar', '收起侧边栏')");
    expect(sidebar).toContain('aria-expanded={!sidebarCollapsed}');
    expect(sidebar).toContain('aria-controls="desktop-sidebar"');
    expect(sidebar).toContain('<PanelLeftClose className="w-3.5 h-3.5" />');
    expect(sidebar).toContain('<PanelLeftOpen className="w-3.5 h-3.5" />');
    expect(sidebar).toContain('title={collapsed ? label : undefined}');
    expect(sidebar).toContain(
      "<span className={collapsed ? 'sr-only' : 'flex-1 min-w-0 truncate'}>{label}</span>",
    );
    expect(sidebar).toContain(
      "<NavGroupHeading label={t('redesign.nav.planning', '规划')} collapsed={collapsed} />",
    );
    expect(sidebar).toContain("collapsed ? 'relative justify-center px-0' : 'gap-2 px-2'");
    expect(sidebar).toContain(
      'className="absolute right-1 top-1 w-1.5 h-1.5 rounded-full bg-accent task-running-indicator"',
    );
    expect(sidebar).toContain('{navContent(false, sidebarCollapsed)}');
    expect(sidebar).toContain('{navContent(true)}');
  });

  it('turns collapsed group headings into a centered hairline instead of removing them', () => {
    expect(sidebar).toContain('function NavGroupHeading({ label, collapsed }');
    expect(sidebar).toContain('<div className="h-5 flex items-center justify-center" aria-hidden="true">');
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

  it('keeps StatusBar trigger behavior while showing only the state dot when collapsed', () => {
    expect(statusBar).toMatch(
      /'w-\[var\(--mp-sidebar-collapsed-width\)\] justify-center px-0'\s*:\s*'w-\[var\(--mp-sidebar-width\)\] justify-start px-3'/,
    );
    expect(statusBar).toContain('id="connection-panel"');
    expect(statusBar).toContain('data-connect-trigger="true"');
    expect(statusBar).toContain('onClick={(e) => toggleConnectPopover(e.currentTarget)}');
    expect(statusBar).toContain('connectionPill.className');
    expect(statusBar).toContain('connectionPill.dotClassName');
    expect(statusBar).toContain("sidebarCollapsed && '!w-6 !px-0 !gap-0 justify-center'");
    expect(statusBar).toContain(
      '{!sidebarCollapsed && <span className="truncate">{connectionPill.label}</span>}',
    );
    expect(statusBar).toContain('aria-label={sidebarCollapsed ? connectionPill.label : undefined}');
  });

  it('repositions the open connection popover when the sidebar width changes', () => {
    expect(connectPopover).toMatch(/connectAnchorRef,[\s\S]*sidebarCollapsed,/);
    expect(connectPopover).toMatch(/setConnectionSlotEl,\s*sidebarCollapsed,\s*\]\);/);
  });
});
