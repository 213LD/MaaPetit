//! 系统相关命令
//!
//! 提供权限检查、系统信息查询、全局选项设置等功能

use super::types::MaaState;
use super::types::SystemInfo;
use super::types::WebView2DirInfo;
use crate::events::EventBus;
use clap::Parser;
use log::info;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use log::warn;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::time::sleep;

/// 拒绝盘符根、UNC 根、相对路径与含 `.`/`..` 的路径，避免维护 CLI 把整盘 MXU* 项当成“当前安装”。
fn is_unsafe_install_dir(path: &Path) -> bool {
    use std::path::Component;
    if !path.is_absolute() {
        return true;
    }
    let mut has_normal = false;
    for component in path.components() {
        match component {
            Component::Normal(_) => has_normal = true,
            Component::CurDir | Component::ParentDir => return true,
            Component::Prefix(_) | Component::RootDir => {}
        }
    }
    !has_normal
}

/// 维护 CLI 的诊断输出。
///
/// Windows release 构建是 windows_subsystem = "windows"，没有控制台；
/// eprintln! 在 stderr 写入失败时会 panic，从而中断卸载清理。
/// 这里显式忽略写入错误，保证清理流程始终执行完毕。
macro_rules! maintenance_note {
    ($($arg:tt)*) => {{
        use std::io::Write;
        let _ = writeln!(std::io::stderr(), $($arg)*);
    }};
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 标记是否检测到可能缺少 VC++ 运行库
static VCREDIST_MISSING: AtomicBool = AtomicBool::new(false);

/// 设置 VC++ 运行库缺失标记 (供内部调用)
pub fn set_vcredist_missing(missing: bool) {
    VCREDIST_MISSING.store(missing, Ordering::SeqCst);
}

static CLI: OnceLock<Cli> = OnceLock::new();

#[derive(Parser)]
#[command(
    disable_help_flag = true,
    disable_version_flag = true,
    disable_help_subcommand = true,
    ignore_errors = true
)]
pub struct Cli {
    #[arg(long)]
    pub autostart: bool,
    #[arg(short = 'h', long)]
    pub help: bool,
    #[arg(short = 'i', long = "instance")]
    pub instance: Option<String>,
    #[arg(short = 'q', long = "quit-after-run")]
    pub quit_after_run: bool,
    #[arg(long = "replace-pid", hide = true)]
    pub replace_pid: Option<u32>,
}

pub fn init_cli() -> &'static Cli {
    CLI.get_or_init(|| {
        let cli = Cli::parse();
        if cli.help {
            #[cfg(windows)]
            let attach = winsafe::AttachConsole(winsafe::PidParent::Parent);

            print!("{}", get_cli_help_text());

            use std::io::Write;
            let _ = std::io::stdout().flush();

            #[cfg(windows)]
            if attach.is_ok() {
                let _ = winsafe::FreeConsole();
            };

            std::process::exit(0);
        }
        cli
    })
}

fn get_cli_help_text() -> String {
    let exe_name = std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "mxu".to_string());

    format!(
        "\
MXU 命令行参数

用法:
  {exe_name} [参数]

参数:
  -h, --help
      显示本帮助并退出

  --autostart
      以开机自启动模式运行，并触发自动执行逻辑
      通常由 MXU 创建的系统自启动任务自动传入

  -i, --instance <实例名>
      指定自动执行时使用的实例名
      仅在 --autostart 模式下生效
      也支持 -i=<实例名> 与 --instance=<实例名> 写法

  -q, --quit-after-run
      当本次启动实际触发自动执行后，在任务完成时自动退出

示例:
  {exe_name} --autostart --instance \"日常任务\"
  {exe_name} --autostart -i \"日常任务\" --quit-after-run
"
    )
}

const EXIT_OK: i32 = 0;
const EXIT_RUNTIME_ERROR: i32 = 1;
#[cfg_attr(not(windows), allow(dead_code))]
const EXIT_ELEVATION_SKIPPED: i32 = 2;
const EXIT_CLI_USAGE: i32 = 64;

const MAINTENANCE_FLAGS: &[&str] = &[
    "--uninstall-cleanup",
    "--delete-schtasks-elevated",
    "--clear-credentials",
];

#[derive(Debug, Parser)]
#[command(
    name = "MaaPetit",
    about = "MaaPetit maintenance CLI (uninstall cleanup & credential management)"
)]
struct MaintenanceCli {
    /// Clean up autostart Run keys, scheduled tasks, and optionally credentials for an installation directory
    #[arg(long)]
    uninstall_cleanup: bool,

    /// Internal elevated sub-mode: delete scheduled tasks belonging to --install-dir
    #[arg(long)]
    delete_schtasks_elevated: bool,

    /// Clear OS credential store entries (all entries standalone, or scoped to --project)
    #[arg(long)]
    clear_credentials: bool,

    /// Target installation directory (required for --uninstall-cleanup and --delete-schtasks-elevated)
    #[arg(long)]
    install_dir: Option<PathBuf>,

    /// Explicit project name fallback for credential cleanup
    #[arg(long)]
    project: Option<String>,

    /// Skip UAC elevation when scheduled tasks require admin privileges (returns exit code 2 if tasks exist)
    #[arg(long)]
    no_elevation: bool,
}

fn has_maintenance_flag(args: &[OsString]) -> bool {
    args.iter().skip(1).any(|arg| {
        let s = arg.to_string_lossy();
        MAINTENANCE_FLAGS.iter().any(|flag| {
            s == *flag || (s.starts_with(flag) && s.as_bytes().get(flag.len()) == Some(&b'='))
        })
    })
}

/// 跨平台维护 CLI 入口（在 `init_cli()` 与 GUI/WebView2 初始化之前调用）。
///
/// 仅当命令行包含维护白名单标志时才接管解析与执行，返回 `Some(exit_code)`；
/// 普通 GUI 启动参数（含 `--autostart`、`-i`、`-q`、`-h`）直接返回 `None`。
pub fn maybe_run_maintenance_cli() -> Option<i32> {
    let args: Vec<OsString> = std::env::args_os().collect();
    maybe_run_maintenance_cli_from_args(&args)
}

fn maybe_run_maintenance_cli_from_args(args: &[OsString]) -> Option<i32> {
    if !has_maintenance_flag(args) {
        return None;
    }

    let cli = match MaintenanceCli::try_parse_from(args) {
        Ok(parsed) => parsed,
        Err(err) => {
            use clap::error::ErrorKind;
            if matches!(
                err.kind(),
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
            ) {
                let _ = err.print();
                return Some(EXIT_OK);
            }
            maintenance_note!("{err}");
            return Some(EXIT_CLI_USAGE);
        }
    };

    Some(execute_maintenance_cli(&cli))
}

