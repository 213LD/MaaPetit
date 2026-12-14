import i18n from '@/i18n';
import { aggregateFishingSessions, type FishingAggregate } from '@/utils/fishingSummary';
import { sanitizeNotificationText } from '@/utils/notificationText';
import { taskFailureHintKey } from '@/utils/taskFailureHints';

interface ReportContext {
  instanceName?: string;
  source?: { kind: 'schedule'; policyName?: string; slotLabel?: string };
}

export interface TaskReportEvidence {
  taskId: number;
  label: string;
  entry?: string;
  seenSucceeded: boolean;
  seenFailed: boolean;
}

interface RunResultFacts extends ReportContext {
  kind: 'run_result';
  status?: 'progress' | 'stopped';
  progressMode?: 'coastal' | 'inland_lake';
  tasks: readonly TaskReportEvidence[];
  completeness: 'unknown';
  time?: { startedAt?: number; endedAt: number; approximate: true };
  fishing?: FishingAggregate;
}

type ReportFacts = RunResultFacts | (ReportContext & { kind: 'schedule_start_failed' });
type ReportTask = Omit<TaskReportEvidence, 'entry'> & {
  hintKey: ReturnType<typeof taskFailureHintKey>;
};

export type NotificationReport = { eventId: string; occurredAt: number } & (
  | (Omit<RunResultFacts, 'tasks'> & { tasks: readonly ReportTask[] })
  | (ReportContext & { kind: 'schedule_start_failed' })
);

export function buildNotificationReport(
  facts: ReportFacts,
  secrets: readonly string[] = [],
): NotificationReport {
  // getRandomValues also works when the webview has no secure context.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const eventId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const clean = (value?: string) => sanitizeNotificationText(value, undefined, secrets);
  const source = facts.source && {
    kind: facts.source.kind,
    policyName: clean(facts.source.policyName),
    slotLabel: clean(facts.source.slotLabel),
  };
  const occurredAt = facts.kind === 'run_result' ? facts.time?.endedAt ?? Date.now() : Date.now();
  const context = { eventId, occurredAt, instanceName: clean(facts.instanceName), source };
  if (facts.kind === 'schedule_start_failed') return { ...facts, ...context };
  const fishing = facts.fishing && {
    ...facts.fishing,
    rareFish: facts.fishing.rareFish.map((fish) => ({ ...fish, name: clean(fish.name) })),
    stopReason: clean(facts.fishing.stopReason),
  };
  return {
    ...facts,
    ...context,
    tasks: facts.tasks.map(({ entry, ...task }) => ({
      ...task,
      label: clean(task.label),
      hintKey: task.seenFailed ? taskFailureHintKey(entry ?? '') : null,
    })),
    fishing,
  };
}

export function buildNotificationPreview(): NotificationReport {
  return buildNotificationReport({
    kind: 'run_result',
    completeness: 'unknown',
    instanceName: i18n.t('notificationReport.previewConfig'),
    time: {
      startedAt: new Date(2026, 0, 1, 9, 0, 12).getTime(),
      endedAt: new Date(2026, 0, 1, 9, 10, 24).getTime(),
      approximate: true,
    },
    source: { kind: 'schedule', policyName: i18n.t('notificationReport.previewPolicy'), slotLabel: '09:00' },
    fishing: aggregateFishingSessions([{
      id: 'sample', session_id: 'sample', mode: 'sample', status: 'completed',
      started_at: '2026-01-01T09:00:00Z', duration_secs: 600,
      casts: 12, catches: 8, eats: 10, escaped: 2, timeouts: 2,
      gold_rarity_catches: 0, purple_catches: 0, gold_catches: 0, new_catches: 1,
    }]),
    tasks: [
      { taskId: 1, label: i18n.t('notificationReport.previewFailedTask'), seenSucceeded: false, seenFailed: true },
      { taskId: 2, label: i18n.t('notificationReport.previewSuccessfulTask'), seenSucceeded: true, seenFailed: false },
    ],
  });
}
