//! 薄 Tauri IPC 桥接层：将前端 `invoke(...)` 命令原样委托给 `maapetit_core`。
//!
//! 所有命令名、参数名（Tauri camelCase IPC 依赖 Rust 精确参数名）与返回类型均与拆分前 100% 一致。

use log::{debug, info};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{Manager, State};

use maapetit_core::commands::{
    account_state,
    aggregator::{
        self, AggregatorCacheStatus, AggregatorError, AggregatorFetchRequest,
        AggregatorFetchResponse, AggregatorIconResponse, AggregatorMutateRequest,
        AggregatorMutateResponse, AggregatorState,
    },
    app_config::{self, AppConfigState, ConfigRecoveryNotice},
    config_secrets::{OpenConfigResponse, SecretLockStatus},
    credential::{self, CredentialStatus},
    download::{self, GitHubFetchError},
    file_ops::{self, ExportClientContext},
    fishing_stats, harvest_stats, maa_agent, maa_core, mirrorchyan,
    notification::{
        self, ChannelDeliveryResult, NotificationChannelResult, NotificationConfig,
        QqBindPollResult, QqBindStartResult,
    },
    project_patch, redeem_codes,
    shop_ocr::{self, ShopOcrCaptureResult},
    state as core_state,
    storage_cleanup::{self, CacheCleanupResult, CleanupStats, StorageUsageReport},
    telemetry::{self, TelemetryInitConfig},
    types::{
        AdbDevice, AgentConfig, AllInstanceStates, ChangesJson, ConnectionStatus, ControllerConfig,
        ControllerInfo, DownloadResult, GamescopeInstance, GitHubRelease, InstanceState,
        LogEntryDto, MaaState, TaskConfig, TaskStatus, VersionCheckResult, Win32Window,
    },
    update, user_routes,
    utils::{emit_callback_event, emit_state_changed},
    window_hold,
};
use maapetit_core::events::EventBus;

// ============================================================================
// Aggregator
// ============================================================================

#[tauri::command]
pub async fn aggregator_fetch(
    state: State<'_, Arc<AggregatorState>>,
    request: AggregatorFetchRequest,
) -> Result<AggregatorFetchResponse, String> {
    aggregator::aggregator_fetch_impl(state.inner(), request).await
}

#[tauri::command]
pub async fn aggregator_mutate(
    state: State<'_, Arc<AggregatorState>>,
    request: AggregatorMutateRequest,
) -> Result<AggregatorMutateResponse, AggregatorError> {
    aggregator::aggregator_mutate_impl(&state, request).await
}

#[tauri::command]
pub async fn aggregator_capture_shop_item(
    state: State<'_, Arc<MaaState>>,
) -> Result<ShopOcrCaptureResult, String> {
    shop_ocr::aggregator_capture_shop_item_impl(state.inner()).await
}

#[tauri::command]
pub async fn aggregator_release_shop_ocr() -> Result<(), String> {
    shop_ocr::aggregator_release_shop_ocr_impl().await;
    Ok(())
}

#[tauri::command]
pub async fn aggregator_get_icon(
    state: State<'_, Arc<AggregatorState>>,
    name: String,
) -> Result<AggregatorIconResponse, String> {
    aggregator::aggregator_get_icon_impl(state.inner(), &name).await
}

#[tauri::command]
pub async fn aggregator_cache_status(
    state: State<'_, Arc<AggregatorState>>,
) -> Result<AggregatorCacheStatus, String> {
    Ok(aggregator::aggregator_cache_status_impl(&state).await)
}

#[tauri::command]
pub async fn aggregator_clear_cache(
    state: State<'_, Arc<AggregatorState>>,
    endpoint: Option<String>,
) -> Result<AggregatorCacheStatus, String> {
    aggregator::aggregator_clear_cache_impl(&state, endpoint).await
}

// ============================================================================
// Account state / Redeem codes / Fishing stats / User routes
// ============================================================================

#[tauri::command]
pub async fn get_account_state() -> Result<Value, String> {
    account_state::get_account_state_impl().await
}

#[tauri::command]
pub async fn get_redeem_codes_state(
    account_key: Option<String>,
    force_refresh: Option<bool>,
) -> Result<Value, String> {
    redeem_codes::get_redeem_codes_state_impl(account_key, force_refresh).await
}

