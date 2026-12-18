import { useOptionalShell } from './shell/ShellContext';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { flushSaveConfigAsync, useAppStore } from '@/stores/appStore';
import { invoke } from '@tauri-apps/api/core';
import { useWeixinSession } from '@/utils/weixinSession';
import { isTauri } from '@/utils/paths';
import { Search, RefreshCw, Plus, ExternalLink, LayoutGrid, List, UserRound, Heart, Star, Copy, ChevronLeft, ChevronRight, Download, X, HandHeart, EyeOff, Check, MoreHorizontal, ShieldAlert, Flag, Bell, ClipboardList, TrendingUp, Navigation, Loader2, Globe, Store, Sprout, Flower2, Package } from 'lucide-react';
import { useIsMobile, useMediaQuery } from '@/hooks/useIsMobile';
import { MobileSheet } from './shell/MobileSheet';
import { aggregatorFetch, aggregatorMutate, aggregatorWindowKey, getAggregatorClientToken, getAggregatorIdentity, getAggregatorIdentityStore, getAggregatorOwnerTokens, setAggregatorOwnerToken, getHiddenConsignmentIds, setConsignmentHidden, parseCropsData, type CropPrice } from '@/services/aggregatorService';
import type { AggregatorChannel, AggregatorFetchRequest, AggregatorFetchResponse, AggregatorItem, AggregatorListData, AggregatorMutateRequest, WantedOffersData } from '@/market/contract';
import { AGGREGATOR_CHANNELS, CHANNEL_ENDPOINT_MAP, CHANNEL_OWNER_ENDPOINT, FEATURED_FLOWER_TYPES, PAGE_SIZE_OPTIONS, buildAggregatorPageView, isLocalSearchChannel, formatCountdownHMS, formatItemTimestamp, getChannelSiteUrl, getItemAuthorName, getItemAuthorUid, getItemStarCode, getItemLikes, getItemOfferCount, getItemDisplayPrice, isGametaSource, nextChannelResetMs, loadSavedViewMode, saveViewMode, copyTextToClipboard, openExternalUrl, getMyWantedOfferIds, setMyWantedOfferId, validateIdentityInput, type AggregatorViewMode, type LocalItemOrder } from './aggregator/aggregatorUtils';
import { AggregatorDialog, Field, inputClass, buttonClass, primaryClass } from './aggregator/AggregatorDialog';
import { IdentityDialog, IdentityFields, IdentitySwitcher, PublishDialog } from './aggregator/AggregatorForms';
import { MyPostsDialog } from './aggregator/MyPostsDialog';
import { LOCAL_SEARCH_MAX_PAGES, LOCAL_SEARCH_PAGE_LIMIT, SHOP_FILTER_MAX_PAGES, useAggregatorFeed, responseBelongsToWindow } from './aggregator/useAggregatorFeed';
import { resolveAggregatorItemIcons } from './aggregator/aggregatorIcons';
import { AggregatorItemVisual } from './aggregator/AggregatorItemVisual';
import { AggregatorTabRail, type AggregatorTabItem } from './aggregator/AggregatorTabRail';
import { catalogAttributeLabel, catalogTagLabel, expandLocalizedMarketSearch, marketItemName } from './aggregator/aggregatorLocale';
import { AggregatorShopFilterBar } from './aggregator/AggregatorShopFilterBar';
import {
  clearShopFilterGroup,
  collectAggregatorShopFacets,
  CORE_SHOP_CATEGORIES,
  EMPTY_SHOP_FACETS,
  EMPTY_SHOP_FILTERS,
  extractShopItemMetadata,
  formatShopClassificationBadge,
  hasActiveShopFilters,
  removeShopFilterChip,
  SHOP_COLOR_SWATCHES,
  toggleShopFilterValue,
  type AggregatorShopFilters,
  type ShopFilterGroupKey,
} from './aggregator/aggregatorShopFilters';
import { isAggregatorFavorite, loadAggregatorFavorites, MAX_FAVORITES, toggleAggregatorFavorite } from '@/aggregator/aggregatorFavorites';
import { aggregatorLikeKey, loadAggregatorLikes, optimisticAggregatorLikeCount, rollbackAggregatorLikeCount, saveAggregatorLikes, setAggregatorLikeState } from './aggregator/aggregatorLikes';
import { AggregatorItemSubscriptionsPanel } from './aggregator/AggregatorItemSubscriptionsPanel';
import {
  AGGREGATOR_ITEM_SUBSCRIPTIONS_UPDATED,
  loadAggregatorItemSubscriptions,
  saveAggregatorItemSubscriptions,
} from '@/aggregator/aggregatorItemSubscriptions';
import type { AggregatorItemSubscription } from '@/aggregator/aggregatorItemSubscriptions';
import { AggregatorVegetablePriceSubscriptionsPanel } from './aggregator/AggregatorVegetablePriceSubscriptionsPanel';
import { AGGREGATOR_VEGETABLE_PRICE_SUBSCRIPTIONS_UPDATED, loadAggregatorVegetablePriceSubscriptions, saveAggregatorVegetablePriceSubscriptions } from '@/aggregator/aggregatorVegetablePriceSubscriptions';
import type { AggregatorVegetablePriceSubscription } from '@/aggregator/aggregatorVegetablePriceSubscriptions';
import { SelectDropdown, type SelectDropdownOption } from './ui/SelectDropdown';
import { getAggregatorErrorKey, getVegetableReportTarget } from './aggregator/aggregatorUtils';
import { isPinyinSearchQuery } from '@/utils/pinyinSearch';
import {
  clearStarVisitError,
  getStarVisitAvailability,
  getStarVisitUnavailableHintKey,
  normalizeVisitStarCode,
  startOneClickStarVisit,
  stopStarVisit,
  useStarVisitStore,
  type StarVisitAvailability,
  type StarVisitState,
} from '@/services/starVisitService';

type Overlay = { type: 'identity' } | { type: 'my_posts' } | { type: 'publish' } | { type: 'confirm'; item: AggregatorItem; action: AggregatorMutateRequest } | { type: 'help'; item: AggregatorItem } | { type: 'offers'; item: AggregatorItem } | { type: 'matches'; items: AggregatorItem[] } | { type: 'report_risk'; item: AggregatorItem } | null;
type AggregatorPanel = 'channel' | 'favorites' | 'subscriptions' | 'priceSubscriptions';
const activeStatus = (item: AggregatorItem) => !['closed', 'fulfilled', 'sold_out', 'sold', 'completed'].includes(String(item.status ?? 'active'));
const EMPTY_OWNERS: Record<string, string> = {};

