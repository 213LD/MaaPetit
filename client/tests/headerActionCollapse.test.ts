import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/maapetit.css', import.meta.url), 'utf8');
const minimap = readFileSync(
  new URL('../src/components/MinimapToolbarButtons.tsx', import.meta.url),
  'utf8',
);
const schedule = readFileSync(
  new URL('../src/components/toolbar/ScheduleButton.tsx', import.meta.url),
  'utf8',
);
const toolbar = readFileSync(new URL('../src/components/Toolbar.tsx', import.meta.url), 'utf8');
const workspace = readFileSync(
  new URL('../src/components/shell/DesktopMainWorkspace.tsx', import.meta.url),
  'utf8',
);
const aggregator = readFileSync(
  new URL('../src/components/AggregatorPage.tsx', import.meta.url),
  'utf8',
);
const stats = readFileSync(new URL('../src/components/TaskStatsPage.tsx', import.meta.url), 'utf8');
const albumHeader = readFileSync(
  new URL('../src/components/photoAlbum/PhotoAlbumHeader.tsx', import.meta.url),
  'utf8',
);
const assist = readFileSync(
  new URL('../src/components/ResidentAssistModal.tsx', import.meta.url),
  'utf8',
);

describe('narrow desktop header action collapse', () => {
  it('defines the shared visually-hidden label at the minimap lg breakpoint', () => {
    expect(css).toMatch(
      /@media\s*\(max-width:\s*1023px\)\s*\{\s*\.mp-header-action-label\s*\{[^}]*position:\s*absolute;[^}]*width:\s*1px;[^}]*height:\s*1px;[^}]*overflow:\s*hidden;[^}]*clip:\s*rect\(0,\s*0,\s*0,\s*0\);[^}]*white-space:\s*nowrap;/s,
    );
  });

  it('uses the shared label for minimap, schedule, and start/stop desktop header buttons', () => {
    expect(minimap).toContain("desktopHeaderMode ? 'mp-header-action-label' : 'hidden md:inline'");
    expect(schedule).toContain('className="tabular-nums mp-header-action-label"');
    expect(schedule).not.toContain('hidden @[420px]:inline sm:inline');
    expect(toolbar).toContain("desktopHeaderMode && !isMobile && 'mp-header-action-label'");
    expect(toolbar).toContain("desktopHeaderMode && isMobile && 'truncate min-w-0'");
  });

  it('keeps workflow creation beside the tabs and history inside the menu', () => {
    const tabBar = workspace.slice(workspace.indexOf('id="tab-bar-area"'), workspace.indexOf('mp-page-header-right'));
    expect(tabBar).toContain('ref={addFlowBtnRef}');
    expect(tabBar).toContain("aria-label={t('redesign.nav.newInstance')}");
    expect(tabBar).not.toContain('mp-header-action-label');
    const menu = workspace.slice(workspace.indexOf('ref={addFlowMenuRef}'), workspace.indexOf('ref={quickPickMenuRef}'));
    expect(menu).toContain("t('recentlyClosed.title')");
  });

  it('keeps tooltips for the icon-only header controls', () => {
    expect(minimap).toContain('title={toggleTitle}');
    expect(schedule).toContain('<Tooltip content={compactIconOnly ? titleText : undefined}>');
    expect(toolbar).toContain('title={getButtonTitle() ?? startStopLabel}');
  });

  it('defines a 32px square rule for collapsed header actions and icon-only actions', () => {
    expect(css).toMatch(
      /@media\s*\(max-width:\s*1023px\)\s*\{\s*\.mp-header-action\s*\{[^}]*position:\s*relative;[^}]*width:\s*2rem;[^}]*min-width:\s*2rem;[^}]*padding-inline:\s*0;[^}]*justify-content:\s*center;/s,
    );
    expect(css).toMatch(
      /\.mp-header-icon-action\s*\{[^}]*width:\s*2rem;[^}]*min-width:\s*2rem;[^}]*padding-inline:\s*0;/s,
    );
  });

  it('keeps the square rules outside @layer components so Tailwind px-* cannot win', () => {
    const layerEnd = css.indexOf('} /* end @layer components */');
    expect(layerEnd).toBeGreaterThan(0);
    expect(css.indexOf('.mp-header-action {')).toBeGreaterThan(layerEnd);
    expect(css.indexOf('.mp-header-icon-action {')).toBeGreaterThan(layerEnd);
  });

  it('applies the square rule so every collapsed header action shares one width', () => {
    expect(workspace).toContain('className="mp-ghost-icon"');
    expect(minimap).toContain("'mp-btn mp-btn-sm mp-header-action whitespace-nowrap'");
    expect(minimap.match(/'mp-btn mp-btn-sm mp-header-icon-action'/g)).toHaveLength(2);
    expect(schedule).toContain("'mp-btn mp-btn-sm mp-header-action relative'");
    expect(toolbar).toContain("!isMobile && 'mp-header-action'");
  });

  it('keeps the mobile start/stop button out of the square rule', () => {
    // 桌面开始/停止由 CSS 规则提供定位上下文，class 串里不再需要手写 relative
    expect(toolbar).toContain("'mp-btn mp-btn-sm whitespace-nowrap shrink-0'");
    expect(toolbar).toContain("desktopHeaderMode && isMobile && 'truncate min-w-0'");
  });

  it('applies the same contract to the page-level header actions', () => {
    // 聚合站：区服源 / 刷新 / 身份 / 我的发布（含主色发布按钮，class 中间夹 primary 单独断言）
    expect(aggregator.match(/mp-btn mp-btn-sm mp-header-action/g)).toHaveLength(4);
    expect(aggregator.match(/aggregator-primary mp-header-action/g)).toHaveLength(1);
    expect(aggregator.match(/mp-header-action-label/g)).toHaveLength(5);
    // 本地相册：选择游戏目录（断点由 sm 统一到 1024px）
    expect(albumHeader).toContain('mp-btn mp-btn-sm mp-header-action');
    expect(albumHeader).toContain('mp-header-action-label">{t(\'photoAlbum.selectGameDir\')}');
    expect(albumHeader).not.toContain('hidden sm:inline">{t(\'photoAlbum.selectGameDir\')}');
    // 统计：导出与刷新
    expect(stats.match(/mp-btn mp-btn-sm mp-header-action/g)).toHaveLength(2);
    // 常驻辅助：重置默认
    expect(assist).toContain('mp-btn mp-btn-sm mp-header-action');
    expect(assist).toContain('title={t(\'residentAssist.resetDefaults\')}');
  });

  it('stops using display:none labels on page-level header buttons', () => {
    expect(aggregator).not.toContain('hidden lg:inline">{t(\'aggregator.identityTitle\')}');
    expect(aggregator).not.toContain('hidden lg:inline">{t(\'aggregator.myPosts.title\')}');
    expect(albumHeader).not.toContain('hidden sm:inline">{t(\'photoAlbum.selectGameDir\')}');
  });

  it('reuses mp-icon-btn for the mobile statistics actions', () => {
    expect(stats.match(/className="mp-icon-btn"/g)).toHaveLength(2);
    expect(stats).not.toContain('w-9 h-9 rounded-[8px] border border-border-strong');
  });
});
