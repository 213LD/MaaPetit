//! 桌面壳系统命令（包含 Tauri 生命周期与薄命令封装）

use log::info;
use std::sync::Arc;
use tauri::{Manager, State};

use maapetit_core::commands::{
    library_diagnostics::FailureNotice,
    system::{self as core_system, MouseHotkeyBinding},
    types::{MaaState, SystemInfo, WebView2DirInfo},
    update as core_update,
};
use maapetit_core::events::EventBus;

pub use maapetit_core::commands::system::{init_cli, maybe_run_maintenance_cli};

/// 退出或重启前的统一收尾：在核心清理之外一并销毁桌面悬浮窗。
///
/// 各子步骤均幂等，可安全在 `restart_app`、`restart_as_admin` 与 `RunEvent::Exit` 中重复调用。
pub fn cleanup_before_exit(app_handle: &tauri::AppHandle) {
    core_system::cleanup_core_before_exit(
        app_handle
            .try_state::<Arc<MaaState>>()
            .as_deref()
            .map(Arc::as_ref),
    );
    super::fishing_overlay::destroy_overlay(app_handle);
    super::debug_overlay::destroy_overlay(app_handle);
    // 放在最后：正常退出期间锁必须一直有效，否则收尾那几百毫秒里的第二次启动会真的多开。
    release_single_instance_lock(app_handle);
}

/// 幂等释放单实例锁：普通退出与 `restart_app` 在 `cleanup_before_exit` 末尾调用；
/// `restart_as_admin` 因已先拉起新进程并由 `--replace-pid` 交接，可在清理前提前放锁避免超时。
fn release_single_instance_lock(app_handle: &tauri::AppHandle) {
    if let Some(guard) = app_handle.try_state::<maapetit_core::single_instance::InstanceGuard>() {
        guard.release();
    }
}

/// 优雅重启应用：先清理 Agent 子进程并等待 Web 服务器关闭监听套接字，再拉起新进程。
#[tauri::command]
pub fn restart_app(
    app_handle: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    after_update: Option<bool>,
) -> Result<(), String> {
    if after_update == Some(true) {
        core_update::verify_update_restart(&state)?;
    }
    info!("restart_app: shutting down services before relaunch");
    cleanup_before_exit(&app_handle);
    // Windows 下传递当前 PID 给新进程做重启交接兜底（Unix 在多线程环境下不调用 set_var，且锁已同步释放）。
    #[cfg(windows)]
    std::env::set_var(
        maapetit_core::single_instance::REPLACE_PID_ENV,
        std::process::id().to_string(),
    );
    app_handle.restart();
}

/// 以管理员权限重启应用
#[tauri::command]
pub fn restart_as_admin(app_handle: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        use winsafe::co::{SEE_MASK, SW};
        use winsafe::{ShellExecuteEx, SHELLEXECUTEINFO};

        let exe_path = std::env::current_exe().map_err(|e| format!("获取程序路径失败: {}", e))?;

        let exe_path_str = exe_path.to_string_lossy().to_string();

        info!("restart_as_admin: restarting with admin privileges");

        let replace_params = format!(
            "{} {}",
            maapetit_core::single_instance::REPLACE_PID_ARG,
            std::process::id()
        );
        let result = ShellExecuteEx(&SHELLEXECUTEINFO {
            file: &exe_path_str,
            parameters: Some(&replace_params),
            verb: Option::from("runas"),
            show: SW::SHOWNORMAL,
            mask: SEE_MASK::NOASYNC | SEE_MASK::FLAG_NO_UI,
            ..Default::default()
        });

        // ShellExecuteEx 返回 Result：Ok 表示成功，Err 表示失败
        if let Err(e) = result {
            Err(format!("以管理员身份启动失败: 错误码 {}", e.raw()))
        } else {
            info!("restart_as_admin: new process started, exiting current");
            release_single_instance_lock(&app_handle);
            cleanup_before_exit(&app_handle);
            // 退出当前进程
            app_handle.exit(0);
            Ok(())
        }
    }

    #[cfg(not(windows))]
    {
        let _ = app_handle;
        Err("此功能仅在 Windows 上可用".to_string())
    }
}

