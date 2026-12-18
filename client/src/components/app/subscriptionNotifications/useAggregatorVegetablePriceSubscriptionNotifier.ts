import { useEffect, useRef } from 'react';
import { beginSubscriptionNotification } from './subscriptionNotification';
import type { AggregatorListData } from '@/market/contract';
import i18n from '@/i18n';
import { aggregatorFetch } from '@/services/aggregatorService';
import { isTauri } from '@/utils/paths';

import { loggers } from '@/utils/logger';
import {
  buildAggregatorVegetablePriceAlertText,
  dispatchAggregatorVegetablePriceSubscriptions,
  loadAggregatorVegetablePriceSubscriptions,
  saveAggregatorVegetablePriceSubscriptions,
  type VegetablePriceSessionHigh,
} from '@/aggregator/aggregatorVegetablePriceSubscriptions';

const CHECK_INTERVAL_MS = 5 * 60_000;
const MIN_WAKE_INTERVAL_MS = 30_000;
const RETRY_INTERVAL_MS = 5 * 60_000;

export function useAggregatorVegetablePriceSubscriptionNotifier(): void {
  const running = useRef(false);
  const retryAt = useRef(0);
  const lastCheckAt = useRef(0);
  const sentHighBySubscription = useRef(new Map<string, VegetablePriceSessionHigh>());

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;

    const checkSubscriptions = async () => {
      const checkedAt = Date.now();
      if (!active || running.current || checkedAt < retryAt.current || checkedAt - lastCheckAt.current < MIN_WAKE_INTERVAL_MS) return;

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
            });
            return {
              items: response.data.items ?? [],
              stale: response.stale,
              windowKey: response.windowKey,
            };
          },
          // Keep the high-water mark for uncertain sends too. A higher price
          // or a new market window remains a distinct notification.
          async (content) => (await plan.submit(i18n.t('aggregator.priceSubscriptions.notificationTitle'), content)) !== false,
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
            sentHighs: sentHighBySubscription.current,
            isActive: () => active,
            onFetchError: (_subscription, error) => {
              loggers.app.warn('聚合站菜价订阅读取失败，已跳过该项:', error);
            },
          },
        );
        if (result.delivered.length) {
          for (const alert of result.delivered) {
            sentHighBySubscription.current.set(alert.subscription.id, {
              windowKey: alert.windowKey,
              price: alert.price,
            });
          }
          const deliveredById = new Map(result.delivered.map((alert) => [alert.subscription.id, alert]));
          const current = loadAggregatorVegetablePriceSubscriptions();
          const updated = current.map((subscription) => {
            const alert = deliveredById.get(subscription.id);
            return alert && subscription.crop === alert.subscription.crop
              ? { ...subscription, lastNotifiedWindow: alert.windowKey, lastNotifiedPrice: alert.price }
              : subscription;
          });
          if (!saveAggregatorVegetablePriceSubscriptions(updated)) {
            loggers.app.warn('菜价提醒已发送，但本机未能保存提醒状态。');
            retryAt.current = Date.now() + RETRY_INTERVAL_MS;
            return;
          }
        }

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
