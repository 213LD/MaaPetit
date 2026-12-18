import { useEffect, useState } from 'react';
import { query } from '@/services/hostClient';
import { onConnectionStatus } from '@/services/wsService';
import type { NotificationHistorySnapshot } from '@/types/notificationDelivery';

type HistoryRead =
  | { status: 'loading' | 'legacy' | 'unavailable' }
  | { status: 'ready'; snapshot: NotificationHistorySnapshot };

export function useNotificationHistory(lastTest?: object | null): HistoryRead {
  const [read, setRead] = useState<HistoryRead>({ status: 'loading' });
  useEffect(() => {
    let active = true;
    let generation = 0;
    const refresh = () => {
      if (!active || document.visibilityState === 'hidden') return;
      const current = ++generation;
      void query<NotificationHistorySnapshot>('notification_delivery_history', '/notifications/history')
        .then(snapshot => {
          if (active && current === generation) setRead({ status: 'ready', snapshot });
        })
        .catch((error: unknown) => {
          if (!active || current !== generation) return;
          const text = String(error);
          const legacy = text.includes('failed (404)') || /command .* not found/i.test(text);
          const authorizationLost = /failed \((401|403)\)/.test(text);
          setRead(previous => {
            if (legacy) return { status: 'legacy' };
            if (!authorizationLost && previous.status === 'ready') return previous;
            return { status: 'unavailable' };
          });
        });
    };
    const unsubscribe = onConnectionStatus(connected => {
      if (connected) refresh();
    });
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setInterval(refresh, 15_000);
    refresh();
    return () => {
      active = false;
      unsubscribe();
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [lastTest]);
  return read;
}
