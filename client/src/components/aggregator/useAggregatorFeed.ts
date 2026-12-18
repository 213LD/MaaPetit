import { useCallback, useEffect, useRef, useState } from 'react';
import { aggregatorFetch, aggregatorCacheStatus, aggregatorClearCache, aggregatorWindowKey, aggregatorWindowJitter, clearAggregatorOwnerTokens } from '@/services/aggregatorService';
import type { AggregatorFetchRequest, AggregatorFetchResponse, AggregatorListData, AggregatorItem, AggregatorCacheStatus, VegetablePresetData } from '@/market/contract';
import { isGametaSource } from './aggregatorUtils';
import { scheduleResetReload } from './resetScheduler';

export const LOCAL_SEARCH_PAGE_LIMIT = 50;
export const LOCAL_SEARCH_MAX_PAGES = 20;
export const SHOP_FILTER_MAX_PAGES = 6;

export interface UseAggregatorFeedOptions {
  /** Aggregate upstream pages (using cached page size 50) for client-side search/filtering & re-pagination. */
  aggregateAllPages?: boolean;
  /** Upper bound on upstream pages scanned when `aggregateAllPages` is enabled. */
  maxPages?: number;
  /** Keep `request.search` when scanning pages (for server-searchable endpoints combined with client filters). */
  preserveSearch?: boolean;
}

export function responseBelongsToWindow(response: AggregatorFetchResponse, now: number) {
  return response.windowKey === aggregatorWindowKey(response.endpoint, now);
}

