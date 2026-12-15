import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

function lookupMessage(messages: Record<string, unknown>, key: string): string {
  let current: unknown = messages;
  for (const part of key.split('.')) {
    if (typeof current !== 'object' || current === null) return key;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'string' ? current : key;
}

function interpolate(template: string, options?: Record<string, string | number>): string {
  if (!options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    name in options ? String(options[name]) : match,
  );
}

vi.mock('@/i18n', async () => {
  const zhCNModule = await import('@/i18n/locales/zh-CN');
  const messages = zhCNModule.default as unknown as Record<string, unknown>;
  return {
    default: {
      language: 'zh-CN',
      t: (key: string, options?: Record<string, string | number>) =>
        interpolate(lookupMessage(messages, key), options),
      changeLanguage: async () => {},
      on: () => {},
      off: () => {},
    },
    getInterfaceLangKey: () => 'zh-CN',
    setLanguage: async () => {},
  };
});

import { buildNotificationReport } from '@/utils/notificationReport';
import { renderPlain } from '@/utils/notificationRenderers';

beforeEach(() => { vi.setSystemTime(new Date(2026, 11, 12, 12)); });
afterEach(() => { vi.useRealTimers(); });

function renderScheduleFailure(details: { name: string; policy: string; time: string }) {
  return renderPlain(buildNotificationReport({
    kind: 'schedule_start_failed',
    instanceName: details.name,
    source: { kind: 'schedule', policyName: details.policy, slotLabel: details.time },
  }));
}

const DETAILS = { name: '主账号', policy: '每日 08:00', time: '2026-12-10 08:00' };

describe('scheduled failure report', () => {
  it('提交前失败与异步启动/部分提交后失败使用同一份保守文案', () => {
    // The actual outcome value is 'failed' in both cases; the builder must not
    // try to distinguish them or imply that no task was submitted.
    const scenarios = [
      { label: '提交前失败（没有任何任务提交）', details: DETAILS },
      { label: '异步启动/部分提交后失败', details: { ...DETAILS, name: '小号' } },
    ];

    for (const scenario of scenarios) {
      const notice = renderScheduleFailure(scenario.details);
      expect(notice.title).toBe('12-12：' + scenario.details.name + '，定时启动未完成。');
      expect(notice.content).toContain('定时启动未完成');
      expect(notice.content).toContain('任务执行情况请在本地确认');
      expect(notice.content).not.toMatch(/没有执行|未执行|未提交|零提交|没启动/);
      expect(notice.content).toContain(`配置：${scenario.details.name}`);
      expect(notice.content).toContain(`定时策略「${scenario.details.policy}」`);
      expect(notice.content).toContain(`（${scenario.details.time}）`);
    }
  });

  it('对实例名、策略名、时段做单行化与敏感信息清理', () => {
    const notice = renderScheduleFailure({
      name: '主账号\n伪造行 token=secret123456',
      policy: 'Bearer abcdefgh12345678',
      time: '每天\u202E 08:00',
    });

    expect(notice.content).not.toContain('secret123456');
    expect(notice.content).not.toContain('abc12345678');
    expect(notice.content).toContain('token=***');
    expect(notice.content).toContain('主账号 伪造行 token=***');
    expect(notice.content).toContain('任务执行情况请在本地确认');
    // injection attempt stays on the existing line instead of forging a new one
    expect(notice.content.split('\n')).toHaveLength(6);
  });
});
