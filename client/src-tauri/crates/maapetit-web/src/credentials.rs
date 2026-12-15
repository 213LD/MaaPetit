//! Write-only OS credentials. Never serialize the supplied value or store errors.
use super::*;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Set {
    kind: String,
    value: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Remove {
    kind: String,
}

/// Platform vaults can block, so run outside the HTTP executor.
async fn vault<T: serde::Serialize + Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> impl IntoResponse {
    match tokio::task::spawn_blocking(operation).await {
        Ok(Ok(status)) => Json(status).into_response(),
        _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

/// Return metadata only.
pub(super) async fn status(State(state): State<WebState>) -> impl IntoResponse {
    vault(move || maapetit_config::credential_status(&state.app_config)).await
}

/// Replace a named credential in the host vault.
pub(super) async fn set(
    State(state): State<WebState>,
    Json(change): Json<Set>,
) -> impl IntoResponse {
    vault(move || {
        maapetit_config::set_credential(
            |revision| emit_config_changed(&state.events, revision, None),
            &state.app_config,
            change.kind,
            change.value,
        )
    })
    .await
}

/// Delete a named credential and its saved suffix.
pub(super) async fn remove(
    State(state): State<WebState>,
    Json(change): Json<Remove>,
) -> impl IntoResponse {
    vault(move || {
        maapetit_config::delete_credential(
            |revision| emit_config_changed(&state.events, revision, None),
            &state.app_config,
            change.kind,
        )
    })
    .await
}