fn resolve_uninstall_project_name(install_dir: &Path, cli_project: Option<&str>) -> Option<String> {
    if let Some(name) = super::app_config::read_interface_project_name(install_dir) {
        return Some(name);
    }
    cli_project
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn execute_maintenance_cli(cli: &MaintenanceCli) -> i32 {
    if cli.uninstall_cleanup && cli.delete_schtasks_elevated {
        maintenance_note!("--uninstall-cleanup and --delete-schtasks-elevated cannot be used together");
        return EXIT_CLI_USAGE;
    }

    if cli.delete_schtasks_elevated {
        if cli.clear_credentials {
            maintenance_note!("--delete-schtasks-elevated cannot be combined with --clear-credentials");
            return EXIT_CLI_USAGE;
        }
        let Some(install_dir) = cli
            .install_dir
            .as_deref()
            .filter(|p| !p.as_os_str().is_empty())
        else {
            maintenance_note!("--delete-schtasks-elevated requires a non-empty --install-dir");
            return EXIT_CLI_USAGE;
        };
        if is_unsafe_install_dir(install_dir) {
            maintenance_note!(
                "--delete-schtasks-elevated requires a valid non-root absolute --install-dir"
            );
            return EXIT_CLI_USAGE;
        }
        return run_delete_schtasks_elevated(install_dir);
    }

    if cli.uninstall_cleanup {
        let Some(install_dir) = cli
            .install_dir
            .as_deref()
            .filter(|p| !p.as_os_str().is_empty())
        else {
            maintenance_note!("--uninstall-cleanup requires a non-empty --install-dir");
            return EXIT_CLI_USAGE;
        };
        if is_unsafe_install_dir(install_dir) {
            maintenance_note!(
                "--uninstall-cleanup requires a valid non-root absolute --install-dir"
            );
            return EXIT_CLI_USAGE;
        }
        return run_uninstall_cleanup(
            install_dir,
            cli.project.as_deref(),
            cli.clear_credentials,
            cli.no_elevation,
        );
    }

    if cli.clear_credentials {
        if let Some(raw) = cli.project.as_deref() {
            let project = raw.trim();
            if project.is_empty() {
                maintenance_note!(
                    "--clear-credentials received an empty --project; refusing to clear every project"
                );
                return EXIT_CLI_USAGE;
            }
            return run_clear_credentials(Some(project));
        }
        if let Some(install_dir) = cli.install_dir.as_deref() {
            if install_dir.to_string_lossy().trim().is_empty() || is_unsafe_install_dir(install_dir)
            {
                maintenance_note!(
                    "--clear-credentials requires a valid non-root absolute --install-dir"
                );
                return EXIT_CLI_USAGE;
            }
            let Some(project) = resolve_uninstall_project_name(install_dir, None) else {
                maintenance_note!(
                    "--clear-credentials could not determine the project from interface.json; pass --project explicitly"
                );
                return EXIT_CLI_USAGE;
            };
            return run_clear_credentials(Some(&project));
        }
        return run_clear_credentials(None);
    }

    EXIT_CLI_USAGE
}

fn run_clear_credentials(project: Option<&str>) -> i32 {
    match super::credential::clear_os_credentials(project) {
        Ok(report) => {
            maintenance_note!(
                "Cleared {} enumerated and {} fallback credential entries",
                report.enumerated_deleted.len(),
                report.fallback_attempted.len()
            );
            EXIT_OK
        }
        Err(err) => {
            maintenance_note!("Failed to clear credentials: {err}");
            EXIT_RUNTIME_ERROR
        }
    }
}

fn run_uninstall_cleanup(
    install_dir: &Path,
    cli_project: Option<&str>,
    clear_credentials: bool,
    no_elevation: bool,
) -> i32 {
    let mut exit_code = EXIT_OK;

    #[cfg(windows)]
    {
        let install_dir_str = install_dir.to_string_lossy();
        if let Err(err) = cleanup_hkcu_run_keys_for_install_dir(&install_dir_str) {
            maintenance_note!("Failed to clean HKCU Run keys: {err}");
            exit_code = EXIT_RUNTIME_ERROR;
        }

        match cleanup_schtasks_for_uninstall(install_dir, no_elevation) {
            Ok(EXIT_OK) => {}
            Ok(EXIT_ELEVATION_SKIPPED) => {
                if exit_code == EXIT_OK {
                    exit_code = EXIT_ELEVATION_SKIPPED;
                }
            }
            Ok(other) => {
                if exit_code == EXIT_OK {
                    exit_code = other;
                }
            }
            Err(err) => {
                maintenance_note!("Failed to clean scheduled tasks: {err}");
                exit_code = EXIT_RUNTIME_ERROR;
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = no_elevation;
    }

    if clear_credentials {
        match resolve_uninstall_project_name(install_dir, cli_project) {
            Some(project) => {
                if let Err(err) = super::credential::clear_os_credentials(Some(&project)) {
                    maintenance_note!("Failed to clear credentials for project '{project}': {err}");
                    exit_code = EXIT_RUNTIME_ERROR;
                }
            }
            None => {
                maintenance_note!(
                    "Warning: skipping credential cleanup because project name could not be determined from interface.json or --project"
                );
                exit_code = EXIT_RUNTIME_ERROR;
            }
        }
    }

    exit_code
}

fn run_delete_schtasks_elevated(install_dir: &Path) -> i32 {
    #[cfg(windows)]
    {
        let install_dir_str = install_dir.to_string_lossy();
        match delete_owned_mxu_tasks(&install_dir_str) {
            Ok(_) => EXIT_OK,
            Err(err) => {
                maintenance_note!("Failed to delete scheduled tasks: {err}");
                EXIT_RUNTIME_ERROR
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = install_dir;
        EXIT_OK
    }
}

/// 统一生成自启动计划任务名：空或空白后缀回退 `"MXU"`，否则 `"MXU-<trimmed>"`。
#[cfg_attr(not(windows), allow(dead_code))]
fn autostart_task_name(suffix: Option<&str>) -> String {
    match suffix.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => format!("MXU-{name}"),
        None => "MXU".to_string(),
    }
}

/// 判断注册表 Run 值名或计划任务名是否属于 MXU 命名空间（`MXU` 或 `MXU-*`，大小写不敏感）。
#[cfg_attr(not(windows), allow(dead_code))]
fn is_mxu_autostart_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower == "mxu" || lower.starts_with("mxu-")
}

/// 规范化 Windows 路径（剥离外层双引号、`\\?\` 前缀、统一 `\` 分隔符、去冗余尾部 `\`、转小写）。
#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_windows_path(raw: &str) -> String {
    let mut s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        s = &s[1..s.len() - 1];
        s = s.trim();
    }
    if s.is_empty() {
        return String::new();
    }
    let normalized_slash = s.replace('/', "\\");
    let stripped = if let Some(rest) = normalized_slash
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| normalized_slash.strip_prefix(r"\\?\unc\"))
    {
        format!(r"\\{rest}")
    } else if let Some(rest) = normalized_slash.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        normalized_slash
    };

    let mut out = stripped;
    while out.ends_with('\\') {
        // 保留盘符根目录如 C:\
        let bytes = out.as_bytes();
        if bytes.len() == 3 && bytes[1] == b':' && bytes[2] == b'\\' {
            break;
        }
        out.pop();
    }
    out.to_ascii_lowercase()
}

/// 从命令行字符串（如 `"C:\Program Files\MaaPetit\MaaPetit.exe" --autostart`）中提取可执行文件路径。
#[cfg_attr(not(windows), allow(dead_code))]
fn extract_executable_from_command(cmd: &str) -> String {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(after_quote) = trimmed.strip_prefix('"') {
        if let Some(end_idx) = after_quote.find('"') {
            return after_quote[..end_idx].to_string();
        }
        return after_quote.to_string();
    }

    // 未加引号时：优先定位 `.exe` 边界（兼容含空格的未加引号安装目录）
    let lower = trimmed.to_ascii_lowercase();
    let mut search_start = 0;
    while let Some(rel) = lower[search_start..].find(".exe") {
        let end = search_start + rel + 4;
        let next_byte = trimmed.as_bytes().get(end);
        if next_byte.is_none() || next_byte.is_some_and(|b| b.is_ascii_whitespace()) {
            return trimmed[..end].to_string();
        }
        search_start = end;
    }

    trimmed
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_string()
}

/// 严格按目录边界判断候选路径是否归属于 `install_dir`（防止 `C:\MaaPetit` 误匹配 `C:\MaaPetit2`）。
#[cfg_attr(not(windows), allow(dead_code))]
fn path_belongs_to_install_dir(candidate_path: &str, install_dir: &str) -> bool {
    let cand = normalize_windows_path(candidate_path);
    let dir = normalize_windows_path(install_dir);
    if cand.is_empty() || dir.is_empty() {
        return false;
    }
    if cand == dir {
        return true;
    }
    if dir.ends_with('\\') {
        cand.starts_with(&dir)
    } else {
        cand.starts_with(&dir) && cand.as_bytes().get(dir.len()) == Some(&b'\\')
    }
}

/// 解码 XML 常见实体（命名实体与十进制/十六进制数字字符引用）。
#[cfg_attr(not(windows), allow(dead_code))]
fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        if let Some(semi_idx) = after_amp.find(';') {
            let entity = &after_amp[..semi_idx];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after_amp[semi_idx + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after_amp;
    }
    out.push_str(rest);
    out
}

/// 从任务计划程序导出的 XML 中提取所有 `<Command>...</Command>` 文本并解码 XML 实体。
#[cfg_attr(not(windows), allow(dead_code))]
fn extract_xml_commands(xml: &str) -> Vec<String> {
    let Ok(re) = regex::Regex::new(r"(?is)<\s*(?:[A-Za-z0-9_]+:)?Command\b[^>]*>(.*?)</\s*(?:[A-Za-z0-9_]+:)?Command\s*>") else {
        return Vec::new();
    };
    re.captures_iter(xml)
        .filter_map(|cap| cap.get(1).map(|m| decode_xml_entities(m.as_str().trim())))
        .filter(|s| !s.is_empty())
        .collect()
}

/// 按 Windows `CommandLineToArgvW` 规则对单个参数加引号转义（含引号前及末尾连续 `\` 翻倍）。
#[cfg_attr(not(windows), allow(dead_code))]
fn quote_windows_arg(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => {
                backslashes += 1;
            }
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                backslashes = 0;
                out.push('"');
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
struct TaskMigrationSnapshot {
    enabled: bool,
    has_interactive: bool,
    has_delay_30s: bool,
    points_to_current_exe: bool,
    points_to_current_dir: bool,
    target_exe_missing_on_disk: bool,
}

/// 判断是否应将旧版 `MXU` 任务迁移至 `MXU-<project>`（防便携版劫持健康主安装）。
#[cfg_attr(not(windows), allow(dead_code))]
fn should_migrate_legacy_mxu_task(
    target_name: &str,
    legacy: Option<&TaskMigrationSnapshot>,
    target: Option<&TaskMigrationSnapshot>,
) -> bool {
    if target_name == "MXU" {
        return false;
    }
    let Some(legacy) = legacy else {
        return false;
    };
    if !legacy.enabled {
        return false;
    }
    if !(legacy.points_to_current_dir || legacy.target_exe_missing_on_disk) {
        return false;
    }
    match target {
        None => true,
        Some(existing) => existing.points_to_current_exe || existing.target_exe_missing_on_disk,
    }
}

/// 判断既有目标自启任务是否需要刷新配置（绝不静默劫持健康的其他安装目录任务）。
#[cfg_attr(not(windows), allow(dead_code))]
fn should_refresh_target_task(target: Option<&TaskMigrationSnapshot>) -> bool {
    let Some(target) = target else {
        return false;
    };
    if !target.enabled {
        return false;
    }
    if target.target_exe_missing_on_disk {
        return true;
    }
    target.points_to_current_exe && !(target.has_interactive && target.has_delay_30s)
}

#[cfg(windows)]
struct ComGuard {
    should_uninit: bool,
}

#[cfg(windows)]
impl ComGuard {
    fn init() -> Result<Self, String> {
        use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};

        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self {
                should_uninit: true,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            Ok(Self {
                should_uninit: false,
            })
        } else {
            Err(format!("CoInitializeEx failed: {hr:?}"))
        }
    }
}

#[cfg(windows)]
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                windows::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

#[cfg(windows)]
struct TaskRootFolder {
    // Field order guarantees `root` is released BEFORE `_com` calls `CoUninitialize`.
    root: windows::Win32::System::TaskScheduler::ITaskFolder,
    _com: ComGuard,
}

#[cfg(windows)]
fn connect_task_root_folder() -> Result<TaskRootFolder, String> {
    use windows::core::BSTR;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::System::TaskScheduler::{ITaskService, TaskScheduler};
    use windows::Win32::System::Variant::VARIANT;

    let com = ComGuard::init()?;
    let service: ITaskService =
        unsafe { CoCreateInstance(&TaskScheduler, None, CLSCTX_INPROC_SERVER) }
            .map_err(|e| format!("CoCreateInstance(TaskScheduler) failed: {e}"))?;
    let empty = VARIANT::default();
    unsafe { service.Connect(&empty, &empty, &empty, &empty) }
        .map_err(|e| format!("ITaskService::Connect failed: {e}"))?;
    let root = unsafe { service.GetFolder(&BSTR::from("\\")) }
        .map_err(|e| format!("ITaskService::GetFolder(\\) failed: {e}"))?;
    Ok(TaskRootFolder { root, _com: com })
}

#[cfg(windows)]
fn collect_task_exec_paths(
    task: &windows::Win32::System::TaskScheduler::IRegisteredTask,
) -> Vec<String> {
    use windows::core::{Interface, BSTR};
    use windows::Win32::System::TaskScheduler::IExecAction;

    let mut paths = Vec::new();
    let definition_res = unsafe { task.Definition() }.and_then(|def| unsafe { def.Actions() });
    if let Ok(actions) = definition_res {
        let mut action_count = 0i32;
        if unsafe { actions.Count(&mut action_count) }.is_ok() {
            for idx in 1..=action_count {
                if let Ok(action) = unsafe { actions.get_Item(idx) } {
                    if let Ok(exec) = action.cast::<IExecAction>() {
                        let mut path = BSTR::new();
                        if unsafe { exec.Path(&mut path) }.is_ok() {
                            let s = path.to_string();
                            if !s.trim().is_empty() {
                                paths.push(s);
                            }
                        }
                    }
                }
            }
        }
    }

    if paths.is_empty() {
        if let Ok(xml) = unsafe { task.Xml() } {
            paths.extend(extract_xml_commands(&xml.to_string()));
        }
    }
    paths
}

#[cfg(windows)]
fn enumerate_owned_mxu_tasks(install_dir: &str) -> Result<Vec<String>, String> {
    use windows::Win32::System::TaskScheduler::TASK_ENUM_HIDDEN;
    use windows::Win32::System::Variant::VARIANT;

    let folder = connect_task_root_folder()?;
    let root = &folder.root;
    let tasks = unsafe { root.GetTasks(TASK_ENUM_HIDDEN.0) }
        .map_err(|e| format!("ITaskFolder::GetTasks failed: {e}"))?;
    let count = unsafe { tasks.Count() }
        .map_err(|e| format!("IRegisteredTaskCollection::Count failed: {e}"))?;

    let mut matched = Vec::new();
    for i in 1..=count {
        let Ok(task) = (unsafe { tasks.get_Item(&VARIANT::from(i)) }) else {
            continue;
        };
        let Ok(name_bstr) = (unsafe { task.Name() }) else {
            continue;
        };
        let name = name_bstr.to_string();
        if !is_mxu_autostart_name(&name) {
            continue;
        }
        let exec_paths = collect_task_exec_paths(&task);
        if exec_paths
            .iter()
            .map(|p| extract_executable_from_command(p))
            .any(|exe| path_belongs_to_install_dir(&exe, install_dir))
        {
            matched.push(name);
        }
    }
    Ok(matched)
}

#[cfg(windows)]
fn delete_owned_mxu_tasks(install_dir: &str) -> Result<usize, String> {
    use windows::core::BSTR;

    let names = enumerate_owned_mxu_tasks(install_dir)?;
    if names.is_empty() {
        return Ok(0);
    }
    let folder = connect_task_root_folder()?;
    let root = &folder.root;
    let mut deleted = 0usize;
    let mut errors = Vec::new();
    for name in names {
        match unsafe { root.DeleteTask(&BSTR::from(name.as_str()), 0) } {
            Ok(()) => deleted += 1,
            Err(err) => errors.push(format!("{name}: {err}")),
        }
    }
    if !errors.is_empty() {
        return Err(errors.join("; "));
    }
    Ok(deleted)
}

#[cfg(windows)]
fn run_elevated_schtasks_delete(install_dir: &Path) -> Result<i32, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{HRESULT, PCWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_CANCELLED, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    let exe_path = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
    let params = format!(
        "--delete-schtasks-elevated --install-dir {}",
        quote_windows_arg(&install_dir.to_string_lossy())
    );

    let to_wide = |s: &OsStr| -> Vec<u16> { s.encode_wide().chain(std::iter::once(0)).collect() };
    let verb_w = to_wide(OsStr::new("runas"));
    let file_w = to_wide(exe_path.as_os_str());
    let params_w = to_wide(OsStr::new(&params));

    let mut sei = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI,
        lpVerb: PCWSTR(verb_w.as_ptr()),
        lpFile: PCWSTR(file_w.as_ptr()),
        lpParameters: PCWSTR(params_w.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };

    if let Err(err) = unsafe { ShellExecuteExW(&mut sei) } {
        if err.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
            return Ok(EXIT_ELEVATION_SKIPPED);
        }
        return Err(format!("ShellExecuteExW(runas) failed: {err}"));
    }

    if sei.hProcess.is_invalid() {
        return Err("ShellExecuteExW succeeded without returning a valid process handle".to_string());
    }
    let handle_guard = HandleGuard(sei.hProcess);

    // 安全软件挂起或子进程卡死时，绝不能让卸载向导永久阻塞。
    const ELEVATED_DELETE_TIMEOUT_MS: u32 = 60_000;
    let wait_res = unsafe { WaitForSingleObject(handle_guard.0, ELEVATED_DELETE_TIMEOUT_MS) };
    if wait_res == WAIT_TIMEOUT {
        return Err("Elevated scheduled task cleanup timed out after 60s".to_string());
    }
    if wait_res != WAIT_OBJECT_0 {
        return Err(format!("WaitForSingleObject returned unexpected status: {wait_res:?}"));
    }

    let mut child_exit = 0u32;
    unsafe { GetExitCodeProcess(handle_guard.0, &mut child_exit) }
        .map_err(|e| format!("GetExitCodeProcess failed: {e}"))?;

    Ok(child_exit as i32)
}

