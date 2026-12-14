import { useCallback, useState } from 'react';
import { readKnownProgress } from '@/utils/handbook';
import { useSaveWorkbenchProgress } from './useSaveWorkbenchProgress';

export function useHandbookProgress(key: string, ids: ReadonlySet<string>, open: boolean) {
  const [owned, setOwned] = useState(() => readKnownProgress(key, ids));
  const loadOwned = useCallback(() => readKnownProgress(key, ids), [key, ids]);
  const saveFailed = useSaveWorkbenchProgress(key, owned, open, undefined, {
    load: loadOwned,
    apply: setOwned,
  });

  function toggle(id: string) {
    setOwned((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function mark(ids: readonly string[], checked: boolean) {
    setOwned((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }
  return { owned, saveFailed, toggle, mark };
}
