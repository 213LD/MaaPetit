import { describe, expect, it } from 'vitest';

import type { ExternalNotificationConfig } from '@/types/config';
import {
  NOTIFICATION_NAME_MAX_LENGTH,
  notificationSecrets,
  sanitizeNotificationText,
} from '@/utils/notificationText';

describe('sanitizeNotificationText', () => {
  it('空值与空串返回空串', () => {
    expect(sanitizeNotificationText(undefined)).toBe('');
    expect(sanitizeNotificationText(null)).toBe('');
    expect(sanitizeNotificationText('')).toBe('');
  });

  it('把换行、控制字符、零宽与 bidi 字符折叠为单行普通空格', () => {
    expect(sanitizeNotificationText('主账号\n伪造行')).toBe('主账号 伪造行');
    expect(sanitizeNotificationText('a\u0000b\u007Fc')).toBe('a b c');
    expect(sanitizeNotificationText('a\u200Bb\u202Ec\u2066d\uFEFFe')).toBe('a b c d e');
    expect(sanitizeNotificationText('  前导   空白\t\n  ')).toBe('前导 空白');
  });

  it('保留正常的中文、英文、数字与常见标点', () => {
    expect(sanitizeNotificationText('主账号（A-1）')).toBe('主账号（A-1）');
    expect(sanitizeNotificationText('Fishing Spot 3')).toBe('Fishing Spot 3');
  });

  it('清除 password/token/secret 等键值形式的凭据，保留键名', () => {
    expect(sanitizeNotificationText('token=abc123')).toBe('token=***');
    expect(sanitizeNotificationText('password：hunter2')).toBe('password：***');
    expect(sanitizeNotificationText('api_key: sk-live-1234')).toBe('api_key: ***');
  });

  it('清除 Bearer 令牌与 URL 内嵌账号密码', () => {
    expect(sanitizeNotificationText('Authorization Bearer abcdefgh12345678')).toBe(
      'Authorization Bearer ***',
    );
    expect(sanitizeNotificationText('Authorization: Bearer private-token')).toBe('Authorization: ***');
    expect(sanitizeNotificationText('authorization=Basic YWJjOmRlZg==')).toBe('authorization=***');
    expect(sanitizeNotificationText('token=C:\\private folder\\secret.txt')).toBe('token=***');
    expect(sanitizeNotificationText('https://user:pass@example.test/hook')).toBe(
      '***',
    );
  });

  it('清除独立的超长字母数字混合串', () => {
    const token = 'Abcdefghijklmnopqrstuvwxyz0123456789';
    const sanitized = sanitizeNotificationText(`钩子 ${token}`);
    expect(sanitized).toBe('钩子 ***');
    expect(sanitized).not.toContain(token);
  });

  it('替换已知值时保留同一原文中的结构化脱敏命中', () => {
    expect(sanitizeNotificationText('https://alice:hunter2@example.net/', undefined, ['https']))
      .toBe('***');
    expect(sanitizeNotificationText('token=localpass', undefined, ['token']))
      .toBe('***=***');
    expect(sanitizeNotificationText('label abc https://host.test/path', undefined, ['abc https://host.test']))
      .toBe('label ***');
  });

  it('只把敏感请求头与查询参数的值当作已知秘密，不误伤普通值', () => {
    const webhook = (url: string, headers: string): ExternalNotificationConfig => ({
      id: 'config-1',
      type: 'customWebhook',
      url,
      headers,
      body: '',
    });
    const secrets = notificationSecrets([
      webhook(
        'https://example.test/hook?format=normal&token=abc123',
        'Content-Type: application/json\nAuthorization: Bearer feedface\nX-Request-Sign: deadbeef',
      ),
    ]);
    expect(secrets).toEqual(expect.arrayContaining(['abc123', 'feedface', 'deadbeef']));
    expect(secrets).not.toContain('application/json');
    expect(secrets).not.toContain('normal');
    expect(sanitizeNotificationText('format normal', undefined, secrets)).toBe('format normal');
    expect(sanitizeNotificationText('大号 /日常', undefined, secrets)).toBe('大号 /日常');
  });

  it('按 camelCase/分隔符识别敏感键名，覆盖 sig、key 与复合名', () => {
    const webhook = (url: string, headers: string): ExternalNotificationConfig => ({
      id: 'config-1',
      type: 'customWebhook',
      url,
      headers,
      body: '',
    });
    const secrets = notificationSecrets([
      webhook(
        'https://example.test/hook?format=normal&sig=sigvalue123&key=keyvalue456&accessKeyId=AKIA123&clientSecret=cs987',
        'Content-Type: application/json\nX-Auth-Mode: oauth2\nX-Access-Key-Id: AKIA999\nX-Foo: Basic auth',
      ),
    ]);
    expect(secrets).toEqual(
      expect.arrayContaining(['sigvalue123', 'keyvalue456', 'AKIA123', 'cs987', 'AKIA999']),
    );
    expect(secrets).not.toContain('oauth2');
    expect(secrets).not.toContain('auth');
    expect(sanitizeNotificationText('sig=sigvalue123 key=keyvalue456', undefined, secrets))
      .toBe('sig=*** key=***');
    expect(sanitizeNotificationText('登录方式 oauth2 可用', undefined, secrets))
      .toBe('登录方式 oauth2 可用');
    expect(sanitizeNotificationText('认证 auth 可用', undefined, secrets)).toBe('认证 auth 可用');
  });

  it('只按多段路径脱敏 Unix 绝对路径，不吞掉单段斜杠文本', () => {
    expect(sanitizeNotificationText('日志 /home/user/secret.txt')).toBe('日志 ***');
    expect(sanitizeNotificationText('路径 /home/user/My Documents/secret.txt')).toBe('路径 ***');
    expect(sanitizeNotificationText('路径 /home/user/My Documents')).toBe('路径 ***');
    expect(sanitizeNotificationText('大号 /日常')).toBe('大号 /日常');
    expect(sanitizeNotificationText('主账号 /日常 08:00')).toBe('主账号 /日常 08:00');
    expect(sanitizeNotificationText('日期 2024/12/11')).toBe('日期 2024/12/11');
    expect(sanitizeNotificationText('and/or')).toBe('and/or');
  });

  it('把 sig/sign 键值形式也当作凭据，但不会误伤 design 这类单词', () => {
    expect(sanitizeNotificationText('sig=abc123')).toBe('sig=***');
    expect(sanitizeNotificationText('sign=abc123')).toBe('sign=***');
    expect(sanitizeNotificationText('design=abc123')).toBe('design=abc123');
  });

  it('按码点截断并追加省略号，默认上限为 64', () => {
    const input = 'x'.repeat(100);
    const sanitized = sanitizeNotificationText(input);
    expect(Array.from(sanitized).length).toBe(NOTIFICATION_NAME_MAX_LENGTH);
    expect(sanitized.endsWith('…')).toBe(true);
    expect(sanitized).toBe(`${'x'.repeat(63)}…`);
  });

  it('支持自定义长度上限', () => {
    expect(sanitizeNotificationText('abcde', 5)).toBe('abcde');
    expect(sanitizeNotificationText('abcdef', 5)).toBe('abcd…');
  });

  it('中文按码点截断不会切坏代理对', () => {
    const sanitized = sanitizeNotificationText('🐟'.repeat(100), 10);
    expect(Array.from(sanitized)).toEqual([...Array.from('🐟'.repeat(9)), '…']);
  });
});
