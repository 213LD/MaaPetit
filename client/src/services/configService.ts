import type { MxuConfig } from '@/types/config';
import { defaultConfig, isValidMxuConfig } from '@/types/config';
import { loggers } from '@/utils/logger';
import { parseJsonc, parseJsoncStrict } from '@/utils/jsonc';
import { joinPath, isTauri, getCacheDir } from '@/utils/paths';
import { apiGet, apiPut } from '@/utils/backendApi';
import {
  parseSecretErrorKindFromMessage,
  stripSecretErrorPrefix,
  type LockedSecretEntry,
  type OpenConfigResponse,
  type SaveConfigResult,
  type SecretErrorKind,
  type SecretLockStatus,
} from '@/utils/lockedSecrets';

const log = loggers.config;

/**
 * 追踪由本客户端发起的 config 保存次数。
 * 后端保存配置后会双通道广播 ConfigChanged（WS + Tauri 事件），所有客户端都会收到，
 * 用此计数器让发起方跳过自己触发的 config-changed 事件，避免 importConfig 重置 UI 状态。
 */
let _pendingSelfSaves = 0;

export function markSelfSave(): void {
  _pendingSelfSaves++;
}

export function consumeSelfSave(): boolean {
  if (_pendingSelfSaves > 0) {
    _pendingSelfSaves--;
    return true;
  }
  return false;
}

// 配置文件子目录
const CONFIG_DIR = 'config';
const BACKUP_SUBDIR = 'config_backup';
/** 同一目标配置路径的串行写入队列，防止并发保存互踩临时文件或旧快照反盖新配置 */
const _saveQueues = new Map<string, Promise<unknown>>();
/**
 * 备份池保留份数。
 *
 * 按份数而非按天数裁剪：按天数会在长期不使用后把备份池清空到 0 份，
 * 而自愈完全依赖这个池里还有候选可用。
 */
const BACKUP_KEEP_COUNT = 10;

/**
 * 配置备份里不能保留 MirrorChyan CDK / GitHub Token（明文、可逆密文或末四位），
 * 否则用户清空凭据后仍可能从历史备份里恢复出来。
 * 完整凭据由 Rust `CredentialService` 存入操作系统凭据库，备份只保留普通设置。
 */
const CREDENTIAL_BACKUP_KEYS = new Set([
  'cdk',
  'cdkEncrypted',
  'cdkLast4',
  'cdkConfigured',
  'githubPat',
  'githubPatEncrypted',
  'githubPatLast4',
  'githubPatConfigured',
]);

function stripCredentialFields(value: unknown, parent = ''): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) {
      if (stripCredentialFields(item, parent)) changed = true;
    }
    return changed;
  }
  if (!value || typeof value !== 'object') return false;

  let changed = false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const field = record[key];
    const emptyString = field === '';
    const protectedValue = typeof field === 'string' && field.startsWith('enc:v2:');
    const sensitive =
      parent === 'encryptedValues' ||
      ['appSecret', 'headers', 'body', 'args'].includes(key) ||
      (key === 'url' && (parent !== 'proxy' || String(field).includes('@')));
    if (key === 'externalNotification' && field && typeof field === 'object') {
      const notification = field as Record<string, unknown>;
      if (Array.isArray(notification.configs)) {
        const kept = notification.configs.filter((channel) => channel?.type !== 'legacyWebhook');
        if (kept.length !== notification.configs.length) {
          notification.configs = kept;
          if (!kept.length && notification.delivery && typeof notification.delivery === 'object') {
            Object.assign(notification.delivery, { enable: false });
          }
          changed = true;
        }
      }
    }
    if (
      key === 'runResultWebhook'
      || CREDENTIAL_BACKUP_KEYS.has(key)
      || (sensitive && !emptyString && !protectedValue)
    ) {
      delete record[key];
      changed = true;
    } else if (stripCredentialFields(record[key], key)) {
      changed = true;
    }
  }
  return changed;
}

/**
 * 返回脱敏后的备份 JSON；无法解析（包括 JSONC 解析失败）时返回 null。
 *
 * 调用方必须把 null 视为“不能安全脱敏”，跳过该备份的写入/保留，而不是把
 * 原始内容写回备份池——否则含注释的旧配置可能把 CDK/PAT 原样带进备份。
 */
