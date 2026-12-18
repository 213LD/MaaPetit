import { migrateSpotFlow } from '@/utils/spotFishingMigration';
import { beginDelivery, finishDelivery } from '@/utils/notificationDeliveryHistory';
import i18n, { getInterfaceLangKey, setLanguage as setI18nLanguage } from '@/i18n';
import { toast } from 'sonner';
import {
  refreshConfiguration,
  resetLockedConfigSecrets as resetLockedConfigSecretsApi,
  saveConfig,
} from '@/services/configService';
import {
  isPreActionLocked,
  isInstanceLocked,
  isRecentlyClosedLocked,
  LEGACY_PREACTION_INDEX_PREFIX,
  LEGACY_PREACTION_KEY,
  makeLegacyChannelId,
  parseLegacyChannelIndex,
  remapLegacyChannelIds,
  stripLockedSecretsFromInstance,
  stripLockedSecretsFromPreAction,
  stripLockedSecretsFromTask,
  type ConfigContainer,
  type LockedSecretEntry,
} from '@/utils/lockedSecrets';
import {
  deleteCredential,
  getCredentialStatus,
  setCredential,
  type CredentialStatus,
} from '@/services/credentialService';
import { maaService } from '@/services/maaService';
import { isTaskAvailable } from '@/utils/developerTasks';
import { isTelemetryBlockedByBuild, setTelemetryEnabled } from '@/services/telemetryService';
import {
  type AccentColor,
  applyTheme,
  clearCustomAccents,
  type CustomAccent,
  registerCustomAccent,
  resolveThemeMode,
  unregisterCustomAccent,
} from '@/themes';
import type {
  FishingOverlayPosition,
  FishingOverlaySettings,
  HdrCaptureMode,
  LegacyActionConfig,
  MirrorChyanSettings,
  MxuConfig,
  RecentlyClosedInstance,
  SavedInstance,
  SavedTask,
  WindowPinSettings,
} from '@/types/config';
import {
  clampAddTaskPanelHeight,
  DEFAULT_MAX_LOGS_PER_INSTANCE,
  DEFAULT_PIN_CLICK_THROUGH_OPACITY,
  defaultAddTaskPanelHeight,
  defaultAggregatorSource,
  defaultDebugOverlaySettings,
  defaultExternalNotificationSettings,
  defaultFishingOverlaySettings,
  defaultWindowPinSettings,
  defaultMirrorChyanSettings,
  normalizeAutoUpdateInterval,
  normalizeDebugOverlaySettings,
  defaultWindowSize,
  normalizeAddTaskPanelHeight,
  normalizeAggregatorSource,
} from '@/types/config';
import type {
  ActionConfig,
  Instance,
  OptionDefinition,
  OptionValue,
  ProjectInterface,
  SchedulePolicy,
  SelectedTask,
} from '@/types/interface';
import type { ConnectionStatus, TaskStatus } from '@/types/maa';
import { getMxuSpecialTask, isMxuSpecialTask, MXU_SPECIAL_TASKS } from '@/types/specialTasks';
import {
  getPretaskItems,
  buildPretaskDef,
  pretaskName,
  isPretaskName,
  getPretaskItem,
  resolveCompatTaskDef,
} from '@/types/pretasks';
import {
  loadExternalNotificationSettings,
  serializeExternalNotificationSettings,
} from '@/utils/notificationConfig';
import {
  decryptPasswordOptionValues,
  preparePasswordOptionValues,
} from '@/utils/passwordOptionValues';
import { loggers } from '@/utils/logger';
import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { normalizeExplorationSettings } from '@/types/exploration';
import { subscribeWithSelector } from 'zustand/middleware';
import { shallow } from 'zustand/shallow';

import { clearLogsOnBackend, logToStdout, pushLogToBackend } from '@/utils/logStdout';
import {
  cacheBackendAppearance,
  cacheBackendLayout,
  getBackendAppearance,
  getBackendLayout,
  loadWebUIAppearance,
  loadWebUILayout,
  patchWebUIAppearance,
  patchWebUILayout,
} from '@/services/appearanceStorage';
import { isTauri } from '@/utils/paths';
import { saveLastPage } from '@/utils/pageMemory';
import {
  convertPresetOptionValue,
  generateId,
  getCurrentControllerAndResource,
  initializeAllOptionValues,
  initializeNestedOptionsForChange,
  isBackgroundModeEnabled,
  isControllerAllowed,
  isResourceAllowed,
  isTaskBackgroundAllowed,
  isTaskCompatible,
  mapInstance,
  mapInstanceTasks,
  mapTask,
  moveItem,
  sanitizeOptionValues,
} from './helpers';
import { persistRuntimeLogs } from '@/utils/runtimeLogPersistence';
import {
  DEFAULT_LOG_RETENTION_DAYS,
  VALID_LOG_RETENTION_DAYS,
  resolveLogRetentionPolicy,
} from '@/utils/storagePolicy';

function normalizeHdrCaptureMode(raw: unknown): HdrCaptureMode {
  return raw === 'force' || raw === 'off' ? raw : 'auto';
}

const VALID_OVERLAY_POSITIONS: readonly FishingOverlayPosition[] = [
  'top-right',
  'top-left',
  'bottom-right',
  'bottom-left',
  'top-center',
  'bottom-center',
  'custom',
];

const VALID_ISLAND_THEMES = ['dark', 'light', 'aurora', 'system'] as const;
const VALID_ISLAND_COLLAPSE_MODES = ['auto-dot', 'hover-only', 'never'] as const;

export function normalizeFishingOverlaySettings(
  raw?: Partial<FishingOverlaySettings> | null,
): FishingOverlaySettings {
  if (!raw || typeof raw !== 'object') {
    return { ...defaultFishingOverlaySettings };
  }
  const hasLegacyConfig = Object.keys(raw).length > 0;
  // 方案 A：新用户（无历史配置）默认体验灵动岛 + 顶部居中；存量老用户配置（缺 uiMode）默认保留原版经典样式，零破坏迁移。
  const uiMode: FishingOverlaySettings['uiMode'] =
    raw.uiMode === 'classic' || raw.uiMode === 'dynamic-island'
      ? raw.uiMode
      : hasLegacyConfig
        ? 'classic'
        : defaultFishingOverlaySettings.uiMode;
  const defaultPosition: FishingOverlayPosition =
    uiMode === 'classic' ? 'top-right' : defaultFishingOverlaySettings.position;
  const position = VALID_OVERLAY_POSITIONS.includes(raw.position as FishingOverlayPosition)
    ? (raw.position as FishingOverlayPosition)
    : defaultPosition;
  const showMode = raw.showMode === 'always' ? 'always' : 'fishing';
  const placementMode: FishingOverlaySettings['placementMode'] =
    raw.placementMode === 'desktop' ? 'desktop' : 'game';
  const rawOpacity = Number(raw.opacity);
  const opacity = Number.isFinite(rawOpacity)
    ? Math.max(45, Math.min(95, Math.round(rawOpacity)))
    : defaultFishingOverlaySettings.opacity;
  const customX =
    typeof raw.customX === 'number' && Number.isFinite(raw.customX) ? Math.round(raw.customX) : undefined;
  const customY =
    typeof raw.customY === 'number' && Number.isFinite(raw.customY) ? Math.round(raw.customY) : undefined;
  const desktopCustomX =
    typeof raw.desktopCustomX === 'number' && Number.isFinite(raw.desktopCustomX)
      ? Math.round(raw.desktopCustomX)
      : undefined;
  const desktopCustomY =
    typeof raw.desktopCustomY === 'number' && Number.isFinite(raw.desktopCustomY)
      ? Math.round(raw.desktopCustomY)
      : undefined;
  const islandTheme = (VALID_ISLAND_THEMES as readonly string[]).includes(raw.islandTheme ?? '')
    ? (raw.islandTheme as FishingOverlaySettings['islandTheme'])
    : defaultFishingOverlaySettings.islandTheme;
  const islandCollapseMode = (VALID_ISLAND_COLLAPSE_MODES as readonly string[]).includes(
    raw.islandCollapseMode ?? '',
  )
    ? (raw.islandCollapseMode as FishingOverlaySettings['islandCollapseMode'])
    : defaultFishingOverlaySettings.islandCollapseMode;
  const rawAutoCollapse = Number(raw.islandAutoCollapseSec);
  const islandAutoCollapseSec = Number.isFinite(rawAutoCollapse)
    ? Math.max(5, Math.min(120, Math.round(rawAutoCollapse)))
    : defaultFishingOverlaySettings.islandAutoCollapseSec;

  return {
    enabled: Boolean(raw.enabled),
    showMode,
    placementMode,
    position,
    ...(customX !== undefined ? { customX } : {}),
    ...(customY !== undefined ? { customY } : {}),
    ...(desktopCustomX !== undefined ? { desktopCustomX } : {}),
    ...(desktopCustomY !== undefined ? { desktopCustomY } : {}),
    collapsed: Boolean(raw.collapsed),
    clickThroughLocked: Boolean(raw.clickThroughLocked),
    antiCapture: raw.antiCapture !== false,
    opacity,
    uiMode,
    islandTheme,
    islandCollapseMode,
    islandAutoCollapseSec,
    islandAutoExpandOnFishing: raw.islandAutoExpandOnFishing === true,
    islandRareCatchToast: raw.islandRareCatchToast !== false,
  };
}

export function normalizeWindowPinSettings(raw?: Partial<WindowPinSettings> | null): WindowPinSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...defaultWindowPinSettings };
  }
  const rawOpacity = Number(raw.opacity);
  const opacity = Number.isFinite(rawOpacity)
    ? Math.max(40, Math.min(100, Math.round(rawOpacity)))
    : defaultWindowPinSettings.opacity;

  return {
    enabled: Boolean(raw.enabled),
    opacity,
    clickThrough:
      raw.clickThrough === undefined
        ? defaultWindowPinSettings.clickThrough
        : Boolean(raw.clickThrough),
    opacityCustomized: Boolean(raw.opacityCustomized),
  };
}

function clampHdrBrightness(raw: unknown): number {
  const num = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : 100;
  return Math.max(50, Math.min(150, num));
}

async function syncHdrCaptureSettings(mode: HdrCaptureMode, brightness: number): Promise<void> {
  if (!isTauri()) return;
  await invoke('set_hdr_capture_settings', { mode, brightness: clampHdrBrightness(brightness) });
}
import { cacheTaskEnabledForController } from '@/utils/taskControllerCache';
// 从独立模块导入类型和辅助函数
import type { AppState, LogEntry, TaskRunStatus } from './types';

/**
 * 解析带回退的 interface 国际化文本。
 */
function lookupInterfaceI18n(
  text: string | undefined,
  lang: string,
  allTranslations: Record<string, Record<string, string>>,
): string {
  if (!text) return '';
  if (!text.startsWith('$')) return text;

  const key = text.slice(1);
  const exact = allTranslations[lang]?.[key];
  if (exact) return exact;

  const fallbackOrder = lang.startsWith('zh') ? ['zh_cn', 'en_us'] : ['en_us', 'zh_cn'];
  for (const fb of fallbackOrder) {
    const val = allTranslations[fb]?.[key];
    if (val) return val;
  }
  return key;
}

/**
 * 若实例标签名与某个预设在任意已加载语言中的名称一致，则同步更新为当前语言名称（不影响用户自定义改名）。
 */
function syncPresetInstanceNames(
  instances: Instance[],
  pi: ProjectInterface | null,
  allTranslations: Record<string, Record<string, string>>,
  langKey: string,
): Instance[] {
  const presets = pi?.preset;
  if (!presets || presets.length === 0 || instances.length === 0) return instances;

  const langKeys = Object.keys(allTranslations);
  if (langKeys.length === 0) return instances;

  const presetMatchers = presets.map((preset) => {
    const known = new Set<string>([preset.name]);
    if (preset.label) {
      if (!preset.label.startsWith('$')) {
        known.add(preset.label);
      } else {
        for (const k of langKeys) {
          const resolved = lookupInterfaceI18n(preset.label, k, allTranslations);
          if (resolved) known.add(resolved);
        }
      }
    }
    const targetName = lookupInterfaceI18n(preset.label, langKey, allTranslations) || preset.name;
    return { known, targetName };
  });

  let changed = false;
  const next = instances.map((inst) => {
    const matched = presetMatchers.find((m) => m.known.has(inst.name));
    if (matched && matched.targetName && matched.targetName !== inst.name) {
      changed = true;
      return { ...inst, name: matched.targetName };
    }
    return inst;
  });
  return changed ? next : instances;
}

/** 低于该速度（字节/秒）视为慢速下载 */
const SLOW_DOWNLOAD_SPEED_BPS = 1024 * 1024;

/** 将“最小化到托盘”设置同步到 Tauri 后端；非 Tauri 环境（WebUI）无托盘，直接跳过 */
async function syncMinimizeToTray(enabled: boolean): Promise<void> {
  if (!isTauri()) return;
  await invoke('set_minimize_to_tray', { enabled });
}

/** 慢速需要持续这么久才认定为「确实慢」，避免下载刚开始时误报 */
export const SLOW_DOWNLOAD_DURATION_MS = 5000;

/**
 * 规范化定时策略：仅保留 times（分钟精度）字段，丢弃旧版整点 hours 字段。
 * 不做新旧数据迁移——旧配置中基于 hours 的时间点不会被转换为 times，加载后时间点为空，需用户重新配置。
 */
function normalizeSchedulePolicies(inst: {
  schedulePolicies?: SchedulePolicy[];
}): SchedulePolicy[] | undefined {
  if (!inst.schedulePolicies) return undefined;
  return inst.schedulePolicies.map((policy) => ({
    id: policy.id,
    name: policy.name,
    enabled: policy.enabled,
    weekdays: policy.weekdays,
    times: Array.isArray(policy.times) ? policy.times : [],
  }));
}

/** 向后兼容：将旧版单个 preAction 迁移为 preActions 数组 */
function migratePreActions(
  inst: {
    id?: string;
    preActions?: ActionConfig[];
    preAction?: LegacyActionConfig;
  },
  container: ConfigContainer = 'instances',
  lockedSecrets: readonly LockedSecretEntry[] = [],
): ActionConfig[] | undefined {
  const instId = inst.id ?? '';
  if (inst.preActions && inst.preActions.length > 0) {
    return inst.preActions.map((a, idx) => {
      if (a.id) return a;
      const syntheticKey = `${LEGACY_PREACTION_INDEX_PREFIX}${idx}__`;
      const preserveKey =
        instId && isPreActionLocked(lockedSecrets, instId, syntheticKey, container);
      return { ...a, id: preserveKey ? syntheticKey : generateId() };
    });
  }
  if (inst.preAction) {
    const preserveKey =
      instId && isPreActionLocked(lockedSecrets, instId, LEGACY_PREACTION_KEY, container);
    return [{ ...inst.preAction, id: preserveKey ? LEGACY_PREACTION_KEY : generateId() }];
  }
  return undefined;
}

/** Fishing options moved from the removed task to global options; an earlier choice carries over. */
function legacyFishingOptions(instances: { tasks: { taskName: string; optionValues?: Record<string, OptionValue> }[] }[]) {
  const values = instances.flatMap((instance) => instance.tasks).find((task) => task.taskName === 'fishing')?.optionValues ?? {};
  return Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith('Fishing')));
}

function cleanOptionValues(
  optionValues: Record<string, OptionValue>,
  pi: ProjectInterface | null,
): Record<string, OptionValue> {
  if (!pi?.option) return {};
  return sanitizeOptionValues(optionValues, pi.option, (message) => loggers.config.warn(message));
}

function restoreOptionValuesFromConfig(
  optionValues: Record<string, OptionValue>,
  pi: ProjectInterface | null,
  projectName?: string,
): Record<string, OptionValue> {
  const cleaned = cleanOptionValues(optionValues, pi);
  if (!pi?.option) return cleaned;
  return decryptPasswordOptionValues(cleaned, pi.option, projectName);
}

function persistOptionValues(
  optionValues: Record<string, OptionValue>,
  pi: ProjectInterface | null,
): Record<string, OptionValue> {
  if (!pi?.option) return optionValues;
  return preparePasswordOptionValues(optionValues, pi.option);
}

function updateSelectedName(
  selectedNames: Record<string, string>,
  instanceId: string,
  name: string | undefined,
): Record<string, string> {
  const updatedNames = { ...selectedNames };
  if (name === undefined) {
    delete updatedNames[instanceId];
  } else {
    updatedNames[instanceId] = name;
  }
  return updatedNames;
}

function isTaskControllerCompatible(
  taskDef: { controller?: string[] } | undefined,
  controllerName: string | undefined,
): boolean {
  return isControllerAllowed(taskDef, controllerName, 'allow');
}