#[cfg(windows)]
fn cleanup_schtasks_for_uninstall(
    install_dir: &Path,
    no_elevation: bool,
) -> Result<i32, String> {
    let install_dir_str = install_dir.to_string_lossy();
    let matched = enumerate_owned_mxu_tasks(&install_dir_str)?;
    if matched.is_empty() {
        return Ok(EXIT_OK);
    }

    if is_elevated() {
        delete_owned_mxu_tasks(&install_dir_str)?;
        return Ok(EXIT_OK);
    }

    if no_elevation {
        return Ok(EXIT_ELEVATION_SKIPPED);
    }

    run_elevated_schtasks_delete(install_dir)
}

#[cfg(windows)]
fn cleanup_hkcu_run_keys_for_install_dir(install_dir: &str) -> Result<usize, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegDeleteValueW, RegEnumValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
        KEY_QUERY_VALUE, KEY_SET_VALUE, REG_EXPAND_SZ, REG_SZ,
    };

    struct RegKeyGuard(HKEY);
    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    let subkey: Vec<u16> = OsStr::new(r"Software\Microsoft\Windows\CurrentVersion\Run")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut hkey = HKEY::default();
    let open_err = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            Some(0),
            KEY_QUERY_VALUE | KEY_SET_VALUE,
            &mut hkey,
        )
    };
    if open_err == ERROR_FILE_NOT_FOUND {
        return Ok(0);
    }
    if open_err != ERROR_SUCCESS {
        return Err(format!("RegOpenKeyExW(Run) failed: {open_err:?}"));
    }
    let key_guard = RegKeyGuard(hkey);

    let mut to_delete: Vec<String> = Vec::new();
    let mut index = 0u32;
    let mut name_buf = vec![0u16; 256];
    let mut data_buf = vec![0u8; 1024];

    loop {
        let mut name_len = name_buf.len() as u32;
        let mut data_len = data_buf.len() as u32;
        let mut value_type = 0u32;

        let status = unsafe {
            RegEnumValueW(
                key_guard.0,
                index,
                Some(PWSTR(name_buf.as_mut_ptr())),
                &mut name_len,
                None,
                Some(&mut value_type),
                Some(data_buf.as_mut_ptr()),
                Some(&mut data_len),
            )
        };

        if status == ERROR_NO_MORE_ITEMS {
            break;
        }
        if status == ERROR_MORE_DATA {
            let mut grew = false;
            if name_len as usize >= name_buf.len() {
                name_buf.resize(name_len as usize + 64, 0);
                grew = true;
            }
            if data_len as usize > data_buf.len() {
                data_buf.resize(data_len as usize + 256, 0);
                grew = true;
            }
            if !grew {
                name_buf.resize(name_buf.len() * 2, 0);
                data_buf.resize(data_buf.len() * 2, 0);
            }
            continue;
        }
        if status != ERROR_SUCCESS {
            return Err(format!("RegEnumValueW failed at index {index}: {status:?}"));
        }

        index += 1;
        if value_type != REG_SZ.0 && value_type != REG_EXPAND_SZ.0 {
            continue;
        }

        let name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        if !is_mxu_autostart_name(&name) {
            continue;
        }

        let wide_len = (data_len as usize) / 2;
        let mut wide_data = Vec::with_capacity(wide_len);
        let (chunks, _) = data_buf[..wide_len * 2].as_chunks::<2>();
        for chunk in chunks {
            wide_data.push(u16::from_le_bytes(*chunk));
        }
        while wide_data.last() == Some(&0) {
            wide_data.pop();
        }
        let cmd = String::from_utf16_lossy(&wide_data);
        let exe = extract_executable_from_command(&cmd);
        if path_belongs_to_install_dir(&exe, install_dir) {
            to_delete.push(name);
        }
    }

    let mut deleted = 0usize;
    for name in to_delete {
        let name_w: Vec<u16> = OsStr::new(&name)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let del_status = unsafe { RegDeleteValueW(key_guard.0, PCWSTR(name_w.as_ptr())) };
        if del_status == ERROR_SUCCESS || del_status == ERROR_FILE_NOT_FOUND {
            deleted += 1;
        } else {
            return Err(format!("RegDeleteValueW({name}) failed: {del_status:?}"));
        }
    }
    Ok(deleted)
}

