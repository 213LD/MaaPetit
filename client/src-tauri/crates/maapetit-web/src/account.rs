//! Account HTTP endpoints.
use super::*;

pub(super) async fn get_account_state() -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    maapetit_account::get_account_state()
        .await
        .map(Json)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

#[derive(serde::Deserialize)]
pub(super) struct RedeemCodesQuery {
    #[serde(rename = "accountKey")]
    account_key: Option<String>,
    #[serde(rename = "forceRefresh")]
    force_refresh: Option<bool>,
}

#[derive(serde::Deserialize)]
pub(super) struct RedeemCodeStatusPayload {
    #[serde(rename = "accountKey")]
    account_key: Option<String>,
    code: String,
    redeemed: bool,
}

pub(super) async fn get_redeem_codes_state(
    Query(query): Query<RedeemCodesQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    maapetit_account::get_redeem_codes_state(
        &maapetit_platform::build_user_agent(),
        query.account_key,
        query.force_refresh,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

pub(super) async fn set_redeem_code_status(
    State(state): State<WebState>,
    Json(payload): Json<RedeemCodeStatusPayload>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    maapetit_account::set_redeem_code_status(
        || {
            state
                .events
                .emit(maapetit_maa::CoreEvent::RedeemCodesChanged);
        },
        payload.account_key,
        payload.code,
        payload.redeemed,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

#[derive(serde::Deserialize)]
pub(super) struct FishingStatsQuery {
    #[serde(rename = "accountKey")]
    account_key: Option<String>,
}

pub(super) async fn get_fishing_stats(
    Query(query): Query<FishingStatsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    maapetit_account::get_fishing_stats(query.account_key)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

#[derive(serde::Deserialize)]
pub(super) struct FlickReset {
    mode: String,
    confirmed: bool,
}

pub(super) async fn reset_flick_calibration(
    State(state): State<WebState>,
    Json(request): Json<FlickReset>,
) -> Result<Json<usize>, (StatusCode, String)> {
    maapetit_maa::reset_flick_calibration(&state.maa_state, &request.mode, request.confirmed)
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

pub(super) async fn reset_cast_aim_calibration(
    State(state): State<WebState>,
    Json(request): Json<FlickReset>,
) -> Result<Json<usize>, (StatusCode, String)> {
    maapetit_maa::reset_cast_aim_calibration(&state.maa_state, &request.mode, request.confirmed)
        .map(Json)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))
}

pub(super) async fn clear_fishing_stats(
    State(state): State<WebState>,
    Query(query): Query<FishingStatsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    maapetit_account::clear_fishing_stats(
        || {
            state
                .events
                .emit(maapetit_maa::CoreEvent::FishingStatsChanged);
        },
        query.account_key,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

#[derive(serde::Deserialize)]
pub(super) struct HarvestStatsQuery {
    #[serde(rename = "accountKey")]
    account_key: Option<String>,
    kind: Option<String>,
}

pub(super) async fn get_harvest_stats(
    Query(query): Query<HarvestStatsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    maapetit_account::get_harvest_stats(query.account_key)
        .await
        .map(Json)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

#[derive(serde::Deserialize)]
pub(super) struct AlbumSyncQuery {
    session: String,
}

pub(super) async fn read_album_sync(
    Query(query): Query<AlbumSyncQuery>,
) -> Result<Json<Option<serde_json::Value>>, (StatusCode, String)> {
    maapetit_account::read_album_sync(query.session)
        .await
        .map(Json)
        .map_err(|e| {
            let status = match e {
                maapetit_account::AlbumSyncError::InvalidSession => StatusCode::BAD_REQUEST,
                maapetit_account::AlbumSyncError::Io(_)
                | maapetit_account::AlbumSyncError::InvalidData(_) => {
                    StatusCode::INTERNAL_SERVER_ERROR
                }
            };
            (status, e.to_string())
        })
}

pub(super) async fn clear_harvest_stats(
    State(state): State<WebState>,
    Query(query): Query<HarvestStatsQuery>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    maapetit_account::clear_harvest_stats(
        || {
            state
                .events
                .emit(maapetit_maa::CoreEvent::HarvestStatsChanged);
        },
        query.account_key,
        query.kind,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))
}

#[derive(serde::Deserialize)]
pub(super) struct DeleteStatsAccountPayload {
    #[serde(rename = "accountKey")]
    account_key: String,
}

pub(super) async fn delete_stats_account(
    State(state): State<WebState>,
    Json(payload): Json<DeleteStatsAccountPayload>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    maapetit_account::delete_stats_account(
        || {
            state
                .events
                .emit(maapetit_maa::CoreEvent::FishingStatsChanged);
            state
                .events
                .emit(maapetit_maa::CoreEvent::HarvestStatsChanged);
        },
        payload.account_key,
    )
    .await
    .map(Json)
    .map_err(|e| (StatusCode::BAD_REQUEST, e))
}
