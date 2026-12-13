import {
  getCurrentControllerAndResource,
  isBackgroundModeEnabled,
  isTaskBackgroundAllowed,
  isTaskCompatible,
} from '@/stores/helpers';
import type { AppState } from '@/stores/types';
import type { SavedInstance } from '@/types/config';
import type { OptionValue, ProjectInterface } from '@/types/interface';
import { isPretaskName } from '@/types/pretasks';
import { isMxuSpecialTask } from '@/types/specialTasks';
import { isTaskAvailable } from '@/utils/developerTasks';
import type { TabExportPayload } from '@/utils/tabExportImport';

type Flow = Omit<SavedInstance, 'id' | 'name'>;
type Context = {
  projectInterface: ProjectInterface | null;
  globalOptionValues?: Record<string, OptionValue>;
  devMode: boolean;
};

function isHelper(name: string) {
  return isPretaskName(name) || isMxuSpecialTask(name) || name === 'close_game';
}

/** Keep the original object when no migration was necessary. Never auto-select pond fishing. */
export function migrateSpotFlow<T extends Flow>(flow: T, context: Context): T {
  const { projectInterface: pi, globalOptionValues, devMode } = context;
  if (pi?.name !== 'MaaPetit' || pi.task.some((task) => task.name === 'fishing_spot')) return flow;
  const removed = flow.tasks.filter((task) => task.taskName === 'fishing_spot');
  if (!removed.length) return flow;
  const tasks = flow.tasks.filter((task) => task.taskName !== 'fishing_spot');
  if (!removed.some((task) => task.enabled)) return { ...flow, tasks };

  // Match the queue's active controller, resource, developer visibility and foreground requirements.
  const controller = pi.controller.find((c) => c.name === flow.controllerName) ?? pi.controller[0];
  const resource = pi.resource.find((r) => r.name === flow.resourceName) ?? pi.resource[0];
  const background = isBackgroundModeEnabled(globalOptionValues, pi);
  const hasWork = tasks.some(({ enabled, taskName }) => {
    if (!enabled || isHelper(taskName)) return false;
    const def = pi.task.find((task) => task.name === taskName);
    return def && isTaskAvailable(def, devMode) && isTaskCompatible(def, controller?.name, resource?.name)
      && isTaskBackgroundAllowed(taskName, background);
  });
  if (hasWork) return { ...flow, tasks };

  // Preserve temporarily incompatible work, but don't run an unattended launch/close-only queue.
  return {
    ...flow,
    tasks: tasks.map((task) => isHelper(task.taskName)
      ? { ...task, enabled: false, enabledByController: undefined }
      : task),
    preActions: flow.preActions?.map((action) => ({ ...action, enabled: false })),
    preAction: flow.preAction && { ...flow.preAction, enabled: false },
    schedulePolicies: flow.schedulePolicies?.map((policy) => ({ ...policy, enabled: false })),
  };
}

/** Shared tabs omit schedules; importing into an existing tab must protect its local schedule too. */
export function migrateSharedTab(payload: TabExportPayload, state: AppState, instanceId?: string) {
  const target = state.instances.find((item) => item.id === instanceId);
  const current = instanceId ? getCurrentControllerAndResource(state, instanceId) : undefined;
  const flow = {
    tasks: payload.selectedTasks,
    controllerName: payload.controllerName ?? current?.controllerName,
    resourceName: payload.resourceName ?? current?.resourceName,
    preActions: payload.preActions,
    schedulePolicies: target?.schedulePolicies,
  };
  const result = migrateSpotFlow(flow, state);
  return {
    migrated: result !== flow,
    payload: { ...payload, selectedTasks: result.tasks, preActions: result.preActions },
    schedulePolicies: result.schedulePolicies,
  };
}
