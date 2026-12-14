import type { ActionConfig, Instance, OptionDefinition, ProjectInterface, SelectedTask } from '@/types/interface';
import type { MxuConfig } from '@/types/config';
import { isTauri } from '@/utils/paths';

export const SEALED_SECRET_PREFIX = 'enc:v2:';
export const LEGACY_PREACTION_KEY = '__legacy_preaction__';
export const LEGACY_PREACTION_INDEX_PREFIX = '__legacy_preaction_idx_';

export type SecretErrorKind =
  | 'keyMissing'
  | 'storeUnavailable'
  | 'decryptFailed'
  | 'malformedCiphertext'
  | 'mixedKeyRejected'
  | 'lockedDeleteForbidden'
  | 'staleDegradedView'
  | 'webUiPasswordUnsupported';

export type ConfigContainer = 'instances' | 'recentlyClosed';

export type LockedSecretScope =
  | {
      kind: 'externalNotification';
      channelId: string;
      index: number;
    }
  | {
      kind: 'specialTask';
      container: ConfigContainer;
      instanceId: string;
      taskId: string;
      entry: string;
      optionKey: string;
    }
  | {
      kind: 'preAction';
      container: ConfigContainer;
      instanceId: string;
      actionKey: string;
      legacyWithoutId: boolean;
      index: number;
    }
  | {
      kind: 'passwordOption';
      container: ConfigContainer;
      instanceId: string;
      taskId: string;
      optionKey: string;
    }
  | {
      kind: 'globalPasswordOption';
      optionKey: string;
    };

export interface LockedSecretEntry {
  scope: LockedSecretScope;
  field: string;
  reason: SecretErrorKind;
}

export interface SecretLockStatus {
  lockedSecrets: LockedSecretEntry[];
  storeError?: string | null;
}

export interface OpenConfigResponse {
  config: MxuConfig;
  lockedSecrets: LockedSecretEntry[];
  storeError?: string | null;
}

export interface SaveConfigResult {
  ok: boolean;
  lockedSecrets?: LockedSecretEntry[];
  storeError?: string | null;
  errorKind?: SecretErrorKind;
  errorMessage?: string;
}

export interface LockedRunBlocker {
  kind: 'preAction' | 'specialTask' | 'passwordOption' | 'globalPasswordOption';
  label: string;
}

export function isSealedSecretValue(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(SEALED_SECRET_PREFIX);
}

/**
 * 仅在 Tauri 桌面端将未解封的 `enc:v2:` 密文作为锁定兜底判定。
 * 健康的单账户 WebUI 下，`GET /api/config` 会原样返回磁盘上的 `enc:v2:` 密文，
 * 运行期由后端 `open_web_tasks` 解封，不能仅凭前缀误判为其他账户锁定。
 */
export function isDesktopSealedSecretValue(value: unknown): value is string {
  return isTauri() && isSealedSecretValue(value);
}

export function hasLockedSecrets(lockedSecrets?: readonly LockedSecretEntry[]): boolean {
  return (lockedSecrets?.length ?? 0) > 0;
}

export function parseSecretErrorKindFromMessage(message: unknown): SecretErrorKind | undefined {
  if (typeof message !== 'string') return undefined;
  const match = /^\[([a-zA-Z]+)\]/.exec(message.trim());
  if (!match) return undefined;
  const code = match[1];
  if (
    code === 'keyMissing' ||
    code === 'storeUnavailable' ||
    code === 'decryptFailed' ||
    code === 'malformedCiphertext' ||
    code === 'mixedKeyRejected' ||
    code === 'lockedDeleteForbidden' ||
    code === 'staleDegradedView' ||
    code === 'webUiPasswordUnsupported'
  ) {
    return code;
  }
  return undefined;
}

export function stripSecretErrorPrefix(message: string): string {
  return message.replace(/^\[[a-zA-Z]+\]\s*/, '');
}

export const LEGACY_CHANNEL_INDEX_PREFIX = '__legacy_channel_idx_';

export function makeLegacyChannelId(index: number): string {
  return `${LEGACY_CHANNEL_INDEX_PREFIX}${index}__`;
}

export function parseLegacyChannelIndex(channelId: string): number | undefined {
  if (!channelId.startsWith(LEGACY_CHANNEL_INDEX_PREFIX) || !channelId.endsWith('__')) {
    return undefined;
  }
  const inner = channelId.slice(LEGACY_CHANNEL_INDEX_PREFIX.length, -2);
  if (!/^\d+$/.test(inner)) return undefined;
  return Number.parseInt(inner, 10);
}