/// 获取宿主机架构（macOS 上优先识别真实硬件架构，避免 Rosetta 误判）
fn detect_host_arch() -> String {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::ptr;

        unsafe {
            let name = CString::new("hw.optional.arm64").expect("valid sysctl name");
            let mut value: libc::c_int = 0;
            let mut size = std::mem::size_of::<libc::c_int>() as libc::size_t;

            if libc::sysctlbyname(
                name.as_ptr(),
                &mut value as *mut _ as *mut libc::c_void,
                &mut size,
                ptr::null_mut(),
                0,
            ) == 0
            {
                return if value == 1 {
                    "arm64".to_string()
                } else {
                    "x86_64".to_string()
                };
            }
        }
    }

    std::env::consts::ARCH.to_string()
}

/// 检查当前进程是否以管理员权限运行
pub fn is_elevated() -> bool {
    #[cfg(windows)]
    {
        use winsafe::co::{TOKEN, TOKEN_INFORMATION_CLASS};
        use winsafe::{TokenInfo, HPROCESS};

        if let Ok(token_handle) = HPROCESS::GetCurrentProcess().OpenProcessToken(TOKEN::QUERY) {
            let result = token_handle.GetTokenInformation(TOKEN_INFORMATION_CLASS::Elevation);
            if let Ok(TokenInfo::Elevation(elevation)) = result {
                elevation.TokenIsElevated()
            } else {
                false
            }
        } else {
            false
        }
    }

    #[cfg(not(windows))]
    {
        // 非 Windows 平台：检查是否为 root
        unsafe { libc::geteuid() == 0 }
    }
}

/// 检查当前 Windows 工作站是否处于锁屏状态（仅 Windows 生效，其他平台恒为 false）
///
/// 原理：锁屏时输入桌面会切换到 Winlogon 安全桌面，普通用户进程无法打开该桌面，
/// `OpenInputDesktop` 返回 Err；未锁屏时可正常打开 "Default" 输入桌面。
pub fn is_workstation_locked() -> bool {
    #[cfg(windows)]
    {
        use winsafe::co::DESKTOP_RIGHTS;
        use winsafe::HDESK;

        HDESK::OpenInputDesktop(None, false, DESKTOP_RIGHTS::READOBJECTS).is_err()
    }

    #[cfg(not(windows))]
    {
        false
    }
}

/// 核心退出收尾（无 Tauri 依赖）：清理 Agent 子进程、释放 Web 服务器监听端口、关闭鼠标守护并刷新遥测。
///
/// 各子步骤均幂等，可安全在无头守护进程退出或桌面壳退出/重启中重复调用。
pub fn cleanup_core_before_exit(maa_state: Option<&MaaState>) {
    if let Some(state) = maa_state {
        state.cleanup_all_agent_children();
    }
    crate::web_server::shutdown_web_server();
    crate::mouse_guard::shutdown_server();
    super::telemetry::on_app_exit();
}

/// 设置全局选项 - 保存调试图像（无 Tauri 依赖）
pub fn maa_set_save_draw_impl(state: &MaaState, enabled: bool) -> Result<bool, String> {
    super::maa_library::ensure_loaded(state)?;
    maa_framework::set_save_draw(enabled)
        .map(|_| {
            info!("保存调试图像: {}", if enabled { "启用" } else { "禁用" });
            true
        })
        .map_err(|e| format!("设置保存调试图像失败: {}", e))
}

/// 运行程序并等待其退出
pub async fn run_and_wait(file_path: String) -> Result<i32, String> {
    info!("run_and_wait: {}", file_path);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        let status = Command::new(&file_path)
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("Failed to run file: {}", e))?;

        let exit_code = status.code().unwrap_or(-1);
        info!("run_and_wait finished with exit code: {}", exit_code);
        Ok(exit_code)
    }

    #[cfg(not(windows))]
    {
        let _ = file_path;
        Err("run_and_wait is only supported on Windows".to_string())
    }
}

/// 检查指定程序是否正在运行（通过完整路径比较，避免同名程序误判）
/// 公共工具函数，可被其他模块调用
pub fn check_process_running(program: &str) -> bool {
    use std::path::PathBuf;

    let resolved_path = PathBuf::from(program);

    // 尝试规范化路径用于精确比较
    let canonical_target = resolved_path
        .canonicalize()
        .unwrap_or_else(|_| resolved_path.clone());

    // 提取文件名用于 Windows 下的初步筛选
    #[cfg(windows)]
    let file_name = match resolved_path.file_name() {
        Some(name) => name.to_string_lossy().to_string(),
        None => {
            warn!(
                "check_process_running: cannot extract filename from '{}'",
                program
            );
            return false;
        }
    };

    #[cfg(windows)]
    {
        use winsafe::co::{PROCESS, PROCESS_NAME, TH32CS};
        use winsafe::{HPROCESS, HPROCESSLIST};

        let file_name_lower = file_name.to_lowercase();
        let target_lower = canonical_target.to_string_lossy().to_lowercase();

        let mut snapshot = match HPROCESSLIST::CreateToolhelp32Snapshot(TH32CS::SNAPPROCESS, None) {
            Ok(h) => h,
            Err(e) => {
                log::error!(
                    "check_process_running: CreateToolhelp32Snapshot failed: {}",
                    e
                );
                return false;
            }
        };
        for process_result in snapshot.iter_processes() {
            if let Ok(entry) = process_result {
                if entry.szExeFile().to_lowercase() == file_name_lower {
                    if let Ok(process) = HPROCESS::OpenProcess(
                        PROCESS::QUERY_LIMITED_INFORMATION,
                        false,
                        entry.th32ProcessID,
                    ) {
                        if let Ok(running_path) =
                            process.QueryFullProcessImageName(PROCESS_NAME::WIN32)
                        {
                            let running_canonical = PathBuf::from(&running_path)
                                .canonicalize()
                                .map(|p| p.to_string_lossy().to_lowercase())
                                .unwrap_or_else(|_| running_path.to_lowercase());

                            if running_canonical == target_lower {
                                info!(
                                    "check_process_running: '{}' -> true (matched: {})",
                                    program, running_path
                                );
                                return true;
                            }
                        }
                    }
                }
            } else {
                break;
            }
        }

        info!("check_process_running: '{}' -> false", program);
        false
    }

    #[cfg(target_os = "linux")]
    {
        // 遍历 /proc/<pid>/exe 读取真实可执行路径进行比较
        if let Ok(proc_dir) = std::fs::read_dir("/proc") {
            for entry in proc_dir.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if !name_str.chars().all(|c| c.is_ascii_digit()) {
                    continue;
                }

                let exe_link = entry.path().join("exe");
                if let Ok(resolved) = std::fs::read_link(&exe_link) {
                    let canonical = resolved.canonicalize().unwrap_or(resolved);
                    if canonical == canonical_target {
                        info!(
                            "check_process_running: '{}' -> true (pid: {})",
                            program, name_str
                        );
                        return true;
                    }
                }
            }
        }

        info!("check_process_running: '{}' -> false", program);
        false
    }

    #[cfg(target_os = "macos")]
    {
        // macOS 没有 /proc，通过 libproc API 获取每个进程的可执行路径进行比较
        extern "C" {
            fn proc_listallpids(buffer: *mut i32, buffersize: i32) -> i32;
            fn proc_pidpath(pid: i32, buffer: *mut u8, buffersize: u32) -> i32;
        }

        unsafe {
            // proc_listallpids 返回填入的 PID 数量。
            // 从合理初始容量开始，若缓冲区不足则扩容重试，避免多余的探测调用。
            let mut capacity = 1024usize;
            let num_pids;
            let mut pids;
            loop {
                pids = vec![0i32; capacity];
                let buf_size = (capacity * std::mem::size_of::<i32>()) as i32;
                let actual = proc_listallpids(pids.as_mut_ptr(), buf_size);
                if actual <= 0 {
                    info!(
                        "check_process_running: '{}' -> false (list failed)",
                        program
                    );
                    return false;
                }
                if actual as usize >= capacity {
                    // 缓冲区已满，可能被截断，扩容后重试
                    capacity *= 2;
                    continue;
                }
                num_pids = actual as usize;
                break;
            }

            // PROC_PIDPATHINFO_MAXSIZE = 4096
            let mut path_buf = [0u8; 4096];

            for &pid in &pids[..num_pids] {
                if pid == 0 {
                    continue;
                }

                let ret = proc_pidpath(pid, path_buf.as_mut_ptr(), path_buf.len() as u32);
                if ret <= 0 {
                    continue;
                }

                if let Ok(path_str) = std::str::from_utf8(&path_buf[..ret as usize]) {
                    let pid_path = PathBuf::from(path_str);
                    let canonical = pid_path.canonicalize().unwrap_or(pid_path);
                    if canonical == canonical_target {
                        info!(
                            "check_process_running: '{}' -> true (pid: {})",
                            program, pid
                        );
                        return true;
                    }
                }
            }
        }

        info!("check_process_running: '{}' -> false", program);
        false
    }
}

