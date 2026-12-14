import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { subscribeRadiantCatch } from '@/services/radiantCatchEventService';

const AURORA_DURATION_MS = 8_400;

export function RadiantCatchAurora() {
  const [pulseKey, setPulseKey] = useState<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const unsubscribe = subscribeRadiantCatch(() => {
      if (document.visibilityState !== 'visible') return;
      setPulseKey((current) => (current ?? 0) + 1);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setPulseKey(null);
        timerRef.current = null;
      }, AURORA_DURATION_MS);
    });

    return () => {
      unsubscribe();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (pulseKey === null) return null;

  return createPortal(
    <div
      key={pulseKey}
      className="radiant-catch-aurora-layer"
      data-testid="radiant-catch-aurora"
      aria-hidden="true"
    />,
    document.body,
  );
}