export function sanitizeCredentialBackup(content: string): string | null {
  let parsed: unknown;
  try {
    parsed = parseJsoncStrict(content, 'config backup');
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  stripCredentialFields(parsed);
  // 重新序列化而不是返回原文：原文里的 JSONC 注释同样可能夹带 CDK/PAT，
  // 备份只需要配置值，不需要注释。
  return JSON.stringify(parsed, null, 2);
}

/**
 * 清理备份池中已有的凭据字段。启动时和保存配置后各执行一次，
 * 覆盖旧版本留下的明文/密文备份，以及用户刚清空凭据的场景。
 */
export async function scrubCredentialFieldsFromBackups(projectName?: string): Promise<void> {
  if (!isTauri()) return;

  try {
    const backups = await listBackupsNewestFirst(projectName);
    if (backups.length === 0) return;

    const { readTextFile, writeTextFile } = await import('@tauri-apps/plugin-fs');
    for (const backup of backups) {
      try {
        const content = await readTextFile(backup.path);
        const sanitized = sanitizeCredentialBackup(content);
        if (sanitized === null) {
          log.warn(`备份配置无法安全脱敏，跳过清理: ${backup.name}`);
          continue;
        }
        if (sanitized !== content) {
          await writeTextFile(backup.path, sanitized);
          log.info(`已清理备份中的凭据字段: ${backup.name}`);
        }
      } catch (err) {
        log.warn(`清理备份失败（忽略）: ${backup.path}`, err);
      }
    }
  } catch (err) {
    // 清理失败不能阻止配置加载或保存
    log.warn('清理配置备份中的凭据字段失败（忽略）:', err);
  }
}

/** 配置损坏后的自愈结果，供 UI 提示用户 */
export interface ConfigRecoveryNotice {
  kind: 'restored' | 'reset';
  /** kind 为 restored 时，被采用的那份备份的时间（用于展示） */
  backupTime?: string;
}

/**
 * 判断读到的配置内容是否已损坏。
 *
 * 断电 / 蓝屏后 NTFS 会保留文件长度但把数据读成全 0（文件大小走 journal 落了盘，
 * 数据没落盘）。NUL 是合法 UTF-8，`readTextFile` 不会失败，`parseJsonc` 也只打警告，
 * 所以这种「等长全零」必须显式识别出来。
 */
function isCorruptContent(content: string): boolean {
  return content.replace(/[\0\s]/g, '') === '';
}

/** 生成配置文件名 */
function getConfigFileName(projectName?: string): string {
  return projectName ? `mxu-${projectName}.json` : 'mxu.json';
}

/** 获取配置文件完整路径（同步版本，用于已知 dataPath 的场景） */
function getConfigPathSync(dataPath: string, projectName?: string): string {
  return joinPath(dataPath || '.', CONFIG_DIR, getConfigFileName(projectName));
}

/**
 * 从文件加载配置
 * @param basePath 基础路径（exe 所在目录）
 * @param projectName 项目名称（来自 interface.json 的 name 字段）
 */
function parseWebApiError(err: unknown): { errorKind?: SecretErrorKind; errorMessage?: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const idx = raw.indexOf('{');
  if (idx >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(idx)) as {
        error?: string;
        errorKind?: SecretErrorKind;
      };
      return {
        errorKind: parsed.errorKind,
        errorMessage: parsed.error,
      };
    } catch {
      // ignore non-JSON tail
    }
  }
  return { errorMessage: raw };
}

export async function loadConfig(
  basePath: string,
  projectName?: string,
  options?: { allowFallback?: boolean },
): Promise<OpenConfigResponse> {
  const allowFallback = options?.allowFallback !== false;
  if (isTauri()) {
    // 旧版本备份可能含明文或可逆的 CDK / GitHub Token；启动时先清理，避免恢复时带回来。
    await scrubCredentialFieldsFromBackups(projectName);

    const { invoke } = await import('@tauri-apps/api/core');
    const opened = await invoke<OpenConfigResponse>('load_desktop_config');
    if (opened && isValidMxuConfig(opened.config)) {
      log.info('配置加载成功（桌面端后端权威快照）');
      return {
        config: opened.config,
        lockedSecrets: Array.isArray(opened.lockedSecrets) ? opened.lockedSecrets : [],
        storeError: opened.storeError ?? null,
      };
    }
    throw new Error('配置读取失败，请检查原文件、备份和系统凭据库');
  } else {
    // 浏览器环境：并发从后端 HTTP API 获取权威配置与锁定状态
    try {
      const [config, status] = await Promise.all([
        apiGet<MxuConfig>('/config'),
        apiGet<SecretLockStatus>('/config/secret-status').catch(
          (): SecretLockStatus => ({ lockedSecrets: [], storeError: null }),
        ),
      ]);
      if (isValidMxuConfig(config)) {
        log.info('配置加载成功（后端 HTTP API）');
        return {
          config,
          lockedSecrets: Array.isArray(status?.lockedSecrets) ? status.lockedSecrets : [],
          storeError: status?.storeError ?? null,
        };
      }
    } catch (err) {
      // API 不可用：严格模式下直接失败，避免把默认配置误当成后端快照
      if (!allowFallback) throw err instanceof Error ? err : new Error(String(err));
    }

    if (!allowFallback) {
      throw new Error('配置读取失败，请检查原文件、备份和系统凭据库');
    }

    // 回退：尝试从 public 目录加载（纯前端开发预览模式）
    try {
      const fileName = getConfigFileName(projectName);
      const fetchPath =
        basePath === '' ? `/${CONFIG_DIR}/${fileName}` : `${basePath}/${CONFIG_DIR}/${fileName}`;
      const response = await fetch(fetchPath);
      if (response.ok) {
        const contentType = response.headers.get('content-type');
        if (contentType?.includes('application/json')) {
          const content = await response.text();
          const config = parseJsonc<MxuConfig>(content, fetchPath);
          if (isValidMxuConfig(config)) {
            log.info('配置加载成功（浏览器环境静态文件）');
            return { config, lockedSecrets: [], storeError: null };
          }
        }
      }
    } catch {
      // 浏览器环境加载失败是正常的
    }
  }

  return { config: defaultConfig, lockedSecrets: [], storeError: null };
}

