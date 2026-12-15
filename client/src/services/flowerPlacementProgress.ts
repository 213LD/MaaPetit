import { useAppStore } from '@/stores/appStore';
import { withTimeout } from '@/utils/withTimeout';

export const FLOWER_INSTANCE_ID = 'maapetit-flower';
const PREFIX = '【自动摆阵】';

export function trackFlowerProgress(onMessage: (message: string) => void) {
  let resolveStop!: (message: string) => void;
  const stopped = new Promise<string>(resolve => { resolveStop = resolve; });
  let finished = false;
  const unsubscribe = useAppStore.subscribe(
    state => state.instanceLogs,
    (logs, previous) => {
      if (finished) return;
      // Callbacks without a source instance are routed to the current tab.
      for (const id of [FLOWER_INSTANCE_ID, useAppStore.getState().activeInstanceId]) {
        if (!id || !logs[id] || logs[id] === previous[id]) continue;
        const entries = logs[id];
        const before = previous[id] ?? [];
        const lastId = before[before.length - 1]?.id;
        // Batches may end with the generic task failure. The log also rolls over at its cap.
        let start = entries.length;
        while (start > 0 && entries[start - 1].id !== lastId) start--;
        for (let i = start; i < entries.length; i++) {
          const line = entries[i].message;
          if (!line.startsWith(PREFIX)) continue;
          const message = line.slice(PREFIX.length);
          onMessage(message);
          if (message.startsWith('已停止')) {
            finished = true;
            resolveStop(message);
            return;
          }
        }
      }
    },
  );
  return {
    unsubscribe,
    // The failure callback can arrive before the asynchronous focus log.
    failureDetail: () => withTimeout(stopped, 500).catch(() => ''),
  };
}
