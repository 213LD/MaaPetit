import { useEffect, useRef, useState } from 'react';

export const WORKBENCH_PROGRESS_RELOAD_EVENT = 'maapetit-workbench-progress-reloaded';

export function dispatchWorkbenchProgressReload(key: string): void {
  if (
    typeof window === 'undefined' ||
    typeof window.dispatchEvent !== 'function' ||
    typeof CustomEvent === 'undefined'
  ) {
    return;
  }
  window.dispatchEvent(new CustomEvent(WORKBENCH_PROGRESS_RELOAD_EVENT, { detail: key }));
}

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
    if (!reload || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const runReload = () => {
      try {
        const latest = reload.load();
        saved.current = latest;
        reload.apply(latest);
        setFailed(false);
      } catch {
        setFailed(true);
      }
    };
    const handleReload = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== key) return;
      runReload();
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== key) return;
      runReload();
    };
    window.addEventListener(WORKBENCH_PROGRESS_RELOAD_EVENT, handleReload);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(WORKBENCH_PROGRESS_RELOAD_EVENT, handleReload);
      window.removeEventListener('storage', handleStorage);
    };
  }, [key, reload?.load, reload?.apply]);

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
