import { useEffect, useRef, useState } from 'react';

export interface WorkbenchProgressReload<T> {
  load: () => T;
  apply: (progress: T) => void;
}

function serializeProgress(progress: unknown): string {
  return JSON.stringify(progress instanceof Set ? [...progress] : progress);
}

export function useSaveWorkbenchProgress<T>(
  key: string,
  progress: T,
  open: boolean,
  serialize: (value: T) => string = serializeProgress,
  reload?: WorkbenchProgressReload<T>,
) {
  const saved = useRef(progress);
  const wasOpen = useRef(open);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const reopened = open && !wasOpen.current;
    wasOpen.current = open;
    if (!open) return;

    if (reopened && reload) {
      try {
        const latest = reload.load();
        reload.apply(latest);
        saved.current = latest;
        setFailed(false);
      } catch {
        setFailed(true);
      }
      return;
    }

    if (Object.is(saved.current, progress)) return;
    try {
      localStorage.setItem(key, serialize(progress));
      saved.current = progress;
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [key, progress, open, serialize, reload?.load, reload?.apply]);

  return failed;
}
