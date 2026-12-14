import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '@/stores/appStore';
import { getCurrentLogFileName, loggers } from './logger';
import {
  VALID_LOG_RETENTION_DAYS,
  formatStorageBytes,
} from './storagePolicy';

export {
  DEFAULT_LOG_RETENTION_DAYS,
  VALID_LOG_RETENTION_DAYS,
  resolveLogRetentionPolicy,
  formatStorageBytes,
} from './storagePolicy';

const DAY_MS = 24 * 60 * 60 * 1000;
const BUDGET_TRIM_COOLDOWN_MS = 10 * 60 * 1000;
let cleaningLogs = false;
let cleaningCache = false;
let lastBudgetTrimAt = 0;

export interface StorageUsageReport {
  logsBytes: number;
  visionBytes: number;
  onErrorBytes: number;
  cacheBytes: number;
  webviewTotalBytes: number;
  webviewCacheBytes: number;
  webviewRuntimeBytes: number;
  webviewRuntimeInUse: boolean;
  webviewCleanupScheduled: boolean;
}

export interface CacheCleanupResult {
  deletedFiles: number;
  freedBytes: number;
  webviewCleanupScheduled: boolean;
}

export interface CleanupStats {
  deletedFiles: number;
  freedBytes: number;
}

/**
 * 定期按时间策略 + 分区容量上限清理日志与调试截图。
 * 即便 `logRetentionDays === 0`（保留全部），后端仍会执行容量上限兜底以防止磁盘被调试产物写满。
 * 后端已对当前活跃日志、近期保护窗口及最新失败现场做隔离保护，因此任务运行或常驻辅助开启期间也可安全执行。
 */
export async function cleanupExpiredLogs() {
  const state = useAppStore.getState();
  const now = Date.now();
  const elapsed = now - state.lastLogCleanupAt;
  const isValidDays = (VALID_LOG_RETENTION_DAYS as readonly number[]).includes(
    state.logRetentionDays,
  );
  if (
    cleaningLogs ||
    !isValidDays ||
    (elapsed >= 0 && elapsed < DAY_MS)
  ) {
    return;
  }
  cleaningLogs = true;
  try {
    const deleted = await invoke<number>('cleanup_expired_logs', {
      retentionDays: state.logRetentionDays,
      excludeFileName: getCurrentLogFileName(),
    });
    state.setLastLogCleanupAt(now);
    lastBudgetTrimAt = now;
    loggers.app.info('定期日志与调试产物维护完成，清理文件数:', deleted);
  } catch (error) {
    loggers.app.warn('定期日志与调试产物维护失败:', error);
  } finally {
    cleaningLogs = false;
  }
}

/**
 * 仅按分区容量上限裁剪超标日志与调试产物（不受 24 小时按天清理冷却限制）。
 * 适用于任务长跑、常驻辅助挂机、任务结束回到空闲及定时巡检时及时轮转并回收超标日志。
 */
export async function trimLogBudgets() {
  const now = Date.now();
  const elapsed = now - lastBudgetTrimAt;
  if (
    cleaningLogs ||
    (elapsed >= 0 && elapsed < BUDGET_TRIM_COOLDOWN_MS)
  ) {
    return;
  }
  cleaningLogs = true;
  try {
    const stats = await invoke<CleanupStats>('trim_log_budgets', {
      excludeFileName: getCurrentLogFileName(),
    });
    lastBudgetTrimAt = now;
    if (stats.deletedFiles > 0) {
      loggers.app.info(
        `日志容量上限裁剪完成：删除 ${stats.deletedFiles} 个文件，释放 ${formatStorageBytes(stats.freedBytes)}`,
      );
    }
  } catch (error) {
    loggers.app.warn('日志容量上限裁剪失败:', error);
  } finally {
    cleaningLogs = false;
  }
}

/**
 * 定期清理 `cache/` 下的孤立更新包、过期临时下载文件与旧 ETag 缓存。
 * 传入待安装更新包路径以保护尚未安装的更新。
 */
export async function cleanupOrphanCache(pendingUpdatePath?: string | null) {
  const state = useAppStore.getState();
  const now = Date.now();
  const elapsed = now - state.lastCacheCleanupAt;
  if (
    cleaningCache ||
    (elapsed >= 0 && elapsed < DAY_MS) ||
    state.downloadStatus === 'downloading' ||
    state.installStatus === 'installing'
  ) {
    return;
  }
  cleaningCache = true;
  try {
    const result = await invoke<CacheCleanupResult>('cleanup_cache_artifacts', {
      pendingUpdatePath: pendingUpdatePath || null,
      forceManual: false,
    });
    state.setLastCacheCleanupAt(now);
    if (result.deletedFiles > 0) {
      loggers.app.info(
        `孤立缓存清理完成：删除 ${result.deletedFiles} 个文件，释放 ${formatStorageBytes(result.freedBytes)}`,
      );
    }
  } catch (error) {
    loggers.app.warn('孤立缓存清理失败:', error);
  } finally {
    cleaningCache = false;
  }
}
