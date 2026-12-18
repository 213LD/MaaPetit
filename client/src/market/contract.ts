import type { AggregatorSource } from '@/types/config';
/** Contract v2.0.0: keep camelCase DTO fields aligned with commands/aggregator.rs. */
export type AggregatorEndpoint = 'shop_items' | 'shop_hot' | 'shop_item_catalog' | 'vegetable_preset' | 'vegetable_prices' | 'vegetable_export' | 'featured_flowers' | 'consignment_items' | 'wanted_items' | 'wanted_offers' | 'my_posts';
export type AggregatorChannel = 'shop' | 'vegetable_price' | 'featured_flower' | 'consignment' | 'wanted';
export interface AggregatorFetchRequest {
  endpoint: AggregatorEndpoint;
  page?: number; limit?: number; search?: string; crop?: string; flower?: string;
  sort?: 'price' | 'created_at'; order?: 'desc' | 'asc'; habitat?: boolean;
  cursor?: string; days?: number; forceRefresh?: boolean;
  id?: string; ownerToken?: string;
  /** Only for my_posts: owner tokens this device holds, grouped as the site expects. */
  ownerTokens?: AggregatorOwnerTokens;
  /** Optional server source (defaults to cn). */
  source?: AggregatorSource;
}
export interface AggregatorOwnerTokens { tickets?: string[]; shop?: string[]; wanted?: string[]; consignment?: string[]; featuredFlowers?: string[] }
export type SyncSource = 'memory_cache' | 'disk_cache' | 'network_fresh' | 'network_304' | 'stale_fallback';
export interface AggregatorFetchResponse<T = unknown> {
  endpoint: AggregatorEndpoint; cacheKey: string; source: SyncSource; stale: boolean;
  degradedReason: string | null; fetchedAt: number; expiresAt: number;
  cooldownUntil: number; etag: string | null; upstreamStatus: number | null;
  windowKey: string; data: T;
}
export interface AggregatorCacheStatus {
  memoryEntries: number; diskEntries: number; inFlightRequests: number;
  backoffUntil: number | null; totalUpstreamRequests: number;
  totalCacheHits: number; totalNotModifiedHits: number;
}
export interface AggregatorPagination { page: number; limit: number; total: number; totalPages?: number; upstreamTotal?: number }
/** Unknown upstream columns remain optional; UI should use guarded fallbacks. */
export interface AggregatorItem {
  id: string | number; star_code?: string; author_name?: string; author_uid?: string;
  item_name?: string; item_count?: number; price?: number | string | null; notes?: string | null;
  catalog_price?: number | string | null; catalog_category?: string | null;
  catalog_subcategory?: string | null; catalog_item_type?: string | null;
  catalog_style?: string | null; catalog_color?: string | null; catalog_colors?: string | null;
  catalog_material?: string | null; catalog_materials?: string | null;
  catalog_set?: string | null; catalog_quality?: string | null;
  description?: string; crops_data?: string; related_name?: string; related_value?: string | number;
  flower?: string; created_at?: string; published_at?: string;
  [key: string]: unknown;
}
export interface AggregatorListData<T = AggregatorItem> {
  items: T[]; pagination: AggregatorPagination; nextCursor?: string | null; hasMore?: boolean;
}
export interface VegetablePresetData { crops: string[]; locked: boolean }
export interface VegetableExportData { text: string }
export interface WantedOffersData { offers: Record<string, unknown>[] }
export interface MyPostsData { items: Record<string, unknown>[] }
export type AggregatorAction = 'create_shop_items_batch' | 'close_shop_item' | 'create_vegetable_price' | 'delete_vegetable_price' | 'create_featured_flowers' | 'create_consignment_items_batch' | 'delete_consignment_item' | 'mark_consignment_sold_out' | 'create_wanted_item' | 'close_wanted_item' | 'offer_wanted_help' | 'withdraw_wanted_offer' | 'claim_wanted_offer' | 'like_item' | 'track_shop_hot_keyword';
/** Only whitelisted fields from data are forwarded. id is a single safe path segment. */
export interface AggregatorMutateRequest { action: AggregatorAction; id?: string; data: Record<string, unknown> }
export interface AggregatorMutateResponse<T = unknown> { action: AggregatorAction; data: T; upstreamStatus: number; ownerToken: string | null }
export interface AggregatorIdentity { starCode: string; authorName: string; authorUid: string }
export interface AggregatorIdentityProfile extends AggregatorIdentity { id: string; label: string }
export interface AggregatorIdentityStore { profiles: AggregatorIdentityProfile[]; defaultId: string | null }
export interface ShopHotData {
  searched: { keyword: string; count: number }[];
  copied: { itemName: string; starCode: string; count: number }[];
}
export interface ShopItemCatalogEntry {
  id: string;
  itemName: string;
  usageCount?: number;
}
export interface ShopItemCatalogData {
  items: ShopItemCatalogEntry[];
}
