import { invoke } from '@tauri-apps/api/core';
import { useAccountStateStore, petitServerDayKey } from '@/stores/accountStateStore';
import { useAppStore } from '@/stores/appStore';
import { getSelectedFishingAccountKey } from '@/utils/fishingAccounts';
import { loggers } from '@/utils/logger';
import { escapeQqLine } from '@/utils/notificationRenderers';
import i18n from '@/i18n';
import type { FishingSessionEntry, FishingStatsResponse } from '@/components/FishingReportPanel';
import {
  aggregateFishingSessions,
  formatFishingSummary,
  qqFishingLines,
} from '@/utils/fishingSummary';

export type QqStatsKind = 'progress' | 'summary';

const log = loggers.app;

type StatsScopeErrorCode = 'account-unknown' | 'scope-changed';

class StatsScopeError extends Error {
  constructor(readonly code: StatsScopeErrorCode) {
    super(code);
  }
}

/**
 * Resolve the ledger key at query time. The live detected account wins so a
 * stale stats-page selection cannot query the wrong ledger; an explicit
 * non-default selection is only a fallback when detection is unavailable.
 */
export function resolveQqStatsAccount(
  multiAccountEnabled: boolean,
  detectedAccountKey: string | null | undefined,
  selectedAccountKey?: string | null,
): string | null {
  if (!multiAccountEnabled) return 'default';
  const detected = detectedAccountKey?.trim();
  if (detected) return detected;
  const selected = selectedAccountKey?.trim();
  return selected && selected !== 'default' ? selected : null;
}

export function statsContainsAccount(
  stats: Pick<FishingStatsResponse, 'accounts'>,
  accountKey: string,
): boolean {
  return Array.isArray(stats.accounts) && stats.accounts.some((account) => account.key === accountKey);
}

interface QqStatsInstanceCandidate {
  id: string;
  isRunning?: boolean;
  activeRunId?: string;
}

/**
 * Progress follows the instance that is actually running, not whichever tab is
 * foregrounded. Summary does not depend on an instance.
 */
export function selectQqStatsInstance<T extends QqStatsInstanceCandidate>(
  kind: QqStatsKind,
  instances: readonly T[],
  activeInstanceId: string | null | undefined,
): T | undefined {
  if (kind !== 'progress') {
    return instances.find((instance) => instance.id === activeInstanceId);
  }
  const running = instances.filter((instance) => instance.isRunning && instance.activeRunId);
  return (
    running.find((instance) => instance.id === activeInstanceId) ??
    running[0] ??
    instances.find((instance) => instance.id === activeInstanceId)
  );
}

export interface QqStatsScope {
  kind: QqStatsKind;
  accountKey: string;
  multiAccountEnabled: boolean;
  activeRunId: string | undefined;
  activeRunStartedAt: number | undefined;
  activeTaskIds: number[];
  gameDay: string;
  compact: boolean;
}

/** Freeze account/run/game-day/detail at query time, before awaiting the ledger. */
export function resolveQqStatsScope(
  kind: QqStatsKind,
  multiAccountEnabled: boolean,
  cachedAccountKey: string | null | undefined,
  active:
    | { activeRunId?: string; activeRunStartedAt?: number; pendingTaskIds?: number[] }
    | undefined,
  detailLevel: 'compact' | 'detailed' | undefined,
  now = Date.now(),
): QqStatsScope | null {
  const accountKey = resolveQqStatsAccount(multiAccountEnabled, cachedAccountKey);
  if (!accountKey) return null;
  return {
    kind,
    accountKey,
    multiAccountEnabled,
    activeRunId: active?.activeRunId,
    activeRunStartedAt: active?.activeRunStartedAt,
    activeTaskIds: active?.pendingTaskIds ?? [],
    gameDay: petitServerDayKey(now),
    compact: detailLevel === 'compact',
  };
}

function belongsToActiveRun(
  session: FishingSessionEntry,
  activeRunId: string,
  activeRunStartedAt: number | undefined,
  activeTaskIds: readonly number[],
): boolean {
  const taskId = session.meta?.maa_task_id;
  if (
    activeTaskIds.length > 0 &&
    typeof taskId === 'number' &&
    !activeTaskIds.includes(taskId)
  ) {
    return false;
  }
  const owner = session.meta?.maa_run_id;
  if (typeof owner === 'string' && owner.trim() !== '') {
    return owner === activeRunId;
  }
  // 旧版 Python agent 不写 maa_run_id。此时仍以当前 run 的开始时间为边界，
  // 排除更早遗留的 running 场次，避免退回“所有 running 场次”的混算。
  if (activeRunStartedAt === undefined) return false;
  const started = Date.parse(session.started_at);
  return Number.isFinite(started) && started >= activeRunStartedAt - 5000;
}

