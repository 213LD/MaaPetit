import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { normalizeAgentConfigs, type SelectedTask } from '@/types/interface';
import {
  connectPreferredController,
  requiresUnlockedWorkstation,
  resolvePreferredController,
} from '@/utils/controller';
import { computeResourcePaths } from '@/utils/resourcePath';
import { generateTaskPipelineOverride } from '@/utils/pipelineOverride';
import { buildPiEnvVars } from '@/utils/piEnv';
import { getInterfaceLangKey } from '@/i18n';
import { isTauri } from '@/utils/paths';
import {
  startGlobalCallbackListener,
  waitForCtrlResult,
  waitForResResult,
  waitForTaskResult,
} from '@/components/connection/callbackCache';
import { maaService } from './maaService';
import { dailyWindowReserved, reserveDailyWindow } from './explorationService';
import { stopInstanceTasks, type RunCleanup } from './taskStopService';

const INSTANCE_ID = 'maapetit-minimap-nav';

let pending: Promise<void> | null = null;
let cancellation: AbortController | null = null;

export function minimapNavBusy(): boolean {
  return pending !== null;
}

export function stopMinimapNavigation(): void {
  if (!pending) return;
  cancellation?.abort();
}

/**
 * 启动小地图定点寻路会话；若会话已在运行，直接静默返回（Python 端 140ms 轮询
 * `minimap_nav_target.json` 自动热重规划新终点）。
 */
export function startMinimapNavigation(): Promise<void> {
  if (pending) return pending;
  const abort = new AbortController();
  cancellation = abort;
  pending = runMinimapNav(abort.signal).finally(() => {
    pending = null;
    cancellation = null;
  });
  return pending;
}

async function runMinimapNav(signal: AbortSignal): Promise<void> {
  let release: (() => void) | undefined;
  let created = false;
  let runId: string | undefined;
  let cleanup: RunCleanup = 'preparationFailed';
  const check = () => {
    if (signal.aborted) throw new Error('定点寻路已停止');
  };
  try {
    if (!isTauri()) return;
    const state = useAppStore.getState();
    const backend = await maaService.getAllStates();
    if (
      dailyWindowReserved()
      || state.instances.some((inst) => inst.isRunning)
      || (backend && Object.values(backend.instances).some((inst) => inst.isRunning))
    ) {
      // 若主界面任务面板中用户已手动启动 `minimap_goto`，其 Python 循环会自动热读取新定点，无需报错。
      return;
    }
    const pi = state.projectInterface;
    const activeInstance = state.instances.find((item) => item.id === state.activeInstanceId);
    const preferredName = state.activeInstanceId
      ? state.selectedController[state.activeInstanceId]
      : undefined;
    const controller = resolvePreferredController(
      pi?.controller ?? [],
      preferredName || activeInstance?.controllerName,
    );
    const resource = pi?.resource[0];
    if (!pi || !controller || !resource) throw new Error('请先等待项目资源加载完成。');
    if (requiresUnlockedWorkstation(controller.type) && await maaService.isWorkstationLocked()) {
      throw new Error('请解锁桌面后再使用小地图定点寻路。');
    }
    check();
    release = await reserveDailyWindow();
    check();
    if (!state.maaInitialized) await maaService.init();
    await startGlobalCallbackListener();
    check();
    await maaService.createInstance(INSTANCE_ID);
    created = true;
    const connection = await connectPreferredController(controller, activeInstance?.savedDevice, {
      mode: state.hdrCaptureMode,
      brightness: state.hdrBrightness,
    });
    if (!connection) throw new Error('未找到运行中的游戏窗口，请先启动《星布谷地》。');
    runId = await maaService.beginManual(INSTANCE_ID);
    const ctrlId = await maaService.connectController(INSTANCE_ID, connection.config, runId);
    state.registerCtrlIdName(INSTANCE_ID, ctrlId, connection.deviceName, connection.targetType);
    if (await waitForCtrlResult(ctrlId) !== 'succeeded') throw new Error('连接游戏窗口失败。');
    check();
    const resources = await maaService.loadResource(
      INSTANCE_ID,
      computeResourcePaths(resource, controller, state.basePath),
      runId,
    );
    const loaded = await Promise.all(resources.map((value) => waitForResResult(value, 60000)));
    if (!resources.length || loaded.some((res) => res !== 'succeeded')) {
      throw new Error('定点寻路资源加载失败。');
    }
    check();
    const task: SelectedTask = {
      id: INSTANCE_ID,
      taskName: 'minimap_goto',
      enabled: true,
      expanded: false,
      optionValues: {},
    };
    const envs = buildPiEnvVars({
      projectInterface: pi,
      controllerName: controller.name,
      resourceName: resource.name,
      language: state.language,
      maaVersion: state.maaVersion,
      translations: state.interfaceTranslations[getInterfaceLangKey(state.language)],
    });
    state.registerEntryTaskName('MaaPetit_MinimapGoto', '小地图定点寻路测试');
    const baseOverrides = generateTaskPipelineOverride(
      task,
      pi,
      controller.name,
      resource.name,
      state.globalOptionValues,
    );
    const ids = await maaService.startTasks(
      INSTANCE_ID,
      [
        {
          entry: 'MaaPetit_MinimapGoto',
          task_name: 'minimap_goto',
          selected_task_id: INSTANCE_ID,
          pipeline_override: baseOverrides,
        },
      ],
      normalizeAgentConfigs(pi.agent),
      state.basePath,
      state.tcpCompatMode,
      envs,
      { name: controller.name, type: controller.type },
      undefined, runId,
    );
    cleanup = 'stop';
    ids.forEach((value) => state.registerTaskIdName(value, '小地图定点寻路测试'));
    if (ids.length !== 1) throw new Error('定点寻路任务提交失败。');
    await waitForTaskResult(ids[0], { signal });
    cleanup = 'collect';
  } catch (error) {
    if (!signal.aborted) {
      toast.error(String(error instanceof Error ? error.message : error));
    }
  } finally {
    try {
      if (runId && !await stopInstanceTasks(INSTANCE_ID, runId,
        cleanup === 'preparationFailed' && signal.aborted ? 'preparationCancelled' : cleanup)) throw new Error("小地图导航尚未停止");
      if (created) await maaService.destroyInstance(INSTANCE_ID);
    } catch {
      // 忽略清理异常
    }
    release?.();
  }
}
