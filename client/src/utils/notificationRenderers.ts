import i18n from '@/i18n';
import { defaultExternalNotificationSettings, type ExternalNotificationDeliverySettings } from '@/types/config';
import { formatFishingSummary, qqFishingLines } from '@/utils/fishingSummary';
import type { NotificationReport } from '@/utils/notificationReport';

export interface PlainNotification {
  title: string;
  content: string;
}

function formatTime(ms: number, includeDate: boolean): string {
  return new Intl.DateTimeFormat(i18n.resolvedLanguage, {
    ...(includeDate && { year: 'numeric', month: '2-digit', day: '2-digit', timeZoneName: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(ms);
}

function formatDuration(startMs: number, endMs: number): string {
  const totalMinutes = Math.max(0, Math.round((endMs - startMs) / 60_000));
  if (totalMinutes >= 60) {
    return i18n.t('taskRuntime.notifyDurationHoursMinutes', {
      hours: Math.floor(totalMinutes / 60),
      minutes: totalMinutes % 60,
    });
  }
  if (totalMinutes >= 1) {
    return i18n.t('taskRuntime.notifyDurationMinutes', { minutes: totalMinutes });
  }
  return i18n.t('taskRuntime.notifyDurationUnderMinute');
}

// Escape ASCII punctuation after report privacy filtering, before adding markup.
export function escapeQqLine(value: string): string {
  return value.replace(/[!-/:-@\x5b-\x60{-~]/g, '\\$&');
}

export function renderQqMarkdown(
  report: NotificationReport,
  settings: Partial<ExternalNotificationDeliverySettings> = defaultExternalNotificationSettings.delivery,
): string {
  const { title, content } = renderReport(report, settings, true);
  // The generated MM-DD prefix is safe as-is, including in the source preview.
  const date = title.match(/^\d{2}-\d{2}/)?.[0] ?? '';
  return ['**' + date + escapeQqLine(title.slice(date.length)) + '**', ...content.split('\n').map(escapeQqLine)].join('\n');
}

export function renderPlain(
  report: NotificationReport,
  settings: Partial<ExternalNotificationDeliverySettings> = defaultExternalNotificationSettings.delivery,
): PlainNotification {
  return renderReport(report, settings, false);
}

function renderReport(
  report: NotificationReport,
  settings: Partial<ExternalNotificationDeliverySettings>,
  markdown: boolean,
): PlainNotification {
  const t = i18n.t.bind(i18n);
  const isCompact = settings.detailLevel === 'compact';
  const end = new Date(report.occurredAt);
  const date = [end.getMonth() + 1, end.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  const name = report.instanceName;
  const lines: string[] = [];
  const finish = (title: string): PlainNotification => ({
    title,
    content: [...lines, '', t('notificationReport.reportSignOff')].join('\n'),
  });
  if (!isCompact) {
    lines.push(t('taskRuntime.notifyConfig', { name: name || t('notificationReport.reportUnknown') }));
    if (report.source) {
      lines.push(t('notificationReport.reportScheduleSource', {
        policy: report.source.policyName || t('notificationReport.reportUnknown'),
        time: report.source.slotLabel || t('notificationReport.reportUnknown'),
      }));
    } else {
      lines.push(t('notificationReport.reportSourceUnknown'));
    }
  }
  if (report.kind === 'schedule_start_failed') {
    lines.push(t(isCompact ? 'notificationReport.reportScheduleFailedCompact' : 'notificationReport.reportScheduleFailed'));
    if (!isCompact) lines.push(t('notificationReport.reportScheduleAdvice'));
    const titleKey = name
      ? 'notificationReport.reportNamedScheduleFailedTitle'
      : 'taskRuntime.notifyScheduleStartFailedTitle';
    return finish(t(titleKey, { date, name }));
  }

  if (report.time?.startedAt !== undefined) {
    const { startedAt, endedAt } = report.time;
    const crossesDay = new Date(startedAt).toDateString() !== new Date(endedAt).toDateString();
    lines.push(t('notificationReport.reportTaskTime', {
      start: formatTime(startedAt, crossesDay),
      end: formatTime(endedAt, crossesDay),
      duration: formatDuration(startedAt, endedAt),
    }));
  }

  const successes = report.tasks.filter((task) => task.seenSucceeded && !task.seenFailed);
  const failures = report.tasks.filter((task) => task.seenFailed);
  const conflicts = failures.filter((task) => task.seenSucceeded).length;
  const failed = failures.length - conflicts;
  let title: string;
  if (report.status) {
    const status = t(
      report.status === 'progress'
        ? (report.progressMode === 'inland_lake'
          ? 'notification.pondProgressTitle'
          : 'notification.progressTitle')
        : 'notification.stoppedTitle',
    );
    title = t('notificationReport.reportDateTitle', {
      date,
      title: name ? name + ' · ' + status : status,
    });
    lines.unshift(status);
  } else if (failed > 0 && conflicts > 0) {
    title = t(name ? 'notificationReport.reportNamedMixedTitle' : 'taskRuntime.notifyMixedTitle',
      { date, name, failed, conflicts });
  } else if (failed > 0) {
    title = t(name ? 'notificationReport.reportNamedFailedTitle' : 'taskRuntime.notifyFailedTitle',
      { date, name, count: failed });
  } else if (conflicts > 0) {
    title = t(name ? 'notificationReport.reportNamedConflictTitle' : 'taskRuntime.notifyConflictTitle',
      { date, name, count: conflicts });
  } else {
    title = t(name ? 'notificationReport.reportNamedNoFailureTitle' : 'notificationReport.reportNoFailureTitle',
      { date, name });
  }

  if (!isCompact && report.status !== 'progress') {
    lines.push(t('notificationReport.reportCounts', { success: successes.length, failed, conflicts }));
  }
  const label = (name: string) => name || t('taskRuntime.notifyUnnamedTask');
  for (const task of failures.slice(0, 5)) {
    const taskLabel = label(task.label);
    if (task.seenSucceeded) {
      lines.push(t('taskRuntime.notifyConflictItem', { task: taskLabel }));
    } else if (isCompact) {
      lines.push(t('taskRuntime.notifyFailedItem', { task: taskLabel }));
    } else {
      const reason = t(task.hintKey ?? 'taskRuntime.notifyFailureGenericReason');
      lines.push(t('notificationReport.reportFailedItem', { task: taskLabel, reason }));
    }
  }
  if (failures.length > 5) {
    lines.push(t('notificationReport.reportMoreFailures', { count: failures.length - 5 }));
  }
  if (!isCompact && report.status !== 'progress') {
    if (failures.length > 0) lines.push(t('notificationReport.reportFailureAdvice'));
  }
  if (report.status !== 'progress' && (!isCompact || markdown)) {
    lines.push(t('notificationReport.reportCompletenessUnknown'));
  }

  if (successes.length > 0) {
    lines.push(t('notificationReport.reportSuccessfulTasks', {
      tasks: successes.slice(0, 10).map((task) => label(task.label)).join(t('residentAssist.itemSeparator')),
    }));
    if (successes.length > 10) {
      lines.push(t('notificationReport.reportMoreSuccesses', { count: successes.length - 10 }));
    }
  }
  if (report.fishing && settings.includeFishingStats !== false) {
    lines.push('');
    if (markdown) lines.push(...qqFishingLines(report.fishing, isCompact));
    else lines.push(formatFishingSummary(report.fishing, isCompact));
  } else if (report.status === 'progress' && settings.includeFishingStats !== false) {
    lines.push('', t('notification.progressStatsUnavailable'));
  }
  return finish(title);
}
