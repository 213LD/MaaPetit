import { invoke } from '@tauri-apps/api/core';
import { apiPost } from '@/utils/backendApi';
import i18n from '@/i18n';
import { useAppStore } from '@/stores/appStore';
import type { Instance } from '@/types/interface';
import { isTauri } from '@/utils/paths';

export interface PreflightIssue {
  id: string;
  title: string;
  detail: string;
  /** Once confirmed, this reminder does not return. */
  once?: boolean;
}

type Reminder =
  | { id: 'duplicate-keys'; duplicates: string }
  | { id: 'launcher-missing'; path: string };

/** Rust owns the checks. Only the desktop can request local launcher checks. */
export async function preflightIssues(instance: Instance): Promise<PreflightIssue[]> {
  const movement = useAppStore.getState().globalOptionValues?.GameKeysMove ?? {};
  const reminders = isTauri()
    ? await invoke<Reminder[]>('preflight', { movement, tasks: instance.selectedTasks })
    : await apiPost<Reminder[]>('/preflight', movement);
  return reminders.map((issue) => issue.id === 'duplicate-keys'
    ? {
        id: issue.id,
        title: i18n.t('preflight.duplicateMoveKeysTitle'),
        detail: i18n.t('preflight.duplicateMoveKeysDetail', { duplicates: issue.duplicates }),
      }
    : {
        id: issue.id,
        title: i18n.t('preflight.launcherMissingTitle'),
        detail: i18n.t('preflight.launcherMissingDetail', { path: issue.path }),
      });
}
