import { useEffect } from 'react';

import i18n from '@/i18n';
import { subscribeRadiantCatch } from '@/services/radiantCatchEventService';
import { useAppStore } from '@/stores/appStore';
import {
  formatRadiantCatchNotification,
  shouldSendRadiantExternalNotification,
} from '@/utils/radiantCatchEvent';
import { dispatchExternalNotification } from '@/utils/sendExternalNotification';
import { isTauri } from '@/utils/paths';

export function useRadiantCatchNotifier(): void {
  useEffect(
    () =>
      subscribeRadiantCatch((event) => {
        const { delivery, configs } = useAppStore.getState().externalNotification;
        if (!shouldSendRadiantExternalNotification(delivery, configs.length, isTauri())) {
          return;
        }
        const { title, content } = formatRadiantCatchNotification(event, i18n.t.bind(i18n));
        void dispatchExternalNotification(configs, title, content, 'radiant');
      }),
    [],
  );
}
