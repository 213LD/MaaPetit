import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { loggers } from '@/utils/logger';

/**
 * 把主窗口的置顶状态、置顶态透明度与穿透偏好同步给 Rust 侧。
 *
 * 穿透只在置顶时真正生效（Rust 内部做 `enabled && click_through`）；按住 `Alt` 由
 * Rust 的跟踪线程临时恢复交互。置顶与透明度都不持久化，冷启动时 store 回到默认值，
 * 这里会顺带把窗口复位。
 *
 * 「开穿透自动带 80%」由 `setWindowPin` 在状态更新时一次算好，这里不再补第二次调用——
 * 否则置顶那一下会先按 100% 同步、再纠正成 80%，窗口肉眼可见地闪一下。
 */
export function useWindowPinSync(ready: boolean) {
  const windowPin = useAppStore((state) => state.windowPin);

  useEffect(() => {
    if (!isTauri() || !ready) return;

    void invoke('sync_window_pin', {
      options: {
        enabled: windowPin.enabled,
        opacity: windowPin.opacity / 100,
        clickThrough: windowPin.clickThrough,
      },
    }).catch((err) => {
      loggers.app.warn('同步主窗口置顶状态失败:', err);
    });
  }, [ready, windowPin]);
}
