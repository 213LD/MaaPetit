import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import type { Instance } from '@/types/interface';

// ---------------------------------------------------------------------------
// The scheduled-start notice is built from the real zh-CN copy in most tests
// below, while notifyScheduleStartFailure() resolves i18n itself. Mock '@/i18n'
// with the real zh-CN resource so dispatched content stays readable.
// ---------------------------------------------------------------------------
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

const h = vi.hoisted(() => ({
  notification: {
    delivery: { enable: true, sendWhenComplete: true, sendWhenError: true },
    configs: [{ id: 'config-1', type: 'customWebhook' }] as unknown[],
  },
  dispatch: vi.fn(async (..._args: unknown[]) => {}),
}));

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

vi.mock('@/stores/appStore', () => ({
  useAppStore: {
    getState: () => ({ externalNotification: h.notification }),
  },
}));

vi.mock('@/utils/sendExternalNotification', () => ({
  dispatchExternalNotification: h.dispatch,
}));

import { notifyScheduleStartFailure } from '@/utils/scheduleStartFailureNotice';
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

const INSTANCE = { id: 'instance-1', name: '主账号' } as unknown as Instance;
const DETAILS = { name: '主账号', policy: '每日 08:00', time: '2026-12-10 08:00' };

function resetMocks(): void {
  h.dispatch.mockClear();
  h.notification.delivery = { enable: true, sendWhenComplete: true, sendWhenError: true };
  h.notification.configs = [{ id: 'config-1', type: 'customWebhook' }];
}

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

describe('notifyScheduleStartFailure', () => {
  it('仅在启用通知且开启「有任务失败时发送」时发送', async () => {
    resetMocks();
    await notifyScheduleStartFailure(INSTANCE, '每日 08:00', '2026-12-10 08:00');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const [configs, title, content] = h.dispatch.mock.calls[0];
    expect(configs).toEqual(h.notification.configs);
    expect(title).toBe('12-12：主账号，定时启动未完成。');
    expect(content).toContain('任务执行情况请在本地确认');
    expect(content).toContain('配置：主账号');
  });

  it.each([
    ['通知总开关关闭', { enable: false, sendWhenComplete: true, sendWhenError: true }],
    ['「有任务失败时发送」关闭', { enable: true, sendWhenComplete: true, sendWhenError: false }],
  ])('%s 时不发送', async (_label, delivery) => {
    resetMocks();
    h.notification.delivery = delivery;
    await notifyScheduleStartFailure(INSTANCE, '每日 08:00', '2026-12-10 08:00');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('没有通知渠道时不发送', async () => {
    resetMocks();
    h.notification.configs = [];
    await notifyScheduleStartFailure(INSTANCE, '每日 08:00', '2026-12-10 08:00');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('实例名为空时显示未知，并清理动态字段', async () => {
    resetMocks();
    const unnamed = { id: 'instance-7', name: '' } as unknown as Instance;
    await notifyScheduleStartFailure(unnamed, 'policy\ntoken=leak123456', '08:00');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const content = String(h.dispatch.mock.calls[0][2]);
    expect(content).toContain('配置：未知');
    expect(content).not.toContain('leak123456');
    expect(content.split('\n')).toHaveLength(6);
  });
});