/// Tauri 命令：检查指定程序是否正在运行
/// program: 程序的绝对路径
pub fn is_process_running(program: String) -> bool {
    check_process_running(&program)
}

/// 根据窗口句柄获取对应进程的可执行文件路径
pub fn get_process_path_from_hwnd(hwnd: u64) -> Result<String, String> {
    #[cfg(windows)]
    {
        use winsafe::co::{PROCESS, PROCESS_NAME};
        use winsafe::{HPROCESS, HWND};

        if hwnd == 0 {
            return Err("Invalid window handle (null)".to_string());
        }

        let hwnd = unsafe { HWND::from_ptr(hwnd as *mut _) };
        let (_, pid) = hwnd.GetWindowThreadProcessId();

        if pid == 0 {
            return Err("PID is 0".to_string());
        }

        let process = HPROCESS::OpenProcess(PROCESS::QUERY_LIMITED_INFORMATION, false, pid)
            .map_err(|e| format!("OpenProcess failed: {}", e))?;

        let path = process
            .QueryFullProcessImageName(PROCESS_NAME::WIN32)
            .map_err(|e| format!("QueryFullProcessImageName failed: {}", e))?;

        info!(
            "get_process_path_from_hwnd: hwnd={} pid={} path={}",
            hwnd, pid, path
        );
        Ok(path)
    }

    #[cfg(not(windows))]
    {
        let _ = hwnd;
        Err("This command is only available on Windows".to_string())
    }
}

/// 设置前置动作停止标志（无 Tauri 依赖）
pub fn set_pre_action_stop_impl(
    state: &MaaState,
    instance_id: String,
    stop: bool,
) -> Result<(), String> {
    let mut requests = state
        .pre_action_stop_requests
        .lock()
        .map_err(|e| e.to_string())?;
    if stop {
        requests.insert(instance_id);
    } else {
        requests.remove(&instance_id);
    }
    Ok(())
}

/// 执行前置动作（无 Tauri 依赖）
pub async fn run_action_impl(
    state: &MaaState,
    instance_id: String,
    program: String,
    args: String,
    cwd: Option<String>,
    wait_for_exit: bool,
    use_cmd: Option<bool>,
) -> Result<i32, String> {
    let use_cmd = use_cmd.unwrap_or(false);

    super::config_secrets::reject_sealed_payload(&program)?;
    super::config_secrets::reject_sealed_payload(&args)?;

    info!(
        "run_action: instance_id={}, program={}, wait={}, use_cmd={}",
        instance_id, program, wait_for_exit, use_cmd
    );

    // 使用 shell 语义解析参数至数组（支持引号）
    let args_vec: Vec<String> = if args.trim().is_empty() {
        vec![]
    } else {
        shell_words::split(&args).map_err(|e| format!("Failed to parse args: {}", e))?
    };

    let mut cmd = super::utils::build_launch_command(&program, &args_vec, use_cmd);

    // 设置工作目录
    if let Some(ref dir) = cwd {
        cmd.current_dir(dir);
    } else {
        // 默认使用程序所在目录作为工作目录
        if let Some(parent) = std::path::Path::new(&program).parent() {
            if parent.exists() {
                cmd.current_dir(parent);
            }
        }
    }

    if wait_for_exit {
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to run action: {} - {}", program, e))?;

        loop {
            if let Some(status) = child
                .try_wait()
                .map_err(|e| format!("Failed to wait action: {} - {}", program, e))?
            {
                let exit_code = status.code().unwrap_or(-1);
                info!("run_action finished with exit code: {}", exit_code);
                return Ok(exit_code);
            }

            let stop_requested = {
                let requests = state
                    .pre_action_stop_requests
                    .lock()
                    .map_err(|e| e.to_string())?;
                requests.contains(&instance_id)
            };

            if stop_requested {
                info!("run_action wait cancelled by stop request: {}", instance_id);
                // 停止只中断等待，不强制终止前置程序；交给后台线程 wait 以避免子进程泄漏。
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Err("MXU_PRE_ACTION_CANCELLED".to_string());
            }

            sleep(Duration::from_millis(100)).await;
        }
    } else {
        // 不等待，启动后立即返回
        cmd.spawn()
            .map_err(|e| format!("Failed to spawn action: {} - {}", program, e))?;

        info!("run_action spawned (not waiting)");
        Ok(0) // 不等待时返回 0
    }
}

/// 执行 PI v2.7.0 pretask（预任务）外部程序核心实现（无 Tauri 依赖），在连接 Controller 前调用。
///
/// 与 `run_action` 不同：`args` 直接以数组形式传入，不做 shell 分词，从而完整保留
/// 由 option 序列化得到的单行紧凑 JSON 参数（含引号、花括号）。始终等待进程退出，
/// 并复用 `pre_action_stop_requests` 支持前置阶段的取消。
pub async fn run_pretask_impl(
    state: &MaaState,
    instance_id: String,
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
    cancel_on_stop: Option<bool>,
) -> Result<i32, String> {
    info!(
        "run_pretask: instance_id={}, program={}, args_count={}, cwd={:?}",
        instance_id, program, args.len(), cwd
    );
    super::config_secrets::reject_sealed_payload(&program)?;
    for arg in &args {
        super::config_secrets::reject_sealed_payload(arg)?;
    }

    // Windows 下相对可执行路径会相对“父进程当前目录”解析，而非下方设置的 `current_dir`，
    // 因此必须先基于 cwd 把相对 exec（如 `agent/go-service`）拼成绝对路径，复用 Agent
    // 启动时相同的解析逻辑，避免出现“系统找不到指定的路径 (os error 3)”。
    let resolved_program = match cwd {
        Some(ref dir) => super::maa_agent::resolve_child_exec_path(&program, dir)
            .to_string_lossy()
            .into_owned(),
        None => program.clone(),
    };

    let mut cmd = super::utils::build_launch_command(&resolved_program, &args, false);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: hide the helper console.
    }

    // 设置工作目录
    if let Some(ref dir) = cwd {
        cmd.current_dir(dir);
    } else if let Some(parent) = std::path::Path::new(&program).parent() {
        if parent.exists() {
            cmd.current_dir(parent);
        }
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run pretask: {} - {}", program, e))?;

    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("Failed to wait pretask: {} - {}", program, e))?
        {
            let exit_code = status.code().unwrap_or(-1);
            info!("run_pretask finished with exit code: {}", exit_code);
            return Ok(exit_code);
        }

        let stop_requested = {
            let requests = state
                .pre_action_stop_requests
                .lock()
                .map_err(|e| e.to_string())?;
            requests.contains(&instance_id)
        };

        if stop_requested {
            info!(
                "run_pretask wait cancelled by stop request: {}",
                instance_id
            );
            if cancel_on_stop.unwrap_or(false) {
                // Only stop the helper owned by this prerequisite, not the game it opened.
                let _ = child.kill();
                let _ = child.wait();
            } else {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
            }
            return Err("MXU_PRE_ACTION_CANCELLED".to_string());
        }

        sleep(Duration::from_millis(100)).await;
    }
}

