import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BellRing, Bell, Trash2, TrendingUp } from 'lucide-react';
import { toast } from 'sonner';
import { DEFAULT_VEGETABLE_CROPS } from './aggregatorUtils';
import {
  addAggregatorVegetablePriceSubscription,
  MAX_VEGETABLE_PRICE_SUBSCRIPTIONS,
  removeAggregatorVegetablePriceSubscription,
  type AggregatorVegetablePriceSubscription,
} from '@/aggregator/aggregatorVegetablePriceSubscriptions';
import { buttonClass, Field, primaryClass } from './AggregatorDialog';
import { SelectDropdown } from '../ui/SelectDropdown';

export function AggregatorVegetablePriceSubscriptionsPanel({
  subscriptions,
  onChange,
  notificationConfigured,
  onOpenNotificationSettings,
}: {
  subscriptions: AggregatorVegetablePriceSubscription[];
  onChange: (next: AggregatorVegetablePriceSubscription[]) => boolean;
  notificationConfigured: boolean;
  onOpenNotificationSettings: () => void;
}) {
  const { t } = useTranslation();
  const [crop, setCrop] = useState<string>(DEFAULT_VEGETABLE_CROPS[0] ?? '');

  const add = (scope: string | null) => {
    const result = addAggregatorVegetablePriceSubscription(subscriptions, scope);
    if (result.status === 'duplicate') {
      toast.info(t('aggregator.priceSubscriptions.duplicate'));
      return;
    }
    if (result.status === 'limit') {
      toast.info(t('aggregator.priceSubscriptions.limit', { count: MAX_VEGETABLE_PRICE_SUBSCRIPTIONS }));
      return;
    }
    if (result.status !== 'added') {
      toast.info(t('aggregator.priceSubscriptions.invalid'));
      return;
    }
    if (!onChange(result.subscriptions)) {
      toast.error(t('aggregator.priceSubscriptions.saveFailed'));
      return;
    }
    toast.success(t('aggregator.priceSubscriptions.added'));
  };

  const remove = (id: string) => {
    if (onChange(removeAggregatorVegetablePriceSubscription(subscriptions, id))) {
      toast.success(t('aggregator.priceSubscriptions.removed'));
    } else {
      toast.error(t('aggregator.priceSubscriptions.saveFailed'));
    }
  };

  return (
    <section className="flex-1 flex flex-col gap-4" aria-labelledby="aggregator-price-subscriptions-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-accent" />
            <h2 id="aggregator-price-subscriptions-heading" className="text-base font-semibold">{t('aggregator.priceSubscriptions.title')}</h2>
            <span className="mp-pill mp-pill-accent tabular-nums">{subscriptions.length}</span>
          </div>
          <p className="text-xs text-text-muted mt-1 max-w-2xl">{t('aggregator.priceSubscriptions.description')}</p>
        </div>
      </div>

      {!notificationConfigured && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-[8px] border border-warning/40 bg-warning/10 px-3 py-2.5 text-xs text-text-primary">
          <span>{t('aggregator.priceSubscriptions.notificationSetupHint')}</span>
          <button type="button" className={buttonClass} onClick={onOpenNotificationSettings}><Bell className="w-3.5 h-3.5" />{t('aggregator.priceSubscriptions.openNotificationSettings')}</button>
        </div>
      )}

      <div className="mp-card p-4 flex flex-col gap-3">
        <Field label={t('aggregator.priceSubscriptions.cropLabel')}>
          <SelectDropdown
            ariaLabel={t('aggregator.priceSubscriptions.cropLabel')}
            value={crop}
            onChange={setCrop}
            options={DEFAULT_VEGETABLE_CROPS.map((name) => ({ value: name, label: name }))}
            minMenuWidth={160}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryClass} disabled={!crop || subscriptions.length >= MAX_VEGETABLE_PRICE_SUBSCRIPTIONS} onClick={() => add(crop)}>
            <BellRing className="w-4 h-4" />{t('aggregator.priceSubscriptions.addCrop')}
          </button>
          <button type="button" className={buttonClass} disabled={subscriptions.length >= MAX_VEGETABLE_PRICE_SUBSCRIPTIONS} onClick={() => add(null)}>
            <TrendingUp className="w-4 h-4" />{t('aggregator.priceSubscriptions.addAll')}
          </button>
        </div>
        <p className="text-xs text-text-muted">{t('aggregator.priceSubscriptions.refreshHint')}</p>
      </div>

      {subscriptions.length ? (
        <ul className="grid grid-cols-1 md:grid-cols-2 gap-3 content-start">
          {subscriptions.map((subscription) => (
            <li key={subscription.id} className="mp-card p-4 flex items-center justify-between gap-3 min-w-0">
              <div className="flex items-center gap-3 min-w-0">
                <span className="w-9 h-9 rounded-full bg-[var(--mp-accent-soft)] text-accent inline-flex items-center justify-center shrink-0">
                  {subscription.crop ? <BellRing className="w-4 h-4" /> : <TrendingUp className="w-4 h-4" />}
                </span>
                <div className="min-w-0">
                  <h3 className="font-semibold text-sm truncate">{subscription.crop ?? t('aggregator.priceSubscriptions.allCrops')}</h3>
                  <p className="text-xs text-text-muted mt-0.5">{subscription.crop ? t('aggregator.priceSubscriptions.cropScope') : t('aggregator.priceSubscriptions.allScope')}</p>
                </div>
              </div>
              <button type="button" className={`${buttonClass} shrink-0`} aria-label={t('aggregator.priceSubscriptions.remove')} title={t('aggregator.priceSubscriptions.remove')} onClick={() => remove(subscription.id)}>
                <Trash2 className="w-3.5 h-3.5" />{t('aggregator.priceSubscriptions.remove')}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="flex-1 min-h-40 rounded-[8px] border border-dashed border-border-strong bg-bg-elevated flex items-center justify-center text-center p-8 text-sm text-text-muted">
          {t('aggregator.priceSubscriptions.empty')}
        </div>
      )}
    </section>
  );
}