function resolveTaskEnabledForController(
  task: SelectedTask,
  taskDef: { controller?: string[] } | undefined,
  previousControllerName: string | undefined,
  controllerName: string,
  enabledByController: Record<string, boolean>,
): boolean {
  if (!isTaskControllerCompatible(taskDef, controllerName)) return false;

  if (Object.prototype.hasOwnProperty.call(enabledByController, controllerName)) {
    return enabledByController[controllerName];
  }

  // 首次进入新控制器时继承当前值，但不能继承由“不支持该任务”产生的 false。
  if (isTaskControllerCompatible(taskDef, previousControllerName)) {
    return task.enabled;
  }

  const cachedEntries = Object.entries(enabledByController);
  for (let index = cachedEntries.length - 1; index >= 0; index -= 1) {
    const [cachedControllerName, enabled] = cachedEntries[index];
    if (isTaskControllerCompatible(taskDef, cachedControllerName)) return enabled;
  }

  return task.enabled;
}

function forwardLogToStdout(message: string) {
  const plain = message.replace(/<[^>]*>/g, '').trim();
  if (!plain) return;
  logToStdout(plain);
}

// 重新导出类型供外部使用
export type {
  DownloadProgress,
  DownloadStatus,
  ImportConfigOptions,
  InstallStatus,
  JustUpdatedInfo,
  Language,
  LogEntry,
  LogType,
  PageView,
  ScheduleExecutionInfo,
  TaskRunStatus,
  Theme,
  UpdateInfo,
} from './types';

// 最近关闭列表最大条目数
const MAX_RECENTLY_CLOSED = 30;

/** 已移除的内置强调色，读取旧配置时回到默认主题。 */
const RETIRED_ACCENTS = new Set<string>([
  'emerald', 'lava', 'titanium', 'celadon', 'danxia', 'deepsea', 'cambrian', 'pearl',
  'rosegold', 'gold', 'celeste', 'meadow', 'starsea', 'dream', 'slate',
  'clover', 'lagoon', 'pebble',
]);

/** 把 Rust 凭据状态转换成可持久化的非敏感元数据。 */
function mirrorChyanMetadata(status: CredentialStatus): Partial<MirrorChyanSettings> {
  return {
    cdkConfigured: status.cdkConfigured,
    cdkLast4: status.cdkLast4,
    githubPatConfigured: status.githubPatConfigured,
    githubPatLast4: status.githubPatLast4,
    credentialStorage: status.storage === 'os' ? 'os' : undefined,
    credentialVersion: status.credentialVersion,
  };
}

/** 旧配置中的凭据字段。迁移失败时必须原样保留，供下次启动重试。 */
const LEGACY_CREDENTIAL_KEYS = ['cdk', 'cdkEncrypted', 'githubPat', 'githubPatEncrypted'] as const;
let legacyCredentialFields: Record<string, unknown> = {};

/** 生成配置时只允许这些字段落盘，彻底杜绝旧明/密文字段被重新写回。 */
function persistableMirrorChyanSettings(settings: MirrorChyanSettings): MirrorChyanSettings {
  const persisted: Record<string, unknown> = {
    channel: settings.channel,
    autoUpdate: settings.autoUpdate !== false,
    autoCheckIntervalMinutes: normalizeAutoUpdateInterval(settings.autoCheckIntervalMinutes),
    cdkConfigured: settings.cdkConfigured,
    cdkLast4: settings.cdkLast4,
    githubPatConfigured: settings.githubPatConfigured,
    githubPatLast4: settings.githubPatLast4,
    credentialStorage: settings.credentialStorage,
    credentialVersion: settings.credentialVersion,
    customMirrors: settings.customMirrors,
    customMirrorsOnly: settings.customMirrorsOnly,
  };
  // 迁移失败（例如系统凭据库不可用）时，旧字段必须保留在配置里，
  // 否则一次自动保存就会把用户尚未迁移的凭据抹掉。
  for (const key of LEGACY_CREDENTIAL_KEYS) {
    if (key in legacyCredentialFields) {
      persisted[key] = legacyCredentialFields[key];
    }
  }
  return persisted as unknown as MirrorChyanSettings;
}

/** 标记当前是否正在应用 importConfig，防止配置导入反向触发自动保存造成多端乒乓死循环 */
let _isImportingConfig = false;
/** 上一次已加载或已成功持久化的 MxuConfig 序列化快照，用于拦截无持久化变更的无效保存 */
let _lastPersistedConfigJson: string | null = null;
/** 防抖保存定时器句柄（仅在有待触发定时器时非空） */
let saveTimeout: ReturnType<typeof setTimeout> | null = null;
/** 当前在途的串行配置落盘 Promise，供并发保存合并与重启/凭据修改等待 */
let _activeConfigSave: Promise<boolean> | null = null;
/** 是否有立即刷盘请求等待在途保存结束后接续落盘最新快照 */
let _queuedImmediateFlush = false;
/** 持久化基线世代号：重置或重新导入配置时递增，避免旧异步保存回写基线 */
let _configPersistenceGeneration = 0;