/// 重新尝试加载 MaaFramework 库（无 Tauri 依赖）
pub fn retry_load_maa_library_impl(state: &MaaState) -> Result<String, String> {
    info!("retry_load_maa_library");
    super::maa_library::load(state, None)
}

/// 获取 MaaFramework 动态库加载失败诊断信息（无 Tauri 依赖）
pub fn get_maa_library_failure_impl(
    state: &MaaState,
) -> Result<Option<super::library_diagnostics::FailureNotice>, String> {
    super::maa_library::failure_notice(state)
}

/// 检查是否检测到 VC++ 运行库缺失（检查后自动清除标记）
pub fn check_vcredist_missing() -> bool {
    let missing = VCREDIST_MISSING.swap(false, Ordering::SeqCst);
    if missing {
        info!("VC++ runtime missing detected, notifying frontend");
    }
    missing
}

/// 检查本次启动是否来自开机自启动（通过 --autostart 参数判断）
pub fn is_autostart() -> bool {
    init_cli().autostart
}

/// 获取命令行 -i/--instance 参数指定的启动实例名称
pub fn get_start_instance() -> Option<String> {
    init_cli().instance.clone()
}

/// 检查命令行是否包含 -q/--quit-after-run 参数（任务完成后关闭自身）
pub fn has_quit_after_run_flag() -> bool {
    init_cli().quit_after_run
}

/// 获取应用内重启交接时传入的旧进程 PID（环境变量优先，命令行 `--replace-pid` 兜底）。
///
/// `AppHandle::restart()` 会原样复用当前进程的 argv，`restart_as_admin` 传过的
/// `--replace-pid` 因此会一代代继承成陈旧 PID；环境变量每次重启都会重写，优先级更高。
pub fn get_replace_pid() -> Option<u32> {
    std::env::var(crate::single_instance::REPLACE_PID_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<u32>().ok())
        .or(init_cli().replace_pid)
}

#[cfg(windows)]
fn inspect_schtask_snapshot(
    task_name: &str,
    current_exe: &Path,
    current_dir: &Path,
) -> Option<TaskMigrationSnapshot> {
    use regex::Regex;
    use windows::core::BSTR;

    let folder = connect_task_root_folder().ok()?;
    let task = unsafe { folder.root.GetTask(&BSTR::from(task_name)) }.ok()?;

    // Read native task enabled state via COM instead of matching `<Enabled>` globally in XML
    // (where `<LogonTrigger><Enabled>true</Enabled>` stays true even when the task is disabled).
    let enabled = unsafe { task.Enabled() }.ok()?.as_bool();

    // `IRegisteredTask::Xml` returns native UTF-16 `BSTR`, avoiding OEM/GBK codepage loss
    // from `schtasks.exe` stdout on non-ASCII paths.
    let xml = unsafe { task.Xml() }.ok()?.to_string();
    let tag_equals = |tag: &str, expected: &str| -> bool {
        let pattern = format!(
            r"(?is)<\s*{}\s*>\s*{}\s*<\s*/\s*{}\s*>",
            regex::escape(tag),
            regex::escape(expected),
            regex::escape(tag)
        );
        Regex::new(&pattern)
            .map(|re| re.is_match(&xml))
            .unwrap_or(false)
    };

    let has_interactive = tag_equals("LogonType", "InteractiveToken");
    let has_delay_30s = tag_equals("Delay", "PT30S");

    let commands = collect_task_exec_paths(&task);
    let current_exe_norm = normalize_windows_path(&current_exe.to_string_lossy());
    let current_dir_str = current_dir.to_string_lossy();

    let mut points_to_current_exe = false;
    let mut points_to_current_dir = false;
    let mut any_existing_target = false;

    for raw_cmd in &commands {
        let exe_str = extract_executable_from_command(raw_cmd);
        let norm_exe = normalize_windows_path(&exe_str);
        if norm_exe == current_exe_norm {
            points_to_current_exe = true;
        }
        if path_belongs_to_install_dir(&exe_str, &current_dir_str) {
            points_to_current_dir = true;
        }
        let cleaned_path = exe_str.trim();
        if !cleaned_path.is_empty() && Path::new(cleaned_path).exists() {
            any_existing_target = true;
        }
    }

    let target_exe_missing_on_disk = !commands.is_empty() && !any_existing_target;

    Some(TaskMigrationSnapshot {
        enabled,
        has_interactive,
        has_delay_30s,
        points_to_current_exe,
        points_to_current_dir,
        target_exe_missing_on_disk,
    })
}

/// 自动迁移旧版注册表自启动与旧版 `MXU` 计划任务到 `MXU-<project>`。
///
/// 整体计划任务操作均在管理员权限下执行，且严格校验目标路径归属，防止便携版劫持主安装自启任务。
#[cfg(windows)]
pub fn migrate_legacy_autostart(project_name: Option<&str>) {
    use std::os::windows::process::CommandExt;

    if !is_elevated() {
        warn!("跳过旧版自启动迁移：当前进程未以管理员权限运行");
        return;
    }

    let Ok(current_exe) = std::env::current_exe() else {
        warn!("跳过旧版自启动迁移：无法获取当前可执行文件路径");
        return;
    };
    let Some(current_dir) = current_exe.parent() else {
        warn!("跳过旧版自启动迁移：无法获取当前安装目录");
        return;
    };

    let current_dir_str = current_dir.to_string_lossy();
    if has_owned_legacy_registry_autostart(&current_dir_str)
        && create_schtask_autostart(project_name).is_ok()
    {
        let _ = cleanup_hkcu_run_keys_for_install_dir(&current_dir_str);
    }

    let target_name = autostart_task_name(project_name);
    let legacy_snapshot = inspect_schtask_snapshot("MXU", &current_exe, current_dir);
    let target_snapshot = if target_name == "MXU" {
        legacy_snapshot.clone()
    } else {
        inspect_schtask_snapshot(&target_name, &current_exe, current_dir)
    };

    if should_migrate_legacy_mxu_task(
        &target_name,
        legacy_snapshot.as_ref(),
        target_snapshot.as_ref(),
    ) {
        match create_schtask_autostart(project_name) {
            Ok(()) => {
                let _ = std::process::Command::new("schtasks")
                    .args(["/delete", "/tn", "MXU", "/f"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
            }
            Err(err) => {
                warn!("迁移旧版 MXU 计划任务至 {} 失败: {}", target_name, err);
            }
        }
        return;
    }

    if should_refresh_target_task(target_snapshot.as_ref()) {
        if let Err(err) = create_schtask_autostart(project_name) {
            warn!("重建自启动计划任务 {} 失败: {}", target_name, err);
        }
    }
}

#[cfg(windows)]
fn create_schtask_autostart(suffix: Option<&str>) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let exe_path = std::env::current_exe().map_err(|e| format!("获取程序路径失败: {}", e))?;
    let exe = exe_path.to_string_lossy();
    let task_name = autostart_task_name(suffix);
    let output = std::process::Command::new("schtasks")
        .args([
            "/create",
            "/tn",
            &task_name,
            "/tr",
            &format!("\"{}\" --autostart", exe),
            "/sc",
            "onlogon",
            // 登录后延迟 30 秒再启动，降低桌面会话尚未完全就绪时的白屏/卡死概率
            "/delay",
            "0000:30",
            // 强制交互式运行，确保进程绑定到用户桌面会话，避免登录早期会话未就绪导致 WebView 白屏
            "/it",
            "/rl",
            "highest",
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("执行 schtasks 失败: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("创建计划任务失败: {}", stderr));
    }
    Ok(())
}

/// 清理旧版注册表自启动条目（tauri-plugin-autostart 遗留）
#[cfg(windows)]
fn remove_legacy_registry_autostart() {
    use winsafe::co::{KEY, REG_OPTION};
    use winsafe::HKEY;

    let key_result = HKEY::CURRENT_USER.RegOpenKeyEx(
        Some(r"Software\Microsoft\Windows\CurrentVersion\Run"),
        REG_OPTION::NoValue,
        KEY::SET_VALUE | KEY::QUERY_VALUE,
    );

    if let Ok(key) = key_result {
        for name in &["mxu", "MXU"] {
            let _ = key.RegDeleteValue(Some(name));
        }
    }
}

/// 检查旧版注册表中是否存在指向当前安装目录的自启动条目（防止便携版劫持主安装）
#[cfg(windows)]
fn has_owned_legacy_registry_autostart(install_dir: &str) -> bool {
    use winsafe::co::{KEY, REG_OPTION};
    use winsafe::{RegistryValue, HKEY};

    let Ok(key) = HKEY::CURRENT_USER.RegOpenKeyEx(
        Some(r"Software\Microsoft\Windows\CurrentVersion\Run"),
        REG_OPTION::NoValue,
        KEY::QUERY_VALUE,
    ) else {
        return false;
    };

    ["mxu", "MXU"].iter().any(|name| {
        match key.RegQueryValueEx(Some(name)) {
            Ok(RegistryValue::Sz(cmd)) | Ok(RegistryValue::ExpandSz(cmd)) => {
                let exe = extract_executable_from_command(&cmd);
                path_belongs_to_install_dir(&exe, install_dir)
            }
            _ => false,
        }
    })
}

/// 检查旧版注册表中是否存在自启动条目
#[cfg(windows)]
fn has_legacy_registry_autostart() -> bool {
    use winsafe::co::{KEY, REG_OPTION};
    use winsafe::HKEY;

    let key_result = HKEY::CURRENT_USER.RegOpenKeyEx(
        Some(r"Software\Microsoft\Windows\CurrentVersion\Run"),
        REG_OPTION::NoValue,
        KEY::QUERY_VALUE,
    );
    if let Ok(key) = key_result {
        ["mxu", "MXU"]
            .iter()
            .any(|name| key.RegQueryValueEx(Some(name)).is_ok())
    } else {
        false
    }
}

/// 通过 Windows 任务计划程序启用开机自启动（以最高权限运行，避免 UAC 弹窗）
pub fn autostart_enable(suffix: Option<String>) -> Result<(), String> {
    #[cfg(windows)]
    {
        create_schtask_autostart(suffix.as_deref())?;
        remove_legacy_registry_autostart();
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = suffix;
        Err("此功能仅在 Windows 上可用".to_string())
    }
}

/// 通过 Windows 任务计划程序禁用开机自启动
pub fn autostart_disable(suffix: Option<String>) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let task_name = autostart_task_name(suffix.as_deref());
        let _ = std::process::Command::new("schtasks")
            .args(["/delete", "/tn", &task_name, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("执行 schtasks 失败: {}", e))?;
        // 清理旧版注册表条目
        remove_legacy_registry_autostart();
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = suffix;
        Err("此功能仅在 Windows 上可用".to_string())
    }
}

/// 查询是否存在自启动（任务计划程序或旧版注册表）
pub fn autostart_is_enabled(suffix: Option<String>) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let task_name = autostart_task_name(suffix.as_deref());
        let schtask = std::process::Command::new("schtasks")
            .args(["/query", "/tn", &task_name])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        schtask || has_legacy_registry_autostart()
    }
    #[cfg(not(windows))]
    {
        let _ = suffix;
        false
    }
}