/**
 * 保存成功后按「上传快照的数组下标」重映射旧版无 id 渠道的合成键。
 *
 * 合成键对应的是上传时磁盘快照的数组下标；落盘后数组下标已变化，必须重映射，
 * 否则下一次保存会按旧下标去基线里找记录，导致锁定状态丢失甚至清空密文。
 * 用上传快照而不是当前数组计算，可覆盖保存请求在途期间用户又增删渠道的情况。
 */
export function remapLegacyChannelIds<T extends { id: string }>(
  configs: readonly T[],
  remap: ReadonlyMap<string, string>,
): T[] {
  return configs.map((config) => {
    const nextId = remap.get(config.id);
    return nextId && nextId !== config.id ? { ...config, id: nextId } : config;
  });
}

function matchesExternalNotificationScope(
  entry: LockedSecretEntry,
  channelId: string,
  index?: number,
): boolean {
  if (entry.scope.kind !== 'externalNotification') return false;
  const legacyIdx = parseLegacyChannelIndex(channelId);
  if (legacyIdx !== undefined) {
    return entry.scope.channelId === '' && entry.scope.index === legacyIdx;
  }
  if (channelId) {
    return entry.scope.channelId === channelId;
  }
  return index !== undefined && entry.scope.channelId === '' && entry.scope.index === index;
}

export function isChannelLocked(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  channelId: string,
  index?: number,
): boolean {
  if (!lockedSecrets || lockedSecrets.length === 0) return false;
  return lockedSecrets.some((entry) => matchesExternalNotificationScope(entry, channelId, index));
}

export function isChannelFieldLocked(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  channelId: string,
  field: string,
  index?: number,
): boolean {
  if (!lockedSecrets || lockedSecrets.length === 0) return false;
  return lockedSecrets.some(
    (entry) => entry.field === field && matchesExternalNotificationScope(entry, channelId, index),
  );
}

export function isSpecialTaskLocked(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  instanceId: string,
  taskId: string,
  optionKey?: string,
  container: ConfigContainer = 'instances',
): boolean {
  if (!lockedSecrets || lockedSecrets.length === 0) return false;
  return lockedSecrets.some(
    (entry) =>
      entry.scope.kind === 'specialTask' &&
      entry.scope.container === container &&
      entry.scope.instanceId === instanceId &&
      entry.scope.taskId === taskId &&
      (optionKey === undefined || entry.scope.optionKey === optionKey),
  );
}

export function isPreActionLocked(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  instanceId: string,
  actionKey: string,
  container: ConfigContainer = 'instances',
): boolean {
  if (!lockedSecrets || lockedSecrets.length === 0) return false;
  return lockedSecrets.some(
    (entry) =>
      entry.scope.kind === 'preAction' &&
      entry.scope.container === container &&
      entry.scope.instanceId === instanceId &&
      entry.scope.actionKey === actionKey,
  );
}

export function hasLegacyUnidentifiedLockedPreAction(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  instanceId: string,
  container: ConfigContainer = 'instances',
): boolean {
  if (!lockedSecrets || lockedSecrets.length === 0) return false;
  return lockedSecrets.some(
    (entry) =>
      entry.scope.kind === 'preAction' &&
      entry.scope.container === container &&
      entry.scope.instanceId === instanceId &&
      entry.scope.legacyWithoutId,
  );
}

export function isPasswordOptionLocked(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  instanceId: string,
  taskId: string,
  optionKey: string,
  inputName?: string,
  container: ConfigContainer = 'instances',
): boolean {
  if (!lockedSecrets || lockedSecrets.length === 0) return false;
  return lockedSecrets.some(
    (entry) =>
      entry.scope.kind === 'passwordOption' &&
      entry.scope.container === container &&
      entry.scope.instanceId === instanceId &&
      entry.scope.taskId === taskId &&
      entry.scope.optionKey === optionKey &&
      (inputName === undefined || entry.field === inputName),
  );
}

export function isGlobalPasswordOptionLocked(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  optionKey: string,
  inputName?: string,
): boolean {
  if (!lockedSecrets || lockedSecrets.length === 0) return false;
  return lockedSecrets.some(
    (entry) =>
      entry.scope.kind === 'globalPasswordOption' &&
      entry.scope.optionKey === optionKey &&
      (inputName === undefined || entry.field === inputName),
  );
}

