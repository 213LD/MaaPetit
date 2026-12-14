//! Controlled aggregation. IPC and HTTP share this process-local cache host.
use chrono::{DateTime, NaiveDateTime, Utc};
use base64::Engine;
use futures_util::future::{BoxFuture, FutureExt, Shared};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    io::Read,
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, OnceLock,
    },
    time::Duration,
};
use tokio::sync::{Mutex, Semaphore};

const ORIGIN: &str = "https://xbgd.sanha2333.cn";
const CAPACITY: usize = 120;
const CATALOG_CAPACITY: usize = 32;
const COOLDOWN: i64 = 8_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const SNAPSHOT_BYTES: usize = 1536 * 1024;
const SNAPSHOT_ENTRIES: usize = 32;
const ICON_BYTES: usize = 2 * 1024 * 1024;
const ICON_ORIGIN: &str = "https://patchwiki.biligame.com/images/xbgd/";
/// Upper bound per channel; batch publishes share one token, so this is rarely reached.
const MY_POSTS_TOKENS_PER_GROUP: usize = 200;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AggregatorEndpoint {
    #[default]
    ShopItems,
    ShopHot,
    ShopItemCatalog,
    VegetablePreset,
    VegetablePrices,
    VegetableExport,
    FeaturedFlowers,
    ConsignmentItems,
    WantedItems,
    WantedOffers,
    MyPosts,
}
impl AggregatorEndpoint {
    fn name(self) -> &'static str {
        match self {
            Self::ShopItems => "shop_items",
            Self::ShopHot => "shop_hot",
            Self::ShopItemCatalog => "shop_item_catalog",
            Self::VegetablePreset => "vegetable_preset",
            Self::VegetablePrices => "vegetable_prices",
            Self::VegetableExport => "vegetable_export",
            Self::FeaturedFlowers => "featured_flowers",
            Self::ConsignmentItems => "consignment_items",
            Self::WantedItems => "wanted_items",
            Self::WantedOffers => "wanted_offers",
            Self::MyPosts => "my_posts",
        }
    }
    fn path(self) -> &'static str {
        match self {
            Self::ShopItems => "/api/shop/shop/items",
            Self::ShopHot => "/api/shop/shop/items/hot",
            Self::ShopItemCatalog => "/api/shop/item-catalog/search",
            Self::VegetablePreset => "/api/admin/vegetable-preset/public",
            Self::VegetablePrices => "/api/tickets",
            Self::VegetableExport => "/api/tickets/vegetable-prices/export",
            Self::FeaturedFlowers => "/api/featured-flowers",
            Self::ConsignmentItems => "/api/shop/consignment/items",
            Self::WantedItems => "/api/shop/wanted/items",
            Self::WantedOffers => "/api/shop/wanted/items",
            Self::MyPosts => "/api/my-posts",
        }
    }
    fn parse(s: &str) -> Result<Self, AggregatorError> {
        serde_json::from_value(json!(s)).map_err(|_| AggregatorError::invalid("Unknown endpoint"))
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AggregatorFetchRequest {
    pub endpoint: AggregatorEndpoint,
    pub page: Option<i64>,
    pub limit: Option<i64>,
    pub search: Option<String>,
    pub crop: Option<String>,
    pub flower: Option<String>,
    pub sort: Option<String>,
    pub order: Option<String>,
    pub habitat: Option<bool>,
    pub cursor: Option<String>,
    pub days: Option<i64>,
    pub force_refresh: Option<bool>,
    pub id: Option<String>,
    pub owner_token: Option<String>,
    /// Only for `my_posts`: owner tokens this device holds, grouped like the site expects.
    pub owner_tokens: Option<AggregatorOwnerTokens>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AggregatorOwnerTokens {
    #[serde(default)]
    pub tickets: Vec<String>,
    #[serde(default)]
    pub shop: Vec<String>,
    #[serde(default)]
    pub wanted: Vec<String>,
    #[serde(default)]
    pub consignment: Vec<String>,
    #[serde(default)]
    pub featured_flowers: Vec<String>,
}
impl AggregatorOwnerTokens {
    fn is_empty(&self) -> bool {
        self.groups().iter().all(|group| group.is_empty())
    }
    fn groups(&self) -> [&Vec<String>; 5] {
        [&self.tickets, &self.shop, &self.wanted, &self.consignment, &self.featured_flowers]
    }
}
/// Trim, drop empties and duplicates, and bound every group before anything leaves the process.
fn normalize_owner_tokens(tokens: &AggregatorOwnerTokens) -> Result<AggregatorOwnerTokens, AggregatorError> {
    let group = |values: &Vec<String>| -> Result<Vec<String>, AggregatorError> {
        let mut out: Vec<String> = Vec::new();
        for value in values {
            let value = value.trim();
            if value.is_empty() {
                continue;
            }
            if value.len() > 512 {
                return Err(AggregatorError::invalid("Invalid owner token"));
            }
            if !out.iter().any(|v| v == value) {
                if out.len() >= MY_POSTS_TOKENS_PER_GROUP {
                    return Err(AggregatorError::invalid("Too many owner tokens"));
                }
                out.push(value.to_owned());
            }
        }
        Ok(out)
    };
    Ok(AggregatorOwnerTokens {
        tickets: group(&tokens.tickets)?,
        shop: group(&tokens.shop)?,
        wanted: group(&tokens.wanted)?,
        consignment: group(&tokens.consignment)?,
        featured_flowers: group(&tokens.featured_flowers)?,
    })
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatorFetchResponse {
    pub endpoint: AggregatorEndpoint,
    pub cache_key: String,
    pub source: String,
    pub stale: bool,
    pub degraded_reason: Option<String>,
    pub fetched_at: i64,
    pub expires_at: i64,
    pub cooldown_until: i64,
    pub etag: Option<String>,
    pub upstream_status: Option<u16>,
    pub window_key: String,
    pub data: Value,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatorCacheStatus {
    memory_entries: usize,
    disk_entries: usize,
    in_flight_requests: usize,
    backoff_until: Option<i64>,
    total_upstream_requests: u64,
    total_cache_hits: u64,
    total_not_modified_hits: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatorError {
    pub code: String,
    pub message: String,
    pub retry_after_ms: i64,
    #[serde(skip)]
    pub status: u16,
}
impl AggregatorError {
    fn invalid(message: &str) -> Self {
        Self {
            code: "INVALID_REQUEST".into(),
            message: message.into(),
            retry_after_ms: 0,
            status: 400,
        }
    }
    fn upstream(status: u16, retry: i64) -> Self {
        Self {
            code: if status == 429 {
                "RATE_LIMITED"
            } else {
                "UPSTREAM_UNAVAILABLE"
            }
            .into(),
            message: format!("Aggregator upstream unavailable ({status})"),
            retry_after_ms: retry,
            status: if status == 429 { 429 } else { 502 },
        }
    }
    fn rejected(status: u16) -> Self {
        if status == 429 || status >= 500 {
            return Self::upstream(status, 0);
        }
        Self {
            code: "MUTATION_REJECTED".into(),
            message: format!("Operation rejected ({status})"),
            retry_after_ms: 0,
            status: if (400..500).contains(&status) { status } else { 502 },
        }
    }
}

struct Normalized {
    endpoint: AggregatorEndpoint,
    query: BTreeMap<String, String>,
    key: String,
    page: usize,
    limit: usize,
    habitat: bool,
    search: String,
    ttl: i64,
}
fn bounded_text(s: &Option<String>, max: usize) -> String {
    s.as_deref()
        .unwrap_or("")
        .trim()
        .chars()
        .take(max)
        .collect()
}
fn normalize(r: &AggregatorFetchRequest) -> Result<Normalized, AggregatorError> {
    let e = r.endpoint;
    let page = r.page.unwrap_or(1).clamp(1, 1000) as usize;
    let limit = r
        .limit
        .unwrap_or(match e {
            AggregatorEndpoint::ShopHot => 10,
            AggregatorEndpoint::ShopItemCatalog => 8,
            AggregatorEndpoint::VegetablePrices | AggregatorEndpoint::FeaturedFlowers => 30,
            _ => 24,
        })
        .clamp(
            1,
            if matches!(
                e,
                AggregatorEndpoint::ShopHot | AggregatorEndpoint::ShopItemCatalog
            ) {
                20
            } else {
                50
            },
        ) as usize;
    let habitat = e == AggregatorEndpoint::ShopItems && r.habitat == Some(true);
    let search = bounded_text(&r.search, 64).to_lowercase();
    let mut q = BTreeMap::new();
    if !matches!(
        e,
        AggregatorEndpoint::VegetablePreset
            | AggregatorEndpoint::ShopHot
            | AggregatorEndpoint::ShopItemCatalog
            | AggregatorEndpoint::VegetableExport
            | AggregatorEndpoint::WantedOffers
            | AggregatorEndpoint::MyPosts
    ) {
        q.insert(
            "page".into(),
            if habitat {
                "1".into()
            } else {
                page.to_string()
            },
        );
        q.insert(
            "limit".into(),
            if habitat {
                "50".into()
            } else {
                limit.to_string()
            },
        );
    }
    let mut text = |name: &str, v: &Option<String>, max| {
        let s = bounded_text(v, max);
        if !s.is_empty() {
            q.insert(name.into(), s);
        }
    };
    match e {
        AggregatorEndpoint::ShopItems if !habitat => text("search", &r.search, 64),
        AggregatorEndpoint::ShopItemCatalog => {
            let keyword = bounded_text(&r.search, 64);
            if keyword.is_empty() {
                return Err(AggregatorError::invalid("Search keyword required"));
            }
            q.insert("q".into(), keyword);
            q.insert("limit".into(), limit.to_string());
        }
        AggregatorEndpoint::WantedItems => {
            text("search", &r.search, 64)
        }
        AggregatorEndpoint::ConsignmentItems => {
            text("search", &r.search, 64);
            text("cursor", &r.cursor, 128);
        }
        AggregatorEndpoint::FeaturedFlowers => text("flower", &r.flower, 32),
        AggregatorEndpoint::VegetablePrices => text("crop", &r.crop, 32),
        _ => {}
    }
    if habitat {
        q.insert("habitat".into(), "1".into());
    }
    if e == AggregatorEndpoint::ShopHot {
        q.insert("days".into(), r.days.unwrap_or(7).clamp(1, 30).to_string());
        q.insert("limit".into(), limit.to_string());
    }
    if e == AggregatorEndpoint::VegetablePrices {
        let sort = r.sort.as_deref().unwrap_or("price");
        let order = r.order.as_deref().unwrap_or("desc");
        if !["price", "created_at"].contains(&sort) || !["desc", "asc"].contains(&order) {
            return Err(AggregatorError::invalid("Invalid sort/order"));
        }
        q.insert("type".into(), "vegetable_price".into());
        q.insert("sort".into(), sort.into());
        q.insert("order".into(), order.into());
    }
    let ttl = match e {
        AggregatorEndpoint::VegetablePreset => 900_000,
        AggregatorEndpoint::ShopHot => 600_000,
        AggregatorEndpoint::ShopItemCatalog => 300_000,
        AggregatorEndpoint::FeaturedFlowers | AggregatorEndpoint::ConsignmentItems | AggregatorEndpoint::WantedItems => 180_000,
        AggregatorEndpoint::ShopItems if habitat => 300_000,
        AggregatorEndpoint::ShopItems => 120_000,
        AggregatorEndpoint::VegetablePrices => 90_000,
        AggregatorEndpoint::VegetableExport => 30_000,
        AggregatorEndpoint::WantedOffers | AggregatorEndpoint::MyPosts => 0,
    };
    let key = format!(
        "{}:{}",
        e.name(),
        serde_json::to_string(&q).map_err(|_| AggregatorError::invalid("Invalid query"))?
    );
    Ok(Normalized {
        endpoint: e,
        query: q,
        key,
        page,
        limit,
        habitat,
        search,
        ttl,
    })
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}
fn window_key(e: AggregatorEndpoint, now: i64) -> String {
    let start = window_start_ms(e, now);
    if start == 0 {
        return String::new();
    }
    let local = DateTime::<Utc>::from_timestamp_millis(start + 8 * 3_600_000);
    local
        .map(|d| {
            if e == AggregatorEndpoint::ShopItems {
                d.format("%Y-%m-%d").to_string()
            } else {
                d.format("%Y-%m-%d#%H").to_string()
            }
        })
        .unwrap_or_default()
}
fn window_start_ms(e: AggregatorEndpoint, now: i64) -> i64 {
    let local = now + 8 * 3_600_000;
    let day = local.div_euclid(86_400_000) * 86_400_000;
    let hour = local.rem_euclid(86_400_000) / 3_600_000;
    let start = match e {
        AggregatorEndpoint::ShopItems => {
            day + 6 * 3_600_000 - if hour < 6 { 86_400_000 } else { 0 }
        }
        AggregatorEndpoint::VegetablePrices
        | AggregatorEndpoint::VegetablePreset
        | AggregatorEndpoint::VegetableExport => {
            if hour >= 20 {
                day + 20 * 3_600_000
            } else if hour >= 12 {
                day + 12 * 3_600_000
            } else {
                day - 86_400_000 + 20 * 3_600_000
            }
        }
        _ => return 0,
    };
    start - 8 * 3_600_000
}
fn window_error() -> AggregatorError {
    AggregatorError {
        code: "WINDOW_RESET".into(),
        message: "Current window has no synchronized data; refresh required".into(),
        retry_after_ms: 0,
        status: 503,
    }
}
fn item_timestamp(item: &Value) -> Option<i64> {
    ["published_at", "created_at"]
        .iter()
        .filter_map(|key| item.get(key).and_then(Value::as_str))
        .find_map(|s| {
            DateTime::parse_from_rfc3339(s)
                .ok()
                .map(|d| d.timestamp_millis())
                .or_else(|| {
                    ["%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S%.f"]
                        .iter()
                        .find_map(|fmt| {
                            NaiveDateTime::parse_from_str(s, fmt)
                                .ok()
                                .map(|d| d.and_utc().timestamp_millis() - 8 * 3_600_000)
                        })
                })
        })
}
fn filter_window_items(e: AggregatorEndpoint, data: &mut Value, now: i64) {
    if !matches!(
        e,
        AggregatorEndpoint::VegetablePrices | AggregatorEndpoint::ShopItems
    ) {
        return;
    }
    let start = window_start_ms(e, now);
    if let Some(items) = data.get_mut("items").and_then(Value::as_array_mut) {
        let before = items.len();
        items.retain(|v| item_timestamp(v).is_none_or(|t| t >= start));
        let removed = before - items.len();
        if removed > 0 {
            if let Some(p) = data.get_mut("pagination").and_then(Value::as_object_mut) {
                let total = p
                    .get("total")
                    .and_then(Value::as_u64)
                    .unwrap_or(before as u64)
                    .saturating_sub(removed as u64);
                p.insert("total".into(), json!(total));
                if let Some(limit) = p.get("limit").and_then(Value::as_u64).filter(|v| *v > 0) {
                    p.insert("totalPages".into(), json!(total.div_ceil(limit)));
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AggregatorAction {
    CreateShopItemsBatch,
    CloseShopItem,
    CreateVegetablePrice,
    DeleteVegetablePrice,
    CreateFeaturedFlowers,
    CreateConsignmentItemsBatch,
    DeleteConsignmentItem,
    MarkConsignmentSoldOut,
    CreateWantedItem,
    CloseWantedItem,
    OfferWantedHelp,
    WithdrawWantedOffer,
    ClaimWantedOffer,
    LikeItem,
    TrackShopHotKeyword,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AggregatorMutateRequest {
    pub action: AggregatorAction,
    pub id: Option<String>,
    pub data: Value,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatorMutateResponse {
    pub action: AggregatorAction,
    pub data: Value,
    pub upstream_status: u16,
    pub owner_token: Option<String>,
}
struct Mutation {
    method: reqwest::Method,
    path: String,
    body: Value,
    invalidate: Vec<AggregatorEndpoint>,
    allow_owner_token: bool,
}
fn valid_id(id: &str) -> Result<&str, AggregatorError> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err(AggregatorError::invalid("Invalid resource id"));
    }
    Ok(id)
}
fn field_text(
    data: &Value,
    key: &str,
    max: usize,
    required: bool,
) -> Result<String, AggregatorError> {
    let value = match data.get(key) {
        Some(Value::String(s)) => s.trim(),
        None | Some(Value::Null) if !required => "",
        _ => return Err(AggregatorError::invalid("Invalid text field")),
    };
    if (required && value.is_empty()) || value.chars().count() > max {
        return Err(AggregatorError::invalid("Text field out of bounds"));
    }
    Ok(value.into())
}
fn token(data: &Value, key: &str) -> Result<String, AggregatorError> {
    field_text(data, key, 512, true)
}
fn star_code(data: &Value) -> Result<String, AggregatorError> {
    let raw = field_text(data, "starCode", 128, true)?;
    let code: String = raw
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .take(8)
        .collect();
    if code.len() != 8 || !code.bytes().any(|c| c.is_ascii_alphabetic()) {
        return Err(AggregatorError::invalid("Invalid star code"));
    }
    Ok(code)
}
fn uid(data: &Value, key: &str) -> Result<String, AggregatorError> {
    let uid = field_text(data, key, 9, false)?;
    if !uid.is_empty() && (uid.len() != 9 || !uid.bytes().all(|c| c.is_ascii_digit())) {
        return Err(AggregatorError::invalid("Invalid game UID"));
    }
    Ok(uid)
}
fn item_count(data: &Value) -> Result<u64, AggregatorError> {
    data.get("itemCount")
        .and_then(Value::as_u64)
        .filter(|v| *v > 0)
        .ok_or_else(|| AggregatorError::invalid("Invalid item count"))
}
fn crop_range(name: &str) -> (f64, f64) {
    match name {
        "小麦" | "辣椒" | "水稻" => (6.0, 24.0),
        "番茄" | "菠萝" | "卷心菜" | "玉米" | "土豆" | "甜瓜" | "胡萝卜" | "茄子" | "黄瓜"
        | "草莓" => (12.0, 48.0),
        _ => (0.0, 48.0),
    }
}
fn list<'a>(data: &'a Value, key: &str) -> Result<&'a Vec<Value>, AggregatorError> {
    data.get(key)
        .and_then(Value::as_array)
        .filter(|v| !v.is_empty() && v.len() <= 50)
        .ok_or_else(|| AggregatorError::invalid("Batch must contain 1 to 50 items"))
}
fn normalize_mutation(r: &AggregatorMutateRequest) -> Result<Mutation, AggregatorError> {
    use AggregatorAction::*;
    use AggregatorEndpoint::*;
    if let Some(id) = &r.id {
        valid_id(id)?;
    }
    if !r.data.is_object() {
        return Err(AggregatorError::invalid("Mutation data must be an object"));
    }
    let d = &r.data;
    let id = || valid_id(r.id.as_deref().unwrap_or(""));
    let (method, path, body, invalidate, allow_owner_token) = match r.action {
        CreateShopItemsBatch => {
            let mut names = Vec::new();
            for name in list(d, "itemNames")? {
                let s = name
                    .as_str()
                    .ok_or_else(|| AggregatorError::invalid("Invalid item name"))?
                    .trim();
                if s.is_empty() || s.chars().count() > 15 {
                    return Err(AggregatorError::invalid("Item name out of bounds"));
                }
                if !names.contains(&s) {
                    names.push(s);
                }
            }
            (
                reqwest::Method::POST,
                "/api/shop/shop/items/batch".into(),
                json!({"starCode":star_code(d)?,"authorName":field_text(d,"authorName",15,false)?,"authorUid":uid(d,"authorUid")?,"itemNames":names,"authorClientToken":token(d,"authorClientToken")?}),
                vec![ShopItems],
                true,
            )
        }
        CreateVegetablePrice => {
            if d.get("type").and_then(Value::as_str) != Some("vegetable_price") {
                return Err(AggregatorError::invalid("Invalid ticket type"));
            }
            let a = &d["additionalData"];
            let crop = field_text(a, "cropName", 32, true)?;
            let price = a
                .get("price")
                .and_then(Value::as_f64)
                .ok_or_else(|| AggregatorError::invalid("Invalid crop price"))?;
            let (min, max) = crop_range(&crop);
            if !price.is_finite()
                || price < min
                || price > max
                || a.get("unit").and_then(Value::as_str) != Some("碎钱")
            {
                return Err(AggregatorError::invalid("Crop price out of range"));
            }
            (
                reqwest::Method::POST,
                "/api/tickets".into(),
                json!({"type":"vegetable_price","title":field_text(d,"title",200,true)?,"content":field_text(d,"content",4000,false)?,"authorName":field_text(d,"authorName",15,false)?,"starCode":star_code(d)?,"gameUid":uid(d,"gameUid")?,"additionalData":{"cropName":crop,"price":price,"unit":"碎钱"},"authorClientToken":token(d,"authorClientToken")?}),
                vec![VegetablePrices, VegetableExport],
                true,
            )
        }
        CreateFeaturedFlowers => {
            let items=list(d,"items")?.iter().map(|item|Ok(json!({"flower":field_text(item,"flower",32,true)?,"starCode":star_code(item)?}))).collect::<Result<Vec<_>,AggregatorError>>()?;
            (
                reqwest::Method::POST,
                "/api/featured-flowers".into(),
                json!({"items":items}),
                vec![FeaturedFlowers],
                true,
            )
        }
        CreateConsignmentItemsBatch => {
            let items=list(d,"items")?.iter().map(|item|Ok(json!({"starCode":star_code(item)?,"authorUid":uid(item,"authorUid")?,"authorName":field_text(item,"authorName",15,false)?,"itemName":field_text(item,"itemName",15,true)?,"itemCount":item_count(item)?}))).collect::<Result<Vec<_>,AggregatorError>>()?;
            (
                reqwest::Method::POST,
                "/api/shop/consignment/items/batch".into(),
                json!({"items":items,"authorClientToken":token(d,"authorClientToken")?}),
                vec![ConsignmentItems],
                true,
            )
        }
        CreateWantedItem => (
            reqwest::Method::POST,
            "/api/shop/wanted/items".into(),
            json!({"starCode":star_code(d)?,"authorUid":uid(d,"authorUid")?,"authorName":field_text(d,"authorName",15,false)?,"itemName":field_text(d,"itemName",15,true)?,"itemCount":item_count(d)?,"miyoushePost":field_text(d,"miyoushePost",2048,false)?,"clientToken":token(d,"clientToken")?,"authorClientToken":token(d,"authorClientToken")?}),
            vec![WantedItems],
            true,
        ),
        CloseShopItem => (
            reqwest::Method::POST,
            format!("/api/shop/shop/items/{}/close", id()?),
            json!({"ownerToken":token(d,"ownerToken")?}),
            vec![ShopItems],
            false,
        ),
        DeleteVegetablePrice => (
            reqwest::Method::DELETE,
            format!("/api/tickets/{}", id()?),
            json!({"ownerToken":token(d,"ownerToken")?}),
            vec![VegetablePrices, VegetableExport],
            false,
        ),
        DeleteConsignmentItem => (
            reqwest::Method::POST,
            format!("/api/shop/consignment/items/{}/delete", id()?),
            json!({"ownerToken":token(d,"ownerToken")?}),
            vec![ConsignmentItems],
            false,
        ),
        MarkConsignmentSoldOut => (
            reqwest::Method::POST,
            format!("/api/shop/consignment/items/{}/sold-out", id()?),
            json!({"clientToken":token(d,"clientToken")?}),
            vec![ConsignmentItems],
            false,
        ),
        CloseWantedItem => (
            reqwest::Method::POST,
            format!("/api/shop/wanted/items/{}/close", id()?),
            json!({"ownerToken":token(d,"ownerToken")?}),
            vec![WantedItems],
            false,
        ),
        OfferWantedHelp => (
            reqwest::Method::POST,
            format!("/api/shop/wanted/items/{}/offer", id()?),
            json!({"starCode":star_code(d)?,"uid":uid(d,"uid")?,"name":field_text(d,"name",15,false)?,"note":field_text(d,"note",500,false)?,"clientToken":token(d,"clientToken")?}),
            vec![WantedItems],
            false,
        ),
        WithdrawWantedOffer => (
            reqwest::Method::POST,
            format!("/api/shop/wanted/items/{}/offer/withdraw", id()?),
            json!({"clientToken":token(d,"clientToken")?}),
            vec![WantedItems],
            false,
        ),
        ClaimWantedOffer => {
            let offer = field_text(d, "offerId", 64, true)?;
            valid_id(&offer)?;
            (
                reqwest::Method::POST,
                format!("/api/shop/wanted/items/{}/claim", id()?),
                json!({"ownerToken":token(d,"ownerToken")?,"offerId":offer}),
                vec![WantedItems],
                false,
            )
        }
        LikeItem => {
            let target = field_text(d, "targetType", 20, true)?;
            let item_id =
                r.id.as_deref()
                    .or_else(|| d.get("id").and_then(Value::as_str))
                    .unwrap_or("");
            valid_id(item_id)?;
            let (path, endpoint) = match target.as_str() {
                "shop" => (format!("/api/shop/items/shop/{item_id}/like"), ShopItems),
                "consignment" => (
                    format!("/api/shop/items/consignment/{item_id}/like"),
                    ConsignmentItems,
                ),
                "wanted" => (
                    format!("/api/shop/items/wanted/{item_id}/like"),
                    WantedItems,
                ),
                "vegetable_price" => (format!("/api/tickets/{item_id}/like"), VegetablePrices),
                _ => return Err(AggregatorError::invalid("Invalid like target")),
            };
            (
                reqwest::Method::POST,
                path,
                json!({"likerToken":token(d,"likerToken")?}),
                if endpoint == VegetablePrices {
                    vec![endpoint, VegetableExport]
                } else {
                    vec![endpoint]
                },
                false,
            )
        }
        TrackShopHotKeyword => {
            if d.get("type").and_then(Value::as_str) != Some("search") {
                return Err(AggregatorError::invalid("Invalid tracking type"));
            }
            (
                reqwest::Method::POST,
                "/api/shop/shop/items/hot/track".into(),
                json!({"keyword":field_text(d,"keyword",64,true)?,"type":"search"}),
                vec![],
                false,
            )
        }
    };
    Ok(Mutation {
        method,
        path,
        body,
        invalidate,
        allow_owner_token,
    })
}
fn sanitize_write(value: &mut Value, allow_owner_token: bool) {
    match value {
        Value::Object(map) => {
            map.retain(|key, _| {
                !key.to_ascii_lowercase().ends_with("token")
                    || (allow_owner_token && key == "ownerToken")
            });
            for child in map.values_mut() {
                sanitize_write(child, allow_owner_token);
            }
        }
        Value::Array(a) => {
            for child in a {
                sanitize_write(child, allow_owner_token);
            }
        }
        _ => {}
    }
}
fn export_text(body: &[u8]) -> Result<Value, AggregatorError> {
    match serde_json::from_slice::<Value>(body) {
        Ok(value) => {
            if value.get("success").and_then(Value::as_bool) == Some(false) {
                return Err(AggregatorError::upstream(502, 0));
            }
            value
                .pointer("/data/text")
                .or_else(|| value.get("text"))
                .or_else(|| value.get("data").filter(|v| v.is_string()))
                .and_then(Value::as_str)
                .map(|s| json!({"text":s}))
                .ok_or_else(|| AggregatorError::upstream(502, 0))
        }
        Err(_) => Ok(json!({"text":String::from_utf8_lossy(body)})),
    }
}

fn sanitize(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|k, _| {
                let k = k.to_ascii_lowercase();
                k != "ownertoken" && !k.ends_with("_token") && !k.ends_with("token")
            });
            if let Some(p) = map.get_mut("pagination").and_then(Value::as_object_mut) {
                let total = p
                    .get("total")
                    .and_then(|v| {
                        v.as_f64()
                            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                    })
                    .filter(|n| n.is_finite() && *n >= 0.0)
                    .unwrap_or(0.0);
                p.insert(
                    "total".into(),
                    json!(total.min(9_007_199_254_740_991.0) as u64),
                );
            }
            for v in map.values_mut() {
                sanitize(v);
            }
        }
        Value::Array(a) => {
            for v in a {
                sanitize(v);
            }
        }
        _ => {}
    }
}
fn normalize_body(e: AggregatorEndpoint, mut body: Value) -> Result<Value, AggregatorError> {
    if body.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(AggregatorError::upstream(502, 15_000));
    }
    sanitize(&mut body);
    if e == AggregatorEndpoint::VegetablePreset {
        let crops = body
            .get("data")
            .filter(|v| v.is_array())
            .cloned()
            .or_else(|| body.pointer("/data/crops").cloned())
            .unwrap_or_else(|| json!([]));
        return Ok(
            json!({"crops":crops,"locked":body.get("locked").or_else(||body.pointer("/data/locked")).and_then(Value::as_bool).unwrap_or(false)}),
        );
    }
    let mut data = body.get("data").cloned().unwrap_or(body);
    if e == AggregatorEndpoint::VegetablePrices {
        if let Some(m) = data.as_object_mut() {
            if !m.contains_key("items") {
                if let Some(t) = m.get("tickets").cloned() {
                    m.insert("items".into(), t);
                }
            }
            m.remove("tickets");
        }
    }
    Ok(data)
}
fn present(mut response: AggregatorFetchResponse, n: &Normalized) -> AggregatorFetchResponse {
    if n.habitat {
        if let Some(items) = response.data.get("items").and_then(Value::as_array) {
            let items: Vec<_> = items.iter().filter(|item| n.search.is_empty() || ["item_name", "author_name", "star_code", "author_uid", "catalog_category", "notes"].iter().any(|key| item.get(key).and_then(Value::as_str).is_some_and(|s| s.to_lowercase().contains(&n.search)))).collect();
            let total = items.len();
            let start = (n.page - 1) * n.limit;
            let slice: Vec<_> = items.into_iter().skip(start).take(n.limit).cloned().collect();
            response.data["items"] = json!(slice);
            response.data["pagination"] = json!({"page":n.page,"limit":n.limit,"total":total,"totalPages":total.div_ceil(n.limit)});
        }
    }
    response
}

#[derive(Clone, Deserialize, Serialize)]
struct CacheEntry {
    response: AggregatorFetchResponse,
    #[serde(skip)]
    disk: bool,
}
type Flight = Shared<BoxFuture<'static, Result<AggregatorFetchResponse, AggregatorError>>>;
#[derive(Default)]
struct Inner {
    entries: HashMap<String, CacheEntry>,
    lru: VecDeque<String>,
    flights: HashMap<String, (u64, Flight)>,
    sequence: u64,
    generation: u64,
    endpoint_generations: HashMap<&'static str, u64>,
    windows: HashMap<&'static str, String>,
    failures: u32,
    backoff_until: i64,
    backoff_status: u16,
    total_upstream_requests: u64,
    total_cache_hits: u64,
    total_not_modified_hits: u64,
    disk_entries: usize,
    dirty: bool,
    persist_scheduled: bool,
    #[cfg(test)]
    disk_writes: usize,
}
fn purge_windows(inner: &mut Inner, now: i64) -> bool {
    let mut dirty = false;
    for endpoint in [
        AggregatorEndpoint::ShopItems,
        AggregatorEndpoint::VegetablePrices,
        AggregatorEndpoint::VegetablePreset,
        AggregatorEndpoint::VegetableExport,
    ] {
        let current = window_key(endpoint, now);
        if inner
            .windows
            .get(endpoint.name())
            .is_some_and(|previous| previous != &current)
        {
            *inner
                .endpoint_generations
                .entry(endpoint.name())
                .or_default() += 1;
            inner
                .flights
                .retain(|k, _| !k.starts_with(&format!("{}:", endpoint.name())));
        }
        inner.windows.insert(endpoint.name(), current.clone());
        inner.entries.retain(|_, entry| {
            let keep = entry.response.endpoint != endpoint || entry.response.window_key == current;
            dirty |= !keep;
            keep
        });
    }
    // Token-scoped reads must never survive a snapshot, even if a file was hand-edited.
    inner.entries.retain(|_, entry| {
        let keep = !matches!(
            entry.response.endpoint,
            AggregatorEndpoint::WantedOffers | AggregatorEndpoint::MyPosts
        );
        dirty |= !keep;
        keep
    });
    inner.lru.retain(|k| inner.entries.contains_key(k));
    dirty
}
fn persistable(entry: &CacheEntry) -> bool {
    if matches!(
        entry.response.endpoint,
        AggregatorEndpoint::WantedOffers
            | AggregatorEndpoint::MyPosts
            | AggregatorEndpoint::ShopItemCatalog
    ) {
        return false;
    }
    let Some((_, query)) = entry.response.cache_key.split_once(':') else { return false; };
    let Ok(query) = serde_json::from_str::<BTreeMap<String, String>>(query) else { return false; };
    !query.contains_key("search") && !query.contains_key("cursor")
        && query.get("page").is_none_or(|p| p.parse::<usize>().is_ok_and(|p| p <= 2))
}
fn snapshot_candidates(inner: &Inner) -> Vec<CacheEntry> {
    inner.lru.iter().rev().filter_map(|k| inner.entries.get(k)).filter(|e| persistable(e)).take(SNAPSHOT_ENTRIES).cloned().collect()
}
fn read_file_bounded(path: &std::path::Path, max: usize) -> std::io::Result<Vec<u8>> {
    let file = std::fs::File::open(path)?;
    if file.metadata()?.len() > max as u64 { return Err(std::io::Error::other("Cache file too large")); }
    let mut bytes = Vec::new(); file.take(max as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max { return Err(std::io::Error::other("Cache file too large")); }
    Ok(bytes)
}
fn atomic_write(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().ok_or_else(|| std::io::Error::other("Missing cache directory"))?;
    std::fs::create_dir_all(parent)?;
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    let result = std::fs::write(&temp, bytes).and_then(|_| std::fs::rename(&temp, path));
    if result.is_err() { let _ = std::fs::remove_file(temp); }
    result
}
fn write_snapshot(dir: &std::path::Path, entries: Vec<CacheEntry>) -> std::io::Result<usize> {
    // Serialize only off the async/cache-lock path and never exceed the byte cap.
    let mut output = vec![b'[']; let mut count = 0;
    for entry in entries.into_iter().take(SNAPSHOT_ENTRIES).rev() {
        let bytes = serde_json::to_vec(&entry)?;
        if output.len() + bytes.len() + usize::from(count > 0) + 1 > SNAPSHOT_BYTES { continue; }
        if count > 0 { output.push(b','); } output.extend(bytes); count += 1;
    }
    output.push(b']'); atomic_write(&dir.join("snapshot.json"), &output)?; Ok(count)
}
async fn flush_snapshot(inner: Arc<Mutex<Inner>>, writer: Arc<Mutex<()>>, directory: PathBuf) {
    let _writer = writer.lock().await;
    let candidates = {
        let mut i = inner.lock().await;
        if !i.dirty { return; }
        i.dirty = false; snapshot_candidates(&i)
    };
    match tokio::task::spawn_blocking(move || write_snapshot(&directory, candidates)).await {
        Ok(Ok(count)) => {
            let mut i = inner.lock().await; i.disk_entries = count;
            #[cfg(test)] { i.disk_writes += 1; }
        }
        _ => { inner.lock().await.dirty = true; log::warn!("Aggregator cache snapshot unavailable; using memory cache"); }
    }
}
#[derive(Clone, Debug)]
pub struct AggregatorIcon { pub bytes: Vec<u8>, pub mime_type: &'static str }
type IconFlight = Shared<BoxFuture<'static, Result<Arc<AggregatorIcon>, AggregatorError>>>;
fn icon_paths() -> &'static HashMap<String, String> {
    static PATHS: OnceLock<HashMap<String, String>> = OnceLock::new();
    PATHS.get_or_init(|| serde_json::from_str(include_str!("../../../../../src/data/aggregatorWikiIcons.json")).unwrap_or_default())
}
fn icon_path(name: &str) -> Result<(&'static str, &'static str), AggregatorError> {
    static PATH: OnceLock<regex::Regex> = OnceLock::new();
    let reserved = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if name.is_empty() || name.contains("..") || name.ends_with(['.', ' '])
        || name.chars().any(|c| c.is_control() || "/\\<>:\"|?*".contains(c))
        || ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"].contains(&reserved.as_str()) {
        return Err(AggregatorError::invalid("Invalid icon name"));
    }
    let rel = icon_paths().get(name).ok_or_else(|| AggregatorError::invalid("Unknown icon name"))?;
    let pattern = PATH.get_or_init(|| regex::Regex::new(r"^[0-9a-f]/[0-9a-f]{2}/[A-Za-z0-9_-]+\.(?:png|webp|jpe?g)$").expect("constant icon path pattern"));
    if !pattern.is_match(rel) { return Err(AggregatorError::invalid("Invalid icon path")); }
    let ext = rel.rsplit('.').next().ok_or_else(|| AggregatorError::invalid("Invalid icon extension"))?;
    Ok((rel, ext))
}
fn icon_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") { Some("image/png") }
    else if bytes.starts_with(b"\xff\xd8\xff") { Some("image/jpeg") }
    else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" { Some("image/webp") }
    else { None }
}
pub struct AggregatorState {
    client: reqwest::Client,
    directory: Option<PathBuf>,
    inner: Arc<Mutex<Inner>>,
    snapshot_writer: Arc<Mutex<()>>,
    upstream_semaphore: Semaphore,
    icon_semaphore: Semaphore,
    icon_flights: Mutex<HashMap<String, IconFlight>>,
    active: AtomicUsize,
    #[cfg(test)]
    origin: String,
    #[cfg(test)]
    icon_origin: String,
    #[cfg(test)]
    clock: std::sync::atomic::AtomicI64,
}
impl AggregatorState {
    pub fn new(directory: Option<PathBuf>) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(2)
            .pool_idle_timeout(Duration::from_secs(30))
            .no_gzip()
            .timeout(Duration::from_secs(20))
            .connect_timeout(Duration::from_secs(8))
            .build()
            .map_err(|e| e.to_string())?;
        let mut inner = Inner::default();
        let mut dirty = false;
        if let Some(dir) = &directory {
            // Bounded, sanitized snapshots are cache only; corrupt files are ignored.
            if let Ok(bytes) = read_file_bounded(&dir.join("snapshot.json"), SNAPSHOT_BYTES) {
                if let Ok(entries) = serde_json::from_slice::<Vec<CacheEntry>>(&bytes) {
                    inner.disk_entries = entries.len();
                    dirty |= entries.len() > SNAPSHOT_ENTRIES;
                    for mut entry in entries.into_iter().rev().take(SNAPSHOT_ENTRIES).rev() {
                        if !persistable(&entry) { dirty = true; continue; }
                        let previous = entry.response.data.clone();
                        sanitize(&mut entry.response.data);
                        dirty |= previous != entry.response.data;
                        if window_start_ms(entry.response.endpoint, now_ms()) == 0
                            && !entry.response.window_key.is_empty()
                        {
                            entry.response.window_key.clear();
                            dirty = true;
                        }
                        entry.disk = true;
                        let key = entry.response.cache_key.clone();
                        inner.lru.retain(|k| k != &key);
                        inner.lru.push_back(key.clone());
                        inner.entries.insert(key, entry);
                    }
                }
            }
        }
        dirty |= purge_windows(&mut inner, now_ms());
        // Startup is the only synchronous disk phase; no cache mutex exists yet.
        if dirty {
            if let Some(dir) = &directory {
                if let Ok(count) = write_snapshot(dir, snapshot_candidates(&inner)) { inner.disk_entries = count; }
            }
        }
        let state = Self {
            client,
            directory,
            inner: Arc::new(Mutex::new(inner)),
            snapshot_writer: Arc::new(Mutex::new(())),
            upstream_semaphore: Semaphore::new(2),
            icon_semaphore: Semaphore::new(4),
            icon_flights: Mutex::new(HashMap::new()),
            active: AtomicUsize::new(0),
            #[cfg(test)]
            origin: ORIGIN.into(),
            #[cfg(test)]
            icon_origin: ICON_ORIGIN.into(),
            #[cfg(test)]
            clock: std::sync::atomic::AtomicI64::new(0),
        };
        Ok(state)
    }
    fn now(&self) -> i64 {
        #[cfg(test)]
        {
            let n = self.clock.load(Ordering::Relaxed);
            if n != 0 {
                return n;
            }
        }
        now_ms()
    }
    fn origin(&self) -> &str {
        #[cfg(test)]
        {
            &self.origin
        }
        #[cfg(not(test))]
        {
            ORIGIN
        }
    }
    fn persist(&self, inner: &mut Inner) {
        let Some(directory) = self.directory.clone() else { return; };
        inner.dirty = true;
        if inner.persist_scheduled { return; }
        inner.persist_scheduled = true;
        let cache = self.inner.clone(); let writer = self.snapshot_writer.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            cache.lock().await.persist_scheduled = false;
            flush_snapshot(cache, writer, directory).await;
        });
    }
    async fn persist_now(&self) {
        if let Some(directory) = self.directory.clone() {
            flush_snapshot(self.inner.clone(), self.snapshot_writer.clone(), directory).await;
        }
    }
    pub async fn status(&self) -> AggregatorCacheStatus {
        let mut i = self.inner.lock().await;
        if purge_windows(&mut i, self.now()) {
            i.dirty = true; drop(i); self.persist_now().await; i = self.inner.lock().await;
        }
        AggregatorCacheStatus {
            memory_entries: i.entries.len(), disk_entries: i.disk_entries,
            in_flight_requests: self.active.load(Ordering::Relaxed),
            backoff_until: (i.backoff_until > self.now()).then_some(i.backoff_until),
            total_upstream_requests: i.total_upstream_requests,
            total_cache_hits: i.total_cache_hits, total_not_modified_hits: i.total_not_modified_hits,
        }
    }
    pub async fn clear(&self, endpoint: Option<String>) -> Result<AggregatorCacheStatus, AggregatorError> {
        let endpoints = endpoint.as_deref().map(AggregatorEndpoint::parse).transpose()?;
        self.clear_endpoints(&endpoints.into_iter().collect::<Vec<_>>()).await;
        Ok(self.status().await)
    }
    async fn clear_endpoints(&self, endpoints: &[AggregatorEndpoint]) {
        let mut i = self.inner.lock().await;
        if endpoints.is_empty() { i.generation += 1; i.entries.clear(); i.flights.clear(); }
        else {
            for endpoint in endpoints { *i.endpoint_generations.entry(endpoint.name()).or_default() += 1; }
            i.entries.retain(|_, v| !endpoints.contains(&v.response.endpoint));
            i.flights.retain(|k, _| !endpoints.iter().any(|e| k.starts_with(&format!("{}:", e.name()))));
        }
        let keys: std::collections::HashSet<_> = i.entries.keys().cloned().collect();
        i.lru.retain(|k| keys.contains(k)); i.dirty = true; drop(i);
        self.persist_now().await;
    }
    pub async fn get_icon(self: &Arc<Self>, name: &str) -> Result<Arc<AggregatorIcon>, AggregatorError> {
        let (rel, ext) = icon_path(name)?;
        let mut flights = self.icon_flights.lock().await;
        let flight = if let Some(flight) = flights.get(name) { flight.clone() } else {
            let host = self.clone(); let name = name.to_owned(); let key = name.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            tokio::spawn(async move {
                let result = host.load_icon(&name, rel, ext).await;
                host.icon_flights.lock().await.remove(&name);
                let _ = tx.send(result);
            });
            let flight = async move { rx.await.unwrap_or_else(|_| Err(AggregatorError::upstream(503, 0))) }.boxed().shared();
            flights.insert(key, flight.clone()); flight
        };
        drop(flights); flight.await
    }
    async fn load_icon(&self, name: &str, rel: &str, ext: &str) -> Result<Arc<AggregatorIcon>, AggregatorError> {
        let path = self.directory.as_ref().map(|d| d.join("icons").join(format!("{name}.{ext}")));
        if let Some(local) = path.clone() {
            if let Ok(Ok(bytes)) = tokio::task::spawn_blocking(move || read_file_bounded(&local, ICON_BYTES)).await {
                if let Some(mime_type) = icon_mime(&bytes) { return Ok(Arc::new(AggregatorIcon { bytes, mime_type })); }
            }
        }
        let _permit = self.icon_semaphore.acquire().await.map_err(|_| AggregatorError::upstream(503, 0))?;
        #[cfg(test)] let origin = &self.icon_origin;
        #[cfg(not(test))] let origin = ICON_ORIGIN;
        let response = self.client.get(format!("{origin}{rel}")).send().await.map_err(|_| AggregatorError::upstream(503, 0))?;
        if !response.status().is_success() { return Err(AggregatorError::upstream(response.status().as_u16(), 0)); }
        let bytes = read_limited_body(response, ICON_BYTES).await?;
        let mime_type = icon_mime(&bytes).ok_or_else(|| AggregatorError::upstream(502, 0))?;
        if let Some(path) = path {
            let local = bytes.clone();
            if !matches!(tokio::task::spawn_blocking(move || atomic_write(&path, &local)).await, Ok(Ok(()))) {
                log::warn!("Aggregator icon cache write unavailable; serving icon from memory");
            }
        }
        Ok(Arc::new(AggregatorIcon { bytes, mime_type }))
    }
    pub async fn mutate(
        &self,
        request: AggregatorMutateRequest,
    ) -> Result<AggregatorMutateResponse, AggregatorError> {
        let mutation = normalize_mutation(&request)?;
        let _permit = self.upstream_semaphore.acquire().await.map_err(|_| AggregatorError::upstream(503, 0))?;
        // No automatic mutation retries. Never log bodies, tokens, or upstream URLs.
        let response = self
            .client
            .request(
                mutation.method,
                format!("{}{}", self.origin(), mutation.path),
            )
            .header(reqwest::header::ACCEPT_ENCODING, "gzip")
            .json(&mutation.body)
            .send()
            .await
            .map_err(|_| AggregatorError::upstream(503, 0))?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(AggregatorError::rejected(status));
        }
        let bytes = read_bounded_body(response).await?;
        let mut body = if bytes.is_empty() {
            json!({"success":true})
        } else {
            serde_json::from_slice::<Value>(&bytes)
                .map_err(|_| AggregatorError::upstream(502, 0))?
        };
        if body.get("success").and_then(Value::as_bool) == Some(false) {
            return Err(AggregatorError::rejected(400));
        }
        sanitize_write(&mut body, mutation.allow_owner_token);
        let owner_token = body
            .get("ownerToken")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let data = body.get("data").cloned().unwrap_or(body);
        // Removing entries also removes their cooldown and ETag. A follow-up fetch
        // immediately observes the write instead of hitting an eight-second guard.
        if !mutation.invalidate.is_empty() { self.clear_endpoints(&mutation.invalidate).await; }
        Ok(AggregatorMutateResponse {
            action: request.action,
            data,
            upstream_status: status,
            owner_token,
        })
    }
    async fn fetch_offers(
        &self,
        request: AggregatorFetchRequest,
        n: Normalized,
    ) -> Result<AggregatorFetchResponse, AggregatorError> {
        let id = valid_id(request.id.as_deref().unwrap_or(""))?;
        let owner = request
            .owner_token
            .as_deref()
            .filter(|s| !s.is_empty() && s.len() <= 512)
            .ok_or_else(|| AggregatorError::invalid("Owner token required"))?;
        let _permit = self.upstream_semaphore.acquire().await.map_err(|_| AggregatorError::upstream(503, 0))?;
        {
            self.inner.lock().await.total_upstream_requests += 1;
        }
        let response = self
            .client
            .get(format!(
                "{}/api/shop/wanted/items/{id}/offers",
                self.origin()
            ))
            .header(reqwest::header::ACCEPT_ENCODING, "gzip")
            .query(&[("ownerToken", owner)])
            .send()
            .await
            .map_err(|_| AggregatorError::upstream(503, 0))?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(AggregatorError::upstream(status, 0));
        }
        let body = read_bounded_body(response).await?;
        let data = normalize_body(
            n.endpoint,
            serde_json::from_slice(&body).map_err(|_| AggregatorError::upstream(502, 0))?,
        )?;
        let now = self.now();
        Ok(AggregatorFetchResponse {
            endpoint: n.endpoint,
            cache_key: format!("wanted_offers:{id}"),
            source: "network_fresh".into(),
            stale: false,
            degraded_reason: None,
            fetched_at: now,
            expires_at: now,
            cooldown_until: now,
            etag: None,
            upstream_status: Some(status),
            window_key: String::new(),
            data,
        })
    }
    /// Lists posts the caller owns. Tokens go only to the site that issued them; the
    /// result is never cached, persisted or counted against the shared backoff.
    async fn fetch_my_posts(
        &self,
        request: AggregatorFetchRequest,
        n: Normalized,
    ) -> Result<AggregatorFetchResponse, AggregatorError> {
        let tokens = normalize_owner_tokens(&request.owner_tokens.unwrap_or_default())?;
        let now = self.now();
        let mut response = AggregatorFetchResponse {
            endpoint: n.endpoint,
            cache_key: n.endpoint.name().into(),
            source: "network_fresh".into(),
            stale: false,
            degraded_reason: None,
            fetched_at: now,
            expires_at: now,
            cooldown_until: now,
            etag: None,
            upstream_status: None,
            window_key: String::new(),
            data: json!({"items": []}),
        };
        if tokens.is_empty() {
            return Ok(response);
        }
        let _permit = self.upstream_semaphore.acquire().await.map_err(|_| AggregatorError::upstream(503, 0))?;
        {
            self.inner.lock().await.total_upstream_requests += 1;
        }
        let upstream = self
            .client
            .post(format!("{}{}", self.origin(), n.endpoint.path()))
            .header(reqwest::header::ACCEPT_ENCODING, "gzip")
            .json(&json!({ "tokens": tokens }))
            .send()
            .await
            .map_err(|_| AggregatorError::upstream(503, 0))?;
        let status = upstream.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(AggregatorError::upstream(status, 0));
        }
        let body = read_bounded_body(upstream).await?;
        let data = normalize_body(
            n.endpoint,
            serde_json::from_slice(&body).map_err(|_| AggregatorError::upstream(502, 0))?,
        )?;
        let items = data.get("items").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([]));
        response.upstream_status = Some(status);
        response.fetched_at = self.now();
        response.data = json!({ "items": items });
        Ok(response)
    }
    pub async fn fetch(
        self: &Arc<Self>,
        request: AggregatorFetchRequest,
    ) -> Result<AggregatorFetchResponse, AggregatorError> {
        let n = normalize(&request)?;
        let now = self.now();
        let mut i = self.inner.lock().await;
        if purge_windows(&mut i, now) {
            i.dirty = true; drop(i); self.persist_now().await; i = self.inner.lock().await;
        }
        if n.endpoint == AggregatorEndpoint::WantedOffers {
            drop(i);
            return self.fetch_offers(request, n).await;
        }
        if n.endpoint == AggregatorEndpoint::MyPosts {
            drop(i);
            return self.fetch_my_posts(request, n).await;
        }
        let cached = i.entries.get(&n.key).cloned();
        if i.backoff_until > now {
            i.total_cache_hits += u64::from(cached.is_some());
            return fallback(
                cached,
                AggregatorError::upstream(i.backoff_status, i.backoff_until - now),
            )
            .map(|r| present(r, &n));
        }
        if let Some(ref c) = cached {
            if (request.force_refresh != Some(true) && now < c.response.expires_at)
                || now < c.response.cooldown_until
            {
                i.total_cache_hits += 1;
                i.lru.retain(|k| k != &n.key);
                i.lru.push_back(n.key.clone());
                let mut r = c.response.clone();
                r.source = if c.disk { "disk_cache" } else { "memory_cache" }.into();
                r.stale = now >= r.expires_at;
                return Ok(present(r, &n));
            }
        }
        let flight = if let Some((_, f)) = i.flights.get(&n.key) {
            f.clone()
        } else {
            i.sequence += 1;
            let id = i.sequence;
            let generation = (
                i.generation,
                i.endpoint_generations
                    .get(n.endpoint.name())
                    .copied()
                    .unwrap_or(0),
            );
            let host = self.clone();
            let req = request.clone();
            let key = n.key.clone();
            let (sender, receiver) = tokio::sync::oneshot::channel();
            // The host finishes even if every IPC/HTTP caller disconnects. The stored
            // receiver does not own an Arc back to the host, so cancellation cannot
            // leave a reference cycle or a permanently counted in-flight request.
            tokio::spawn(async move {
                let result = host.perform(req, cached, generation).await;
                let mut inner = host.inner.lock().await;
                if inner
                    .flights
                    .get(&key)
                    .is_some_and(|(current, _)| *current == id)
                {
                    inner.flights.remove(&key);
                }
                let _ = sender.send(result);
            });
            let flight = async move {
                receiver
                    .await
                    .unwrap_or_else(|_| Err(AggregatorError::upstream(503, 15_000)))
            }
            .boxed()
            .shared();
            i.flights.insert(n.key.clone(), (id, flight.clone()));
            flight
        };
        drop(i);
        let result = flight.await;
        result.and_then(|r| {
            if r.window_key == window_key(n.endpoint, self.now()) {
                Ok(present(r, &n))
            } else {
                Err(window_error())
            }
        })
    }
    async fn perform(
        &self,
        request: AggregatorFetchRequest,
        cached: Option<CacheEntry>,
        generation: (u64, u64),
    ) -> Result<AggregatorFetchResponse, AggregatorError> {
        let n = normalize(&request)?;
        let requested_window = window_key(n.endpoint, self.now());
        let cached = cached.filter(|c| c.response.window_key == requested_window);
        let _permit = self.upstream_semaphore.acquire().await.map_err(|_| AggregatorError::upstream(503, 0))?;
        self.active.fetch_add(1, Ordering::Relaxed);
        {
            self.inner.lock().await.total_upstream_requests += 1;
        }
        let mut req = self
            .client
            .get(format!("{}{}", self.origin(), n.endpoint.path()))
            .header(reqwest::header::ACCEPT_ENCODING, "gzip")
            .query(&n.query);
        // ETag is valid only for the same normalized query AND reset window.
        if let Some(etag) = cached.as_ref().and_then(|c| c.response.etag.as_ref()) {
            req = req.header(reqwest::header::IF_NONE_MATCH, etag);
        }
        let result = self.read_response(req, cached.as_ref(), &n).await;
        self.active.fetch_sub(1, Ordering::Relaxed);
        let mut i = self.inner.lock().await;
        if requested_window != window_key(n.endpoint, self.now()) {
            return Err(window_error());
        }
        let cached = cached.filter(|c| c.response.window_key == requested_window);
        match result {
            Ok(r) => {
                i.failures = 0;
                i.backoff_until = 0;
                if r.source == "network_304" {
                    i.total_not_modified_hits += 1;
                }
                if (
                    i.generation,
                    i.endpoint_generations
                        .get(n.endpoint.name())
                        .copied()
                        .unwrap_or(0),
                ) == generation
                {
                    let entry = CacheEntry {
                        response: r.clone(),
                        disk: false,
                    };
                    let should_persist = r.source != "network_304" && persistable(&entry);
                    i.lru.retain(|k| k != &n.key);
                    i.lru.push_back(n.key.clone());
                    i.entries.insert(n.key.clone(), entry);
                    if n.endpoint == AggregatorEndpoint::ShopItemCatalog {
                        let catalog_count = i
                            .entries
                            .values()
                            .filter(|e| e.response.endpoint == AggregatorEndpoint::ShopItemCatalog)
                            .count();
                        let mut excess = catalog_count.saturating_sub(CATALOG_CAPACITY);
                        while excess > 0 {
                            let Some(pos) = i.lru.iter().position(|k| {
                                i.entries.get(k).is_some_and(|e| {
                                    e.response.endpoint == AggregatorEndpoint::ShopItemCatalog
                                })
                            }) else {
                                break;
                            };
                            if let Some(k) = i.lru.remove(pos) {
                                i.entries.remove(&k);
                            }
                            excess -= 1;
                        }
                    }
                    while i.entries.len() > CAPACITY {
                        if let Some(k) = i.lru.pop_front() {
                            i.entries.remove(&k);
                        }
                    }
                    if should_persist {
                        self.persist(&mut i);
                    }
                }
                Ok(r)
            }
            Err(mut e) => {
                if e.status == 429
                    || (e.status >= 500 && n.endpoint != AggregatorEndpoint::ShopItemCatalog)
                {
                    let delay = e
                        .retry_after_ms
                        .max(15_000_i64 * (1_i64 << i.failures.min(3)));
                    i.failures = (i.failures + 1).min(4);
                    i.backoff_until = self.now().saturating_add(delay);
                    i.backoff_status = e.status;
                    e.retry_after_ms = delay;
                }
                fallback(cached, e)
            }
        }
    }
    async fn read_response(
        &self,
        req: reqwest::RequestBuilder,
        cached: Option<&CacheEntry>,
        n: &Normalized,
    ) -> Result<AggregatorFetchResponse, AggregatorError> {
        let resp = req
            .send()
            .await
            .map_err(|_| AggregatorError::upstream(503, 0))?;
        let status = resp.status().as_u16();
        let now = self.now();
        let etag = resp
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        if status == 304 {
            let mut r = cached
                .ok_or_else(|| AggregatorError::upstream(502, 0))?
                .response
                .clone();
            r.source = "network_304".into();
            r.stale = false;
            r.degraded_reason = None;
            r.upstream_status = Some(304);
            r.fetched_at = now;
            r.expires_at = now + n.ttl;
            r.cooldown_until = now + COOLDOWN;
            r.window_key = window_key(n.endpoint, now);
            if etag.is_some() {
                r.etag = etag;
            }
            return Ok(r);
        }
        if !resp.status().is_success() {
            let retry = resp
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .map(|s| retry_after(s, now))
                .unwrap_or(0);
            return Err(AggregatorError::upstream(status, retry));
        }
        // Bound body size, including chunked responses, before JSON parsing.
        let body = read_bounded_body(resp).await?;
        let mut data = if n.endpoint == AggregatorEndpoint::VegetableExport {
            export_text(&body)?
        } else {
            normalize_body(
                n.endpoint,
                serde_json::from_slice(&body).map_err(|_| AggregatorError::upstream(502, 0))?,
            )?
        };
        filter_window_items(n.endpoint, &mut data, now);
        Ok(AggregatorFetchResponse {
            endpoint: n.endpoint,
            cache_key: n.key.clone(),
            source: "network_fresh".into(),
            stale: false,
            degraded_reason: None,
            fetched_at: now,
            expires_at: now + n.ttl,
            cooldown_until: now + COOLDOWN,
            etag,
            upstream_status: Some(status),
            window_key: window_key(n.endpoint, now),
            data,
        })
    }
}
fn decode_gzip(bytes: &[u8], max: usize) -> Result<Vec<u8>, AggregatorError> {
    let decoder = flate2::read::GzDecoder::new(bytes);
    let mut body = Vec::new();
    decoder.take(max as u64 + 1).read_to_end(&mut body).map_err(|_| AggregatorError::upstream(502, 0))?;
    if body.len() > max { return Err(AggregatorError::upstream(502, 0)); }
    Ok(body)
}
async fn read_bounded_body(response: reqwest::Response) -> Result<Vec<u8>, AggregatorError> {
    read_limited_body(response, MAX_BYTES).await
}
async fn read_limited_body(mut response: reqwest::Response, max: usize) -> Result<Vec<u8>, AggregatorError> {
    let gzip = response.headers().get(reqwest::header::CONTENT_ENCODING).and_then(|s| s.to_str().ok()).is_some_and(|s| s.eq_ignore_ascii_case("gzip"));
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| AggregatorError::upstream(503, 0))? {
        if body.len() + chunk.len() > max { return Err(AggregatorError::upstream(502, 0)); }
        body.extend_from_slice(&chunk);
    }
    if gzip { tokio::task::spawn_blocking(move || decode_gzip(&body, max)).await.map_err(|_| AggregatorError::upstream(502, 0))? } else { Ok(body) }
}
fn retry_after(s: &str, now: i64) -> i64 {
    s.parse::<i64>()
        .ok()
        .map(|n| n.saturating_mul(1000).max(0))
        .or_else(|| {
            DateTime::parse_from_rfc2822(s)
                .ok()
                .map(|d| (d.timestamp_millis() - now).max(0))
        })
        .unwrap_or(0)
}
fn fallback(
    cached: Option<CacheEntry>,
    e: AggregatorError,
) -> Result<AggregatorFetchResponse, AggregatorError> {
    if let Some(c) = cached {
        let mut r = c.response;
        r.source = "stale_fallback".into();
        r.stale = true;
        r.degraded_reason = Some(e.message);
        r.upstream_status = Some(e.status);
        Ok(r)
    } else {
        Err(e)
    }
}