export const useAppStore = create<AppState>()(
  subscribeWithSelector((set, get) => ({
    // 启动流程完成前禁止落盘，避免空状态覆盖已有配置
    configPersistenceReady: false,
    setConfigPersistenceReady: (ready) => set({ configPersistenceReady: ready }),

    lockedSecrets: [],
    secretStoreError: null,
    setLockedSecretStatus: (status) =>
      set({
        lockedSecrets: status.lockedSecrets,
        secretStoreError: status.storeError ?? null,
      }),
    applyLegacyChannelIdRemap: (remap) => {
      const prevImporting = _isImportingConfig;
      _isImportingConfig = true;
      try {
        set((state) => {
          if (remap.size === 0) return state;
          const configs = state.externalNotification.configs;
          const next = remapLegacyChannelIds(configs, remap);
          if (next.every((config, index) => config === configs[index])) return state;
          return { externalNotification: { ...state.externalNotification, configs: next } };
        });
      } finally {
        _isImportingConfig = prevImporting;
      }
    },
    resetLockedConfigSecrets: async () => {
      await flushPendingConfigBeforeCredentialChange();
      try {
        const currentState = get();
        const opened = await resetLockedConfigSecretsApi(
          currentState.dataPath,
          currentState.projectInterface?.name,
        );
        set({
          lockedSecrets: opened.lockedSecrets,
          secretStoreError: opened.storeError ?? null,
        });
        get().importConfig(opened.config, { preserveLocalState: true });
        return true;
      } catch (err) {
        loggers.config.error('重置已锁定加密配置失败:', err);
        let detail = '';
        if (err instanceof Error) {
          detail = err.message;
        } else if (typeof err === 'string') {
          detail = err;
        }
        toast.error(detail.trim() || i18n.t('config.resetLockedSecretsFailed'));
        return false;
      }
    },

    // 主题和语言
    theme: 'light',
    accentColor: 'quece',
    language: 'system',
    backgroundImage: undefined,
    backgroundOpacity: 50,
    confirmBeforeDelete: false,
    interfaceMotionEnabled: true,
    aggregatorSource: defaultAggregatorSource,
    maxLogsPerInstance: DEFAULT_MAX_LOGS_PER_INSTANCE,
    autoClearLogsOnLaunch: true,
    logRetentionDays: DEFAULT_LOG_RETENTION_DAYS,
    logRetentionConfigured: false,
    lastLogCleanupAt: 0,
    lastCacheCleanupAt: 0,
    helpImproveSoftware: true,
    helpImproveUsageTelemetry: true,
    helpImproveCoastalSamples: true,
    customAccents: [],
    setTheme: (theme) => {
      set({ theme });
      const mode = resolveThemeMode(theme);
      applyTheme(mode, get().accentColor);
      if (!isTauri()) patchWebUIAppearance({ theme });
    },
    setAccentColor: (accent) => {
      set({ accentColor: accent });
      const { theme } = get();
      const mode = resolveThemeMode(theme);
      applyTheme(mode, accent);
      if (!isTauri()) patchWebUIAppearance({ accentColor: accent });
    },
    setLanguage: (lang) => {
      setI18nLanguage(lang);
      const langKey = getInterfaceLangKey(lang);
      set((state) => ({
        language: lang,
        instances: syncPresetInstanceNames(
          state.instances,
          state.projectInterface,
          state.interfaceTranslations,
          langKey,
        ),
      }));
      if (!isTauri()) patchWebUIAppearance({ language: lang });
    },
    setBackgroundImage: (path) => {
      set({ backgroundImage: path });
      if (!isTauri()) patchWebUIAppearance({ backgroundImage: path });
    },
    setBackgroundOpacity: (opacity) => {
      const clamped = Math.max(0, Math.min(100, opacity));
      set({ backgroundOpacity: clamped });
      if (!isTauri()) patchWebUIAppearance({ backgroundOpacity: clamped });
    },
    setConfirmBeforeDelete: (enabled) => set({ confirmBeforeDelete: enabled }),
    setInterfaceMotionEnabled: (enabled) => set({ interfaceMotionEnabled: enabled }),
    setAggregatorSource: (source) => set({ aggregatorSource: normalizeAggregatorSource(source) }),
    setMaxLogsPerInstance: (value) => {
      set({
        maxLogsPerInstance: Math.max(100, Math.min(10000, Math.floor(value))),
      });
      const state = get();
      persistRuntimeLogs(state.instanceLogs, state.maxLogsPerInstance);
    },
    setAutoClearLogsOnLaunch: (enabled) => {
      set({ autoClearLogsOnLaunch: enabled });
    },
    setLogRetentionDays: (days) => {
      if ((VALID_LOG_RETENTION_DAYS as readonly number[]).includes(days)) {
        set({ logRetentionDays: days, logRetentionConfigured: true, lastLogCleanupAt: 0 });
      }
    },
    setLastLogCleanupAt: (timestamp) => set({ lastLogCleanupAt: timestamp }),
    setLastCacheCleanupAt: (timestamp) => set({ lastCacheCleanupAt: timestamp }),
    setHelpImproveSoftware: (enabled) => {
      // 调试 / 开发版本强制关闭，忽略开启请求
      const blocked = isTelemetryBlockedByBuild(get().projectInterface);
      const next = blocked ? false : enabled;
      set({ helpImproveSoftware: next });
      setTelemetryEnabled(next, false);
    },
    setHelpImproveUsageTelemetry: (enabled) => {
      const blocked = isTelemetryBlockedByBuild(get().projectInterface);
      set({ helpImproveUsageTelemetry: blocked ? false : enabled });
    },
    setHelpImproveCoastalSamples: (enabled) => {
      const blocked = isTelemetryBlockedByBuild(get().projectInterface);
      set({ helpImproveCoastalSamples: blocked ? false : enabled });
    },
    setAllHelpImprove: (enabled) => {
      const blocked = isTelemetryBlockedByBuild(get().projectInterface);
      const next = blocked ? false : enabled;
      set({
        helpImproveSoftware: next,
        helpImproveUsageTelemetry: next,
        helpImproveCoastalSamples: next,
      });
      setTelemetryEnabled(next, false);
    },
    addCustomAccent: (accent) => {
      set((state) => ({
        customAccents: [...state.customAccents, accent],
      }));
      registerCustomAccent(accent);
      const { theme, accentColor } = get();
      if (accentColor === accent.name) {
        const mode = resolveThemeMode(theme);
        applyTheme(mode, accent.name);
      }
      if (!isTauri()) patchWebUIAppearance({ customAccents: get().customAccents });
    },
    updateCustomAccent: (id, accent) => {
      const oldAccent = get().customAccents.find((a) => a.id === id);
      set((state) => ({
        customAccents: state.customAccents.map((a) => (a.id === id ? accent : a)),
      }));
      if (oldAccent) {
        unregisterCustomAccent(oldAccent.name);
      }
      registerCustomAccent(accent);
      const { theme, accentColor } = get();
      if (accentColor === accent.name) {
        const mode = resolveThemeMode(theme);
        applyTheme(mode, accent.name);
      }
      if (!isTauri()) patchWebUIAppearance({ customAccents: get().customAccents });
    },
    removeCustomAccent: (id) => {
      const accent = get().customAccents.find((a) => a.id === id);
      if (accent) {
        unregisterCustomAccent(accent.name);
        set((state) => ({
          customAccents: state.customAccents.filter((a) => a.id !== id),
        }));
        const { theme, accentColor } = get();
        if (accentColor === accent.name) {
          const defaultAccent: AccentColor = 'quece';
          set({ accentColor: defaultAccent });
          const mode = resolveThemeMode(theme);
          applyTheme(mode, defaultAccent);
          if (!isTauri()) patchWebUIAppearance({ accentColor: defaultAccent });
        }
        if (!isTauri()) patchWebUIAppearance({ customAccents: get().customAccents });
      }
    },
    reorderCustomAccents: (oldIndex, newIndex) => {
      set((state) => ({ customAccents: moveItem(state.customAccents, oldIndex, newIndex) }));
      if (!isTauri()) patchWebUIAppearance({ customAccents: get().customAccents });
    },

    // 快捷键设置（默认：F10 开始任务，F11 结束任务，F9 开关自动对话）
    hotkeys: {
      startTasks: 'F10',
      stopTasks: 'F11',
      toggleDialogue: 'F9',
    },
    setHotkeys: (hotkeys) => set({ hotkeys }),

    // 独立透明悬浮小地图配置
    minimapSettings: {
      enabled: false,
      autoShow: true,
      width: 300,
      height: 300,
      opacity: 0.88,
      viewMode: 'follow',
      zoom: 1.5,
      editHotkey: 'Alt+Shift+M',
      windowMode: 'overlay',
      allowCapture: false,
    },
    updateMinimapSettings: (patch) =>
      set((state) => ({ minimapSettings: { ...state.minimapSettings, ...patch } })),

    // 全局快捷键注册失败信息（不落盘，仅本次运行）
    globalHotkeyError: null,
    setGlobalHotkeyError: (err) => set({ globalHotkeyError: err }),

    // 当前页面（浏览器端刷新后会等 interface 加载完成再恢复 sessionStorage 中的页面）
    currentPage: 'main',
    setCurrentPage: (page) => set({ currentPage: page }),

    settingsTargetSection: null,
    setSettingsTargetSection: (section) => set({ settingsTargetSection: section }),

    // 调试选项（不落盘，每次启动默认关闭）
    saveDraw: false,
    setSaveDraw: async (enabled) => {
      set({ saveDraw: enabled });
      // 调用 MaaFramework API 设置全局选项
      try {
        await maaService.setSaveDraw(enabled);
      } catch (err) {
        loggers.app.error('设置保存调试图像失败:', err);
      }
    },

    // Interface 数据
    projectInterface: null,
    interfaceTranslations: {},
    basePath: '.',
    dataPath: '.',
    setProjectInterface: (pi) => set({ projectInterface: pi }),
    setInterfaceTranslations: (lang, translations) =>
      set((state) => {
        const nextTranslations = {
          ...state.interfaceTranslations,
          [lang]: translations,
        };
        const langKey = getInterfaceLangKey(state.language);
        return {
          interfaceTranslations: nextTranslations,
          instances: syncPresetInstanceNames(
            state.instances,
            state.projectInterface,
            nextTranslations,
            langKey,
          ),
        };
      }),
    setBasePath: (path) => set({ basePath: path }),
    setDataPath: (path) => set({ dataPath: path }),

    // 多开实例
    instances: [],
    activeInstanceId: null,
    nextInstanceNumber: 1,

    createInstance: (name, exactName, options) => {
      const id = generateId();
      const instanceNumber = get().nextInstanceNumber;
      const pi = get().projectInterface;

      // 新建空白实例时保持 0 任务；否则按 default_check 预填默认任务
      const defaultTasks: SelectedTask[] = [];
      if (pi && !options?.blank) {
        // 获取默认控制器名称，用于检查任务兼容性
        const defaultControllerName = pi.controller[0]?.name;

        const definitions = [...getPretaskItems(pi).filter((item) => item.default_check).map(buildPretaskDef), ...pi.task];
        definitions.forEach((task) => {
          if (!isPretaskName(task.name) && !task.default_check) return;

          // 检查任务是否支持默认控制器（无默认控制器时视为不支持）
          const isControllerCompatible = isControllerAllowed(task, defaultControllerName, 'deny');

          const optionValues =
            task.option && pi.option ? initializeAllOptionValues(task.option, pi.option) : {};
          defaultTasks.push({
            id: generateId(),
            taskName: task.name,
            enabled: isControllerCompatible, // 不兼容默认控制器的任务不勾选
            optionValues,
            expanded: true, // 新建配置时自动展开所有任务
          });
        });
      }

      // 默认控制器和资源名称
      const defaultControllerNameValue = pi?.controller[0]?.name;
      const defaultResourceNameValue = pi?.resource[0]?.name;

      const newInstance: Instance = {
        id,
        name:
          exactName && name
            ? name
            : name
              ? `${name} ${instanceNumber}`
              : `Config ${instanceNumber}`,
        controllerName: defaultControllerNameValue,
        resourceName: defaultResourceNameValue,
        selectedTasks: defaultTasks,
        isRunning: false,
      };

      // 收集所有新建任务的 ID 用于入场动画
      const newTaskIds = defaultTasks.map((t) => t.id);

      set((state) => {
        // 持久化默认控制器和资源选择，避免其他组件 fallback 到 controller[0] 导致判断错误
        const newSelectedController = { ...state.selectedController };
        const newSelectedResource = { ...state.selectedResource };
        if (defaultControllerNameValue) {
          newSelectedController[id] = defaultControllerNameValue;
        }
        if (defaultResourceNameValue) {
          newSelectedResource[id] = defaultResourceNameValue;
        }

        const hasPresets = (get().projectInterface?.preset?.length ?? 0) > 0;
        return {
          instances: [...state.instances, newInstance],
          activeInstanceId: id,
          nextInstanceNumber: state.nextInstanceNumber + 1,
          // 有预设时不自动展开添加任务面板，由预设选择器引导用户
          showAddTaskPanel: !hasPresets,
          animatingTaskIds: [...state.animatingTaskIds, ...newTaskIds],
          animatingTabIds: [...state.animatingTabIds, id], // 添加到标签页进入动画列表
          selectedController: newSelectedController,
          selectedResource: newSelectedResource,
        };
      });
      if (!isTauri()) patchWebUILayout({ lastActiveInstanceId: id });

      return id;
    },

    removeInstance: (id) => {
      get().clearControllerRuntimeState(id);

      set((state) => {
        const instanceToClose = state.instances.find((i) => i.id === id);
        const newInstances = state.instances.filter((i) => i.id !== id);
        let newActiveId = state.activeInstanceId;

        if (state.activeInstanceId === id) {
          newActiveId = newInstances.length > 0 ? newInstances[0].id : null;
        }

        // 将关闭的实例添加到最近关闭列表
        let newRecentlyClosed = state.recentlyClosed;
        if (instanceToClose) {
          const closedRecord: RecentlyClosedInstance = {
            id: instanceToClose.id,
            name: instanceToClose.name,
            closedAt: Date.now(),
            controllerId: instanceToClose.controllerId,
            resourceId: instanceToClose.resourceId,
            controllerName: instanceToClose.controllerName,
            resourceName: instanceToClose.resourceName,
            savedDevice: instanceToClose.savedDevice,
            tasks: instanceToClose.selectedTasks.map((t) => ({
              id: t.id,
              taskName: t.taskName,
              customName: t.customName,
              enabled: t.enabled,
              enabledByController: cacheTaskEnabledForController(
                t.enabledByController,
                instanceToClose.controllerName,
                t.enabled,
              ),
              optionValues: t.optionValues,
              expanded: t.expanded,
              collapsedOptions: t.collapsedOptions,
            })),
            schedulePolicies: instanceToClose.schedulePolicies,
            preActions: instanceToClose.preActions,
          };
          // 添加到列表头部，并限制最大条目数
          newRecentlyClosed = [closedRecord, ...state.recentlyClosed].slice(0, MAX_RECENTLY_CLOSED);
        }

        // 如果删除的实例是"启动后自动执行"的目标实例，重置自动执行设置并记录被删名称
        const autoStartUpdate: Partial<AppState> = {};
        if (state.autoStartInstanceId === id) {
          autoStartUpdate.autoStartInstanceId = undefined;
          autoStartUpdate.autoRunOnLaunch = false;
          autoStartUpdate.autoStartRemovedInstanceName = instanceToClose?.name;
        }

        const remappedLockedSecrets = state.lockedSecrets.map((entry) => {
          const scope = entry.scope;
          if (
            (scope.kind === 'specialTask' ||
              scope.kind === 'preAction' ||
              scope.kind === 'passwordOption') &&
            scope.container === 'instances' &&
            scope.instanceId === id
          ) {
            return {
              ...entry,
              scope: { ...scope, container: 'recentlyClosed' as const },
            };
          }
          return entry;
        });

        return {
          instances: newInstances,
          activeInstanceId: newActiveId,
          recentlyClosed: newRecentlyClosed,
          lockedSecrets: remappedLockedSecrets,
          ...autoStartUpdate,
        };
      });
      if (!isTauri()) {
        patchWebUILayout({ lastActiveInstanceId: get().activeInstanceId ?? undefined });
      }
    },

    setActiveInstance: (id) => {
      set({ activeInstanceId: id });
      if (!isTauri()) patchWebUILayout({ lastActiveInstanceId: id ?? undefined });
    },

    updateInstance: (id, updates) =>
      set((state) => ({
        instances: mapInstance(state.instances, id, (i) => ({ ...i, ...updates })),
        ...(Object.prototype.hasOwnProperty.call(updates, 'controllerName') && {
          selectedController: updateSelectedName(
            state.selectedController,
            id,
            updates.controllerName,
          ),
        }),
        ...(Object.prototype.hasOwnProperty.call(updates, 'resourceName') && {
          selectedResource: updateSelectedName(state.selectedResource, id, updates.resourceName),
        }),
      })),

    renameInstance: (id, newName) =>
      set((state) => ({
        instances: mapInstance(state.instances, id, (i) => ({ ...i, name: newName })),
      })),

    reorderInstances: (oldIndex, newIndex) =>
      set((state) => ({ instances: moveItem(state.instances, oldIndex, newIndex) })),

    getActiveInstance: () => {
      const state = get();
      return state.instances.find((i) => i.id === state.activeInstanceId) || null;
    },

    // 任务操作
    addTaskToInstance: (instanceId, task, options) => {
      const pi = get().projectInterface;
      if (!pi) return;

      // 递归初始化所有选项（包括嵌套选项）
      const optionValues =
        task.option && pi.option ? initializeAllOptionValues(task.option, pi.option) : {};

      // 判断新任务是否有选项或描述（用于决定是否展开）
      const hasOptions = !!(task.option && task.option.length > 0);
      const hasDescription = !!task.description;
      const shouldExpand = hasOptions || hasDescription;

      const newTask: SelectedTask = {
        id: generateId(),
        taskName: task.name,
        enabled: true,
        optionValues,
        expanded: shouldExpand, // 有选项或描述的任务自动展开
      };

      set((state) => ({
        // prepend: pretask 等前置任务固定置于列表顶部
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          options?.prepend ? [newTask, ...tasks] : [...tasks, newTask],
        ),
        lastAddedTaskId: newTask.id, // 记录最近添加的任务 ID
        animatingTaskIds: [...state.animatingTaskIds, newTask.id], // 加入动画列表
      }));
    },

    // v2.3.0: 应用预设配置到实例
    applyPreset: (instanceId, presetName) => {
      const pi = get().projectInterface;
      if (!pi?.preset) return;

      const preset = pi.preset.find((p) => p.name === presetName);
      if (!preset) return;

      const newTasks: SelectedTask[] = [];

      for (const presetTask of preset.task) {
        const prerequisite = getPretaskItems(pi).find((item) => item.name === presetTask.name || pretaskName(item) === presetTask.name);
        const taskDef = pi.task.find((t) => t.name === presetTask.name) || (prerequisite ? buildPretaskDef(prerequisite) : undefined);
        if (!taskDef) {
          loggers.task.warn(
            `[applyPreset] Task "${presetTask.name}" referenced in preset "${presetName}" not found in project interface and will be skipped.`,
          );
          continue;
        }

        // 初始化默认选项值
        const optionValues =
          taskDef.option && pi.option ? initializeAllOptionValues(taskDef.option, pi.option) : {};

        // 用预设值覆盖
        if (presetTask.option && pi.option) {
          for (const [optionKey, presetValue] of Object.entries(presetTask.option)) {
            const converted = convertPresetOptionValue(optionKey, presetValue, pi.option);
            if (converted) {
              optionValues[optionKey] = converted;
            }
          }
        }

        newTasks.push({
          id: generateId(),
          taskName: taskDef.name,
          enabled: presetTask.enabled !== false,
          optionValues,
          expanded: true,
        });
      }

      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, () => newTasks),
      }));
    },

    // 通用 MXU 特殊任务添加函数
    addMxuSpecialTask: (
      instanceId: string,
      taskName: string,
      initialValues?: Record<string, string>,
      taskOptions?: {
        enabled?: boolean;
        expanded?: boolean;
        customName?: string;
        switchOverrides?: Record<string, boolean>;
      },
    ) => {
      // 从注册表获取特殊任务定义
      const specialTask = getMxuSpecialTask(taskName);

      if (!specialTask) {
        loggers.task.warn(`未找到特殊任务定义: ${taskName}`);
        return '';
      }

      // 根据任务定义初始化选项值
      const optionValues: Record<string, OptionValue> = {};

      for (const [optionKey, optionDef] of Object.entries(specialTask.optionDefs) as [
        string,
        OptionDefinition,
      ][]) {
        if (optionDef.type === 'input') {
          const values: Record<string, string> = {};
          for (const input of optionDef.inputs || []) {
            values[input.name] = initialValues?.[input.name] ?? input.default ?? '';
          }
          optionValues[optionKey] = { type: 'input', values };
        } else if (optionDef.type === 'switch') {
          const overridden = taskOptions?.switchOverrides?.[optionKey];
          if (overridden !== undefined) {
            optionValues[optionKey] = { type: 'switch', value: overridden };
          } else {
            const defaultCase = optionDef.default_case;
            const isOn = defaultCase === 'Yes' || defaultCase === optionDef.cases[0]?.name;
            optionValues[optionKey] = { type: 'switch', value: isOn };
          }
        } else if (optionDef.type === 'checkbox') {
          const defaultCases = optionDef.default_case || [];
          optionValues[optionKey] = { type: 'checkbox', caseNames: [...defaultCases] };
        } else if (optionDef.type === 'select') {
          const caseName =
            (optionDef.default_case as string | undefined) || optionDef.cases?.[0]?.name || '';
          optionValues[optionKey] = { type: 'select', caseName };
        } else if (optionDef.type === 'hotkey') {
          const values: Record<string, string> = {};
          for (const input of optionDef.hotkeys || []) {
            values[input.name] = initialValues?.[input.name] ?? input.default ?? '';
          }
          optionValues[optionKey] = { type: 'hotkey', values };
        }
      }

      const newTask: SelectedTask = {
        id: generateId(),
        taskName,
        customName: taskOptions?.customName,
        enabled: taskOptions?.enabled ?? true,
        optionValues,
        expanded: taskOptions?.expanded ?? true,
      };

      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) => [...tasks, newTask]),
        lastAddedTaskId: newTask.id,
        animatingTaskIds: [...state.animatingTaskIds, newTask.id],
      }));

      return newTask.id;
    },

    removeTaskFromInstance: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          tasks.filter((t) => t.id !== taskId),
        ),
      })),

    reorderTasks: (instanceId, oldIndex, newIndex) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          moveItem(tasks, oldIndex, newIndex),
        ),
      })),

    toggleTaskEnabled: (instanceId, taskId) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => {
          if (t.runOnce) {
            return { ...t, enabled: false, runOnce: false };
          }
          return { ...t, enabled: !t.enabled, runOnce: false };
        }),
      })),

    setTaskRunOnce: (instanceId, taskId, runOnce) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) =>
          runOnce ? { ...t, enabled: false, runOnce: true } : { ...t, runOnce: false },
        ),
      })),

    clearAllTaskRunOnce: (instanceId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          tasks.map((t) => (t.runOnce ? { ...t, runOnce: false } : t)),
        ),
      })),

    toggleTaskExpanded: (instanceId, taskId) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => ({
          ...t,
          expanded: !t.expanded,
        })),
      })),

    toggleOptionCollapsed: (instanceId, taskId, optionKey) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => ({
          ...t,
          collapsedOptions: {
            ...(t.collapsedOptions ?? {}),
            [optionKey]: !t.collapsedOptions?.[optionKey],
          },
        })),
      })),

    setTaskOptionValue: (instanceId, taskId, optionKey, value) => {
      const pi = get().projectInterface;

      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => {
          const newOptionValues = { ...t.optionValues, [optionKey]: value };
          initializeNestedOptionsForChange(optionKey, value, pi?.option, newOptionValues);

          return { ...t, optionValues: newOptionValues };
        }),
      }));
    },

    globalOptionValues: {},

    setGlobalOptionValue: (optionKey, value) => {
      const pi = get().projectInterface;

      set((state) => {
        const newValues = { ...state.globalOptionValues, [optionKey]: value };
        initializeNestedOptionsForChange(optionKey, value, pi?.option, newValues);

        return { globalOptionValues: newValues };
      });
    },

    selectAllTasks: (instanceId, enabled) =>
      set((state) => {
        const { controllerName, resourceName } = getCurrentControllerAndResource(state, instanceId);
        const backgroundMode = isBackgroundModeEnabled(
          state.globalOptionValues,
          state.projectInterface,
        );

        return {
          instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
            tasks.map((t) => {
              if (!enabled) return { ...t, enabled: false, runOnce: false };
              // 全选时不兼容（含后台模式下不支持）的任务显式禁用
              const taskDef = resolveCompatTaskDef(state.projectInterface, t.taskName);
              if (
                !isTaskAvailable(taskDef, state.devMode) ||
                !isTaskCompatible(taskDef, controllerName, resourceName) ||
                !isTaskBackgroundAllowed(t.taskName, backgroundMode)
              ) {
                return { ...t, enabled: false, runOnce: false };
              }
              return { ...t, enabled: true, runOnce: false };
            }),
          ),
        };
      }),

    collapseAllTasks: (instanceId, expanded) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          tasks.map((t) => ({ ...t, expanded })),
        ),
      })),

    renameTask: (instanceId, taskId, newName) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => ({
          ...t,
          customName: newName || undefined,
        })),
      })),

    // 复制任务
    duplicateTask: (instanceId, taskId) => {
      const state = get();
      const instance = state.instances.find((i) => i.id === instanceId);
      if (!instance) return;

      const taskIndex = instance.selectedTasks.findIndex((t) => t.id === taskId);
      if (taskIndex === -1) return;

      const originalTask = instance.selectedTasks[taskIndex];

      // 计算新任务的显示名称
      const copySuffix = i18n.t('common.copySuffix');
      let newCustomName: string;
      if (originalTask.customName) {
        newCustomName = `${originalTask.customName}${copySuffix}`;
      } else {
        // 获取任务的原始 label
        const taskDef = state.projectInterface?.task.find((t) => t.name === originalTask.taskName);
        const langKey = getInterfaceLangKey(state.language);
        const originalLabel =
          state.resolveI18nText(taskDef?.label, langKey) || taskDef?.name || originalTask.taskName;
        newCustomName = `${originalLabel}${copySuffix}`;
      }

      const sanitizedOriginal = stripLockedSecretsFromTask(
        originalTask,
        instanceId,
        state.lockedSecrets,
      );
      const newTask: SelectedTask = {
        ...sanitizedOriginal,
        id: generateId(),
        customName: newCustomName,
        runOnce: false,
        enabledByController: sanitizedOriginal.enabledByController
          ? { ...sanitizedOriginal.enabledByController }
          : undefined,
        optionValues: { ...sanitizedOriginal.optionValues },
      };

      const tasks = [...instance.selectedTasks];
      tasks.splice(taskIndex + 1, 0, newTask);

      set({
        instances: mapInstanceTasks(state.instances, instanceId, () => tasks),
      });
    },

    // 上移任务
    moveTaskUp: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) => {
          const taskIndex = tasks.findIndex((t) => t.id === taskId);
          return moveItem(tasks, taskIndex, taskIndex - 1);
        }),
      })),

    // 下移任务
    moveTaskDown: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) => {
          const taskIndex = tasks.findIndex((t) => t.id === taskId);
          return moveItem(tasks, taskIndex, taskIndex + 1);
        }),
      })),

    // 置顶任务
    moveTaskToTop: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          moveItem(
            tasks,
            tasks.findIndex((t) => t.id === taskId),
            0,
          ),
        ),
      })),

    // 置底任务
    moveTaskToBottom: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          moveItem(
            tasks,
            tasks.findIndex((t) => t.id === taskId),
            tasks.length - 1,
          ),
        ),
      })),

    // 复制实例
    duplicateInstance: (instanceId) => {
      const state = get();
      const sourceInstance = state.instances.find((i) => i.id === instanceId);
      if (!sourceInstance) return '';

      const newId = generateId();
      const instanceNumber = state.nextInstanceNumber;

      const sanitizedSource = stripLockedSecretsFromInstance(
        sourceInstance,
        state.lockedSecrets,
      );
      const newInstance: Instance = {
        ...sanitizedSource,
        id: newId,
        name: `${sanitizedSource.name}${i18n.t('common.copySuffix')}`,
        selectedTasks: sanitizedSource.selectedTasks.map((t) => ({
          ...t,
          id: generateId(),
          enabledByController: t.enabledByController ? { ...t.enabledByController } : undefined,
          optionValues: { ...t.optionValues },
        })),
        isRunning: false,
        preActions: sanitizedSource.preActions?.map((a) => ({ ...a, id: generateId() })),
      };

      // 复制源实例的控制器和资源选择
      const newSelectedController = { ...state.selectedController };
      const newSelectedResource = { ...state.selectedResource };
      const sourceControllerName =
        state.selectedController[instanceId] || sourceInstance.controllerName;
      const sourceResourceName = state.selectedResource[instanceId] || sourceInstance.resourceName;
      if (sourceControllerName) {
        newSelectedController[newId] = sourceControllerName;
      }
      if (sourceResourceName) {
        newSelectedResource[newId] = sourceResourceName;
      }

      set({
        instances: [...state.instances, newInstance],
        activeInstanceId: newId,
        nextInstanceNumber: instanceNumber + 1,
        selectedController: newSelectedController,
        selectedResource: newSelectedResource,
      });
      if (!isTauri()) patchWebUILayout({ lastActiveInstanceId: newId });

      return newId;
    },

    // v2.3.0: 跳过预设选择的实例（不持久化，每次启动重置）
    skippedPresetInstanceIds: new Set<string>(),
    skipPreset: (instanceId) =>
      set((state) => ({
        skippedPresetInstanceIds: new Set([...state.skippedPresetInstanceIds, instanceId]),
        showAddTaskPanel: true,
      })),

    // v2.3.0: 预设初始化标记（持久化）
    presetInitialized: false,
    nikkiPresetVersion: 0,
    setPresetInitialized: (value) => set({ presetInitialized: value }),

    // 全局 UI 状态
    showAddTaskPanel: false,
    setShowAddTaskPanel: (show) =>
      set((state) => ({
        showAddTaskPanel: show,
        // 手动收起面板时清除所有 "new" 标记
        newTaskNames: show ? state.newTaskNames : [],
      })),

    // 最近添加的任务 ID
    lastAddedTaskId: null,
    clearLastAddedTaskId: () => set({ lastAddedTaskId: null }),

    // 正在播放入场动画的任务 ID 列表
    animatingTaskIds: [],
    removeAnimatingTaskId: (taskId) =>
      set((state) => ({
        animatingTaskIds: state.animatingTaskIds.filter((id) => id !== taskId),
      })),

    // 标签页动画状态
    animatingTabIds: [],
    closingTabIds: [],
    removeAnimatingTabId: (tabId) =>
      set((state) => ({
        animatingTabIds: state.animatingTabIds.filter((id) => id !== tabId),
      })),
    startTabCloseAnimation: (tabId) => {
      const state = get();
      if (state.instances.length <= 1) return; // 最后一个标签不能关闭

      // 添加到关闭动画列表
      set((s) => ({
        closingTabIds: [...s.closingTabIds, tabId],
      }));

      // 动画结束后真正删除
      setTimeout(() => {
        const currentState = get();
        // 从关闭动画列表移除
        set((s) => ({
          closingTabIds: s.closingTabIds.filter((id) => id !== tabId),
        }));
        // 调用原始的 removeInstance
        currentState.removeInstance(tabId);
      }, 120); // 与 CSS 动画时长一致
    },

    // 新增任务名称列表（会持久化到配置文件）
    newTaskNames: [],
    removeNewTaskName: (name) =>
      set((state) => ({
        newTaskNames: state.newTaskNames.filter((n) => n !== name),
      })),

    // 国际化文本解析
    resolveI18nText: (text, lang) => {
      return lookupInterfaceI18n(text, lang, get().interfaceTranslations);
    },

    // 配置导入
    importConfig: (config, options) => {
      // 若此前仅因非持久化运行态（如 isRunning）挂起了防抖定时器，在导入前先行清理
      if (saveTimeout && !hasPendingConfigSave()) {
        clearTimeout(saveTimeout);
        saveTimeout = null;
      }
      const currentState = get();
      const preserveLocal = options?.preserveLocalState ?? false;
      const pi = currentState.projectInterface;
      const oldExploration = [...config.instances].sort((a, b) =>
        Number(b.id === config.lastActiveInstanceId) - Number(a.id === config.lastActiveInstanceId))
        .flatMap((instance) => instance.tasks).find((task) => task.taskName === 'exploration');
      const explorationSettings = normalizeExplorationSettings(config.settings.exploration, oldExploration?.optionValues);

      // 折叠与运行期瞬态本地优先：其他客户端修改配置触发 importConfig 时沿用内存中的值，
      // 只有冷启动（内存为空）才回落到配置里持久化的值，避免别的端把当前正在看的面板收起来。
      // 运行状态则纯属本地，不随配置同步。
      const prevRunningByInstance = new Map(currentState.instances.map(item => [item.id, item]));
      const prevExpandedByTask = new Map<string, boolean>();
      const prevCollapsedByTask = new Map<string, Record<string, boolean> | undefined>();
      const prevRunOnceByTask = new Map<string, boolean>();
      for (const inst of currentState.instances) {
        for (const t of inst.selectedTasks) {
          prevExpandedByTask.set(t.id, t.expanded);
          prevCollapsedByTask.set(t.id, t.collapsedOptions);
          if (t.runOnce) prevRunOnceByTask.set(t.id, true);
        }
      }

      // 获取保存时的任务快照，用于判断哪些是真正新增的任务
      const snapshotTaskNames = new Set(config.interfaceTaskSnapshot || []);

      // 检测新增任务（相比快照）并与已保存的 newTaskNames 合并
      const savedNewTaskNames = new Set(config.newTaskNames || []);
      const detectedNewTaskNames: string[] = [];
      if (pi) {
        pi.task.forEach((task) => {
          // 任务在快照中不存在即为新增任务，或者之前已标记为新增但用户未查看
          if (!snapshotTaskNames.has(task.name) || savedNewTaskNames.has(task.name)) {
            detectedNewTaskNames.push(task.name);
          }
        });
      }

      // 获取有效的任务名称集合（包含 interface 任务、MXU 特殊任务与 pretask 伪任务）
      const validTaskNames = new Set([
        ...(pi?.task.map((t) => t.name) || []),
        ...Object.keys(MXU_SPECIAL_TASKS),
        ...getPretaskItems(pi).map((item) => pretaskName(item)),
      ]);

      // 定点钓鱼不能直接换成需要铺设白线的鱼塘任务。对打开和最近关闭的自动流做相同迁移。
      const migratedFlows: string[] = [];
      const restoredGlobals = restoreOptionValuesFromConfig(
        { ...legacyFishingOptions(config.instances), ...config.globalOptionValues }, pi, pi?.name,
      );
      const globalOptionValues = pi?.global_option?.length && pi.option
        ? initializeAllOptionValues(pi.global_option, pi.option, { ...restoredGlobals })
        : restoredGlobals;
      function migrateFlow<T extends SavedInstance>(flow: T): T {
        const migrated = migrateSpotFlow(flow, {
          projectInterface: pi, globalOptionValues, devMode: config.settings.devMode ?? false,
        });
        if (migrated !== flow && !migratedFlows.includes(flow.name)) migratedFlows.push(flow.name);
        return migrated;
      }

      const instances: Instance[] = config.instances.filter((inst) => !(
        pi?.name === 'MaaPetit' && inst.name === '开荒辅助' &&
        inst.tasks.some((task) => task.taskName === 'exploration') &&
        inst.tasks.every((task) => task.taskName === 'exploration' || !task.enabled) &&
        !inst.schedulePolicies?.length && !inst.preActions?.length && !inst.preAction
      )).map(migrateFlow).map((inst) => {
        // 记录被过滤掉的无效任务
        const invalidTasks = inst.tasks.filter((t) => t.taskName !== 'exploration' && !validTaskNames.has(t.taskName));
        if (invalidTasks.length > 0) {
          loggers.config.warn(
            `实例 "${inst.name}" 中有 ${invalidTasks.length} 个无效任务被移除:`,
            invalidTasks.map((t) => t.taskName),
          );
        }

        // 恢复已保存的任务，过滤掉无效任务（taskName 在 interface 或 MXU
        // 特殊任务中不存在的），并清理已删除的 option
        const savedTasks: SelectedTask[] = inst.tasks
          .filter((t) => validTaskNames.has(t.taskName))
          .map((t) => {
            // MXU 特殊任务使用独立的选项系统，直接保留其
            // optionValues
            if (isMxuSpecialTask(t.taskName)) {
              return {
                id: t.id,
                taskName: t.taskName,
                customName: t.customName,
                enabled: t.enabled,
                enabledByController: t.enabledByController,
                optionValues: t.optionValues,
                expanded: prevExpandedByTask.get(t.id) ?? t.expanded ?? false,
                collapsedOptions: prevCollapsedByTask.get(t.id) ?? t.collapsedOptions,
                ...(preserveLocal && prevRunOnceByTask.get(t.id) ? { runOnce: true } : {}),
              };
            }

            // pretask 伪任务的 option 引用顶层 pi.option
            if (isPretaskName(t.taskName)) {
              const pretaskItem = getPretaskItem(pi, t.taskName);
              const cleanedValues = restoreOptionValuesFromConfig(
                t.optionValues,
                pi,
                get().projectInterface?.name,
              );
              const mergedValues =
                pretaskItem?.option && pi?.option
                  ? initializeAllOptionValues(pretaskItem.option, pi.option, { ...cleanedValues })
                  : cleanedValues;
              return {
                id: t.id,
                taskName: t.taskName,
                customName: t.customName,
                enabled: t.enabled,
                enabledByController: t.enabledByController,
                optionValues: mergedValues,
                expanded: prevExpandedByTask.get(t.id) ?? t.expanded ?? false,
                collapsedOptions: prevCollapsedByTask.get(t.id) ?? t.collapsedOptions,
                ...(preserveLocal && prevRunOnceByTask.get(t.id) ? { runOnce: true } : {}),
              };
            }

            const taskDef = pi?.task.find((td) => td.name === t.taskName);
            const cleanedValues = restoreOptionValuesFromConfig(
              t.optionValues,
              pi,
              get().projectInterface?.name,
            );
            // 先恢复保存的路线，再沿实际选中的分支补齐新增的子选项。
            const mergedValues =
              taskDef?.option && pi?.option
                ? initializeAllOptionValues(taskDef.option, pi.option, { ...cleanedValues })
                : cleanedValues;
            return {
              id: t.id,
              taskName: t.taskName,
              customName: t.customName,
              enabled: t.enabled,
              enabledByController: t.enabledByController,
              optionValues: mergedValues,
              expanded: prevExpandedByTask.get(t.id) ?? t.expanded ?? false,
              collapsedOptions: prevCollapsedByTask.get(t.id) ?? t.collapsedOptions,
              ...(preserveLocal && prevRunOnceByTask.get(t.id) ? { runOnce: true } : {}),
            };
          });

        // Split the former forced prepass into its own task once on upgrade.
        // The interface snapshot prevents re-adding it after manual removal.
        if (pi?.task.some((task) => task.name === 'starlight_crystals') &&
            !snapshotTaskNames.has('starlight_crystals') &&
            !savedTasks.some((task) => task.taskName === 'starlight_crystals')) {
          const xinghaiIndex = savedTasks.findIndex((task) => task.taskName === 'xinghai');
          if (xinghaiIndex >= 0) {
            const source = savedTasks[xinghaiIndex];
            const crystalOption = source.optionValues.XinghaiForceCrystal;
            const wasSelected = crystalOption?.type === 'switch' ? crystalOption.value : true;
            savedTasks.splice(xinghaiIndex, 0, {
              id: generateId(),
              taskName: 'starlight_crystals',
              enabled: source.enabled && wasSelected,
              enabledByController: source.enabledByController && Object.fromEntries(
                Object.entries(source.enabledByController).map(([name, enabled]) => [name, enabled && wasSelected]),
              ),
              optionValues: {},
              expanded: false,
            });
          }
        }

        return {
          id: inst.id,
          name: inst.name,
          controllerId: inst.controllerId,
          resourceId: inst.resourceId,
          controllerName: inst.controllerName,
          resourceName: inst.resourceName,
          savedDevice: inst.savedDevice,
          selectedTasks: savedTasks,
          isRunning: prevRunningByInstance.get(inst.id)?.isRunning ?? false,
          activeRunId: prevRunningByInstance.get(inst.id)?.activeRunId,
          activeRunStartedAt: prevRunningByInstance.get(inst.id)?.activeRunStartedAt,
          runFrameSize: prevRunningByInstance.get(inst.id)?.runFrameSize,
          schedulePolicies: normalizeSchedulePolicies(inst),
          preActions: migratePreActions(inst, 'instances', currentState.lockedSecrets),
        };
      });

      // 恢复选中的控制器和资源状态，同时校验它们在当前 interface 中是否仍然存在
      const validControllerNames = new Set(pi?.controller.map((c) => c.name) || []);
      const validResourceNames = new Set(pi?.resource.map((r) => r.name) || []);

      const selectedController: Record<string, string> = {};
      const selectedResource: Record<string, string> = {};
      instances.forEach((inst) => {
        if (inst.controllerName) {
          if (validControllerNames.has(inst.controllerName)) {
            selectedController[inst.id] = inst.controllerName;
          } else {
            loggers.config.warn(
              `实例 "${inst.name}" 的控制器 "${inst.controllerName}" 在当前 interface 中不存在，已重置`,
            );
            inst.controllerName = '';
          }
        }
        if (inst.resourceName) {
          if (validResourceNames.has(inst.resourceName)) {
            selectedResource[inst.id] = inst.resourceName;
          } else {
            loggers.config.warn(
              `实例 "${inst.name}" 的资源 "${inst.resourceName}" 在当前 interface 中不存在，已重置`,
            );
            inst.resourceName = '';
          }
        }
      });

      // 根据已有实例名字计算下一个编号，避免重复
      let maxNumber = 0;
      instances.forEach((inst) => {
        const match = inst.name.match(/^(?:配置|Config|設定|설정)\s*(\d+)$/i);
        if (match) {
          maxNumber = Math.max(maxNumber, parseInt(match[1], 10));
        }
      });

      // 配置里可能保存着已移除的旧预设，自定义强调色稍后注册，这里只认旧预设名。
      const savedAccent = config.settings.accentColor as AccentColor | undefined;
      const configAccentColor: AccentColor = !savedAccent || RETIRED_ACCENTS.has(savedAccent) ? 'quece' : savedAccent;

      // WebUI 模式下：缓存后端外观 & 布局设置，使用 localStorage 本地值
      const isWebUI = !isTauri();
      if (isWebUI) {
        cacheBackendAppearance(config.settings, config.customAccents);
        cacheBackendLayout(config.settings, config.lastActiveInstanceId);
      }

      // 确定实际使用的外观设置
      const localAppearance = isWebUI ? loadWebUIAppearance() : null;
      const localLayout = isWebUI ? loadWebUILayout() : null;
      const effectiveTheme = localAppearance?.theme ?? config.settings.theme;
      const effectiveAccentColor = localAppearance?.accentColor ?? configAccentColor;
      const effectiveLanguage = localAppearance?.language ?? config.settings.language;
      const effectiveBgImage = localAppearance
        ? localAppearance.backgroundImage
        : config.settings.backgroundImage;
      const effectiveBgOpacity =
        localAppearance?.backgroundOpacity ?? config.settings.backgroundOpacity ?? 50;
      const effectiveCustomAccents = localAppearance?.customAccents ?? config.customAccents ?? [];

      // 加载自定义强调色
      clearCustomAccents();
      effectiveCustomAccents.forEach((accent: CustomAccent) => {
        registerCustomAccent(accent);
      });

      // 恢复激活实例 ID：
      // 1. 外部热同步（preserveLocalState）且本端当前选中的实例仍存在时保持不变，防止切 Tab 闪回或被对端切走；
      // 2. WebUI 冷启动优先使用浏览器本地保存的 lastActiveInstanceId；
      // 3. 回退到后端配置的 lastActiveInstanceId，最后回退到第一个实例。
      const localActiveId = isWebUI ? localLayout?.lastActiveInstanceId : undefined;
      const savedActiveId = config.lastActiveInstanceId;
      const currentActiveId = currentState.activeInstanceId;
      const activeInstanceId =
        preserveLocal && currentActiveId && instances.some((i) => i.id === currentActiveId)
          ? currentActiveId
          : localActiveId && instances.some((i) => i.id === localActiveId)
            ? localActiveId
            : savedActiveId && instances.some((i) => i.id === savedActiveId)
              ? savedActiveId
              : instances.length > 0
                ? instances[0].id
                : null;

      const syncedInstances = syncPresetInstanceNames(
        instances,
        pi,
        get().interfaceTranslations,
        getInterfaceLangKey(effectiveLanguage),
      );

      const nextStoreState: Partial<AppState> = {
        instances: syncedInstances,
        activeInstanceId,
        explorationSettings,
        explorationEnabled: config.settings.explorationEnabled ?? false,
        theme: effectiveTheme,
        accentColor: effectiveAccentColor,
        language: effectiveLanguage,
        backgroundImage: effectiveBgImage,
        backgroundOpacity: effectiveBgOpacity,
        confirmBeforeDelete: config.settings.confirmBeforeDelete ?? false,
        interfaceMotionEnabled: config.settings.interfaceMotionEnabled ?? true,
        aggregatorSource: normalizeAggregatorSource(config.settings.aggregatorSource),
        maxLogsPerInstance: config.settings.maxLogsPerInstance ?? DEFAULT_MAX_LOGS_PER_INSTANCE,
        autoClearLogsOnLaunch: config.settings.autoClearLogsOnLaunch ?? true,
        ...resolveLogRetentionPolicy(
          config.settings.logRetentionDays,
          config.settings.logRetentionConfigured,
        ),
        lastLogCleanupAt: config.settings.lastLogCleanupAt ?? 0,
        lastCacheCleanupAt: config.settings.lastCacheCleanupAt ?? 0,
        // 默认开启；调试 / 开发版本强制关闭
        helpImproveSoftware: isTelemetryBlockedByBuild(get().projectInterface)
          ? false
          : (config.settings.helpImproveSoftware ?? true),
        // 首次从旧版升级时，匿名功能统计默认继承原 helpImproveCoastalSamples 偏好
        helpImproveUsageTelemetry: isTelemetryBlockedByBuild(get().projectInterface)
          ? false
          : (config.settings.helpImproveUsageTelemetry ??
            config.settings.helpImproveCoastalSamples ??
            true),
        helpImproveCoastalSamples: isTelemetryBlockedByBuild(get().projectInterface)
          ? false
          : (config.settings.helpImproveCoastalSamples ?? true),
        customAccents: effectiveCustomAccents,
        selectedController,
        selectedResource,
        nextInstanceNumber: maxNumber + 1,
        windowSize: localLayout?.windowSize ?? config.settings.windowSize ?? defaultWindowSize,
        windowPosition: localLayout ? localLayout.windowPosition : config.settings.windowPosition,
        mirrorChyanSettings: (() => {
          legacyCredentialFields = {};
          const saved = config.settings.mirrorChyan;
          if (!saved) return { ...defaultMirrorChyanSettings };
          // 迁移失败时旧配置里可能仍残留明/密文字段；绝不把它们放进 Zustand，
          // 只保留非敏感元数据，具体状态通过 credential_status 命令查询。
          const savedRaw = saved as unknown as Record<string, unknown>;
          const safe: Record<string, unknown> = { ...savedRaw };
          for (const key of LEGACY_CREDENTIAL_KEYS) {
            if (savedRaw[key] !== undefined) {
              legacyCredentialFields[key] = savedRaw[key];
            }
            delete safe[key];
          }
          return { ...defaultMirrorChyanSettings, ...safe, autoUpdate: safe.autoUpdate !== false,
            autoCheckIntervalMinutes: normalizeAutoUpdateInterval(safe.autoCheckIntervalMinutes as number | undefined) } as typeof defaultMirrorChyanSettings;
        })(),
        proxySettings: config.settings.proxy,
        showOptionPreview:
          localLayout?.showOptionPreview ?? config.settings.showOptionPreview ?? true,
        sidePanelExpanded:
          localLayout?.sidePanelExpanded ?? config.settings.sidePanelExpanded ?? true,
        rightPanelWidth: localLayout?.rightPanelWidth ?? config.settings.rightPanelWidth ?? 320,
        rightPanelCollapsed:
          localLayout?.rightPanelCollapsed ?? config.settings.rightPanelCollapsed ?? false,
        addTaskPanelHeight: normalizeAddTaskPanelHeight(
          localLayout?.addTaskPanelHeight ?? config.settings.addTaskPanelHeight,
        ),
        connectionPanelExpanded:
          localLayout?.connectionPanelExpanded ?? config.settings.connectionPanelExpanded ?? true,
        welcomeShownHash: config.settings.welcomeShownHash ?? '',
        devMode: config.settings.devMode ?? false,
        debugOverlay: normalizeDebugOverlaySettings(config.settings.debugOverlay),
        tcpCompatMode: config.settings.tcpCompatMode ?? false,
        allowLanAccess: config.settings.allowLanHttp === true,
        webServerEnabled: config.settings.webServerEnabled ?? false,
        webServerPort: config.settings.webServerPort ?? 12701,
        autoStartInstanceId: config.settings.autoStartInstanceId,
        autoRunOnLaunch: config.settings.autoRunOnLaunch ?? false,
        autoStartRemovedInstanceName: config.settings.autoStartRemovedInstanceName,
        minimizeToTray: config.settings.minimizeToTray ?? false,
        minimapSettings: {
          enabled: false,
          autoShow: true,
          width: 300,
          height: 300,
          opacity: 0.88,
          viewMode: 'follow',
          zoom: 1.5,
          editHotkey: 'Alt+Shift+M',
          windowMode: 'overlay',
          allowCapture: false,
          ...(config.settings.minimap ?? {}),
        },
        releaseWindowWhenIdle: config.settings.releaseWindowWhenIdle ?? true,
        multiAccountStats: config.settings.multiAccountStats ?? true,
        hdrCaptureMode: normalizeHdrCaptureMode(config.settings.hdrCaptureMode),
        hdrBrightness: clampHdrBrightness(config.settings.hdrBrightness),
        fishingOverlay: normalizeFishingOverlaySettings(config.settings.fishingOverlay),
        // 置顶与透明度是纯运行期状态，热同步（preserveLocal）时必须沿用本端内存值，
        // 否则别的端改个无关设置就会把桌面端正在置顶的窗口取消置顶、透明度也被重置。
        // 冷启动（内存为空）才回落到默认值。
        windowPin: preserveLocal
          ? currentState.windowPin
          : normalizeWindowPinSettings({
              // 只有穿透开关会持久化，置顶与透明度每次都从默认值重新开始。
              clickThrough:
                config.settings.windowPinClickThrough ?? defaultWindowPinSettings.clickThrough,
            }),
        onboardingCompleted: config.settings.onboardingCompleted ?? false,
        setupVersion: config.settings.setupVersion ?? 0,
        preflightAcks: config.settings.preflightAcks ?? [],
        externalNotification: loadExternalNotificationSettings(
          config.settings,
          get().projectInterface?.name,
          currentState.lockedSecrets,
        ),
        preActionConnectDelaySec: config.settings.preActionConnectDelaySec ?? 5,
        hotkeys: config.settings.hotkeys ?? {
          startTasks: 'F10',
          stopTasks: 'F11',
          globalEnabled: false,
        },
        recentlyClosed: (config.recentlyClosed || []).map(migrateFlow).map((rc) => ({
          ...rc,
          tasks: rc.tasks.map((t) =>
            isMxuSpecialTask(t.taskName)
              ? t
              : {
                  ...t,
                  optionValues: restoreOptionValuesFromConfig(t.optionValues, pi, pi?.name),
                },
          ),
        })),
        // 记录新增任务；仅冷启动检测到新增任务时自动展开面板，外部热同步保持本端当前开关状态不变
        newTaskNames: detectedNewTaskNames,
        showAddTaskPanel: preserveLocal
          ? currentState.showAddTaskPanel
          : detectedNewTaskNames.length > 0,
        // v2.3.0: 恢复预设初始化标记
        presetInitialized: config.presetInitialized ?? false,
        nikkiPresetVersion: config.nikkiPresetVersion ?? 0,
        globalOptionValues,
      };

      _isImportingConfig = true;
      try {
        set(nextStoreState);
        _configPersistenceGeneration++;
        // 仅桌面冷启动写回迁移结果，热同步不反向触发保存。
        const persistMigration = migratedFlows.length > 0 && !preserveLocal && isTauri();
        _lastPersistedConfigJson = !persistMigration && get().projectInterface?.name
          ? JSON.stringify(generateConfig())
          : null;
      } finally {
        _isImportingConfig = false;
      }

      // 应用主题（包括强调色）
      const mode = resolveThemeMode(effectiveTheme);
      applyTheme(mode, effectiveAccentColor);
      setI18nLanguage(effectiveLanguage);

      // 同步托盘设置到后端（仅 Tauri 环境）
      const minimizeToTray = config.settings.minimizeToTray ?? false;
      if (minimizeToTray) {
        syncMinimizeToTray(minimizeToTray).catch((err) => {
          loggers.app.error('同步托盘设置失败:', err);
        });
      }

      // 同步 Windows HDR 画面兼容设置到后端原子配置（仅 Tauri 环境）
      const loadedHdrMode = normalizeHdrCaptureMode(config.settings.hdrCaptureMode);
      const loadedHdrBrightness = clampHdrBrightness(config.settings.hdrBrightness);
      syncHdrCaptureSettings(loadedHdrMode, loadedHdrBrightness).catch((err) => {
        loggers.app.warn('同步 HDR 采集设置失败:', err);
      });
      return migratedFlows;
    },

    // MaaFramework 状态
    maaInitialized: false,
    maaVersion: null,
    setMaaInitialized: (initialized, version) =>
      set({
        maaInitialized: initialized,
        maaVersion: version || null,
      }),

    // 实例运行时状态
    instanceConnectionStatus: {},
    instanceResourceLoaded: {},
    instanceCurrentTaskId: {},
    instanceTaskStatus: {},

    setInstanceConnectionStatus: (instanceId, status, options) => {
      const previousStatus = get().instanceConnectionStatus[instanceId];
      if (
        previousStatus === 'Connected' &&
        status === 'Disconnected' &&
        !options?.keepRuntimeState
      ) {
        get().clearControllerRuntimeState(instanceId);
      }

      set((state) => ({
        instanceConnectionStatus: {
          ...state.instanceConnectionStatus,
          [instanceId]: status,
        },
      }));
    },

    setInstanceResourceLoaded: (instanceId, loaded) =>
      set((state) => ({
        instanceResourceLoaded: {
          ...state.instanceResourceLoaded,
          [instanceId]: loaded,
        },
      })),

    setInstanceCurrentTaskId: (instanceId, taskId) =>
      set((state) => ({
        instanceCurrentTaskId: {
          ...state.instanceCurrentTaskId,
          [instanceId]: taskId,
        },
      })),

    setInstanceTaskStatus: (instanceId, status) =>
      set((state) => ({
        instanceTaskStatus: {
          ...state.instanceTaskStatus,
          [instanceId]: status,
        },
      })),

    // 选中的控制器和资源
    selectedController: {},
    selectedResource: {},

    setSelectedController: (instanceId, controllerName) =>
      set((state) => {
        const pi = state.projectInterface;
        const updatedInstances = mapInstance(state.instances, instanceId, (instance) => {
          const previousControllerName =
            state.selectedController[instanceId] ||
            instance.controllerName ||
            pi?.controller[0]?.name;

          const updatedTasks = instance.selectedTasks.map((task) => {
            const taskDef = resolveCompatTaskDef(pi, task.taskName);
            const enabledByController =
              cacheTaskEnabledForController(
                task.enabledByController,
                previousControllerName,
                task.enabled,
              ) ?? {};

            const enabled = resolveTaskEnabledForController(
              task,
              taskDef,
              previousControllerName,
              controllerName,
              enabledByController,
            );

            return {
              ...task,
              enabled,
              enabledByController: cacheTaskEnabledForController(
                enabledByController,
                controllerName,
                enabled,
              ),
            };
          });

          return { ...instance, controllerName, selectedTasks: updatedTasks };
        });

        return {
          selectedController: {
            ...state.selectedController,
            [instanceId]: controllerName,
          },
          instances: updatedInstances,
        };
      }),

    setSelectedResource: (instanceId, resourceName) =>
      set((state) => {
        const pi = state.projectInterface;
        // 自动取消不兼容任务的勾选
        const updatedInstances = mapInstance(state.instances, instanceId, (instance) => {
          const updatedTasks = instance.selectedTasks.map((task) => {
            const taskDef = pi?.task.find((t) => t.name === task.taskName);
            // 如果任务指定了 resource 限制且不包含新资源，取消勾选
            if (!isResourceAllowed(taskDef, resourceName, 'deny')) {
              return { ...task, enabled: false };
            }
            return task;
          });

          return { ...instance, resourceName, selectedTasks: updatedTasks };
        });

        return {
          selectedResource: {
            ...state.selectedResource,
            [instanceId]: resourceName,
          },
          instances: updatedInstances,
        };
      }),

    // 保存设备信息到实例
    setInstanceSavedDevice: (instanceId, savedDevice) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => ({ ...i, savedDevice })),
      })),

    addPreAction: (
      instanceId: string,
      action: ActionConfig,
      dedup?: { field: 'program'; value: string },
    ) => {
      let added = true;
      set((state) => {
        if (dedup) {
          const inst = state.instances.find((i) => i.id === instanceId);
          if (
            inst?.preActions?.some(
              (a) => a[dedup.field].toLowerCase() === dedup.value.toLowerCase(),
            )
          ) {
            added = false;
            return state;
          }
        }
        return {
          instances: mapInstance(state.instances, instanceId, (i) => ({
            ...i,
            preActions: [...(i.preActions || []), action],
          })),
        };
      });
      return added;
    },

    updatePreAction: (instanceId: string, actionId: string, updates: Partial<ActionConfig>) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => ({
          ...i,
          preActions: i.preActions?.map((a) => (a.id === actionId ? { ...a, ...updates } : a)),
        })),
      })),

    removePreAction: (instanceId: string, actionId: string) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => {
          const filtered = i.preActions?.filter((a) => a.id !== actionId);
          return { ...i, preActions: filtered?.length ? filtered : undefined };
        }),
      })),

    reorderPreActions: (instanceId: string, oldIndex: number, newIndex: number) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => {
          if (!i.preActions) return i;
          const items = moveItem(i.preActions, oldIndex, newIndex);
          return items === i.preActions ? i : { ...i, preActions: items };
        }),
      })),

    renamePreAction: (instanceId: string, actionId: string, name: string) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => ({
          ...i,
          preActions: i.preActions?.map((a) =>
            a.id === actionId ? { ...a, customName: name || undefined } : a,
          ),
        })),
      })),

    duplicatePreAction: (instanceId: string, actionId: string) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => {
          if (!i.preActions) return i;
          const idx = i.preActions.findIndex((a) => a.id === actionId);
          if (idx === -1) return i;
          const source = stripLockedSecretsFromPreAction(
            i.preActions[idx],
            instanceId,
            state.lockedSecrets,
          );
          const copy: ActionConfig = { ...source, id: generateId() };
          const items = [...i.preActions];
          items.splice(idx + 1, 0, copy);
          return { ...i, preActions: items };
        }),
      })),

    // 设备列表缓存
    cachedAdbDevices: [],
    cachedWin32Windows: [],
    cachedWlrootsSockets: [],
    cachedGamescopeInstances: [],
    setCachedAdbDevices: (devices) => set({ cachedAdbDevices: devices }),
    setCachedWin32Windows: (windows) => set({ cachedWin32Windows: windows }),
    setCachedWlrootsSockets: (sockets) => set({ cachedWlrootsSockets: sockets }),
    setCachedGamescopeInstances: (instances) => set({ cachedGamescopeInstances: instances }),

    // 从后端恢复 MAA 运行时状态（后端是单一真相来源）
    // skipRunningState: 运行时 state-changed 事件（connected/resource-loading）调用时
    // 为 true，避免过时的后端状态覆盖前端已设置的 isRunning（竞态：connect/resource 事件
    // 的防抖 getAllStates 可能在前端 setIsRunning(true) 之后、后端 startTasks 完成之前
    // 返回 false）。任务相关事件和初始化恢复时不传此选项，以后端为准。
    restoreBackendStates: (states, options) =>
      set((currentState) => {
        const skipRunning = (id: string) => options?.skipRunningState || options?.skipRunningFor?.has(id);
        const connectionStatus: Record<string, ConnectionStatus> = {};
        const resourceLoaded: Record<string, boolean> = {};
        const taskStatus: Record<string, TaskStatus | null> = {};
        const instanceTaskRunStatus: Record<string, Record<string, TaskRunStatus>> = {};
        const maaTaskIdMapping: Record<string, Record<number, string>> = {};
        const instancePendingTaskIds: Record<string, number[]> = {};
        const instanceCurrentTaskIndex: Record<string, number> = {};

        // Keep the host timestamp across reloads and when a new run replaces a running one.
        let instancesChanged = false;
        const mappedInstances = currentState.instances.map((instance) => {
          const backend = states.instances[instance.id];
          if (!backend || skipRunning(instance.id)) return instance;
          const { isRunning, activeRun } = backend;
          const activeRunId = activeRun?.id;
          const activeRunStartedAt = activeRun?.startedAt;
          if (
            isRunning !== instance.isRunning ||
            activeRunId !== instance.activeRunId ||
            activeRunStartedAt !== instance.activeRunStartedAt
          ) {
            instancesChanged = true;
            const runFrameSize = isRunning && activeRunId === instance.activeRunId
              ? instance.runFrameSize : undefined;
            return { ...instance, isRunning, activeRunId, activeRunStartedAt, runFrameSize };
          }
          return instance;
        });
        const updatedInstances = instancesChanged ? mappedInstances : currentState.instances;
        const scheduleExecutions: AppState['scheduleExecutions'] = {};

        for (const [instanceId, state] of Object.entries(states.instances)) {
          connectionStatus[instanceId] = state.connected ? 'Connected' : 'Disconnected';
          resourceLoaded[instanceId] = state.resourceLoaded;
          if (state.activeRun?.trigger === 'schedule' && state.activeRun.policy != null) {
            scheduleExecutions[instanceId] = {
              policyName: state.activeRun.policy,
              startTime: state.activeRun.startedAt,
            };
          }

          // 从后端 task_run_state 恢复任务运行状态
          const trs = state.taskRunState;
          if (trs) {
            // 转换 statuses（string -> TaskRunStatus）
            const statuses: Record<string, TaskRunStatus> = {};
            for (const [k, v] of Object.entries(trs.statuses)) {
              statuses[k] = v as TaskRunStatus;
            }
            instanceTaskRunStatus[instanceId] = statuses;

            // 转换 mappings（string keys -> number keys）
            const mappings: Record<number, string> = {};
            for (const [k, v] of Object.entries(trs.mappings)) {
              mappings[Number(k)] = v;
            }
            maaTaskIdMapping[instanceId] = mappings;

            instancePendingTaskIds[instanceId] = trs.pendingTaskIds ?? [];
            instanceCurrentTaskIndex[instanceId] = trs.currentTaskIndex ?? 0;

            // 映射 overall_status → instanceTaskStatus
            if (skipRunning(instanceId)) {
              const existing = currentState.instanceTaskStatus[instanceId];
              if (existing) {
                taskStatus[instanceId] = existing;
              }
            } else if (state.isRunning) {
              taskStatus[instanceId] = 'Running';
            } else if (trs.overallStatus === 'Succeeded') {
              taskStatus[instanceId] = 'Succeeded';
            } else if (trs.overallStatus === 'Failed') {
              taskStatus[instanceId] = 'Failed';
            }
          }
        }

        // 前端正在连接、后端还没连上（或实例还没创建）时保留「正在连接」，由连接流程收尾
        for (const [instanceId, status] of Object.entries(currentState.instanceConnectionStatus)) {
          if (status === 'Connecting' && connectionStatus[instanceId] !== 'Connected') {
            connectionStatus[instanceId] = 'Connecting';
          }
        }

        return {
          instances: updatedInstances,
          scheduleExecutions,
          instanceConnectionStatus: connectionStatus,
          instanceResourceLoaded: resourceLoaded,
          instanceTaskStatus: taskStatus,
          instanceTaskRunStatus,
          maaTaskIdMapping,
          instancePendingTaskIds,
          instanceCurrentTaskIndex,
          cachedAdbDevices: states.cachedAdbDevices,
          cachedWin32Windows: states.cachedWin32Windows,
          cachedWlrootsSockets: states.cachedWlrootsSockets,
          cachedGamescopeInstances: states.cachedGamescopeInstances,
        };
      }),

    // 右侧面板折叠状态
    sidePanelExpanded: true,
    toggleSidePanelExpanded: () => {
      set((state) => ({ sidePanelExpanded: !state.sidePanelExpanded }));
      if (!isTauri()) patchWebUILayout({ sidePanelExpanded: get().sidePanelExpanded });
    },

    // 右侧面板宽度和折叠状态
    rightPanelWidth: 320,
    rightPanelCollapsed: false,
    setRightPanelWidth: (width) => {
      set({ rightPanelWidth: width });
      if (!isTauri()) patchWebUILayout({ rightPanelWidth: width });
    },
    setRightPanelCollapsed: (collapsed) => {
      set({ rightPanelCollapsed: collapsed });
      if (!isTauri()) patchWebUILayout({ rightPanelCollapsed: collapsed });
    },

    // 添加任务面板高度
    addTaskPanelHeight: defaultAddTaskPanelHeight,
    setAddTaskPanelHeight: (height) => {
      const clamped = clampAddTaskPanelHeight(height);
      set({ addTaskPanelHeight: clamped });
      if (!isTauri()) patchWebUILayout({ addTaskPanelHeight: clamped });
    },

    // 卡片展开状态
    connectionPanelExpanded: true,
    setConnectionPanelExpanded: (expanded) => {
      set({ connectionPanelExpanded: expanded });
      if (!isTauri()) patchWebUILayout({ connectionPanelExpanded: expanded });
    },

    // 窗口大小
    windowSize: defaultWindowSize,
    setWindowSize: (size) => {
      set({ windowSize: size });
      if (!isTauri()) patchWebUILayout({ windowSize: size });
    },

    // 窗口位置
    windowPosition: undefined,
    setWindowPosition: (position) => {
      set({ windowPosition: position });
      if (!isTauri()) patchWebUILayout({ windowPosition: position });
    },

    // MirrorChyan 更新设置
    // 完整 CDK / PAT 只写入操作系统凭据库；这里仅保存状态与末四位等元数据。
    mirrorChyanSettings: defaultMirrorChyanSettings,
    credentialStatus: null,
    refreshCredentialStatus: async () => {
      try {
        const status = await getCredentialStatus();
        set((state) => ({
          credentialStatus: status,
          mirrorChyanSettings: {
            ...state.mirrorChyanSettings,
            ...mirrorChyanMetadata(status),
          },
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        loggers.app.warn('读取系统凭据状态失败', error);
        set((state) => ({
          credentialStatus: {
            storage: 'unavailable',
            available: false,
            cdkConfigured: state.mirrorChyanSettings.cdkConfigured ?? false,
            cdkLast4: state.mirrorChyanSettings.cdkLast4,
            githubPatConfigured: state.mirrorChyanSettings.githubPatConfigured ?? false,
            githubPatLast4: state.mirrorChyanSettings.githubPatLast4,
            credentialVersion: state.mirrorChyanSettings.credentialVersion ?? 0,
            legacyPending: false,
            error: message,
          },
        }));
      }
    },
    saveMirrorChyanCdk: async (cdk) => {
      const trimmed = cdk.trim();
      if (!trimmed) throw new Error('CDK 不能为空');
      await flushPendingConfigBeforeCredentialChange();
      const status = await setCredential('cdk', trimmed);
      delete legacyCredentialFields.cdk;
      delete legacyCredentialFields.cdkEncrypted;
      set((state) => ({
        credentialStatus: status,
        mirrorChyanSettings: { ...state.mirrorChyanSettings, ...mirrorChyanMetadata(status) },
      }));
    },
    clearMirrorChyanCdk: async () => {
      await flushPendingConfigBeforeCredentialChange();
      const status = await deleteCredential('cdk');
      delete legacyCredentialFields.cdk;
      delete legacyCredentialFields.cdkEncrypted;
      set((state) => ({
        credentialStatus: status,
        mirrorChyanSettings: { ...state.mirrorChyanSettings, ...mirrorChyanMetadata(status) },
      }));
    },
    saveMirrorChyanGithubPat: async (githubPat) => {
      const trimmed = githubPat.trim();
      if (!trimmed) throw new Error('GitHub Token 不能为空');
      await flushPendingConfigBeforeCredentialChange();
      const status = await setCredential('githubPat', trimmed);
      delete legacyCredentialFields.githubPat;
      delete legacyCredentialFields.githubPatEncrypted;
      set((state) => ({
        credentialStatus: status,
        mirrorChyanSettings: { ...state.mirrorChyanSettings, ...mirrorChyanMetadata(status) },
      }));
    },
    clearMirrorChyanGithubPat: async () => {
      await flushPendingConfigBeforeCredentialChange();
      const status = await deleteCredential('githubPat');
      delete legacyCredentialFields.githubPat;
      delete legacyCredentialFields.githubPatEncrypted;
      set((state) => ({
        credentialStatus: status,
        mirrorChyanSettings: { ...state.mirrorChyanSettings, ...mirrorChyanMetadata(status) },
      }));
    },
    setMirrorChyanAutoUpdate: (autoUpdate) => set((state) => ({ mirrorChyanSettings: { ...state.mirrorChyanSettings, autoUpdate } })),
    setMirrorChyanAutoCheckInterval: (minutes) => set((state) => ({ mirrorChyanSettings: { ...state.mirrorChyanSettings, autoCheckIntervalMinutes: normalizeAutoUpdateInterval(minutes) } })),
    setMirrorChyanChannel: (channel) =>
      set((state) => ({
        mirrorChyanSettings: { ...state.mirrorChyanSettings, channel },
      })),
    setMirrorChyanCustomMirrors: (customMirrors) =>
      set((state) => ({
        mirrorChyanSettings: {
          ...state.mirrorChyanSettings,
          customMirrors: customMirrors.length > 0 ? customMirrors : undefined,
        },
      })),
    setMirrorChyanCustomMirrorsOnly: (only) =>
      set((state) => ({
        mirrorChyanSettings: {
          ...state.mirrorChyanSettings,
          customMirrorsOnly: only ? true : undefined,
        },
      })),

    // 代理设置
    proxySettings: undefined,
    setProxySettings: (settings) => set({ proxySettings: settings }),

    // 任务选项预览显示设置
    showOptionPreview: true,
    setShowOptionPreview: (show) => {
      set({ showOptionPreview: show });
      if (!isTauri()) patchWebUILayout({ showOptionPreview: show });
    },

    // Welcome 弹窗显示记录
    welcomeShownHash: '',
    setWelcomeShownHash: (hash) => set({ welcomeShownHash: hash }),

    // 开发模式
    devMode: false,
    setDevMode: (devMode) => set({ devMode }),

    // 独立调试信息悬浮窗
    debugOverlay: { ...defaultDebugOverlaySettings },
    setDebugOverlay: (patch) =>
      set((state) => ({
        debugOverlay: normalizeDebugOverlaySettings({ ...state.debugOverlay, ...patch }),
      })),

    // 通信兼容模式
    tcpCompatMode: false,
    explorationEnabled: false,
    setExplorationEnabledPreference: (enabled) => set({ explorationEnabled: enabled }),
    explorationSettings: normalizeExplorationSettings(),
    setExplorationFeature: (key, enabled) => set((state) => ({
      explorationSettings: { ...state.explorationSettings, [key]: enabled },
    })),
    setTcpCompatMode: (enabled) => set({ tcpCompatMode: enabled }),

    // 局域网访问（Web UI 绑定 0.0.0.0，需重启生效）
    allowLanAccess: false,
    setAllowLanAccess: (enabled) => set({ allowLanAccess: enabled }),

    // Web 服务器启用开关（默认 true，需重启生效）
    webServerEnabled: false,
    setWebServerEnabled: (enabled) => set({ webServerEnabled: enabled }),

    // Web 服务器端口（默认 12701，需重启生效）
    webServerPort: 12701,
    setWebServerPort: (port) => set({ webServerPort: port }),

    // 后端真实 OS/架构（运行时从后端获取，不持久化；用于控制器平台过滤、更新资产匹配等）
    backendOS: '',
    backendArch: '',
    setBackendOS: (os, arch) => set({ backendOS: os, backendArch: arch }),

    // 是否为开机自启动模式
    isAutoStartMode: false,
    setIsAutoStartMode: (mode) => set({ isAutoStartMode: mode }),

    // 启动后自动执行的实例 ID
    autoStartInstanceId: undefined,
    setAutoStartInstanceId: (id) =>
      set({
        autoStartInstanceId: id,
        // 用户重新选择配置时，清除"被删除"的提示标记
        autoStartRemovedInstanceName: undefined,
      }),

    // 被删除的自动执行实例名称（用于提示用户）
    autoStartRemovedInstanceName: undefined,

    // 手动启动时是否也自动执行
    autoRunOnLaunch: false,
    setAutoRunOnLaunch: (enabled) => set({ autoRunOnLaunch: enabled }),

    // 托盘设置
    minimizeToTray: false,
    setMinimizeToTray: async (enabled) => {
      set({ minimizeToTray: enabled });
      try {
        await syncMinimizeToTray(enabled);
      } catch (err) {
        loggers.app.error('设置托盘选项失败:', err);
      }
    },

    // 没有任务时断开游戏窗口
    releaseWindowWhenIdle: true,
    setReleaseWindowWhenIdle: (enabled) => set({ releaseWindowWhenIdle: enabled }),

    // 多账号统计隔离（默认开启；关闭后统一写入默认记录）
    multiAccountStats: true,
    setMultiAccountStats: (enabled) => {
      if (get().multiAccountStats === enabled) return;
      set({ multiAccountStats: enabled });
      // 立即落盘并在桌面端广播统计刷新事件，避免 500ms 防抖窗口内切页或独立悬浮窗读到旧磁盘配置。
      void flushSaveConfigAsync()
        .then(() => {
          if (!isTauri()) return;
          return import('@tauri-apps/api/event').then(({ emit }) =>
            emit('fishing-stats-changed', { multiAccountStats: enabled }),
          );
        })
        .catch(() => {});
    },

    // Windows HDR 画面兼容设置（亮度与 auto<->force 热更新，无需重连）
    hdrCaptureMode: 'auto',
    hdrBrightness: 100,
    setHdrCaptureMode: (mode) => {
      const normalized = normalizeHdrCaptureMode(mode);
      set({ hdrCaptureMode: normalized });
      syncHdrCaptureSettings(normalized, get().hdrBrightness).catch((err) => {
        loggers.app.warn('更新 HDR 采集模式失败:', err);
      });
    },
    setHdrBrightness: (brightness) => {
      const clamped = clampHdrBrightness(brightness);
      set({ hdrBrightness: clamped });
      syncHdrCaptureSettings(get().hdrCaptureMode, clamped).catch((err) => {
        loggers.app.warn('更新 HDR 亮度补偿失败:', err);
      });
    },

    // 钓鱼数据悬浮窗设置
    fishingOverlay: { ...defaultFishingOverlaySettings },
    fishingOverlayPreview: false,
    fishingOverlayPreviewResetNonce: 0,
    setFishingOverlay: (patch) =>
      set((state) => {
        const next = normalizeFishingOverlaySettings({
          ...state.fishingOverlay,
          ...patch,
        });
        return {
          fishingOverlay: next,
          fishingOverlayPreview: next.enabled ? state.fishingOverlayPreview : false,
        };
      }),
    setFishingOverlayPreview: (preview) =>
      set((state) => ({
        fishingOverlayPreview: state.fishingOverlay.enabled && Boolean(preview),
      })),
    bumpFishingOverlayPreviewReset: () =>
      set((state) => ({
        fishingOverlayPreviewResetNonce: state.fishingOverlayPreviewResetNonce + 1,
      })),
    resetFishingOverlayPosition: () =>
      set((state) => ({
        fishingOverlay: normalizeFishingOverlaySettings({
          ...state.fishingOverlay,
          position: state.fishingOverlay.uiMode === 'dynamic-island' ? 'top-center' : 'top-right',
          ...(state.fishingOverlay.placementMode === 'desktop'
            ? { desktopCustomX: undefined, desktopCustomY: undefined }
            : { customX: undefined, customY: undefined }),
        }),
        fishingOverlayPreviewResetNonce: state.fishingOverlayPreviewResetNonce + 1,
      })),

    // 主窗口置顶（Pin）设置
    windowPin: { ...defaultWindowPinSettings },
    setWindowPin: (patch) =>
      set((state) => {
        const next = normalizeWindowPinSettings({ ...state.windowPin, ...patch });
        // 只有用户真正拖动滑块才算「手动设置过透明度」；自动套用默认 80% 时
        // 调用方会显式带上 opacityCustomized，避免把自己也标成手动设置。
        if (patch.opacity !== undefined && patch.opacityCustomized === undefined) {
          next.opacityCustomized = true;
        }
        // 穿透生效且没手动调过透明度时，自动带上默认半透明。
        // 放在状态更新里而不是 effect 里：置顶那一次就带着 80% 一起下发，
        // 不会先按 100% 同步一次再纠正，避免窗口闪一下。
        if (
          next.enabled &&
          next.clickThrough &&
          !next.opacityCustomized &&
          next.opacity !== DEFAULT_PIN_CLICK_THROUGH_OPACITY
        ) {
          next.opacity = DEFAULT_PIN_CLICK_THROUGH_OPACITY;
        }
        return { windowPin: next };
      }),

    // 新用户引导
    onboardingCompleted: false,
    setOnboardingCompleted: (completed) => set({ onboardingCompleted: completed }),

    setupVersion: 0,
    setSetupVersion: (version) => set({ setupVersion: version }),
    preflightAcks: [],
    acknowledgePreflight: (id) =>
      set((state) => ({
        preflightAcks: state.preflightAcks.includes(id)
          ? state.preflightAcks
          : [...state.preflightAcks, id],
      })),

    externalNotification: defaultExternalNotificationSettings,
    setExternalNotificationDelivery: (patch) =>
      set((state) => ({
        externalNotification: {
          ...state.externalNotification,
          delivery: { ...state.externalNotification.delivery, ...patch },
        },
      })),
    addExternalNotificationConfig: (config) =>
      set((state) => ({
        externalNotification: {
          ...state.externalNotification,
          configs: [...state.externalNotification.configs, config],
        },
      })),
    updateExternalNotificationConfig: (id, config) => {
      if (!id) return;
      set((state) => ({
        externalNotification: {
          ...state.externalNotification,
          configs: state.externalNotification.configs.map((c) => (c.id === id ? config : c)),
        },
      }));
    },
    removeExternalNotificationConfig: (id, index) => {
      set((state) => {
        const configs = state.externalNotification.configs;
        let next: typeof configs | null = null;
        if (id) {
          next = configs.filter((c) => c.id !== id);
        } else if (typeof index === 'number' && index >= 0 && index < configs.length) {
          next = configs.filter((_, i) => i !== index);
        }
        if (!next) return {};
        return { externalNotification: { ...state.externalNotification, configs: next } };
      });
    },
    notificationDeliveryHistory: { generation: 0, pendingTests: new Map(), channels: {}, latest: null },
    beginNotificationDispatch: (ids, source) => {
      const history = beginDelivery(get().notificationDeliveryHistory, ids, source);
      set({ notificationDeliveryHistory: history });
      return history.generation;
    },
    finishNotificationDispatch: (generation, results, source) =>
      set((state) => ({
        notificationDeliveryHistory: finishDelivery(state.notificationDeliveryHistory, generation, results, source, Date.now()),
      })),

    // 前置动作连接延迟（默认 5 秒）
    preActionConnectDelaySec: 5,

    // 更新检查状态
    updateInfo: null,
    updateCheckLoading: false,
    showUpdateDialog: false,
    setUpdateInfo: (info) => set({ updateInfo: info }),
    setUpdateCheckLoading: (loading) => set({ updateCheckLoading: loading }),
    setShowUpdateDialog: (show) => set({ showUpdateDialog: show }),

    // 下载状态
    downloadStatus: 'idle',
    downloadProgress: null,
    downloadSavePath: null,
    downloadError: null,
    slowDownloadSince: null,
    // 每次状态变化都重置慢速计时：'downloading' 表示新一轮下载开始，其余状态表示下载已结束
    setDownloadStatus: (status) =>
      set((state) => ({
        downloadStatus: status,
        slowDownloadSince: null,
        downloadError: status === 'failed' ? state.downloadError : null,
      })),
    // 要求 downloadedSize > 0 才起算：下载开始前先写入的那条 speed 为 0 的占位进度，
    // 以及 Rust 建连/重定向期间（进度事件还没开始推送）都不应计入慢速时长
    setDownloadProgress: (progress) =>
      set((state) => ({
        downloadProgress: progress,
        slowDownloadSince:
          progress && progress.downloadedSize > 0 && progress.speed < SLOW_DOWNLOAD_SPEED_BPS
            ? (state.slowDownloadSince ?? Date.now())
            : null,
      })),
    setDownloadSavePath: (path) => set({ downloadSavePath: path }),
    setDownloadError: (error) => set({ downloadError: error }),
    resetDownloadState: () =>
      set({
        downloadStatus: 'idle',
        downloadProgress: null,
        downloadSavePath: null,
        downloadError: null,
        slowDownloadSince: null,
        installError: null,
        installFallbackDir: null,
      }),

    // 安装状态
    showInstallConfirmModal: false,
    installStatus: 'idle',
    installError: null,
    installFallbackDir: null,
    justUpdatedInfo: null,
    setShowInstallConfirmModal: (show) =>
      set({
        showInstallConfirmModal: show,
        // 打开模态框时自动关闭更新气泡
        ...(show && { showUpdateDialog: false }),
      }),
    setInstallStatus: (status) => set({ installStatus: status }),
    setInstallError: (error) => set({ installError: error }),
    setInstallFallbackDir: (dir) => set({ installFallbackDir: dir }),
    setJustUpdatedInfo: (info) => set({ justUpdatedInfo: info }),
    autoInstallPending: false,
    setAutoInstallPending: (pending) => set({ autoInstallPending: pending }),
    resetInstallState: () =>
      set({
        installStatus: 'idle',
        installError: null,
        installFallbackDir: null,
        autoInstallPending: false,
      }),

    // 最近关闭的实例
    recentlyClosed: [],

    reopenRecentlyClosed: (id) => {
      const state = get();
      const closedInstance = state.recentlyClosed.find((i) => i.id === id);
      if (!closedInstance) return null;
      if (
        isRecentlyClosedLocked(state.lockedSecrets, id) ||
        isInstanceLocked(state.lockedSecrets, id)
      ) {
        toast.warning(i18n.t('config.lockedRecentlyClosedBlocked'));
        return null;
      }

      const pi = state.projectInterface;

      const newId = generateId();
      const newInstance: Instance = {
        id: newId,
        name: closedInstance.name,
        controllerId: closedInstance.controllerId,
        resourceId: closedInstance.resourceId,
        controllerName: closedInstance.controllerName,
        resourceName: closedInstance.resourceName,
        savedDevice: closedInstance.savedDevice,
        selectedTasks: closedInstance.tasks.map((t) => ({
          id: generateId(),
          taskName: t.taskName,
          customName: t.customName,
          enabled: t.enabled,
          enabledByController: t.enabledByController ? { ...t.enabledByController } : undefined,
          optionValues: restoreOptionValuesFromConfig(t.optionValues, pi, pi?.name),
          expanded: t.expanded ?? false,
          collapsedOptions: t.collapsedOptions ? { ...t.collapsedOptions } : undefined,
        })),
        isRunning: false,
        schedulePolicies: normalizeSchedulePolicies(closedInstance),
        preActions: migratePreActions(closedInstance, 'recentlyClosed', state.lockedSecrets),
      };

      // 恢复选中的控制器和资源状态
      const newSelectedController = { ...state.selectedController };
      const newSelectedResource = { ...state.selectedResource };
      if (closedInstance.controllerName) {
        newSelectedController[newId] = closedInstance.controllerName;
      }
      if (closedInstance.resourceName) {
        newSelectedResource[newId] = closedInstance.resourceName;
      }

      set({
        instances: [...state.instances, newInstance],
        activeInstanceId: newId,
        recentlyClosed: state.recentlyClosed.filter((i) => i.id !== id),
        selectedController: newSelectedController,
        selectedResource: newSelectedResource,
      });
      if (!isTauri()) patchWebUILayout({ lastActiveInstanceId: newId });

      return newId;
    },

    removeFromRecentlyClosed: (id) =>
      set((state) => ({
        recentlyClosed: state.recentlyClosed.filter((i) => i.id !== id),
      })),

    clearRecentlyClosed: () => set({ recentlyClosed: [] }),

    // 任务运行状态（只读缓存，由 restoreBackendStates 填充）
    instanceTaskRunStatus: {},
    maaTaskIdMapping: {},
    instancePendingTaskIds: {},
    instanceCurrentTaskIndex: {},

    findMaaTaskIdBySelectedTaskId: (instanceId, selectedTaskId) => {
      const mapping = get().maaTaskIdMapping[instanceId];
      if (!mapping) return null;
      for (const [maaTaskIdStr, taskId] of Object.entries(mapping)) {
        if (taskId === selectedTaskId) {
          return Number(maaTaskIdStr);
        }
      }
      return null;
    },

    clearTaskRunStatus: (instanceId) => {
      set((state) => ({
        instanceTaskRunStatus: Object.fromEntries(
          Object.entries(state.instanceTaskRunStatus).filter(([id]) => id !== instanceId),
        ),
        maaTaskIdMapping: Object.fromEntries(
          Object.entries(state.maaTaskIdMapping).filter(([id]) => id !== instanceId),
        ),
        instancePendingTaskIds: Object.fromEntries(
          Object.entries(state.instancePendingTaskIds).filter(([id]) => id !== instanceId),
        ),
        instanceCurrentTaskIndex: Object.fromEntries(
          Object.entries(state.instanceCurrentTaskIndex).filter(([id]) => id !== instanceId),
        ),
      }));
    },

    clearControllerRuntimeState: (instanceId) => {
      get().clearLogs(instanceId);
      get().clearTaskRunStatus(instanceId);

      set((state) => {
        const trackedCtrlIds = state.instanceCtrlIds[instanceId] ?? [];
        const nextCtrlIdToName = { ...state.ctrlIdToName };
        const nextCtrlIdToType = { ...state.ctrlIdToType };

        for (const ctrlId of trackedCtrlIds) {
          delete nextCtrlIdToName[ctrlId];
          delete nextCtrlIdToType[ctrlId];
        }

        const { [instanceId]: _removedCtrlIds, ...restInstanceCtrlIds } = state.instanceCtrlIds;
        const { [instanceId]: _removedConnectionStatus, ...restConnectionStatus } =
          state.instanceConnectionStatus;
        const { [instanceId]: _removedResourceLoaded, ...restResourceLoaded } =
          state.instanceResourceLoaded;
        const { [instanceId]: _removedCurrentTaskId, ...restCurrentTaskId } =
          state.instanceCurrentTaskId;
        const { [instanceId]: _removedTaskStatus, ...restTaskStatus } = state.instanceTaskStatus;

        return {
          ctrlIdToName: nextCtrlIdToName,
          ctrlIdToType: nextCtrlIdToType,
          instanceCtrlIds: restInstanceCtrlIds,
          instanceConnectionStatus: restConnectionStatus,
          instanceResourceLoaded: restResourceLoaded,
          instanceCurrentTaskId: restCurrentTaskId,
          instanceTaskStatus: restTaskStatus,
          scheduleExecutions: Object.fromEntries(
            Object.entries(state.scheduleExecutions).filter(([id]) => id !== instanceId),
          ),
        };
      });
    },

    // 定时执行状态
    scheduleExecutions: {},

    clearScheduleExecution: (instanceId) =>
      set((state) => ({
        scheduleExecutions: Object.fromEntries(
          Object.entries(state.scheduleExecutions).filter(([id]) => id !== instanceId),
        ),
      })),

    // 日志管理
    instanceLogs: {},

    addLog: (instanceId, log) =>
      set((state) => {
        const logs = state.instanceLogs[instanceId] || [];
        const now = new Date();
        const newLog: LogEntry = {
          id: generateId(),
          timestamp: now,
          ...log,
        };

        forwardLogToStdout(log.message);

        pushLogToBackend(instanceId, {
          id: newLog.id,
          timestamp: now.toISOString(),
          type: newLog.type,
          message: newLog.message,
          html: newLog.html,
        });

        const rawLimit = Number.isFinite(state.maxLogsPerInstance)
          ? state.maxLogsPerInstance
          : DEFAULT_MAX_LOGS_PER_INSTANCE;
        const limit = Math.min(10000, Math.max(100, Math.floor(rawLimit)));
        const updatedLogs = [...logs, newLog].slice(-limit);
        const nextLogs = {
          ...state.instanceLogs,
          [instanceId]: updatedLogs,
        };
        persistRuntimeLogs(nextLogs, state.maxLogsPerInstance);
        return {
          instanceLogs: nextLogs,
        };
      }),

    clearLogs: (instanceId) => {
      clearLogsOnBackend(instanceId);
      set((state) => {
        const nextLogs = {
          ...state.instanceLogs,
          [instanceId]: [],
        };
        persistRuntimeLogs(nextLogs, state.maxLogsPerInstance);
        return {
          instanceLogs: nextLogs,
        };
      });
    },

    // 回调 ID 与名称的映射
    ctrlIdToName: {},
    ctrlIdToType: {},
    instanceCtrlIds: {},
    resIdToName: {},
    resBatchInfo: {},
    taskIdToName: {},
    entryToTaskName: {},

    registerCtrlIdName: (instanceId, ctrlId, name, type) =>
      set((state) => ({
        ctrlIdToName: { ...state.ctrlIdToName, [ctrlId]: name },
        ctrlIdToType: { ...state.ctrlIdToType, [ctrlId]: type },
        instanceCtrlIds: {
          ...state.instanceCtrlIds,
          [instanceId]: Array.from(new Set([...(state.instanceCtrlIds[instanceId] ?? []), ctrlId])),
        },
      })),

    registerResIdName: (resId, name) =>
      set((state) => ({
        resIdToName: { ...state.resIdToName, [resId]: name },
      })),

    registerResBatch: (resIds) =>
      set((state) => {
        const newBatchInfo = { ...state.resBatchInfo };
        resIds.forEach((resId, index) => {
          newBatchInfo[resId] = {
            isFirst: index === 0,
            isLast: index === resIds.length - 1,
          };
        });
        return { resBatchInfo: newBatchInfo };
      }),

    registerTaskIdName: (taskId, name) =>
      set((state) => ({
        taskIdToName: { ...state.taskIdToName, [taskId]: name },
      })),

    registerEntryTaskName: (entry, name) =>
      set((state) => ({
        entryToTaskName: { ...state.entryToTaskName, [entry]: name },
      })),

    getCtrlName: (ctrlId) => get().ctrlIdToName[ctrlId],
    getCtrlType: (ctrlId) => get().ctrlIdToType[ctrlId],
    getResName: (resId) => get().resIdToName[resId],
    getResBatchInfo: (resId) => get().resBatchInfo[resId],
  })),
);

