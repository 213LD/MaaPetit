import { useEffect, useRef } from 'react';
import { beginSubscriptionNotification } from './subscriptionNotification';
import type { AggregatorListData } from '@/market/contract';
import i18n from '@/i18n';
import { aggregatorFetch, aggregatorWindowKey } from '@/services/aggregatorService';
import { isTauri } from '@/utils/paths';

import {
  buildAggregatorReminderItemText,
  dispatchDueAggregatorItemSubscriptions,
  loadAggregatorItemSubscriptions,
  saveAggregatorItemSubscriptions,
} from '@/aggregator/aggregatorItemSubscriptions';
import { loggers } from '@/utils/logger';

const CHECK_INTERVAL_MS = 30_000;
const RETRY_INTERVAL_MS = 5 * 60_000;

export function useAggregatorItemSubscriptionNotifier(): void {
  const running = useRef(false);
  const retryAt = useRef(0);
  const sentDuringSession = useRef(new Set<string>());

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;

    const checkSubscriptions = async () => {
      if (!active || running.current || Date.now() < retryAt.current) return;

      const subscriptions = loadAggregatorItemSubscriptions()
        .filter((item) => !sentDuringSession.current.has(item.id));
      if (!subscriptions.some((item) => !item.sentAt && item.remindAt <= Date.now())) return;

      running.current = true;
      let notification: Awaited<ReturnType<typeof beginSubscriptionNotification>> = null;
      try {
        notification = await beginSubscriptionNotification('shopping');
        if (!notification || !active) return;
        const plan = notification;
        const result = await dispatchDueAggregatorItemSubscriptions(
          subscriptions,
          Date.now(),
          async (itemName) => {
            const response = await aggregatorFetch<AggregatorListData>({
              endpoint: 'shop_items',
              search: itemName,
              page: 1,
              limit: 50,
            });
            if (response.stale || response.windowKey !== aggregatorWindowKey('shop_items')) {
              throw new Error('Shop item data is stale');
            }
            return response.data.items ?? [];
          },
          (content) => active
            ? plan.submit(i18n.t('aggregator.subscriptions.notificationTitle'), content)
            : Promise.resolve(false),
          (itemName, listings) => buildAggregatorReminderItemText(itemName, listings, {
            noListings: i18n.t('aggregator.subscriptions.notificationNoListings'),
            noStarCodes: i18n.t('aggregator.subscriptions.notificationNoStarCodes'),
            starCodes: i18n.t('aggregator.subscriptions.notificationStarCodes'),
          }),
          (items) => {
            const current = loadAggregatorItemSubscriptions();
            return items.filter((snapshot) => current.some((item) =>
              item.id === snapshot.id && item.remindAt === snapshot.remindAt && !item.sentAt
                && item.remindAt <= Date.now() && !sentDuringSession.current.has(item.id),
            ));
          },
        );

        if (result.sentIds.length) {
          for (const id of result.sentIds) sentDuringSession.current.add(id);
          const sentIds = new Set(result.sentIds);
          const current = loadAggregatorItemSubscriptions();
          const scheduledTimes = new Map(subscriptions.map((item) => [item.id, item.remindAt]));
          const sentAt = Date.now();
          const updated = current.map((item) => sentIds.has(item.id) && scheduledTimes.get(item.id) === item.remindAt && !item.sentAt
            ? { ...item, sentAt, unconfirmed: result.unconfirmed ? true as const : undefined }
            : item);
          if (!saveAggregatorItemSubscriptions(updated)) {
            loggers.app.warn('购物提醒已发送，但本机未能保存提醒状态。');
            retryAt.current = Date.now() + RETRY_INTERVAL_MS;
            return;
          }
        }
        retryAt.current = result.retryIds.length ? Date.now() + RETRY_INTERVAL_MS : 0;
      } catch (error) {
        retryAt.current = Date.now() + RETRY_INTERVAL_MS;
        loggers.app.warn('聚合站购物提醒暂时无法发送:', error);
      } finally {
        try {
          await notification?.cancel();
        } catch (error) {
          loggers.app.warn('聚合站通知计划暂时无法释放:', error);
        } finally {
          running.current = false;
        }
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
