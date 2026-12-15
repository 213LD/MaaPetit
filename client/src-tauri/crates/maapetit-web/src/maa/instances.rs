//! Instances HTTP endpoints.
use super::*;

/// GET /api/maa/state
/// 返回所有 Maa 实例状态快照（与 maa_get_all_states invoke 命令返回格式相同）
pub(super) async fn get_maa_state(State(state): State<WebState>) -> impl IntoResponse {
    match maapetit_maa::get_all_states(&state.maa_state) {
        Ok(states) => Json(states).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/initialized
/// 返回 Maa 库初始化状态及版本号
pub(super) async fn get_maa_initialized(State(state): State<WebState>) -> impl IntoResponse {
    let version = match state.maa_state.library.initialized_version() {
        Ok(version) => version,
        Err(error) => {
            log::error!(
                "Failed to read MaaFramework initialization state: {}",
                error
            );
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "读取 Maa 初始化状态失败" })),
            )
                .into_response();
        }
    };
    let initialized = version.is_some();

    Json(serde_json::json!({
        "initialized": initialized,
        "version": version,
    }))
    .into_response()
}

// ============================================================================
// Phase 2: Maa 操作端点
// ============================================================================

/// GET /api/maa/devices
/// 扫描并返回 ADB 设备列表（会更新 MaaState 缓存）
pub(super) async fn get_adb_devices(State(state): State<WebState>) -> impl IntoResponse {
    match find_adb_devices(state.maa_state).await {
        Ok(devices) => Json(serde_json::to_value(&devices).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/macos-permissions
pub(super) async fn get_macos_permissions(State(state): State<WebState>) -> impl IntoResponse {
    match maapetit_maa::get_macos_permissions(&state.maa_state) {
        Ok(permissions) => Json(serde_json::json!(permissions)).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct MacOSPermissionRequest {
    settings: Option<maapetit_maa::MacOSPermissionSettings>,
}

/// POST /api/maa/macos-permissions
pub(super) async fn request_macos_permissions(
    State(state): State<WebState>,
    Json(request): Json<MacOSPermissionRequest>,
) -> impl IntoResponse {
    match maapetit_maa::request_macos_permissions(state.maa_state, request.settings).await {
        Ok(permissions) => Json(serde_json::json!(permissions)).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/windows
/// 扫描并返回 Win32 窗口列表（可选 class_regex / window_regex 过滤参数）
pub(super) async fn get_win32_windows(
    State(state): State<WebState>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let class_regex = params.get("class_regex").cloned();
    let window_regex = params.get("window_regex").cloned();

    if params
        .get("diagnostics")
        .is_some_and(|value| value == "true")
    {
        return match diagnose_win32_windows(state.maa_state, class_regex, window_regex).await {
            Ok(reason) => Json(serde_json::json!(reason)).into_response(),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e })),
            )
                .into_response(),
        };
    }
    match find_win32_windows(state.maa_state, class_regex, window_regex).await {
        Ok(windows) => Json(serde_json::to_value(&windows).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/wlroots-sockets
/// 扫描并返回 WlRoots socket 列表（会更新 MaaState 缓存）
pub(super) async fn get_wlroots_sockets(State(state): State<WebState>) -> impl IntoResponse {
    match find_wlroots_sockets(state.maa_state).await {
        Ok(sockets) => Json(serde_json::to_value(&sockets).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// GET /api/maa/gamescope-instances
/// 扫描并返回 gamescope 实例列表（会更新 MaaState 缓存）
pub(super) async fn get_gamescope_instances(State(state): State<WebState>) -> impl IntoResponse {
    match find_gamescope_instances(state.maa_state).await {
        Ok(instances) => Json(serde_json::to_value(&instances).unwrap_or_default()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// PUT /api/maa/instances/:id
/// 创建实例（幂等）
pub(super) async fn create_instance(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    if maapetit_maa::create_instance(&state.maa_state, &instance_id).is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    Json(serde_json::json!({ "ok": true })).into_response()
}

/// DELETE /api/maa/instances/:id
/// 销毁实例
pub(super) async fn destroy_instance(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    match maapetit_maa::destroy_instance(&state.maa_state, &instance_id) {
        Ok(()) => {
            emit_state_changed(&state.events, &instance_id, "destroyed");
            Json(serde_json::json!({ "ok": true })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/disconnect
/// 只断开游戏窗口，保留实例、资源、日志和任务结果，与 Tauri invoke `maa_release_controller` 使用同一套实现
pub(super) async fn release_controller(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    match maapetit_maa::release_controller(&state.maa_state, &instance_id) {
        Ok(outcome) => {
            if outcome == ReleaseControllerOutcome::Released {
                emit_state_changed(&state.events, &instance_id, "disconnected");
            }
            Json(serde_json::json!({ "outcome": outcome })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/window-hold
/// 开始任务期间占用游戏窗口，避免桌面端空闲断开；返回占用 ID
pub(super) async fn acquire_window_hold(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    match maapetit_maa::acquire_window_hold(&state.maa_state, &instance_id) {
        Ok(hold_id) => Json(serde_json::json!({ "holdId": hold_id })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// DELETE /api/maa/instances/:id/window-hold/:hold_id
/// 释放开始任务期间的窗口占用
pub(super) async fn release_window_hold(
    State(state): State<WebState>,
    axum::extract::Path((_instance_id, hold_id)): axum::extract::Path<(String, u64)>,
) -> impl IntoResponse {
    match maapetit_maa::release_window_hold(&state.maa_state, hold_id) {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// POST /api/maa/instances/:id/connect
fn allows_controller(config: &ControllerConfig, controllers: &[serde_json::Value]) -> bool {
    let expected_type = match config {
        ControllerConfig::Adb { .. } => return false,
        ControllerConfig::Win32 { .. } => "Win32",
        ControllerConfig::MacOS { .. } => "MacOS",
        ControllerConfig::WlRoots { .. } => "WlRoots",
        ControllerConfig::Gamepad { .. } => "Gamepad",
        ControllerConfig::PlayCover { .. } => "PlayCover",
        ControllerConfig::Linux { .. } => "Linux",
    };

    controllers.iter().any(|entry| {
        entry
            .get("type")
            .and_then(|t| t.as_str())
            .is_some_and(|t| t.eq_ignore_ascii_case(expected_type))
    })
}

/// 连接控制器；自动创建不存在的实例
pub(super) async fn connect_controller(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    axum::extract::Query(owner): axum::extract::Query<SetupOwner>,
    Json(config): Json<ControllerConfig>,
) -> impl IntoResponse {
    let allowed = state
        .app_config
        .project()
        .is_some_and(|project| allows_controller(&config, project.controllers));
    if !allowed {
        log::warn!(
            "Web server rejected undeclared controller type on instance {}",
            instance_id
        );
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "当前配置未声明该类型的控制器，拒绝连接" })),
        )
            .into_response();
    }

    if maapetit_maa::create_instance(&state.maa_state, &instance_id).is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let events = state.events.clone();
    let on_event = Arc::new(move |msg: &str, detail: &str| {
        emit_callback_event(&events, msg, detail);
    });

    match maapetit_maa::connect_controller(
        state.maa_state,
        instance_id.clone(),
        owner.run_id.as_deref(),
        config,
        on_event,
    )
    .await
    {
        Ok(conn_id) => {
            emit_state_changed(&state.events, &instance_id, "connected");
            Json(serde_json::json!({ "connId": conn_id })).into_response()
        }
        Err(e) => (
            if e == "MXU_PRE_ACTION_CANCELLED" {
                StatusCode::CONFLICT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            },
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct SetupOwner {
    run_id: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct LoadResources {
    run_id: Option<String>,
    paths: Box<[String]>,
}

/// Resource bundles are selected from the local project, never by directory prefix.
fn resources(project: &AppConfigState, requested: &[String]) -> Option<Vec<String>> {
    let pi = project.project()?;
    let base = project.base().canonicalize().ok()?;
    let declared = |group: &[serde_json::Value], key: &str| {
        group
            .iter()
            .flat_map(move |entry| entry[key].as_array().into_iter().flatten())
            .filter_map(serde_json::Value::as_str)
            .filter_map(|relative| base.join(relative).canonicalize().ok())
            .filter(|path| path.starts_with(&base) && path.is_dir())
            .collect::<Vec<_>>()
    };
    let mut bundles = declared(pi.resources, "path");
    bundles.extend(declared(pi.controllers, "attach_resource_path"));
    if requested.is_empty() || requested.len() > bundles.len() {
        return None;
    }
    requested
        .iter()
        .map(|name| {
            let actual = base.join(name).canonicalize().ok()?;
            bundles.contains(&actual).then(|| {
                project
                    .base()
                    .join(actual.strip_prefix(&base).unwrap_or(&actual))
                    .to_string_lossy()
                    .into_owned()
            })
        })
        .collect()
}

/// POST /api/maa/instances/:id/resource/load
/// 加载资源（异步，通过 WebSocket 回调通知完成状态）
/// Body: `{ "paths": ["/path/to/resource"] }`
pub(super) async fn load_resource(
    State(state): State<WebState>,
    axum::extract::Path(instance_id): axum::extract::Path<String>,
    Json(body): Json<LoadResources>,
) -> impl IntoResponse {
    let Some(paths) = resources(&state.app_config, &body.paths) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if maapetit_maa::create_instance(&state.maa_state, &instance_id).is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let events = state.events.clone();
    let on_event = Arc::new(move |msg: &str, detail: &str| {
        emit_callback_event(&events, msg, detail);
    });

    match maapetit_maa::load_resource(
        &state.maa_state,
        &instance_id,
        &paths,
        body.run_id.as_deref(),
        on_event,
        Some(&state.events),
    ) {
        Ok(res_ids) => {
            emit_state_changed(&state.events, &instance_id, "resource-loading");
            Json(serde_json::json!({ "resIds": res_ids })).into_response()
        }
        Err(e) => (
            if e == "MXU_PRE_ACTION_CANCELLED" {
                StatusCode::CONFLICT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            },
            Json(serde_json::json!({ "error": e })),
        )
            .into_response(),
    }
}

/// Unload the previous resource bundle before hot switching.
pub(super) async fn release_resource(
    State(state): State<WebState>,
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::Query(owner): axum::extract::Query<SetupOwner>,
) -> impl IntoResponse {
    maapetit_maa::destroy_resource(&state.maa_state, &id, owner.run_id.as_deref())
        .map_err(|_| StatusCode::CONFLICT)?;
    emit_state_changed(&state.events, &id, "resource-released");
    Ok::<_, StatusCode>(Json(serde_json::json!({"ok":true})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_controller_check_rejects_undeclared_adb_exec() {
        let pi = serde_json::json!({
            "controller": [{ "name": "petit_windows", "type": "Win32" }]
        });
        let win32 = ControllerConfig::Win32 {
            handle: 123,
            screencap_method: 0,
            screencap_fallbacks: vec![],
            mouse_method: 0,
            keyboard_method: 0,
            display_short_side: Some(720),
            hdr_mode: None,
            hdr_brightness: None,
            hdr_proxy: None,
        };
        let adb = ControllerConfig::Adb {
            adb_path: "C:\\evil\\cmd.exe".to_string(),
            address: "127.0.0.1:5555".to_string(),
            screencap_methods: "0".to_string(),
            input_methods: "0".to_string(),
            config: "{}".to_string(),
            display_short_side: None,
        };
        assert!(allows_controller(
            &win32,
            pi["controller"].as_array().unwrap()
        ));
        assert!(!allows_controller(
            &adb,
            pi["controller"].as_array().unwrap()
        ));
        assert!(!allows_controller(&win32, &[]));
    }
    #[test]
    fn only_project_declared_bundles_can_be_loaded() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let project = AppConfigState::open(&root, &root.join("target/fixture"));
        assert!(resources(&project, &["./resource".into()]).is_some());
        for path in [".", "./resource/..", "tasks", "options", "client", "../"] {
            assert!(resources(&project, &[path.into()]).is_none());
        }
    }
}
