import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fishing from '../../tasks/Fishing.json';

// ---------------------------------------------------------------------------
// The notifier is the only place where "what was reported" is decided. These
// tests drive it through the real zustand store with the network/backend edges
// mocked, so the store-driven run start/stop, mapping replay and settlement
// grace keep their real wiring.
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  callback: null as null | ((message: string, details: any) => void),
  stopRequests: new Set<string>(),
  takeStopRequest: vi.fn<(instanceId: string) => Promise<boolean>>(),
  manualStop: false,
  scheduleMark: null as null | { policyName: string; slotLabel: string; at: number },
  dispatch: vi.fn(async (..._args: unknown[]) => {}),
  fishingSummary: vi.fn(async (..._args: unknown[]) => null as { catches: number; rareFish: [] } | null),
}));

vi.mock('@/i18n', async () => {
  const localeModule = await import('@/i18n/locales/zh-CN');
  const messages = localeModule.default as unknown as Record<string, unknown>;
  const lookup = (key: string): string => {
    let current: unknown = messages;
    for (const part of key.split('.')) {
      if (typeof current !== 'object' || current === null) return key;
      current = (current as Record<string, unknown>)[part];
    }
    return typeof current === 'string' ? current : key;
  };
  const translate = (key: string, options?: Record<string, string | number>): string => {
    const template = lookup(key);
    if (!options) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
      name in options ? String(options[name]) : match,
    );
  };
  return {
    default: {
      language: 'zh-CN',
      t: translate,
      changeLanguage: async () => {},
      on: () => {},
      off: () => {},
    },
    getInterfaceLangKey: () => 'zh-CN',
    setLanguage: async () => {},
  };
});

vi.mock('@/services/maaService', () => ({
  maaService: {
    onCallback: (callback: (message: string, details: any) => void) => {
      h.callback = callback;
      return Promise.resolve(() => {
        if (h.callback === callback) h.callback = null;
      });
    },
    takeStopRequest: h.takeStopRequest,
  },
}));

vi.mock('@/services/scheduleService', () => ({
  consumeScheduleTrigger: () => {
    const mark = h.scheduleMark;
    h.scheduleMark = null;
    return mark;
  },
}));

vi.mock('@/services/taskStopService', () => ({
  consumeManualStopRequested: () => {
    const value = h.manualStop;
    h.manualStop = false;
    return value;
  },
  clearManualStopRequested: () => {
    h.manualStop = false;
  },
}));

vi.mock('@/services/configService', () => ({
  saveConfig: async () => {},
}));

vi.mock('@/services/credentialService', () => ({
  setCredential: async () => ({}),
  deleteCredential: async () => ({}),
  getCredentialStatus: async () => ({}),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@/utils/sendExternalNotification', () => ({
  dispatchExternalNotification: h.dispatch,
}));

vi.mock('@/utils/fishingSummary', () => ({
  loadFishingAggregate: h.fishingSummary,
  formatFishingSummary: (summary: { catches: number }) => '渔获：' + summary.catches + ' 条',
}));

import { useAppStore } from '@/stores/appStore';
import type { ExternalNotificationSettings } from '@/types/config';
import type { Instance, SelectedTask } from '@/types/interface';
import { createRunResultNotifier } from '@/utils/useRunResultNotifier';

const SUCCEEDED = 'Tasker.Task.Succeeded';
const FAILED = 'Tasker.Task.Failed';

const INSTANCE_ID = 'instance-1';
const SECOND_INSTANCE_ID = 'instance-2';
const FIRST_TASK_SELECTED_ID = 'task-1';

const CONFIG = { id: 'config-1', type: 'customWebhook' } as never;

const initialState = useAppStore.getState();

function buildSelectedTask(
  id = FIRST_TASK_SELECTED_ID,
  overrides: Record<string, unknown> = {},
): SelectedTask {
  return {
    id,
    taskName: 'daily_routine',
    customName: '',
    enabled: true,
    optionValues: {},
    expanded: true,
    ...overrides,
  } as unknown as SelectedTask;
}

function buildInstance(overrides: Partial<Instance> = {}): Instance {
  return {
    id: INSTANCE_ID,
    name: '主账号',
    controllerName: 'win32_ctrl',
    resourceName: 'default',
    isRunning: false,
    selectedTasks: [buildSelectedTask()],
    ...overrides,
  } as unknown as Instance;
}