/// 获取系统架构
pub fn get_arch() -> String {
    detect_host_arch()
}

/// 获取操作系统类型
pub fn get_os() -> String {
    std::env::consts::OS.to_string()
}

/// 获取系统信息（无 Tauri 依赖，由调用方传入宿主运行时版本标识）
pub fn get_system_info_with_runtime(tauri_version: String) -> SystemInfo {
    // 获取操作系统名称
    let os = std::env::consts::OS.to_string();

    // 获取操作系统版本
    let info = os_info::get();
    let os_version = format!("{} {}", info.os_type(), info.version());

    // 获取系统架构
    let arch = detect_host_arch();

    SystemInfo {
        os,
        os_version,
        arch,
        tauri_version,
    }
}

/// 获取系统信息（无 Tauri 依赖，使用 `utils::runtime_version()` 作为运行时版本标识）
pub fn get_system_info_core() -> SystemInfo {
    get_system_info_with_runtime(super::utils::runtime_version())
}

/// 获取 Web 服务器实际监听端口
///
/// 若服务器尚未完成绑定，最多等待 5 秒后返回（0 表示超时未启动或用户手动禁用）。
pub async fn get_web_server_port() -> u16 {
    if !crate::web_server::is_web_server_enabled() {
        return 0;
    }
    let port = crate::web_server::get_actual_port();
    if port != 0 {
        return port;
    }
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let port = crate::web_server::get_actual_port();
        if port != 0 {
            return port;
        }
    }
    0
}

/// 查询实际监听状态和当前网卡，避免在主线程枚举网卡。
pub async fn get_web_server_info() -> Result<crate::web_server::WebServerInfo, String> {
    tokio::task::spawn_blocking(crate::web_server::web_server_info)
        .await
        .map_err(|err| err.to_string())
}

/// 获取当前使用的 WebView2 目录
pub fn get_webview2_dir() -> WebView2DirInfo {
    if let Ok(folder) = std::env::var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER") {
        WebView2DirInfo {
            path: folder,
            system: false,
        }
    } else {
        // 没有设置自定义目录，使用系统 WebView2
        WebView2DirInfo {
            path: String::new(),
            system: true,
        }
    }
}

#[derive(serde::Deserialize)]
pub struct MouseHotkeyBinding {
    pub action: String,
    pub vk: u32,
}

#[cfg(windows)]
static MOUSE_HOTKEYS: OnceLock<std::sync::Mutex<Vec<(String, i32)>>> = OnceLock::new();
#[cfg(windows)]
static MOUSE_WATCHER_STARTED: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
unsafe extern "system" {
    fn GetAsyncKeyState(vkey: i32) -> i16;
}