function canPersistConfig(state: AppState): state is AppState & { projectInterface: ProjectInterface } {
  return Boolean(
    state.configPersistenceReady &&
      state.projectInterface?.name &&
      (!isTauri() || (state.dataPath && state.dataPath !== '.')),
  );
}

// 生成配置用于保存
function generateConfig(): MxuConfig {
  const state = useAppStore.getState();
  const pi = state.projectInterface;
  const isWebUI = !isTauri();
  const persistTasks = (tasks: SavedTask[]): SavedTask[] =>
    tasks.map((t) => ({
      ...t,
      optionValues: persistOptionValues(t.optionValues, pi),
    }));
  return {
    version: '1.0',
    instances: state.instances.map((inst) => ({
      id: inst.id,
      name: inst.name,
      controllerId: inst.controllerId,
      resourceId: inst.resourceId,
      controllerName: inst.controllerName,
      resourceName: inst.resourceName,
      savedDevice: inst.savedDevice,
      tasks: persistTasks(
        inst.selectedTasks.map((t) => ({
          id: t.id,
          taskName: t.taskName,
          customName: t.customName,
          enabled: t.enabled,
          enabledByController: cacheTaskEnabledForController(
            t.enabledByController,
            inst.controllerName,
            t.enabled,
          ),
          optionValues: t.optionValues,
          expanded: t.expanded,
          collapsedOptions: t.collapsedOptions,
        })),
      ),
      schedulePolicies: inst.schedulePolicies,
      preActions: inst.preActions ?? (isWebUI ? [] : undefined),
    })),
    // WebUI 模式下保留后端原始的外观 & 布局设置，避免覆盖桌面端偏好
    ...(() => {
      const ba = isWebUI ? getBackendAppearance() : undefined;
      const bl = isWebUI ? getBackendLayout() : undefined;
      return {
        settings: {
          theme: ba?.theme ?? state.theme,
          accentColor: ba?.accentColor ?? state.accentColor,
          language: ba?.language ?? state.language,
          backgroundImage: ba?.backgroundImage ?? state.backgroundImage,
          backgroundOpacity: ba?.backgroundOpacity ?? state.backgroundOpacity,
          confirmBeforeDelete: state.confirmBeforeDelete,
          interfaceMotionEnabled: state.interfaceMotionEnabled,
          aggregatorSource: state.aggregatorSource,
          maxLogsPerInstance: state.maxLogsPerInstance,
          autoClearLogsOnLaunch: state.autoClearLogsOnLaunch,
          logRetentionDays: state.logRetentionDays,
          logRetentionConfigured: state.logRetentionConfigured,
          lastLogCleanupAt: state.lastLogCleanupAt,
          lastCacheCleanupAt: state.lastCacheCleanupAt,
          helpImproveSoftware: state.helpImproveSoftware,
          helpImproveUsageTelemetry: state.helpImproveUsageTelemetry,
          helpImproveCoastalSamples: state.helpImproveCoastalSamples,
          windowSize: bl?.windowSize ?? state.windowSize,
          windowPosition: bl?.windowPosition ?? state.windowPosition,
          showOptionPreview: bl?.showOptionPreview ?? state.showOptionPreview,
          sidePanelExpanded: bl?.sidePanelExpanded ?? state.sidePanelExpanded,
          rightPanelWidth: bl?.rightPanelWidth ?? state.rightPanelWidth,
          rightPanelCollapsed: bl?.rightPanelCollapsed ?? state.rightPanelCollapsed,
          addTaskPanelHeight: bl?.addTaskPanelHeight ?? state.addTaskPanelHeight,
          connectionPanelExpanded: bl?.connectionPanelExpanded ?? state.connectionPanelExpanded,
          screenshotPanelExpanded: bl?.screenshotPanelExpanded,
          screenshotFrameRate: bl?.screenshotFrameRate,
          // 只持久化非敏感元数据；完整 CDK/PAT 存放在操作系统凭据库。
          // 这里使用白名单复制，确保旧版 cdk/cdkEncrypted/githubPat/... 不会回流。
          mirrorChyan: persistableMirrorChyanSettings(state.mirrorChyanSettings),
          proxy: state.proxySettings,
          welcomeShownHash: state.welcomeShownHash,
          devMode: state.devMode,
          debugOverlay: state.debugOverlay,
          tcpCompatMode: state.tcpCompatMode,
          explorationEnabled: state.explorationEnabled,
          exploration: state.explorationSettings,
          allowLanHttp: state.allowLanAccess,
          webServerEnabled: state.webServerEnabled,
          webServerPort: state.webServerPort,
          autoStartInstanceId: state.autoStartInstanceId,
          autoRunOnLaunch: state.autoRunOnLaunch,
          autoStartRemovedInstanceName: state.autoStartRemovedInstanceName,
          minimizeToTray: state.minimizeToTray,
          releaseWindowWhenIdle: state.releaseWindowWhenIdle,
          multiAccountStats: state.multiAccountStats,
          hdrCaptureMode: state.hdrCaptureMode,
          hdrBrightness: state.hdrBrightness,
          fishingOverlay: state.fishingOverlay,
          windowPinClickThrough: state.windowPin.clickThrough,
          onboardingCompleted: state.onboardingCompleted,
          setupVersion: state.setupVersion,
          preflightAcks: state.preflightAcks,
          externalNotification: serializeExternalNotificationSettings(state.externalNotification, state.lockedSecrets),
          preActionConnectDelaySec: state.preActionConnectDelaySec,
          hotkeys: state.hotkeys,
          minimap: state.minimapSettings,
        },
        customAccents: ba?.customAccents ?? state.customAccents,
      };
    })(),
    globalOptionValues: persistOptionValues(state.globalOptionValues, pi),
    recentlyClosed: state.recentlyClosed.map((rc) => ({
      ...rc,
      tasks: persistTasks(rc.tasks),
    })),
    interfaceTaskSnapshot: state.projectInterface?.task.map((t) => t.name) || [],
    newTaskNames: state.newTaskNames,
    lastActiveInstanceId: (() => {
      if (isWebUI) {
        const backendActiveId = getBackendLayout()?.lastActiveInstanceId;
        if (backendActiveId && state.instances.some((i) => i.id === backendActiveId)) {
          return backendActiveId;
        }
      }
      return state.activeInstanceId || undefined;
    })(),
    // 保存预设初始化标记
    presetInitialized: state.presetInitialized || undefined,
    nikkiPresetVersion: state.nikkiPresetVersion || undefined,
  };
}

