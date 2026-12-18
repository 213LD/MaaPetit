//! Desktop IPC adapters. Keep argument names stable for Tauri camelCase decoding.

use log::{debug, info};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{Manager, State};

use maapetit_aggregator::{
    AggregatorCacheStatus, AggregatorError, AggregatorFetchRequest, AggregatorFetchResponse,
    AggregatorMutateRequest, AggregatorMutateResponse, AggregatorState,
};
use maapetit_config::{AppConfigState, ConfigRecoveryNotice, CredentialStatus};
use maapetit_core::{
    self as runtime, feedback, CacheCleanupResult, CleanupStats, ExportClientContext, StorageUsageReport,
};
use maapetit_maa::{
    emit_callback_event, emit_state_changed, AdbDevice, AgentConfig, AllInstanceStates,
    ConnectionStatus, ControllerConfig, EventBus, GamescopeInstance, InstanceState, LogEntryDto,
    MaaState, TaskConfig, TaskStatus, VersionCheckResult, Win32Window,
};
use maapetit_notification::{
    ChannelDeliveryResult, NotificationChannelResult, NotificationConfig, QqBindPollResult,
    QqBindStartResult,
};
use maapetit_telemetry::{ControllerInfo, TelemetryInitConfig};
use maapetit_update::{ChangesJson, DownloadResult, GitHubFetchError, GitHubRelease};

// ============================================================================
// Aggregator
// ============================================================================

#[tauri::command]
pub async fn aggregator_fetch(
    state: State<'_, Arc<AggregatorState>>,
    request: AggregatorFetchRequest,
) -> Result<AggregatorFetchResponse, String> {
    state
        .fetch(request)
        .await
        .map_err(|error| serde_json::json!({"error": error}).to_string())
}

#[tauri::command]
pub async fn aggregator_mutate(
    state: State<'_, Arc<AggregatorState>>,
    request: AggregatorMutateRequest,
) -> Result<AggregatorMutateResponse, AggregatorError> {
    state.mutate(request).await
}

/// JSON representation of an icon for the desktop IPC transport.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatorIconResponse {
    /// Media type reported by the icon provider.
    mime_type: &'static str,
    /// Raw bytes encoded for the WebView.
    data_base64: Box<str>,
}

#[tauri::command]
pub async fn aggregator_get_icon(
    state: State<'_, Arc<AggregatorState>>,
    name: String,
) -> Result<AggregatorIconResponse, String> {
    use base64::Engine;
    let icon = state.get_icon(&name).await.map_err(|error| error.message)?;
    Ok(AggregatorIconResponse {
        mime_type: icon.mime_type,
        data_base64: base64::engine::general_purpose::STANDARD
            .encode(&icon.bytes)
            .into_boxed_str(),
    })
}

#[tauri::command]
pub async fn aggregator_cache_status(
    state: State<'_, Arc<AggregatorState>>,
) -> Result<AggregatorCacheStatus, String> {
    Ok(state.status().await)
}

#[tauri::command]
pub async fn aggregator_clear_cache(
    state: State<'_, Arc<AggregatorState>>,
    endpoint: Option<String>,
) -> Result<AggregatorCacheStatus, String> {
    state.clear(endpoint).await.map_err(|error| error.message)
}

// ============================================================================
// Account state / Redeem codes / Fishing stats / User routes
// ============================================================================

#[tauri::command]
pub async fn get_account_state() -> Result<Value, String> {
    maapetit_account::get_account_state().await
}

