import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { RefreshCw } from 'lucide-react';
import { aggregatorMutate } from '@/services/aggregatorService';
import type { AggregatorChannel } from '@/types/aggregator';
import { AggregatorDialog, buttonClass, primaryClass } from './AggregatorDialog';
import { AggregatorItemVisual } from './AggregatorItemVisual';
import { resolveAggregatorItemIcons } from './aggregatorIcons';
import { AGGREGATOR_CHANNELS, formatItemTimestamp, getAggregatorErrorKey } from './aggregatorUtils';
import { buildDelistRequest, forgetMyPost, getMyPostIconInput, loadMyPosts, MY_POST_DELIST_ACTIONS, type MyPost } from './aggregatorMyPosts';

const rowButton = `${buttonClass} !px-2 !py-1 !min-h-8 text-xs`;

export function MyPostsDialog({ onClose, onChanged }: { onClose: () => void; onChanged: (channel: AggregatorChannel) => void }) {
  const { t } = useTranslation();
  const [posts, setPosts] = useState<MyPost[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [confirmKey, setConfirmKey] = useState<string | null>(null), [busyKey, setBusyKey] = useState<string | null>(null);
  const sequence = useRef(0), lock = useRef(false);
  const now = Date.now();

  const load = useCallback(async () => {
    const current = ++sequence.current;
    setLoading(true); setError(''); setConfirmKey(null);
    try {
      const next = await loadMyPosts();
      if (sequence.current === current) setPosts(next);
    } catch (cause) {
      if (sequence.current === current) setError(t(getAggregatorErrorKey(cause)));
    } finally {
      if (sequence.current === current) setLoading(false);
    }
  }, [t]);
  useEffect(() => {
    void load();
    return () => { sequence.current++; };
  }, [load]);

  const delist = async (post: MyPost) => {
    const request = buildDelistRequest(post);
    if (!request || lock.current) return;
    sequence.current++;
    setLoading(false);
    lock.current = true; setBusyKey(post.key);
    try {
      await aggregatorMutate(request);
      forgetMyPost(post);
      setPosts(list => list.filter(item => item.key !== post.key));
      setConfirmKey(null);
      toast.success(t('aggregator.myPosts.delisted', { name: post.name || t('aggregator.unnamed') }));
      onChanged(post.channel);
    } catch (cause) {
      toast.error(t(getAggregatorErrorKey(cause)));
    } finally {
      lock.current = false; setBusyKey(null);
    }
  };

  const actionLabel = (post: MyPost) => post.channel === 'vegetable_price' || post.channel === 'consignment' ? t('common.delete') : t('aggregator.closePost');
  const actions = (post: MyPost) => {
    if (post.ended) return null;
    if (!MY_POST_DELIST_ACTIONS[post.channel]) return <span className="text-xs text-text-muted">{t('aggregator.myPosts.cannotDelist')}</span>;
    if (!post.ownerToken) return <span className="text-xs text-text-muted">{t('aggregator.noOwnerToken')}</span>;
    if (confirmKey === post.key) {
      return <div className="flex items-center gap-1.5">
        <button type="button" className={rowButton} disabled={loading || busyKey !== null} onClick={() => setConfirmKey(null)}>{t('common.cancel')}</button>
        <button type="button" className={`${primaryClass} mp-btn-sm !min-h-8 text-xs`} disabled={loading || busyKey !== null} onClick={() => void delist(post)}>{busyKey === post.key ? t('common.loading') : t('common.confirm')}</button>
      </div>;
    }
    return <button type="button" className={rowButton} disabled={loading || busyKey !== null} onClick={() => setConfirmKey(post.key)}>{actionLabel(post)}</button>;
  };

  const groups = AGGREGATOR_CHANNELS.map(channel => ({ channel, posts: posts.filter(post => post.channel === channel) })).filter(group => group.posts.length > 0);

  return <AggregatorDialog
    width={680}
    title={t('aggregator.myPosts.title')}
    busy={busyKey !== null}
    onClose={onClose}
    footer={<>
      <button type="button" className={`${buttonClass} mr-auto`} disabled={loading || busyKey !== null} onClick={() => void load()}><RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />{t('aggregator.refresh')}</button>
      <button type="button" className={buttonClass} disabled={busyKey !== null} onClick={onClose}>{t('common.close')}</button>
    </>}
  >
    <p className="text-xs text-text-secondary leading-relaxed">{t('aggregator.myPosts.hint')}</p>
    {loading && !posts.length ? <p role="status" className="text-sm text-text-muted">{t('common.loading')}</p>
      : error ? <p role="alert" className="text-sm text-error">{t('aggregator.loadFailed')} {error}</p>
        : !groups.length ? <p className="py-6 text-center text-sm text-text-muted">{t('aggregator.myPosts.empty')}</p>
          : groups.map(group => <section key={group.channel} aria-labelledby={`my-posts-${group.channel}`} className="space-y-1">
            <h3 id={`my-posts-${group.channel}`} className="flex items-center gap-2 text-xs font-semibold text-text-secondary">
              <span>{t(`aggregator.channels.${group.channel}`)}</span>
              <span className="tabular-nums text-text-muted">{group.posts.length}</span>
            </h3>
            <ul className="divide-y divide-border rounded-[8px] border border-border">
              {group.posts.map(post => <li key={post.key} data-my-post={post.key} className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 ${post.ended ? 'opacity-60' : ''}`}>
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <AggregatorItemVisual variant="list" icons={resolveAggregatorItemIcons(post.channel, getMyPostIconInput(post))} />
                  <div className="min-w-0">
                    <p className="text-sm font-medium break-words">{post.name || t('aggregator.unnamed')}{post.count !== null && <span className="ml-1.5 text-xs font-normal text-text-secondary tabular-nums">×{post.count}</span>}</p>
                    <p className="flex flex-wrap items-center gap-1.5 text-xs text-text-muted">
                      {post.createdAt && <time className="tabular-nums">{formatItemTimestamp(post.createdAt, now)}</time>}
                      {post.starCode && <span className="font-mono">{post.starCode}</span>}
                      {post.pending && <span className="mp-pill mp-pill-warn">{t('aggregator.myPosts.pending')}</span>}
                      {post.ended && <span className="mp-pill mp-pill-neutral">{t('aggregator.completed')}</span>}
                    </p>
                  </div>
                </div>
                {confirmKey === post.key && <p className="basis-full text-xs text-text-secondary order-last sm:order-none sm:basis-auto">{t('aggregator.confirmMessage', { name: post.name || t('aggregator.unnamed') })}</p>}
                {actions(post)}
              </li>)}
            </ul>
          </section>)}
  </AggregatorDialog>;
}