#[tauri::command]
pub async fn set_redeem_code_status(
    events: State<'_, Arc<EventBus>>,
    account_key: Option<String>,
    code: String,
    redeemed: bool,
) -> Result<Value, String> {
    redeem_codes::set_redeem_code_status_impl(&events, account_key, code, redeemed).await
}

#[tauri::command]
pub async fn get_fishing_stats(account_key: Option<String>) -> Result<Value, String> {
    fishing_stats::get_fishing_stats_impl(account_key).await
}

#[tauri::command]
pub async fn clear_fishing_stats(
    events: State<'_, Arc<EventBus>>,
    account_key: Option<String>,
) -> Result<Value, String> {
    fishing_stats::clear_fishing_stats_impl(&events, account_key).await
}

#[tauri::command]
pub async fn get_harvest_stats(account_key: Option<String>) -> Result<Value, String> {
    harvest_stats::get_harvest_stats_impl(account_key).await
}

#[tauri::command]
pub async fn clear_harvest_stats(
    events: State<'_, Arc<EventBus>>,
    account_key: Option<String>,
    kind: Option<String>,
) -> Result<Value, String> {
    harvest_stats::clear_harvest_stats_impl(&events, account_key, kind).await
}

#[tauri::command]
pub fn list_routes() -> Result<Value, String> {
    user_routes::list_routes()
}

#[tauri::command]
pub fn save_user_route(id: String, route: Value) -> Result<String, String> {
    user_routes::save_user_route(id, route)
}

#[tauri::command]
pub fn delete_user_route(id: String) -> Result<(), String> {
    user_routes::delete_user_route(id)
}

// ============================================================================
// Maa Core
// ============================================================================

#[tauri::command]
pub fn set_hdr_capture_settings(mode: String, brightness: u16) -> Result<(), String> {
    maa_core::set_hdr_capture_settings_impl(&mode, brightness)
}

#[tauri::command]
pub fn maa_init(state: State<'_, Arc<MaaState>>, lib_dir: Option<String>) -> Result<String, String> {
    maa_core::init_impl(&state, lib_dir)
}

#[tauri::command]
pub fn maa_set_resource_dir(
    state: State<'_, Arc<MaaState>>,
    resource_dir: String,
) -> Result<(), String> {
    maa_core::set_resource_dir_impl(&state, &resource_dir)
}

#[tauri::command]
pub fn maa_get_version(state: State<'_, Arc<MaaState>>) -> Result<String, String> {
    maa_core::get_version_impl(&state)
}

#[tauri::command]
pub fn maa_check_version(state: State<'_, Arc<MaaState>>) -> Result<VersionCheckResult, String> {
    maa_core::check_version_impl(&state)
}

#[tauri::command]
pub async fn maa_find_adb_devices(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<AdbDevice>, String> {
    info!("maa_find_adb_devices called");
    maa_core::find_adb_devices_impl(state.inner().clone()).await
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
    maa_core::find_win32_windows_impl(state.inner().clone(), class_regex, window_regex).await
}

#[tauri::command]
pub async fn maa_diagnose_win32_windows(
    state: State<'_, Arc<MaaState>>,
    class_regex: Option<String>,
    window_regex: Option<String>,
) -> Result<&'static str, String> {
    maa_core::diagnose_win32_windows_impl(state.inner().clone(), class_regex, window_regex).await
}

