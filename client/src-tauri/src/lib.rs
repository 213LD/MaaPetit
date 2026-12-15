pub mod commands;
mod tray;

// 重导出核心子模块供 `main.rs` 及外部调用保持原有路径兼容
pub use maapetit_core::{events, mouse_guard};

use maapetit_core::commands::{self as core_commands, AppConfigState, MaaState};
use maapetit_core::web_server;
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SelfStopRequestedEvent {
    instance_id: String,
}

/// Tauri 桌面宿主事件接收器：将核心层 [`events::CoreEvent`] 桥接到原 Tauri 事件名与载荷。
struct TauriEventSink(tauri::AppHandle);

impl events::EventSink for TauriEventSink {
    fn emit(&self, event: &events::CoreEvent) -> bool {
        let (event_name, result) = match event {
            events::CoreEvent::MaaCallback(event) => {
                ("maa-callback", self.0.emit("maa-callback", event))
            }
            events::CoreEvent::AgentOutput {
                instance_id,
                stream,
                line,
            } => (
                "maa-agent-output",
                self.0.emit(
                    "maa-agent-output",
                    core_commands::maa_agent::AgentOutputEvent {
                        instance_id: instance_id.clone(),
                        stream: stream.clone(),
                        line: line.clone(),
                    },
                ),
            ),
            events::CoreEvent::AgentEvent(payload) => (
                "maa-agent-event",
                self.0.emit("maa-agent-event", payload.clone()),
            ),
            events::CoreEvent::ConfigChanged => (
                "config-changed-external",
                self.0.emit("config-changed-external", ()),
            ),
            events::CoreEvent::StateChanged { instance_id, kind } => (
                "state-changed",
                self.0.emit(
                    "state-changed",
                    core_commands::types::StateChangedEvent {
                        instance_id: instance_id.clone(),
                        kind: kind.clone(),
                    },
                ),
            ),
            events::CoreEvent::SelfStopRequested { instance_id } => (
                "mxu-self-stop-requested",
                self.0.emit(
                    "mxu-self-stop-requested",
                    SelfStopRequestedEvent {
                        instance_id: instance_id.clone(),
                    },
                ),
            ),
            events::CoreEvent::FishingStatsChanged => (
                "fishing-stats-changed",
                self.0.emit("fishing-stats-changed", ()),
            ),
            events::CoreEvent::HarvestStatsChanged => (
                "harvest-stats-changed",
                self.0.emit("harvest-stats-changed", ()),
            ),
            events::CoreEvent::RedeemCodesChanged => (
                "redeem-codes-changed",
                self.0.emit("redeem-codes-changed", ()),
            ),
            events::CoreEvent::DownloadProgress(progress) => (
                "download-progress",
                self.0.emit("download-progress", progress.clone()),
            ),
            events::CoreEvent::MouseHotkey { action } => (
                "mxu-mouse-hotkey",
                self.0.emit("mxu-mouse-hotkey", action.clone()),
            ),
        };
        if let Err(e) = result {
            log::error!("Failed to emit Tauri event {}: {}", event_name, e);
            false
        } else {
            true
        }
    }
}

/// 探测当前图形会话类型（仅 Linux 有意义），返回 `x11` / `wayland` / `unknown`。
///
/// 判断顺序与 `mxu_actions` 里的电源实现保持一致：先看 `XDG_SESSION_TYPE`，
/// 再退回 `WAYLAND_DISPLAY` 是否存在。两者都拿不到时返回 `unknown`，
/// 由前端按「宁可假设 X11」处理，避免把可用的键盘快捷键误报成不可用。
fn detect_session_type() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        if let Ok(value) = std::env::var("XDG_SESSION_TYPE") {
            match value.trim().to_ascii_lowercase().as_str() {
                "wayland" => return "wayland",
                "x11" => return "x11",
                _ => {}
            }
        }
        if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            return "wayland";
        }
        if std::env::var_os("DISPLAY").is_some() {
            return "x11";
        }
        "unknown"
    }
    #[cfg(not(target_os = "linux"))]
    {
        "unknown"
    }
}

