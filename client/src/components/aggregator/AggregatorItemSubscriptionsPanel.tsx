import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, BellRing, CalendarClock, Settings, Star, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  addAggregatorItemSubscription,
  defaultAggregatorReminderTime,
  loadSavedAggregatorFavoriteNames,
  MAX_ITEM_SUBSCRIPTIONS,
  removeAggregatorItemSubscription,
  toDateTimeLocalValue,
  type AggregatorItemSubscription,
} from '@/aggregator/aggregatorItemSubscriptions';
import { buttonClass, Field, inputClass, primaryClass } from './AggregatorDialog';
import { CatalogItemNameInput } from './CatalogItemNameInput';
import { useAppStore } from '@/stores/appStore';

export function AggregatorItemSubscriptionsPanel({
  subscriptions,
  initialItemName,
  onChange,
  notificationConfigured,
  onOpenNotificationSettings,
}: {
  subscriptions: AggregatorItemSubscription[];
  initialItemName: string;
  onChange: (next: AggregatorItemSubscription[]) => boolean;
  notificationConfigured: boolean;
  onOpenNotificationSettings: () => void;
}) {
  const { t, i18n } = useTranslation();
  const aggregatorSource = useAppStore((state) => state.aggregatorSource ?? 'cn');
  const [itemName, setItemName] = useState(initialItemName);
  const [remindAt, setRemindAt] = useState(() => toDateTimeLocalValue(defaultAggregatorReminderTime()));
  const [favorites, setFavorites] = useState(loadSavedAggregatorFavoriteNames);
  const itemNameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialItemName) setItemName(initialItemName);
  }, [initialItemName]);

  const addItem = (event: FormEvent) => {
    event.preventDefault();
    const timestamp = new Date(remindAt).getTime();
    if (!itemName.trim()) {
      toast.info(t('aggregator.subscriptions.nameRequired'));
      return;
    }
    if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
      toast.info(t('aggregator.subscriptions.timeMustBeFuture'));
      return;
    }
    const result = addAggregatorItemSubscription(subscriptions, itemName, timestamp);
    if (result.status === 'duplicate') {
      toast.info(t('aggregator.subscriptions.duplicate'));
      return;
    }
    if (result.status === 'limit') {
      toast.info(t('aggregator.subscriptions.limit', { count: MAX_ITEM_SUBSCRIPTIONS }));
      return;
    }
    if (result.status !== 'added') {
      toast.info(t('aggregator.subscriptions.invalid'));
      return;
    }
    if (!onChange(result.subscriptions)) {
      toast.error(t('aggregator.subscriptions.saveFailed'));
      return;
    }
    toast.success(t('aggregator.subscriptions.added'));
    setItemName('');
    setRemindAt(toDateTimeLocalValue(defaultAggregatorReminderTime()));
    setFavorites(loadSavedAggregatorFavoriteNames());
  };

  const selectFavorite = (name: string) => {
    setItemName(name);
    itemNameInputRef.current?.focus();
  };

  const remove = (id: string) => {
    if (onChange(removeAggregatorItemSubscription(subscriptions, id))) {
      toast.success(t('aggregator.subscriptions.removed'));
    } else {
      toast.error(t('aggregator.subscriptions.saveFailed'));
    }
  };

  const formatReminderTime = (timestamp: number) => new Intl.DateTimeFormat(i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(timestamp);

  return (
    <div className="flex-1 flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <BellRing className="w-4 h-4 text-accent" />
            <h2 id="aggregator-subscriptions-heading" className="text-base font-semibold">{t('aggregator.subscriptions.title')}</h2>
            <span className="mp-pill mp-pill-accent tabular-nums">{subscriptions.length}</span>
          </div>
          <p className="mt-1 text-xs text-text-muted">{t('aggregator.subscriptions.hint')}</p>
        </div>
      </div>

      {!notificationConfigured && (
        <div role="status" className="mp-card p-3 flex flex-wrap items-center justify-between gap-3 border-warning/40 bg-warning/5">
          <p className="text-xs leading-5 text-text-secondary">{t('aggregator.subscriptions.notificationSetupNotice')}</p>
          <button type="button" className={`${buttonClass} shrink-0`} onClick={onOpenNotificationSettings}>
            <Settings className="w-3.5 h-3.5" />{t('aggregator.subscriptions.openNotificationSettings')}
          </button>
        </div>
      )}

      <form onSubmit={addItem} className="mp-card p-4 grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_220px_auto] items-end gap-3">
        <div className="flex flex-col gap-1.5 min-w-0 text-xs font-medium text-text-secondary">
          <span>{t('aggregator.subscriptions.itemName')}</span>
          <div id="aggregator-subscription-item-name">
            <CatalogItemNameInput value={itemName} onChange={setItemName} maxLength={64} ariaLabel={t('aggregator.subscriptions.itemName')} placeholder={t('aggregator.subscriptions.itemPlaceholder')} inputRef={itemNameInputRef} source={aggregatorSource} />
          </div>
        </div>
        <Field label={t('aggregator.subscriptions.remindAt')}>
          <input
            className={inputClass}
            type="datetime-local"
            min={toDateTimeLocalValue(Date.now())}
            value={remindAt}
            onChange={(event) => setRemindAt(event.target.value)}
            aria-label={t('aggregator.subscriptions.remindAt')}
          />
        </Field>
        <button type="submit" className={primaryClass}><Bell className="w-3.5 h-3.5" />{t('aggregator.subscriptions.add')}</button>
      </form>

      <section className="mp-card p-4 space-y-3" aria-labelledby="aggregator-subscription-favorites-heading">
        <div className="flex items-center justify-between gap-2">
          <h3 id="aggregator-subscription-favorites-heading" className="text-sm font-semibold flex items-center gap-1.5"><Star className="w-3.5 h-3.5 text-amber-400" />{t('aggregator.subscriptions.fromFavorites')}</h3>
          <button type="button" className={`${buttonClass} !min-h-7 !py-1 text-xs`} onClick={() => setFavorites(loadSavedAggregatorFavoriteNames())}>{t('aggregator.refresh')}</button>
        </div>
        {favorites.length ? (
          <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
            {favorites.map((name) => <button key={name} type="button" className="h-7 px-2.5 rounded-full border border-border bg-bg-elevated text-xs text-text-secondary hover:border-accent hover:text-accent" onClick={() => selectFavorite(name)}>{name}</button>)}
          </div>
        ) : (
          <p className="text-xs text-text-muted">{t('aggregator.subscriptions.noFavorites')}</p>
        )}
      </section>

      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">{t('aggregator.subscriptions.listTitle')}</h3>
        <span className="text-xs text-text-muted tabular-nums">{t('aggregator.subscriptions.count', { count: subscriptions.length })}</span>
      </div>
      {subscriptions.length ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 content-start">
          {subscriptions.map((subscription) => (
            <article key={subscription.id} className="mp-card p-4 flex items-center justify-between gap-3 min-w-0">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-12 h-12 shrink-0 rounded-[10px] border border-border bg-bg-canvas flex items-center justify-center text-accent"><BellRing className="w-5 h-5" /></div>
                <div className="min-w-0">
                  <h4 className="font-semibold text-sm break-words">{subscription.itemName}</h4>
                  <p className="mt-1 text-xs text-text-muted inline-flex items-center gap-1"><CalendarClock className="w-3 h-3" />{formatReminderTime(subscription.remindAt)}</p>
                  <p className="mt-1 text-xs font-medium" role="status">
                    {subscription.unconfirmed ? t('notification.deliveryStatus.unknown')
                      : subscription.sentAt ? t('aggregator.subscriptions.sent') : t('aggregator.subscriptions.pending')}
                  </p>
                </div>
              </div>
              <button type="button" className={`${buttonClass} shrink-0 !px-2`} aria-label={t('aggregator.subscriptions.remove')} title={t('aggregator.subscriptions.remove')} onClick={() => remove(subscription.id)}><Trash2 className="w-3.5 h-3.5" /></button>
            </article>
          ))}
        </div>
      ) : (
        <div className="flex-1 min-h-40 rounded-[8px] border border-dashed border-border-strong bg-bg-elevated flex items-center justify-center text-center p-8 text-sm text-text-muted">{t('aggregator.subscriptions.empty')}</div>
      )}
    </div>
  );
}
