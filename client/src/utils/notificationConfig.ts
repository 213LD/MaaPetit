import type {
  AppSettings,
  ExternalNotificationConfig,
  ExternalNotificationSettings,
} from '@/types/config';
import { defaultExternalNotificationSettings } from '@/types/config';
import { generateId } from '@/stores/helpers';
import { decryptSecret } from '@/utils/secretCrypto';

/**
 * 外部通知配置的加载 / 持久化转换。
 *
 * 本模块只读取旧版 enc:v1:。配置服务在桌面 IPC 边界统一加解密 enc:v2:。
 *
 * 旧版 GET 通知直接丢弃。仅为 Custom Webhook 和 QQ 机器人读取旧密文。
 * - 带 `enc:v1:` 前缀但解密失败的字段：不静默清空，保留前缀后的原始串供用户在设置页
 *   看到并修复，同时记警告日志。
 */
const ENC_PREFIX = 'enc:v1:';
const BASE_KEY = 'MXU-NOTIFICATION';

function buildKey(projectName?: string): string {
  return projectName ? `${BASE_KEY}-${projectName}` : BASE_KEY;
}

function decryptField(stored: string, projectName?: string): string {
  if (!stored) return '';
  if (!stored.startsWith(ENC_PREFIX)) return stored;
  const payload = stored.slice(ENC_PREFIX.length);
  const decrypted = decryptSecret(payload, buildKey(projectName));
  if (!decrypted && payload) {
    // 解密失败（多为配置损坏或手改错误）：保留原始串，不静默清空用户配置
    console.warn('[notification] 敏感字段解密失败，已保留原始值，请在通知设置中检查该渠道配置');
    return payload;
  }
  return decrypted;
}

function mapConfigFields(
  config: ExternalNotificationConfig,
  map: (value: string) => string,
): ExternalNotificationConfig {
  switch (config.type) {
    case 'customWebhook':
      // url / headers / body 都可能内嵌凭据，整体保护
      return { ...config, url: map(config.url), headers: map(config.headers), body: map(config.body) };
    case 'qqBot':
      // 只有 ClientSecret 是凭据；AppID 与 openid 是公开标识，明文保存
      return { ...config, appSecret: map(config.appSecret) };
  }
}

/** 字段级类型校验：手改配置把字段写成数字 / 布尔等错误类型时一律按空字符串处理，
 * 避免错误类型流入 UI 与发送层导致运行时异常（无效字段被隔离，不影响其他渠道）。 */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 给运行时字段补默认值并做类型校验，保证 UI 与发送层拿到的都是类型正确的完整对象。 */
export function withFieldDefaults(config: ExternalNotificationConfig): ExternalNotificationConfig {
  // Only persist and dispatch fields belonging to this channel. In particular,
  // qqMarkdown is a per-send payload, never part of the saved configuration.
  const { id, enabled } = config;
  const common = { id, ...(typeof enabled === 'boolean' ? { enabled } : {}) };
  switch (config.type) {
    case 'customWebhook':
      return { ...common, type: config.type, url: asString(config.url), headers: asString(config.headers), body: asString(config.body) };
    case 'qqBot':
      return {
        ...common, type: config.type,
        format: config.format === 'markdown' ? 'markdown' : 'plain',
        appId: asString(config.appId),
        appSecret: asString(config.appSecret),
        userOpenid: asString(config.userOpenid),
      };
  }
}

/** Channels eligible for user initiated reminders and other direct notifications. */
export function getConfiguredExternalNotificationConfigs(
  settings: ExternalNotificationSettings,
): ExternalNotificationConfig[] {
  if (!settings.delivery.enable) return [];
  return settings.configs.filter((config) => {
    if (config.enabled === false) return false;
    if (config.type === 'qqBot') {
      return Boolean(config.appId.trim() && config.appSecret.trim() && config.userOpenid.trim());
    }
    return Boolean(config.url.trim());
  });
}

function normalizeSettings(
  raw: ExternalNotificationSettings | undefined,
  map: (value: string) => string,
): ExternalNotificationSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      delivery: { ...defaultExternalNotificationSettings.delivery },
      configs: [],
    };
  }
  const configs = Array.isArray(raw.configs)
    ? raw.configs
        .filter(
          (c): c is ExternalNotificationConfig =>
            !!c &&
            typeof c === 'object' &&
            (c.type === 'customWebhook' || c.type === 'qqBot'),
        )
        .map((c) =>
          mapConfigFields(
            withFieldDefaults({
              ...c,
              id: typeof c.id === 'string' && c.id ? c.id : generateId(),
            }),
            map,
          ),
        )
    : [];
  return {
    delivery: {
      enable: configs.length === 0 && raw.configs?.length ? false : raw.delivery?.enable ?? false,
      sendWhenComplete: raw.delivery?.sendWhenComplete ?? true,
      sendWhenError: raw.delivery?.sendWhenError ?? true,
      sendWhenStopped: raw.delivery?.sendWhenStopped === true,
      sendOnRadiantCatch: raw.delivery?.sendOnRadiantCatch !== false,
      detailLevel: raw.delivery?.detailLevel === 'compact' ? 'compact' : 'detailed',
      includeFishingStats: raw.delivery?.includeFishingStats !== false,
    },
    configs,
  };
}

export function loadExternalNotificationSettings(
  settings: AppSettings,
  projectName?: string,
): ExternalNotificationSettings {
  const raw = settings.externalNotification;
  if (raw?.configs !== undefined && !Array.isArray(raw.configs)) {
    console.warn('[notification] externalNotification 配置结构损坏，已关闭外部通知');
    return normalizeSettings(undefined, (v) => v);
  }
  return normalizeSettings(raw, (v) => decryptField(v, projectName));
}

/** 生成内存快照。写文件前由 configService 调用 Rust 加密。 */
export function serializeExternalNotificationSettings(
  settings: ExternalNotificationSettings,
): ExternalNotificationSettings {
  return normalizeSettings(settings, (v) => v);
}