/// 聚合查询核心实现（不依赖 Tauri）。
pub async fn aggregator_fetch_impl(
    state: &Arc<AggregatorState>,
    request: AggregatorFetchRequest,
) -> Result<AggregatorFetchResponse, String> {
    state.fetch(request).await.map_err(|e| {
        serde_json::to_string(&json!({"error": e})).unwrap_or_else(|_| "Aggregator error".into())
    })
}

/// 聚合写入核心实现（不依赖 Tauri）。
pub async fn aggregator_mutate_impl(
    state: &AggregatorState,
    request: AggregatorMutateRequest,
) -> Result<AggregatorMutateResponse, AggregatorError> {
    state.mutate(request).await
}

/// 聚合图标 Base64 响应。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatorIconResponse {
    pub mime_type: &'static str,
    pub data_base64: String,
}

/// 获取聚合图标（Base64 编码）核心实现（不依赖 Tauri）。
pub async fn aggregator_get_icon_impl(
    state: &Arc<AggregatorState>,
    name: &str,
) -> Result<AggregatorIconResponse, String> {
    let icon = state.get_icon(name).await.map_err(|e| e.message)?;
    Ok(AggregatorIconResponse {
        mime_type: icon.mime_type,
        data_base64: base64::engine::general_purpose::STANDARD.encode(&icon.bytes),
    })
}

