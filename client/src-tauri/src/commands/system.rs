//! 桌面壳系统命令（包含 Tauri 生命周期与薄命令封装）

use log::info;
use std::sync::Arc;
use tauri::{Manager, State};

use maapetit_core::{self as runtime, MouseHotkeyBinding, SystemInfo, WebView2DirInfo};
use maapetit_maa::{EventBus, FailureNotice, MaaState};

/// The desktop owns at most one serving task.
type Web = std::sync::Mutex<Option<maapetit_web::ServerHandle>>;

fn listener(state: &Web) -> Option<(u16, bool)> {
    state.lock().ok()?.as_ref()?.listener()
}

/// 退出或重启前的统一收尾：在核心清理之外一并销毁桌面悬浮窗。
///
/// 各子步骤均幂等，可安全在 `restart_app`、`restart_as_admin` 与 `RunEvent::Exit` 中重复调用。
pub fn cleanup_before_exit(app_handle: &tauri::AppHandle) {
    if let Some(server) = app_handle
        .try_state::<Web>()
        .and_then(|web| web.lock().ok()?.take())
    {
        if let Err(error) = tauri::async_runtime::block_on(server.stop()) {
            log::error!("Web shutdown: {error}");
        }
    }
    if let Some(task) =
        app_handle.try_state::<std::sync::OnceLock<tauri::async_runtime::JoinHandle<()>>>()
    {
        if let Some(handle) = task.get() {
            handle.abort();
        }
    }
    if let Some(state) = app_handle.try_state::<Arc<MaaState>>() {
        tauri::async_runtime::block_on(maapetit_app::shutdown(&state));
    }
    runtime::cleanup_core_before_exit(
        app_handle
            .try_state::<Arc<MaaState>>()
            .as_deref()
            .map(Arc::as_ref),
    );
    super::overlay::close(app_handle);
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
        maapetit_maa::verify_update_restart(&state)?;
    }
    relaunch(&app_handle)
}

pub(crate) fn relaunch(app_handle: &tauri::AppHandle) -> ! {
    info!("Shutting down services before relaunch");
    cleanup_before_exit(app_handle);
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
            "--wait-for-host {} {}",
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
    runtime::get_system_info_with_runtime(tauri::VERSION.to_string())
}

// ============================================================================
// 薄 Tauri 命令封装（委托给 maapetit_core）
// ============================================================================

#[tauri::command]
pub fn is_elevated() -> bool {
    runtime::is_elevated()
}

#[tauri::command]
pub fn is_workstation_locked() -> bool {
    runtime::is_workstation_locked()
}

#[tauri::command]
pub fn maa_set_save_draw(state: State<'_, Arc<MaaState>>, enabled: bool) -> Result<bool, String> {
    state.library.set_save_draw(enabled)
}

#[tauri::command]
pub async fn run_and_wait(file_path: String) -> Result<i32, String> {
    runtime::run_and_wait(file_path).await
}

#[tauri::command]
pub fn is_process_running(program: String) -> bool {
    maapetit_platform::check_process_running(&program)
}

#[tauri::command]
pub fn get_process_path_from_hwnd(hwnd: u64) -> Result<String, String> {
    runtime::get_process_path_from_hwnd(hwnd)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn run_action(
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    run_id: String,
    program: String,
    args: String,
    cwd: Option<String>,
    wait_for_exit: bool,
    use_cmd: Option<bool>,
) -> Result<i32, String> {
    runtime::run_action(
        state.preparation_signal(&instance_id, &run_id)?,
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
    run_id: String,
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
    cancel_on_stop: Option<bool>,
) -> Result<i32, String> {
    runtime::run_pretask(
        state.preparation_signal(&instance_id, &run_id)?,
        instance_id,
        program,
        args,
        cwd,
        cancel_on_stop,
    )
    .await
}

#[tauri::command]
pub async fn retry_load_maa_library(state: State<'_, Arc<MaaState>>) -> Result<String, String> {
    info!("retry_load_maa_library");
    state.library.load(None)
}

#[tauri::command]
pub fn get_maa_library_failure(
    state: State<'_, Arc<MaaState>>,
) -> Result<Option<FailureNotice>, String> {
    state.library.failure_notice()
}

#[tauri::command]
pub fn check_vcredist_missing() -> bool {
    maapetit_maa::check_vcredist_missing()
}

#[tauri::command]
pub fn is_autostart() -> bool {
    runtime::is_autostart()
}

#[tauri::command]
pub fn get_start_instance(target: State<'_, Option<Box<str>>>) -> Option<Box<str>> {
    target.inner().clone()
}

#[tauri::command]
pub fn has_quit_after_run_flag() -> bool {
    runtime::has_quit_after_run_flag()
}

#[tauri::command]
pub fn autostart_enable(suffix: Option<String>) -> Result<(), String> {
    runtime::autostart_enable(suffix)
}

#[tauri::command]
pub fn autostart_disable(suffix: Option<String>) -> Result<(), String> {
    runtime::autostart_disable(suffix)
}

#[tauri::command]
pub fn autostart_is_enabled(suffix: Option<String>) -> bool {
    runtime::autostart_is_enabled(suffix)
}

#[tauri::command]
pub fn get_arch() -> String {
    runtime::get_arch()
}

#[tauri::command]
pub fn get_os() -> String {
    runtime::get_os()
}

#[tauri::command]
pub fn get_web_server_port(web: State<'_, Web>) -> u16 {
    listener(&web).map_or(0, |v| v.0)
}

/// 查询实际监听状态和当前网卡，避免在主线程枚举网卡。
#[tauri::command]
pub async fn get_web_server_info(
    web: State<'_, Web>,
) -> Result<maapetit_web::WebServerInfo, String> {
    let addr = listener(&web);
    tauri::async_runtime::spawn_blocking(move || maapetit_web::web_server_info(addr))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_webview2_dir() -> WebView2DirInfo {
    runtime::get_webview2_dir()
}

#[tauri::command]
pub fn set_mouse_hotkeys(events: State<'_, Arc<EventBus>>, bindings: Vec<MouseHotkeyBinding>) {
    runtime::set_mouse_hotkeys(events.inner().clone(), bindings);
}

/// Issue a single-use pairing code from the desktop only.
#[tauri::command]
pub fn pair_web(web: State<'_, Web>) -> Result<String, String> {
    web.lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .map(|s| s.pair())
        .ok_or_else(|| "Web server stopped".into())
}

/// Active paired browsers for the local settings page.
#[tauri::command]
pub fn web_sessions(web: State<'_, Web>) -> Result<maapetit_web::SessionSnapshot, String> {
    Ok(web
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .map(|server| server.sessions())
        .unwrap_or_default())
}

/// Revoke without disclosing a session cookie through IPC.
#[tauri::command]
pub fn revoke_session(web: State<'_, Web>, id: String) -> Result<(), String> {
    if let Some(server) = web.lock().map_err(|e| e.to_string())?.as_ref() {
        server.revoke(&id).map_err(|e| e.to_string())?;
    }
    Ok(())
}
