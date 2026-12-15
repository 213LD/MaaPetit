import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import type { ChannelDeliveryResult, DeliveryHistory, DeliveryStatus } from '@/stores/types';
import { HelpTip } from '@/components/ui/HelpTip';

const deliveryStatuses: DeliveryStatus[] = ['accepted', 'failed', 'partial', 'unknown', 'not_attempted'];
const deliveryStatusPill: Record<DeliveryStatus, string> = {
  accepted: 'mp-pill-ok',
  failed: 'mp-pill-danger',
  partial: 'mp-pill-warn',
  unknown: 'mp-pill-warn',
  not_attempted: '',
};

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function DeliveryReceipt({ result, feedback }: {
  result: ChannelDeliveryResult;
  feedback?: string;
}) {
  const { t } = useTranslation();
  return (
    <>
      <span className={clsx('mp-pill', deliveryStatusPill[result.status])}>
        {t(`notification.deliveryStatus.${result.status}`)}
      </span>
      {result.phase && <> · {t(`notification.deliveryPhase.${result.phase}`)}</>}
      {result.totalSegments !== null && (
        <> · {t('notification.deliverySegments', { accepted: result.acceptedSegments, total: result.totalSegments })}</>
      )}
      {(feedback || result.error) && <> · {feedback || result.error}</>}
    </>
  );
}

export function LatestDelivery({ latest }: Pick<DeliveryHistory, 'latest'>) {
  const { t } = useTranslation();
  if (!latest) return null;
  return (
    <div className="space-y-2">
      <div className="inline-flex items-center gap-1 text-sm font-bold text-text-primary">
        <span>{t('notification.lastSend')}</span>
        <HelpTip
          alwaysVisible
          content={t('notification.historyHint')}
        />
      </div>
      <div className="mp-card px-4 py-3 text-xs space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {deliveryStatuses.map((status) => {
              const count = latest.results.filter((result) => result.status === status).length;
              return count > 0 && (
                <span key={status} className={clsx('mp-pill', deliveryStatusPill[status])}>
                  {t(`notification.deliveryStatus.${status}`)} {count}
                </span>
              );
            })}
            {latest.source === 'test' && (
              <>
                <span className="text-text-muted">·</span>
                <span className="text-text-secondary">{t('notification.lastSendTest')}</span>
              </>
            )}
          </div>
          <span className="font-mono text-text-muted tabular-nums">
            {formatClock(latest.at)}
          </span>
        </div>
      </div>
    </div>
  );
}