export default function AggregatorPage() {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const isBelowLg = useMediaQuery('(max-width: 1023px)');
  const isCompactList = isMobile || isBelowLg;
  const isDesktopRuntime = isTauri();
  const externalNotification = useAppStore((state) => state.externalNotification);
  const aggregatorSource = useAppStore((state) => state.aggregatorSource ?? 'cn');
  const isExternalSource = isGametaSource(aggregatorSource);
  const openSourceSettings = () => {
    const store = useAppStore.getState();
    store.setSettingsTargetSection('aggregator');
    store.setCurrentPage('settings');
  };
  const { canReceiveAutomatically } = useWeixinSession();
  const [notificationConfigured, setNotificationConfigured] = useState<boolean | null>(null);
  const backendOS = useAppStore((state) => state.backendOS);
  const projectInterface = useAppStore((state) => state.projectInterface);
  const hasRunningInstance = useAppStore((state) => state.instances.some((inst) => inst.isRunning));
  const preferredControllerName = useAppStore((state) => {
    const active = state.instances.find((inst) => inst.id === state.activeInstanceId);
    return (state.activeInstanceId ? state.selectedController[state.activeInstanceId] : undefined) || active?.controllerName;
  });
  const starVisit = useStarVisitStore();
  const starVisitAvailability = useMemo(
    () =>
      getStarVisitAvailability({
        isDesktopRuntime,
        backendOS,
        projectInterface,
        preferredControllerName,
        hasRunningInstance,
        visitPhase: starVisit.phase,
      }),
    [isDesktopRuntime, backendOS, projectInterface, preferredControllerName, hasRunningInstance, starVisit.phase],
  );
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [channel, setChannel] = useState<AggregatorChannel>('shop'), [search, setSearch] = useState(''), [debounced, setDebounced] = useState('');
  const currentSiteUrl = getChannelSiteUrl(channel, aggregatorSource, i18n.language);
  const handlePublishClick = () => {
    if (isExternalSource) {
      void openExternalUrl(currentSiteUrl).catch(() => toast.error(t('aggregator.operationFailed')));
      return;
    }
    setOverlay({ type: 'publish' });
  };
  const [serverSearchFallback, setServerSearchFallback] = useState(false);
  const [page, setPage] = useState(1), [limit, setLimit] = useState(24), [crop, setCrop] = useState(''), [flower, setFlower] = useState(''), [habitat, setHabitat] = useState(false), [order, setOrder] = useState<'asc' | 'desc'>('desc');
  const [shopFilters, setShopFilters] = useState<AggregatorShopFilters>(EMPTY_SHOP_FILTERS);
  const [shopFilterOpen, setShopFilterOpen] = useState(false);
  const [view, setView] = useState<AggregatorViewMode>(loadSavedViewMode), [hiddenIds, setHiddenIds] = useState(getHiddenConsignmentIds), [offerIds, setOfferIds] = useState(getMyWantedOfferIds);
  const initialPanel = useOptionalShell()?.aggregatorInitialPanel;
  const [favorites, setFavorites] = useState(loadAggregatorFavorites), [activePanel, setActivePanel] = useState<AggregatorPanel>(isDesktopRuntime && initialPanel ? initialPanel : 'channel');
  useEffect(() => {
    if (!isDesktopRuntime || (activePanel !== 'subscriptions' && activePanel !== 'priceSubscriptions')) return;
    let active = true;
    setNotificationConfigured(null);
    void flushSaveConfigAsync().then(async () => {
      if (active) return invoke<boolean>('subscription_notification_available');
    }).then(
      available => { if (active && available !== undefined) setNotificationConfigured(available); },
      () => { if (active) setNotificationConfigured(false); },
    );
    return () => { active = false; };
  }, [activePanel, isDesktopRuntime, externalNotification, canReceiveAutomatically]);
  const [subscriptionInitialItemName, setSubscriptionInitialItemName] = useState('');
  const [subscriptions, setSubscriptions] = useState(loadAggregatorItemSubscriptions);
  const [priceSubscriptions, setPriceSubscriptions] = useState(loadAggregatorVegetablePriceSubscriptions);
  useEffect(() => { if (!isMobile && mobileMoreOpen) setMobileMoreOpen(false); }, [isMobile, mobileMoreOpen]);
  const [overlay, setOverlay] = useState<Overlay>(null), [busyKeys, setBusyKeys] = useState<string[]>([]);
  const [localOrder, setLocalOrder] = useState<LocalItemOrder>('recent');
  const prevSourceRef = useRef(aggregatorSource);
  useEffect(() => {
    if (prevSourceRef.current === aggregatorSource) return;
    prevSourceRef.current = aggregatorSource;
    setPage(1);
    setCrop('');
    setFlower('');
    setHabitat(false);
    setShopFilters(EMPTY_SHOP_FILTERS);
    setShopFilterOpen(false);
    setServerSearchFallback(false);
    setOverlay(null);
  }, [aggregatorSource]);
  useEffect(() => {
    if (isExternalSource && channel === 'featured_flower') {
      setChannel('shop');
      setFlower('');
      setPage(1);
    }
  }, [isExternalSource, channel]);
  useEffect(() => {
    if (isExternalSource && localOrder === 'likes') {
      setLocalOrder('recent');
    }
  }, [isExternalSource, localOrder]);
  const pending = useRef(new Set<string>());
  const [clientToken] = useState(getAggregatorClientToken);
  const [initialLikes] = useState(() => loadAggregatorLikes(clientToken));
  const likedItems = useRef(initialLikes);
  const confirmedLikes = useRef(new Set(initialLikes));
  const [liked, setLiked] = useState(() => new Set(initialLikes));
  const searchTimer = useRef<number | null>(null);
  const cancelSearchDebounce = () => { if (searchTimer.current !== null) { window.clearTimeout(searchTimer.current); searchTimer.current = null; } };
  const applySearchImmediate = (next: string) => {
    cancelSearchDebounce();
    const trimmed = next.trim();
    if (trimmed !== debounced) setServerSearchFallback(false);
    setSearch(next);
    setDebounced(trimmed);
    setPage(1);
  };
  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed === debounced) return;
    searchTimer.current = window.setTimeout(() => { searchTimer.current = null; setDebounced(trimmed); setPage(1); }, 350);
    return cancelSearchDebounce;
  }, [search, debounced]);
  const localSearchActive = !isExternalSource && isLocalSearchChannel(channel) && Boolean(debounced);
  const localPinyinSearch = !isExternalSource && isPinyinSearchQuery(debounced) && !serverSearchFallback;
  const hasServerSearch = ['shop', 'consignment', 'wanted'].includes(channel) || (isExternalSource && channel === 'vegetable_price');
  const habitatLocalPinyin = !isExternalSource && channel === 'shop' && habitat && localPinyinSearch;
  const hasShopFilters = !isExternalSource && channel === 'shop' && hasActiveShopFilters(shopFilters);
  const shopAggregatedFilter = !isExternalSource && channel === 'shop' && (hasShopFilters || shopFilterOpen);
  const aggregateAllPages = localSearchActive || shopAggregatedFilter;
  const localSearchPaginated = localSearchActive || habitatLocalPinyin || shopAggregatedFilter;
  const fetchPage = localSearchPaginated ? 1 : page;
  const fetchLimit = aggregateAllPages ? LOCAL_SEARCH_PAGE_LIMIT : habitatLocalPinyin ? 50 : limit;
  const sendServerSearch = hasServerSearch && !localPinyinSearch && Boolean(debounced);
  const fetchSearch = sendServerSearch
    ? (isExternalSource ? expandLocalizedMarketSearch(debounced, i18n.language) : debounced)
    : '';
  const query = useMemo<AggregatorFetchRequest>(() => ({
    endpoint: CHANNEL_ENDPOINT_MAP[channel],
    page: fetchPage,
    limit: fetchLimit,
    ...(sendServerSearch ? { search: fetchSearch } : {}),
    ...(channel === 'shop' && !isExternalSource ? { habitat } : {}),
    ...(channel === 'vegetable_price' ? { crop, sort: 'price' as const, order } : {}),
    ...(channel === 'featured_flower' ? { flower } : {}),
    ...(isExternalSource ? { source: aggregatorSource } : {}),
  }), [channel, fetchPage, fetchLimit, sendServerSearch, fetchSearch, habitat, crop, order, flower, isExternalSource, aggregatorSource]);
  const feed = useAggregatorFeed(query, {
    aggregateAllPages,
    maxPages: localSearchActive ? LOCAL_SEARCH_MAX_PAGES : SHOP_FILTER_MAX_PAGES,
    preserveSearch: shopAggregatedFilter && sendServerSearch,
  });
  const response = feed.response && feed.responseMatchesRequest !== false && feed.response.endpoint === query.endpoint && (!aggregateAllPages || feed.aggregated === true) && responseBelongsToWindow(feed.response, feed.now) ? feed.response : null;
  const shopScopeKey = `${aggregatorSource}|${channel}|${debounced}|${habitat ? '1' : '0'}`;
  const [shopSnapshot, setShopSnapshot] = useState<{
    scopeKey: string;
    response: AggregatorFetchResponse<AggregatorListData> | null;
    items: AggregatorItem[];
    aggregated: boolean;
  }>({ scopeKey: '', response: null, items: [], aggregated: false });
  const keepShopDisplayDuringScan = !isExternalSource
    && channel === 'shop'
    && !response
    && !hasShopFilters
    && !feed.error
    && !feed.reset
    && shopSnapshot.scopeKey === shopScopeKey
    && shopSnapshot.response !== null
    && responseBelongsToWindow(shopSnapshot.response, feed.now);
  const displayResponse = response ?? (keepShopDisplayDuringScan ? shopSnapshot.response : null);
  const effectiveLocalSearchPaginated = keepShopDisplayDuringScan ? shopSnapshot.aggregated : localSearchPaginated;
  const hiddenSet = useMemo(() => new Set(hiddenIds), [hiddenIds]);
  const clientSearch = localSearchActive ? (search.trim() || debounced) : localPinyinSearch ? debounced : '';
  const { baseItems, items, listings, total, totalPages, page: effectivePage } = useMemo(
    () => buildAggregatorPageView(channel, displayResponse, {
      search: clientSearch,
      shopFilters: !isExternalSource && channel === 'shop' ? shopFilters : undefined,
      hiddenConsignmentIds: hiddenSet,
      localOrder,
      page,
      limit,
      localSearchPaginated: effectiveLocalSearchPaginated,
      now: feed.now,
    }),
    [channel, displayResponse, clientSearch, isExternalSource, shopFilters, hiddenSet, localOrder, page, limit, effectiveLocalSearchPaginated, feed.now],
  );
  useEffect(() => {
    if (channel !== 'shop' || isExternalSource) {
      setShopSnapshot(prev => (prev.scopeKey === '' && prev.response === null && prev.items.length === 0
        ? prev
        : { scopeKey: '', response: null, items: [], aggregated: false }));
      return;
    }
    if (response) {
      setShopSnapshot({ scopeKey: shopScopeKey, response, items: baseItems, aggregated: Boolean(feed.aggregated) });
    } else {
      setShopSnapshot(prev => (prev.scopeKey === shopScopeKey
        ? prev
        : { scopeKey: shopScopeKey, response: null, items: [], aggregated: false }));
    }
  }, [channel, isExternalSource, shopScopeKey, response, baseItems, feed.aggregated]);
  const facetSourceItems = !isExternalSource && channel === 'shop'
    ? (response ? baseItems : shopSnapshot.scopeKey === shopScopeKey ? shopSnapshot.items : [])
    : [];
  const pruneSourceItems = !isExternalSource && channel === 'shop' && response && (!shopAggregatedFilter || feed.aggregated)
    ? baseItems
    : [];
  const shopFacets = useMemo(
    () => (!isExternalSource && channel === 'shop'
      ? collectAggregatorShopFacets(facetSourceItems, shopFilters, {
        defaultCategories: !debounced && !habitat && !(response && feed.aggregated) ? CORE_SHOP_CATEGORIES : undefined,
      })
      : EMPTY_SHOP_FACETS),
    [isExternalSource, channel, facetSourceItems, shopFilters, debounced, habitat, response, feed.aggregated],
  );
  const shopScannedCount = response?.data.items?.length ?? 0;
  const shopUpstreamTotal = Number(response?.data.pagination?.upstreamTotal ?? response?.data.pagination?.total ?? shopScannedCount);
  const toggleShopFilter = (group: ShopFilterGroupKey, value: string) => {
    const normalized = value.trim();
    if (!normalized) return;
    if (group === 'categories' && !shopFilters.categories.includes(normalized)) {
      setShopFilterOpen(true);
    }
    setShopFilters(current => toggleShopFilterValue(current, group, normalized, pruneSourceItems));
    setPage(1);
  };
  const clearShopGroup = (group: ShopFilterGroupKey) => {
    setShopFilters(current => clearShopFilterGroup(current, group, pruneSourceItems));
    setPage(1);
  };
  const removeShopChip = (group: ShopFilterGroupKey, value: string) => {
    setShopFilters(current => removeShopFilterChip(current, group, value, pruneSourceItems));
    setPage(1);
  };
  const clearShopFiltersOnly = () => {
    setShopFilters(EMPTY_SHOP_FILTERS);
    setPage(1);
  };
  useEffect(() => { if (response && page > totalPages) setPage(totalPages); }, [response, page, totalPages]);
  const owners = isExternalSource ? EMPTY_OWNERS : getAggregatorOwnerTokens(CHANNEL_OWNER_ENDPOINT[channel], feed.now);
  const cooldown = Math.max(0, Math.ceil(((response?.cooldownUntil ?? 0) - feed.now) / 1000));
  const nextReset = nextChannelResetMs(channel, feed.now);
  const switchChannel = (next: AggregatorChannel) => {
    if (next === channel) { setActivePanel('channel'); return; }
    cancelSearchDebounce(); setChannel(next); setActivePanel('channel'); setPage(1); setSearch(''); setDebounced(''); setServerSearchFallback(false); setCrop(''); setFlower(''); setShopFilters(EMPTY_SHOP_FILTERS); setShopFilterOpen(false); setLocalOrder('recent'); setOverlay(null);
  };
  const updateSearch = (value: string) => { setSearch(value); setServerSearchFallback(false); if (localSearchActive) setPage(1); };
  useEffect(() => {
    const refreshSubscriptions = () => setSubscriptions(loadAggregatorItemSubscriptions());
    window.addEventListener(AGGREGATOR_ITEM_SUBSCRIPTIONS_UPDATED, refreshSubscriptions);
    return () => window.removeEventListener(AGGREGATOR_ITEM_SUBSCRIPTIONS_UPDATED, refreshSubscriptions);
  }, []);
  useEffect(() => {
    const refreshSubscriptions = () => setPriceSubscriptions(loadAggregatorVegetablePriceSubscriptions());
    window.addEventListener(AGGREGATOR_VEGETABLE_PRICE_SUBSCRIPTIONS_UPDATED, refreshSubscriptions);
    return () => window.removeEventListener(AGGREGATOR_VEGETABLE_PRICE_SUBSCRIPTIONS_UPDATED, refreshSubscriptions);
  }, []);
  const saveSubscriptions = (next: AggregatorItemSubscription[]) => {
    if (!saveAggregatorItemSubscriptions(next)) return false;
    setSubscriptions(next);
    return true;
  };
  const savePriceSubscriptions = (next: AggregatorVegetablePriceSubscription[]) => {
    if (!saveAggregatorVegetablePriceSubscriptions(next)) return false;
    setPriceSubscriptions(next);
    return true;
  };
  const openSubscriptions = (itemName = '') => {
    setActivePanel('subscriptions');
    setSubscriptionInitialItemName(itemName);
  };
  const copy = async (value: string) => { if (await copyTextToClipboard(value)) toast.success(t('aggregator.copied')); else toast.error(t('aggregator.copyFailed')); };
  const toggleFavorite = (item: AggregatorItem) => {
    const itemName = String(item.item_name ?? '').trim();
    if (!itemName) return;
    if (!isAggregatorFavorite(favorites, itemName) && favorites.length >= MAX_FAVORITES) {
      toast.info(t('aggregator.favoriteLimit', { count: MAX_FAVORITES }));
      return;
    }
    setFavorites(current => toggleAggregatorFavorite(current, {
      itemName,
      catalogCategory: typeof item.catalog_category === 'string' ? item.catalog_category : undefined,
      catalogQuality: typeof item.catalog_quality === 'string' ? item.catalog_quality : undefined,
    }));
  };
  const searchFavoriteInShop = (itemName: string) => {
    cancelSearchDebounce(); setChannel('shop'); setActivePanel('channel'); setPage(1); setSearch(itemName); setDebounced(itemName); setServerSearchFallback(false); setCrop(''); setFlower(''); setHabitat(false); setShopFilters(EMPTY_SHOP_FILTERS); setShopFilterOpen(false); setLocalOrder('recent');
  };
  const activeSubscriptionCount = subscriptions.filter(item => !item.sentAt).length;
  const visibleChannels = useMemo(
    () => (isExternalSource ? AGGREGATOR_CHANNELS.filter(name => name !== 'featured_flower') : AGGREGATOR_CHANNELS),
    [isExternalSource],
  );
  const localSortOptions: readonly LocalItemOrder[] = isExternalSource
    ? (['recent', 'oldest', 'name'] as const)
    : (['recent', 'oldest', 'name', 'likes'] as const);
  const channelLeadingIcon = (name: AggregatorChannel) => {
    switch (name) {
      case 'shop': return <Store className="w-3.5 h-3.5 text-text-secondary" />;
      case 'vegetable_price': return <Sprout className="w-3.5 h-3.5 text-text-secondary" />;
      case 'featured_flower': return <Flower2 className="w-3.5 h-3.5 text-text-secondary" />;
      case 'consignment': return <Package className="w-3.5 h-3.5 text-text-secondary" />;
      case 'wanted': return <HandHeart className="w-3.5 h-3.5 text-text-secondary" />;
    }
  };
  const panelOptions = useMemo<SelectDropdownOption[]>(() => {
    if (!isMobile) return [];
    return [
      ...visibleChannels.map(name => ({
        value: `channel:${name}`,
        label: t(`aggregator.channels.${name}`),
        leading: channelLeadingIcon(name),
      })),
      {
        value: 'favorites',
        label: `${t('aggregator.favorites')} (${favorites.length})`,
        renderLabel: (
          <span className="inline-flex items-center justify-between gap-2 w-full min-w-0">
            <span className="truncate">{t('aggregator.favorites')}</span>
            <span className="text-xs text-text-muted tabular-nums shrink-0">{favorites.length}</span>
          </span>
        ),
        leading: <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />,
      },
      ...(isDesktopRuntime ? [
        {
          value: 'subscriptions',
          label: `${t('aggregator.subscriptions.title')} (${activeSubscriptionCount})`,
          renderLabel: (
            <span className="inline-flex items-center justify-between gap-2 w-full min-w-0">
              <span className="truncate">{t('aggregator.subscriptions.title')}</span>
              <span className="text-xs text-text-muted tabular-nums shrink-0">{activeSubscriptionCount}</span>
            </span>
          ),
          leading: <Bell className="w-3.5 h-3.5 text-accent" />,
        },
        {
          value: 'priceSubscriptions',
          label: `${t('aggregator.priceSubscriptions.tabTitle')} (${priceSubscriptions.length})`,
          renderLabel: (
            <span className="inline-flex items-center justify-between gap-2 w-full min-w-0">
              <span className="truncate">{t('aggregator.priceSubscriptions.tabTitle')}</span>
              <span className="text-xs text-text-muted tabular-nums shrink-0">{priceSubscriptions.length}</span>
            </span>
          ),
          leading: <TrendingUp className="w-3.5 h-3.5 text-accent" />,
        },
      ] : []),
    ];
  }, [isMobile, visibleChannels, t, favorites.length, isDesktopRuntime, activeSubscriptionCount, priceSubscriptions.length]);
  const desktopTabs = useMemo<AggregatorTabItem[]>(() => {
    if (isMobile) return [];
    return [
      ...visibleChannels.map(name => ({
        id: `channel:${name}`,
        domId: `aggregator-tab-${name}`,
        label: t(`aggregator.channels.${name}`),
      })),
      {
        id: 'favorites',
        domId: 'aggregator-tab-favorites',
        label: t('aggregator.favorites'),
        icon: <Star className={`w-3.5 h-3.5 shrink-0 ${activePanel === 'favorites' ? 'fill-amber-400 text-amber-400' : ''}`} />,
        badge: favorites.length,
      },
      ...(isDesktopRuntime ? [
        {
          id: 'subscriptions',
          domId: 'aggregator-tab-subscriptions',
          label: t('aggregator.subscriptions.title'),
          icon: <Bell className="w-3.5 h-3.5 shrink-0" />,
          badge: activeSubscriptionCount,
        },
        {
          id: 'priceSubscriptions',
          domId: 'aggregator-tab-price-subscriptions',
          label: t('aggregator.priceSubscriptions.tabTitle'),
          icon: <TrendingUp className="w-3.5 h-3.5 shrink-0" />,
          badge: priceSubscriptions.length,
        },
      ] : []),
    ];
  }, [isMobile, visibleChannels, t, activePanel, favorites.length, isDesktopRuntime, activeSubscriptionCount, priceSubscriptions.length]);
  const selectedPanelValue = activePanel === 'channel' ? `channel:${channel}` : activePanel;
  const handlePanelChange = (nextValue: string) => {
    if (nextValue === 'favorites') {
      setActivePanel('favorites');
    } else if (nextValue === 'subscriptions') {
      setSubscriptionInitialItemName('');
      setActivePanel('subscriptions');
    } else if (nextValue === 'priceSubscriptions') {
      setActivePanel('priceSubscriptions');
    } else if (nextValue.startsWith('channel:')) {
      switchChannel(nextValue.slice('channel:'.length) as AggregatorChannel);
    }
  };
  const run = useCallback(async (key: string, request: AggregatorMutateRequest, refresh = true) => {
    if (pending.current.has(key)) return false;
    pending.current.add(key); setBusyKeys([...pending.current]);
    try { await aggregatorMutate(request); if (refresh) await feed.load(true); return true; }
    catch (cause) { toast.error(t(getAggregatorErrorKey(cause))); return false; }
    finally { pending.current.delete(key); setBusyKeys([...pending.current]); }
  }, [feed.load, t]);
  const like = async (item: AggregatorItem) => {
    const id = String(item.id), key = `like:${channel}:${id}`;
    if (pending.current.has(key)) return;
    const itemLikeKey = aggregatorLikeKey(channel, id);
    const wasLiked = likedItems.current.has(itemLikeKey), nextLiked = setAggregatorLikeState(likedItems.current, itemLikeKey, !wasLiked);
    likedItems.current = nextLiked; setLiked(nextLiked);
    const countChange = optimisticAggregatorLikeCount(getItemLikes(item), wasLiked);
    feed.updateItem(id, old => ({ ...old, likes: countChange.next }));
    const ok = await run(key, { action: 'like_item', id, data: { targetType: channel === 'vegetable_price' ? 'vegetable_price' : channel, likerToken: clientToken } }, false);
    if (ok) {
      confirmedLikes.current = setAggregatorLikeState(confirmedLikes.current, itemLikeKey, !wasLiked);
      saveAggregatorLikes(clientToken, confirmedLikes.current);
      return;
    }
    const rolledBack = setAggregatorLikeState(likedItems.current, itemLikeKey, wasLiked);
    likedItems.current = rolledBack; setLiked(rolledBack);
    saveAggregatorLikes(clientToken, confirmedLikes.current);
    feed.updateItem(id, old => ({ ...old, likes: rollbackAggregatorLikeCount(getItemLikes(old), countChange.appliedDelta) }));
  };
  const exportPrices = async () => {
    const key = 'export'; if (pending.current.has(key)) return;
    pending.current.add(key); setBusyKeys([...pending.current]);
    try { const r = await aggregatorFetch<{ text: string }>({ endpoint: 'vegetable_export', ...(isExternalSource ? { source: aggregatorSource } : {}) }); if (responseBelongsToWindow(r, Date.now())) await copy(r.data.text); else toast.info(t('aggregator.resetNotice')); }
    catch { toast.error(t('aggregator.exportFailed')); }
    finally { pending.current.delete(key); setBusyKeys([...pending.current]); }
  };
  const searchSubmit = (event: React.FormEvent) => {
    event.preventDefault(); applySearchImmediate(search);
  };
  const published = (matches: AggregatorItem[]) => { setOverlay(matches.length ? { type: 'matches', items: matches } : null); void feed.load(true); };
  const compactBtn = `${buttonClass} !px-2 sm:!px-2.5 !py-1 !min-h-8 text-xs whitespace-nowrap`;
  const itemActions = (item: AggregatorItem, showCompletedInline = true) => {
    const id = String(item.id), ownerToken = owners[id], isBusy = busyKeys.some(key => key.endsWith(`:${id}`));
    const closeAction = channel === 'shop' ? 'close_shop_item' : channel === 'vegetable_price' ? 'delete_vegetable_price' : channel === 'consignment' ? 'delete_consignment_item' : 'close_wanted_item';
    const actions: ReactNode[] = [];
    if (channel === 'featured_flower' && activeStatus(item)) {
      actions.push(<span key="flower-hint" className="text-xs text-text-muted">{t('aggregator.flowerCopyHint')}</span>);
    }
    if (!isExternalSource && channel !== 'featured_flower') {
      const isLiked = liked.has(aggregatorLikeKey(channel, id));
      const itemLabel = String(item.item_name ?? item.title ?? '');
      actions.push(
        <button key="like" type="button" className={`${compactBtn} mp-heart-btn ${isLiked ? 'is-liked' : ''} font-semibold tabular-nums`} disabled={isBusy} onClick={() => void like(item)} aria-label={`${t(isLiked ? 'aggregator.unlike' : 'aggregator.like')} ${itemLabel}`} aria-pressed={isLiked} title={t(isLiked ? 'aggregator.unlike' : 'aggregator.like')}><Heart className={`w-3.5 h-3.5 ${isLiked ? 'fill-rose-500 text-rose-500' : ''}`} />{getItemLikes(item)}</button>,
      );
    }
    if (channel === 'shop') {
      const name = String(item.item_name ?? '').trim(), isFavorite = isAggregatorFavorite(favorites, name);
      if (isExternalSource && Boolean(item.gameta_catalog_item) && name) {
        actions.push(
          <button key="view-sellers" type="button" className={`${compactBtn} border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent font-semibold`} onClick={() => applySearchImmediate(name)}><Search className="w-3.5 h-3.5" /><span>{t('aggregator.viewSellers')}</span></button>,
        );
      }
      if (name) {
        actions.push(
          <button key="favorite" type="button" className={`${compactBtn} font-semibold ${isFavorite ? 'border-amber-400/50 bg-amber-400/10 text-amber-500' : ''}`} aria-label={t(isFavorite ? 'aggregator.removeFavorite' : 'aggregator.addFavorite')} aria-pressed={isFavorite} onClick={() => toggleFavorite(item)}><Star className={`w-3.5 h-3.5 ${isFavorite ? 'fill-amber-400 text-amber-400' : ''}`} /><span>{t(isFavorite ? 'aggregator.favorited' : 'aggregator.addFavorite')}</span></button>,
        );
      }
      if (isDesktopRuntime && name) {
        actions.push(
          <button key="subscribe" type="button" className={compactBtn} onClick={() => openSubscriptions(name)} aria-label={t('aggregator.subscriptions.add')} title={t('aggregator.subscriptions.add')}><Bell className="w-3.5 h-3.5" /><span>{t('aggregator.subscriptions.add')}</span></button>,
        );
      }
    }
    if (!isExternalSource && channel === 'vegetable_price' && !ownerToken && activeStatus(item)) {
      actions.push(
        <button key="report-risk" type="button" className={`${compactBtn} text-text-muted hover:text-warning hover:border-warning/50`} onClick={() => setOverlay({ type: 'report_risk', item })} title={t('aggregator.reportRiskAction')}><Flag className="w-3 h-3" /><span>{t('aggregator.reportRiskAction')}</span></button>,
      );
    }
    if (!isExternalSource && ownerToken && channel !== 'featured_flower' && activeStatus(item)) {
      actions.push(
        <button key="close" type="button" className={compactBtn} onClick={() => setOverlay({ type: 'confirm', item, action: { action: closeAction, id, data: { ownerToken } } })}>{channel === 'vegetable_price' || channel === 'consignment' ? t('common.delete') : t('aggregator.closePost')}</button>,
      );
    }
    if (channel === 'consignment') {
      if (!isExternalSource && activeStatus(item)) {
        actions.push(
          <button key="sold-out" type="button" disabled={isBusy} className={compactBtn} onClick={() => setOverlay({ type: 'confirm', item, action: { action: 'mark_consignment_sold_out', id, data: { clientToken: getAggregatorClientToken() } } })}>{t('aggregator.soldOut')}</button>,
        );
      }
      actions.push(
        <button key="hide" type="button" className={compactBtn} onClick={() => { setConsignmentHidden(id, true); setHiddenIds(getHiddenConsignmentIds()); }} title={t('aggregator.hide')} aria-label={t('aggregator.hide')}><EyeOff className="w-3.5 h-3.5" /></button>,
      );
    }
    if (!isExternalSource && channel === 'wanted') {
      if (ownerToken) {
        actions.push(
          <button key="offers" type="button" className={`${compactBtn} border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent`} onClick={() => setOverlay({ type: 'offers', item })}>{t('aggregator.viewHelpers')} ({getItemOfferCount(item)})</button>,
        );
      } else if (activeStatus(item)) {
        if (offerIds.includes(id)) {
          actions.push(
            <span key="offered" className="inline-flex items-center gap-1 min-h-8 px-2 sm:px-2.5 rounded-[8px] border border-success/35 bg-success/12 text-xs font-medium text-success whitespace-nowrap"><Check className="w-3.5 h-3.5" />{t('aggregator.offered')}</span>,
            <button key="withdraw" type="button" disabled={isBusy} className={compactBtn} onClick={async () => { if (await run(`withdraw:${id}`, { action: 'withdraw_wanted_offer', id, data: { clientToken: getAggregatorClientToken() } })) setOfferIds(setMyWantedOfferId(id, false)); }}>{t('aggregator.withdraw')}</button>,
          );
        } else {
          actions.push(
            <button key="help" type="button" className={`${compactBtn} border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent`} onClick={() => setOverlay({ type: 'help', item })}><HandHeart className="w-3.5 h-3.5" />{t('aggregator.offerHelp')}</button>,
          );
        }
      }
    }
    if (showCompletedInline && !activeStatus(item)) {
      actions.push(<span key="completed" className="text-xs text-text-muted">{t('aggregator.completed')}</span>);
    }
    if (!actions.length) return null;
    return <div className="flex flex-wrap items-center gap-1.5 min-w-0">{actions}</div>;
  };
  const localName = (name: string) => marketItemName(name, i18n.language);
  const itemName = (item: AggregatorItem) => {
    const raw = item.item_name ?? item.flower ?? item.title;
    return raw == null ? t('aggregator.unnamed') : localName(String(raw));
  };
  const meaningfulNote = (item: AggregatorItem) => {
    const raw = String(item.notes ?? item.description ?? item.content ?? '').trim();
    if (!raw) return '';
    // 今日菜价上游在未填备注时会自动把 content 填成「星空码: XXX」或「UID: XXX」，与下方身份栏重复
    if (channel === 'vegetable_price' && /^(?:星空码|UID)\s*[:：]\s*[A-Za-z0-9]+$/i.test(raw)) return '';
    // 未填备注时上游也可能直接写入频道名「今日菜价」，按界面语言显示
    if (channel === 'vegetable_price' && raw === '今日菜价') return t('aggregator.channels.vegetable_price');
    return raw;
  };
  const details = (item: AggregatorItem, crops: CropPrice[] | null, mode: AggregatorViewMode = view) => {
    const note = meaningfulNote(item);
    const displayPrice = channel !== 'vegetable_price' ? getItemDisplayPrice(item) : null;
    const shopTags = channel === 'shop' ? [item.catalog_category, item.catalog_quality].filter(Boolean) : [];
    const shopMeta = channel === 'shop' ? extractShopItemMetadata(item) : null;
    const classificationParts = shopMeta ? formatShopClassificationBadge(shopMeta) : [];
    const classificationText = shopMeta && classificationParts.length > 0
      ? classificationParts
        .map((part, idx) => catalogAttributeLabel(idx === 0 && shopMeta.subcategory ? 'subcategories' : 'itemTypes', part, t))
        .join(' · ')
      : '';
    const hasShopAttrs = Boolean(
      shopMeta && (shopMeta.colors.length > 0 || shopMeta.materials.length > 0 || shopMeta.styles.length > 0),
    );
    return <>
      {crops && <div className="flex flex-wrap items-center gap-[5px] min-w-0">{crops.map(price => {
        const singleCard = mode === 'card' && crops.length === 1;
        return <span key={price.crop} className={`inline-flex items-center gap-1 h-6 px-2 rounded-[4px] border tabular-nums ${singleCard ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)]' : 'border-border bg-bg-canvas text-[11.5px] text-text-primary'}`}>{(mode === 'list' || crops.length > 1) && <span className="text-text-secondary">{localName(price.crop)}</span>}<strong className={singleCard ? 'text-[13.5px] font-bold text-accent leading-none' : 'text-[12.5px] font-semibold text-accent leading-none'}>{price.price}</strong><span className="text-[11px] text-text-muted">{t('aggregator.currency')}</span></span>;
      })}</div>}
      {channel !== 'vegetable_price' && <div className="flex flex-wrap items-center gap-[5px] min-w-0">
        {displayPrice !== null && <span className="inline-flex items-center gap-1 h-6 px-2 rounded-[4px] border border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-[11.5px] tabular-nums"><span className="text-text-secondary">{t('aggregator.price')}</span><strong className="text-[13px] font-bold text-accent">{displayPrice}</strong><span className="text-[11px] text-text-muted">{t('aggregator.currency')}</span></span>}
        <span className="inline-flex items-center gap-1 h-6 px-2 rounded-[4px] border border-border bg-bg-canvas text-[11.5px] text-text-secondary tabular-nums">{isExternalSource && Boolean(item.gameta_catalog_item) ? t('aggregator.catalogPlanets') : t('aggregator.quantity')}: <strong className="font-semibold text-text-primary">{String(item.item_count ?? 1)}</strong></span>
        {shopTags.map((tag, index) => <span key={index} className="inline-flex items-center h-6 rounded-[4px] border border-border bg-bg-canvas px-2 text-[11.5px] text-text-secondary">{catalogTagLabel(String(tag), t)}</span>)}
        {classificationText && <span className="inline-flex items-center h-6 rounded-[4px] border border-border bg-bg-canvas px-2 text-[11.5px] text-text-secondary">{classificationText}</span>}
      </div>}
      {hasShopAttrs && shopMeta && (
        <div data-shop-item-attrs="true" className="flex flex-wrap items-center gap-1 min-w-0">
          {shopMeta.colors.map(color => {
            const active = shopFilters.colors.includes(color);
            const swatch = SHOP_COLOR_SWATCHES[color];
            return (
              <button
                key={`c:${color}`}
                type="button"
                aria-pressed={active}
                onClick={() => toggleShopFilter('colors', color)}
                className={`inline-flex items-center gap-1 h-5 px-1.5 rounded-[4px] border text-[11px] transition-colors cursor-pointer ${active ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-medium' : 'border-border/80 bg-bg-canvas text-text-muted hover:text-text-primary hover:border-border-strong'}`}
              >
                {swatch && <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${color === '白色' || color === '银色' ? 'ring-1 ring-border-strong' : 'ring-1 ring-black/15 dark:ring-white/20'}`} style={{ background: swatch }} />}
                <span>{catalogAttributeLabel('colors', color, t)}</span>
              </button>
            );
          })}
          {shopMeta.materials.map(material => {
            const active = shopFilters.materials.includes(material);
            return (
              <button
                key={`m:${material}`}
                type="button"
                aria-pressed={active}
                onClick={() => toggleShopFilter('materials', material)}
                className={`inline-flex items-center h-5 px-1.5 rounded-[4px] border text-[11px] transition-colors cursor-pointer ${active ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-medium' : 'border-border/80 bg-bg-canvas text-text-muted hover:text-text-primary hover:border-border-strong'}`}
              >
                {catalogAttributeLabel('materials', material, t)}
              </button>
            );
          })}
          {shopMeta.styles.map(style => {
            const active = shopFilters.styles.includes(style);
            return (
              <button
                key={`s:${style}`}
                type="button"
                aria-pressed={active}
                onClick={() => toggleShopFilter('styles', style)}
                className={`inline-flex items-center h-5 px-1.5 rounded-[4px] border text-[11px] transition-colors cursor-pointer ${active ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-medium' : 'border-border/80 bg-bg-canvas text-text-muted hover:text-text-primary hover:border-border-strong'}`}
              >
                {catalogAttributeLabel('styles', style, t)}
              </button>
            );
          })}
        </div>
      )}
      {note && <p className="text-xs leading-relaxed text-text-muted whitespace-pre-wrap break-words line-clamp-2 lg:line-clamp-3" title={note}>{note}</p>}
    </>;
  };
  const renderVisitButton = (rawCode: unknown, targetLabel?: string, active = true) => (
    <StarVisitButton
      rawCode={rawCode}
      targetLabel={targetLabel}
      active={active}
      starVisit={starVisit}
      availability={starVisitAvailability}
    />
  );
  const identity = (item: AggregatorItem, timestamp?: string, canVisit = activeStatus(item)) => {
    const code = getItemStarCode(item), uid = getItemAuthorUid(item);
    const targetLabel = getItemAuthorName(item) || itemName(item);
    return <div className={`space-y-1.5 min-w-0 ${timestamp !== undefined ? 'pt-2 border-t border-dashed border-border' : ''}`}>
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span className="text-xs font-medium text-text-secondary truncate min-w-0">{getItemAuthorName(item) || t('aggregator.anonymous')}</span>
        {timestamp !== undefined && <time className="text-xs text-text-muted tabular-nums whitespace-nowrap shrink-0">{timestamp}</time>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">{code || uid ? <button type="button" className="inline-flex items-center gap-1 h-6 px-2 rounded-[5px] bg-[var(--mp-accent-soft)] text-accent font-mono text-xs font-semibold hover:brightness-95 transition-all max-w-full" onClick={() => void copy(code || uid)} title={t('aggregator.copyIdentity')}><Copy className="w-3 h-3 shrink-0" /><span className="truncate">{code || uid}</span></button> : <span className="text-xs text-text-muted">{isExternalSource && Boolean(item.gameta_catalog_item) ? t('aggregator.catalogSelectHint') : t('aggregator.noCode')}</span>}{renderVisitButton(code, targetLabel, canVisit)}{code && uid && <button type="button" className="inline-flex items-center gap-1 h-6 px-1.5 rounded-[5px] font-mono text-xs text-text-muted hover:text-accent hover:bg-bg-hover transition-colors max-w-full" onClick={() => void copy(uid)}><span className="truncate">UID {uid}</span></button>}</div>
    </div>;
  };
  const listingActions = (records: AggregatorItem[], showCompletedInline = true) => channel === 'vegetable_price'
    ? <div className="space-y-1.5">{records.map((record, index) => <div key={String(record.id)} data-vegetable-record={String(record.id)} className={`flex flex-wrap items-center justify-between gap-1.5 ${index > 0 ? 'pt-1.5 border-t border-dashed border-border/70' : ''}`}>{records.length > 1 && <span className="text-xs font-medium text-text-secondary truncate max-w-[140px]">{parseCropsData(record.crops_data).map(price => localName(price.crop)).join(' / ') || String(record.related_name ?? record.title ?? '')}</span>}{itemActions(record, showCompletedInline)}</div>)}</div>
    : itemActions(records[0], showCompletedInline);
  const clearAllFilters = () => { applySearchImmediate(''); setServerSearchFallback(false); setCrop(''); setFlower(''); setHabitat(false); setShopFilters(EMPTY_SHOP_FILTERS); };
  const hasActiveFilters = Boolean(search.trim() || debounced.trim() || crop || flower || habitat || hasShopFilters);

  return <section className="aggregator-surface flex-1 min-h-0 flex flex-col w-full bg-bg-canvas text-text-primary overflow-hidden" aria-label={t('aggregator.tabTitle')} data-testid="aggregator-page">
    <header className="mp-page-header">
      <div className="mp-page-header-left">
        {isMobile ? (
          <SelectDropdown
            align="start"
            ariaLabel={t('aggregator.channelsLabel')}
            value={selectedPanelValue}
            onChange={handlePanelChange}
            options={panelOptions}
            className="w-[190px] sm:w-[240px] max-w-full"
            triggerClassName="!h-8 font-semibold text-xs sm:text-[13px]"
            minMenuWidth={250}
            maxMenuHeight={380}
          />
        ) : (
          <AggregatorTabRail
            tabs={desktopTabs}
            activeId={selectedPanelValue}
            onSelect={handlePanelChange}
            ariaLabel={t('aggregator.channelsLabel')}
            moreLabel={t('aggregator.moreTabs')}
          />
        )}
      </div>
      <div className="mp-page-header-right">
        {isMobile ? (
          <>
            <button type="button" className="mp-btn mp-btn-sm !px-2" onClick={openSourceSettings} title={t('settings.aggregatorSource.switchTooltip')} aria-label={t('settings.aggregatorSource.switchTooltip')}><Globe className="w-3.5 h-3.5 text-accent" /><span className="text-xs font-medium">{t(`settings.aggregatorSource.short.${aggregatorSource}`)}</span></button>
            <button className="mp-icon-btn" disabled={activePanel !== 'channel' || feed.loading || cooldown > 0 || feed.resetPending} onClick={() => void feed.load(true)} title={cooldown ? `${cooldown}s` : t('aggregator.refresh')} aria-label={t('aggregator.refresh')}><RefreshCw className={`w-3.5 h-3.5 ${feed.loading ? 'animate-spin' : ''}`} /></button>
            <button className="mp-icon-btn" onClick={() => setMobileMoreOpen(true)} title={t('common.more', '更多')} aria-label={t('common.more', '更多')}><MoreHorizontal className="w-4 h-4" /></button>
            <button className="mp-btn mp-btn-sm mp-btn-primary aggregator-primary !px-2.5" onClick={handlePublishClick} title={isExternalSource ? t('aggregator.publishExternalHint') : t('aggregator.publish')}>{isExternalSource ? <ExternalLink className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}<span>{t('aggregator.publish')}</span></button>
          </>
        ) : (
          <>
            <button type="button" className="mp-btn mp-btn-sm mp-header-action" onClick={openSourceSettings} title={t('settings.aggregatorSource.switchTooltip')} aria-label={t('settings.aggregatorSource.switchTooltip')}><Globe className="w-3.5 h-3.5 text-accent" /><span className="mp-header-action-label">{t(`settings.aggregatorSource.short.${aggregatorSource}`)}</span></button>
            <button type="button" className="mp-btn mp-btn-sm mp-header-action" disabled={activePanel !== 'channel' || feed.loading || cooldown > 0 || feed.resetPending} onClick={() => void feed.load(true)} title={cooldown ? `${cooldown}s` : t('aggregator.refresh')} aria-label={cooldown ? `${cooldown}s` : t('aggregator.refresh')}><RefreshCw className={`w-3.5 h-3.5 ${feed.loading ? 'animate-spin' : ''}`} /><span className="mp-header-action-label">{cooldown ? `${cooldown}s` : t('aggregator.refresh')}</span></button>
            {!isExternalSource && <button type="button" className="mp-btn mp-btn-sm mp-header-action" onClick={() => setOverlay({ type: 'identity' })} title={t('aggregator.identityTitle')} aria-label={t('aggregator.identityTitle')}><UserRound className="w-3.5 h-3.5" /><span className="mp-header-action-label">{t('aggregator.identityTitle')}</span></button>}
            {!isExternalSource && <button type="button" className="mp-btn mp-btn-sm mp-header-action" onClick={() => setOverlay({ type: 'my_posts' })} title={t('aggregator.myPosts.title')} aria-label={t('aggregator.myPosts.title')}><ClipboardList className="w-3.5 h-3.5" /><span className="mp-header-action-label">{t('aggregator.myPosts.title')}</span></button>}
            {!isExternalSource && <button type="button" className="mp-icon-btn" title={t('aggregator.openSite')} aria-label={t('aggregator.openSite')} onClick={() => void openExternalUrl(currentSiteUrl).catch(() => toast.error(t('aggregator.operationFailed')))}><ExternalLink className="w-3.5 h-3.5" /></button>}
            <button type="button" className="mp-btn mp-btn-sm mp-btn-primary aggregator-primary mp-header-action" onClick={handlePublishClick} title={isExternalSource ? t('aggregator.publishExternalHint') : t('aggregator.publish')}>{isExternalSource ? <ExternalLink className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}<span className="mp-header-action-label">{t('aggregator.publish')}</span></button>
          </>
        )}
      </div>
    </header>
    {(starVisit.phase !== 'idle' || starVisit.lastError) && (
      <div className="shrink-0 px-3 pt-2.5 md:px-5 lg:px-6 flex flex-col gap-2">
        {starVisit.phase !== 'idle' && (
          <div role="status" data-testid="star-visit-status" className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-[8px] border border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-xs text-text-primary">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="w-3.5 h-3.5 shrink-0 text-accent animate-spin" />
              <span className="font-semibold text-accent shrink-0">
                {t('aggregator.starVisit.visitingBanner', {
                  target: starVisit.targetLabel || starVisit.targetCode || '',
                  code: starVisit.targetCode || '',
                })}
              </span>
              {starVisit.statusMessage && <span className="text-text-secondary truncate">{starVisit.statusMessage}</span>}
            </div>
            <button type="button" className="mp-btn mp-btn-sm shrink-0" disabled={starVisit.phase === 'stopping'} onClick={stopStarVisit}>
              {starVisit.phase === 'stopping' ? t('aggregator.starVisit.stoppingShort') : t('aggregator.starVisit.cancelAction')}
            </button>
          </div>
        )}
        {starVisit.phase === 'idle' && starVisit.lastError && (
          <div role="alert" data-testid="star-visit-error" className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 rounded-[8px] border border-error/40 bg-error/10 text-xs text-error">
            <span className="min-w-0 break-words">{starVisit.lastError}</span>
            <button type="button" className="mp-icon-btn !w-6 !h-6 shrink-0" aria-label={t('common.close')} onClick={clearStarVisitError}>
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    )}
    <div id="aggregator-panel" aria-label={t('aggregator.channelsLabel')} aria-busy={activePanel === 'channel' && feed.loading} className="@container flex-1 min-h-0 overflow-y-auto px-3 py-3 md:px-5 md:py-4 lg:px-6 flex flex-col gap-3">
      {activePanel === 'priceSubscriptions' ? <AggregatorVegetablePriceSubscriptionsPanel subscriptions={priceSubscriptions} onChange={savePriceSubscriptions} notificationConfigured={notificationConfigured !== false} onOpenNotificationSettings={() => { const store = useAppStore.getState(); store.setSettingsTargetSection('notification'); store.setCurrentPage('settings'); }} /> : activePanel === 'subscriptions' ? <AggregatorItemSubscriptionsPanel subscriptions={subscriptions} initialItemName={subscriptionInitialItemName} onChange={saveSubscriptions} notificationConfigured={notificationConfigured !== false} onOpenNotificationSettings={() => { const store = useAppStore.getState(); store.setSettingsTargetSection('notification'); store.setCurrentPage('settings'); }} /> : activePanel === 'favorites' ? (
        <section aria-labelledby="aggregator-favorites-heading" className="flex-1 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2"><Star className="w-4 h-4 fill-amber-400 text-amber-400" /><h2 id="aggregator-favorites-heading" className="text-base font-semibold">{t('aggregator.favoritesTitle')}</h2></div>
            <span className="text-xs text-text-muted tabular-nums">{t('aggregator.favoriteCount', { count: favorites.length })}</span>
          </div>
          {favorites.length ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(285px,100%),1fr))] gap-4 content-start items-stretch">
              {favorites.map(favorite => (
                <article key={favorite.itemName} data-aggregator-favorite-card="true" className="mp-card @container !rounded-[10px] flex flex-col min-w-0 hover:border-border-strong transition-colors">
                  <div className="flex-1 min-w-0 py-3.5 px-[clamp(14px,5cqi,18px)] flex flex-col gap-3">
                    <div className="flex items-start justify-between gap-[clamp(14px,5cqi,18px)] min-w-0">
                      <div className="flex-1 min-w-0 space-y-1.5">
                        <h3 className="font-bold text-[16px] leading-[22px] break-words line-clamp-2 lg:line-clamp-3">{favorite.itemName}</h3>
                        {(favorite.catalogCategory || favorite.catalogQuality) && <div className="flex flex-wrap gap-[5px]">{[favorite.catalogCategory, favorite.catalogQuality].filter(Boolean).map((tag, index) => <span key={index} className="inline-flex items-center h-6 rounded-[4px] border border-border bg-bg-canvas px-2 text-[11.5px] text-text-secondary">{tag}</span>)}</div>}
                      </div>
                      <AggregatorItemVisual icons={resolveAggregatorItemIcons('shop', { item_name: favorite.itemName })} />
                    </div>
                    <div className="mt-auto pt-[9px] border-t border-border/60 flex flex-wrap items-center justify-end gap-1.5 min-w-0">
                      <button type="button" className={`${compactBtn} shrink-0`} aria-label={t('aggregator.searchFavorite')} title={t('aggregator.searchFavorite')} onClick={() => searchFavoriteInShop(favorite.itemName)}><Search className="w-3.5 h-3.5" /><span>{t('aggregator.searchFavorite')}</span></button>
                      <button type="button" className={`${compactBtn} shrink-0`} aria-label={t('aggregator.removeFavorite')} title={t('aggregator.removeFavorite')} onClick={() => setFavorites(current => toggleAggregatorFavorite(current, favorite))}><Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" /><span>{t('aggregator.removeFavorite')}</span></button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <div className="flex-1 min-h-56 rounded-[8px] border border-dashed border-border-strong bg-bg-elevated flex items-center justify-center text-center p-8 text-sm text-text-muted">{t('aggregator.favoriteEmpty')}</div>
          )}
        </section>
      ) : (
      <>
      {isMobile ? (
        <div className="shrink-0 flex flex-col gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <form role="search" onSubmit={searchSubmit} className="relative flex-1 min-w-0"><Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-text-muted pointer-events-none" /><input type="search" aria-label={t('aggregator.search')} placeholder={t('aggregator.searchHint')} value={search} onChange={e => updateSearch(e.target.value)} className={`${inputClass} !h-8 !py-0 !pl-8 !pr-7 text-xs`} />{search && <button type="button" className="absolute right-1.5 top-1.5 w-5 h-5 rounded-[4px] bg-bg-panel text-text-secondary hover:text-text-primary inline-flex items-center justify-center" aria-label={t('aggregator.clearFilters')} onClick={() => applySearchImmediate('')}><X className="w-3 h-3" /></button>}</form>
            <div className="mp-segmented shrink-0">{(['card', 'list'] as const).map(mode => <button key={mode} type="button" title={t(`aggregator.${mode}View`)} aria-label={t(`aggregator.${mode}View`)} aria-pressed={view === mode} className={`mp-segmented-item !px-2 ${view === mode ? 'is-active' : ''}`} onClick={() => { setView(mode); saveViewMode(mode); }}>{mode === 'card' ? <LayoutGrid className="w-3.5 h-3.5" /> : <List className="w-3.5 h-3.5" />}</button>)}</div>
          </div>
          <div className="flex items-center gap-1.5 min-w-0">
            {channel === 'vegetable_price' ? (
              <SelectDropdown align="start" ariaLabel={t('aggregator.sort')} value={order} onChange={val => { setOrder(val as 'asc' | 'desc'); setPage(1); }} className="w-[116px] shrink-0" triggerClassName="!h-7 !px-2 text-xs" minMenuWidth={132} options={[{ value: 'desc', label: t('aggregator.priceDesc') }, { value: 'asc', label: t('aggregator.priceAsc') }]} />
            ) : (
              <SelectDropdown align="start" ariaLabel={t('aggregator.pageSort')} value={localOrder} onChange={val => setLocalOrder(val as LocalItemOrder)} className="w-[140px] shrink-0" triggerClassName="!h-7 !px-2 text-xs" minMenuWidth={152} options={localSortOptions.map(option => ({ value: option, label: t(`aggregator.localSort.${option}`) }))} />
            )}
            <div data-tab-wheel-scroll="true" className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {!isExternalSource && channel === 'shop' && <label className="inline-flex h-7 px-2.5 rounded-full border border-border-strong bg-bg-elevated items-center gap-1.5 text-xs font-medium text-text-secondary cursor-pointer select-none whitespace-nowrap shrink-0"><input type="checkbox" checked={habitat} onChange={e => { setHabitat(e.target.checked); setPage(1); }} className="accent-accent" />{t('aggregator.habitatOnly')}</label>}
              {channel === 'vegetable_price' && <><button type="button" className={`h-7 px-3 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 ${!crop ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold' : 'border-border bg-bg-elevated text-text-secondary'}`} onClick={() => { setCrop(''); setPage(1); }}>{t('aggregator.all')}</button>{feed.crops.map(c => <button key={c} type="button" className={`h-7 px-3 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 ${crop === c ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold' : 'border-border bg-bg-elevated text-text-secondary'}`} onClick={() => { setCrop(c); setPage(1); }}>{localName(c)}</button>)}<button type="button" className="h-7 px-2.5 rounded-full border border-border bg-bg-elevated text-xs text-text-secondary inline-flex items-center gap-1 whitespace-nowrap shrink-0" disabled={busyKeys.includes('export') || feed.resetPending} onClick={() => void exportPrices()}><Download className="w-3 h-3" />{t('aggregator.export')}</button></>}
              {channel === 'featured_flower' && <><button type="button" className={`h-7 px-3 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 ${!flower ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold' : 'border-border bg-bg-elevated text-text-secondary'}`} onClick={() => { setFlower(''); setPage(1); }}>{t('aggregator.all')}</button>{FEATURED_FLOWER_TYPES.map(f => <button key={f} type="button" className={`h-7 px-3 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 ${flower === f ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold' : 'border-border bg-bg-elevated text-text-secondary'}`} onClick={() => { setFlower(f); setPage(1); }}>{localName(f)}</button>)}</>}
              {channel === 'consignment' && hiddenIds.length > 0 && <button type="button" className="h-7 px-2.5 rounded-full border border-border bg-bg-elevated text-xs text-accent whitespace-nowrap shrink-0" onClick={() => { hiddenIds.forEach(id => setConsignmentHidden(id, false)); setHiddenIds([]); }}>{t('aggregator.restoreHidden', { count: hiddenIds.length })}</button>}
              {hasActiveFilters && <button type="button" className="h-7 px-2.5 rounded-full border border-border bg-bg-panel text-xs text-text-secondary whitespace-nowrap shrink-0" onClick={clearAllFilters}>{t('aggregator.clearFilters')}</button>}
            </div>
          </div>
        </div>
      ) : (
      <div className="shrink-0 rounded-[10px] border border-border bg-bg-elevated px-3.5 py-2.5 shadow-[var(--mp-card-shadow)] flex flex-wrap lg:flex-nowrap items-start lg:items-center justify-between gap-2 min-w-0">
        <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 min-w-0 flex-1">
          <form role="search" onSubmit={searchSubmit} className="relative flex-1 min-w-[160px] max-w-[268px] lg:flex-none lg:w-[210px] xl:w-[248px] shrink-0"><Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-text-muted pointer-events-none" /><input type="search" aria-label={t('aggregator.search')} placeholder={t('aggregator.searchHint')} value={search} onChange={e => updateSearch(e.target.value)} className={`${inputClass} !h-8 !py-0 !pl-8 !pr-7 text-xs`} />{search && <button type="button" className="absolute right-1.5 top-1.5 w-5 h-5 rounded-[4px] bg-bg-panel text-text-secondary hover:text-text-primary inline-flex items-center justify-center" aria-label={t('aggregator.clearFilters')} onClick={() => applySearchImmediate('')}><X className="w-3 h-3" /></button>}</form>
          {!isExternalSource && channel === 'shop' && <label className="inline-flex h-8 px-3 rounded-[8px] border border-border-strong bg-bg-elevated items-center gap-2 text-xs font-medium text-text-secondary cursor-pointer select-none whitespace-nowrap shrink-0"><input type="checkbox" checked={habitat} onChange={e => { setHabitat(e.target.checked); setPage(1); }} className="accent-accent" />{t('aggregator.habitatOnly')}</label>}
          {channel === 'vegetable_price' && <div data-tab-wheel-scroll="true" className="flex items-center gap-1.5 min-w-0 overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"><button type="button" className={`h-7 px-3 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 ${!crop ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold' : 'border-border bg-bg-elevated text-text-secondary hover:text-text-primary'}`} onClick={() => { setCrop(''); setPage(1); }}>{t('aggregator.all')}</button>{feed.crops.map(c => <button key={c} type="button" className={`h-7 px-3 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 ${crop === c ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold' : 'border-border bg-bg-elevated text-text-secondary hover:text-text-primary'}`} onClick={() => { setCrop(c); setPage(1); }}>{localName(c)}</button>)}</div>}
          {channel === 'vegetable_price' && <><SelectDropdown align="start" ariaLabel={t('aggregator.sort')} value={order} onChange={val => { setOrder(val as 'asc' | 'desc'); setPage(1); }} className="min-w-[116px] shrink-0" triggerClassName="!h-8 text-xs" minMenuWidth={132} options={[{ value: 'desc', label: t('aggregator.priceDesc') }, { value: 'asc', label: t('aggregator.priceAsc') }]} /><button type="button" className="mp-btn mp-btn-sm shrink-0" disabled={busyKeys.includes('export') || feed.resetPending} onClick={() => void exportPrices()}><Download className="w-3.5 h-3.5" />{t('aggregator.export')}</button></>}
          {channel === 'featured_flower' && <div data-tab-wheel-scroll="true" className="flex items-center gap-1.5 min-w-0 overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"><button type="button" className={`h-7 px-3 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 ${!flower ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold' : 'border-border bg-bg-elevated text-text-secondary hover:text-text-primary'}`} onClick={() => { setFlower(''); setPage(1); }}>{t('aggregator.all')}</button>{FEATURED_FLOWER_TYPES.map(f => <button key={f} type="button" className={`h-7 px-3 rounded-full border text-xs transition-colors whitespace-nowrap shrink-0 ${flower === f ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold' : 'border-border bg-bg-elevated text-text-secondary hover:text-text-primary'}`} onClick={() => { setFlower(f); setPage(1); }}>{localName(f)}</button>)}</div>}
          {channel !== 'vegetable_price' && <SelectDropdown ariaLabel={t('aggregator.pageSort')} value={localOrder} onChange={val => setLocalOrder(val as LocalItemOrder)} className="min-w-[126px] shrink-0" triggerClassName="!h-8 text-xs" minMenuWidth={152} options={localSortOptions.map(option => ({ value: option, label: t(`aggregator.localSort.${option}`) }))} />}
          {channel === 'consignment' && hiddenIds.length > 0 && <button type="button" className="mp-btn mp-btn-sm mp-btn-ghost text-accent shrink-0" onClick={() => { hiddenIds.forEach(id => setConsignmentHidden(id, false)); setHiddenIds([]); }}>{t('aggregator.restoreHidden', { count: hiddenIds.length })}</button>}
          <button type="button" className="mp-btn mp-btn-sm mp-btn-ghost shrink-0" onClick={clearAllFilters}>{t('aggregator.clearFilters')}</button>
        </div>
        <div className="flex items-center gap-2 shrink-0 ml-auto">
          {!isExternalSource && nextReset && <span className="hidden xl:inline text-xs text-text-muted tabular-nums whitespace-nowrap" title={channel === 'shop' ? t('aggregator.shopReset') : t('aggregator.vegetableReset')}>{channel === 'shop' ? '06:00' : '12:00 / 20:00'} · {formatCountdownHMS(nextReset - feed.now)}</span>}
          <div className="mp-segmented">{(['card', 'list'] as const).map(mode => <button key={mode} type="button" title={t(`aggregator.${mode}View`)} aria-label={t(`aggregator.${mode}View`)} aria-pressed={view === mode} className={`mp-segmented-item !px-2 ${view === mode ? 'is-active' : ''}`} onClick={() => { setView(mode); saveViewMode(mode); }}>{mode === 'card' ? <LayoutGrid className="w-3.5 h-3.5" /> : <List className="w-3.5 h-3.5" />}</button>)}</div>
        </div>
      </div>
      )}

      {!isExternalSource && channel === 'shop' && (
        <AggregatorShopFilterBar
          filters={shopFilters}
          facets={shopFacets}
          expanded={shopFilterOpen}
          isMobile={isMobile}
          loading={shopAggregatedFilter && (feed.loading || !feed.aggregated)}
          aggregated={Boolean(response && feed.aggregated)}
          scannedCount={shopScannedCount}
          upstreamTotal={shopUpstreamTotal}
          matchedCount={total}
          onToggleExpanded={() => setShopFilterOpen(open => !open)}
          onToggleTag={toggleShopFilter}
          onClearGroup={clearShopGroup}
          onRemoveChip={removeShopChip}
          onClearAll={clearShopFiltersOnly}
        />
      )}

      {localPinyinSearch && !localSearchActive && <div role="note" className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-[8px] border border-border bg-bg-elevated text-xs text-text-secondary">
        <span>{habitatLocalPinyin ? t('aggregator.pinyinSearchHabitatHint') : t('aggregator.pinyinSearchPageHint')}</span>
        {hasServerSearch && !habitatLocalPinyin && <button type="button" className="mp-btn mp-btn-sm mp-btn-ghost shrink-0" onClick={() => { setPage(1); setServerSearchFallback(true); }}>{t('aggregator.searchTextFallback')}</button>}
      </div>}

      {!isExternalSource && channel === 'vegetable_price' && (
        <div role="note" className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-[10px] border border-warning/40 bg-warning/10 text-xs text-text-primary">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="w-4 h-4 shrink-0 text-warning" />
            <span className="leading-relaxed">
              <strong className="font-semibold text-warning mr-1.5">{t('aggregator.reportRiskBannerTitle')}</strong>
              {t('aggregator.reportRiskBannerBody')}
            </span>
          </div>
        </div>
      )}

      {((feed.reset && items.length > 0) || feed.error || response?.stale) && (
        <div role={feed.error ? 'alert' : 'status'} className="shrink-0 flex items-center justify-between gap-3 px-3 py-2 rounded-[8px] border border-[#fcd34d] bg-[#fffbeb] text-[#92400e] dark:border-warning/35 dark:bg-warning/12 dark:text-warning text-xs font-medium">
          <span className="min-w-0">
            {feed.reset ? t('aggregator.resetNotice') : ''}
            {feed.error ? ` ${t('aggregator.loadFailed')} ${t(getAggregatorErrorKey(feed.error))}` : ''}
            {response?.stale ? ` ${t('aggregator.staleHint')}` : ''}
          </span>
          {(feed.error || response?.stale) && (
            <button type="button" disabled={feed.loading || cooldown > 0} onClick={() => void feed.load(true)} className="mp-btn mp-btn-sm shrink-0">
              {t('aggregator.retrySync')}
            </button>
          )}
        </div>
      )}

      {(feed.loading || (aggregateAllPages && !feed.aggregated && !feed.error && !feed.reset)) && !displayResponse ? <div className="grid grid-cols-[repeat(auto-fill,minmax(min(285px,100%),1fr))] gap-4 content-start items-stretch" aria-label={t('common.loading')}>{Array.from({ length: 9 }, (_, i) => <div key={i} className="mp-card !rounded-[10px] py-3.5 px-4 h-44 animate-pulse space-y-3"><div className="h-4 w-2/3 rounded bg-bg-panel" /><div className="h-7 rounded bg-bg-panel" /><div className="h-3 w-1/2 rounded bg-bg-panel" /><div className="h-6 w-1/3 rounded bg-bg-panel" /></div>)}</div>
        : !items.length ? (
          feed.error && !response ? (
            <section className="flex-1 min-h-56 rounded-[8px] border border-dashed border-error/40 bg-bg-elevated flex flex-col items-center justify-center text-center gap-3 p-8">
              <h2 className="text-base font-bold text-text-primary">{t('aggregator.loadFailed')}</h2>
              <p role="alert" className="text-[13px] text-text-muted max-w-md">{t(getAggregatorErrorKey(feed.error))}</p>
              <div className="flex items-center gap-2 pt-1">
                <button type="button" className="mp-btn mp-btn-sm mp-btn-primary" disabled={feed.loading || cooldown > 0} onClick={() => void feed.load(true)}>
                  {t('aggregator.retrySync')}
                </button>
              </div>
            </section>
          ) : hasActiveFilters ? (
            <section className="flex-1 min-h-56 rounded-[8px] border border-dashed border-border-strong bg-bg-elevated flex flex-col items-center justify-center text-center gap-3 p-8">
              <h2 className="text-base font-bold text-text-primary">{t('aggregator.emptyTitle')}</h2>
              <p className="text-[13px] text-text-muted max-w-md">{t('aggregator.emptyHint')}</p>
              <div className="flex items-center gap-2 pt-1">
                <button type="button" className="mp-btn mp-btn-sm" onClick={clearAllFilters}>{t('aggregator.clearFilters')}</button>
              </div>
            </section>
          ) : (
            <section className="flex-1 min-h-56 rounded-[8px] border border-dashed border-border-strong bg-bg-elevated flex flex-col items-center justify-center text-center gap-3 p-8">
              <h2 className="text-base font-bold text-text-primary">{t('aggregator.emptyTitle')}</h2>
              <p role={feed.reset ? 'status' : undefined} className="text-[13px] text-text-muted max-w-md">{feed.reset && !feed.error && !response?.stale ? t('aggregator.resetNotice') : t('aggregator.emptyHint')}</p>
              <div className="flex items-center gap-2 pt-1">
                <button type="button" className="mp-btn mp-btn-sm mp-btn-primary" onClick={handlePublishClick}>{isExternalSource ? <ExternalLink className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}{t('aggregator.publishFirst')}</button>
              </div>
            </section>
          )
        )
          : view === 'card' ? <div className="grid grid-cols-[repeat(auto-fill,minmax(min(285px,100%),1fr))] gap-4 content-start items-stretch">{listings.map(({ key, item, records, crops }) => {
            const isMine = records.some(record => owners[String(record.id)]);
            const isSingleClosed = channel !== 'vegetable_price' && !activeStatus(item);
            const timestamp = formatItemTimestamp(item.published_at ?? item.created_at, feed.now);
            const actionsNode = listingActions(records, false);
            return <article key={key} data-aggregator-card={channel} className="mp-card @container !rounded-[10px] flex flex-col min-w-0 hover:border-border-strong transition-colors">
              <div className="flex-1 min-w-0 py-3.5 px-[clamp(14px,5cqi,18px)] flex flex-col gap-3">
                <div className="flex items-start justify-between gap-[clamp(14px,5cqi,18px)] min-w-0">
                  <div className="flex-1 min-w-0 space-y-1.5 sm:space-y-2">
                    <div className="flex items-start justify-between gap-1.5 min-w-0">
                      <h3 className="font-bold text-[16px] leading-[22px] break-words line-clamp-2 lg:line-clamp-3 min-w-0 flex-1">{crops ? (crops.map(price => localName(price.crop)).join(' / ') || itemName(item)) : itemName(item)}</h3>
                      {(isMine || isSingleClosed) && <div className="flex items-center gap-1 shrink-0">{isMine && <span className="mp-pill mp-pill-accent">{t('aggregator.mine')}</span>}{isSingleClosed && <span className="mp-pill mp-pill-neutral">{t('aggregator.completed')}</span>}</div>}
                    </div>
                    {details(item, crops, 'card')}
                  </div>
                  <AggregatorItemVisual icons={resolveAggregatorItemIcons(channel, crops ? { crops } : item)} />
                </div>
                <div className="mt-auto min-w-0">{identity(item, timestamp, records.some(activeStatus))}</div>
                {actionsNode && <div className="pt-[9px] border-t border-border/60 min-w-0">{actionsNode}</div>}
              </div>
            </article>;
          })}</div>
            : isCompactList ? <div data-aggregator-mobile-list="true" data-aggregator-compact-list="true" className="mp-card !rounded-[10px] w-full min-w-0 shrink-0 divide-y divide-border overflow-hidden">{listings.map(({ key, item, records, crops }) => {
              const isMine = records.some(record => owners[String(record.id)]);
              const isSingleClosed = channel !== 'vegetable_price' && !activeStatus(item);
              const timestamp = formatItemTimestamp(item.published_at ?? item.created_at, feed.now);
              const actionsNode = listingActions(records, false);
              return <div key={key} data-aggregator-list-row={channel} className="py-3.5 px-4 flex flex-col gap-2.5 min-w-0">
                <div className="flex items-start gap-3 min-w-0">
                  <AggregatorItemVisual variant="list" icons={resolveAggregatorItemIcons(channel, crops ? { crops } : item)} />
                  <div className="flex-1 min-w-0 flex flex-col gap-1.5">
                    <div className="flex items-start justify-between gap-1.5 min-w-0">
                      <h3 className="font-bold text-[15px] leading-5 text-text-primary break-words line-clamp-2 min-w-0 flex-1">{crops ? (crops.map(price => localName(price.crop)).join(' / ') || itemName(item)) : itemName(item)}</h3>
                      {(isMine || isSingleClosed) && <div className="flex items-center gap-1 shrink-0">{isMine && <span className="mp-pill mp-pill-accent">{t('aggregator.mine')}</span>}{isSingleClosed && <span className="mp-pill mp-pill-neutral">{t('aggregator.completed')}</span>}</div>}
                    </div>
                    {details(item, crops, 'list')}
                  </div>
                </div>
                {identity(item, timestamp, records.some(activeStatus))}
                {actionsNode && <div className="pt-[9px] border-t border-border/60 min-w-0">{actionsNode}</div>}
              </div>;
            })}</div>
              : <div className="mp-card !rounded-[10px] w-full min-w-0 shrink-0 overflow-x-auto"><table className="mp-table table-fixed w-full min-w-[720px]"><colgroup><col className="w-[26%]" /><col className="w-[22%]" /><col className="w-[30%]" /><col className="w-[22%]" /></colgroup><thead><tr><th className="!pl-4">{t('aggregator.itemName')}</th><th>{t('aggregator.publisher')}</th><th>{t('aggregator.details')}</th><th className="r !pr-4">{t('aggregator.actions')}</th></tr></thead><tbody>{listings.map(({ key, item, records, crops }) => <tr key={key} className="transition-colors"><td className="font-medium !pl-4 !py-2.5"><div className="flex items-start gap-3 min-w-0"><AggregatorItemVisual variant="list" icons={resolveAggregatorItemIcons(channel, crops ? { crops } : item)} /><div className="min-w-0 break-words pt-0.5"><div className="text-[15px] font-bold leading-5 text-text-primary">{crops ? crops.map(price => localName(price.crop)).join(' / ') : itemName(item)}</div><time className="block text-xs font-normal text-text-muted mt-1 tabular-nums">{formatItemTimestamp(item.published_at ?? item.created_at, feed.now)}</time></div></div></td><td className="!py-2.5">{identity(item, undefined, records.some(activeStatus))}</td><td className="space-y-1 !py-2.5">{details(item, crops, 'list')}</td><td className="!pr-4 !py-2.5"><div className="flex justify-end">{listingActions(records)}</div></td></tr>)}</tbody></table></div>}
      </>
      )}
    </div>
    <footer className="min-h-12 shrink-0 border-t border-border bg-bg-canvas px-3 py-1.5 md:px-6 flex items-center justify-between gap-2 md:gap-3 text-xs text-text-muted">
      <div className="flex items-center gap-2 min-w-0 truncate">
        {activePanel === 'priceSubscriptions' ? <><span className="mp-pill mp-pill-accent">{t('aggregator.priceSubscriptions.title')}</span><span className="tabular-nums font-medium text-text-secondary shrink-0">{t('aggregator.priceSubscriptions.count', { count: priceSubscriptions.length })}</span></> : activePanel === 'subscriptions' ? <><span className="mp-pill mp-pill-accent">{t('aggregator.subscriptions.title')}</span><span className="tabular-nums font-medium text-text-secondary shrink-0">{t('aggregator.subscriptions.count', { count: subscriptions.length })}</span></> : activePanel === 'favorites' ? <><span className="mp-pill mp-pill-accent">{t('aggregator.favorites')}</span><span className="tabular-nums font-medium text-text-secondary shrink-0">{t('aggregator.favoriteCount', { count: favorites.length })}</span></> : <>
        <span className={`mp-pill shrink-0 ${response?.stale ? 'mp-pill-warn' : 'mp-pill-accent'}`} title={response?.degradedReason ?? undefined}>{t(`aggregator.sync.${response?.source ?? 'loading'}`)}</span>
        <span className="tabular-nums font-medium text-text-secondary shrink-0">{t('aggregator.total', { count: total })}</span>
        <span aria-hidden="true" className="hidden sm:inline">·</span>
        <span className="hidden sm:inline font-mono truncate">{response?.windowKey || aggregatorWindowKey(query.endpoint, feed.now) || t('aggregator.rolling')}</span>
        {feed.status && <><span aria-hidden="true" className="hidden lg:inline">·</span><span className="hidden lg:inline tabular-nums">{t('aggregator.cacheStats', { hits: feed.status.totalCacheHits, requests: feed.status.totalUpstreamRequests })}</span></>}
        </>}
      </div>
      {activePanel === 'channel' && <div className="flex items-center gap-1.5 md:gap-2 shrink-0"><SelectDropdown ariaLabel={t('aggregator.pageSize')} value={String(limit)} onChange={val => { setLimit(Number(val)); setPage(1); }} className="hidden sm:block w-[96px]" triggerClassName="!h-7 text-xs" minMenuWidth={108} options={PAGE_SIZE_OPTIONS.map(n => ({ value: String(n), label: t('aggregator.perPage', { count: n }) }))} /><button className="mp-icon-btn !w-7 !h-7" aria-label={t('aggregator.previousPage')} disabled={effectivePage <= 1 || feed.loading} onClick={() => setPage(Math.max(1, effectivePage - 1))}><ChevronLeft className="w-3.5 h-3.5" /></button><span className="tabular-nums text-text-primary font-medium">{effectivePage} / {totalPages}</span><button className="mp-icon-btn !w-7 !h-7" aria-label={t('aggregator.nextPage')} disabled={effectivePage >= totalPages || feed.loading} onClick={() => setPage(Math.min(totalPages, effectivePage + 1))}><ChevronRight className="w-3.5 h-3.5" /></button></div>}
    </footer>
    {isMobile && mobileMoreOpen && (
      <MobileSheet open onClose={() => setMobileMoreOpen(false)} title={t('aggregator.tabTitle', '聚合站')}>
        <div className="divide-y divide-border py-1">
          <button type="button" onClick={() => { setMobileMoreOpen(false); openSourceSettings(); }} className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover text-left">
            <Globe className="w-4 h-4 text-accent shrink-0" />
            <span>{t('settings.aggregatorSource.title')} · {t(`settings.aggregatorSource.short.${aggregatorSource}`)}</span>
          </button>
          {!isExternalSource && (
            <button type="button" onClick={() => { setMobileMoreOpen(false); setOverlay({ type: 'identity' }); }} className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover text-left">
              <UserRound className="w-4 h-4 text-text-secondary shrink-0" />
              <span>{t('aggregator.identityTitle')}</span>
            </button>
          )}
          {!isExternalSource && (
            <button type="button" onClick={() => { setMobileMoreOpen(false); setOverlay({ type: 'my_posts' }); }} className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover text-left">
              <ClipboardList className="w-4 h-4 text-text-secondary shrink-0" />
              <span>{t('aggregator.myPosts.title')}</span>
            </button>
          )}
          {!isExternalSource && (
            <button type="button" onClick={() => { setMobileMoreOpen(false); void openExternalUrl(currentSiteUrl).catch(() => toast.error(t('aggregator.operationFailed'))); }} className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover text-left">
              <ExternalLink className="w-4 h-4 text-text-secondary shrink-0" />
              <span>{t('aggregator.openSite')}</span>
            </button>
          )}
        </div>
      </MobileSheet>
    )}
    {overlay?.type === 'identity' && <IdentityDialog onClose={() => setOverlay(null)} />}
    {overlay?.type === 'my_posts' && <MyPostsDialog onClose={() => setOverlay(null)} onChanged={changed => { if (activePanel === 'channel' && changed === channel) void feed.load(true); }} />}
    {overlay?.type === 'publish' && <PublishDialog key={channel} channel={channel} onClose={() => setOverlay(null)} onPublished={published} />}
    {overlay?.type === 'report_risk' && (
      <AggregatorDialog
        title={t('aggregator.reportRiskDialogTitle')}
        busy={false}
        onClose={() => setOverlay(null)}
        footer={
          <>
            <button type="button" className={buttonClass} onClick={() => setOverlay(null)}>{t('aggregator.reportRiskAcknowledge')}</button>
            <button
              type="button"
              className="mp-btn mp-btn-sm border-warning/50 bg-warning text-slate-950 font-semibold hover:brightness-95"
              onClick={() => {
                setOverlay(null);
                void openExternalUrl(getChannelSiteUrl('vegetable_price', aggregatorSource, i18n.language)).catch(() => toast.error(t('aggregator.operationFailed')));
              }}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>{t('aggregator.reportRiskOpenSite')}</span>
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs leading-relaxed">
          <div className="rounded-xl border border-warning/40 bg-warning/12 p-3 text-warning space-y-1">
            <div className="font-semibold flex items-center gap-1.5">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>{t('aggregator.reportRiskDialogTitle')}</span>
            </div>
            <p className="text-text-primary/90">
              {t('aggregator.reportRiskDialogBody')}
            </p>
          </div>
          <p className="text-text-secondary">
            <span>{t('aggregator.reportRiskTarget')}</span>
            <span className="mx-1 text-text-muted">·</span>
            <strong className="text-text-primary">{getVegetableReportTarget(overlay.item, itemName(overlay.item))}</strong>
            <span className="ml-1.5 text-text-muted">({getItemAuthorName(overlay.item) || t('aggregator.anonymous')})</span>
          </p>
        </div>
      </AggregatorDialog>
    )}
    {overlay?.type === 'confirm' && <AggregatorDialog title={t('aggregator.confirmTitle')} busy={busyKeys.length > 0} onClose={() => setOverlay(null)} footer={<><button className={buttonClass} disabled={busyKeys.length > 0} onClick={() => setOverlay(null)}>{t('common.cancel')}</button><button className={primaryClass} disabled={busyKeys.length > 0} onClick={async () => { const id = String(overlay.item.id); if (await run(`confirm:${id}`, overlay.action)) { if (overlay.action.action !== 'mark_consignment_sold_out') setAggregatorOwnerToken(CHANNEL_OWNER_ENDPOINT[channel], id, null); setOverlay(null); } }}>{t('common.confirm')}</button></>}><p className="text-sm text-text-secondary">{t('aggregator.confirmMessage', { name: itemName(overlay.item) })}</p></AggregatorDialog>}
    {overlay?.type === 'help' && <HelpDialog item={overlay.item} onClose={() => setOverlay(null)} onSuccess={id => { setOfferIds(setMyWantedOfferId(id, true)); setOverlay(null); void feed.load(true); }} />}
    {overlay?.type === 'offers' && <OffersDialog item={overlay.item} ownerToken={owners[String(overlay.item.id)]} starVisit={starVisit} starVisitAvailability={starVisitAvailability} onClose={() => setOverlay(null)} onClaimed={() => { setOverlay(null); void feed.load(true); }} />}
    {overlay?.type === 'matches' && <AggregatorDialog title={t('aggregator.matchesTitle')} onClose={() => setOverlay(null)}><p className="text-sm text-text-secondary">{t('aggregator.matchesHint')}</p>{overlay.items.map(item => <div key={String(item.id)} className="py-3 border-b border-border flex items-center justify-between gap-3"><span className="text-sm min-w-0 truncate">{itemName(item)}</span><div className="flex items-center gap-1.5 shrink-0"><button type="button" className={buttonClass} onClick={() => void copy(getItemStarCode(item) || getItemAuthorUid(item))}><Copy className="w-3.5 h-3.5" />{getItemStarCode(item) || getItemAuthorUid(item) || t('aggregator.noCode')}</button>{renderVisitButton(getItemStarCode(item), getItemAuthorName(item) || itemName(item), activeStatus(item))}</div></div>)}</AggregatorDialog>}
  </section>;
}

function HelpDialog({ item, onClose, onSuccess }: { item: AggregatorItem; onClose: () => void; onSuccess: (id: string) => void }) {
  const { t } = useTranslation(); const [identityStore] = useState(getAggregatorIdentityStore); const [identity, setIdentity] = useState(getAggregatorIdentity), [note, setNote] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''); const lock = useRef(false);
  const offer = async () => {
    if (lock.current) return; const issue = validateIdentityInput({ ...identity, requireStarCode: true }); if (issue) { setError(t(`aggregator.validation.${issue.code}`)); return; }
    lock.current = true; setBusy(true); setError('');
    try { await aggregatorMutate({ action: 'offer_wanted_help', id: String(item.id), data: { starCode: identity.starCode, uid: identity.authorUid, name: identity.authorName, note, clientToken: getAggregatorClientToken() } }); onSuccess(String(item.id)); }
    catch (cause) { setError(t(getAggregatorErrorKey(cause))); }
    finally { lock.current = false; setBusy(false); }
  };
  return <AggregatorDialog title={t('aggregator.offerHelp')} onClose={onClose} busy={busy} closeOnBackdrop={!note.trim()} footer={<button className={primaryClass} disabled={busy} onClick={() => void offer()}>{busy ? t('common.loading') : t('aggregator.offerHelp')}</button>}><IdentitySwitcher profiles={identityStore.profiles} defaultId={identityStore.defaultId} value={identity} onSelect={setIdentity} disabled={busy} /><IdentityFields value={identity} onChange={setIdentity} /><Field label={t('aggregator.note')}><textarea className={inputClass} value={note} maxLength={500} onChange={e => setNote(e.target.value)} /></Field>{error && <p role="alert" className="text-error text-sm">{error}</p>}</AggregatorDialog>;
}
export function StarVisitButton({
  rawCode,
  targetLabel,
  active = true,
  starVisit,
  availability,
  stopPropagation = false,
}: {
  rawCode: unknown;
  targetLabel?: string;
  active?: boolean;
  starVisit: StarVisitState;
  availability: StarVisitAvailability;
  stopPropagation?: boolean;
}) {
  const { t } = useTranslation();
  if (!active) return null;
  const visitCode = normalizeVisitStarCode(rawCode);
  if (!visitCode) return null;
  const isVisitingThis = starVisit.phase !== 'idle' && starVisit.targetCode === visitCode;
  const isStoppingThis = isVisitingThis && starVisit.phase === 'stopping';
  const disabled = isVisitingThis ? isStoppingThis : !availability.available;
  const title = isVisitingThis
    ? (isStoppingThis ? t('aggregator.starVisit.statusStopping') : t('aggregator.starVisit.cancelAction'))
    : availability.available
      ? t('aggregator.starVisit.buttonTitle', { code: visitCode })
      : t(getStarVisitUnavailableHintKey(availability.reason));
  const label = isVisitingThis
    ? (starVisit.phase === 'waiting_response' ? t('aggregator.starVisit.waitingShort') : starVisit.phase === 'stopping' ? t('aggregator.starVisit.stoppingShort') : t('aggregator.starVisit.visitingShort'))
    : t('aggregator.starVisit.action');
  return (
    <button
      type="button"
      data-aggregator-visit-btn={visitCode}
      disabled={disabled}
      onClick={(event) => {
        if (stopPropagation) {
          event.preventDefault();
          event.stopPropagation();
        }
        if (isVisitingThis) stopStarVisit();
        else void startOneClickStarVisit(visitCode, targetLabel);
      }}
      title={title}
      aria-label={`${label} ${visitCode}`}
      className="inline-flex items-center gap-1 h-6 px-2 rounded-[5px] border border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent text-xs font-semibold hover:brightness-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
    >
      {isVisitingThis ? <Loader2 className="w-3 h-3 shrink-0 animate-spin" /> : <Navigation className="w-3 h-3 shrink-0" />}
      <span>{label}</span>
    </button>
  );
}

function OffersDialog({ item, ownerToken, starVisit, starVisitAvailability, onClose, onClaimed }: { item: AggregatorItem; ownerToken?: string; starVisit: StarVisitState; starVisitAvailability: StarVisitAvailability; onClose: () => void; onClaimed: () => void }) {
  const { t } = useTranslation(); const [offers, setOffers] = useState<Record<string, unknown>[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState(''), [claimId, setClaimId] = useState<string | null>(null), [busy, setBusy] = useState(false); const lock = useRef(false);
  useEffect(() => { let ignore = false; if (!ownerToken) { setLoading(false); setError(t('aggregator.noOwnerToken')); return; } void aggregatorFetch<WantedOffersData>({ endpoint: 'wanted_offers', id: String(item.id), ownerToken }).then(r => { if (!ignore) setOffers(r.data.offers ?? []); }).catch(() => { if (!ignore) setError(t('aggregator.loadFailed')); }).finally(() => { if (!ignore) setLoading(false); }); return () => { ignore = true; }; }, [item.id, ownerToken, t]);
  const claim = async () => { if (!claimId || !ownerToken || lock.current) return; lock.current = true; setBusy(true); try { await aggregatorMutate({ action: 'claim_wanted_offer', id: String(item.id), data: { ownerToken, offerId: claimId } }); onClaimed(); } catch (cause) { setError(t(getAggregatorErrorKey(cause))); } finally { lock.current = false; setBusy(false); } };
  return <AggregatorDialog title={t('aggregator.viewHelpers')} onClose={onClose} busy={busy} footer={claimId ? <><button className={buttonClass} disabled={busy} onClick={() => setClaimId(null)}>{t('common.cancel')}</button><button className={primaryClass} disabled={busy} onClick={() => void claim()}><Check className="w-4 h-4" />{t('aggregator.confirmHelper')}</button></> : undefined}>
    {loading ? <p role="status">{t('common.loading')}</p> : !offers.length ? <p className="text-sm text-text-muted">{t('aggregator.noHelpers')}</p> : offers.map(offer => {
      const offerName = String(offer.name ?? offer.author_name ?? t('aggregator.anonymous'));
      return <label key={String(offer.id)} className="flex gap-3 items-start border-b border-border py-3 cursor-pointer"><input type="radio" name="helper" checked={claimId === String(offer.id)} onChange={() => setClaimId(String(offer.id))} className="mt-1 accent-accent" /><div className="min-w-0 flex-1"><p className="text-sm font-medium">{offerName}</p><div className="flex flex-wrap items-center gap-1.5 mt-0.5"><span className="font-mono text-sm text-accent">{String(offer.star_code ?? offer.starCode ?? offer.uid ?? '')}</span><StarVisitButton rawCode={offer.star_code ?? offer.starCode} targetLabel={offerName} starVisit={starVisit} availability={starVisitAvailability} stopPropagation /></div><p className="text-xs text-text-secondary break-words">{String(offer.note ?? '')}</p></div></label>;
    })}
    {claimId && <p className="text-sm text-text-secondary">{t('aggregator.confirmHelperHint')}</p>}{error && <p role="alert" className="text-error text-sm">{error}</p>}
  </AggregatorDialog>;
}
