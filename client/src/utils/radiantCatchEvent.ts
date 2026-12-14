import type { ExternalNotificationDeliverySettings } from '@/types/config';
import type { RadiantCatchAgentEvent } from '@/types/radiantCatch';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function parseRadiantCatchEvent(raw: unknown): RadiantCatchAgentEvent | null {
  if (!isRecord(raw) || !isRecord(raw.data)) return null;
  if (
    raw.v !== 1 ||
    raw.kind !== 'fishing.radiant_catch' ||
    raw.data.mode !== 'coastal' ||
    typeof raw.event_id !== 'string' ||
    !/^[A-Za-z0-9-]{1,64}$/.test(raw.event_id) ||
    typeof raw.occurred_at !== 'string' ||
    !raw.occurred_at ||
    raw.occurred_at.length > 64 ||
    typeof raw.instance_id !== 'string' ||
    !raw.instance_id
  ) {
    return null;
  }

  const fishName = raw.data.fish_name;
  if (fishName !== null && (typeof fishName !== 'string' || Array.from(fishName).length > 40)) {
    return null;
  }
  const castIndex = raw.data.cast_index;
  if (castIndex !== null && (!Number.isSafeInteger(castIndex) || (castIndex as number) < 0)) {
    return null;
  }

  return {
    v: 1,
    event_id: raw.event_id,
    kind: 'fishing.radiant_catch',
    occurred_at: raw.occurred_at,
    instance_id: raw.instance_id,
    data: {
      mode: 'coastal',
      fish_name: fishName,
      cast_index: castIndex as number | null,
    },
  };
}

export function shouldSendRadiantExternalNotification(
  delivery: ExternalNotificationDeliverySettings,
  channelCount: number,
  isDesktop: boolean,
): boolean {
  return (
    isDesktop &&
    delivery.enable &&
    delivery.sendOnRadiantCatch !== false &&
    channelCount > 0
  );
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

export function formatRadiantCatchNotification(
  event: RadiantCatchAgentEvent,
  t: Translate,
): { title: string; content: string } {
  return {
    title: t('radiantCatch.notificationTitle'),
    content: event.data.fish_name
      ? t('radiantCatch.notificationFish', { name: event.data.fish_name })
      : t('radiantCatch.notificationFallback'),
  };
}
