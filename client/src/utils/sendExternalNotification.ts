import { command } from '@/services/hostClient';
import { automaticWeixin, currentWeixin, handleWeixinResult } from '@/utils/weixinSession';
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
import { isChannelLocked } from '@/utils/lockedSecrets';

async function deliver(
  configs: { id: string; type: string }[],
  source: DeliverySource,
  send: () => Promise<(ChannelDeliveryResult | LegacyChannelResult)[]>,
): Promise<boolean> {
  if (!configs.length) return false;
  const generation = useAppStore.getState().beginNotificationDispatch(configs.map(({ id }) => id), source);
  let results: ChannelDeliveryResult[];
  try {
    results = (await send()).map(normalizeDeliveryResult);
  } catch {
    // The IPC response may have been lost after the backend started sending.
    results = configs.map(({ id, type }) => normalizeDeliveryResult({ id, type, success: false }));
  }
  results.forEach(handleWeixinResult);
  if (results.some(result => !result.success && !(result.type === 'clawbotLive' && result.safeErrorCode === 'weixin_candidate'))) {
    loggers.app.warn(i18n.t('notificationReport.reportDispatchError'));
  }
  useAppStore.getState().finishNotificationDispatch(generation, results, source);
  return results.some(({ success }) => success);
}

type DeliveryContext =
  | { report: NotificationReport; delivery: ExternalNotificationDeliverySettings; weixinId?: string }
  | { multilineContent: true };

function reportRecipient(source: DeliverySource, context?: DeliveryContext) {
  // Shopping reminders also use the run source, but have no verified report recipient.
  if (source !== 'run' || !context || !('report' in context) || !context.weixinId) return null;
  const current = automaticWeixin();
  return current?.id === context.weixinId ? current : null;
}

function formatMarkdown(
  configs: ExternalNotificationConfig[], title: string, content: string, context?: DeliveryContext,
) {
  if (context && 'report' in context) return renderQqMarkdown(context.report, context.delivery);
  const secrets = notificationSecrets(configs);
  const lines = context?.multilineContent ? [title, ...content.split(/\r?\n/)] : [title, content];
  return lines.map(line => escapeQqLine(sanitizeNotificationText(line, 256, secrets))).join('\n');
}

export function dispatchExternalNotification(
  configs: ExternalNotificationConfig[],
  title: string,
  content: string,
  source: DeliverySource = 'run',
  context?: DeliveryContext,
): Promise<boolean> {
  const state = useAppStore.getState();
  const storeConfigs = state.externalNotification?.configs;
  const enabledConfigs = configs.filter((config, index) => {
    const storeIdx = storeConfigs ? storeConfigs.indexOf(config) : index;
    return (
      config.enabled !== false &&
      !isChannelLocked(state.lockedSecrets, config.id, storeIdx >= 0 ? storeIdx : index)
    );
  });
  const wx = reportRecipient(source, context);
  return deliver(wx ? [...enabledConfigs, wx] : enabledConfigs, source, () => {
    let markdown: string | undefined;
    const channels = enabledConfigs.map((raw) => {
      const config = withFieldDefaults(raw);
      if (config.type !== 'qqBot' || config.format !== 'markdown') return config;
      markdown ??= formatMarkdown(configs, title, content, context);
      return { ...config, qqMarkdown: markdown };
    });
    return invoke<ChannelDeliveryResult[]>('send_external_notifications_v2', { configs: wx ? [...channels, wx] : channels, title, content });
  });
}

export function testExternalNotification(config: ExternalNotificationConfig, locale?: string) {
  const state = useAppStore.getState();
  const idx = state.externalNotification?.configs?.indexOf(config) ?? -1;
  if (isChannelLocked(state.lockedSecrets, config.id, idx >= 0 ? idx : undefined)) {
    return Promise.resolve();
  }
  return testChannel(withFieldDefaults(config), locale);
}

export function testWeixinNotification(id: string, locale?: string) {
  const config = currentWeixin();
  if (config?.id === id) return testChannel(config, locale);
}

const TEST_CLICK_WINDOW_MS = 750;
const recentTestClicks = new Map<string, number>();

async function testChannel(config: { id: string; type: string }, locale?: string) {
  const now = performance.now();
  for (const [id, until] of recentTestClicks) {
    if (until <= now) recentTestClicks.delete(id);
  }
  const id = JSON.stringify([config.type, config.id]);
  if (recentTestClicks.has(id) || useAppStore.getState().notificationDeliveryHistory.pendingTests.has(config.id)) return;

  // A fast receipt can clear the in-flight state before the second click arrives.
  recentTestClicks.set(id, now + TEST_CLICK_WINDOW_MS);
  return deliver([config], 'test', async () => [
    await command<ChannelDeliveryResult>('test_external_notification_v2', '/notifications/test', { config, locale }),
  ]);
}