function reloadAfterSecretChange(generation: number, expected: string) {
  return refreshConfiguration((config, status) => {
    if (generation !== _configPersistenceGeneration || JSON.stringify(generateConfig()) !== expected) {
      return false;
    }
    const state = useAppStore.getState();
    state.setLockedSecretStatus({ lockedSecrets: status.lockedSecrets, storeError: status.storeError });
    state.importConfig(config, { preserveLocalState: true });
    return true;
  });
}

async function drainConfigSaveQueue(): Promise<boolean> {
  let lastSaved = true;
  let lastFailedSnapshot: string | null = null;
  while (true) {
    _queuedImmediateFlush = false;
    const state = useAppStore.getState();
    if (!canPersistConfig(state)) {
      break;
    }
    const config = generateConfig();
    const serialized = JSON.stringify(config);
    // 上传快照里旧版无 id 渠道的数组下标就是落盘后的新下标；保存成功后据此重映射合成键。
    // 只记录真正发生变化的映射，避免每次保存都写回相同的对象。
    const uploadedChannels = config.settings.externalNotification?.configs ?? [];
    const legacyIdRemap = new Map<string, string>();
    for (const [index, channel] of uploadedChannels.entries()) {
      if (parseLegacyChannelIndex(channel.id) === undefined) continue;
      const nextId = makeLegacyChannelId(index);
      if (nextId !== channel.id) legacyIdRemap.set(channel.id, nextId);
    }
    const legacyIdRemapChanged = legacyIdRemap.size > 0;
    if (serialized === _lastPersistedConfigJson) {
      break;
    }
    if (serialized === lastFailedSnapshot) {
      return false;
    }
    const hadLockedBeforeSave = state.lockedSecrets.length > 0;
    const hadStoreErrorBeforeSave = Boolean(state.secretStoreError);
    const generation = _configPersistenceGeneration;
    const rawRes = await saveConfig(state.dataPath, config, state.projectInterface.name);
    const res =
      rawRes && typeof rawRes === 'object'
        ? rawRes
        : { ok: rawRes !== false };
    if (!res.ok) {
      lastSaved = false;
      lastFailedSnapshot = serialized;
      if (
        res.errorKind === 'mixedKeyRejected' ||
        res.errorKind === 'lockedDeleteForbidden' ||
        res.errorKind === 'staleDegradedView'
      ) {
        if (res.errorKind === 'lockedDeleteForbidden') {
          toast.error(i18n.t('config.lockedDeleteForbidden'));
        } else if (res.errorKind === 'mixedKeyRejected') {
          toast.error(i18n.t('config.lockedMixedKeyRejected'));
        }
        try {
          if (!await reloadAfterSecretChange(generation, serialized)) return false;
          if (res.errorKind === 'staleDegradedView') {
            toast.info(i18n.t('config.staleDegradedViewReloaded'));
          }
        } catch (reloadErr) {
          loggers.config.warn('保存被锁定守卫拒绝后回滚配置失败:', reloadErr);
          if (res.errorKind === 'staleDegradedView') {
            toast.error(i18n.t('config.loadFailed'));
          }
        }
        return false;
      }
      // 若在途期间已有新修改/立即刷盘排队，继续循环排空最新快照；
      // 同一份失败快照会由上方的 `serialized === lastFailedSnapshot` 拦住，避免无限死循环重试。
      if (!_queuedImmediateFlush) {
        return false;
      }
      continue;
    }
    lastFailedSnapshot = null;
    const exitedDegraded =
      res.lockedSecrets !== undefined &&
      ((hadLockedBeforeSave && res.lockedSecrets.length === 0) ||
        (hadStoreErrorBeforeSave && !res.storeError));
    if (res.lockedSecrets !== undefined && generation === _configPersistenceGeneration) {
      const latestState = useAppStore.getState();
      // 退出降级模式时等待重载成功后再清空锁定态，避免重载失败却误判已退出降级。
      if (!exitedDegraded) {
        latestState.setLockedSecretStatus({
          lockedSecrets: res.lockedSecrets,
          storeError: res.storeError ?? null,
        });
      }
      // 保存后磁盘数组顺序即新的运行期下标：按上传快照重映射旧版无 id 渠道的合成键，
      // 否则删除前序渠道后下一次保存会按旧下标匹配，导致锁定状态/密文错位。
      if (legacyIdRemapChanged) {
        latestState.applyLegacyChannelIdRemap(legacyIdRemap);
        // 基准快照只能用「本次上传的快照 + 新合成键」，不能用 live state：
        // 保存请求在途期间用户可能已经产生新的编辑，否则会被误判为已落盘而丢失。
        for (const [index, channel] of uploadedChannels.entries()) {
          if (parseLegacyChannelIndex(channel.id) !== undefined) {
            channel.id = makeLegacyChannelId(index);
          }
        }
      }
    }
    if (generation === _configPersistenceGeneration) {
      _lastPersistedConfigJson =
        legacyIdRemapChanged && res.lockedSecrets !== undefined
          ? JSON.stringify(config)
          : serialized;
      if (exitedDegraded) {
        try {
          await reloadAfterSecretChange(generation, _lastPersistedConfigJson);
        } catch (reloadErr) {
          loggers.config.warn('退出降级模式后重载配置失败:', reloadErr);
        }
      }
    }
    lastSaved = true;
    // 普通防抖保存写完后退出，让后续高频改动继续走 500ms 防抖；
    // 若在途期间收到显式 flush 请求，则继续循环一次合并落盘最新快照。
    if (!_queuedImmediateFlush) {
      break;
    }
  }
  return lastSaved;
}