/**
 * 保存配置到文件（同一目标路径自动串行化，避免并发保存互踩临时文件或旧快照反盖新配置）
 * @param basePath 基础路径（exe 所在目录）
 * @param config 配置对象
 * @param projectName 项目名称（来自 interface.json 的 name 字段）
 */
function enqueueConfigOp<T>(queueKey: string, run: () => Promise<T>): Promise<T> {
  const prev = _saveQueues.get(queueKey) ?? Promise.resolve();
  const current = prev.catch(() => undefined).then(run);
  const settled = current.catch(() => undefined).finally(() => {
    if (_saveQueues.get(queueKey) === settled) {
      _saveQueues.delete(queueKey);
    }
  });
  _saveQueues.set(queueKey, settled);
  return current;
}

export function saveConfig(
  basePath: string,
  config: MxuConfig,
  projectName?: string,
): Promise<SaveConfigResult> {
  const queueKey = isTauri()
    ? `tauri:${getConfigPathSync(basePath, projectName)}`
    : `web:${projectName ?? ''}`;
  return enqueueConfigOp(queueKey, () => saveConfigInternal(config));
}

async function saveConfigInternal(config: MxuConfig): Promise<SaveConfigResult> {
  if (!isTauri()) {
    // WebUI 只向后端保存，失败后保留脏状态。
    try {
      markSelfSave();
      const res = await apiPut<{
        ok: boolean;
        lockedSecrets?: LockedSecretEntry[];
        storeError?: string | null;
      }>('/config', config);
      log.debug('配置已通过后端 API 保存');
      return {
        ok: true,
        lockedSecrets: Array.isArray(res?.lockedSecrets) ? res.lockedSecrets : undefined,
        storeError: res?.storeError ?? null,
      };
    } catch (err) {
      consumeSelfSave();
      const parsed = parseWebApiError(err);
      log.warn('配置保存失败:', parsed.errorMessage ?? err);
      return {
        ok: false,
        errorKind: parsed.errorKind,
        errorMessage: parsed.errorMessage,
      };
    }
  }

  markSelfSave();
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const status = await invoke<SecretLockStatus | null>('save_desktop_config', { config });
    return {
      ok: true,
      lockedSecrets: Array.isArray(status?.lockedSecrets) ? status.lockedSecrets : [],
      storeError: status?.storeError ?? null,
    };
  } catch (err) {
    consumeSelfSave();
    const raw = err instanceof Error ? err.message : String(err);
    const errorKind = parseSecretErrorKindFromMessage(raw);
    const errorMessage = stripSecretErrorPrefix(raw);
    log.error('保存配置文件失败:', err);
    return {
      ok: false,
      errorKind,
      errorMessage,
    };
  }
}

