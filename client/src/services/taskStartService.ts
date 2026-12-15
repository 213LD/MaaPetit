import type { Instance } from '@/types/interface';
import type { TaskRunFilterOptions } from '@/utils/taskRunFilter';

export type AutoConnectPhase = 'idle' | 'searching' | 'connecting' | 'loading_resource';

export interface TaskStartOptions extends TaskRunFilterOptions {
  /** 自动连接阶段变化回调（用于 UI 状态更新） */
  onPhaseChange?: (phase: AutoConnectPhase) => void;
}

/**
 * 启动结果三态：真正开始 / 启动失败 / 用户取消（前置动作被中断等）。
 * 取消与失败必须区分，否则「用户中断不通知」的规则会被破坏。
 */
export type TaskStartOutcome = 'started' | 'failed' | 'cancelled';

export type TaskStartHandler = (
  instance: Instance,
  options?: TaskStartOptions,
) => Promise<TaskStartOutcome>;

let handler: TaskStartHandler | null = null;

export const taskStartService = {
  setHandler(fn: TaskStartHandler | null) {
    handler = fn;
  },

  async start(instance: Instance, options?: TaskStartOptions): Promise<TaskStartOutcome> {
    if (!handler) return 'failed';
    return handler(instance, options);
  },
};
