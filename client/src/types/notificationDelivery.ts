export type DeliveryStatus = 'accepted' | 'failed' | 'partial' | 'unknown' | 'not_attempted';
export type DeliveryPhase = 'validation' | 'token' | 'connect' | 'send' | 'response' | 'finished';
export type SegmentState = 'not_started' | 'in_flight' | 'accepted' | 'rejected' | 'unknown';

export interface ChannelDeliveryResult {
  id: string;
  type: string;
  success: boolean;
  error: string | null;
  status: DeliveryStatus;
  phase: DeliveryPhase | null;
  acceptedSegments: number;
  totalSegments: number | null;
  currentSegment: { index: number | null; state: SegmentState };
  safeErrorCode: string | null;
}

export type HistorySource = 'completed' | 'failed' | 'stopped' | 'startFailed'
  | 'fishingProgress' | 'fishingNoCatch' | 'radiantCatch' | 'shopping' | 'vegetablePrice' | 'test';

type Evidence = Omit<ChannelDeliveryResult, 'id' | 'type' | 'success' | 'error'>;

export type HistoryChannel = { id: string; type: 'customWebhook' | 'qqBot' | 'clawbotLive' | 'other' }
  & (Evidence | { status?: undefined });

export interface NotificationRequest {
  requestId: string;
  source: HistorySource;
  runId: string | null;
  startedAt: number;
  finishedAt: number | null;
  channels: HistoryChannel[];
  omittedChannels?: number;
}

export interface NotificationHistorySnapshot {
  automatic: NotificationRequest[];
  tests: NotificationRequest[];
}