/// 生成注入到 WebView 的初始化脚本，把会话类型暴露给前端。
///
/// 必须走 `initialization_script`（而不是等前端 invoke）—— 全局快捷键的注册发生在
/// 首屏渲染之后，若会话类型晚到，界面会短暂显示错误的可用性提示。
/// 非 Linux 平台不注入，返回 `None`。
fn session_marker_json() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let kind = detect_session_type();
    Some(format!(
        "window.__MAAPETIT_SESSION__ = {{ type: {}, source: 'backend' }};",
        serde_json::to_string(kind).ok()?
    ))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 在初始化日志、清理 WebView2 缓存及构建 Tauri 前正式抢占同目录单实例锁，
    // 兜底处理冷启动瞬间并发双击导致的竞态。
    let instance_guard = match core_commands::utils::get_app_data_dir() {
        Ok(data_dir) => match maapetit_core::single_instance::acquire(
            &data_dir,
            core_commands::system::is_autostart(),
        ) {
            maapetit_core::single_instance::AcquireOutcome::Acquired(guard) => Some(guard),
            maapetit_core::single_instance::AcquireOutcome::HandedOff => std::process::exit(0),
        },
        Err(_) => None,
    };

    // 日志目录：exe 目录/debug/logs（与前端日志同目录）
    let logs_dir = core_commands::utils::get_logs_dir();

    // 确保日志目录存在
    let _ = std::fs::create_dir_all(&logs_dir);

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(
            tauri_plugin_log::Builder::new()
                // 默认约 40KB + KeepOne 会整文件删除，不便排查；改为单文件更大且保留多份轮转档
                .max_file_size(1024 * 1024)
                .rotation_strategy(RotationStrategy::KeepSome(8))
                .targets({
                    #[allow(unused_mut)]
                    let mut targets = vec![Target::new(TargetKind::Folder {
                        path: logs_dir,
                        file_name: Some("mxu-tauri".into()),
                    })];
                    // debug 构建额外输出到标准流便于开发调试
                    #[cfg(debug_assertions)]
                    targets.push(Target::new(TargetKind::Stdout));
                    targets
                })
                .timezone_strategy(TimezoneStrategy::UseLocal)
                .level(log::LevelFilter::Debug)
                .build(),
        )
        .setup(move |app| {
            if let Some(guard) = instance_guard {
                guard.flush_startup_warnings();
                app.manage(guard);
            }

            // 注入桌面壳运行时标识，供 User-Agent 与系统环境信息复用
            core_commands::utils::set_user_agent_runtime(format!("Tauri/{}", tauri::VERSION));

            // 创建 MaaState 并注册为 Tauri 管理状态
            let maa_state = Arc::new(MaaState::default());

            // 创建 AppConfigState：加载 interface.json 和配置文件
            let app_config = Arc::new(AppConfigState::default());

            // 创建统一领域事件总线（容量 256，同时桥接 Tauri WebView 与 WebSocket 客户端）
            let events = Arc::new(events::EventBus::with_sink(
                256,
                Arc::new(TauriEventSink(app.handle().clone())),
            ));

            // 加载 interface.json（含 import 处理和翻译）
            match core_commands::utils::get_exe_directory() {
                Ok(exe_dir) => {
                    app_config.load_interface(&exe_dir);
                }
                Err(e) => {
                    log::warn!("AppConfigState: could not get exe dir: {}", e);
                }
            }

            // 在加载 interface.json 获取真实项目名后再执行旧版自启动迁移
            #[cfg(windows)]
            core_commands::system::migrate_legacy_autostart(app_config.loaded_project_name().as_deref());

            // 加载配置文件
            match core_commands::utils::get_app_data_dir() {
                Ok(data_dir) => {
                    app_config.load_config(&data_dir);

                    // 把旧版 XOR+Base64 的 CDK / GitHub PAT 迁移到系统凭据库。
                    // 迁移失败不会阻止启动，也不会删除旧字段（可回滚）。
                    match core_commands::credential::migrate_legacy_at_startup(
                        &app_config,
                        &data_dir,
                    ) {
                        Ok(report) if !report.migrated.is_empty() => {
                            log::info!("Credential migration: migrated {:?}", report.migrated);
                        }
                        Ok(_) => {}
                        Err(error) => {
                            log::error!(
                                "Credential migration failed (legacy fields preserved): {}",
                                error
                            );
                        }
                    }
                }
                Err(e) => {
                    log::warn!("AppConfigState: could not get data dir: {}", e);
                }
            }

            // 尽早初始化遥测，使后续启动流程中的崩溃也能上报
            core_commands::telemetry::init_at_startup(&app_config);

            // 先注册共享状态，再启动依赖这些状态的后台任务，避免启动竞态
            app.manage(events.clone());
            app.manage(app_config.clone());
            let aggregator = Arc::new(
                core_commands::aggregator::AggregatorState::new(
                    core_commands::utils::get_app_data_dir()
                        .ok()
                        .map(|d| d.join("cache").join("aggregator")),
                )
                .map_err(std::io::Error::other)?,
            );
            app.manage(aggregator.clone());

            // 启动 HTTP Web 服务器（后台 tokio 任务，不阻塞 Tauri 启动）
            {
                let maa_clone = maa_state.clone();
                let cfg_clone = app_config.clone();
                let events_clone = events.clone();
                let aggregator_clone = aggregator.clone();
                let restart_handle = app.handle().clone();

                let settings = app_config
                    .config_snapshot()
                    .map_err(std::io::Error::other)?;
                let settings_obj = settings.get("settings");

                let web_server_enabled = settings_obj
                    .and_then(|s| s.get("webServerEnabled"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let allow_lan_access = settings_obj
                    .and_then(|s| s.get("allowLanAccess"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let web_port = settings_obj
                    .and_then(|s| s.get("webServerPort"))
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok())
                    .filter(|&p| p > 0)
                    .unwrap_or(web_server::DEFAULT_PORT);

                web_server::set_web_server_enabled(web_server_enabled);

                if web_server_enabled {
                    tauri::async_runtime::spawn(async move {
                        web_server::start_web_server(
                            cfg_clone,
                            maa_clone,
                            events_clone,
                            aggregator_clone,
                            web_port,
                            allow_lan_access,
                            Some(Arc::new(move || {
                                commands::system::restart_as_admin(restart_handle.clone())
                            })),
                        )
                        .await;
                    });
                }
            }

            // 启动时异步清理 cache/old 目录（更新残留的旧文件），不阻塞应用启动
            if let Ok(data_dir) = core_commands::get_data_dir() {
                let old_dir = std::path::Path::new(&data_dir).join("cache").join("old");
                if old_dir.exists() {
                    std::thread::spawn(move || {
                        let (deleted, failed) = core_commands::cleanup_dir_contents(&old_dir);
                        if deleted > 0 || failed > 0 {
                            if failed == 0 {
                                log::info!("Cleaned up cache/old: {} items deleted", deleted);
                            } else {
                                log::warn!(
                                    "Cleaned up cache/old: {} deleted, {} failed",
                                    deleted,
                                    failed
                                );
                            }
                        }
                    });
                }
            }

            // 启动、手动初始化和安装运行库后的重试共用加载状态。
            if let Err(error) = core_commands::maa_library::load(&maa_state, None) {
                log::error!("MaaFramework startup initialization failed: {}", error);
            }

            app.manage(maa_state);
            app.manage(Arc::new(commands::minimap::MinimapState::default()));

            // 创建主窗口前清理可重建的 WebView2 磁盘缓存（此时 WebView2 尚未锁定文件）
            if let Ok(data_dir) = core_commands::utils::get_app_data_dir() {
                let stats = core_commands::storage_cleanup::run_pre_window_cleanup(&data_dir);
                if stats.deleted_files > 0 {
                    log::info!(
                        "Pre-window WebView2 cache cleanup: {} files deleted, {} bytes freed",
                        stats.deleted_files,
                        stats.freed_bytes
                    );
                }

                // 异步执行一次日志分区容量兜底裁剪，不阻塞主窗口创建，也不受前端常驻辅助或自动启动任务状态影响
                let startup_cleanup_dir = data_dir.clone();
                std::thread::spawn(move || {
                    let log_stats = core_commands::storage_cleanup::enforce_log_size_budgets_at(
                        &startup_cleanup_dir,
                        None,
                        std::time::SystemTime::now(),
                    );
                    if log_stats.deleted_files > 0 {
                        log::info!(
                            "Startup log budget cleanup: {} files deleted, {} bytes freed",
                            log_stats.deleted_files,
                            log_stats.freed_bytes
                        );
                    }
                });
            }

            // 显式创建主窗口并指定便携数据目录，避免 Tauri 在 Windows 下回退创建
            // %LOCALAPPDATA%\org.maapetit.desktop 而受外部目录权限或系统隔离策略影响。
            if let Some(main_cfg) = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
            {
                // 仅 Windows 分支会改写 builder；非 Windows（Linux/macOS）只读取配置，不需要 mut。
                #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
                let mut builder =
                    tauri::WebviewWindowBuilder::from_config(app.handle(), &main_cfg)?;

                // 把会话类型（X11 / Wayland）在页面脚本执行前注入前端。
                // 前端据此判断全局快捷键等 X11-only 能力是否可靠 —— 这类信息不能靠 UA 推断。
                if let Some(session_json) = session_marker_json() {
                    // 记一条日志：「没注入」和「注入了但前端没读到」从外部看是一样的，
                    // 只有落日志才能事后分清是哪一种。
                    log::info!(
                        "WebView session marker injected: {}",
                        detect_session_type()
                    );
                    builder = builder.initialization_script(&session_json);
                }

                #[cfg(target_os = "windows")]
                {
                    if let Ok(data_dir) = core_commands::utils::get_app_data_dir() {
                        builder =
                            builder.data_directory(data_dir.join("cache").join("webview_data"));
                    }
                    // Windows 下移除系统标题栏（使用自定义标题栏）
                    builder = builder.decorations(false);
                }
                // WebKitGTK 在映射之前不会运行页面脚本，而前端首屏流程又要自己调用 show()，
                // 于是 Linux 上窗口会永远停在隐藏状态。这里建窗后直接显示；Windows 仍由前端控制，
                // 保持原有的防闪烁行为。
                #[cfg(target_os = "linux")]
                builder.build()?.show()?;
                #[cfg(not(target_os = "linux"))]
                builder.build()?;
            }

            // 绑定同目录单实例唤醒回调：与托盘单击共用 tray::show_main_window，保证窗口状态一致
            if let Some(guard) = app.try_state::<maapetit_core::single_instance::InstanceGuard>() {
                let handle = app.handle().clone();
                guard.set_wake_handler(move |action| match action {
                    maapetit_core::single_instance::WakeAction::ShowMainWindow => {
                        let h = handle.clone();
                        let _ = handle.run_on_main_thread(move || {
                            tray::show_main_window(&h);
                        });
                    }
                    maapetit_core::single_instance::WakeAction::IgnoreAutostart => {
                        log::info!("Single instance: ignored --autostart wake from secondary launch");
                    }
                });
            }

            // 初始化系统托盘
            if let Err(e) = tray::init_tray(app.handle()) {
                log::error!("Failed to initialize system tray: {}", e);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::core_bridge::aggregator_fetch,
            commands::core_bridge::aggregator_mutate,
            commands::core_bridge::aggregator_get_icon,
            commands::core_bridge::aggregator_cache_status,
            commands::core_bridge::aggregator_clear_cache,
            commands::core_bridge::aggregator_capture_shop_item,
            commands::core_bridge::aggregator_release_shop_ocr,
            commands::core_bridge::get_account_state,
            commands::core_bridge::get_redeem_codes_state,
            commands::core_bridge::set_redeem_code_status,
            commands::core_bridge::get_fishing_stats,
            commands::core_bridge::clear_fishing_stats,
            commands::core_bridge::get_harvest_stats,
            commands::core_bridge::clear_harvest_stats,
            commands::fishing_overlay::sync_fishing_overlay,
            commands::fishing_overlay::begin_fishing_overlay_sync_session,
            commands::fishing_overlay::get_fishing_overlay_config,
            commands::fishing_overlay::fishing_overlay_set_size,
            commands::fishing_overlay::fishing_overlay_begin_drag,
            commands::fishing_overlay::fishing_overlay_finish_drag,
            commands::fishing_overlay::fishing_overlay_focus_game,
            commands::debug_overlay::sync_debug_overlay,
            commands::debug_overlay::set_debug_overlay_size,
            commands::debug_overlay::debug_overlay_drag_start,
            commands::debug_overlay::debug_overlay_drag_end,
            commands::debug_overlay::get_debug_overlay_options,
            commands::debug_overlay::get_debug_overlay_snapshot,
            commands::debug_overlay::push_debug_overlay_ui_log,
            commands::debug_overlay::clear_debug_overlay_logs,
            commands::window_pin::sync_window_pin,
            commands::core_bridge::list_routes,
            commands::core_bridge::save_user_route,
            commands::core_bridge::delete_user_route,
            // Maa 核心命令
            commands::core_bridge::maa_init,
            commands::core_bridge::maa_set_resource_dir,
            commands::core_bridge::maa_get_version,
            commands::core_bridge::maa_check_version,
            commands::core_bridge::maa_find_adb_devices,
            commands::core_bridge::maa_find_win32_windows,
            commands::core_bridge::maa_diagnose_win32_windows,
            commands::core_bridge::maa_find_wlroots_sockets,
            commands::core_bridge::maa_find_gamescope_instances,
            commands::core_bridge::maa_create_instance,
            commands::core_bridge::maa_destroy_instance,
            commands::core_bridge::maa_release_controller,
            commands::core_bridge::maa_acquire_window_hold,
            commands::core_bridge::maa_release_window_hold,
            commands::core_bridge::maa_connect_controller,
            commands::core_bridge::maa_get_connection_status,
            commands::core_bridge::maa_load_resource,
            commands::core_bridge::maa_is_resource_loaded,
            commands::core_bridge::maa_get_resource_hash,
            commands::core_bridge::maa_destroy_resource,
            commands::core_bridge::maa_run_task,
            commands::core_bridge::maa_get_task_status,
            commands::core_bridge::maa_stop_task,
            commands::core_bridge::maa_take_stop_request,
            commands::core_bridge::maa_override_pipeline,
            commands::core_bridge::maa_is_running,
            commands::core_bridge::maa_post_click,
            commands::core_bridge::maa_post_screencap,
            commands::core_bridge::maa_get_cached_image,
            commands::core_bridge::maa_capture_frame_size,
            commands::core_bridge::maa_screenshot_subscribe,
            commands::core_bridge::maa_screenshot_unsubscribe,
            commands::core_bridge::set_hdr_capture_settings,
            // Agent 命令
            commands::core_bridge::maa_start_tasks,
            commands::core_bridge::maa_stop_agent,
            // 文件操作命令
            commands::core_bridge::read_local_file,
            commands::core_bridge::read_local_file_base64,
            commands::core_bridge::local_file_exists,
            commands::core_bridge::get_exe_dir,
            commands::core_bridge::get_data_dir,
            commands::core_bridge::clear_log_files,
            commands::core_bridge::cleanup_expired_logs,
            commands::core_bridge::trim_log_budgets,
            commands::core_bridge::get_storage_usage,
            commands::core_bridge::cleanup_cache_artifacts,
            commands::core_bridge::clear_unused_webview2_runtime,
            commands::core_bridge::get_cwd,
            commands::core_bridge::check_exe_path,
            commands::core_bridge::set_executable,
            commands::core_bridge::export_logs,
            // 状态查询命令
            commands::core_bridge::maa_get_instance_state,
            commands::core_bridge::maa_get_all_states,
            commands::core_bridge::log_to_stdout,
            commands::core_bridge::push_log,
            commands::core_bridge::get_all_logs,
            commands::core_bridge::clear_instance_logs,
            // 凭据与 MirrorChyan 更新命令（secret 只存在系统凭据库）
            commands::core_bridge::set_credential,
            commands::core_bridge::delete_credential,
            commands::core_bridge::open_config_secrets,
            commands::core_bridge::credential_status,
            commands::core_bridge::check_mirrorchyan_update,
            // 更新安装命令
            commands::core_bridge::begin_update_install,
            commands::core_bridge::end_update_install,
            commands::core_bridge::extract_zip,
            commands::core_bridge::check_changes_json,
            commands::core_bridge::apply_incremental_update,
            commands::core_bridge::apply_project_patch,
            commands::core_bridge::apply_full_update,
            commands::core_bridge::cleanup_extract_dir,
            commands::core_bridge::fallback_update,
            commands::core_bridge::move_file_to_old,
            commands::core_bridge::cleanup_update_artifacts,
            // 下载命令
            commands::core_bridge::get_github_release_by_version,
            commands::core_bridge::get_github_releases,
            commands::core_bridge::download_file,
            commands::core_bridge::cancel_download,
            // 外部通知命令
            commands::core_bridge::send_external_notifications,
            commands::core_bridge::send_external_notifications_v2,
            commands::core_bridge::test_external_notification,
            commands::core_bridge::test_external_notification_v2,
            commands::core_bridge::wx_start,
            commands::core_bridge::wx_poll,
            commands::core_bridge::wx_confirm,
            commands::core_bridge::wx_clear,
            commands::core_bridge::wx_restore,
            commands::core_bridge::wx_set_automatic,
            commands::core_bridge::wx_unlink,
            commands::core_bridge::qq_bind_start,
            commands::core_bridge::qq_bind_poll,
            // 系统相关命令
            commands::system::set_mouse_hotkeys,
            commands::system::is_elevated,
            commands::system::is_workstation_locked,
            commands::system::is_autostart,
            commands::system::get_start_instance,
            commands::system::has_quit_after_run_flag,
            commands::system::restart_app,
            commands::system::restart_as_admin,
            commands::system::maa_set_save_draw,
            commands::system::run_and_wait,
            commands::system::set_pre_action_stop,
            commands::system::run_action,
            commands::system::run_pretask,
            commands::system::is_process_running,
            commands::system::get_process_path_from_hwnd,
            commands::system::retry_load_maa_library,
            commands::system::check_vcredist_missing,
            commands::system::get_maa_library_failure,
            commands::system::autostart_enable,
            commands::system::autostart_disable,
            commands::system::autostart_is_enabled,
            commands::system::get_arch,
            commands::system::get_os,
            commands::system::get_system_info,
            commands::system::get_web_server_port,
            commands::system::get_web_server_info,
            commands::system::get_webview2_dir,
            // 托盘相关命令
            commands::tray::set_minimize_to_tray,
            commands::tray::update_tray_icon,
            commands::tray::update_tray_tooltip,
            commands::tray::update_tray_menu,
            // 配置同步命令（WebUI 实时同步）
            commands::core_bridge::load_desktop_config,
            commands::core_bridge::save_desktop_config,
            commands::core_bridge::reset_locked_config_secrets,
            commands::core_bridge::take_config_recovery_notice,
            // 匿名遥测命令
            commands::core_bridge::telemetry_init,
            commands::core_bridge::telemetry_set_enabled,
            // 悬浮小地图命令
            commands::minimap::open_minimap_window,
            commands::minimap::close_minimap_window,
            commands::minimap::set_minimap_edit_mode,
            commands::minimap::set_minimap_window_mode,
            commands::minimap::set_minimap_allow_capture,
            commands::minimap::save_minimap_screenshot,
            commands::minimap::get_minimap_edit_mode,
            commands::minimap::get_minimap_visible,
            commands::minimap::sync_minimap_settings,
            commands::minimap::get_minimap_settings,
            commands::minimap::set_minimap_auto_show,
            commands::minimap::get_minimap_snapshot,
            commands::minimap::list_cached_islands,
            commands::minimap::get_minimap_island_objects,
            commands::minimap::get_minimap_pano_data_url,
            commands::minimap::get_minimap_overrides,
            commands::minimap::save_minimap_overrides,
            commands::minimap::request_minimap_navigate,
        ])
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                // 窗口关闭请求：检查是否最小化到托盘
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if tray::handle_close_requested(window.app_handle()) {
                        api.prevent_close();
                    }
                }
                // 窗口销毁时清理所有 agent 子进程与悬浮窗
                tauri::WindowEvent::Destroyed => {
                    commands::fishing_overlay::destroy_overlay(window.app_handle());
                    commands::debug_overlay::destroy_overlay(window.app_handle());
                    commands::window_pin::reset(window.app_handle());
                    if let Some(state) = window.try_state::<Arc<MaaState>>() {
                        state.cleanup_all_agent_children();
                    }
                }
                _ => {}
            }
        })
        .build(tauri::tauri_build_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // 退出前统一清理 Agent 子进程、释放 Web 监听端口并收尾遥测
            if matches!(event, tauri::RunEvent::Exit) {
                commands::system::cleanup_before_exit(app_handle);
            }
        });
}

#[cfg(test)]
mod session_tests {
    use super::*;

    #[test]
    fn session_marker_is_absent_off_linux() {
        // 非 Linux 平台不注入会话提示，前端据此继续按 X11 假设处理。
        if cfg!(target_os = "linux") {
            return;
        }
        assert!(session_marker_json().is_none());
    }

    #[test]
    fn session_marker_on_linux_is_a_valid_assignment() {
        if !cfg!(target_os = "linux") {
            return;
        }
        let script = session_marker_json().expect("Linux should inject a session marker");
        assert!(script.contains("window.__MAAPETIT_SESSION__"));
        assert!(script.trim_end().ends_with(';'));
        // type 必须是三个已知取值之一，且被引号包裹成合法的 JS 字符串。
        let known = ["\"wayland\"", "\"x11\"", "\"unknown\""];
        assert!(
            known.iter().any(|value| script.contains(value)),
            "unexpected session marker: {script}"
        );
    }
}
