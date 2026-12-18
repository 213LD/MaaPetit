import { useEffect, useRef } from 'react';
import { beginSubscriptionNotification } from './subscriptionNotification';
import type { AggregatorListData } from '@/market/contract';
import i18n from '@/i18n';
import { aggregatorFetch } from '@/services/aggregatorService';
import { isTauri } from '@/utils/paths';
import { useAppStore } from '@/stores/appStore';

import { loggers } from '@/utils/logger';
import {
  buildAggregatorVegetablePriceAlertText,
  dispatchAggregatorVegetablePriceSubscriptions,
  loadAggregatorVegetablePriceSubscriptions,
  persistVegetablePriceDispatch,
  retryVegetablePriceSettlement,
} from '@/aggregator/aggregatorVegetablePriceSubscriptions';

const CHECK_INTERVAL_MS = 5 * 60_000;
const MIN_WAKE_INTERVAL_MS = 30_000;
const RETRY_INTERVAL_MS = 5 * 60_000;

export function useAggregatorVegetablePriceSubscriptionNotifier(): void {
  const running = useRef(false);
  const retryAt = useRef(0);
  const lastCheckAt = useRef(0);
  const lastSource = useRef(useAppStore.getState().aggregatorSource);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;

    const checkSubscriptions = async () => {
      const source = useAppStore.getState().aggregatorSource;
      if (lastSource.current !== source) {
        lastSource.current = source;
        retryAt.current = 0;
        lastCheckAt.current = 0;
      }
      const checkedAt = Date.now();
      if (!active || running.current || checkedAt < retryAt.current || checkedAt - lastCheckAt.current < MIN_WAKE_INTERVAL_MS) return;

      if (!retryVegetablePriceSettlement()) return;
      const subscriptions = loadAggregatorVegetablePriceSubscriptions();
      if (!subscriptions.length) return;

      running.current = true;
      let notification: Awaited<ReturnType<typeof beginSubscriptionNotification>> = null;
      let checked = false;
      try {
        notification = await beginSubscriptionNotification('vegetablePrice');
        if (!notification || !active) return;
        checked = true;
        const plan = notification;
        const result = await dispatchAggregatorVegetablePriceSubscriptions(
          subscriptions,
          checkedAt,
          async (crop) => {
            const response = await aggregatorFetch<AggregatorListData>({
              endpoint: 'vegetable_prices',
              crop: crop ?? undefined,
              sort: 'price',
              order: 'desc',
              page: 1,
              limit: 50,
              ...(source && source !== 'cn' ? { source } : {}),
            });
            return {
              items: response.data.items ?? [],
              stale: response.stale,
              windowKey: response.windowKey,
            };
          },
          // Keep the high-water mark for uncertain sends too. A higher price
          // or a new market window remains a distinct notification.
          (content, batch) => persistVegetablePriceDispatch(batch, plan.requestId, () =>
            plan.submit(i18n.t('aggregator.priceSubscriptions.notificationTitle'), content).then(({ outcome }) =>
                outcome === 'unconfirmed' ? outcome : outcome === 'accepted')),
          (batch) => buildAggregatorVegetablePriceAlertText(batch, {
            allCrops: i18n.t('aggregator.priceSubscriptions.allCrops'),
            highestPrice: i18n.t('aggregator.priceSubscriptions.highestPrice'),
            price: i18n.t('aggregator.priceSubscriptions.price'),
            starCodes: i18n.t('aggregator.priceSubscriptions.starCodes'),
            noStarCodes: i18n.t('aggregator.priceSubscriptions.noStarCodes'),
            currency: i18n.t('aggregator.currency'),
          }),
          loadAggregatorVegetablePriceSubscriptions,
          {
            isActive: () => active,
            onFetchError: (_subscription, error) => {
              loggers.app.warn('聚合站菜价订阅读取失败，已跳过该项:', error);
            },
          },
        );
        retryAt.current = result.sendFailed || result.hadFailures || result.hasMore ? Date.now() + RETRY_INTERVAL_MS : 0;
      } catch (error) {
        retryAt.current = Date.now() + RETRY_INTERVAL_MS;
        loggers.app.warn('聚合站菜价提醒暂时无法发送:', error);
      } finally {
        try {
          await notification?.cancel();
        } catch (error) {
          loggers.app.warn('聚合站通知计划暂时无法释放:', error);
        } finally {
          running.current = false;
        }
        if (active && checked) lastCheckAt.current = Date.now();
      }
    };

    const onWake = () => { void checkSubscriptions(); };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void checkSubscriptions();
    };
    void checkSubscriptions();
    const timer = window.setInterval(() => void checkSubscriptions(), CHECK_INTERVAL_MS);
    window.addEventListener('focus', onWake);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onWake);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);
}