export function selectQqStatsSessions(
  kind: QqStatsKind,
  stats: FishingStatsResponse,
  activeRunId: string | undefined,
  activeRunStartedAt: number | undefined,
  activeTaskIds: readonly number[],
  today: string,
): FishingSessionEntry[] {
  const sessions: FishingSessionEntry[] = [];
  for (const [dayKey, day] of Object.entries(stats.stats.days ?? {})) {
    for (const session of day.sessions ?? []) {
      if (kind === 'progress') {
        if (
          activeRunId &&
          session.status === 'running' &&
          belongsToActiveRun(session, activeRunId, activeRunStartedAt, activeTaskIds)
        ) {
          sessions.push(session);
        }
      } else if (dayKey === today) {
        sessions.push(session);
      }
    }
  }
  return sessions;
}

async function loadStats(scope: QqStatsScope): Promise<FishingStatsResponse> {
  const stats = await invoke<FishingStatsResponse>('get_fishing_stats_readonly', {
    accountKey: scope.accountKey,
  });
  // Explicit-key reads must come back from exactly the requested ledger. A
  // cached UID may also be stale after switching account rules.
  if (stats.selected_key !== scope.accountKey) {
    throw new StatsScopeError('scope-changed');
  }
  if (stats.stats.account_key && stats.stats.account_key !== scope.accountKey) {
    throw new StatsScopeError('scope-changed');
  }
  if (
    scope.multiAccountEnabled &&
    scope.accountKey !== 'default' &&
    stats.multi_account_enabled === false
  ) {
    throw new StatsScopeError('scope-changed');
  }
  if (scope.multiAccountEnabled && !statsContainsAccount(stats, scope.accountKey)) {
    throw new StatsScopeError('scope-changed');
  }
  return stats;
}

async function loadSessions(kind: QqStatsKind): Promise<{ sessions: FishingSessionEntry[]; scope: QqStatsScope }> {
  const app = useAppStore.getState();
  const active = selectQqStatsInstance(kind, app.instances, app.activeInstanceId);
  const activeTaskIds = active ? app.instancePendingTaskIds[active.id] ?? [] : [];
  const multiAccountEnabled = app.multiAccountStats !== false;
  const accountKey = resolveQqStatsAccount(
    multiAccountEnabled,
    useAccountStateStore.getState().data?.account_key,
    getSelectedFishingAccountKey(),
  );
  if (!accountKey) throw new StatsScopeError('account-unknown');
  const scope = resolveQqStatsScope(
    kind,
    multiAccountEnabled,
    accountKey,
    active ? { ...active, pendingTaskIds: activeTaskIds } : undefined,
    app.externalNotification?.delivery?.detailLevel,
  );
  if (!scope) throw new StatsScopeError('account-unknown');
  if (kind === 'progress' && !scope.activeRunId) {
    return { sessions: [], scope };
  }
  const stats = await loadStats(scope);
  return {
    sessions: selectQqStatsSessions(
      kind,
      stats,
      scope.activeRunId,
      scope.activeRunStartedAt,
      scope.activeTaskIds,
      scope.gameDay,
    ),
    scope,
  };
}

/**
 * QQ 指令 /钓鱼进度、/钓鱼小结：复用内置的钓鱼小结格式。
 * - progress：当前活动自动流本轮（按 activeRunId 锁定）
 * - summary：今天（06:00 游戏日）的全部场次
 * 账号、活动实例、运行号、游戏日和详略都在读取账本前固定。
 */
export async function sendQqStats(kind: QqStatsKind, requestId: string): Promise<void> {
  let loaded: { sessions: FishingSessionEntry[]; scope: QqStatsScope };
  try {
    loaded = await loadSessions(kind);
  } catch (err) {
    log.warn('读取钓鱼统计失败', err);
    const key =
      err instanceof StatsScopeError && err.code === 'account-unknown'
        ? 'notification.botStatsAccountUnknown'
        : err instanceof StatsScopeError
          ? 'notification.botStatsScopeChanged'
          : 'notification.botStatsReadFailed';
    await invoke('qq_stats_reply', { requestId, plain: i18n.t(key) });
    return;
  }
  const { sessions, scope } = loaded;
  if (sessions.length === 0) {
    const key =
      kind === 'progress'
        ? scope.activeRunId
          ? 'notification.botStatsProgressUnavailable'
          : 'notification.botStatsEmptyProgress'
        : 'notification.botStatsEmptySummary';
    await invoke('qq_stats_reply', { requestId, plain: i18n.t(key) });
    return;
  }
  const aggregate = aggregateFishingSessions(sessions);
  const title = i18n.t(
    kind === 'progress' ? 'notification.botStatsTitleProgress' : 'notification.botStatsTitleSummary',
  );
  const plain = `${title}\n${formatFishingSummary(aggregate, scope.compact)}`;
  const markdown = `**${escapeQqLine(title)}**\n${qqFishingLines(aggregate, scope.compact)
    .map(escapeQqLine)
    .join('\n')}`;
  await invoke('qq_stats_reply', { requestId, plain, markdown });
}
