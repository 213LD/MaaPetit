/**
 * 外部通知正文里的动态文本处理。
 *
 * 通知内容会离开客户端（Webhook / QQ 机器人），实例名、任务名、定时策略名等
 * 用户可控字段必须：
 * 1. 去掉换行、控制字符与零宽/bidi 字符，避免伪造新的报告行；
 * 2. 去掉常见凭据形式，避免把密钥、令牌等敏感信息写进通知；
 * 3. 限制长度，避免异常配置把整条通知撑爆。
 *
 * 这里只做保守的文本清理，不承诺识别所有敏感信息；发送前的字段白名单仍是第一道防线。
 */
import type { ExternalNotificationConfig } from '@/types/config';

export const NOTIFICATION_NAME_MAX_LENGTH = 64;

// 键名先按 camelCase/分隔符拆词再判断，避免 accessKeyId 这类驼峰凭据名漏检。
const SENSITIVE_WORDS = new Set([
  'authorization',
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'cookie',
  'credential',
  'sign',
  'signature',
  'sig',
]);

function nameWords(name: string): string[] {
  return name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

function isSensitiveName(name: string): boolean {
  const words = nameWords(name);
  if (words.some((word) => SENSITIVE_WORDS.has(word))) return true;
  const last = words[words.length - 1];
  // X-Auth / X-Session / X-Api-Key 这类以敏感词结尾的名字；X-Auth-Mode 不算。
  if (last === 'auth' || last === 'session' || last === 'key') return true;
  // accessKeyId / OSSAccessKeyId：key 与访问限定词相邻时也按凭据处理。
  if (words.includes('key') && words.some((word) => ['access', 'api', 'client', 'oss'].includes(word))) {
    return true;
  }
  // sessionId 等组合；sessionToken 已由 token 命中。
  return words.includes('session') && words.includes('id');
}

// 明确携带令牌方案的值：scheme 后必须像令牌，避免把 "Basic auth" 这类说明文字当秘密。
const CREDENTIAL_VALUE = /^(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}$/i;

function credentialValue(value: string): string {
  return value.trim().replace(/^(?:Bearer|Basic)\s+/i, '');
}

export function notificationSecrets(configs: readonly ExternalNotificationConfig[]): string[] {
  const secrets = new Set<string>();
  for (const config of configs) {
    if (config.type === 'qqBot') {
      secrets.add(config.appSecret);
      continue;
    }
    if (config.type === 'customWebhook') {
      for (const line of config.headers?.split(/\r?\n/) ?? []) {
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (isSensitiveName(name) || CREDENTIAL_VALUE.test(value)) {
          secrets.add(credentialValue(value));
        }
      }
    }
    try {
      const url = new URL(config.url);
      secrets.add(decodeURIComponent(url.username));
      secrets.add(decodeURIComponent(url.password));
      for (const [name, value] of url.searchParams.entries()) {
        if (isSensitiveName(name) && !value.includes('{')) {
          secrets.add(credentialValue(value));
        }
      }
    } catch {
      // Invalid or incomplete templates can still be edited in settings.
    }
  }
  return Array.from(secrets).filter(Boolean).sort((a, b) => b.length - a.length);
}

// 控制字符（含换行/回车/制表）、零宽字符与 bidi 控制符：统一折叠成普通空格。
const UNSAFE_CHARACTERS =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

// 常见凭据、URL、文件路径与账号标识。
const SECRET_PATTERNS = [
  /\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>"'，；。]+/gi,
  // Windows 盘符、UNC 与相对路径允许包含空格，按整段脱敏。
  /(?:\b[A-Za-z]:[\\/]|\\\\|\.\.?[\\/])[^\r\n<>"|,，；。]*/gu,
  // Unix 绝对路径只在确实像多级路径时脱敏；允许段内空格（macOS 常见），
  // 但单段「/日常」与日期「2024/12/11」保持原样。
  /(?<![\p{L}\p{N}:/])\/[\p{L}\p{N}._~-]+(?:[ \t]+[\p{L}\p{N}._~-]+)*(?:\/[\p{L}\p{N}._~-]+(?:[ \t]+[\p{L}\p{N}._~-]+)*)+\/?/gu,
  /\b((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|auth|cookie|session(?:[_-]?(?:id|token))?|credential|sign(?:ature)?|sig)s?\s*[:=：]\s*)(?:(?:Bearer|Basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;，；]+)/gi,
  /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:account|user[_-]?name|uid|open[_-]?id|app[_-]?id)\s*[:=：]\s*(?:"[^"]*"|'[^']*'|[^\s,;，；]+)/gi,
  /(?=[A-Za-z0-9_-]{32,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+/g,
];

function normalizeText(value: string): string {
  return value.replace(UNSAFE_CHARACTERS, ' ').replace(/\s+/g, ' ').trim();
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  const ranges: Array<{ start: number; end: number }> = [];
  // Both kinds of matches must see the same text so replacing a protocol or key
  // cannot conceal the rest of a URL or credential from a structural match.
  for (const pattern of SECRET_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      ranges.push({
        start: match.index + (match[1]?.length ?? 0),
        end: match.index + match[0].length,
      });
    }
  }
  for (const value of secrets) {
    const secret = normalizeText(value);
    if (!secret || (secret.length < 4 && text !== secret)) continue;
    for (let start = text.indexOf(secret); start !== -1; start = text.indexOf(secret, start + 1)) {
      ranges.push({ start, end: start + secret.length });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  let output = '';
  let end = 0;
  for (const range of ranges) {
    if (range.start >= end) output += text.slice(end, range.start) + '***';
    end = Math.max(end, range.end);
  }
  return output + text.slice(end);
}

/**
 * 把用户可控文本收敛为单行，并尽量移除可识别的敏感信息。
 * 返回空串时由调用方决定兜底文案。
 */
export function sanitizeNotificationText(
  value: string | null | undefined,
  maxLength = NOTIFICATION_NAME_MAX_LENGTH,
  secrets: readonly string[] = [],
): string {
  if (!value) return '';
  const text = redactSecrets(normalizeText(value), secrets).trim();
  const characters = Array.from(text);
  if (characters.length <= maxLength) return text;
  const keep = Math.max(0, maxLength - 1);
  return `${characters
    .slice(0, keep)
    .join('')
    .trimEnd()}…`;
}
