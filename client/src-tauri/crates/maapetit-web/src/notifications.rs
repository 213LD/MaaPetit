//! Browser adapters for explicit notification tests and new QQ bindings.
use super::*;
use maapetit_notification as notify;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Test {
    config: notify::NotificationConfig,
    locale: Option<String>,
}

/// Test only a newly supplied complete channel, never substitute stored secrets.
pub(super) async fn test(State(state): State<WebState>, Json(request): Json<Test>) -> impl IntoResponse {
    if request.config.kind == "clawbotLive" {
        return StatusCode::FORBIDDEN.into_response();
    }
    Json(maapetit_app::test_notification(&state.app_config, request.config, request.locale).await).into_response()
}

pub(super) async fn history(State(state): State<WebState>) -> impl IntoResponse {
    Json(maapetit_app::notification_delivery_history(&state.app_config))
}

/// Begin a new scan-to-bind session.
pub(super) async fn start() -> impl IntoResponse {
    notify::qq_bind_start()
        .await
        .map(Json)
        .map_err(|_| StatusCode::BAD_GATEWAY)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Binding {
    session_id: String,
}

/// Poll the new binding using the short-lived identifier issued by the provider.
pub(super) async fn poll(Json(binding): Json<Binding>) -> impl IntoResponse {
    notify::qq_bind_poll(binding.session_id)
        .await
        .map(Json)
        .map_err(|_| StatusCode::BAD_GATEWAY)
}