function persistConfigIfDirty(
  _state: AppState & { projectInterface: ProjectInterface },
  options?: { immediate?: boolean },
): Promise<boolean> {
  if (_activeConfigSave) {
    if (options?.immediate) {
      _queuedImmediateFlush = true;
    }
    return _activeConfigSave;
  }
  const run = drainConfigSaveQueue().finally(() => {
    if (_activeConfigSave === run) {
      _activeConfigSave = null;
      _queuedImmediateFlush = false;
    }
  });
  _activeConfigSave = run;
  return run;
}

// 防抖保存配置
function debouncedSaveConfig() {
  if (saveTimeout) {
    clearTimeout(saveTimeout);
  }
  saveTimeout = setTimeout(() => {
    saveTimeout = null;
    const state = useAppStore.getState();
    // 仅在初始化完成后持久化，避免启动早期误覆盖用户配置
    if (!canPersistConfig(state)) return;

    void persistConfigIfDirty(state, { immediate: true });
  }, 500);
}

useAppStore.subscribe(
  (state) => state.configPersistenceReady,
  (ready) => {
    if (!ready) {
      if (saveTimeout) {
        clearTimeout(saveTimeout);
        saveTimeout = null;
      }
      _configPersistenceGeneration++;
      _queuedImmediateFlush = false;
      _lastPersistedConfigJson = null;
    }
  },
);