export function isInstanceLocked(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  instanceId: string,
  container: ConfigContainer = 'instances',
): boolean {
  if (!lockedSecrets || lockedSecrets.length === 0) return false;
  return lockedSecrets.some((entry) => {
    const s = entry.scope;
    return (
      (s.kind === 'specialTask' || s.kind === 'preAction' || s.kind === 'passwordOption') &&
      s.container === container &&
      s.instanceId === instanceId
    );
  });
}

export function isRecentlyClosedLocked(
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  instanceId: string,
): boolean {
  return isInstanceLocked(lockedSecrets, instanceId, 'recentlyClosed');
}

export function stripLockedSecretsFromPreAction(
  action: ActionConfig,
  instanceId: string,
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
): ActionConfig {
  const locked =
    isPreActionLocked(lockedSecrets, instanceId, action.id) ||
    isDesktopSealedSecretValue(action.args);
  if (!locked) return { ...action };
  return {
    ...action,
    args: '',
  };
}

export function stripLockedSecretsFromTask(
  task: SelectedTask,
  instanceId: string,
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
): SelectedTask {
  if (!task.optionValues) return task;
  const nextOptionValues: typeof task.optionValues = {};
  for (const [optKey, optVal] of Object.entries(task.optionValues)) {
    if (optVal.type !== 'input') {
      nextOptionValues[optKey] = optVal;
      continue;
    }
    const nextVal = {
      ...optVal,
      values: { ...optVal.values },
      ...(optVal.encryptedValues ? { encryptedValues: { ...optVal.encryptedValues } } : {}),
    };

    if (optKey === '__MXU_WEBHOOK_OPTION__' || optKey === '__MXU_LAUNCH_OPTION__') {
      const field = optKey === '__MXU_WEBHOOK_OPTION__' ? 'url' : 'args';
      if (
        isSpecialTaskLocked(lockedSecrets, instanceId, task.id, optKey) ||
        isDesktopSealedSecretValue(nextVal.values[field])
      ) {
        nextVal.values[field] = '';
      }
    }

    if (nextVal.encryptedValues) {
      for (const inputName of Object.keys(nextVal.encryptedValues)) {
        if (
          isPasswordOptionLocked(lockedSecrets, instanceId, task.id, optKey, inputName) ||
          isDesktopSealedSecretValue(nextVal.encryptedValues[inputName])
        ) {
          delete nextVal.encryptedValues[inputName];
        }
      }
      if (Object.keys(nextVal.encryptedValues).length === 0) {
        delete nextVal.encryptedValues;
      }
    }

    nextOptionValues[optKey] = nextVal;
  }
  return {
    ...task,
    optionValues: nextOptionValues,
  };
}

export function stripLockedSecretsFromInstance(
  instance: Instance,
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
): Instance {
  return {
    ...instance,
    preActions: (instance.preActions ?? []).map((act) =>
      stripLockedSecretsFromPreAction(act, instance.id, lockedSecrets),
    ),
    selectedTasks: instance.selectedTasks.map((task) =>
      stripLockedSecretsFromTask(task, instance.id, lockedSecrets),
    ),
  };
}

/**
 * Strip all non-empty sensitive fields from an imported task list / preActions
 * when the current workspace is in degraded mode (lockedSecrets.length > 0),
 * preventing imported plaintext secrets from tripping the single-KEK guard.
 */
