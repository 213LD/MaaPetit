import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '@/stores/appStore';
import type { ChannelDeliveryResult } from '@/stores/types';
import { normalizeDeliveryResult } from '@/utils/notificationDeliveryHistory';
import { handleWeixinResult } from '@/utils/weixinSession';

interface SubscriptionNotification {
  token: string;
  recipients: { id: string; type: string }[];
}

export async function beginSubscriptionNotification(kind: 'shopping' | 'vegetablePrice') {
  const plan = await invoke<SubscriptionNotification | null>('begin_subscription_notification', { kind });
  if (!plan) return null;
  const { token, recipients } = plan;
  return {
    async submit(title: string, body: string): Promise<boolean | 'unconfirmed'> {
      const state = useAppStore.getState();
      const generation = state.beginNotificationDispatch(recipients.map(({ id }) => id), 'run');
      let results: ChannelDeliveryResult[];
      try {
        results = await invoke<ChannelDeliveryResult[]>('submit_subscription_notification', { token, title, body });
      } catch {
        // The host may already have sent the batch when the IPC reply was lost.
        results = recipients.map(({ id, type }) => normalizeDeliveryResult({ id, type, success: false }));
      }
      const receipts = recipients.map(({ id, type }): ChannelDeliveryResult =>
        results.find(result => result.id === id && result.type === type) ?? {
          id, type, success: false, status: 'not_attempted', error: null,
          phase: 'validation', acceptedSegments: 0, totalSegments: null,
          currentSegment: { index: null, state: 'not_started' }, safeErrorCode: null,
        });
      receipts.forEach(handleWeixinResult);
      state.finishNotificationDispatch(generation, receipts, 'run');
      if (receipts.some(result => result.success)) return true;
      // A WeChat candidate, a lost reply or a partially accepted QQ batch
      // must not trigger another automatic submission of the same reminder.
      if (receipts.some(result => result.status === 'unknown' || result.status === 'partial')) return 'unconfirmed';
      return false;
    },
    cancel() {
      return invoke<void>('cancel_subscription_notification', { token });
    },
  };
}