function setNotification(
  delivery: Partial<ExternalNotificationSettings['delivery']> = {},
): void {
  useAppStore.setState({
    externalNotification: {
      delivery: { enable: true, sendWhenComplete: true, sendWhenError: true, ...delivery },
      configs: [CONFIG],
    } as unknown as ExternalNotificationSettings,
  });
}

function setTaskNames(names: Record<number, string>): void {
  useAppStore.setState((state) => ({ taskIdToName: { ...state.taskIdToName, ...names } }));
}

function mapTasks(mapping: Record<string, string>, instanceId = INSTANCE_ID): void {
  useAppStore.setState((state) => ({
    maaTaskIdMapping: {
      ...state.maaTaskIdMapping,
      [instanceId]: mapping as unknown as Record<number, string>,
    },
  }));
}

function startInstances(instances: Instance[] = [buildInstance()]): void {
  useAppStore.setState({
    instances: instances.map((instance) => ({ ...instance, isRunning: true })),
  });
}

function stopInstances(instanceIds: string[] = [INSTANCE_ID]): void {
  useAppStore.setState({
    instances: useAppStore
      .getState()
      .instances.map((instance) =>
        instanceIds.includes(instance.id) ? { ...instance, isRunning: false } : instance,
      ),
  });
}

function fire(
  message: string,
  taskId: number | undefined,
  extra: Record<string, unknown> = {},
): void {
  if (!h.callback) throw new Error('notifier 尚未注册 MAA 回调');
  h.callback(message, { task_id: taskId, entry: 'daily_routine', ...extra });
}

/** Flush the microtask + macrotask chain (queueMicrotask → settle → awaits). */
async function flush(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

/** Flush while fake timers are active. */
async function flushFake(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await vi.advanceTimersByTimeAsync(1);
  }
}

function firstReport(): { title: string; content: string } {
  const call = h.dispatch.mock.calls[0];
  return { title: String(call?.[1] ?? ''), content: String(call?.[2] ?? '') };
}

let cleanup: (() => void) | null = null;

function startNotifier(): void {
  cleanup = createRunResultNotifier();
}

beforeEach(() => {
  vi.setSystemTime(new Date(2026, 11, 12, 12));
  h.callback = null;
  h.stopRequests.clear();
  h.takeStopRequest.mockImplementation(async (id) => h.stopRequests.delete(id));
  h.manualStop = false;
  h.scheduleMark = null;
  h.dispatch.mockClear();
  h.fishingSummary.mockReset();
  h.fishingSummary.mockResolvedValue(null);
  useAppStore.setState(initialState, true);
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.useRealTimers();
});