// 页面记忆：浏览器 Web 端把根页面记入 sessionStorage，仅同一标签页 F5 刷新后恢复；
// 桌面 Tauri 端与关闭重开标签页不持久化，始终回到默认主界面。
useAppStore.subscribe(
  (state) => state.currentPage,
  (page) => saveLastPage(page),
);

// 订阅需要保存的状态变化
// WebUI 模式下外观、布局及当前选中的 Tab 已独立存 localStorage，不参与 config 保存订阅
useAppStore.subscribe(
  (state) => {
    const isWebUI = !isTauri();
    return {
      instances: state.instances,
      globalOptionValues: state.globalOptionValues,
      ...(!isWebUI && {
        activeInstanceId: state.activeInstanceId,
        theme: state.theme,
        accentColor: state.accentColor,
        language: state.language,
        backgroundImage: state.backgroundImage,
        backgroundOpacity: state.backgroundOpacity,
        customAccents: state.customAccents,
        windowSize: state.windowSize,
        windowPosition: state.windowPosition,
        showOptionPreview: state.showOptionPreview,
        sidePanelExpanded: state.sidePanelExpanded,
        rightPanelWidth: state.rightPanelWidth,
        rightPanelCollapsed: state.rightPanelCollapsed,
        addTaskPanelHeight: state.addTaskPanelHeight,
        connectionPanelExpanded: state.connectionPanelExpanded,
      }),
      confirmBeforeDelete: state.confirmBeforeDelete,
      interfaceMotionEnabled: state.interfaceMotionEnabled,
      aggregatorSource: state.aggregatorSource,
      maxLogsPerInstance: state.maxLogsPerInstance,
      autoClearLogsOnLaunch: state.autoClearLogsOnLaunch,
      logRetentionDays: state.logRetentionDays,
      logRetentionConfigured: state.logRetentionConfigured,
      lastLogCleanupAt: state.lastLogCleanupAt,
      lastCacheCleanupAt: state.lastCacheCleanupAt,
      helpImproveSoftware: state.helpImproveSoftware,
      helpImproveUsageTelemetry: state.helpImproveUsageTelemetry,
      helpImproveCoastalSamples: state.helpImproveCoastalSamples,
      // Credential metadata is already persisted by the host.
      channel: state.mirrorChyanSettings.channel,
      autoUpdate: state.mirrorChyanSettings.autoUpdate,
      autoCheckIntervalMinutes: state.mirrorChyanSettings.autoCheckIntervalMinutes,
      customMirrors: state.mirrorChyanSettings.customMirrors,
      customMirrorsOnly: state.mirrorChyanSettings.customMirrorsOnly,
      proxySettings: state.proxySettings,
      welcomeShownHash: state.welcomeShownHash,
      devMode: state.devMode,
      debugOverlay: state.debugOverlay,
      tcpCompatMode: state.tcpCompatMode,
      explorationEnabled: state.explorationEnabled,
      explorationSettings: state.explorationSettings,
      allowLanAccess: state.allowLanAccess,
      webServerEnabled: state.webServerEnabled,
      webServerPort: state.webServerPort,
      autoStartInstanceId: state.autoStartInstanceId,
      autoRunOnLaunch: state.autoRunOnLaunch,
      autoStartRemovedInstanceName: state.autoStartRemovedInstanceName,
      minimizeToTray: state.minimizeToTray,
      releaseWindowWhenIdle: state.releaseWindowWhenIdle,
      multiAccountStats: state.multiAccountStats,
      hdrCaptureMode: state.hdrCaptureMode,
      hdrBrightness: state.hdrBrightness,
      fishingOverlay: state.fishingOverlay,
      // 置顶与透明度是运行期状态，不参与持久化；只订阅穿透开关这一个布尔值，
      // 拖动透明度滑块不会触发无谓的防抖保存。
      windowPinClickThrough: state.windowPin.clickThrough,
      onboardingCompleted: state.onboardingCompleted,
      setupVersion: state.setupVersion,
      preflightAcks: state.preflightAcks,
      externalNotification: state.externalNotification,
      hotkeys: state.hotkeys,
      minimapSettings: state.minimapSettings,
      recentlyClosed: state.recentlyClosed,
      newTaskNames: state.newTaskNames,
      presetInitialized: state.presetInitialized,
      nikkiPresetVersion: state.nikkiPresetVersion,
    };
  },
  () => {
    if (_isImportingConfig) return;
    debouncedSaveConfig();
  },
  { equalityFn: shallow },
);

