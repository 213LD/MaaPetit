//! Host identity, child process launch and mouse guard lifecycle.
mod mouse_guard;
mod process;

pub use process::check_process_running;

#[cfg(windows)]
pub use mouse_guard::{
    ensure_server_channel as ensure_mouse_guard_channel, is_armed as mouse_guard_is_armed,
    maybe_run_cli as run_mouse_guard_cli, shutdown_server as shutdown_mouse_guard,
};
use std::sync::OnceLock;

/// 运行时标识（由宿主在启动时注入，如 `Tauri/2.x.x`；无头模式下默认 `Headless`）。
static USER_AGENT_RUNTIME: OnceLock<Box<str>> = OnceLock::new();

/// 设置 `build_user_agent` 使用的运行时标识（仅首次调用生效）。
pub fn set_user_agent_runtime(runtime: impl Into<Box<str>>) {
    let _ = USER_AGENT_RUNTIME.set(runtime.into());
}

/// 获取当前宿主运行时版本标识（桌面壳下从 `Tauri/<version>` 提取版本号，无头模式下回退为 `headless`）。
pub fn runtime_version() -> String {
    match USER_AGENT_RUNTIME.get().map(AsRef::as_ref) {
        Some(runtime) => runtime.strip_prefix("Tauri/").unwrap_or(runtime).to_string(),
        None => "headless".to_string(),
    }
}

/// 构建 User-Agent 字符串
pub fn build_user_agent() -> String {
    let version = env!("CARGO_PKG_VERSION");
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let runtime = USER_AGENT_RUNTIME
        .get()
        .map(AsRef::as_ref)
        .unwrap_or("Headless");
    format!("MXU/{} ({}; {}) {}", version, os, arch, runtime)
}


/// 构建启动程序的 Command
///
/// - 子进程的 stdout/stderr 设为 null，避免继承父进程的标准流。
/// - 当 `use_cmd` 为 true 时（仅 Windows），通过 `cmd /c` 启动并设置
///   `CREATE_NO_WINDOW` 标志隐藏控制台窗口。
///
/// 注意：曾经使用 `CREATE_BREAKAWAY_FROM_JOB` 使子进程脱离父进程 Job 对象，
/// 但 Windows 计划任务创建的 Job 默认不允许 breakaway（未设置
/// `JOB_OBJECT_LIMIT_BREAKAWAY_OK`），导致 `CreateProcessW` 返回
/// `ERROR_ACCESS_DENIED (os error 5)`。
///
/// 手动启动 MXU 时，MXU 不在任何 Job Object 中，该标志没有 Job 可脱离，
/// 被 Windows 静默忽略，因此不会报错——但这只是巧合，不代表该标志真正生效。
/// 计划任务启动时，MXU 被关在限制性 Job 中，该标志才真正触发错误。
///
/// `cmd /c` 本身已改变了 PPID 链，进程树隔离目的已达成，因此移除该标志。
pub fn build_launch_command(
    program: &str,
    args: &[String],
    use_cmd: bool,
) -> std::process::Command {
    use std::process::Stdio;

    let mut cmd = if cfg!(target_os = "windows") && use_cmd {
        let mut c = std::process::Command::new("cmd.exe");
        c.arg("/c").arg(program);
        if !args.is_empty() {
            c.args(args);
        }
        c
    } else {
        let mut c = std::process::Command::new(program);
        if !args.is_empty() {
            c.args(args);
        }
        c
    };

    // 不继承父进程的标准流
    cmd.stdout(Stdio::null()).stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    if use_cmd {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}
