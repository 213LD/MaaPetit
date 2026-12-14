import type { ProjectInterface } from '@/types/interface';

/** 没有任务运行多久后断开游戏窗口；留一点缓冲，避免任务状态切换时误判。 */
export const IDLE_RELEASE_MS = 2_000;

export interface IdleProbe {
  /** 「空闲时断开游戏窗口」设置 */
  enabled: boolean;
  /** 只处理 Win32 控制器：截图捕获的开销只在 Windows 上测到 */
  win32: boolean;
  connected: boolean;
  running: boolean;
  /** 正在开始任务（前置动作、连接、加载资源期间都持有预留） */
  reserved: boolean;
}

/** 已连接、没有任务、也没有正在开始的任务，且设置允许断开。 */
export function isIdle(probe: IdleProbe): boolean {
  return probe.enabled && probe.win32 && probe.connected && !probe.running && !probe.reserved;
}

/** 计算实例的空闲起点，以及是否已到断开时间。 */
export function nextIdleState(
  idleSince: number | undefined,
  probe: IdleProbe,
  now: number,
): { idleSince: number | undefined; release: boolean } {
  if (!isIdle(probe)) return { idleSince: undefined, release: false };
  const since = idleSince ?? now;
  return { idleSince: since, release: now - since >= IDLE_RELEASE_MS };
}

/** 实例当前选用的控制器是否为 Win32（与开始任务时选取控制器的规则一致）。 */
export function isWin32Instance(
  projectInterface: Pick<ProjectInterface, 'controller'> | null | undefined,
  selectedControllerName: string | undefined,
): boolean {
  const name = selectedControllerName || projectInterface?.controller[0]?.name;
  return projectInterface?.controller.find((item) => item.name === name)?.type === 'Win32';
}
