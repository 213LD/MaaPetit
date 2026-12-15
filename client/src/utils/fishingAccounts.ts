import type { FishingStatsAccount } from '@/components/FishingReportPanel';
import i18n from '@/i18n';

function parseUpdatedAt(value?: string | null): number {
  if (!value) return Number.MIN_SAFE_INTEGER;
  const ts = Date.parse(value);
  return Number.isNaN(ts) ? Number.MIN_SAFE_INTEGER : ts;
}

/** 按最近更新时间降序排列统计账号，同时间下将已识别 UID 排在「默认记录」之前。 */
export function sortFishingAccounts(accounts: readonly FishingStatsAccount[]): FishingStatsAccount[] {
  return [...accounts].sort((a, b) => {
    const timeDiff = parseUpdatedAt(b.updated_at) - parseUpdatedAt(a.updated_at);
    if (timeDiff !== 0) return timeDiff;
    const aIsDefault = a.key === 'default' ? 1 : 0;
    const bIsDefault = b.key === 'default' ? 1 : 0;
    if (aIsDefault !== bIsDefault) return aIsDefault - bIsDefault;
    return a.key.localeCompare(b.key);
  });
}

/** 解析统计页应当展示的账号键：优先保留用户当前选择，其次选择最近活跃账号。 */
export function resolvePreferredAccountKey(
  accounts: readonly FishingStatsAccount[],
  currentKey: string | null,
  backendSelectedKey?: string | null,
): string {
  if (currentKey && accounts.some((acc) => acc.key === currentKey)) {
    return currentKey;
  }
  const sorted = sortFishingAccounts(accounts);
  if (sorted.length > 0) {
    return sorted[0].key;
  }
  return backendSelectedKey || 'default';
}

/** 构造局域网 Web 接口请求路径，与 Rust `FishingStatsQuery` 的 `accountKey` 字段对齐。 */
export function buildFishingStatsApiPath(
  basePath: '/fishing-stats' | '/fishing-stats/clear',
  accountKey?: string | null,
): string {
  const key = accountKey?.trim();
  if (!key) return basePath;
  return `${basePath}?accountKey=${encodeURIComponent(key)}`;
}

/** 账号显示名：后端为默认账本固定返回中文「默认记录」，按界面语言替换；UID 账号保持原样。 */
export function localizeFishingAccountLabel(key: string, label: string | null | undefined): string {
  if (key === 'default') return i18n.t('stats.page.account.default');
  return label ?? key;
}

/** 格式化账号下拉选项文案。 */
export function formatFishingAccountOption(account: FishingStatsAccount): string {
  const label = localizeFishingAccountLabel(account.key, account.label);
  if (account.days_count > 0) {
    return i18n.t('stats.page.account.option', { label, days: account.days_count });
  }
  return label;
}

/** 生成按账号区分的导出文件名。 */
export function buildFishingStatsExportFilename(
  accountKey: string | undefined | null,
  todayKey: string,
): string {
  const key = accountKey?.trim();
  if (key && key !== 'default') {
    const safe = key.replace(/[^A-Za-z0-9_-]/g, '-');
    return `maapetit-fishing-stats-${safe}-${todayKey}.json`;
  }
  return `maapetit-fishing-stats-${todayKey}.json`;
}

export interface FishingClearTarget {
  key: string;
  label: string | null;
  isScoped: boolean;
}

/**
 * 解析当前已展示账本的可清空目标。
 * 仅当 `data` 已加载且当前选中的账号键与 `data.selected_key` 一致时返回目标，
 * 避免切换账号尚未返回（或加载失败）时出现“确认框显示 A、实际清空 B”的错删风险。
 */
export function resolveClearAccountTarget(
  data: { selected_key?: string | null; accounts?: readonly FishingStatsAccount[] } | null | undefined,
  selectedAccountKey: string | null | undefined,
): FishingClearTarget | null {
  const loadedKey = data?.selected_key?.trim();
  if (!loadedKey) return null;
  if (selectedAccountKey && selectedAccountKey !== loadedKey) {
    return null;
  }
  const accounts = data?.accounts ?? [];
  const rawLabel = accounts.find((acc) => acc.key === loadedKey)?.label ?? null;
  const label = rawLabel === null ? null : localizeFishingAccountLabel(loadedKey, rawLabel);
  const isScoped = accounts.length > 1 || loadedKey !== 'default';
  return { key: loadedKey, label, isScoped };
}
