import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { pinnedOpacity } from '@/types/config';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { loggers } from '@/utils/logger';

/** 一次下发置顶状态和偏好。未置顶时 Rust 强制窗口完全不透明且可点击。 */
export function useWindowPinSync(ready: boolean) {
  const windowPin = useAppStore((state) => state.windowPin);

  useEffect(() => {
    if (!isTauri() || !ready) return;

    void invoke('sync_window_pin', {
      options: {
        enabled: windowPin.enabled,
        opacity: pinnedOpacity(windowPin) / 100,
        clickThrough: windowPin.clickThrough,
      },
    }).catch((err) => {
      loggers.app.warn('同步主窗口置顶状态失败:', err);
    });
  }, [ready, windowPin]);
}