async function fetchAggregatedPages(
  request: AggregatorFetchRequest,
  forceRefresh: boolean,
  isCancelled: () => boolean,
  maxPages: number,
  preserveSearch: boolean,
): Promise<AggregatorFetchResponse<AggregatorListData> | null> {
  const safeMaxPages = Math.max(1, Math.trunc(maxPages) || LOCAL_SEARCH_MAX_PAGES);
  const { page: _ignoredPage, limit: _ignoredLimit, search: requestSearch, ...rest } = request;
  const base = preserveSearch && requestSearch ? { ...rest, search: requestSearch } : rest;
  const first = await aggregatorFetch<AggregatorListData>({
    ...base,
    page: 1,
    limit: LOCAL_SEARCH_PAGE_LIMIT,
    forceRefresh,
  });
  if (isCancelled() || !responseBelongsToWindow(first, Date.now())) return null;

  const firstItems = Array.isArray(first.data?.items) ? first.data.items : [];
  const reportedTotal = Number(first.data?.pagination?.total ?? firstItems.length);
  const reportedPages = Number(first.data?.pagination?.totalPages ?? 0);
  const reportedLimit = Number(first.data?.pagination?.limit ?? 0);
  const effectivePageSize = reportedLimit > 0
    ? reportedLimit
    : firstItems.length > 0 && reportedTotal > firstItems.length
      ? firstItems.length
      : LOCAL_SEARCH_PAGE_LIMIT;
  const inferredPages = reportedPages > 0
    ? reportedPages
    : reportedTotal > 0
      ? Math.ceil(reportedTotal / effectivePageSize)
      : 1;
  let targetPages = Math.min(
    safeMaxPages,
    Math.max(1, inferredPages, first.data?.hasMore ? 2 : 1),
  );

  const responses: AggregatorFetchResponse<AggregatorListData>[] = [first];
  const seen = new Set<string>();
  const items: AggregatorItem[] = [];
  const appendUnique = (batch: AggregatorItem[]) => {
    for (const item of batch) {
      const key = String(item.id);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  };
  appendUnique(firstItems);

  for (let currentPage = 2; currentPage <= targetPages; currentPage++) {
    if (isCancelled()) return null;
    const next = await aggregatorFetch<AggregatorListData>({
      ...base,
      page: currentPage,
      limit: LOCAL_SEARCH_PAGE_LIMIT,
      forceRefresh,
    });
    if (isCancelled() || !responseBelongsToWindow(next, Date.now())) return null;
    if (next.windowKey !== first.windowKey) return null;

    responses.push(next);
    const pageItems = Array.isArray(next.data?.items) ? next.data.items : [];
    appendUnique(pageItems);

    const nextReportedPages = Number(next.data?.pagination?.totalPages ?? 0);
    const nextReportedTotal = Number(next.data?.pagination?.total ?? 0);
    const nextReportedLimit = Number(next.data?.pagination?.limit ?? 0);
    const nextPageSize = nextReportedLimit > 0 ? nextReportedLimit : effectivePageSize;
    if (nextReportedPages > targetPages) {
      targetPages = Math.min(safeMaxPages, nextReportedPages);
    } else if (nextReportedTotal > 0) {
      const pagesFromTotal = Math.ceil(nextReportedTotal / nextPageSize);
      if (pagesFromTotal > targetPages) {
        targetPages = Math.min(safeMaxPages, pagesFromTotal);
      }
    } else if (next.data?.hasMore && currentPage === targetPages && targetPages < safeMaxPages) {
      targetPages = currentPage + 1;
    }

    if (pageItems.length === 0 && !next.data?.hasMore && currentPage >= inferredPages) break;
  }

  const expiresValues = responses.map(r => r.expiresAt).filter(Number.isFinite);
  const cooldownValues = responses.map(r => r.cooldownUntil).filter(Number.isFinite);
  const expiresAt = expiresValues.length ? Math.min(...expiresValues) : first.expiresAt;
  const cooldownUntil = cooldownValues.length ? Math.max(...cooldownValues) : first.cooldownUntil;
  const stale = responses.some(r => r.stale);
  const degradedReason = responses.find(r => r.degradedReason)?.degradedReason ?? null;
  const source = stale
    ? 'stale_fallback'
    : responses.some(r => r.source === 'network_fresh')
      ? 'network_fresh'
      : first.source;

  return {
    ...first,
    source,
    stale,
    degradedReason,
    expiresAt,
    cooldownUntil,
    data: {
      ...first.data,
      items,
      pagination: {
        page: 1,
        limit: LOCAL_SEARCH_PAGE_LIMIT,
        total: items.length,
        totalPages: 1,
        upstreamTotal: Number.isFinite(reportedTotal) ? Math.max(items.length, reportedTotal) : items.length,
      },
    },
  };
}

export function useAggregatorFeed(request: AggregatorFetchRequest, options: UseAggregatorFeedOptions = {}) {
  const aggregateAllPages = Boolean(options.aggregateAllPages);
  const maxPages = options.maxPages ?? LOCAL_SEARCH_MAX_PAGES;
  const preserveSearch = Boolean(options.preserveSearch);
  const [response, setResponse] = useState<AggregatorFetchResponse<AggregatorListData> | null>(null);
  const [responseAggregated, setResponseAggregated] = useState(false);
  const [responseRequestKey, setResponseRequestKey] = useState('');
  const requestKey = JSON.stringify({ request, aggregateAllPages, maxPages, preserveSearch });
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [reset, setReset] = useState(false);
  const [now, setNow] = useState(Date.now()), [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  const [status, setStatus] = useState<AggregatorCacheStatus | null>(null), [crops, setCrops] = useState<string[]>([]);
  const sequence = useRef(0), inFlight = useRef(false), alive = useRef(true);
  const [metadataReset, setMetadataReset] = useState(0);
  const lastQuery = useRef('');
  const lastMetadataEndpoint = useRef('');
  const windows = useRef(new Map<string, string>()), current = useRef(response);
  const pendingReset = useRef<{ endpoint: string; targetAt: number; cleared: Promise<unknown> } | null>(null);
  const resetEndpoint = useRef<string | null>(null);
  current.current = response;
  const latestRequest = useRef(request); latestRequest.current = request;
  const latestAggregate = useRef(aggregateAllPages); latestAggregate.current = aggregateAllPages;
  const latestMaxPages = useRef(maxPages); latestMaxPages.current = maxPages;
  const latestPreserveSearch = useRef(preserveSearch); latestPreserveSearch.current = preserveSearch;
  useEffect(() => { alive.current = true; return () => { alive.current = false; sequence.current++; }; }, []);
  useEffect(() => {
    const metaKey = `${request.source ?? 'cn'}:${request.endpoint}`;
    if (lastMetadataEndpoint.current !== metaKey) {
      lastMetadataEndpoint.current = metaKey;
      setCrops([]);
    }
    if (!visible) return;
    let cancelled = false;
    void (async () => {
      try {
        if (request.endpoint === 'vegetable_prices') {
          const r = await aggregatorFetch<VegetablePresetData>({
            endpoint: 'vegetable_preset',
            ...(request.source && request.source !== 'cn' ? { source: request.source } : {}),
          });
          if (!cancelled && responseBelongsToWindow(r, Date.now())) setCrops(r.data.crops ?? []);
        }
      } catch { /* optional metadata must not interrupt the feed */ }
    })();
    return () => { cancelled = true; };
  }, [request.endpoint, request.source, visible, metadataReset]);
  const load = useCallback(async (forceRefresh = false) => {
    if (
      !alive.current
      || latestRequest.current !== request
      || latestAggregate.current !== aggregateAllPages
      || latestMaxPages.current !== maxPages
      || latestPreserveSearch.current !== preserveSearch
      || document.visibilityState === 'hidden'
      || pendingReset.current?.endpoint === request.endpoint
    ) return;
    const id = ++sequence.current; inFlight.current = true; setLoading(true); setError('');
    const isCancelled = () => (
      !alive.current
      || latestRequest.current !== request
      || latestAggregate.current !== aggregateAllPages
      || latestMaxPages.current !== maxPages
      || latestPreserveSearch.current !== preserveSearch
      || id !== sequence.current
    );
    try {
      const r = aggregateAllPages
        ? await fetchAggregatedPages(request, forceRefresh, isCancelled, maxPages, preserveSearch)
        : await aggregatorFetch<AggregatorListData>({ ...request, forceRefresh });
      if (!r || isCancelled() || !responseBelongsToWindow(r, Date.now())) return;
      setResponse(r); setResponseAggregated(aggregateAllPages); setResponseRequestKey(requestKey); setReset(false); resetEndpoint.current = null; current.current = r;
      try { const s = await aggregatorCacheStatus(); if (alive.current && id === sequence.current) setStatus(s); } catch { /* status is supplementary */ }
    } catch (cause) {
      if (alive.current && id === sequence.current) { setError(cause instanceof Error ? cause.message : String(cause)); }
    } finally { if (alive.current && id === sequence.current) { inFlight.current = false; setLoading(false); } }
  }, [request, aggregateAllPages, maxPages, preserveSearch, requestKey]);
  useEffect(() => {
    const visibility = () => { setVisible(document.visibilityState !== 'hidden'); setNow(Date.now()); };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, []);
  useEffect(() => {
    sequence.current++; inFlight.current = false;
    const queryKey = requestKey, changed = lastQuery.current !== queryKey;
    lastQuery.current = queryKey;
    if (changed) { current.current = null; setResponse(null); setResponseAggregated(false); setResponseRequestKey(''); setError(''); }
    const key = aggregatorWindowKey(request.endpoint);
    if (!visible) { setLoading(false); return; }
    const rolled = windows.current.has(request.endpoint) && windows.current.get(request.endpoint) !== key && Boolean(key);
    windows.current.set(request.endpoint, key);
    let cancelled = false;
    let cancelReload = () => {};
    const armResetReload = () => {
      cancelReload();
      const pending = pendingReset.current;
      if (!pending || pending.endpoint !== request.endpoint) return;
      cancelReload = scheduleResetReload(pending.targetAt, pending.cleared, () => {
        if (cancelled || document.visibilityState === 'hidden' || pendingReset.current !== pending) return;
        pendingReset.current = null;
        setMetadataReset(value => value + 1); void load();
      });
    };
    const clearReset = (detectedAt: number) => {
      sequence.current++; inFlight.current = false; current.current = null; setResponse(null); setResponseAggregated(false); setResponseRequestKey(''); setCrops([]); setLoading(false); setError(''); setReset(true);
      const e = request.endpoint;
      resetEndpoint.current = e;
      const targetAt = detectedAt + aggregatorWindowJitter();
      if (!isGametaSource(request.source)) {
        clearAggregatorOwnerTokens(e as 'shop_items' | 'vegetable_prices', detectedAt);
      }
      const endpoints = e === 'vegetable_prices' ? ['vegetable_prices', 'vegetable_preset', 'vegetable_export'] as const : ['shop_items'] as const;
      pendingReset.current = { endpoint: e, targetAt, cleared: Promise.allSettled(endpoints.map(endpoint => aggregatorClearCache(endpoint))) };
      armResetReload();
    };
    if (rolled) clearReset(Date.now()); else if (pendingReset.current?.endpoint === request.endpoint) {
      setReset(true); setLoading(false); armResetReload();
    } else {
      setReset(resetEndpoint.current === request.endpoint);
      if (changed || !current.current || Date.now() >= current.current.expiresAt) void load();
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      const time = Date.now(); setNow(time);
      const next = aggregatorWindowKey(request.endpoint, time);
      if (next !== windows.current.get(request.endpoint)) { windows.current.set(request.endpoint, next); clearReset(time); return; }
      // No idle refresh: this clock only paints countdowns and detects reset windows.
    }, 1000);
    return () => { cancelled = true; sequence.current++; inFlight.current = false; cancelReload(); window.clearInterval(timer); };
  }, [load, request.endpoint, visible]);
  const updateItem = (id: string, update: (item: AggregatorItem) => AggregatorItem) => setResponse(r => r && r.endpoint === request.endpoint ? { ...r, data: { ...r.data, items: (r.data.items ?? []).map(item => String(item.id) === id ? update(item) : item) } } : r);
  return { response, responseMatchesRequest: responseRequestKey === requestKey, aggregated: Boolean(response && responseAggregated), loading, error, reset, now, status, crops, load, updateItem, visible, resetPending: pendingReset.current?.endpoint === request.endpoint };
}