/** 桌面端显式重置当前账户无法解密的锁定敏感字段（与 saveConfig 共用串行队列） */
export function resetLockedConfigSecrets(
  basePath?: string,
  projectName?: string,
): Promise<OpenConfigResponse> {
  if (!isTauri()) {
    return Promise.reject(new Error('仅桌面端支持重置已锁定的加密配置'));
  }
  const run = async (): Promise<OpenConfigResponse> => {
    markSelfSave();
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const opened = await invoke<OpenConfigResponse>('reset_locked_config_secrets');
      return {
        config: opened.config,
        lockedSecrets: Array.isArray(opened.lockedSecrets) ? opened.lockedSecrets : [],
        storeError: opened.storeError ?? null,
      };
    } catch (err) {
      consumeSelfSave();
      throw err;
    }
  };
  if (!basePath) {
    return run();
  }
  const queueKey = `tauri:${getConfigPathSync(basePath, projectName)}`;
  return enqueueConfigOp(queueKey, run);
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function parseTimestampFromFilename(filename: string): Date | null {
  const match = filename.match(/(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.json$/);
  if (!match) return null;
  return new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
}

interface BackupEntry {
  name: string;
  path: string;
  time: Date;
}

/** 备份文件名前缀，例如 mxu-MaaEnd- */
function getBackupPrefix(projectName?: string): string {
  return `${getConfigFileName(projectName).replace(/\.json$/, '')}-`;
}

async function getBackupDir(): Promise<string> {
  return joinPath(await getCacheDir(), BACKUP_SUBDIR);
}

/** 从备份文件名解析同秒唯一后缀（基准文件返回 0）。 */
export function parseBackupSuffix(filename: string): number {
  // 只把「时间戳之后的 -N」当作后缀；否则基准文件名的秒字段会被误当成后缀
  const match = /-\d{8}-\d{6}-(\d+)\.json$/.exec(filename);
  return match ? Number.parseInt(match[1], 10) : 0;
}

/** 列出该项目的所有备份，按时间从新到旧排序 */
async function listBackupsNewestFirst(projectName?: string): Promise<BackupEntry[]> {
  const { exists, readDir } = await import('@tauri-apps/plugin-fs');

  const backupDir = await getBackupDir();
  if (!(await exists(backupDir))) return [];

  const prefix = getBackupPrefix(projectName);
  const entries = await readDir(backupDir);
  const backups: BackupEntry[] = [];

  for (const entry of entries) {
    if (!entry.name || entry.isDirectory) continue;
    if (!entry.name.startsWith(prefix)) continue;
    const time = parseTimestampFromFilename(entry.name);
    if (!time) continue;
    backups.push({ name: entry.name, path: joinPath(backupDir, entry.name), time });
  }

  backups.sort(
    (a, b) =>
      b.time.getTime() - a.time.getTime() ||
      parseBackupSuffix(b.name) - parseBackupSuffix(a.name) ||
      b.name.localeCompare(a.name),
  );
  return backups;
}

/** 把内容写入备份池，返回备份文件名；无法安全脱敏时返回 null 并跳过。 */
async function writeBackup(content: string, projectName?: string): Promise<string | null> {
  const { exists, writeTextFile, mkdir } = await import('@tauri-apps/plugin-fs');

  const sanitized = sanitizeCredentialBackup(content);
  if (sanitized === null) {
    log.warn('旧配置无法按 JSONC 安全脱敏，跳过本次备份');
    return null;
  }

  const backupDir = await getBackupDir();
  if (!(await exists(backupDir))) {
    await mkdir(backupDir, { recursive: true });
  }

  const backupFileName = `${getBackupPrefix(projectName)}${formatTimestamp(new Date())}.json`;
  await writeTextFile(joinPath(backupDir, backupFileName), sanitized);
  return backupFileName;
}

/** 按份数裁剪备份池，只保留最近 BACKUP_KEEP_COUNT 份 */
async function pruneBackups(projectName?: string): Promise<void> {
  const backups = await listBackupsNewestFirst(projectName);
  if (backups.length <= BACKUP_KEEP_COUNT) return;

  const { remove } = await import('@tauri-apps/plugin-fs');
  for (const stale of backups.slice(BACKUP_KEEP_COUNT)) {
    try {
      await remove(stale.path);
      log.info(`已删除旧备份: ${stale.name}`);
    } catch (err) {
      log.warn(`删除旧备份失败: ${stale.path}`, err);
    }
  }
}

/**
 * 在更新前备份配置文件到 cache/config_backup/。
 *
 * 更新是高风险操作，这里不受滚动备份的 1 天间隔限制，每次都写；
 * 多出来的同日条目由按份数裁剪消化。
 */
export async function backupConfigBeforeUpdate(
  basePath: string,
  projectName?: string,
): Promise<void> {
  if (!isTauri()) return;

  const configPath = getConfigPathSync(basePath, projectName);

  try {
    const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');

    if (!(await exists(configPath))) {
      log.info('配置文件不存在，跳过备份');
      return;
    }

    const content = await readTextFile(configPath);
    if (isCorruptContent(content)) {
      log.warn('当前配置文件已损坏，跳过更新前备份');
      return;
    }

    const backupFileName = await writeBackup(content, projectName);
    if (!backupFileName) return;
    log.info(`配置文件已备份: ${backupFileName}`);

    await pruneBackups(projectName);
  } catch (error) {
    log.warn('备份配置文件失败（不影响更新流程）:', error);
  }
}
