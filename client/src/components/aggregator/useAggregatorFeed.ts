import { useCallback, useEffect, useRef, useState } from 'react';
import { aggregatorFetch, aggregatorCacheStatus, aggregatorClearCache, aggregatorWindowKey, aggregatorWindowJitter, clearAggregatorOwnerTokens } from '@/services/aggregatorService';
import type { AggregatorFetchRequest, AggregatorFetchResponse, AggregatorListData, AggregatorItem, AggregatorCacheStatus, VegetablePresetData } from '@/types/aggregator';
import { scheduleResetReload } from './resetScheduler';

export function responseBelongsToWindow(response: AggregatorFetchResponse, now: number) {
  return response.windowKey === aggregatorWindowKey(response.endpoint, now);
}
export function useAggregatorFeed(request: AggregatorFetchRequest) {
  const [response, setResponse] = useState<AggregatorFetchResponse<AggregatorListData> | null>(null);
  const [responseRequestKey, setResponseRequestKey] = useState('');
  const requestKey = JSON.stringify(request);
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
  useEffect(() => { alive.current = true; return () => { alive.current = false; sequence.current++; }; }, []);
  useEffect(() => {
    if (lastMetadataEndpoint.current !== request.endpoint) {
      lastMetadataEndpoint.current = request.endpoint;
      setCrops([]);
    }
    if (!visible) return;
    let cancelled = false;
    void (async () => {
      try {
        if (request.endpoint === 'vegetable_prices') {
          const r = await aggregatorFetch<VegetablePresetData>({ endpoint: 'vegetable_preset' });
          if (!cancelled && responseBelongsToWindow(r, Date.now())) setCrops(r.data.crops ?? []);
        }
      } catch { /* optional metadata must not interrupt the feed */ }
    })();
    return () => { cancelled = true; };
  }, [request.endpoint, visible, metadataReset]);
  const load = useCallback(async (forceRefresh = false) => {
    if (!alive.current || latestRequest.current !== request || document.visibilityState === 'hidden' || pendingReset.current?.endpoint === request.endpoint) return;
    const id = ++sequence.current; inFlight.current = true; setLoading(true); setError('');
    try {
      const r = await aggregatorFetch<AggregatorListData>({ ...request, forceRefresh });
      if (!alive.current || latestRequest.current !== request || id !== sequence.current || !responseBelongsToWindow(r, Date.now())) return;
      setResponse(r); setResponseRequestKey(requestKey); setReset(false); resetEndpoint.current = null; current.current = r;
      try { const s = await aggregatorCacheStatus(); if (alive.current && id === sequence.current) setStatus(s); } catch { /* status is supplementary */ }
    } catch (cause) {
      if (alive.current && id === sequence.current) { setError(cause instanceof Error ? cause.message : String(cause)); }
    } finally { if (alive.current && id === sequence.current) { inFlight.current = false; setLoading(false); } }
  }, [request, requestKey]);
  useEffect(() => {
    const visibility = () => { setVisible(document.visibilityState !== 'hidden'); setNow(Date.now()); };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, []);
  useEffect(() => {
    sequence.current++; inFlight.current = false;
    const queryKey = JSON.stringify(request), changed = lastQuery.current !== queryKey;
    lastQuery.current = queryKey;
    if (changed) { current.current = null; setResponse(null); setResponseRequestKey(''); setError(''); }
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
      sequence.current++; inFlight.current = false; current.current = null; setResponse(null); setResponseRequestKey(''); setCrops([]); setLoading(false); setError(''); setReset(true);
      const e = request.endpoint;
      resetEndpoint.current = e;
      const targetAt = detectedAt + aggregatorWindowJitter();
      clearAggregatorOwnerTokens(e as 'shop_items' | 'vegetable_prices', detectedAt);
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
  return { response, responseMatchesRequest: responseRequestKey === requestKey, loading, error, reset, now, status, crops, load, updateItem, visible, resetPending: pendingReset.current?.endpoint === request.endpoint };
}