#[tauri::command]
pub async fn read_album_sync(session: String) -> Result<Option<Value>, String> {
    maapetit_account::read_album_sync(session)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_redeem_codes_state(
    account_key: Option<String>,
    force_refresh: Option<bool>,
) -> Result<Value, String> {
    maapetit_account::get_redeem_codes_state(
        &maapetit_platform::build_user_agent(),
        account_key,
        force_refresh,
    )
    .await
}

#[tauri::command]
pub async fn set_redeem_code_status(
    events: State<'_, Arc<EventBus>>,
    account_key: Option<String>,
    code: String,
    redeemed: bool,
) -> Result<Value, String> {
    maapetit_account::set_redeem_code_status(
        || {
            events.emit(maapetit_maa::CoreEvent::RedeemCodesChanged);
        },
        account_key,
        code,
        redeemed,
    )
    .await
}

#[tauri::command]
pub async fn get_fishing_stats(account_key: Option<String>) -> Result<Value, String> {
    maapetit_account::get_fishing_stats(account_key).await
}

#[tauri::command]
pub async fn get_fishing_stats_readonly(account_key: String) -> Result<Value, String> {
    maapetit_account::get_fishing_stats_readonly(account_key).await
}

#[tauri::command]
pub fn reset_flick_calibration(
    state: State<'_, Arc<MaaState>>,
    mode: String,
    confirmed: bool,
) -> Result<usize, String> {
    maapetit_maa::reset_flick_calibration(&state, &mode, confirmed)
}

#[tauri::command]
pub fn reset_cast_aim_calibration(
    state: State<'_, Arc<MaaState>>,
    mode: String,
    confirmed: bool,
) -> Result<usize, String> {
    maapetit_maa::reset_cast_aim_calibration(&state, &mode, confirmed)
}

#[tauri::command]
pub async fn clear_fishing_stats(
    events: State<'_, Arc<EventBus>>,
    account_key: Option<String>,
) -> Result<Value, String> {
    maapetit_account::clear_fishing_stats(
        || {
            events.emit(maapetit_maa::CoreEvent::FishingStatsChanged);
        },
        account_key,
    )
    .await
}

#[tauri::command]
pub async fn get_harvest_stats(account_key: Option<String>) -> Result<Value, String> {
    maapetit_account::get_harvest_stats(account_key).await
}

#[tauri::command]
pub async fn clear_harvest_stats(
    events: State<'_, Arc<EventBus>>,
    account_key: Option<String>,
    kind: Option<String>,
) -> Result<Value, String> {
    maapetit_account::clear_harvest_stats(
        || {
            events.emit(maapetit_maa::CoreEvent::HarvestStatsChanged);
        },
        account_key,
        kind,
    )
    .await
}

#[tauri::command]
pub async fn delete_stats_account(
    events: State<'_, Arc<EventBus>>,
    account_key: String,
) -> Result<Value, String> {
    maapetit_account::delete_stats_account(
        || {
            events.emit(maapetit_maa::CoreEvent::FishingStatsChanged);
            events.emit(maapetit_maa::CoreEvent::HarvestStatsChanged);
        },
        account_key,
    )
    .await
}

#[tauri::command]
pub fn list_routes() -> Result<Value, String> {
    maapetit_routes::list_routes()
}

#[tauri::command]
pub fn save_user_route(id: String, route: Value) -> Result<String, String> {
    maapetit_routes::save_user_route(&id, &route)
}

#[tauri::command]
pub fn delete_user_route(id: String) -> Result<(), String> {
    maapetit_routes::delete_user_route(&id)
}

// ============================================================================
// Maa Core
// ============================================================================

#[tauri::command]
pub fn set_hdr_capture_settings(mode: String, brightness: u16) -> Result<(), String> {
    maapetit_maa::set_hdr_capture_settings(&mode, brightness)
}

#[tauri::command]
pub fn maa_init(
    state: State<'_, Arc<MaaState>>,
    lib_dir: Option<String>,
) -> Result<String, String> {
    maapetit_maa::init(&state, lib_dir)
}

#[tauri::command]
pub fn maa_set_resource_dir(
    state: State<'_, Arc<MaaState>>,
    resource_dir: String,
) -> Result<(), String> {
    maapetit_maa::set_resource_dir(&state, &resource_dir)
}

#[tauri::command]
pub fn maa_get_version(state: State<'_, Arc<MaaState>>) -> Result<String, String> {
    maapetit_maa::get_version(&state)
}

#[tauri::command]
pub fn maa_check_version(state: State<'_, Arc<MaaState>>) -> Result<VersionCheckResult, String> {
    maapetit_maa::check_version(&state)
}

#[tauri::command]
pub fn maa_get_macos_permissions(
    state: State<'_, Arc<MaaState>>,
) -> Result<maapetit_maa::MacOSPermissions, String> {
    maapetit_maa::get_macos_permissions(&state)
}

#[tauri::command]
pub async fn maa_request_macos_permissions(
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    settings: Option<maapetit_maa::MacOSPermissionSettings>,
) -> Result<maapetit_maa::MacOSPermissions, String> {
    #[cfg(target_os = "macos")]
    {
        let state = state.inner().clone();
        maapetit_maa::get_macos_permissions(&state)?;
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let _ = sender.send(maapetit_maa::request_macos_permissions_sync(&state, settings));
        })
        .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || receiver.recv().map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())??
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, state, settings);
        Err("MACOS_UNSUPPORTED_PLATFORM".to_string())
    }
}

#[tauri::command]
pub async fn maa_find_adb_devices(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<AdbDevice>, String> {
    info!("maa_find_adb_devices called");
    maapetit_maa::find_adb_devices(state.inner().clone()).await
}

#[tauri::command]
pub async fn maa_find_win32_windows(
    state: State<'_, Arc<MaaState>>,
    class_regex: Option<String>,
    window_regex: Option<String>,
) -> Result<Vec<Win32Window>, String> {
    info!(
        "maa_find_win32_windows called, class_regex: {:?}, window_regex: {:?}",
        class_regex, window_regex
    );
    maapetit_maa::find_win32_windows(state.inner().clone(), class_regex, window_regex).await
}

#[tauri::command]
pub async fn maa_diagnose_win32_windows(
    state: State<'_, Arc<MaaState>>,
    class_regex: Option<String>,
    window_regex: Option<String>,
) -> Result<&'static str, String> {
    maapetit_maa::diagnose_win32_windows(state.inner().clone(), class_regex, window_regex).await
}