/// 查询聚合缓存状态核心实现（不依赖 Tauri）。
pub async fn aggregator_cache_status_impl(state: &AggregatorState) -> AggregatorCacheStatus {
    state.status().await
}

/// 清理聚合缓存核心实现（不依赖 Tauri）。
pub async fn aggregator_clear_cache_impl(
    state: &AggregatorState,
    endpoint: Option<String>,
) -> Result<AggregatorCacheStatus, String> {
    state.clear(endpoint).await.map_err(|e| e.message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::State,
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::any,
        Json, Router,
    };
    use std::sync::{atomic::AtomicU16, Mutex as StdMutex};

    #[derive(Default)]
    struct Mock {
        calls: AtomicUsize,
        status: AtomicU16,
        body: StdMutex<Value>,
        headers: StdMutex<Vec<HeaderMap>>,
        requests: StdMutex<Vec<(String, String, Value)>>,
        retry: StdMutex<String>,
        blocked: std::sync::atomic::AtomicBool,
        release: tokio::sync::Notify,
    }
    async fn handle(
        State(m): State<Arc<Mock>>,
        method: axum::http::Method,
        uri: axum::http::Uri,
        headers: HeaderMap,
        body: axum::body::Bytes,
    ) -> axum::response::Response {
        m.calls.fetch_add(1, Ordering::Relaxed);
        m.requests.lock().unwrap().push((
            method.to_string(),
            uri.to_string(),
            serde_json::from_slice(&body).unwrap_or(Value::Null),
        ));
        m.headers.lock().unwrap().push(headers.clone());
        if m.blocked.load(Ordering::Relaxed) {
            m.release.notified().await;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
        let status = m.status.load(Ordering::Relaxed);
        if status != 200 {
            return (
                StatusCode::from_u16(status).unwrap(),
                [("retry-after", m.retry.lock().unwrap().clone())],
            )
                .into_response();
        }
        if headers
            .get("if-none-match")
            .is_some_and(|v| v == "\"fixture-v1\"")
        {
            return StatusCode::NOT_MODIFIED.into_response();
        }
        if uri.path() == "/api/tickets/vegetable-prices/export" {
            return (
                [("etag", "\"fixture-v1\"")],
                Json(json!({"text":"fixture export"})),
            )
                .into_response();
        }
        (
            [("etag", "\"fixture-v1\"")],
            Json(m.body.lock().unwrap().clone()),
        )
            .into_response()
    }
    fn runtime(f: impl std::future::Future<Output = ()>) {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(f)
    }
    async fn fixture(directory: Option<PathBuf>) -> (Arc<AggregatorState>, Arc<Mock>) {
        let m = Arc::new(Mock {
            status: AtomicU16::new(200),
            body: StdMutex::new(
                json!({"data":{"items":[{"id":1,"owner_token":"fixture-secret"}],"pagination":{"total":"1"}}}),
            ),
            ..Mock::default()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().fallback(any(handle)).with_state(m.clone());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let mut s = AggregatorState::new(directory).unwrap();
        s.origin = origin.clone();
        s.icon_origin = format!("{origin}/icons/");
        s.client = reqwest::Client::builder()
            .no_proxy()
            .no_gzip()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        // Keep generic TTL fixtures safely inside the current shop window. Dedicated
        // boundary tests set exact reset instants themselves; wall-clock 05:59 must
        // not accidentally turn an ETag/TTL test into a daily-reset test.
        s.clock.store(
            window_start_ms(AggregatorEndpoint::ShopItems, now_ms()) + 3_600_000,
            Ordering::Relaxed,
        );
        (Arc::new(s), m)
    }
    fn request(e: AggregatorEndpoint) -> AggregatorFetchRequest {
        AggregatorFetchRequest {
            endpoint: e,
            ..Default::default()
        }
    }
    fn advance(s: &AggregatorState, ms: i64) {
        s.clock.fetch_add(ms, Ordering::Relaxed);
    }

    #[test]
    fn whitelist_normalization_and_dto() {
        assert!(serde_json::from_value::<AggregatorFetchRequest>(
            json!({"endpoint":"https://evil.test"})
        )
        .is_err());
        assert!(serde_json::from_value::<AggregatorFetchRequest>(
            json!({"endpoint":"shop_items","url":"evil"})
        )
        .is_err());
        assert!(serde_json::from_value::<AggregatorFetchRequest>(json!({})).is_err());
        let r = AggregatorFetchRequest {
            endpoint: AggregatorEndpoint::ShopItems,
            page: Some(2000),
            limit: Some(99),
            search: Some("字".repeat(80)),
            crop: Some("ignored".into()),
            ..Default::default()
        };
        let n = normalize(&r).unwrap();
        assert_eq!(n.page, 1000);
        assert_eq!(n.limit, 50);
        assert_eq!(n.query["search"].chars().count(), 64);
        assert!(!n.query.contains_key("crop"));
        assert_eq!(
            normalize(&request(AggregatorEndpoint::VegetablePreset))
                .unwrap()
                .ttl,
            900_000
        );
        assert_eq!(
            normalize(&request(AggregatorEndpoint::ShopHot))
                .unwrap()
                .ttl,
            600_000
        );
        assert_eq!(
            normalize(&request(AggregatorEndpoint::FeaturedFlowers))
                .unwrap()
                .ttl,
            180_000
        );
        assert_eq!(
            normalize(&request(AggregatorEndpoint::WantedItems))
                .unwrap()
                .ttl,
            180_000
        );
        assert_eq!(
            normalize(&request(AggregatorEndpoint::ShopItems))
                .unwrap()
                .ttl,
            120_000
        );
        assert_eq!(
            normalize(&AggregatorFetchRequest {
                habitat: Some(true),
                ..request(AggregatorEndpoint::ShopItems)
            })
            .unwrap()
            .ttl,
            300_000
        );
        assert_eq!(
            normalize(&request(AggregatorEndpoint::VegetablePrices))
                .unwrap()
                .ttl,
            90_000
        );
    }
    #[test]
    fn sanitization_and_shapes() {
        let body = json!({"data":{"items":[{"owner_token":"x","nested":{"access_token":"x","safe":1}}],"tickets":[1],"pagination":{"total":"12.9"}}});
        let data = normalize_body(AggregatorEndpoint::VegetablePrices, body).unwrap();
        assert_eq!(data["pagination"]["total"], 12);
        assert!(data.get("tickets").is_none());
        assert!(data["items"][0].get("owner_token").is_none());
        assert_eq!(data["items"][0]["nested"], json!({"safe":1}));
        assert_eq!(
            normalize_body(
                AggregatorEndpoint::VegetablePreset,
                json!({"data":["辣椒"],"locked":true})
            )
            .unwrap(),
            json!({"crops":["辣椒"],"locked":true})
        );
    }
    #[test]
    fn exact_utc8_window_boundaries() {
        let e = AggregatorEndpoint::VegetablePrices;
        let time = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().timestamp_millis();
        assert_eq!(
            window_key(e, time("2026-12-08T05:59:59+08:00")),
            "2026-12-07#20"
        );
        assert_eq!(
            window_key(e, time("2026-12-08T06:00:00+08:00")),
            "2026-12-07#20"
        );
        assert_eq!(
            window_key(e, time("2026-12-08T12:00:00+08:00")),
            "2026-12-08#12"
        );
        assert_eq!(
            window_key(e, time("2026-12-08T20:00:00+08:00")),
            "2026-12-08#20"
        );
        assert_eq!(
            window_key(
                AggregatorEndpoint::ShopItems,
                time("2026-12-08T05:59:59+08:00")
            ),
            "2026-12-07"
        );
    }
    #[test]
    fn ttl_cooldown_and_etag_304() {
        runtime(async {
            let (s, m) = fixture(None).await;
            let mut r = request(AggregatorEndpoint::ShopItems);
            let first = s.fetch(r.clone()).await.unwrap();
            assert_eq!(first.source, "network_fresh");
            assert_eq!(first.expires_at - first.fetched_at, 120_000);
            r.force_refresh = Some(true);
            assert_eq!(s.fetch(r.clone()).await.unwrap().source, "memory_cache");
            assert_eq!(m.calls.load(Ordering::Relaxed), 1);
            advance(&s, 8000);
            let renewed = s.fetch(r.clone()).await.unwrap();
            assert_eq!(renewed.source, "network_304");
            assert_eq!(renewed.data, first.data);
            assert_eq!(s.status().await.total_not_modified_hits, 1);
            assert_eq!(
                m.headers.lock().unwrap()[1]["if-none-match"],
                "\"fixture-v1\""
            );
            r.force_refresh = None;
            advance(&s, 120_000);
            assert_eq!(s.fetch(r).await.unwrap().source, "network_304");
            assert_eq!(s.status().await.total_upstream_requests, 3);
        });
    }

    #[test]
    fn cancelled_caller_and_clear_during_flight_are_collected() {
        runtime(async {
            let (s, m) = fixture(None).await;
            m.blocked.store(true, Ordering::Relaxed);
            let host = s.clone();
            let caller =
                tokio::spawn(
                    async move { host.fetch(request(AggregatorEndpoint::ShopItems)).await },
                );
            tokio::time::timeout(Duration::from_secs(2), async {
                while m.calls.load(Ordering::Relaxed) == 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            caller.abort();
            s.clear(None).await.unwrap();
            m.release.notify_one();
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if s.active.load(Ordering::Relaxed) == 0
                        && s.inner.lock().await.flights.is_empty()
                    {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert_eq!(s.status().await.memory_entries, 0);
            m.blocked.store(false, Ordering::Relaxed);
            assert_eq!(
                s.fetch(request(AggregatorEndpoint::ShopItems))
                    .await
                    .unwrap()
                    .source,
                "network_fresh"
            );
            assert_eq!(m.calls.load(Ordering::Relaxed), 2);
        });
    }

    #[test]
    fn selective_clear_preserves_other_endpoint_in_flight() {
        runtime(async {
            let (s, m) = fixture(None).await;
            m.blocked.store(true, Ordering::Relaxed);
            let host = s.clone();
            let caller =
                tokio::spawn(
                    async move { host.fetch(request(AggregatorEndpoint::WantedItems)).await },
                );
            tokio::time::timeout(Duration::from_secs(5), async {
                while m.calls.load(Ordering::Relaxed) == 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            s.clear(Some("shop_items".into())).await.unwrap();
            m.release.notify_one();
            caller.await.unwrap().unwrap();
            assert_eq!(s.status().await.memory_entries, 1);
            assert_eq!(
                s.fetch(request(AggregatorEndpoint::WantedItems))
                    .await
                    .unwrap()
                    .source,
                "memory_cache"
            );
        });
    }
    #[test]
    fn concurrent_single_flight_and_habitat_local_pages() {
        runtime(async {
            let (s, m) = fixture(None).await;
            *m.body.lock().unwrap() = json!({"data":{"items":(1..=75).map(|id|json!({"id":id})).collect::<Vec<_>>(),"pagination":{"total":"75"}}});
            let r = AggregatorFetchRequest {
                habitat: Some(true),
                limit: Some(20),
                ..request(AggregatorEndpoint::ShopItems)
            };
            let handles: Vec<_> = (0..12)
                .map(|_| {
                    let s = s.clone();
                    let r = r.clone();
                    tokio::spawn(async move { s.fetch(r).await.unwrap() })
                })
                .collect();
            for h in handles {
                assert_eq!(h.await.unwrap().data["items"].as_array().unwrap().len(), 20);
            }
            let mut page2 = r;
            page2.page = Some(2);
            page2.limit = Some(25);
            let second = s.fetch(page2).await.unwrap();
            assert_eq!(second.data["items"][0]["id"], 26);
            assert_eq!(second.data["pagination"]["total"], 75);
            assert_eq!(m.calls.load(Ordering::Relaxed), 1);
        });
    }
    #[test]
    fn window_rollover_invalidates_fresh_entry() {
        runtime(async {
            let (s, m) = fixture(None).await;
            let boundary = DateTime::parse_from_rfc3339("2026-12-08T12:00:00+08:00")
                .unwrap()
                .timestamp_millis();
            s.clock.store(boundary - 1000, Ordering::Relaxed);
            let r = request(AggregatorEndpoint::VegetablePrices);
            let old = s.fetch(r.clone()).await.unwrap();
            advance(&s, 1000);
            let new = s.fetch(r).await.unwrap();
            assert_ne!(old.window_key, new.window_key);
            assert_eq!(new.source, "network_fresh");
            assert_eq!(m.calls.load(Ordering::Relaxed), 2);
            assert!(m.headers.lock().unwrap()[1].get("if-none-match").is_none());
        });
    }
    #[test]
    fn retry_after_exponential_backoff_and_stale() {
        runtime(async {
            let (s, m) = fixture(None).await;
            let r = request(AggregatorEndpoint::WantedItems);
            s.fetch(r.clone()).await.unwrap();
            advance(&s, 180_000);
            m.status.store(429, Ordering::Relaxed);
            *m.retry.lock().unwrap() = "45".into();
            let stale = s.fetch(r.clone()).await.unwrap();
            assert!(stale.stale);
            assert_eq!(stale.source, "stale_fallback");
            assert!(stale.degraded_reason.is_some());
            assert_eq!(s.status().await.backoff_until, Some(s.now() + 45_000));
            s.fetch(r.clone()).await.unwrap();
            assert_eq!(m.calls.load(Ordering::Relaxed), 2);
            let err = s
                .fetch(request(AggregatorEndpoint::ShopHot))
                .await
                .unwrap_err();
            assert_eq!(err.status, 429);
            advance(&s, 45_000);
            m.status.store(503, Ordering::Relaxed);
            *m.retry.lock().unwrap() = String::new();
            s.fetch(r.clone()).await.unwrap();
            assert_eq!(s.status().await.backoff_until, Some(s.now() + 30_000));
            advance(&s, 30_000);
            s.fetch(r.clone()).await.unwrap();
            assert_eq!(s.status().await.backoff_until, Some(s.now() + 60_000));
            advance(&s, 60_000);
            s.fetch(r.clone()).await.unwrap();
            assert_eq!(s.status().await.backoff_until, Some(s.now() + 120_000));
            advance(&s, 120_000);
            m.status.store(200, Ordering::Relaxed);
            assert_eq!(s.fetch(r).await.unwrap().source, "network_304");
            assert!(s.status().await.backoff_until.is_none());
            assert_eq!(
                retry_after(
                    "Tue, 08 Dec 2026 04:00:00 GMT",
                    DateTime::parse_from_rfc3339("2026-12-08T03:59:00Z")
                        .unwrap()
                        .timestamp_millis()
                ),
                60_000
            );
        });
    }
    #[test]
    fn disk_restart_lru_and_clear() {
        runtime(async {
            let dir = std::env::temp_dir().join(format!(
                "maapetit-aggregator-test-{}-{}",
                std::process::id(),
                now_ms()
            ));
            let (s, _) = fixture(Some(dir.clone())).await;
            let r = request(AggregatorEndpoint::ShopItems);
            s.fetch(r.clone()).await.unwrap();
            s.persist_now().await;
            let (restarted, _) = fixture(Some(dir.clone())).await;
            assert_eq!(restarted.fetch(r).await.unwrap().source, "disk_cache");
            assert_eq!(restarted.status().await.disk_entries, 1);
            assert!(restarted.clear(Some("evil".into())).await.is_err());
            restarted.clear(None).await.unwrap();
            assert_eq!(restarted.status().await.disk_entries, 0);
            for page in 1..=121 {
                s.fetch(AggregatorFetchRequest {
                    page: Some(page),
                    ..request(AggregatorEndpoint::ShopItems)
                })
                .await
                .unwrap();
            }
            s.persist_now().await;
            assert_eq!(s.status().await.memory_entries, 120);
            // Ephemeral deep pages (page > 2) stay in RAM LRU but are skipped on disk;
            // page 1 was evicted by the 120-entry LRU so only page 2 survives on disk.
            assert_eq!(s.status().await.disk_entries, 1);
            let bytes = std::fs::read_to_string(dir.join("snapshot.json")).unwrap();
            assert!(!bytes.contains("fixture-secret"));
            assert!(!s.inner.lock().await.entries.contains_key(
                &normalize(&request(AggregatorEndpoint::ShopItems))
                    .unwrap()
                    .key
            ));
            std::fs::remove_dir_all(dir).unwrap();
        });
    }

    fn mutation_cases() -> Vec<(AggregatorAction, Value, &'static str, &'static str)> {
        use AggregatorAction::*;
        let identity = json!({"starCode":"ab12cd34","authorName":"fixture","authorUid":"123456789","authorClientToken":"fixture-client"});
        vec![
            (
                CreateShopItemsBatch,
                json!({"starCode":"ab12cd34","authorName":"fixture","authorUid":"123456789","itemNames":["one","two","one"],"authorClientToken":"fixture-client","ignored":"remove"}),
                "POST",
                "/api/shop/shop/items/batch",
            ),
            (
                CloseShopItem,
                json!({"ownerToken":"fixture-owner"}),
                "POST",
                "/api/shop/shop/items/item_1/close",
            ),
            (
                CreateVegetablePrice,
                json!({"type":"vegetable_price","title":"fixture","content":"","authorName":"fixture","starCode":"AB12CD34","gameUid":"123456789","additionalData":{"cropName":"小麦","price":24,"unit":"碎钱"},"authorClientToken":"fixture-client"}),
                "POST",
                "/api/tickets",
            ),
            (
                DeleteVegetablePrice,
                json!({"ownerToken":"fixture-owner"}),
                "DELETE",
                "/api/tickets/item_1",
            ),
            (
                CreateFeaturedFlowers,
                json!({"items":[{"flower":"rose","starCode":"AB12CD34"}]}),
                "POST",
                "/api/featured-flowers",
            ),
            (
                CreateConsignmentItemsBatch,
                json!({"items":[{"starCode":"AB12CD34","authorName":"fixture","authorUid":"123456789","itemName":"one","itemCount":2}],"authorClientToken":"fixture-client"}),
                "POST",
                "/api/shop/consignment/items/batch",
            ),
            (
                DeleteConsignmentItem,
                json!({"ownerToken":"fixture-owner"}),
                "POST",
                "/api/shop/consignment/items/item_1/delete",
            ),
            (
                MarkConsignmentSoldOut,
                json!({"clientToken":"fixture-client"}),
                "POST",
                "/api/shop/consignment/items/item_1/sold-out",
            ),
            (
                CreateWantedItem,
                {
                    let mut d = identity.clone();
                    d["itemName"] = json!("one");
                    d["itemCount"] = json!(2);
                    d["clientToken"] = json!("fixture-client");
                    d
                },
                "POST",
                "/api/shop/wanted/items",
            ),
            (
                CloseWantedItem,
                json!({"ownerToken":"fixture-owner"}),
                "POST",
                "/api/shop/wanted/items/item_1/close",
            ),
            (
                OfferWantedHelp,
                json!({"starCode":"AB12CD34","uid":"123456789","name":"fixture","note":"","clientToken":"fixture-client"}),
                "POST",
                "/api/shop/wanted/items/item_1/offer",
            ),
            (
                WithdrawWantedOffer,
                json!({"clientToken":"fixture-client"}),
                "POST",
                "/api/shop/wanted/items/item_1/offer/withdraw",
            ),
            (
                ClaimWantedOffer,
                json!({"ownerToken":"fixture-owner","offerId":"offer-1"}),
                "POST",
                "/api/shop/wanted/items/item_1/claim",
            ),
            (
                LikeItem,
                json!({"targetType":"shop","id":"item_1","likerToken":"fixture-like"}),
                "POST",
                "/api/shop/items/shop/item_1/like",
            ),
            (
                TrackShopHotKeyword,
                json!({"keyword":"fixture","type":"search"}),
                "POST",
                "/api/shop/shop/items/hot/track",
            ),
        ]
    }
    #[test]
    fn mutation_errors_preserve_categories_without_retrying_or_leaking_details() {
        runtime(async {
            for (status, code, expected_status) in [
                (400, "MUTATION_REJECTED", 400),
                (403, "MUTATION_REJECTED", 403),
                (429, "RATE_LIMITED", 429),
                (500, "UPSTREAM_UNAVAILABLE", 502),
                (503, "UPSTREAM_UNAVAILABLE", 502),
                (200, "MUTATION_REJECTED", 400),
            ] {
                let (s, m) = fixture(None).await;
                m.status.store(status, Ordering::Relaxed);
                *m.body.lock().unwrap() = json!({"success":false,"message":"private-token"});
                let error = s.mutate(AggregatorMutateRequest {
                    action: AggregatorAction::CreateShopItemsBatch,
                    id: None,
                    data: mutation_cases()[0].1.clone(),
                }).await.unwrap_err();
                assert_eq!(error.code, code, "status {status}");
                assert_eq!(error.status, expected_status, "status {status}");
                assert!(!serde_json::to_string(&error).unwrap().contains("private-token"));
                assert_eq!(m.calls.load(Ordering::Relaxed), 1);
            }
        });
    }
    #[test]
    fn all_fifteen_mutations_are_loopback_only_validated_and_invalidate_precisely() {
        runtime(async {
            let (s, m) = fixture(None).await;
            let endpoints = [
                AggregatorEndpoint::ShopItems,
                AggregatorEndpoint::VegetablePrices,
                AggregatorEndpoint::VegetableExport,
                AggregatorEndpoint::FeaturedFlowers,
                AggregatorEndpoint::ConsignmentItems,
                AggregatorEndpoint::WantedItems,
                AggregatorEndpoint::ShopHot,
            ];
            for (action, data, method, path) in mutation_cases() {
                for endpoint in endpoints {
                    s.fetch(request(endpoint)).await.unwrap();
                }
                let mutation_request = AggregatorMutateRequest {
                    action,
                    id: Some("item_1".into()),
                    data,
                };
                let normalized = normalize_mutation(&mutation_request).unwrap();
                *m.body.lock().unwrap() = json!({"success":true,"data":{"id":"new-id","ownerToken":"new-owner-fixture","owner_token":"never-read","nested":{"access_token":"secret","clientToken":"secret"}}});
                let result = s.mutate(mutation_request).await.unwrap();
                let last = m.requests.lock().unwrap().last().unwrap().clone();
                assert_eq!(last.0, method);
                assert_eq!(last.1, path);
                assert!(last.2.get("ignored").is_none());
                if action == AggregatorAction::CreateShopItemsBatch {
                    assert_eq!(last.2["starCode"], "AB12CD34");
                    assert_eq!(last.2["itemNames"], json!(["one", "two"]));
                }
                assert_eq!(
                    result.data.get("ownerToken").is_some(),
                    normalized.allow_owner_token
                );
                assert!(result.data.get("owner_token").is_none());
                assert_eq!(result.data["nested"], json!({}));
                let inner = s.inner.lock().await;
                for endpoint in endpoints {
                    assert_eq!(
                        inner
                            .entries
                            .values()
                            .any(|c| c.response.endpoint == endpoint),
                        !normalized.invalidate.contains(&endpoint),
                        "{action:?}/{endpoint:?}"
                    );
                }
                drop(inner);
                // Subsequent read is immediate despite the previous request's cooldown.
                for endpoint in normalized.invalidate {
                    assert_eq!(
                        s.fetch(request(endpoint)).await.unwrap().source,
                        "network_fresh"
                    );
                }
            }
            for target in ["consignment", "wanted", "vegetable_price"] {
                let r = AggregatorMutateRequest {
                    action: AggregatorAction::LikeItem,
                    id: Some("item_1".into()),
                    data: json!({"targetType":target,"likerToken":"fixture"}),
                };
                let expected = if target == "vegetable_price" {
                    "/api/tickets/item_1/like".to_owned()
                } else {
                    format!("/api/shop/items/{target}/item_1/like")
                };
                s.mutate(r).await.unwrap();
                assert_eq!(m.requests.lock().unwrap().last().unwrap().1, expected);
            }
        });
    }
    #[test]
    fn mutations_reject_path_traversal_and_invalid_fields_before_network() {
        runtime(async {
            let (s, m) = fixture(None).await;
            for id in [
                "../item",
                "a/b",
                "a?x=1",
                "a#x",
                "%2f",
                "..",
                "",
                &"x".repeat(65),
            ] {
                for (action, data, _, _) in mutation_cases() {
                    assert!(s
                        .mutate(AggregatorMutateRequest {
                            action,
                            id: Some(id.into()),
                            data
                        })
                        .await
                        .is_err());
                }
                assert!(s
                    .fetch(AggregatorFetchRequest {
                        endpoint: AggregatorEndpoint::WantedOffers,
                        id: Some(id.into()),
                        owner_token: Some("fixture".into()),
                        ..Default::default()
                    })
                    .await
                    .is_err());
            }
            for (field, value) in [
                ("starCode", json!("12345678")),
                ("authorUid", json!("123")),
                ("authorName", json!("x".repeat(16))),
                ("itemNames", json!([])),
            ] {
                let mut d = mutation_cases()[0].1.clone();
                d[field] = value;
                assert!(s
                    .mutate(AggregatorMutateRequest {
                        action: AggregatorAction::CreateShopItemsBatch,
                        id: None,
                        data: d
                    })
                    .await
                    .is_err());
            }
            for (crop, min, max) in [
                ("小麦", 6.0, 24.0),
                ("辣椒", 6.0, 24.0),
                ("水稻", 6.0, 24.0),
                ("番茄", 12.0, 48.0),
                ("未知", 0.0, 48.0),
            ] {
                for price in [min - 1.0, max + 1.0] {
                    let mut d = mutation_cases()[2].1.clone();
                    d["additionalData"]["cropName"] = json!(crop);
                    d["additionalData"]["price"] = json!(price);
                    assert!(normalize_mutation(&AggregatorMutateRequest {
                        action: AggregatorAction::CreateVegetablePrice,
                        id: None,
                        data: d
                    })
                    .is_err());
                }
            }
            assert_eq!(m.calls.load(Ordering::Relaxed), 0);
        });
    }
    #[test]
    fn wanted_offers_are_uncached_and_never_persist_tokens() {
        runtime(async {
            let dir = std::env::temp_dir().join(format!(
                "aggregator-offers-test-{}-{}",
                std::process::id(),
                now_ms()
            ));
            let (s, m) = fixture(Some(dir.clone())).await;
            *m.body.lock().unwrap() = json!({"data":{"offers":[{"id":"offer","owner_token":"secret","ownerToken":"secret","nested":{"clientToken":"secret"}}]}});
            let r = AggregatorFetchRequest {
                endpoint: AggregatorEndpoint::WantedOffers,
                id: Some("safe-id".into()),
                owner_token: Some("caller-fixture".into()),
                ..Default::default()
            };
            for _ in 0..2 {
                let result = s.fetch(r.clone()).await.unwrap();
                assert_eq!(result.source, "network_fresh");
                assert!(result.etag.is_none());
                assert_eq!(result.cache_key, "wanted_offers:safe-id");
                assert!(!serde_json::to_string(&result).unwrap().contains("secret"));
            }
            assert_eq!(m.calls.load(Ordering::Relaxed), 2);
            assert_eq!(s.status().await.memory_entries, 0);
            assert_eq!(s.status().await.disk_entries, 0);
            assert!(!dir.join("snapshot.json").exists());
            assert_eq!(
                m.requests.lock().unwrap()[0].1,
                "/api/shop/wanted/items/safe-id/offers?ownerToken=caller-fixture"
            );
        });
    }
    fn my_posts_request(tokens: Value) -> AggregatorFetchRequest {
        serde_json::from_value(json!({"endpoint":"my_posts","ownerTokens":tokens})).unwrap()
    }
    #[test]
    fn my_posts_sends_grouped_tokens_once_and_never_caches_them() {
        runtime(async {
            let dir = std::env::temp_dir().join(format!(
                "aggregator-my-posts-test-{}-{}",
                std::process::id(),
                now_ms()
            ));
            let (s, m) = fixture(Some(dir.clone())).await;
            *m.body.lock().unwrap() = json!({"success":true,"data":{"items":[{"id":"post-1","type":"gelian_shop","title":"fixture","ownerToken":"secret","nested":{"owner_token":"secret"}}],"matchedByStarCode":false}});
            let r = my_posts_request(json!({
                "tickets":[" ticket-owner ","ticket-owner",""],
                "shop":["shop-owner"],
                "consignment":["consignment-owner"],
                "featuredFlowers":["flower-owner"]
            }));
            for _ in 0..2 {
                let result = s.fetch(r.clone()).await.unwrap();
                assert_eq!(result.source, "network_fresh");
                assert_eq!(result.cache_key, "my_posts");
                assert!(result.etag.is_none());
                assert_eq!(result.data["items"][0]["id"], "post-1");
                assert!(result.data.get("matchedByStarCode").is_none());
                assert!(!serde_json::to_string(&result).unwrap().contains("secret"));
            }
            assert_eq!(m.calls.load(Ordering::Relaxed), 2);
            let (method, path, body) = m.requests.lock().unwrap()[0].clone();
            assert_eq!((method.as_str(), path.as_str()), ("POST", "/api/my-posts"));
            assert_eq!(
                body,
                json!({"tokens":{"tickets":["ticket-owner"],"shop":["shop-owner"],"wanted":[],"consignment":["consignment-owner"],"featuredFlowers":["flower-owner"]}})
            );
            assert_eq!(s.status().await.memory_entries, 0);
            assert!(!dir.join("snapshot.json").exists());
        });
    }
    #[test]
    fn my_posts_without_tokens_skips_the_network() {
        runtime(async {
            let (s, m) = fixture(None).await;
            for tokens in [json!({}), json!({"shop":["  "],"wanted":[]})] {
                let result = s.fetch(my_posts_request(tokens)).await.unwrap();
                assert_eq!(result.data, json!({"items":[]}));
            }
            let result = s.fetch(request(AggregatorEndpoint::MyPosts)).await.unwrap();
            assert_eq!(result.data, json!({"items":[]}));
            assert_eq!(m.calls.load(Ordering::Relaxed), 0);
        });
    }
    #[test]
    fn my_posts_rejects_bad_tokens_before_network_and_skips_backoff() {
        runtime(async {
            let (s, m) = fixture(None).await;
            assert!(serde_json::from_value::<AggregatorFetchRequest>(
                json!({"endpoint":"my_posts","ownerTokens":{"evil":["x"]}})
            )
            .is_err());
            let too_many: Vec<String> = (0..=MY_POSTS_TOKENS_PER_GROUP).map(|i| format!("owner-{i}")).collect();
            for tokens in [json!({"shop":["x".repeat(513)]}), json!({"wanted":too_many})] {
                let error = s.fetch(my_posts_request(tokens)).await.unwrap_err();
                assert_eq!(error.code, "INVALID_REQUEST");
            }
            assert_eq!(m.calls.load(Ordering::Relaxed), 0);
            m.status.store(500, Ordering::Relaxed);
            let error = s.fetch(my_posts_request(json!({"shop":["owner"]}))).await.unwrap_err();
            assert_eq!(error.code, "UPSTREAM_UNAVAILABLE");
            assert!(s.status().await.backoff_until.is_none());
        });
    }
    #[test]
    fn reset_purges_disk_memory_and_denies_old_stale_under_backoff() {
        runtime(async {
            for boundary in [
                "2026-12-08T12:00:00+08:00",
                "2026-12-08T20:00:00+08:00",
                "2026-12-08T06:00:00+08:00",
            ] {
                let endpoint = if boundary.contains("06:00") {
                    AggregatorEndpoint::ShopItems
                } else {
                    AggregatorEndpoint::VegetablePrices
                };
                let dir = std::env::temp_dir().join(format!(
                    "aggregator-reset-test-{}-{}",
                    std::process::id(),
                    now_ms()
                ));
                let (s, m) = fixture(Some(dir.clone())).await;
                let time = DateTime::parse_from_rfc3339(boundary)
                    .unwrap()
                    .timestamp_millis();
                s.clock.store(time - 1000, Ordering::Relaxed);
                s.fetch(request(endpoint)).await.unwrap();
                {
                    let mut inner = s.inner.lock().await;
                    inner.backoff_until = time + 60_000;
                    inner.backoff_status = 429;
                }
                s.clock.store(time, Ordering::Relaxed);
                assert_eq!(s.status().await.memory_entries, 0);
                assert_eq!(s.status().await.disk_entries, 0);
                assert!(s.fetch(request(endpoint)).await.is_err());
                assert_eq!(m.calls.load(Ordering::Relaxed), 1);
                {
                    s.inner.lock().await.backoff_until = 0;
                }
                m.status.store(503, Ordering::Relaxed);
                assert!(s.fetch(request(endpoint)).await.is_err());
                assert!(m
                    .headers
                    .lock()
                    .unwrap()
                    .last()
                    .unwrap()
                    .get("if-none-match")
                    .is_none());
                std::fs::remove_dir_all(dir).unwrap();
            }
        });
    }
    #[test]
    fn startup_rewrites_old_window_snapshots_but_preserves_rolling_channels() {
        let dir = std::env::temp_dir().join(format!(
            "aggregator-start-test-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let entries: Vec<_> = [
            AggregatorEndpoint::ShopItems,
            AggregatorEndpoint::VegetablePrices,
            AggregatorEndpoint::VegetablePreset,
            AggregatorEndpoint::VegetableExport,
            AggregatorEndpoint::ConsignmentItems,
            AggregatorEndpoint::WantedItems,
            AggregatorEndpoint::FeaturedFlowers,
        ]
        .iter()
        .map(|&endpoint| CacheEntry {
            response: AggregatorFetchResponse {
                endpoint,
                cache_key: normalize(&request(endpoint)).unwrap().key,
                source: "memory_cache".into(),
                stale: false,
                degraded_reason: None,
                fetched_at: 0,
                expires_at: i64::MAX,
                cooldown_until: 0,
                etag: Some("old-etag".into()),
                upstream_status: Some(200),
                window_key: if window_key(endpoint, now_ms()).is_empty() {
                    String::new()
                } else {
                    "old".into()
                },
                data: json!({"items":[]}),
            },
            disk: false,
        })
        .collect();
        std::fs::write(
            dir.join("snapshot.json"),
            serde_json::to_vec(&entries).unwrap(),
        )
        .unwrap();
        let host = AggregatorState::new(Some(dir.clone())).unwrap();
        assert_eq!(host.inner.try_lock().unwrap().entries.len(), 3);
        let stored: Vec<CacheEntry> =
            serde_json::from_slice(&std::fs::read(dir.join("snapshot.json")).unwrap()).unwrap();
        assert_eq!(stored.len(), 3);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn window_timestamp_guard_filters_strictly_earlier_preserving_exact_boundary() {
        let now = DateTime::parse_from_rfc3339("2026-12-08T12:00:00+08:00")
            .unwrap()
            .timestamp_millis();
        let mut data = json!({"items":[{"id":1,"published_at":"2026-12-08T11:59:59+08:00"},{"id":2,"published_at":"2026-12-08T12:00:00+08:00"},{"id":3,"created_at":"2026-12-08 11:59:59"},{"id":4,"created_at":"2026-12-08 12:00:00"},{"id":5,"published_at":"bad","created_at":"2026-12-08T04:00:00Z"},{"id":6,"created_at":"bad"}],"pagination":{"total":6,"limit":30}});
        filter_window_items(AggregatorEndpoint::VegetablePrices, &mut data, now);
        assert_eq!(
            data["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v["id"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            vec![2, 4, 5, 6]
        );
        assert_eq!(data["pagination"]["total"], 4);
        assert_eq!(window_key(AggregatorEndpoint::ConsignmentItems, now), "");
        assert_eq!(window_key(AggregatorEndpoint::WantedItems, now), "");
        assert_eq!(
            normalize(&request(AggregatorEndpoint::VegetableExport))
                .unwrap()
                .ttl,
            30_000
        );
    }
    #[test]
    fn export_shapes_do_not_echo_raw_sensitive_json() {
        assert_eq!(
            export_text(b"plain text").unwrap(),
            json!({"text":"plain text"})
        );
        assert_eq!(
            export_text(br#"{"success":true,"data":{"text":"share"},"owner_token":"secret"}"#)
                .unwrap(),
            json!({"text":"share"})
        );
        assert_eq!(
            export_text(br#"{"data":"share"}"#).unwrap(),
            json!({"text":"share"})
        );
        assert!(export_text(br#"{"owner_token":"secret"}"#).is_err());
        assert!(export_text(br#"{"success":false,"text":"bad"}"#).is_err());
    }
    #[test]
    fn top_level_created_token_is_returned_but_never_in_snapshot() {
        runtime(async {
            let dir = std::env::temp_dir().join(format!(
                "aggregator-owner-test-{}-{}",
                std::process::id(),
                now_ms()
            ));
            let (s, m) = fixture(Some(dir.clone())).await;
            s.fetch(request(AggregatorEndpoint::ShopItems))
                .await
                .unwrap();
            *m.body.lock().unwrap() = json!({"success":true,"ownerToken":"new-caller-owner","owner_token":"never","data":[{"id":"created"}]});
            let (action, data, _, _) = mutation_cases().remove(0);
            let r = s
                .mutate(AggregatorMutateRequest {
                    action,
                    id: None,
                    data,
                })
                .await
                .unwrap();
            assert_eq!(r.owner_token.as_deref(), Some("new-caller-owner"));
            let snapshot = std::fs::read_to_string(dir.join("snapshot.json")).unwrap();
            assert!(!snapshot.contains("new-caller-owner"));
            assert!(!snapshot.contains("never"));
            assert_eq!(s.status().await.memory_entries, 0);
            std::fs::remove_dir_all(dir).unwrap();
        });
    }
    #[test]
    fn in_flight_previous_window_is_never_returned_or_cached() {
        runtime(async {
            let (s, m) = fixture(None).await;
            let boundary = DateTime::parse_from_rfc3339("2026-12-08T20:00:00+08:00")
                .unwrap()
                .timestamp_millis();
            s.clock.store(boundary - 1, Ordering::Relaxed);
            m.blocked.store(true, Ordering::Relaxed);
            let host = s.clone();
            let call = tokio::spawn(async move {
                host.fetch(request(AggregatorEndpoint::VegetablePrices))
                    .await
            });
            tokio::time::timeout(Duration::from_secs(5), async {
                while m.calls.load(Ordering::Relaxed) == 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            s.clock.store(boundary, Ordering::Relaxed);
            assert_eq!(s.status().await.memory_entries, 0);
            m.release.notify_one();
            assert_eq!(call.await.unwrap().unwrap_err().code, "WINDOW_RESET");
            assert_eq!(s.status().await.memory_entries, 0);
        });
    }
    #[test]
    fn io_bounds_zero_status_read_zero_304_write_coalesced_mutate_and_snapshot_cap() {
        runtime(async {
            let dir = std::env::temp_dir().join(format!(
                "aggregator-io-test-{}-{}",
                std::process::id(),
                now_ms()
            ));
            let (s, m) = fixture(Some(dir.clone())).await;
            let r = request(AggregatorEndpoint::ShopItems);
            s.fetch(r.clone()).await.unwrap();
            s.persist_now().await;
            let writes_after_initial = s.inner.lock().await.disk_writes;
            assert_eq!(writes_after_initial, 1);
            // Delete snapshot on disk and verify status() reads memory only (0 disk IO).
            std::fs::remove_file(dir.join("snapshot.json")).unwrap();
            assert_eq!(s.status().await.disk_entries, 1);
            // 304 Not Modified must not mark dirty or trigger disk writes.
            advance(&s, 120_000);
            assert_eq!(s.fetch(r).await.unwrap().source, "network_304");
            s.persist_now().await;
            assert_eq!(s.inner.lock().await.disk_writes, writes_after_initial);
            assert!(!dir.join("snapshot.json").exists());
            // Search queries stay in memory but are never persisted to disk.
            s.fetch(AggregatorFetchRequest {
                search: Some("电话亭".into()),
                ..request(AggregatorEndpoint::ShopItems)
            })
            .await
            .unwrap();
            s.persist_now().await;
            assert_eq!(s.status().await.disk_entries, 1);
            // Multi-endpoint mutation invalidates both endpoints in ONE coalesced disk write.
            let before_mutate = s.inner.lock().await.disk_writes;
            *m.body.lock().unwrap() = json!({"success":true,"data":{"id":"veg-1"}});
            let (_, veg_data, _, _) = mutation_cases().remove(2);
            s.mutate(AggregatorMutateRequest {
                action: AggregatorAction::CreateVegetablePrice,
                id: None,
                data: veg_data,
            })
            .await
            .unwrap();
            assert_eq!(s.inner.lock().await.disk_writes, before_mutate + 1);
            let _ = std::fs::remove_dir_all(dir);
        });
    }
    #[test]
    fn gzip_bounded_decode_and_bomb_rejection() {
        use flate2::{write::GzEncoder, Compression};
        use std::io::Write;
        let payload = br#"{"ok":true,"msg":"hello gzip"}"#;
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(payload).unwrap();
        let compressed = enc.finish().unwrap();
        assert_eq!(decode_gzip(&compressed, 1024).unwrap(), payload);
        // Reject gzip payloads expanding past the byte cap (anti-zip-bomb).
        let mut big = GzEncoder::new(Vec::new(), Compression::best());
        big.write_all(&vec![b'A'; 4096]).unwrap();
        let bomb = big.finish().unwrap();
        assert!(decode_gzip(&bomb, 512).is_err());
    }
    #[test]
    fn habitat_local_search_reuses_cached_dataset_without_network() {
        runtime(async {
            let (s, m) = fixture(None).await;
            *m.body.lock().unwrap() = json!({"data":{"items":[
                {"id":1,"item_name":"红色电话亭","author_name":"甲","catalog_category":"家具"},
                {"id":2,"item_name":"塔法花树种子","author_name":"乙","catalog_category":"种子"},
                {"id":3,"item_name":"蓝色电话亭","author_name":"丙","catalog_category":"家具"}
            ],"pagination":{"total":"3"}}});
            let base = AggregatorFetchRequest {
                habitat: Some(true),
                ..request(AggregatorEndpoint::ShopItems)
            };
            assert_eq!(s.fetch(base.clone()).await.unwrap().data["items"].as_array().unwrap().len(), 3);
            let searched = s
                .fetch(AggregatorFetchRequest {
                    search: Some("电话亭".into()),
                    ..base
                })
                .await
                .unwrap();
            assert_eq!(searched.source, "memory_cache");
            assert_eq!(searched.data["items"].as_array().unwrap().len(), 2);
            assert_eq!(searched.data["pagination"]["total"], 2);
            assert_eq!(m.calls.load(Ordering::Relaxed), 1);
        });
    }
    #[test]
    fn local_icon_cache_single_flight_disk_hit_and_traversal_rejection() {
        runtime(async {
            let dir = std::env::temp_dir().join(format!(
                "aggregator-icon-test-{}-{}",
                std::process::id(),
                now_ms()
            ));
            let png = b"\x89PNG\r\n\x1a\nfake-png-payload".to_vec();
            let calls = Arc::new(AtomicUsize::new(0));
            let fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let c2 = calls.clone();
            let f2 = fail.clone();
            let p2 = png.clone();
            let app = Router::new().fallback(any(move || {
                let c = c2.clone();
                let f = f2.clone();
                let p = p2.clone();
                async move {
                    c.fetch_add(1, Ordering::Relaxed);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    if f.load(Ordering::Relaxed) {
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                    ([(axum::http::header::CONTENT_TYPE, "image/png")], p).into_response()
                }
            }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
            let mut state = AggregatorState::new(Some(dir.clone())).unwrap();
            state.icon_origin = format!("http://{addr}/");
            state.client = reqwest::Client::builder().no_proxy().no_gzip().build().unwrap();
            let state = Arc::new(state);
            // Reject invalid / traversal / unknown icon names before any IO.
            for bad in ["", "../辣椒", "a/b", "CON", "不存在的物品名"] {
                assert!(state.get_icon(bad).await.is_err());
            }
            assert_eq!(calls.load(Ordering::Relaxed), 0);
            // 6 concurrent callers single-flight into 1 download and persist locally by name.
            let handles: Vec<_> = (0..6).map(|_| {
                let st = state.clone();
                tokio::spawn(async move { st.get_icon("塔法花树种子").await.unwrap() })
            }).collect();
            for h in handles {
                let icon = h.await.unwrap();
                assert_eq!(icon.mime_type, "image/png");
                assert_eq!(icon.bytes, png);
            }
            assert_eq!(calls.load(Ordering::Relaxed), 1);
            assert!(dir.join("icons").join("塔法花树种子.png").is_file());
            // Even when upstream icon server fails with 500, subsequent call hits local disk!
            fail.store(true, Ordering::Relaxed);
            let local_hit = state.get_icon("塔法花树种子").await.unwrap();
            assert_eq!(local_hit.bytes, png);
            assert_eq!(calls.load(Ordering::Relaxed), 1);
            let _ = std::fs::remove_dir_all(dir);
        });
    }

    #[test]
    fn shop_item_catalog_requires_keyword_and_stays_memory_only() {
        let empty = request(AggregatorEndpoint::ShopItemCatalog);
        assert!(normalize(&empty).is_err());

        let mut req = request(AggregatorEndpoint::ShopItemCatalog);
        req.search = Some("  贝雷帽  ".into());
        req.limit = Some(99);
        let normalized = normalize(&req).expect("catalog search should normalize");
        assert_eq!(normalized.endpoint.path(), "/api/shop/item-catalog/search");
        assert_eq!(normalized.query.get("q").map(String::as_str), Some("贝雷帽"));
        assert_eq!(normalized.query.get("limit").map(String::as_str), Some("20"));
        assert!(!normalized.query.contains_key("page"));
        assert_eq!(normalized.ttl, 300_000);

        let entry = CacheEntry {
            response: AggregatorFetchResponse {
                endpoint: AggregatorEndpoint::ShopItemCatalog,
                cache_key: normalized.key,
                source: "network_fresh".into(),
                stale: false,
                degraded_reason: None,
                fetched_at: 1,
                expires_at: 300_001,
                cooldown_until: 8_001,
                etag: None,
                upstream_status: Some(200),
                window_key: String::new(),
                data: json!({"items": [{"id": "1", "itemName": "棕色贝雷帽"}]}),
            },
            disk: false,
        };
        assert!(!persistable(&entry));
    }
}