#[tauri::command]
pub async fn maa_find_wlroots_sockets(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<String>, String> {
    info!("maa_find_wlroots_sockets called");
    maa_core::find_wlroots_sockets_impl(state.inner().clone()).await
}

#[tauri::command]
pub async fn maa_find_gamescope_instances(
    state: State<'_, Arc<MaaState>>,
) -> Result<Vec<GamescopeInstance>, String> {
    info!("maa_find_gamescope_instances called");
    maa_core::find_gamescope_instances_impl(state.inner().clone()).await
}

#[tauri::command]
pub fn maa_create_instance(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    maa_core::create_instance_impl(&state, &instance_id)
}

#[tauri::command]
pub fn maa_destroy_instance(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    info!("maa_destroy_instance called, instance_id: {}", instance_id);
    maa_core::destroy_instance_impl(&state, &instance_id)?;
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
) -> Result<maa_core::ReleaseControllerOutcome, String> {
    debug!(
        "maa_release_controller called, instance_id: {}",
        instance_id
    );
    let outcome = maa_core::release_controller_impl(&state, &instance_id)?;
    if outcome == maa_core::ReleaseControllerOutcome::Released {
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
    window_hold::acquire_window_hold(&state, &instance_id)
}

/// 释放占用
#[tauri::command]
pub fn maa_release_window_hold(
    state: State<'_, Arc<MaaState>>,
    hold_id: u64,
) -> Result<(), String> {
    window_hold::release_window_hold(&state, hold_id)
}

#[tauri::command]
pub async fn maa_connect_controller(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    config: ControllerConfig,
) -> Result<i64, String> {
    info!(
        "maa_connect_controller called, instance_id: {}",
        instance_id
    );

    let events_for_cb = events.inner().clone();
    let result = maa_core::connect_controller_impl(
        state.inner().clone(),
        instance_id.clone(),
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
    maa_core::get_connection_status_impl(&state, &instance_id)
}

#[tauri::command]
pub fn maa_load_resource(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    paths: Vec<String>,
) -> Result<Vec<i64>, String> {
    let events_for_cb = events.inner().clone();
    let res_ids = maa_core::load_resource_impl(
        &state,
        &instance_id,
        &paths,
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
    maa_core::is_resource_loaded_impl(&state, &instance_id)
}

#[tauri::command]
pub fn maa_get_resource_hash(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<Option<String>, String> {
    maa_core::get_resource_hash_impl(&state, &instance_id)
}

#[tauri::command]
pub fn maa_destroy_resource(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    maa_core::destroy_resource_impl(&state, &instance_id)
}

#[tauri::command]
pub fn maa_run_task(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    entry: String,
    pipeline_override: String,
    selected_task_id: Option<String>,
) -> Result<i64, String> {
    info!("maa_run_task called, entry: {}", entry);
    maapetit_core::commands::config_secrets::reject_sealed_payload(&pipeline_override)?;
    let result = maa_core::run_task_impl(
        events.inner(),
        state.inner(),
        &instance_id,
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
    maa_core::get_task_status_impl(&state, &instance_id, task_id)
}

#[tauri::command]
pub fn maa_take_stop_request(instance_id: String) -> bool {
    maa_core::take_stop_request_impl(&instance_id)
}

#[tauri::command]
pub fn maa_stop_task(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    stop_token: Option<String>,
) -> Result<Option<String>, String> {
    let result = maa_core::stop_task_impl(&state, &instance_id, stop_token.as_deref());
    if matches!(&result, Ok(Some(_))) {
        emit_state_changed(&events, &instance_id, "task-stopped");
    }
    result
}

#[tauri::command]
pub fn maa_override_pipeline(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    task_id: i64,
    pipeline_override: String,
) -> Result<bool, String> {
    maapetit_core::commands::config_secrets::reject_sealed_payload(&pipeline_override)?;
    maa_core::override_pipeline_impl(&state, &instance_id, task_id, &pipeline_override)
}

#[tauri::command]
pub fn maa_is_running(state: State<'_, Arc<MaaState>>, instance_id: String) -> Result<bool, String> {
    maa_core::is_running_impl(&state, &instance_id)
}

#[tauri::command]
pub fn maa_post_click(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    x: i32,
    y: i32,
) -> Result<i64, String> {
    maa_core::post_click_impl(&state, &instance_id, x, y)
}

#[tauri::command]
pub fn maa_post_screencap(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<i64, String> {
    maa_core::post_screencap_impl(&state, &instance_id)
}

#[tauri::command]
pub fn maa_get_cached_image(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<String, String> {
    maa_core::get_cached_image_impl(&state, &instance_id)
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
        maa_core::capture_frame_size_impl(&state, &instance_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn maa_screenshot_subscribe(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    subscriber_id: String,
    interval_ms: u64,
) -> Result<(), String> {
    maa_core::screenshot_subscribe_impl(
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
    maa_core::screenshot_unsubscribe_impl(&state, &instance_id, &subscriber_id)
}

// ============================================================================
// Maa Agent
// ============================================================================

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn maa_start_tasks(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    tasks: Vec<TaskConfig>,
    agent_configs: Option<Vec<AgentConfig>>,
    cwd: String,
    tcp_compat_mode: bool,
    pi_envs: Option<HashMap<String, String>>,
    reset_state: Option<bool>,
    keep_awake: Option<String>,
    controller_info: Option<ControllerInfo>,
) -> Result<Vec<i64>, String> {
    for task in &tasks {
        maapetit_core::commands::config_secrets::reject_sealed_payload(&task.pipeline_override)?;
    }
    maa_agent::start_tasks_impl(
        events.inner().clone(),
        &state,
        maa_agent::TaskStart {
            instance_id,
            tasks,
            agent_configs,
            cwd,
            tcp_compat_mode,
            pi_envs,
            reset_state: reset_state.unwrap_or(true),
            keep_awake,
            controller_info,
        },
    )
    .await
}

#[tauri::command]
pub fn maa_stop_agent(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    stop_token: Option<String>,
) -> Result<bool, String> {
    maa_agent::stop_agent_if_current(&state, &instance_id, stop_token.as_deref())
}

// ============================================================================
// File Ops & Storage Cleanup
// ============================================================================

#[tauri::command]
pub fn read_local_file(filename: String) -> Result<String, String> {
    file_ops::read_local_file(filename)
}

#[tauri::command]
pub fn read_local_file_base64(filename: String) -> Result<String, String> {
    file_ops::read_local_file_base64(filename)
}

#[tauri::command]
pub fn local_file_exists(filename: String) -> Result<bool, String> {
    file_ops::local_file_exists(filename)
}

#[tauri::command]
pub fn get_exe_dir() -> Result<String, String> {
    file_ops::get_exe_dir()
}

#[tauri::command]
pub fn get_data_dir() -> Result<String, String> {
    file_ops::get_data_dir()
}

#[tauri::command]
pub fn clear_log_files(
    state: State<'_, Arc<MaaState>>,
    exclude_file_name: Option<String>,
    confirmed: bool,
) -> Result<u64, String> {
    file_ops::clear_log_files(&state, exclude_file_name, confirmed)
}

#[tauri::command]
pub async fn cleanup_expired_logs(
    state: State<'_, Arc<MaaState>>,
    retention_days: u32,
    exclude_file_name: Option<String>,
) -> Result<u64, String> {
    file_ops::cleanup_expired_logs(Arc::clone(state.inner()), retention_days, exclude_file_name)
        .await
}

#[tauri::command]
pub fn get_cwd() -> Result<String, String> {
    file_ops::get_cwd()
}

#[tauri::command]
pub fn check_exe_path() -> Option<String> {
    file_ops::check_exe_path()
}

#[tauri::command]
pub fn set_executable(file_path: String) -> Result<(), String> {
    file_ops::set_executable(file_path)
}

#[tauri::command]
pub async fn export_logs(
    project_name: Option<String>,
    project_version: Option<String>,
    client_context: Option<ExportClientContext>,
) -> Result<String, String> {
    file_ops::export_logs(project_name, project_version, client_context).await
}

#[tauri::command]
pub async fn trim_log_budgets(
    state: State<'_, Arc<MaaState>>,
    exclude_file_name: Option<String>,
) -> Result<CleanupStats, String> {
    storage_cleanup::trim_log_budgets_impl(Arc::clone(state.inner()), exclude_file_name).await
}

#[tauri::command]
pub async fn get_storage_usage(
    pending_update_path: Option<String>,
) -> Result<StorageUsageReport, String> {
    storage_cleanup::get_storage_usage_impl(pending_update_path).await
}

#[tauri::command]
pub async fn cleanup_cache_artifacts(
    app: tauri::AppHandle,
    pending_update_path: Option<String>,
    force_manual: Option<bool>,
) -> Result<CacheCleanupResult, String> {
    let pearpal_window_open = app.get_webview_window("pearpal-login").is_some();
    storage_cleanup::cleanup_cache_artifacts_impl(
        pending_update_path,
        force_manual,
        pearpal_window_open,
    )
    .await
}

#[tauri::command]
pub async fn clear_unused_webview2_runtime(confirmed: bool) -> Result<CleanupStats, String> {
    storage_cleanup::clear_unused_webview2_runtime_impl(confirmed).await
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
    core_state::get_instance_state_impl(&state, &instance_id)
}

#[tauri::command]
pub fn maa_get_all_states(state: State<'_, Arc<MaaState>>) -> Result<AllInstanceStates, String> {
    debug!("maa_get_all_states called");
    core_state::get_all_states_impl(&state)
}

#[tauri::command]
pub fn log_to_stdout(message: String) {
    core_state::log_to_stdout(message);
}

#[tauri::command]
pub fn push_log(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    entry: LogEntryDto,
) -> Result<(), String> {
    core_state::push_log_impl(&state, &instance_id, entry)
}

#[tauri::command]
pub fn get_all_logs(
    state: State<'_, Arc<MaaState>>,
) -> Result<HashMap<String, Vec<LogEntryDto>>, String> {
    core_state::get_all_logs_impl(&state)
}

#[tauri::command]
pub fn clear_instance_logs(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    core_state::clear_instance_logs_impl(&state, &instance_id)
}

// ============================================================================
// Credential & MirrorChyan
// ============================================================================

#[tauri::command]
pub fn open_config_secrets(
    state: State<'_, Arc<AppConfigState>>,
    config: Value,
) -> Result<OpenConfigResponse, String> {
    Ok(state.open_config_lenient(config))
}

#[tauri::command]
pub fn load_desktop_config(
    state: State<'_, Arc<AppConfigState>>,
) -> Result<OpenConfigResponse, String> {
    state.load_desktop_config()
}

#[tauri::command]
pub fn set_credential(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    kind: String,
    value: String,
) -> Result<CredentialStatus, String> {
    credential::set_credential_impl(&events, &state, kind, value)
}

#[tauri::command]
pub fn delete_credential(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    kind: String,
) -> Result<CredentialStatus, String> {
    credential::delete_credential_impl(&events, &state, kind)
}

#[tauri::command]
pub fn credential_status(
    state: State<'_, Arc<AppConfigState>>,
) -> Result<CredentialStatus, String> {
    credential::credential_status_impl(&state)
}

#[tauri::command]
pub async fn check_mirrorchyan_update(
    state: State<'_, Arc<AppConfigState>>,
    resource_id: String,
    current_version: String,
    channel: Option<String>,
    user_agent: Option<String>,
) -> Result<Value, String> {
    mirrorchyan::check_mirrorchyan_update_impl(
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
    update::try_begin_update_install(&state)
}

#[tauri::command]
pub fn end_update_install(state: State<'_, Arc<MaaState>>) -> Result<(), String> {
    update::end_update_install_impl(&state)
}

#[tauri::command]
pub fn extract_zip(zip_path: String, dest_dir: String) -> Result<(), String> {
    update::extract_zip(zip_path, dest_dir)
}

#[tauri::command]
pub fn check_changes_json(extract_dir: String) -> Result<Option<ChangesJson>, String> {
    update::check_changes_json(extract_dir)
}

#[tauri::command]
pub fn move_file_to_old(file_path: String) -> Result<(), String> {
    update::move_file_to_old(file_path)
}

#[tauri::command]
pub fn apply_incremental_update(
    extract_dir: String,
    target_dir: String,
    deleted_files: Vec<String>,
    deleted_dirs: Option<Vec<String>>,
) -> Result<(), String> {
    update::apply_incremental_update(extract_dir, target_dir, deleted_files, deleted_dirs)
}

#[tauri::command]
pub async fn apply_project_patch(
    extract_dir: String,
    target_dir: String,
    new_version: String,
) -> Result<(), String> {
    project_patch::apply_project_patch(extract_dir, target_dir, new_version).await
}

#[tauri::command]
pub fn apply_full_update(extract_dir: String, target_dir: String) -> Result<(), String> {
    update::apply_full_update(extract_dir, target_dir)
}

#[tauri::command]
pub fn cleanup_extract_dir(extract_dir: String) -> Result<(), String> {
    update::cleanup_extract_dir(extract_dir)
}

#[tauri::command]
pub fn fallback_update(
    extract_dir: String,
    target_dir: String,
    new_version: String,
) -> Result<String, String> {
    update::fallback_update(extract_dir, target_dir, new_version)
}

#[tauri::command]
pub fn cleanup_update_artifacts(target_dir: String, cache_dir: String) -> Result<(), String> {
    update::cleanup_update_artifacts(target_dir, cache_dir)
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
    download::get_github_release_by_version_impl(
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
    download::get_github_releases_impl(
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
    events: State<'_, Arc<EventBus>>,
    url: String,
    save_path: String,
    total_size: Option<u64>,
    proxy_url: Option<String>,
    expected_sha256: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<DownloadResult, String> {
    download::download_file_impl(
        Arc::clone(events.inner()),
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
    download::cancel_download(save_path)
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

fn check_notification_window(window: &tauri::WebviewWindow, configs: &[NotificationConfig]) -> Result<(), &'static str> {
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
    notification::weixin::start(replace_id).await
}

#[tauri::command]
pub async fn wx_poll(window: tauri::WebviewWindow, id: String, pin: Option<String>) -> Result<Value, &'static str> {
    check_weixin(&window)?;
    notification::weixin::poll(id, pin).await
}

#[tauri::command]
pub async fn wx_confirm(window: tauri::WebviewWindow, id: String) -> Result<Value, &'static str> {
    check_weixin(&window)?;
    notification::weixin::confirm(id).await
}

#[tauri::command]
pub async fn wx_clear(window: tauri::WebviewWindow, id: String) -> Result<(), &'static str> {
    check_weixin(&window)?;
    notification::weixin::clear(id).await
}

#[tauri::command]
pub async fn wx_restore(window: tauri::WebviewWindow) -> Result<Value, &'static str> {
    check_weixin(&window)?;
    notification::weixin::restore().await
}

#[tauri::command]
pub async fn wx_set_automatic(window: tauri::WebviewWindow, id: String, enabled: bool) -> Result<(), &'static str> {
    check_weixin(&window)?;
    notification::weixin::set_automatic(id, enabled).await
}

#[tauri::command]
pub async fn wx_unlink(window: tauri::WebviewWindow) -> Result<(), &'static str> {
    check_weixin(&window)?;
    notification::weixin::unlink().await
}

#[tauri::command]
pub async fn send_external_notifications(
    window: tauri::WebviewWindow,
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
) -> Result<Vec<NotificationChannelResult>, &'static str> {
    check_notification_window(&window, &configs)?;
    Ok(notification::send_external_notifications(configs, title, content).await)
}

#[tauri::command]
pub async fn send_external_notifications_v2(
    window: tauri::WebviewWindow,
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
) -> Result<Vec<ChannelDeliveryResult>, &'static str> {
    check_notification_window(&window, &configs)?;
    Ok(notification::send_external_notifications_v2(configs, title, content).await)
}

#[tauri::command]
pub async fn test_external_notification(
    window: tauri::WebviewWindow,
    config: NotificationConfig,
    title: String,
    content: String,
) -> Result<(), String> {
    check_notification_window(&window, std::slice::from_ref(&config))?;
    notification::test_external_notification(config, title, content).await
}

#[tauri::command]
pub async fn test_external_notification_v2(
    window: tauri::WebviewWindow,
    config: NotificationConfig,
    locale: Option<String>,
) -> Result<ChannelDeliveryResult, &'static str> {
    check_notification_window(&window, std::slice::from_ref(&config))?;
    Ok(notification::test_external_notification_v2(config, locale).await)
}

#[tauri::command]
pub async fn qq_bind_start() -> Result<QqBindStartResult, String> {
    notification::qq_bind_start().await
}

#[tauri::command]
pub async fn qq_bind_poll(session_id: String) -> Result<QqBindPollResult, String> {
    notification::qq_bind_poll(session_id).await
}

// ============================================================================
// App Config & Telemetry
// ============================================================================

#[tauri::command]
pub fn save_desktop_config(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    config: serde_json::Value,
) -> Result<SecretLockStatus, String> {
    app_config::save_desktop_config_impl(&events, &state, config)
}

#[tauri::command]
pub fn reset_locked_config_secrets(
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
) -> Result<OpenConfigResponse, String> {
    app_config::reset_locked_config_secrets_impl(&events, &state)
}

#[tauri::command]
pub fn take_config_recovery_notice(
    state: State<'_, Arc<AppConfigState>>,
) -> Result<Option<ConfigRecoveryNotice>, String> {
    app_config::take_config_recovery_notice_impl(&state)
}

#[tauri::command]
pub async fn telemetry_init(config: TelemetryInitConfig) {
    telemetry::telemetry_init(config).await;
}

#[tauri::command]
pub async fn telemetry_set_enabled(enabled: bool, route_telemetry_enabled: Option<bool>) {
    telemetry::telemetry_set_enabled(enabled, route_telemetry_enabled).await;
}