#[tauri::command]
pub async fn maa_find_wlroots_sockets(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<String>, String> {
    info!("maa_find_wlroots_sockets called");
    maapetit_maa::find_wlroots_sockets(state.inner().clone()).await
}

#[tauri::command]
pub async fn maa_find_gamescope_instances(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<GamescopeInstance>, String> {
    info!("maa_find_gamescope_instances called");
    maapetit_maa::find_gamescope_instances(state.inner().clone()).await
}

#[tauri::command]
pub fn maa_create_instance(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    maapetit_maa::create_instance(&state, &instance_id)
}

#[tauri::command]
pub fn maa_destroy_instance(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    info!("maa_destroy_instance called, instance_id: {}", instance_id);
    maapetit_maa::destroy_instance(&state, &instance_id)?;
    // 让 WebUI 等其他客户端同步连接状态
    emit_state_changed(&events, &instance_id, "destroyed");
    Ok(())
}

/// 只断开游戏窗口，保留实例、资源、日志和任务结果
#[tauri::command]
pub fn maa_release_controller(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<maapetit_maa::ReleaseControllerOutcome, String> {
    debug!(
        "maa_release_controller called, instance_id: {}",
        instance_id
    );
    let outcome = maapetit_maa::release_controller(&state, &instance_id)?;
    if outcome == maapetit_maa::ReleaseControllerOutcome::Released {
        emit_state_changed(&events, &instance_id, "disconnected");
    }
    Ok(outcome)
}

/// 登记占用，返回占用 ID（开始任务的流程结束时用它释放）
#[tauri::command]
pub fn maa_acquire_window_hold(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<u64, String> {
    maapetit_maa::acquire_window_hold(&state, &instance_id)
}

/// 释放占用
#[tauri::command]
pub fn maa_release_window_hold(
    state: State<'_, Arc<MaaState>>,
    hold_id: u64,
) -> Result<(), String> {
    maapetit_maa::release_window_hold(&state, hold_id)
}

#[tauri::command]
pub async fn maa_connect_controller(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    config: ControllerConfig,
    run_id: Option<String>,
) -> Result<i64, String> {
    info!(
        "maa_connect_controller called, instance_id: {}",
        instance_id
    );

    let events_for_cb = events.inner().clone();
    let result = maapetit_maa::connect_controller(
        state.inner().clone(),
        instance_id.clone(),
        run_id.as_deref(),
        config,
        Arc::new(move |msg, detail| emit_callback_event(&events_for_cb, msg, detail)),
    )
    .await;
    if result.is_ok() {
        emit_state_changed(&events, &instance_id, "connected");
    }
    result
}

#[tauri::command]
pub fn maa_get_connection_status(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<ConnectionStatus, String> {
    maapetit_maa::get_connection_status(&state, &instance_id)
}

#[tauri::command]
pub fn maa_load_resource(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    paths: Vec<String>,
    run_id: Option<String>,
) -> Result<Vec<i64>, String> {
    let events_for_cb = events.inner().clone();
    let res_ids = maapetit_maa::load_resource(
        &state,
        &instance_id,
        &paths,
        run_id.as_deref(),
        Arc::new(move |msg, detail| emit_callback_event(&events_for_cb, msg, detail)),
        Some(events.inner()),
    )?;

    emit_state_changed(&events, &instance_id, "resource-loading");

    Ok(res_ids)
}

#[tauri::command]
pub fn maa_is_resource_loaded(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<bool, String> {
    maapetit_maa::is_resource_loaded(&state, &instance_id)
}

#[tauri::command]
pub fn maa_get_resource_hash(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<Option<String>, String> {
    maapetit_maa::get_resource_hash(&state, &instance_id)
}

#[tauri::command]
pub fn maa_destroy_resource(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    run_id: Option<String>,
) -> Result<(), String> {
    maapetit_maa::destroy_resource(&state, &instance_id, run_id.as_deref())
}

#[tauri::command]
pub fn maa_run_task(
    project: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    task: maapetit_maa::TaskConfig,
    run_id: String,
) -> Result<i64, String> {
    let maapetit_maa::TaskConfig {
        entry,
        pipeline_override,
        selected_task_id,
        ..
    } = task;
    maapetit_config::reject_sealed_payload(&pipeline_override)?;
    maapetit_app::check_entry(&project, &entry, false)?;
    project.check_task_secrets(&instance_id, &[selected_task_id.as_deref()])?;
    let result = maapetit_maa::run_task(
        state.inner(),
        &instance_id,
        &run_id,
        &entry,
        &pipeline_override,
        selected_task_id.as_deref(),
    );
    if result.is_ok() {
        emit_state_changed(&events, &instance_id, "task-started");
    }
    result
}

#[tauri::command]
pub fn maa_get_task_status(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    task_id: i64,
) -> Result<TaskStatus, String> {
    maapetit_maa::get_task_status(&state, &instance_id, task_id)
}

#[tauri::command]
pub fn maa_stop_task(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    run_id: String,
    reason: Option<maapetit_maa::StopReason>,
) -> Result<maapetit_maa::StopOutcome, String> {
    let result = maapetit_maa::request_stop(&state, &instance_id, &run_id, reason.unwrap_or_default())?;
    if result == maapetit_maa::StopOutcome::Requested {
        emit_state_changed(&events, &instance_id, "stopping");
    }
    Ok(result)
}

#[tauri::command]
pub async fn maa_begin_manual(
    project: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<String, String> {
    maapetit_app::begin_manual(&project, events.inner().clone(), &state, instance_id).await
}

#[tauri::command]
pub async fn maa_prepare_saved(
    project: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    run_id: String,
    revision: u64,
    selected: Vec<String>,
) -> Result<(), String> {
    maapetit_app::prepare::saved(
        &project, &state, &events, &instance_id, &run_id, revision, &selected,
    ).await
}

#[tauri::command]
pub fn maa_override_pipeline(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    task_id: i64,
    pipeline_override: String,
) -> Result<bool, String> {
    maapetit_maa::override_pipeline(&state, &instance_id, task_id, &pipeline_override)
}

#[tauri::command]
pub fn maa_is_running(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<bool, String> {
    maapetit_maa::get_instance_state(&state, &instance_id).map(|snapshot| snapshot.is_running)
}

#[tauri::command]
pub fn maa_post_click(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    x: i32,
    y: i32,
) -> Result<i64, String> {
    maapetit_maa::post_click(&state, &instance_id, x, y)
}

#[tauri::command]
pub fn maa_post_screencap(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<i64, String> {
    maapetit_maa::post_screencap(&state, &instance_id)
}

#[tauri::command]
pub fn maa_get_cached_image(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<String, String> {
    maapetit_maa::get_cached_image(&state, &instance_id)
}

#[tauri::command]
pub async fn maa_screenshot_subscribe(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    subscriber_id: String,
    interval_ms: u64,
) -> Result<(), String> {
    maapetit_maa::screenshot_subscribe(
        state.inner().clone(),
        instance_id,
        subscriber_id,
        interval_ms,
    )
}

#[tauri::command]
pub async fn maa_screenshot_unsubscribe(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    subscriber_id: String,
) -> Result<(), String> {
    maapetit_maa::screenshot_unsubscribe(&state, &instance_id, &subscriber_id)
}

// ============================================================================
// Maa Agent
// ============================================================================

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn maa_start_tasks(
    project: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    run_id: Option<String>,
    tasks: Vec<TaskConfig>,
    agent_configs: Option<Vec<AgentConfig>>,
    cwd: String,
    tcp_compat_mode: bool,
    pi_envs: Option<HashMap<String, String>>,
    reset_state: Option<bool>,
    controller_info: Option<ControllerInfo>,
    saved_revision: Option<u64>,
) -> Result<Vec<i64>, String> {
    let plan = maapetit_app::RunPlan::interactive(
        &state,
        &project,
        maapetit_maa::TaskStart {
            instance_id,
            tasks,
            agent_configs,
            cwd,
            tcp_compat_mode,
            pi_envs,
            reset_state: reset_state.unwrap_or(true),
            controller_info,
        },
        saved_revision,
    )?;
    maapetit_app::start_interactive(plan, &project, events.inner().clone(), &state, run_id).await
}

// ============================================================================
// File Ops & Storage Cleanup
// ============================================================================

#[tauri::command]
pub fn read_local_file(filename: String) -> Result<String, String> {
    runtime::read_local_file(filename)
}

#[tauri::command]
pub fn read_local_file_base64(filename: String) -> Result<String, String> {
    runtime::read_local_file_base64(filename)
}

#[tauri::command]
pub fn preflight(
    project: State<'_, Arc<AppConfigState>>,
    movement: Value,
    tasks: Vec<Value>,
) -> Vec<maapetit_app::preflight::Reminder> {
    maapetit_app::preflight::reminders(
        project.project().map_or(&Value::Null, |p| p.options),
        &movement,
        &tasks,
    )
}

#[tauri::command]
pub fn get_exe_dir() -> Result<String, String> {
    runtime::get_exe_dir()
}

#[tauri::command]
pub fn get_data_dir() -> Result<String, String> {
    runtime::get_data_dir()
}

#[tauri::command]
pub fn clear_log_files(
    state: State<'_, Arc<MaaState>>,
    exclude_file_name: Option<String>,
    confirmed: bool,
) -> Result<u64, String> {
    runtime::clear_log_files(&state, exclude_file_name, confirmed)
}

#[tauri::command]
pub async fn cleanup_expired_logs(
    state: State<'_, Arc<MaaState>>,
    retention_days: u32,
    exclude_file_name: Option<String>,
) -> Result<u64, String> {
    runtime::cleanup_expired_logs(Arc::clone(state.inner()), retention_days, exclude_file_name)
        .await
}

#[tauri::command]
pub fn get_cwd() -> Result<String, String> {
    runtime::get_cwd()
}

#[tauri::command]
pub fn check_exe_path() -> Option<String> {
    runtime::check_exe_path()
}

#[tauri::command]
pub fn set_executable(file_path: String) -> Result<(), String> {
    runtime::set_executable(file_path)
}

#[tauri::command]
pub async fn export_logs(
    project_name: Option<String>,
    project_version: Option<String>,
    client_context: Option<ExportClientContext>,
) -> Result<String, String> {
    runtime::export_logs(project_name, project_version, client_context).await
}

#[tauri::command]
pub async fn get_integrity_status() -> Result<runtime::integrity::IntegrityReport, String> {
    if let Some(report) = runtime::integrity::IntegrityState::shared().cached() {
        return Ok(report);
    }
    tokio::task::spawn_blocking(runtime::integrity::get_or_check_fast_runtime)
        .await
        .map_err(|e| format!("完整性校验执行失败: {e}"))
}

#[tauri::command]
pub async fn recheck_integrity(
    events: State<'_, Arc<EventBus>>,
) -> Result<runtime::integrity::IntegrityReport, String> {
    let events = Arc::clone(events.inner());
    tokio::task::spawn_blocking(move || runtime::integrity::run_explicit_recheck(&events))
        .await
        .map_err(|e| format!("完整性校验执行失败: {e}"))
}

#[tauri::command]
pub async fn trim_log_budgets(
    state: State<'_, Arc<MaaState>>,
    exclude_file_name: Option<String>,
) -> Result<CleanupStats, String> {
    runtime::trim_log_budgets(Arc::clone(state.inner()), exclude_file_name).await
}

#[tauri::command]
pub async fn get_storage_usage(
    pending_update_path: Option<String>,
) -> Result<StorageUsageReport, String> {
    runtime::get_storage_usage(pending_update_path).await
}

#[tauri::command]
pub async fn cleanup_cache_artifacts(
    app: tauri::AppHandle,
    pending_update_path: Option<String>,
    force_manual: Option<bool>,
) -> Result<CacheCleanupResult, String> {
    let pearpal_window_open = app.get_webview_window("pearpal-login").is_some();
    runtime::cleanup_cache_artifacts(pending_update_path, force_manual, pearpal_window_open).await
}

#[tauri::command]
pub async fn clear_unused_webview2_runtime(confirmed: bool) -> Result<CleanupStats, String> {
    runtime::clear_unused_webview2_runtime(confirmed).await
}

// ============================================================================
// State & Logs
// ============================================================================

#[tauri::command]
pub fn maa_get_instance_state(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<InstanceState, String> {
    debug!(
        "maa_get_instance_state called, instance_id: {}",
        instance_id
    );
    maapetit_maa::get_instance_state(&state, &instance_id)
}

#[tauri::command]
pub fn maa_get_all_states(state: State<'_, Arc<MaaState>>) -> Result<AllInstanceStates, String> {
    debug!("maa_get_all_states called");
    maapetit_maa::get_all_states(&state)
}

#[tauri::command]
pub fn log_to_stdout(message: String) {
    maapetit_maa::log_to_stdout(&message);
}

#[tauri::command]
pub fn push_log(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    entry: LogEntryDto,
) -> Result<(), String> {
    maapetit_maa::push_log(&state, &instance_id, entry)
}

#[tauri::command]
pub async fn feedback_nodes(query: feedback::Failure) -> Vec<feedback::Node> {
    feedback::read_nodes(query).await
}

#[tauri::command]
pub fn get_all_logs(
    state: State<'_, Arc<MaaState>>,
) -> Result<HashMap<String, Vec<LogEntryDto>>, String> {
    maapetit_maa::get_all_logs(&state)
}

#[tauri::command]
pub fn clear_instance_logs(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    maapetit_maa::clear_instance_logs(&state, &instance_id)
}

// ============================================================================
// Credential & MirrorChyan
// ============================================================================

#[tauri::command]
pub fn set_credential(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    kind: String,
    value: String,
) -> Result<maapetit_config::CredentialReceipt, String> {
    maapetit_config::set_credential(
        |revision| maapetit_maa::emit_config_changed(&events, revision, None),
        &state,
        kind,
        value,
    )
}

#[tauri::command]
pub fn delete_credential(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    kind: String,
) -> Result<maapetit_config::CredentialReceipt, String> {
    maapetit_config::delete_credential(
        |revision| maapetit_maa::emit_config_changed(&events, revision, None),
        &state,
        kind,
    )
}

#[tauri::command]
pub fn credential_status(
    state: State<'_, Arc<AppConfigState>>,
) -> Result<CredentialStatus, String> {
    maapetit_config::credential_status(&state)
}

#[tauri::command]
pub async fn check_mirrorchyan_update(
    state: State<'_, Arc<AppConfigState>>,
    resource_id: String,
    current_version: String,
    channel: Option<String>,
    user_agent: Option<String>,
) -> Result<Value, String> {
    maapetit_update::check_mirrorchyan_update(
        &state,
        resource_id,
        current_version,
        channel,
        user_agent,
    )
    .await
}

// ============================================================================
// Update & Project Patch
// ============================================================================

#[tauri::command]
pub fn begin_update_install(state: State<'_, Arc<MaaState>>) -> Result<bool, String> {
    maapetit_maa::try_begin_update_install(&state)
}

#[tauri::command]
pub fn end_update_install(state: State<'_, Arc<MaaState>>) -> Result<(), String> {
    maapetit_maa::end_update_install(&state)
}

#[tauri::command]
pub fn extract_zip(zip_path: String, dest_dir: String) -> Result<(), String> {
    maapetit_update::extract_zip(zip_path, dest_dir)
}

#[tauri::command]
pub fn check_changes_json(extract_dir: String) -> Result<Option<ChangesJson>, String> {
    maapetit_update::check_changes_json(extract_dir)
}

#[tauri::command]
pub fn move_file_to_old(file_path: String) -> Result<(), String> {
    maapetit_update::move_file_to_old(file_path)
}

#[tauri::command]
pub fn apply_incremental_update(
    extract_dir: String,
    target_dir: String,
    deleted_files: Vec<String>,
    deleted_dirs: Option<Vec<String>>,
) -> Result<(), String> {
    maapetit_update::apply_incremental_update(extract_dir, target_dir, deleted_files, deleted_dirs)
}

#[tauri::command]
pub async fn apply_project_patch(
    extract_dir: String,
    target_dir: String,
    new_version: String,
) -> Result<(), String> {
    maapetit_update::apply_project_patch(extract_dir, target_dir, new_version).await
}

#[tauri::command]
pub fn apply_full_update(extract_dir: String, target_dir: String) -> Result<(), String> {
    maapetit_update::apply_full_update(extract_dir, target_dir)
}

#[tauri::command]
pub fn cleanup_extract_dir(extract_dir: String) -> Result<(), String> {
    maapetit_update::cleanup_extract_dir(extract_dir)
}

#[tauri::command]
pub fn fallback_update(
    extract_dir: String,
    target_dir: String,
    new_version: String,
) -> Result<String, String> {
    maapetit_update::fallback_update(extract_dir, target_dir, new_version)
}

#[tauri::command]
pub fn cleanup_update_artifacts(target_dir: String, cache_dir: String) -> Result<(), String> {
    maapetit_update::cleanup_update_artifacts(target_dir, cache_dir)
}

// ============================================================================
// Download
// ============================================================================

#[tauri::command]
pub async fn get_github_release_by_version(
    state: State<'_, Arc<AppConfigState>>,
    owner: String,
    repo: String,
    target_version: String,
    proxy_url: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<Option<GitHubRelease>, GitHubFetchError> {
    maapetit_update::get_github_release_by_version(
        &state,
        owner,
        repo,
        target_version,
        proxy_url,
        custom_mirrors,
        custom_mirrors_only,
    )
    .await
}

#[tauri::command]
pub async fn get_github_releases(
    state: State<'_, Arc<AppConfigState>>,
    owner: String,
    repo: String,
    proxy_url: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<Vec<GitHubRelease>, GitHubFetchError> {
    maapetit_update::get_github_releases(
        &state,
        owner,
        repo,
        proxy_url,
        custom_mirrors,
        custom_mirrors_only,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn download_file(
    app: tauri::AppHandle,
    url: String,
    save_path: String,
    total_size: Option<u64>,
    proxy_url: Option<String>,
    expected_sha256: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<DownloadResult, String> {
    maapetit_update::download_file(
        move |progress| {
            use tauri::Emitter;
            if let Err(error) = app.emit("download-progress", progress) {
                log::error!("Failed to emit download progress: {error}");
            }
        },
        url,
        save_path,
        total_size,
        proxy_url,
        expected_sha256,
        custom_mirrors,
        custom_mirrors_only,
    )
    .await
}

#[tauri::command]
pub fn cancel_download(save_path: String) -> Result<(), String> {
    maapetit_update::cancel_download(save_path)
}

// ============================================================================
// Notifications
// ============================================================================

fn check_weixin(window: &tauri::WebviewWindow) -> Result<(), &'static str> {
    require_weixin_access(window.label(), option_env!("VITE_CLAWBOT_LAB") != Some("1"))
}

fn require_weixin_access(label: &str, live: bool) -> Result<(), &'static str> {
    if label != "main" || !live {
        return Err("仅桌面主窗口可使用微信直连");
    }
    Ok(())
}

fn check_notification_window(
    window: &tauri::WebviewWindow,
    configs: &[NotificationConfig],
) -> Result<(), &'static str> {
    if configs.iter().any(|c| c.kind == "clawbotLive") {
        check_weixin(window)?;
    }
    Ok(())
}

#[test]
fn weixin_requires_main_window_and_rejects_lab() {
    assert!(require_weixin_access("main", true).is_ok());
    assert!(require_weixin_access("main", false).is_err());
    assert!(require_weixin_access("overlay", true).is_err());
}

#[tauri::command]
pub async fn wx_start(
    window: tauri::WebviewWindow,
    replace_id: Option<String>,
) -> Result<Value, &'static str> {
    check_weixin(&window)?;
    maapetit_notification::weixin::start(replace_id).await
}

#[tauri::command]
pub async fn wx_poll(
    window: tauri::WebviewWindow,
    id: String,
    pin: Option<String>,
) -> Result<Value, &'static str> {
    check_weixin(&window)?;
    maapetit_notification::weixin::poll(id, pin).await
}

#[tauri::command]
pub async fn wx_confirm(window: tauri::WebviewWindow, id: String) -> Result<Value, &'static str> {
    check_weixin(&window)?;
    maapetit_notification::weixin::confirm(id).await
}

#[tauri::command]
pub async fn wx_clear(window: tauri::WebviewWindow, id: String) -> Result<(), &'static str> {
    check_weixin(&window)?;
    maapetit_notification::weixin::clear(id).await
}

#[tauri::command]
pub async fn wx_restore(window: tauri::WebviewWindow) -> Result<Value, &'static str> {
    check_weixin(&window)?;
    maapetit_notification::weixin::restore().await
}

#[tauri::command]
pub async fn wx_set_automatic(
    window: tauri::WebviewWindow,
    id: String,
    enabled: bool,
) -> Result<(), &'static str> {
    check_weixin(&window)?;
    maapetit_notification::weixin::set_automatic(id, enabled).await
}

#[tauri::command]
pub async fn wx_unlink(window: tauri::WebviewWindow) -> Result<(), &'static str> {
    check_weixin(&window)?;
    maapetit_notification::weixin::unlink().await
}

#[tauri::command]
pub async fn send_external_notifications(
    window: tauri::WebviewWindow,
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
) -> Result<Vec<NotificationChannelResult>, &'static str> {
    check_notification_window(&window, &configs)?;
    Ok(maapetit_notification::send_external_notifications(configs, title, content).await)
}

#[tauri::command]
pub async fn send_external_notifications_v2(
    window: tauri::WebviewWindow,
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
) -> Result<Vec<ChannelDeliveryResult>, &'static str> {
    check_notification_window(&window, &configs)?;
    Ok(maapetit_notification::send_external_notifications_v2(configs, title, content).await)
}

#[tauri::command]
pub async fn test_external_notification(
    window: tauri::WebviewWindow,
    config: NotificationConfig,
    title: String,
    content: String,
) -> Result<(), String> {
    check_notification_window(&window, std::slice::from_ref(&config))?;
    maapetit_notification::test_external_notification(config, title, content).await
}

#[tauri::command]
pub async fn test_external_notification_v2(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    config: NotificationConfig,
    locale: Option<String>,
) -> Result<ChannelDeliveryResult, &'static str> {
    check_notification_window(&window, std::slice::from_ref(&config))?;
    Ok(maapetit_app::test_notification(&state, config, locale).await)
}

#[tauri::command]
pub fn notification_delivery_history(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
) -> Result<maapetit_app::DeliveryHistorySnapshot, &'static str> {
    if window.label() != "main" {
        return Err("Notification history requires the main window");
    }
    Ok(maapetit_app::notification_delivery_history(&state))
}

#[tauri::command]
pub async fn qq_bind_start() -> Result<QqBindStartResult, String> {
    maapetit_notification::qq_bind_start().await
}

#[tauri::command]
pub async fn qq_bind_poll(session_id: String) -> Result<QqBindPollResult, String> {
    maapetit_notification::qq_bind_poll(session_id).await
}

// ============================================================================
// App Config & Telemetry
// ============================================================================

#[tauri::command]
pub fn read_config(state: State<'_, Arc<AppConfigState>>) -> Result<serde_json::Value, String> {
    state.desktop_config()
}

/// Commit before notifying subscribers.
#[tauri::command]
pub fn save_config(
    events: State<'_, Arc<maapetit_maa::EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    revision: u64,
    config: serde_json::Value,
    change: Option<String>,
    degraded: Option<bool>,
) -> Result<maapetit_config::CommitReceipt, maapetit_config::CommitError> {
    let next = state.save_desktop(revision, config, degraded.unwrap_or(false))?;
    maapetit_maa::emit_config_changed(&events, next.revision, change);
    Ok(next)
}

#[tauri::command]
pub fn take_config_recovery_notice(
    state: State<'_, Arc<AppConfigState>>,
) -> Result<Option<ConfigRecoveryNotice>, String> {
    state.take_recovery_notice()
}

#[tauri::command]
pub async fn telemetry_init(config: TelemetryInitConfig) {
    maapetit_telemetry::telemetry_init(config).await;
}

#[tauri::command]
pub async fn telemetry_set_enabled(enabled: bool, route_telemetry_enabled: Option<bool>) {
    maapetit_telemetry::telemetry_set_enabled(enabled, route_telemetry_enabled).await;
}

/// Copy a desktop file into the managed background store.
#[tauri::command]
pub fn import_background(
    state: State<'_, Arc<AppConfigState>>,
    path: std::path::PathBuf,
) -> Result<String, String> {
    maapetit_assets::import(state.data(), &path).map_err(|e| e.to_string())
}

/// Resolve a managed background for the desktop WebView.
#[tauri::command]
pub fn read_background(
    state: State<'_, Arc<AppConfigState>>,
    name: String,
) -> Result<tauri::ipc::Response, String> {
    maapetit_assets::background(state.data(), &name)
        .map(|asset| tauri::ipc::Response::new(asset.bytes))
        .map_err(|e| e.to_string())
}

/// History shared with the headless host.
#[tauri::command]
pub fn run_history(
    state: State<'_, Arc<AppConfigState>>,
) -> Result<Vec<maapetit_app::history::Record>, String> {
    maapetit_app::history::records(state.data()).map_err(|error| error.to_string())
}

/// Names of this project's rolling and explicit backups.
#[tauri::command]
pub fn config_backups(state: State<'_, Arc<AppConfigState>>) -> Vec<String> {
    state.backup_names()
}

/// Take a backup before applying an imported configuration.
#[tauri::command]
pub fn config_backup(state: State<'_, Arc<AppConfigState>>) -> Result<String, String> {
    state.backup().map_err(|e| e.to_string())
}

/// Export the same portable fields as the browser.
#[tauri::command]
pub fn config_export(
    state: State<'_, Arc<AppConfigState>>,
    backup: Option<String>,
) -> Result<Value, String> {
    state
        .export_config(backup.as_deref())
        .map_err(|e| e.to_string())
}

/// Both transports parse imports as constrained business changes, including desktop imports.
#[tauri::command]
pub fn config_import(
    state: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    payload: maapetit_config::ConfigChange,
) -> Result<u64, maapetit_config::CommitError> {
    let revision = state.apply_web(payload)?.revision;
    maapetit_maa::emit_config_changed(&events, revision, None);
    Ok(revision)
}

#[tauri::command]
pub async fn aggregator_capture_shop_item(
    state: State<'_, Arc<MaaState>>,
) -> Result<maapetit_maa::shop_ocr::ShopOcrCaptureResult, String> {
    maapetit_maa::shop_ocr::aggregator_capture_shop_item_impl(state.inner()).await
}

#[tauri::command]
pub async fn aggregator_release_shop_ocr() -> Result<(), String> {
    maapetit_maa::shop_ocr::aggregator_release_shop_ocr_impl().await;
    Ok(())
}

#[tauri::command]
pub async fn maa_capture_frame_size(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<[u32; 2], String> {
    // Screenshot + wait is blocking FFI work. Keep it off the Tauri async thread and
    // let `capture_frame_size_impl` release the instances lock before waiting.
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        maapetit_maa::capture_frame_size(&state, &instance_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn reset_locked_config_secrets(
    events: State<'_, Arc<maapetit_maa::EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    revision: u64,
    change: String,
) -> Result<u64, maapetit_config::CommitError> {
    let next = state.reset_locked(revision)?;
    maapetit_maa::emit_config_changed(&events, next, Some(change));
    Ok(next)
}

/// 前端按内置格式生成钓鱼统计小结后，由指令网关按发起通道（QQ/微信）发回私聊。
#[tauri::command]
pub async fn qq_stats_reply(
    project: State<'_, Arc<AppConfigState>>,
    request_id: String,
    plain: String,
    markdown: Option<String>,
) -> Result<(), String> {
    maapetit_app::bot::complete_stats(&project, &request_id, &plain, markdown.as_deref()).await
}

/// 桌面端执行启动前复核请求 ID、期限、开关、绑定和实例。
#[tauri::command]
pub fn qq_start_check(project: State<'_, Arc<AppConfigState>>, request_id: String) -> bool {
    maapetit_app::bot::validate_start_request(&project, &request_id).is_ok()
}

/// 预检完成后认领一次性执行资格；失败会撤销尚未执行的请求。
#[tauri::command]
pub fn qq_start_claim(project: State<'_, Arc<AppConfigState>>, request_id: String) -> bool {
    maapetit_app::bot::claim_start_request(&project, &request_id).is_ok()
}

/// 桌面端完成 QQ/微信启动请求后回传真实结果。
#[tauri::command]
pub async fn qq_start_result(
    project: State<'_, Arc<AppConfigState>>,
    request_id: String,
    status: String,
    reason: Option<String>,
) -> Result<(), String> {
    maapetit_app::bot::complete_start(&project, &request_id, &status, reason.as_deref()).await
}

#[tauri::command]
pub fn subscription_notification_available(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
) -> bool {
    window.label() == "main" && maapetit_app::subscription_notification_available(&state)
}

#[tauri::command]
pub fn begin_subscription_notification(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    kind: maapetit_app::SubscriptionKind,
) -> Option<maapetit_app::SubscriptionNotification> {
    if window.label() != "main" {
        return None;
    }
    maapetit_app::begin_subscription_notification(&state, kind)
}

#[tauri::command]
pub async fn submit_subscription_notification(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    token: String,
    title: String,
    body: String,
) -> Result<Vec<maapetit_notification::ChannelDeliveryResult>, String> {
    if window.label() != "main" {
        return Err("仅桌面主窗口可提交订阅提醒".into());
    }
    Ok(maapetit_app::submit_subscription_notification(&state, &token, title, body).await)
}

#[tauri::command]
pub fn cancel_subscription_notification(window: tauri::WebviewWindow, token: String) {
    if window.label() == "main" {
        maapetit_app::cancel_subscription_notification(&token);
    }
}