/**
 * 当前是否存在防抖窗口内尚未落盘的有效配置改动，或已有异步保存正在落盘途中
 * （排除仅 isRunning 等非持久化变动）。
 */
export function hasPendingConfigSave(): boolean {
  if (_activeConfigSave !== null) return true;
  if (!saveTimeout) return false;
  const state = useAppStore.getState();
  if (!canPersistConfig(state)) return false;
  return JSON.stringify(generateConfig()) !== _lastPersistedConfigJson;
}

/**
 * 取消待执行的防抖定时器并返回待落盘的脏配置快照；无待保存脏改动时返回 null。
 * 供浏览器 beforeunload 使用，避免无改动刷新/关闭网页时覆盖后端配置。
 */
export function flushPendingConfig(): MxuConfig | null {
  if (!saveTimeout && _activeConfigSave === null) return null;
  if (saveTimeout) {
    clearTimeout(saveTimeout);
    saveTimeout = null;
  }
  const state = useAppStore.getState();
  if (!canPersistConfig(state)) return null;
  const config = generateConfig();
  const serialized = JSON.stringify(config);
  if (serialized === _lastPersistedConfigJson) return null;
  _lastPersistedConfigJson = serialized;
  return config;
}

/**
 * 立即将当前状态序列化为 MxuConfig（不触发防抖保存）。
 * 供需要同步获取完整快照的场景使用。
 * 返回 null 表示当前状态不满足保存条件。
 */
export function flushConfig(): MxuConfig | null {
  const state = useAppStore.getState();
  if (!state.configPersistenceReady) return null;
  if (!state.projectInterface?.name) return null;
  return generateConfig();
}

/**
 * 在写入/删除系统凭据前把尚未落盘的防抖配置与在途写盘全部同步到后端，
 * 避免 Rust 侧基于旧内存快照写回配置时覆盖刚刚修改的其他设置。
 */
async function flushPendingConfigBeforeCredentialChange(): Promise<void> {
  if (!saveTimeout && _activeConfigSave === null) return;
  if (saveTimeout) {
    clearTimeout(saveTimeout);
    saveTimeout = null;
  }
  const state = useAppStore.getState();
  if (!canPersistConfig(state)) {
    if (_activeConfigSave) {
      await _activeConfigSave;
    }
    return;
  }
  await persistConfigIfDirty(state, { immediate: true });
}

/**
 * 取消待执行的防抖保存并立即执行一次保存（仅在存在未落盘脏改动时写入）。
 * 供 beforeunload 等需要确保最新状态落盘的场景使用。
 */
export function flushSaveConfig(): void {
  if (saveTimeout) {
    clearTimeout(saveTimeout);
    saveTimeout = null;
  }
  const state = useAppStore.getState();
  if (!canPersistConfig(state)) return;
  void persistConfigIfDirty(state, { immediate: true });
}

/**
 * 取消待执行的防抖保存并等待本次配置（含已在途写盘）全部落盘完成。
 * 供重启前使用，避免刚修改的端口等设置在 500ms 防抖窗口或异步写盘途中被进程退出打断。
 */
export async function flushSaveConfigAsync(): Promise<void> {
  if (saveTimeout) {
    clearTimeout(saveTimeout);
    saveTimeout = null;
  }
  const state = useAppStore.getState();
  if (!canPersistConfig(state)) {
    if (_activeConfigSave) {
      await _activeConfigSave;
    }
    return;
  }
  if (!(await persistConfigIfDirty(state, { immediate: true }))) {
    throw new Error('Failed to persist host configuration');
  }
}