/// 注册全局鼠标按键快捷键核心实现（无 Tauri 依赖，仅支持中键 0x04 与侧键 0x05/0x06）。
pub fn set_mouse_hotkeys_impl(
    #[allow(unused_variables)] events: Arc<EventBus>,
    #[allow(unused_variables)] bindings: Vec<MouseHotkeyBinding>,
) {
    #[cfg(windows)]
    {
        use crate::events::CoreEvent;
        let allowed: Vec<(String, i32)> = bindings
            .into_iter()
            .filter(|b| matches!(b.vk, 0x04..=0x06))
            .map(|b| (b.action, b.vk as i32))
            .collect();
        let store = MOUSE_HOTKEYS.get_or_init(|| std::sync::Mutex::new(Vec::new()));
        if let Ok(mut guard) = store.lock() {
            *guard = allowed;
        }
        if !MOUSE_WATCHER_STARTED.swap(true, Ordering::SeqCst) {
            std::thread::spawn(move || {
                let mut prev_down = [false; 3];
                loop {
                    let snapshot = MOUSE_HOTKEYS
                        .get()
                        .and_then(|m| m.lock().ok().map(|g| g.clone()))
                        .unwrap_or_default();
                    if snapshot.is_empty() {
                        prev_down = [false; 3];
                        std::thread::sleep(Duration::from_millis(250));
                        continue;
                    }
                    let vks = [0x04i32, 0x05i32, 0x06i32];
                    for (idx, vk) in vks.iter().enumerate() {
                        let down = unsafe { (GetAsyncKeyState(*vk) as u16) & 0x8000 != 0 };
                        if down && !prev_down[idx] {
                            for (action, bound_vk) in &snapshot {
                                if bound_vk == vk {
                                    let _ = events.emit(CoreEvent::MouseHotkey {
                                        action: action.clone(),
                                    });
                                }
                            }
                        }
                        prev_down[idx] = down;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os_args(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    fn make_unique_temp_dir(label: &str) -> PathBuf {
        use std::time::{SystemTime, UNIX_EPOCH};
        let dir = std::env::temp_dir().join(format!(
            "maapetit-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn refuses_unsafe_roots_and_relative_paths_but_accepts_real_install_dirs() {
        assert!(is_unsafe_install_dir(Path::new("")));
        assert!(is_unsafe_install_dir(Path::new("relative/dir")));
        assert!(is_unsafe_install_dir(Path::new("relative\\dir")));

        #[cfg(windows)]
        {
            assert!(is_unsafe_install_dir(Path::new("C:\\")));
            assert!(is_unsafe_install_dir(Path::new("C:")));
            assert!(is_unsafe_install_dir(Path::new("C:MaaPetit")));
            assert!(is_unsafe_install_dir(Path::new("\\MaaPetit")));
            assert!(is_unsafe_install_dir(Path::new("\\\\server\\share")));
            assert!(is_unsafe_install_dir(Path::new("C:\\Users\\..\\MaaPetit")));
            assert!(!is_unsafe_install_dir(Path::new(
                "C:\\Users\\me\\Programs\\MaaPetit"
            )));
            assert!(!is_unsafe_install_dir(Path::new(
                "\\\\server\\share\\MaaPetit"
            )));
        }

        #[cfg(not(windows))]
        {
            assert!(is_unsafe_install_dir(Path::new("/")));
            assert!(is_unsafe_install_dir(Path::new("/home/../MaaPetit")));
            assert!(!is_unsafe_install_dir(Path::new("/home/me/MaaPetit")));
        }
    }

    #[test]
    fn maintenance_cli_ignores_normal_gui_flags() {
        assert_eq!(maybe_run_maintenance_cli_from_args(&os_args(&["MaaPetit"])), None);
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&["MaaPetit", "--autostart", "-i", "foo", "-q"])),
            None
        );
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&["MaaPetit", "-h"])),
            None
        );
    }

    #[test]
    fn maintenance_cli_help_returns_zero() {
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--uninstall-cleanup",
                "--help"
            ])),
            Some(EXIT_OK)
        );
    }

    #[test]
    fn maintenance_cli_invalid_usage_returns_64() {
        // Missing --install-dir
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&["MaaPetit", "--uninstall-cleanup"])),
            Some(EXIT_CLI_USAGE)
        );
        // Unknown flag must not fall through to GUI
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--uninstall-cleanup",
                "--bogus-flag"
            ])),
            Some(EXIT_CLI_USAGE)
        );
        // Conflicting modes
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--uninstall-cleanup",
                "--delete-schtasks-elevated",
                "--install-dir",
                "/tmp/x"
            ])),
            Some(EXIT_CLI_USAGE)
        );
        // --delete-schtasks-elevated without --install-dir or combined with --clear-credentials
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--delete-schtasks-elevated"
            ])),
            Some(EXIT_CLI_USAGE)
        );
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--delete-schtasks-elevated",
                "--clear-credentials",
                "--install-dir",
                "/tmp/x"
            ])),
            Some(EXIT_CLI_USAGE)
        );
        // Empty --project or empty/unsafe --install-dir must not fall back to clearing every project
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--clear-credentials",
                "--project",
                "   "
            ])),
            Some(EXIT_CLI_USAGE)
        );
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--clear-credentials",
                "--install-dir",
                ""
            ])),
            Some(EXIT_CLI_USAGE)
        );
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--clear-credentials",
                "--install-dir",
                "   "
            ])),
            Some(EXIT_CLI_USAGE)
        );
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--uninstall-cleanup",
                "--install-dir",
                "C:\\"
            ])),
            Some(EXIT_CLI_USAGE)
        );
        // --clear-credentials --install-dir without interface.json must refuse instead of clearing all
        let empty_dir = make_unique_temp_dir("clear-creds-no-iface");
        let empty_dir_str = empty_dir.to_string_lossy().into_owned();
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&os_args(&[
                "MaaPetit",
                "--clear-credentials",
                "--install-dir",
                &empty_dir_str
            ])),
            Some(EXIT_CLI_USAGE)
        );
        let _ = std::fs::remove_dir_all(&empty_dir);
    }

    #[test]
    fn path_normalization_and_directory_boundary_matching() {
        assert!(path_belongs_to_install_dir(
            r#""C:\MaaPetit\MaaPetit.exe""#,
            r"C:\MaaPetit"
        ));
        assert!(path_belongs_to_install_dir(
            r"\\?\C:\MaaPetit\MaaPetit.exe",
            r"c:\maapetit\"
        ));
        assert!(path_belongs_to_install_dir(
            r"C:/Program Files/MaaPetit/MaaPetit.exe",
            r"C:\Program Files\MaaPetit"
        ));
        // Prefix collision guard: C:\MaaPetit must NOT match C:\MaaPetit2
        assert!(!path_belongs_to_install_dir(
            r"C:\MaaPetit2\MaaPetit.exe",
            r"C:\MaaPetit"
        ));
        assert!(!path_belongs_to_install_dir("", r"C:\MaaPetit"));
        assert!(!path_belongs_to_install_dir(r"C:\MaaPetit\MaaPetit.exe", ""));
    }

    #[test]
    fn xml_command_extraction_and_entity_decoding() {
        let xml = r#"
            <Task>
              <Actions>
                <Exec>
                  <Command>&quot;C:\Apps\R&amp;D\MaaPetit.exe&quot;</Command>
                  <Arguments>--autostart</Arguments>
                </Exec>
              </Actions>
            </Task>
        "#;
        let cmds = extract_xml_commands(xml);
        assert_eq!(cmds, vec![r#""C:\Apps\R&D\MaaPetit.exe""#]);
        assert!(path_belongs_to_install_dir(&cmds[0], r"C:\Apps\R&D"));
        assert_eq!(decode_xml_entities("A&amp;B&apos;C&#39;&#x26;"), "A&B'C'&");
    }

    #[test]
    fn extract_executable_from_quoted_and_unquoted_commands() {
        assert_eq!(
            extract_executable_from_command(r#""C:\Program Files\MaaPetit\MaaPetit.exe" --autostart"#),
            r"C:\Program Files\MaaPetit\MaaPetit.exe"
        );
        assert_eq!(
            extract_executable_from_command(r"C:\Program Files\MaaPetit\MaaPetit.exe --autostart"),
            r"C:\Program Files\MaaPetit\MaaPetit.exe"
        );
        assert_eq!(
            extract_executable_from_command(r"C:\MaaPetit\MaaPetit.exe"),
            r"C:\MaaPetit\MaaPetit.exe"
        );
    }

    #[test]
    fn quote_windows_arg_handles_trailing_backslash_and_quotes() {
        assert_eq!(quote_windows_arg(r"C:\MaaPetit\"), r#""C:\MaaPetit\\""#);
        assert_eq!(quote_windows_arg(r#"C:\a\"b"#), r#""C:\a\\\"b""#);
        assert_eq!(quote_windows_arg(r"C:\Program Files\MaaPetit"), r#""C:\Program Files\MaaPetit""#);
    }

    #[test]
    fn autostart_task_name_formatting() {
        assert_eq!(autostart_task_name(None), "MXU");
        assert_eq!(autostart_task_name(Some("")), "MXU");
        assert_eq!(autostart_task_name(Some("   ")), "MXU");
        assert_eq!(autostart_task_name(Some("MaaPetit")), "MXU-MaaPetit");
        assert_eq!(autostart_task_name(Some(" MaaPetit ")), "MXU-MaaPetit");
    }

    #[test]
    fn migrate_legacy_autostart_anti_hijack_rules() {
        let healthy_other = TaskMigrationSnapshot {
            enabled: true,
            has_interactive: true,
            has_delay_30s: true,
            points_to_current_exe: false,
            points_to_current_dir: false,
            target_exe_missing_on_disk: false,
        };
        let legacy_ours = TaskMigrationSnapshot {
            enabled: true,
            has_interactive: false,
            has_delay_30s: false,
            points_to_current_exe: true,
            points_to_current_dir: true,
            target_exe_missing_on_disk: false,
        };
        let disabled_ours = TaskMigrationSnapshot {
            enabled: false,
            ..legacy_ours.clone()
        };
        let stale_missing = TaskMigrationSnapshot {
            enabled: true,
            has_interactive: true,
            has_delay_30s: true,
            points_to_current_exe: false,
            points_to_current_dir: false,
            target_exe_missing_on_disk: true,
        };

        // Portable instance must NOT migrate if legacy points to healthy other install
        assert!(!should_migrate_legacy_mxu_task("MXU-MaaPetit", Some(&healthy_other), None));
        // Must NOT overwrite healthy target belonging to another install
        assert!(!should_migrate_legacy_mxu_task(
            "MXU-MaaPetit",
            Some(&legacy_ours),
            Some(&healthy_other)
        ));
        // Must NOT migrate disabled legacy task
        assert!(!should_migrate_legacy_mxu_task("MXU-MaaPetit", Some(&disabled_ours), None));
        // Should migrate enabled legacy task belonging to current dir when target absent
        assert!(should_migrate_legacy_mxu_task("MXU-MaaPetit", Some(&legacy_ours), None));
        // Should migrate if target is stale/missing on disk
        assert!(should_migrate_legacy_mxu_task(
            "MXU-MaaPetit",
            Some(&legacy_ours),
            Some(&stale_missing)
        ));

        // Refresh rules: never hijack healthy other install
        assert!(!should_refresh_target_task(Some(&healthy_other)));
        assert!(!should_refresh_target_task(Some(&disabled_ours)));
        // Refresh our own task missing InteractiveToken/PT30S
        assert!(should_refresh_target_task(Some(&legacy_ours)));
        // Refresh stale missing-on-disk task
        assert!(should_refresh_target_task(Some(&stale_missing)));
    }

    #[test]
    fn resolve_uninstall_project_name_prefers_interface_json_and_never_falls_back_to_all() {
        let dir = make_unique_temp_dir("uninstall-proj");

        // Both missing -> None (must not clear all)
        assert_eq!(resolve_uninstall_project_name(&dir, None), None);
        assert_eq!(resolve_uninstall_project_name(&dir, Some("   ")), None);

        // Fallback to --project when interface.json absent
        assert_eq!(
            resolve_uninstall_project_name(&dir, Some("FallbackProj")),
            Some("FallbackProj".to_string())
        );

        // interface.json takes precedence over --project
        std::fs::write(
            dir.join("interface.json"),
            "// comment\n{ \"name\": \"FromInterface\" }",
        )
        .unwrap();
        assert_eq!(
            resolve_uninstall_project_name(&dir, Some("FallbackProj")),
            Some("FromInterface".to_string())
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn uninstall_cleanup_clear_credentials_without_project_returns_runtime_error() {
        let dir = make_unique_temp_dir("uninstall-missing-proj");
        let dir_str = dir.to_string_lossy().into_owned();
        let args = os_args(&[
            "MaaPetit",
            "--uninstall-cleanup",
            "--install-dir",
            &dir_str,
            "--clear-credentials",
            "--no-elevation",
        ]);
        assert_eq!(
            maybe_run_maintenance_cli_from_args(&args),
            Some(EXIT_RUNTIME_ERROR)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
