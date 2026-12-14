import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '@/stores/appStore';
import type { ChannelDeliveryResult, DeliverySource } from '@/stores/types';
import type { ExternalNotificationConfig, ExternalNotificationDeliverySettings } from '@/types/config';
import { withFieldDefaults } from '@/utils/notificationConfig';
import type { NotificationReport } from '@/utils/notificationReport';
import { escapeQqLine, renderQqMarkdown } from '@/utils/notificationRenderers';
import { notificationSecrets, sanitizeNotificationText } from '@/utils/notificationText';
import i18n from '@/i18n';
import { loggers } from '@/utils/logger';
import { normalizeDeliveryResult, type LegacyChannelResult } from '@/utils/notificationDeliveryHistory';

async function deliver(
  configs: ExternalNotificationConfig[],
  source: DeliverySource,
  send: () => Promise<(ChannelDeliveryResult | LegacyChannelResult)[]>,
): Promise<void> {
  if (!configs.length) return;
  const generation = useAppStore.getState().beginNotificationDispatch(configs.map(({ id }) => id), source);
  let results: ChannelDeliveryResult[];
  try {
    results = (await send()).map(normalizeDeliveryResult);
  } catch {
    // The IPC response may have been lost after the backend started sending.
    results = configs.map(({ id, type }) => normalizeDeliveryResult({ id, type, success: false }));
  }
  if (results.some(({ success }) => !success)) {
    loggers.app.warn(i18n.t('notificationReport.reportDispatchError'));
  }
  useAppStore.getState().finishNotificationDispatch(generation, results, source);
}

export function dispatchExternalNotification(
  configs: ExternalNotificationConfig[],
  title: string,
  content: string,
  source: DeliverySource = 'run',
  context?: { report: NotificationReport; delivery: ExternalNotificationDeliverySettings },
): Promise<void> {
  const enabledConfigs = configs.filter((config) => config.enabled !== false);
  return deliver(enabledConfigs, source, () => {
    let markdown: string | undefined;
    const channels = enabledConfigs.map((raw) => {
      const config = withFieldDefaults(raw);
      if (config.type !== 'qqBot' || config.format !== 'markdown') return config;
      markdown ??= context
        ? renderQqMarkdown(context.report, context.delivery)
        : [title, content].map((line) =>
            escapeQqLine(sanitizeNotificationText(line, 256, notificationSecrets(configs)))).join('\n');
      return { ...config, qqMarkdown: markdown };
    });
    return invoke<ChannelDeliveryResult[]>('send_external_notifications_v2', { configs: channels, title, content });
  });
}

export async function testExternalNotification(config: ExternalNotificationConfig, locale?: string): Promise<void> {
  if (useAppStore.getState().notificationDeliveryHistory.pendingTests.has(config.id)) return;
  return deliver([config], 'test', async () => [
    await invoke<ChannelDeliveryResult>('test_external_notification_v2', { config: withFieldDefaults(config), locale }),
  ]);
}