export function stripPlaintextSecretsForDegradedImport(
  tasks: SelectedTask[],
  preActions?: ActionConfig[],
  allOptions?: Record<string, OptionDefinition>,
): { tasks: SelectedTask[]; preActions?: ActionConfig[]; stripped: boolean } {
  let stripped = false;
  const cleanTasks = tasks.map((task) => {
    if (!task.optionValues) return task;
    let taskChanged = false;
    const nextOptionValues = { ...task.optionValues };
    for (const [optKey, optVal] of Object.entries(task.optionValues)) {
      if (optVal.type !== 'input') continue;
      let nextVal = optVal;
      if (optKey === '__MXU_WEBHOOK_OPTION__' && nextVal.values?.url) {
        taskChanged = true;
        stripped = true;
        nextVal = {
          ...nextVal,
          values: { ...nextVal.values, url: '' },
        };
      } else if (optKey === '__MXU_LAUNCH_OPTION__' && nextVal.values?.args) {
        taskChanged = true;
        stripped = true;
        nextVal = {
          ...nextVal,
          values: { ...nextVal.values, args: '' },
        };
      }
      const optDef = allOptions?.[optKey];
      if (optDef?.type === 'input' && Array.isArray(optDef.inputs) && nextVal.values) {
        let pwdChanged = false;
        const nextValues = { ...nextVal.values };
        for (const inp of optDef.inputs) {
          if (inp.password === true && nextValues[inp.name]) {
            nextValues[inp.name] = '';
            pwdChanged = true;
            stripped = true;
          }
        }
        if (pwdChanged) {
          taskChanged = true;
          nextVal = { ...nextVal, values: nextValues };
        }
      }
      if (nextVal.encryptedValues && Object.keys(nextVal.encryptedValues).length > 0) {
        taskChanged = true;
        stripped = true;
        const { encryptedValues: _removed, ...rest } = nextVal;
        nextVal = rest;
      }
      if (nextVal !== optVal) {
        nextOptionValues[optKey] = nextVal;
      }
    }
    return taskChanged ? { ...task, optionValues: nextOptionValues } : task;
  });

  const cleanPreActions = preActions?.map((act) => {
    if (act.args) {
      stripped = true;
      return { ...act, args: '' };
    }
    return act;
  });

  return { tasks: cleanTasks, preActions: cleanPreActions, stripped };
}

/**
 * Pre-run guard invoked before starting any task batch (manual run, rerun, scheduler, tray, hotkey, WebUI).
 * Returns the first blocking locked secret or `null` if the batch is safe to execute.
 */
export function findLockedRunBlocker(
  instance: Pick<Instance, 'id'>,
  tasksToRun: readonly SelectedTask[],
  preActionsToRun: readonly ActionConfig[],
  lockedSecrets: readonly LockedSecretEntry[] | undefined,
  projectInterface: ProjectInterface | null | undefined,
): LockedRunBlocker | null {
  for (const action of preActionsToRun) {
    if (
      action.enabled !== false &&
      (isPreActionLocked(lockedSecrets, instance.id, action.id) ||
        isDesktopSealedSecretValue(action.args))
    ) {
      return {
        kind: 'preAction',
        label: action.program || action.id,
      };
    }
  }

  for (const task of tasksToRun) {
    if (isSpecialTaskLocked(lockedSecrets, instance.id, task.id)) {
      return {
        kind: 'specialTask',
        label: task.customName || task.taskName,
      };
    }
    if (lockedSecrets) {
      const lockedTaskPwd = lockedSecrets.find(
        (entry) =>
          entry.scope.kind === 'passwordOption' &&
          entry.scope.container === 'instances' &&
          entry.scope.instanceId === instance.id &&
          entry.scope.taskId === task.id,
      );
      if (lockedTaskPwd && lockedTaskPwd.scope.kind === 'passwordOption') {
        return {
          kind: 'passwordOption',
          label: `${task.customName || task.taskName} (${lockedTaskPwd.scope.optionKey})`,
        };
      }
    }
    if (task.optionValues) {
      for (const [optKey, optVal] of Object.entries(task.optionValues)) {
        if (isPasswordOptionLocked(lockedSecrets, instance.id, task.id, optKey)) {
          return {
            kind: 'passwordOption',
            label: `${task.customName || task.taskName} (${optKey})`,
          };
        }
        if (optVal.type !== 'input') continue;
        if (
          (optKey === '__MXU_WEBHOOK_OPTION__' && isDesktopSealedSecretValue(optVal.values?.url)) ||
          (optKey === '__MXU_LAUNCH_OPTION__' && isDesktopSealedSecretValue(optVal.values?.args))
        ) {
          return {
            kind: 'specialTask',
            label: task.customName || task.taskName,
          };
        }
        if (optVal.encryptedValues) {
          for (const val of Object.values(optVal.encryptedValues)) {
            if (isDesktopSealedSecretValue(val)) {
              return {
                kind: 'passwordOption',
                label: `${task.customName || task.taskName} (${optKey})`,
              };
            }
          }
        }
      }
    }
  }

  const globalOptions = projectInterface?.global_option ?? [];
  for (const optKey of globalOptions) {
    if (isGlobalPasswordOptionLocked(lockedSecrets, optKey)) {
      return {
        kind: 'globalPasswordOption',
        label: optKey,
      };
    }
  }
  if (lockedSecrets) {
    for (const entry of lockedSecrets) {
      if (entry.scope.kind === 'globalPasswordOption') {
        return {
          kind: 'globalPasswordOption',
          label: entry.scope.optionKey,
        };
      }
    }
  }

  return null;
}