/// 获取系统信息（携带 Tauri 桌面壳版本号）
#[tauri::command]
pub fn get_system_info() -> SystemInfo {
    core_system::get_system_info_with_runtime(tauri::VERSION.to_string())
}

// ============================================================================
// 薄 Tauri 命令封装（委托给 maapetit_core::commands::system）
// ============================================================================

#[tauri::command]
pub fn is_elevated() -> bool {
    core_system::is_elevated()
}

#[tauri::command]
pub fn is_workstation_locked() -> bool {
    core_system::is_workstation_locked()
}

#[tauri::command]
pub fn maa_set_save_draw(state: State<'_, Arc<MaaState>>, enabled: bool) -> Result<bool, String> {
    core_system::maa_set_save_draw_impl(&state, enabled)
}

#[tauri::command]
pub async fn run_and_wait(file_path: String) -> Result<i32, String> {
    core_system::run_and_wait(file_path).await
}

#[tauri::command]
pub fn is_process_running(program: String) -> bool {
    core_system::is_process_running(program)
}

#[tauri::command]
pub fn get_process_path_from_hwnd(hwnd: u64) -> Result<String, String> {
    core_system::get_process_path_from_hwnd(hwnd)
}

#[tauri::command]
pub fn set_pre_action_stop(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    stop: bool,
) -> Result<(), String> {
    core_system::set_pre_action_stop_impl(&state, instance_id, stop)
}

#[tauri::command]
pub async fn run_action(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    program: String,
    args: String,
    cwd: Option<String>,
    wait_for_exit: bool,
    use_cmd: Option<bool>,
) -> Result<i32, String> {
    core_system::run_action_impl(
        &state,
        instance_id,
        program,
        args,
        cwd,
        wait_for_exit,
        use_cmd,
    )
    .await
}

#[tauri::command]
pub async fn run_pretask(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
    cancel_on_stop: Option<bool>,
) -> Result<i32, String> {
    core_system::run_pretask_impl(&state, instance_id, program, args, cwd, cancel_on_stop).await
}

#[tauri::command]
pub async fn retry_load_maa_library(state: State<'_, Arc<MaaState>>) -> Result<String, String> {
    core_system::retry_load_maa_library_impl(&state)
}

#[tauri::command]
pub fn get_maa_library_failure(
    state: State<'_, Arc<MaaState>>,
) -> Result<Option<FailureNotice>, String> {
    core_system::get_maa_library_failure_impl(&state)
}

#[tauri::command]
pub fn check_vcredist_missing() -> bool {
    core_system::check_vcredist_missing()
}

#[tauri::command]
pub fn is_autostart() -> bool {
    core_system::is_autostart()
}

#[tauri::command]
pub fn get_start_instance() -> Option<String> {
    core_system::get_start_instance()
}

#[tauri::command]
pub fn has_quit_after_run_flag() -> bool {
    core_system::has_quit_after_run_flag()
}

#[tauri::command]
pub fn autostart_enable(suffix: Option<String>) -> Result<(), String> {
    core_system::autostart_enable(suffix)
}

#[tauri::command]
pub fn autostart_disable(suffix: Option<String>) -> Result<(), String> {
    core_system::autostart_disable(suffix)
}

#[tauri::command]
pub fn autostart_is_enabled(suffix: Option<String>) -> bool {
    core_system::autostart_is_enabled(suffix)
}

#[tauri::command]
pub fn get_arch() -> String {
    core_system::get_arch()
}

#[tauri::command]
pub fn get_os() -> String {
    core_system::get_os()
}

#[tauri::command]
pub async fn get_web_server_port() -> u16 {
    core_system::get_web_server_port().await
}

/// 查询实际监听状态和当前网卡，避免在主线程枚举网卡。
#[tauri::command]
pub async fn get_web_server_info() -> Result<maapetit_core::web_server::WebServerInfo, String> {
    core_system::get_web_server_info().await
}

#[tauri::command]
pub fn get_webview2_dir() -> WebView2DirInfo {
    core_system::get_webview2_dir()
}

#[tauri::command]
pub fn set_mouse_hotkeys(events: State<'_, Arc<EventBus>>, bindings: Vec<MouseHotkeyBinding>) {
    core_system::set_mouse_hotkeys_impl(events.inner().clone(), bindings);
}
