/**
 * 页面记忆（仅浏览器 Web 端）
 *
 * 记录用户当前所在的根页面（侧边栏 Tab / 工作台页面），
 * 让浏览器 Web 端按 F5 刷新同一标签页后仍停留在原页面。
 *
 * 使用 sessionStorage：仅当前标签页会话有效，关闭或重开标签页自动回首页；
 * 桌面 Tauri 端禁用（重启后始终进入默认主界面）。
 * 仅保存页面标识，不涉及任何配置数据。
 */

import { PAGE_VIEWS, type PageView } from '@/stores/types';
import { isTauri } from '@/utils/paths';
import { loggers } from '@/utils/logger';

const log = loggers.app;

const PAGE_KEY = 'mxu-last-page';
/** 仅桌面端提供的页面：浏览器端即使读到也不恢复，避免壳层高亮/门户异常。 */
const BROWSER_EXCLUDED_PAGES = new Set<PageView>(['assist', 'album']);

/** 仅在浏览器环境取 sessionStorage；Tauri、Node 单测或无痕禁用时返回 null。 */
function getStorage(): Storage | null {
  if (isTauri()) return null;
  try {
    if (typeof sessionStorage === 'undefined') return null;
    return sessionStorage;
  } catch {
    return null;
  }
}

/** 判断任意值是否为当前版本声明的根页面（旧版本遗留的页面名会被丢弃）。 */
export function isPageView(value: unknown): value is PageView {
  return typeof value === 'string' && (PAGE_VIEWS as readonly string[]).includes(value);
}

function isRestorablePage(value: unknown): value is PageView {
  return isPageView(value) && !BROWSER_EXCLUDED_PAGES.has(value);
}

/** 读取上次停留的页面；无记录、记录已失效或当前浏览器不可达时返回 null。 */
export function loadLastPage(): PageView | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(PAGE_KEY);
    if (raw === null) return null;
    if (!isRestorablePage(raw)) {
      log.warn(`页面记忆已失效或浏览器端不可达，忽略记录值: ${raw}`);
      storage.removeItem(PAGE_KEY);
      return null;
    }
    return raw;
  } catch {
    log.warn('页面记忆读取失败，将回到默认页面');
    return null;
  }
}

/** 记录当前页面，供同一浏览器标签页下次刷新时恢复。 */
export function saveLastPage(page: PageView): void {
  if (!isRestorablePage(page)) return;
  const storage = getStorage();
  if (!storage) return;
  try {
    if (storage.getItem(PAGE_KEY) === page) return;
    storage.setItem(PAGE_KEY, page);
  } catch {
    log.warn('页面记忆保存失败');
  }
}

/** 清除页面记忆（回到默认首页）。 */
export function clearLastPage(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(PAGE_KEY);
  } catch {
    log.warn('页面记忆清除失败');
  }
}
