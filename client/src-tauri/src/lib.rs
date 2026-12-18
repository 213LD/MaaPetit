mod commands;
mod tray;

use maapetit_config::AppConfigState;
use maapetit_core as runtime;
pub use maapetit_core::{init_cli, is_elevated, maybe_run_maintenance_cli};
use maapetit_maa::MaaState;
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};

/// Tauri 桌面宿主事件接收器：将核心层 [`maapetit_maa::CoreEvent`] 桥接到原 Tauri 事件名与载荷。
struct TauriEventSink(tauri::AppHandle);

impl maapetit_maa::EventSink for TauriEventSink {
    fn emit(&self, event: &maapetit_maa::CoreEvent) -> bool {
        if let maapetit_maa::CoreEvent::StateChanged { instance_id, kind } = event {
            if let (Some(video), Some(maa)) = (
                self.0.try_state::<commands::task_video::VideoHub>(),
                self.0.try_state::<Arc<MaaState>>(),
            ) {
                video.on_state(&self.0, maa.inner(), instance_id, kind);
            }
        }
        if let maapetit_maa::CoreEvent::ConfigChanged { .. } = event {
            if let (Some(video), Some(config)) = (
                self.0.try_state::<commands::task_video::VideoHub>(),
                self.0.try_state::<Arc<AppConfigState>>(),
            ) {
                video.sync_dev_mode(config.snapshot().value["settings"]["devMode"] == true);
            }
        }
        let (event_name, result) = match event {
            maapetit_maa::CoreEvent::MaaCallback(event) => {
                ("maa-callback", self.0.emit("maa-callback", event))
            }
            maapetit_maa::CoreEvent::AgentOutput {
                instance_id,
                stream,
                line,
            } => (
                "maa-agent-output",
                self.0.emit(
                    "maa-agent-output",
                    maapetit_maa::AgentOutputEvent {
                        instance_id: instance_id.clone(),
                        stream: stream.clone(),
                        line: line.clone(),
                    },
                ),
            ),
            maapetit_maa::CoreEvent::AgentEvent(payload) => (
                "maa-agent-event",
                self.0.emit("maa-agent-event", payload.clone()),
            ),
            maapetit_maa::CoreEvent::ConfigChanged { revision, change } => (
                "config-changed-external",
                self.0.emit(
                    "config-changed-external",
                    serde_json::json!({"revision":revision,"change":change}),
                ),
            ),
            maapetit_maa::CoreEvent::StateChanged { instance_id, kind } => (
                "state-changed",
                self.0.emit(
                    "state-changed",
                    maapetit_maa::StateChangedEvent {
                        instance_id: instance_id.clone(),
                        kind: kind.clone(),
                    },
                ),
            ),
            maapetit_maa::CoreEvent::ExitAfterRun { instance_id } => {
                log::info!("Exiting after {instance_id} settled");
                self.0.exit(0);
                return true;
            }
            maapetit_maa::CoreEvent::FishingStatsChanged => (
                "fishing-stats-changed",
                self.0.emit("fishing-stats-changed", ()),
            ),
            maapetit_maa::CoreEvent::HarvestStatsChanged => (
                "harvest-stats-changed",
                self.0.emit("harvest-stats-changed", ()),
            ),
            maapetit_maa::CoreEvent::RedeemCodesChanged => (
                "redeem-codes-changed",
                self.0.emit("redeem-codes-changed", ()),
            ),
            maapetit_maa::CoreEvent::IntegrityChanged => (
                "integrity-changed",
                self.0.emit("integrity-changed", ()),
            ),
            maapetit_maa::CoreEvent::MouseHotkey { action } => (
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
    let instance_guard = match maapetit_storage::get_app_data_dir() {
        Ok(data_dir) => match maapetit_core::single_instance::acquire(
            &data_dir,
            runtime::is_autostart(),
        ) {
            maapetit_core::single_instance::AcquireOutcome::Acquired(guard) => Some(guard),
            maapetit_core::single_instance::AcquireOutcome::HandedOff => std::process::exit(0),
        },
        Err(_) => None,
    };

    // 日志目录：exe 目录/debug/logs（与前端日志同目录）
    let logs_dir = maapetit_storage::get_logs_dir();

    // 确保日志目录存在
    let _ = std::fs::create_dir_all(&logs_dir);

    // 自动迁移旧版注册表自启动到任务计划程序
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
            maapetit_platform::set_user_agent_runtime(format!("Tauri/{}", tauri::VERSION));

            // 创建 MaaState 并注册为 Tauri 管理状态
            let maa_state = Arc::new(MaaState::default());

            // 创建 AppConfigState：加载 interface.json 和配置文件
            let base = maapetit_storage::get_exe_directory()?;
            let data_dir = maapetit_storage::get_app_data_dir()?;
            // Elevation launches before shutdown (UAC can fail). Tauri relaunches
            // after draining services, just before the old process exits.
            let timeout = if init_cli().wait_for_host {
                std::time::Duration::from_secs(20)
            } else {
                std::time::Duration::from_secs(1)
            };
            let app_config = match AppConfigState::acquire_with_timeout(&base, &data_dir, timeout) {
                Ok(config) => Arc::new(config),
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    log::warn!("{err}");
                    #[cfg(windows)]
                    if !runtime::is_autostart() {
                        use winsafe::{co::MB, prelude::*, HWND};
                        let _ = HWND::NULL.MessageBox(
                            "此目录已有 MaaPetit 服务在运行。请先退出 maapetitd 或其他正在使用此目录的实例，再打开桌面端。\n\nAnother MaaPetit host is using this directory. Stop it before opening the desktop app.",
                            "MaaPetit",
                            MB::OK | MB::ICONWARNING,
                        );
                    }
                    app.handle().exit(0);
                    return Ok(());
                }
                Err(err) => return Err(err.into()),
            };

            // 创建统一领域事件总线（容量 256，同时桥接 Tauri WebView 与 WebSocket 客户端）
            let events = Arc::new(maapetit_maa::EventBus::with_sink(
                256,
                Arc::new(TauriEventSink(app.handle().clone())),
            ));

            // 把旧版 XOR+Base64 的 CDK / GitHub PAT 迁移到系统凭据库。
            // 迁移失败不会阻止启动，也不会删除旧字段（可回滚）。
            #[cfg(windows)]
            runtime::migrate_legacy_autostart(app_config.loaded_project_name());
            app.manage(Arc::new(commands::minimap::MinimapState::default()));
            match maapetit_config::migrate_legacy_at_startup(&app_config, &data_dir) {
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
            // 尽早初始化遥测，使后续启动流程中的崩溃也能上报
            maapetit_telemetry::init_at_startup(&app_config);

            // 先注册共享状态，再启动依赖这些状态的后台任务，避免启动竞态
            app.manage(commands::task_video::VideoHub::load(
                app_config.snapshot().value["settings"]["devMode"] == true,
            ));
            app.manage(events.clone());
            app.manage(app_config.clone());
            let aggregator = Arc::new(
                maapetit_aggregator::AggregatorState::new(
                    maapetit_storage::get_app_data_dir()
                        .ok()
                        .map(|d| d.join("cache").join("aggregator")),
                )
                .map_err(std::io::Error::other)?,
            );
            app.manage(aggregator.clone());

            let settings = maapetit_web::WebSettings::desktop(&app_config.snapshot().value);
            let server = if settings.enabled {
                tauri::async_runtime::block_on(async {
                    match maapetit_web::WebServer::bind(
                        settings,
                        true,
                        app_config.clone(),
                        maa_state.clone(),
                        events.clone(),
                        aggregator.clone(),
                    )
                    .await
                    {
                        Ok(server) => Some(server.spawn()),
                        Err(err) => {
                            log::error!("Web service unavailable: {err}");
                            None
                        }
                    }
                })
            } else {
                None
            };
            if let Some(handle) = &server {
                let restart = handle.restart_requested();
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    restart.await;
                    tauri::async_runtime::spawn_blocking(move || {
                        commands::system::relaunch(&app_handle);
                    });
                });
            }
            app.manage(std::sync::Mutex::new(server));

            // 启动时异步清理 cache/old 目录（更新残留的旧文件），不阻塞应用启动
            if let Ok(data_dir) = runtime::get_data_dir() {
                let old_dir = std::path::Path::new(&data_dir).join("cache").join("old");
                if old_dir.exists() {
                    std::thread::spawn(move || {
                        let (deleted, failed) = maapetit_update::cleanup_dir_contents(&old_dir);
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
            if let Err(error) = maa_state.library.load(None) {
                log::error!("MaaFramework startup initialization failed: {}", error);
            }

            // Install the clock before constructing any WebView. A reload never relaunches work.
            let autostart = runtime::is_autostart();
            let requested = autostart.then(runtime::get_start_instance).flatten();
            let startup = maapetit_app::schedule::startup(
                &app_config.snapshot().value,
                autostart,
                requested.as_deref(),
            );
            app.manage(startup.clone());
            let quit = runtime::has_quit_after_run_flag();
            let app_handle = app.handle().clone();
            let clock = tauri::async_runtime::spawn(maapetit_app::unattended(
                app_config.clone(),
                maa_state.clone(),
                events.clone(),
                startup,
                move || {
                    if quit {
                        app_handle.exit(0);
                    }
                },
            ));
            app.manage(std::sync::OnceLock::from(clock));
            // QQ 指令网关：有已配置的 QQ 机器人渠道时自动连 QQ 网关收私聊指令
            let qq_handle = app.handle().clone();
            let qq_start: maapetit_app::bot::StartNotifier = Arc::new(move |instance_id, request_id| {
                qq_handle
                    .emit(
                        "qq-command-start",
                        serde_json::json!({ "instanceId": instance_id, "requestId": request_id }),
                    )
                    .is_ok()
            });
            let qq_stats_handle = app.handle().clone();
            let qq_stats: maapetit_app::bot::StatNotifier =
                Arc::new(move |kind, request_id| {
                    qq_stats_handle
                        .emit(
                            "qq-stats-request",
                            serde_json::json!({ "kind": kind, "requestId": request_id }),
                        )
                        .is_ok()
                });
            tauri::async_runtime::spawn(maapetit_app::bot::run_qq(
                app_config.clone(),
                maa_state.clone(),
                qq_start.clone(),
                qq_stats.clone(),
            ));
            tauri::async_runtime::spawn(maapetit_app::bot::run_weixin(
                app_config.clone(),
                maa_state.clone(),
                qq_start,
                qq_stats,
            ));
            app.manage(maa_state);
            if let Err(err) = app
                .state::<commands::task_video::VideoHub>()
                .show_if_idle(app.handle())
            {
                log::warn!("Could not open the task preview: {err}");
            }

            // 启动时异步执行两段式完整性校验（先 Fast 秒出结果，再后台 Full 全量校验），不阻塞窗口创建
            let integrity_events = events.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let report = runtime::integrity::run_startup_check(&integrity_events);
                log::info!("Startup integrity check: {}", report.summary());
            });

            // 创建主窗口前清理可重建的 WebView2 磁盘缓存（此时 WebView2 尚未锁定文件）
            if let Ok(data_dir) = maapetit_storage::get_app_data_dir() {
                let stats = runtime::run_pre_window_cleanup(&data_dir);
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
                    let log_stats = runtime::enforce_log_size_budgets_at(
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
                    log::info!("WebView session marker injected: {}", detect_session_type());
                    builder = builder.initialization_script(&session_json);
                }

                #[cfg(target_os = "windows")]
                {
                    if let Ok(data_dir) = maapetit_storage::get_app_data_dir() {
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
        .invoke_handler(commands::handler())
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
                // 窗口销毁时清理所有 agent 子进程与悬浮窗。
                // 注意「最小化到托盘」只隐藏主窗口，不会触发 Destroyed，小地图得以保留。
                tauri::WindowEvent::Destroyed => {
                    commands::window_pin::reset(window.app_handle());
                    commands::overlay::close(window.app_handle());
                    commands::minimap::shutdown(window.app_handle());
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