describe('结算前回调归属与冲突', () => {
  it.each([
    ['失败先到、成功后到', FAILED, SUCCEEDED],
    ['成功先到、失败后到', SUCCEEDED, FAILED],
  ])('%s：整组回放后列为状态冲突，并按「有任务失败时发送」', async (_label, first, second) => {
    setNotification();
    setTaskNames({ 101: '一条龙' });
    startNotifier();
    startInstances();

    fire(first, 101);
    fire(second, 101);
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();

    stopInstances();
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const { title, content } = firstReport();
    expect(title).toBe('12-12：主账号，1个任务结果待确认。');
    expect(content).toContain('状态冲突，结果待确认：一条龙');
    expect(content).toContain('已确认成功 0 项');
    expect(content).not.toContain('任务已完成');
    expect(content).not.toContain('失败：');
  });

  it('只有成功证据时按完成清单结算', async () => {
    setNotification();
    setTaskNames({ 101: '一条龙' });
    startNotifier();
    startInstances();
    fire(SUCCEEDED, 101);
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    await flush();

    stopInstances();
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const { title, content } = firstReport();
    expect(title).toBe('12-12：主账号，运行结束，未记录失败。');
    expect(content).toContain('已完成：一条龙');
    expect(content).not.toContain('状态冲突，结果待确认');
    expect(content).not.toContain('失败：');
  });

  it('同一终态的重复回调只计一次，也不重复回放', async () => {
    setNotification();
    setTaskNames({ 101: '一条龙' });
    startNotifier();
    startInstances();
    fire(SUCCEEDED, 101);
    fire(SUCCEEDED, 101);
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    await flush();

    stopInstances();
    await flush();

    const { title, content } = firstReport();
    expect(title).toBe('12-12：主账号，运行结束，未记录失败。');
    expect(content).toContain('已完成：一条龙');
    expect(content).not.toContain('状态冲突，结果待确认');
  });

  it('映射建立后成功与失败直接并存为冲突', async () => {
    setNotification();
    setTaskNames({ 101: '一条龙' });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(FAILED, 101);
    fire(SUCCEEDED, 101);
    await flush();

    stopInstances();
    await flush();

    const { title, content } = firstReport();
    expect(title).toBe('12-12：主账号，1个任务结果待确认。');
    expect(content).toContain('状态冲突，结果待确认：一条龙');
  });

  it('停止后跨午夜回放映射，仍以停止日发送', async () => {
    vi.setSystemTime(new Date(2026, 11, 12, 23, 59, 59, 900));
    setNotification();
    setTaskNames({ 101: '一条龙' });
    startNotifier();
    startInstances();
    fire(FAILED, 101);
    stopInstances();
    vi.setSystemTime(new Date(2026, 11, 13, 0, 0, 0, 100));
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();

    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const { title, content } = firstReport();
    expect(title).toBe('12-12：主账号，1个任务未完成。');
    expect(content).toContain('失败：一条龙');
  });

  it('无可归属结果时，停止与宽限期结束都不发送', async () => {
    setNotification();
    startNotifier();
    startInstances();
    fire(SUCCEEDED, 999);
    stopInstances();
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1_700);
    });
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('没有任何任务结果时不发送', async () => {
    setNotification();
    startNotifier();
    startInstances();
    stopInstances();
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});

describe('发送开关与停止边界', () => {
  it('仅开启「任务完成时」：冲突不发送（冲突按失败证据门控）', async () => {
    setNotification({ sendWhenComplete: true, sendWhenError: false });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(FAILED, 101);
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('仅开启「任务完成时」：只有成功时发送', async () => {
    setNotification({ sendWhenComplete: true, sendWhenError: false });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(firstReport().title).toBe('12-12：主账号，运行结束，未记录失败。');
  });

  it('仅开启「有任务失败时」：只有成功时不发送', async () => {
    setNotification({ sendWhenComplete: false, sendWhenError: true });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('仅开启「有任务失败时」：失败时发送', async () => {
    setNotification({ sendWhenComplete: false, sendWhenError: true });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(FAILED, 101);
    stopInstances();
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(firstReport().title).toBe('12-12：主账号，1个任务未完成。');
  });

  it('两个随任务结果发送的开关都关闭时不发送', async () => {
    setNotification({ sendWhenComplete: false, sendWhenError: false });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(FAILED, 101);
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('手动停止后不发送', async () => {
    setNotification();
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    h.manualStop = true;
    stopInstances();
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('后端停止标记命中后不发送', async () => {
    setNotification();
    startNotifier();
    startInstances();
    h.stopRequests.add(INSTANCE_ID);
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});

describe('多实例、迟到事件与新轮', () => {
  it('两个实例分别归属、分别结算', async () => {
    setNotification();
    setTaskNames({ 101: '主任务', 201: '小任务' });
    startNotifier();
    startInstances([
      buildInstance(),
      buildInstance({
        id: SECOND_INSTANCE_ID,
        name: '小号',
        selectedTasks: [buildSelectedTask('task-2')],
      }),
    ]);
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    mapTasks({ 201: 'task-2' }, SECOND_INSTANCE_ID);
    fire(SUCCEEDED, 101);
    fire(SUCCEEDED, 201);
    stopInstances([INSTANCE_ID, SECOND_INSTANCE_ID]);
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(2);
    const contents = h.dispatch.mock.calls.map((call) => String(call[2]));
    expect(contents.some((content) => content.includes('配置：主账号'))).toBe(true);
    expect(contents.some((content) => content.includes('配置：小号'))).toBe(true);
  });

  it('已结算后迟到的相反终态不补发、不改写已发报告；新一轮正常结算', async () => {
    setNotification();
    setTaskNames({ 101: '一条龙' });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const firstContent = firstReport().content;

    // 已结算且实例已停止：迟到的失败事件沿用丢弃边界。
    fire(FAILED, 101);
    await flush();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(firstReport().content).toBe(firstContent);

    // 新一轮：同一任务这次真的失败了，必须独立发送。
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
    startInstances();
    fire(FAILED, 101);
    stopInstances();
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(firstReport().title).toBe('12-12：主账号，运行结束，未记录失败。');
    expect(String(h.dispatch.mock.calls[1][1])).toBe('12-12：主账号，1个任务未完成。');
  });
});

describe('待回放缓存的 TTL 与容量', () => {
  it('超过 TTL 的待回放事件不再参与结算', async () => {
    vi.useFakeTimers();
    setNotification();
    startNotifier();
    startInstances();
    fire(SUCCEEDED, 101);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1_000);

    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    await flushFake();
    stopInstances();
    await flushFake();

    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('待回放事件超过 200 条时淘汰最旧的一条', async () => {
    vi.useFakeTimers();
    setNotification();
    const taskIds = Array.from({ length: 201 }, (_value, index) => 1_000 + index);
    const taskNames: Record<number, string> = {};
    const mapping: Record<string, string> = {};
    for (const taskId of taskIds) {
      taskNames[taskId] = `任务${taskId}`;
      mapping[String(taskId)] = `task-${taskId}`;
    }
    setTaskNames(taskNames);
    startNotifier();
    startInstances([
      buildInstance({ selectedTasks: taskIds.map((taskId) => buildSelectedTask(`task-${taskId}`)) }),
    ]);
    for (const taskId of taskIds) fire(SUCCEEDED, taskId);

    mapTasks(mapping);
    await flushFake();
    stopInstances();
    await flushFake();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const { content } = firstReport();
    expect(content).toContain('已确认成功 200 项');
    // 最旧的事件（任务1000）被淘汰，其余整组回放。
    expect(content).not.toContain('任务1000');
    expect(content).toContain('任务1001');
    expect(content).toContain('另有 190 项成功');
    expect(content).not.toContain('任务1200');
  });
});

describe('通知正文的自定义字段与失败原因', () => {
  it('简洁模式启用钓鱼统计时仍读取渔获数据', async () => {
    setNotification({ detailLevel: 'compact', includeFishingStats: true });
    h.fishingSummary.mockResolvedValue({ catches: 3, rareFish: [] });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();

    expect(h.fishingSummary).toHaveBeenCalledTimes(1);
    expect(firstReport().content).toContain('渔获：3 条');
    expect(firstReport().content).not.toContain('配置：');
  });

  it('定时来源、实例名、任务名做单行化与敏感信息清理，并附渔获小结', async () => {
    setNotification();
    h.scheduleMark = { policyName: '每日\n伪造策略', slotLabel: '08:00', at: Date.now() };
    h.fishingSummary.mockResolvedValue({ catches: 3, rareFish: [] });
    setTaskNames({ 101: '一条龙\nBearer abcdefgh12345678' });
    startNotifier();
    startInstances([buildInstance({ name: '主账号\n伪造行 token=secret123456' })]);
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const { content } = firstReport();
    expect(content).toContain('配置：主账号 伪造行 token=***');
    expect(content).not.toContain('secret123456');
    expect(content).toContain('来源：定时策略「每日 伪造策略」（08:00）');
    expect(content).toContain('一条龙 Bearer ***');
    expect(content).not.toContain('abcdefgh12345678');
    expect(content).toContain('渔获：3 条');
    const lines = content.split('\n');
    expect(lines.some((line) => line === '伪造行')).toBe(false);
    expect(lines.some((line) => line === '伪造策略')).toBe(false);
  });

  it('失败原因只使用可信白名单与固定兜底，绝不外发原始 error', async () => {
    setNotification();
    setTaskNames({ 101: '一条龙', 102: '手动任务' });
    startNotifier();
    startInstances([
      buildInstance({
        selectedTasks: [
          buildSelectedTask('task-1'),
          buildSelectedTask('task-2', { taskName: 'unknown_task' }),
        ],
      }),
    ]);
    mapTasks({ 101: 'task-1', 102: 'task-2' });
    fire(FAILED, 101, { entry: 'daily_routine', error: 'raw secret stack trace' });
    fire(FAILED, 102, { entry: 'unknown_entry', error: 'raw error text' });
    stopInstances();
    await flush();

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const { title, content } = firstReport();
    expect(title).toBe('12-12：主账号，2个任务未完成。');
    expect(content).toContain('失败：一条龙（一条龙执行中断：请确认游戏窗口处于可识别状态');
    expect(content).toContain('失败：手动任务（具体原因请查看本地运行日志。）');
    expect(content).not.toContain('raw secret');
    expect(content).not.toContain('raw error');
  });
});

describe('自定义通知', () => {
  it.each(['desktop', 'web'])('手动停止独立发送，无需终态回调 (%s)', async (source) => {
    setNotification({ sendWhenStopped: true, sendWhenComplete: false, sendWhenError: false });
    startNotifier();
    startInstances();
    if (source === 'desktop') h.manualStop = true;
    else h.stopRequests.add(INSTANCE_ID);
    stopInstances();
    await flush();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(firstReport().title).toBe('12-12：主账号 · 任务已手动停止');
    expect(h.dispatch.mock.calls[0][4]).toMatchObject({ report: { status: 'stopped' } });
  });

  it('结算期间替换所有普通渠道时仍向原微信投递', async () => {
    const { setWeixinSession } = await import('@/utils/weixinSession');
    try {
      setNotification();
      setWeixinSession('original', true);
      startNotifier();
      startInstances();
      mapTasks({ 101: FIRST_TASK_SELECTED_ID });
      fire(SUCCEEDED, 101);
      let finish!: () => void;
      const reading = new Promise<void>((started) => {
        h.fishingSummary.mockImplementationOnce(() => new Promise((resolve) => {
          finish = () => resolve(null);
          started();
        }));
      });
      stopInstances();
      await reading;
      useAppStore.getState().removeExternalNotificationConfig('config-1');
      useAppStore.getState().addExternalNotificationConfig({
        id: 'replacement', type: 'customWebhook', url: 'https://example.org', headers: '', body: '{}',
      });
      finish();
      await flush();
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(h.dispatch.mock.calls[0][0]).toEqual([]);
      expect(h.dispatch.mock.calls[0][4]).toMatchObject({ weixinId: 'original' });
    } finally {
      setWeixinSession('');
      vi.unstubAllEnvs();
    }
  });

  it('停止后才启用微信时不向新会话补发旧报告', async () => {
    const { setWeixinSession } = await import('@/utils/weixinSession');
    try {
      setNotification();
      startNotifier();
      startInstances();
      mapTasks({ 101: FIRST_TASK_SELECTED_ID });
      fire(SUCCEEDED, 101);
      stopInstances();
      setWeixinSession('late', true);
      await flush();
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(h.dispatch.mock.calls[0][4].weixinId).toBeUndefined();
    } finally {
      setWeixinSession('');
    }
  });

  it.each(['替换渠道', '开启总开关', '开启完成通知', '新增渠道'])('等待停止标记时%s，旧报告仅发给停止时已启用且未变的渠道', async (change) => {
    setNotification({ enable: change !== '开启总开关', sendWhenComplete: change !== '开启完成通知' });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    let finish!: () => void;
    const waiting = new Promise<void>((started) => {
      h.takeStopRequest.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve(false);
        started();
      }));
    });
    stopInstances();
    await waiting;
    const store = useAppStore.getState();
    const replacement = { id: 'config-1', type: 'customWebhook', url: 'new', headers: '', body: '' } as const;
    if (change === '替换渠道') store.updateExternalNotificationConfig(replacement.id, replacement);
    else if (change === '新增渠道') store.addExternalNotificationConfig({ ...replacement, id: 'new' });
    else setNotification();
    finish();
    await flush();
    if (change === '新增渠道') {
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(h.dispatch.mock.calls[0][0]).toEqual([CONFIG]);
    } else {
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(h.fishingSummary).not.toHaveBeenCalled();
    }
  });

  it('读取渔获时关闭 QQ，仍向原 Webhook 发送一次，新增渠道不接收旧报告', async () => {
    setNotification();
    const qq = { id: 'qq', type: 'qqBot', appId: 'demo', appSecret: 'sample-secret', userOpenid: 'demo' } as const;
    useAppStore.getState().addExternalNotificationConfig(qq);
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);

    let finish!: () => void;
    const reading = new Promise<void>((started) => {
      h.fishingSummary.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve(null);
        started();
      }));
    });
    stopInstances();
    await reading;
    useAppStore.getState().updateExternalNotificationConfig(qq.id, { ...qq, enabled: false });
    useAppStore.getState().addExternalNotificationConfig({ ...qq, id: 'new' });
    finish();
    await flush();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch.mock.calls[0][0]).toEqual([CONFIG]);
  });

  it.each([true, false])('读取渔获时重启，丢弃旧轮结算（手动停止 %s）', async (manual) => {
    setNotification({ sendWhenStopped: true });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    h.manualStop = manual;
    let finish!: () => void;
    h.fishingSummary.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(null);
    }));
    stopInstances();
    await flush();
    expect(h.fishingSummary).toHaveBeenCalledTimes(1);
    startInstances();
    finish();
    await flush();
    expect(h.dispatch).not.toHaveBeenCalled();
    mapTasks({ 102: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 102);
    stopInstances();
    await flush();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(firstReport().title).toContain('运行结束');
  });

  function startFishing(minutes: string, enabled = true, taskName = 'fishing_coastal') {
    setNotification();
    startNotifier();
    startInstances([buildInstance({ selectedTasks: [buildSelectedTask(FIRST_TASK_SELECTED_ID, {
      taskName,
      optionValues: {
        CoastalFishing_IntervalNotify: { type: 'switch', value: enabled },
        CoastalFishing_IntervalMinutes: { type: 'input', values: { minutes } },
      },
    })] })]);
  }

  function startPondFishing(minutes: string, enabled = true, taskName = 'fishing_inland_lake') {
    setNotification();
    startNotifier();
    startInstances([buildInstance({ selectedTasks: [buildSelectedTask(FIRST_TASK_SELECTED_ID, {
      taskName,
      optionValues: {
        InlandLakeFishing_IntervalNotify: { type: 'switch', value: enabled },
        InlandLakeFishing_IntervalMinutes: { type: 'input', values: { minutes } },
      },
    })] })]);
  }

  function status(value: 'running' | 'pending' | 'succeeded' | 'failed') {
    useAppStore.setState({ instanceTaskRunStatus: { [INSTANCE_ID]: { [FIRST_TASK_SELECTED_ID]: value } } });
  }

  it('微信作为唯一渠道时，开启和关闭开关即时同步巡逻计时器', async () => {
    const { setWeixinSession } = await import('@/utils/weixinSession');
    vi.useFakeTimers();
    try {
      startFishing('1');
      const { externalNotification } = useAppStore.getState();
      useAppStore.setState({ externalNotification: { ...externalNotification, configs: [] } });
      status('running');
      setWeixinSession('fixture', true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.dispatch.mock.calls[0][4]).toMatchObject({ weixinId: 'fixture' });
      setWeixinSession('fixture', false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.fishingSummary).toHaveBeenCalledTimes(1);
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      setWeixinSession('fixture', true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.dispatch).toHaveBeenCalledTimes(2);
    } finally {
      setWeixinSession('');
      vi.unstubAllEnvs();
    }
  });

  it('渔获查询未结束时换绑不会把已有报告改投新微信', async () => {
    const { setWeixinSession } = await import('@/utils/weixinSession');
    vi.useFakeTimers();
    try {
      setWeixinSession('original', true);
      startFishing('1');
      let finish!: () => void;
      h.fishingSummary.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve(null);
      }));
      status('running');
      await vi.advanceTimersByTimeAsync(60_000);
      setWeixinSession('replacement', true);
      finish();
      await flushFake();
      expect(h.dispatch.mock.calls[0][4]).toMatchObject({ weixinId: 'original' });
    } finally {
      setWeixinSession('');
      vi.unstubAllEnvs();
    }
  });

  const intervalTasks = fishing.task.flatMap(({ name, option }) =>
    (option ?? []).filter((key) => key.endsWith('_IntervalNotify')).map((toggle) => ({ name, toggle })),
  );

  function setPatrol(name: string, toggle: string, minutes = '1') {
    startInstances([buildInstance({ selectedTasks: [buildSelectedTask(FIRST_TASK_SELECTED_ID, {
      taskName: name,
      optionValues: {
        [toggle]: { type: 'switch', value: true },
        [toggle.replace(/Notify$/, 'Minutes')]: { type: 'input', values: { minutes } },
      },
    })] })]);
  }

  it.each([
    [SUCCEEDED, false, { sendWhenStopped: false }, 1],
    [SUCCEEDED, false, { enable: false }, 0],
    [SUCCEEDED, false, { sendWhenComplete: false }, 0],
    [FAILED, false, { sendWhenError: false }, 0],
    [SUCCEEDED, true, { sendWhenStopped: false }, 0],
    [SUCCEEDED, false, { includeFishingStats: false }, 1],
  ] as const)('读取统计时按事件复核设置 %s stopped=%s %j', async (message, manual, patch, count) => {
    setNotification({ sendWhenStopped: true });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(message, 101);
    h.manualStop = manual;
    let finish!: () => void;
    const reading = new Promise<void>((started) => {
      h.fishingSummary.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ catches: 3, rareFish: [] });
        started();
      }));
    });
    stopInstances();
    await reading;
    useAppStore.getState().setExternalNotificationDelivery(patch);
    finish();
    await flush();
    expect(h.fishingSummary).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledTimes(count);
    if ('includeFishingStats' in patch) {
      expect(firstReport().content).not.toContain('渔获：3 条');
      expect(h.dispatch.mock.calls[0][4]).toMatchObject({ report: { fishing: undefined } });
    }
  });

  it('无自动渠道时跳过结束报告的统计读取', async () => {
    setNotification();
    useAppStore.getState().updateExternalNotificationConfig('config-1', {
      id: 'config-1', type: 'customWebhook', enabled: false, url: '', headers: '', body: '',
    });
    startNotifier();
    startInstances();
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    fire(SUCCEEDED, 101);
    stopInstances();
    await flush();
    expect(h.fishingSummary).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(intervalTasks)('$name 重开通知及改间隔保留任务起点，下一轮重置', async ({ name, toggle }) => {
    vi.useFakeTimers();
    setNotification();
    startNotifier();
    setPatrol(name, toggle);
    await vi.advanceTimersByTimeAsync(30_000);
    const start = Date.now();
    status('running');
    await vi.advanceTimersByTimeAsync(20_000);
    useAppStore.getState().setExternalNotificationDelivery({ enable: false });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.fishingSummary).not.toHaveBeenCalled();
    useAppStore.getState().setExternalNotificationDelivery({ enable: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.dispatch.mock.calls[0][4]).toMatchObject({ report: { time: { startedAt: start, endedAt: Date.now() } } });
    setPatrol(name, toggle, '2');
    await vi.advanceTimersByTimeAsync(119_999);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.dispatch.mock.calls[1][4]).toMatchObject({ report: { time: { startedAt: start } } });
    status('succeeded');
    const next = Date.now();
    status('running');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.dispatch.mock.calls[2][4]).toMatchObject({ report: { time: { startedAt: next } } });
  });

  it.each(intervalTasks)('$name 无自动渠道时不计时，恢复后从原任务起点汇总', async ({ name, toggle }) => {
    vi.useFakeTimers();
    setNotification();
    const autoSend = (enabled: boolean) => useAppStore.getState().updateExternalNotificationConfig('config-1', {
      id: 'config-1', type: 'customWebhook', enabled, url: '', headers: '', body: '',
    });
    autoSend(false);
    startNotifier();
    setPatrol(name, toggle);
    const before = vi.getTimerCount();
    const start = Date.now();
    status('running');
    expect(vi.getTimerCount()).toBe(before);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.fishingSummary).not.toHaveBeenCalled();
    autoSend(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fishingSummary).toHaveBeenCalledWith(start, Date.now(), name.replace(/^fishing_/, '') + '_progress');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    autoSend(false);
    expect(vi.getTimerCount()).toBe(before);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fishingSummary).toHaveBeenCalledTimes(1);
  });

  it.each(intervalTasks)('$name 恢复后端运行状态时按原任务编号查询', async ({ name, toggle }) => {
    vi.useFakeTimers();
    setNotification();
    setPatrol(name, toggle);
    stopInstances();
    startNotifier();
    const restoredAt = Date.now();
    useAppStore.getState().restoreBackendStates({
      instances: {
        [INSTANCE_ID]: {
          connected: true, resourceLoaded: true, taskerInited: true, isRunning: true,
          taskRunState: {
            statuses: { [FIRST_TASK_SELECTED_ID]: 'running' },
            mappings: { '101': FIRST_TASK_SELECTED_ID },
            pendingTaskIds: [101], currentTaskIndex: 0, overallStatus: null,
          },
        },
      },
      cachedAdbDevices: [], cachedWin32Windows: [], cachedWlrootsSockets: [], cachedGamescopeInstances: [],
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fishingSummary).toHaveBeenCalledWith(restoredAt, Date.now(), name.replace(/^fishing_/, '') + '_progress', {
      taskId: 101, runStartedAt: restoredAt, restored: true,
    });
  });

  it.each(intervalTasks)('$name 按任务读取渔获，避免重复请求和迟到进度', async ({ name, toggle }) => {
    vi.useFakeTimers();
    setNotification();
    startNotifier();
    setPatrol(name, toggle);
    mapTasks({ 101: FIRST_TASK_SELECTED_ID });
    const runStart = Date.now();
    await vi.advanceTimersByTimeAsync(5_000);
    let finish!: () => void;
    h.fishingSummary.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(null);
    }));
    status('running');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.fishingSummary).toHaveBeenCalledTimes(1);
    const scope = name.replace(/^fishing_/, '') + '_progress';
    expect(h.fishingSummary).toHaveBeenCalledWith(runStart + 5_000, expect.any(Number), scope, {
      taskId: 101, runStartedAt: runStart, restored: false,
    });
    status('succeeded');
    finish();
    await flushFake();
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('仅在海岸巡逻实际运行期间计时，切换任务后立即停止', async () => {
    vi.useFakeTimers();
    startFishing('2');
    status('pending');
    await vi.advanceTimersByTimeAsync(180_000);
    status('running');
    await vi.advanceTimersByTimeAsync(119_999);
    expect(h.dispatch).not.toHaveBeenCalled();
    status('running');
    await vi.advanceTimersByTimeAsync(120_001);
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(firstReport().title).toBe('12-12：主账号 · 海岸巡逻钓鱼中');
    expect(firstReport().content).not.toContain('无法确认本轮所有任务');
    expect(h.dispatch.mock.calls[0][4]).toMatchObject({ report: { status: 'progress' } });
    status('succeeded');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['1', false, 'fishing_coastal'],
    ['0', true, 'fishing_coastal'],
    ['1.5', true, 'fishing_coastal'],
    ['1', true, 'fishing'],
  ] as const)('关闭、非法间隔或非巡逻任务不发送 %s %s %s', async (minutes, enabled, name) => {
    vi.useFakeTimers();
    startFishing(minutes, enabled, name);
    status('running');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('仅在鱼塘自动钓鱼实际运行期间计时，失败或停止后立即停止并丢弃迟到进度', async () => {
    vi.useFakeTimers();
    startPondFishing('2');
    status('pending');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.dispatch).not.toHaveBeenCalled();

    status('running');
    await vi.advanceTimersByTimeAsync(119_999);
    expect(h.dispatch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.fishingSummary).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), 'inland_lake_progress');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(firstReport().title).toBe('12-12：主账号 · 鱼塘自动钓鱼中');
    expect(firstReport().content).not.toContain('无法确认本轮所有任务');
    expect(h.dispatch.mock.calls[0][4]).toMatchObject({
      report: { status: 'progress', progressMode: 'inland_lake' },
    });

    // In-flight progress report resolves after failure -> must be discarded
    let finish!: () => void;
    h.fishingSummary.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(null);
    }));
    await vi.advanceTimersByTimeAsync(120_000);
    status('failed');
    finish();
    await flushFake();
    expect(h.dispatch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['1', false],
    ['0', true],
    ['1.5', true],
  ] as const)('鱼塘自动钓鱼关闭或非法间隔不发送 %s %s', async (minutes, enabled) => {
    vi.useFakeTimers();
    startPondFishing(minutes, enabled);
    status('running');
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});
