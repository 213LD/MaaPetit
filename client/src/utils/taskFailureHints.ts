import i18n from '@/i18n';

export interface TaskFailureHintInput {
  entryName: string;
  taskLabel: string;
}

export function taskFailureHintKey(entryName: string) {
  switch (entryName) {
    case '__MXU_PRETASK__start_game':
      return 'taskRuntime.failureHints.start_game';
    case 'daily_routine':
      return 'taskRuntime.failureHints.daily_routine';
    case 'crop_market_check':
      return 'taskRuntime.failureHints.crop_market_check';
    case 'galactic_bazaar_daily':
      return 'taskRuntime.failureHints.galactic_bazaar_daily';
    default:
      return null;
  }
}

/** Reuse translated, allowlisted guidance for known task entry points. */
export function buildTaskFailureHint({ entryName }: TaskFailureHintInput): string | null {
  const key = taskFailureHintKey(entryName);
  return key ? i18n.t(key) : null;
}

export function resolveTaskFailureReason(input: TaskFailureHintInput): string {
  return buildTaskFailureHint(input) ?? i18n.t('taskRuntime.notifyFailureGenericReason');
}
