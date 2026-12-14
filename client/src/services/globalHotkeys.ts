import { invoke } from '@tauri-apps/api/core';
import type { GlobalHotkeyError } from '@/stores/types';
import { loggers } from '@/utils/logger';

const actions = ['start', 'stop', 'toggleDialogue', 'minimapEdit'] as const;
type Action = (typeof actions)[number];
const mouseKeys = new Map([
  ['MouseMiddle', 0x04],
  ['MouseX1', 0x05],
  ['MouseX2', 0x06],
]);

// 原生注册由主窗口独占。React 不会等待 effect 的异步清理，改键时必须先释放旧绑定。
let pending = Promise.resolve();
const registered = new Set<string>();

export function isGlobalHotkeyActive(combo: string) {
  return registered.has(combo);
}

export function bindGlobalHotkeys(
  keys: Partial<Record<Action, string>>,
  trigger: (action: Action) => void,
  setError: (error: GlobalHotkeyError | null) => void,
) {
  let disposed = false;
  const shortcuts: string[] = [];
  let unlistenMouse: (() => void) | undefined;

  async function register() {
    let firstError: GlobalHotkeyError | null = null;
    const report = (combo: string, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      loggers.app.error('注册全局快捷键失败:', combo, message);
      firstError ??= { combo, message, conflict: /already registered/i.test(message) };
    };

    const seen = new Set<string>();
    const mouseBindings: { action: Action; vk: number }[] = [];
    for (const action of actions) {
      if (disposed) return;
      const combo = keys[action];
      if (!combo) continue;
      // 任务快捷键优先于小地图编辑热键，避免同键冲突时覆盖高优先级动作。
      const shortcut = combo.replace(/^Ctrl\+/i, 'CommandOrControl+');
      const normalized = shortcut.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      const vk = mouseKeys.get(combo);
      if (vk) {
        mouseBindings.push({ action, vk });
        continue;
      }

      // 单个键被占用时，继续注册其余按键，尤其是停止任务。
      try {
        const plugin = await import('@tauri-apps/plugin-global-shortcut');
        if (disposed) return;
        await plugin.register(shortcut, ({ state }) => {
          if (!disposed && state === 'Pressed') trigger(action);
        });
        shortcuts.push(shortcut);
        if (!disposed) registered.add(combo);
      } catch (err) {
        report(combo, err);
      }
    }

    if (!disposed && mouseBindings.length) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        unlistenMouse = await listen<Action>('mxu-mouse-hotkey', ({ payload }) => {
          if (!disposed && mouseBindings.some(({ action }) => action === payload)) trigger(payload);
        });
        if (!disposed) await invoke('set_mouse_hotkeys', { bindings: mouseBindings });
      } catch (err) {
        report(keys[mouseBindings[0].action]!, err);
      }
    }
    if (!disposed) {
      if (!firstError) loggers.app.info('全局快捷键已注册:', ...seen);
      setError(firstError);
    }
  }

  async function cleanup() {
    if (unlistenMouse) {
      try {
        await unlistenMouse();
      } catch (err) {
        loggers.app.error('取消鼠标快捷键监听失败:', err);
      }
      await invoke('set_mouse_hotkeys', { bindings: [] }).catch((err) =>
        loggers.app.error('清理鼠标快捷键失败:', err),
      );
    }
    if (shortcuts.length) {
      const { unregister } = await import('@tauri-apps/plugin-global-shortcut');
      // 批量注销在 Windows 上遇到第一个错误就会中断。
      for (const shortcut of shortcuts) {
        await unregister(shortcut).catch((err) =>
          loggers.app.error('注销全局快捷键失败:', shortcut, err),
        );
      }
    }
  }

  pending = pending.then(register).catch((err) => loggers.app.error('注册全局快捷键失败:', err));
  return () => {
    disposed = true;
    registered.clear();
    pending = pending.then(cleanup).catch((err) => loggers.app.error('清理全局快捷键失败:', err));
  };
}
