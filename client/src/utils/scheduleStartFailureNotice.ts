import { automaticWeixin } from '@/utils/weixinSession';
import { useAppStore } from '@/stores/appStore';
import type { Instance } from '@/types/interface';
import { buildNotificationReport } from '@/utils/notificationReport';
import { renderPlain } from '@/utils/notificationRenderers';
import { notificationSecrets } from '@/utils/notificationText';
import { dispatchExternalNotification } from '@/utils/sendExternalNotification';

/** Both pre-submission and partial-start failures can reach this entry point. */
export async function notifyScheduleStartFailure(
  instance: Instance,
  policyName: string,
  slotLabel: string,
): Promise<void> {
  const { externalNotification } = useAppStore.getState();
  const { delivery, configs } = externalNotification;
  const weixinId = automaticWeixin()?.id;
  if (!delivery.enable || !delivery.sendWhenError || (configs.length === 0 && !weixinId)) return;
  const report = buildNotificationReport({
    kind: 'schedule_start_failed',
    instanceName: instance.name,
    source: { kind: 'schedule', policyName, slotLabel },
  }, notificationSecrets(configs));
  const { title, content } = renderPlain(report, delivery);
  await dispatchExternalNotification(configs, title, content, 'run', { report, delivery, weixinId });
}
