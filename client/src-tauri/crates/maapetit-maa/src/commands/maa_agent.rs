//! Agent 相关命令
//!
//! 提供 MaaFramework Agent 启动和管理功能

use log::{debug, error, info, warn};
use std::collections::{HashMap, VecDeque};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use chrono::Local;
use serde::Deserialize;
use crate::events::{AgentEventPayload, RadiantCatchData};

use crate::events::{CoreEvent, EventBus};
use maa_framework::agent_client::AgentClient;
use maa_framework::resource::Resource;
use maa_framework::tasker::Tasker;
use maapetit_hdr::{BoundAgentClient, BoundTasker, ManagedController};

use super::types::{AgentConfig, MaaState, TaskStart};
use crate::agent::{Agent, Process};
use super::utils::{emit_instance_callback, handle_task_callback};
use maapetit_storage::{get_logs_dir, normalize_path};
use regex::Regex;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

#[cfg(windows)]
mod agent_job {
    use log::warn;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::Child;
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// 进程级 Job Object 句柄（永不显式关闭，随宿主进程退出由内核自动关闭并终止所有 Agent 子进程）。
    struct SendHandle(*mut c_void);
    // Win32 Job Object HANDLE 可安全跨线程传给 AssignProcessToJobObject。
    unsafe impl Send for SendHandle {}
    unsafe impl Sync for SendHandle {}

    static AGENT_JOB: OnceLock<Option<SendHandle>> = OnceLock::new();

    pub(super) fn create_kill_on_close_job() -> Result<HANDLE, windows::core::Error> {
        unsafe {
            // lpJobAttributes = None 创建不可继承句柄，确保子进程不会继承该 Job 句柄导致引用计数无法归零。
            let job = CreateJobObjectW(None, PCWSTR::null())?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if let Err(err) = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) {
                let _ = CloseHandle(job);
                return Err(err);
            }
            Ok(job)
        }
    }

    /// A per-child job for helpers with a shorter lifetime than the agent host.
    /// Dropping the returned handle also stops descendants of a venv launcher.
    pub fn child_process_job(child: &Child) -> Result<OwnedHandle, windows::core::Error> {
        let job = create_kill_on_close_job()?;
        // SAFETY: the new, non-inheritable job handle has exactly one owner.
        let owner = unsafe { OwnedHandle::from_raw_handle(job.0) };
        // SAFETY: both handles remain live for the duration of this call.
        unsafe { AssignProcessToJobObject(job, HANDLE(child.as_raw_handle()))? };
        Ok(owner)
    }

    /// 将 Agent 子进程绑定到 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object。
    /// 即使客户端因托盘退出、重启、崩溃或强制结束而跳过 Rust 析构，操作系统也会自动终止所有 Agent。
    pub(super) fn assign_child(child: &Child) {
        let job = AGENT_JOB.get_or_init(|| match create_kill_on_close_job() {
            Ok(handle) => Some(SendHandle(handle.0)),
            Err(err) => {
                warn!("Failed to create agent kill-on-close Job Object: {}", err);
                None
            }
        });
        let Some(job_handle) = job.as_ref() else {
            return;
        };
        let proc_handle = HANDLE(child.as_raw_handle());
        if let Err(err) = unsafe { AssignProcessToJobObject(HANDLE(job_handle.0), proc_handle) } {
            warn!(
                "Failed to assign agent child process (pid={}) to Job Object: {}",
                child.id(),
                err
            );
        }
    }
}

#[cfg(windows)]
pub use agent_job::child_process_job;

const CLIENT_EVENT_PREFIX: &str = "__MAAPETIT_EVENT_V1__";
const MAX_CLIENT_EVENT_BYTES: usize = 8 * 1024;

#[derive(Deserialize)]
struct RawAgentEvent {
    v: u8,
    event_id: String,
    kind: String,
    occurred_at: String,
    data: RadiantCatchData,
}

fn parse_agent_event_line(line: &str) -> Result<Option<AgentEventPayload>, String> {
    let Some(encoded) = line.strip_prefix(CLIENT_EVENT_PREFIX) else {
        return Ok(None);
    };
    if encoded.len() > MAX_CLIENT_EVENT_BYTES {
        return Err("client event exceeds size limit".to_string());
    }

    let raw: RawAgentEvent =
        serde_json::from_str(encoded).map_err(|err| format!("invalid client event JSON: {err}"))?;
    if raw.v != 1 {
        return Err(format!("unsupported client event version: {}", raw.v));
    }
    if raw.kind != "fishing.radiant_catch" {
        return Err(format!("unsupported client event kind: {}", raw.kind));
    }
    if raw.data.mode != "coastal" {
        return Err(format!("unsupported radiant-catch mode: {}", raw.data.mode));
    }
    if raw.event_id.is_empty()
        || raw.event_id.len() > 64
        || !raw
            .event_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("invalid client event id".to_string());
    }
    if raw.occurred_at.is_empty() || raw.occurred_at.len() > 64 {
        return Err("invalid client event timestamp".to_string());
    }
    if raw
        .data
        .fish_name
        .as_ref()
        .is_some_and(|name| name.chars().count() > 40)
    {
        return Err("client event fish name is too long".to_string());
    }

    Ok(Some(AgentEventPayload {
        v: raw.v,
        event_id: raw.event_id,
        kind: raw.kind,
        occurred_at: raw.occurred_at,
        instance_id: String::new(),
        data: raw.data,
    }))
}

/// One bounded queue per agent. Closing both pipes drains the last batch.
type Line = (&'static str, String);

fn output(events: Arc<EventBus>, instance_id: String) -> std::sync::mpsc::SyncSender<Line> {
    let (tx, rx) = std::sync::mpsc::sync_channel(256);
    thread::spawn(move || {
        while let Some((stream, text)) = batch(&rx, Duration::from_millis(1)) {
            emit_agent_output(&events, &instance_id, stream, &text);
        }
    });
    tx
}

fn batch(rx: &std::sync::mpsc::Receiver<Line>, window: Duration) -> Option<Line> {
    let (mut stream, mut text) = rx.recv().ok()?;
    let deadline = Instant::now() + window;
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        let Ok((source, line)) = rx.recv_timeout(remaining) else {
            break;
        };
        if source != stream {
            stream = "mixed";
        }
        text.push('\n');
        text.push_str(&line);
    }
    Some((stream, text))
}

/// 发送 Agent 输出事件（经统一事件总线分发到 WebSocket 与可选桌面宿主）
fn emit_agent_output(events: &EventBus, instance_id: &str, stream: &str, line: &str) {
    let clean_line = strip_ansi_escapes(line);
    events.emit(CoreEvent::AgentOutput {
        instance_id: instance_id.to_string(),
        stream: stream.to_string(),
        line: clean_line,
    });
}

/// 发送 Agent 结构化业务事件（经统一事件总线分发到 WebSocket 与可选桌面宿主）
fn emit_agent_event(events: &EventBus, event: AgentEventPayload) {
    events.emit(CoreEvent::AgentEvent(event));
}

/// 移除 ANSI 转义序列
static ANSI_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07?").unwrap());

fn strip_ansi_escapes(s: &str) -> String {
    ANSI_RE.replace_all(s, "").into_owned()
}

/// 判断给定 child_exec 是否是“裸命令名”（仅包含单个普通组件且不含路径分隔符）。
///
/// 例如 `python` / `node` / `git` 返回 true，`./agent.py` / `subdir/tool` 返回 false。
fn is_bare_command(child_exec: &str, path: &Path) -> bool {
    // `python/`、`python\` 这类带分隔符输入应视为路径而非裸命令。
    if child_exec.contains('/') || child_exec.contains('\\') {
        return false;
    }

    let mut components = path.components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

/// child_exec 的解析类别。
enum ChildExecKind {
    Empty,
    BareCommand,
    RelativePath,
    AbsoluteOrPrefixedPath,
}

/// 对 child_exec 做一次统一分类，供后续路径解析逻辑复用。
fn classify_child_exec(child_exec: &str) -> ChildExecKind {
    if child_exec.is_empty() {
        return ChildExecKind::Empty;
    }

    let path = Path::new(child_exec);
    let first = path.components().next();

    if is_bare_command(child_exec, path) {
        return ChildExecKind::BareCommand;
    }

    // 根目录路径（如 /usr/bin/python 或 \Windows\System32）不拼接 cwd。
    if matches!(first, Some(Component::RootDir)) {
        return ChildExecKind::AbsoluteOrPrefixedPath;
    }

    // Windows 盘符前缀（如 C:python.exe / C:\Python\python.exe）不拼接 cwd
    if matches!(first, Some(Component::Prefix(_))) {
        return ChildExecKind::AbsoluteOrPrefixedPath;
    }

    // 其余都视作相对路径（如 ./x、../x、subdir/x）。
    ChildExecKind::RelativePath
}

/// 解析 agent 可执行入口路径：
/// - 空字符串 child_exec -> 原样返回（不拼接 cwd、不做规范化）
/// - 裸命令名（如 `python` / `node`）-> 原样返回，由系统 PATH 解析
/// - 相对路径型 child_exec -> 先基于 cwd 拼接，再通过 `normalize_path` 规范化
/// - 绝对路径 / 带盘符前缀路径 -> 不拼接 cwd，但会通过 `normalize_path` 规范化
///
/// 供 Agent 启动与 pretask 执行共用，确保相对入口的解析行为一致：Windows 下相对
/// 可执行路径会相对“父进程当前目录”而非子进程 `current_dir` 解析，因此必须在拼好
/// 绝对路径后再交给 `Command`，否则会出现“系统找不到指定的路径 (os error 3)”。
fn resolve_child_exec_path(child_exec: &str, cwd: &str) -> PathBuf {
    match classify_child_exec(child_exec) {
        // 空字符串由上层提前校验；这里保守返回原值，避免误拼 cwd。
        ChildExecKind::Empty => PathBuf::from(child_exec),
        // 裸命令名（例如 python / node）直接走 PATH，不做路径规范化。
        ChildExecKind::BareCommand => PathBuf::from(child_exec),
        ChildExecKind::RelativePath => {
            let joined = Path::new(cwd).join(child_exec);
            normalize_path(&joined.to_string_lossy())
        }
        ChildExecKind::AbsoluteOrPrefixedPath => normalize_path(child_exec),
    }
}

/// 判断 child_exec 是否指向 Windows 便携包内置 Python（例如 `./python/python.exe`）。
///
/// 该路径只在 Windows 发布包中存在；Linux/macOS 上需要解析到本机解释器。
#[cfg(not(windows))]
fn is_windows_bundled_python_exec(child_exec: &str) -> bool {
    if !matches!(classify_child_exec(child_exec), ChildExecKind::RelativePath) {
        return false;
    }
    let Some(name) = Path::new(child_exec)
        .file_name()
        .and_then(|name| name.to_str())
    else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.starts_with("python") && lower.ends_with(".exe")
}

#[cfg(not(windows))]
fn resolve_agent_exec_path_with_env(
    child_exec: &str,
    cwd: &str,
    env_python: Option<&str>,
) -> PathBuf {
    let resolved = resolve_child_exec_path(child_exec, cwd);
    if !is_windows_bundled_python_exec(child_exec) || resolved.is_file() {
        return resolved;
    }
    if let Some(value) = env_python.map(str::trim).filter(|value| !value.is_empty()) {
        return resolve_child_exec_path(value, cwd);
    }
    let root = Path::new(cwd);
    for candidate in [
        "python/bin/python3",
        "python/bin/python",
        ".venv/bin/python3",
        "venv/bin/python3",
    ] {
        let path = root.join(candidate);
        if path.is_file() {
            return path;
        }
    }
    PathBuf::from("python3")
}

/// 解析 Agent 与预任务共用的解释器。
///
/// 在 `child_exec` 指向
/// Windows 便携包内置 Python 且该路径不存在时，依次回退到：
/// `MAAPETIT_PYTHON` → `cwd/python/bin/python3` → `cwd/python/bin/python`
/// → `cwd/.venv/bin/python3` → `cwd/venv/bin/python3` → PATH 中的 `python3`。
/// 自定义路径与裸命令保持原样透传。
#[cfg(not(windows))]
pub fn resolve_agent_exec_path(child_exec: &str, cwd: &str) -> PathBuf {
    let env_python = std::env::var("MAAPETIT_PYTHON").ok();
    resolve_agent_exec_path_with_env(child_exec, cwd, env_python.as_deref())
}

/// Agent 与预任务在 Windows release 构建中使用配置的可执行文件；
/// debug 构建在缺少便携包 `./python/python.exe` 时按约定回退到 `.venv/Scripts/python.exe`。
#[cfg(windows)]
pub fn resolve_agent_exec_path(child_exec: &str, cwd: &str) -> PathBuf {
    let resolved = resolve_child_exec_path(child_exec, cwd);
    #[cfg(debug_assertions)]
    if !resolved.is_file()
        && matches!(classify_child_exec(child_exec), ChildExecKind::RelativePath)
        && is_python_executable(&resolved)
    {
        let root = Path::new(cwd);
        for candidate in [".venv/Scripts/python.exe", "venv/Scripts/python.exe"] {
            let path = normalize_path(&root.join(candidate).to_string_lossy());
            if path.is_file() {
                return path;
            }
        }
    }
    resolved
}

/// Windows Application Control policy rejection (Smart App Control).
///
/// `CreateProcess` returns this when an executable is blocked as untrusted.
/// Typical message: "An Application Control policy has blocked this file."
#[cfg(windows)]
const WINDOWS_ERROR_APPLICATION_CONTROL_BLOCKED: i32 = 4551;

fn agent_spawn_hint_tag(error: &std::io::Error) -> Option<&'static str> {
    if error.kind() == std::io::ErrorKind::NotFound {
        return Some(" [[hint:spawn_file_not_found]]");
    }
    #[cfg(windows)]
    if error.raw_os_error() == Some(WINDOWS_ERROR_APPLICATION_CONTROL_BLOCKED) {
        return Some(" [[hint:spawn_app_control]]");
    }
    None
}

/// Agent 连接默认超时（毫秒）。MaaFramework 里 `-1` 表示无限等待，会让任务永久卡在启动阶段。
const DEFAULT_AGENT_CONNECT_TIMEOUT_MS: i64 = 60_000;

/// 运行时自检超时：加载依赖 DLL 是毫秒级操作，10 秒足以覆盖冷启动与安全软件首次扫描。
const AGENT_RUNTIME_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// 仅在连接失败时随错误一起带出的「最近输出」行数。
const RECENT_OUTPUT_LINES: usize = 6;

type RecentOutput = Arc<Mutex<VecDeque<String>>>;

/// 把 `agent.timeout` 收敛成有限值：未配置（`None`）、无限等待（`-1`）以及 `0`/其他非正值
/// 一律回落到默认超时，避免把非法配置直接透传给底层变成无限等待。
fn effective_connect_timeout(configured: Option<i64>) -> i64 {
    match configured {
        Some(ms) if ms > 0 => ms,
        _ => DEFAULT_AGENT_CONNECT_TIMEOUT_MS,
    }
}

/// 只有内置 Python（`python.exe` / `python3.12.exe`）才做运行时自检，自定义 `child_exec` 不干预。
#[cfg(windows)]
fn is_python_executable(exec_path: &Path) -> bool {
    let Some(name) = exec_path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.starts_with("python") && lower.ends_with(".exe")
}

/// Python 解释器（Windows 便携包或 Unix 系统解释器）才做运行时自检。
///
/// Unix 上接受 `python` / `python3` / `python3.12`，拒绝 `python3.so`、`python3.dll`
/// 这类同名库文件与 `python3.12-config` 这类脚本。
#[cfg(not(windows))]
fn is_python_executable(exec_path: &Path) -> bool {
    let Some(name) = exec_path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("python") else {
        return false;
    };
    rest.is_empty()
        || rest
            .split('.')
            .all(|part| !part.is_empty() && part.chars().all(|ch| ch.is_ascii_digit()))
}

/// 按字符数截断，避免把整段堆栈写进错误提示或日志。
fn truncate_for_log(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", truncated)
    } else {
        truncated
    }
}

fn recent_output_new() -> RecentOutput {
    Arc::new(Mutex::new(VecDeque::new()))
}

fn push_recent_output(recent: &RecentOutput, stream: &str, line: &str) {
    if let Ok(mut guard) = recent.lock() {
        guard.push_back(format!("[{}] {}", stream, truncate_for_log(line, 200)));
        while guard.len() > RECENT_OUTPUT_LINES {
            guard.pop_front();
        }
    }
}

fn recent_output_tail(recent: &RecentOutput) -> String {
    match recent.lock() {
        Ok(guard) => guard.iter().cloned().collect::<Vec<_>>().join(" | "),
        Err(_) => String::new(),
    }
}

/// 把一行诊断写进 agent 日志文件（文件不存在则创建），保证「子进程零输出」时也留下现场。
fn append_agent_log(log_file: &Arc<Mutex<Option<std::fs::File>>>, path: &Path, line: &str) {
    if let Ok(mut guard) = log_file.lock() {
        if guard.is_none() {
            *guard = OpenOptions::new().create(true).append(true).open(path).ok();
        }
        if let Some(file) = guard.as_mut() {
            let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S");
            let _ = writeln!(file, "{} {}", timestamp, line);
        }
    }
}

/// 自检失败时单独落一份日志，避免与子进程输出日志互相覆盖。
fn write_runtime_probe_log(agent_index: usize, exec_path: &Path, cwd: &str, detail: &str) {
    let log_dir = get_logs_dir();
    // 首次启动（尚未创建过任何日志）时目录可能不存在，先确保可写再落盘。
    let _ = std::fs::create_dir_all(&log_dir);
    let path = log_dir.join(format!("mxu-agent-{}-probe.log", agent_index));
    let mut content = String::new();
    content.push_str(&format!("exec={:?} cwd={}\n", exec_path, cwd));
    content.push_str(detail);
    content.push('\n');
    let _ = std::fs::write(&path, content);
}

/// 对内置解释器做一次最小探活：`python -c "import sys;sys.stdout.write(sys.version)"`。
///
/// 依赖 DLL 缺失时 `CreateProcess` 仍会成功返回，但子进程随即以加载器错误退出（常见 `0xC0000135`），
/// stdout / stderr 都是空的；若继续 `AgentClient::connect`，只会无限等待且日志里一个字都没有。
fn probe_agent_runtime(exec_path: &Path, cwd: &str) -> Result<(), String> {
    #[cfg(windows)]
    let mut probe = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut command = Command::new(exec_path);
        command.creation_flags(CREATE_NO_WINDOW);
        command
    };

    #[cfg(not(windows))]
    let mut probe = Command::new(exec_path);

    probe
        .args(["-c", "import sys;sys.stdout.write(sys.version)"])
        .current_dir(cwd)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = probe
        .spawn()
        .map_err(|err| format!("无法执行 {}：{}", exec_path.display(), err))?;

    // 先并发排空两条管道：如果等子进程结束再读取，损坏环境在初始化 site 时向 stderr
    // 刷出大量警告/堆栈会写满管道缓冲区，让子进程卡在写入上，最终被误判为「被安全软件拦截」。
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_reader = thread::spawn(move || read_probe_pipe(stdout_pipe));
    let stderr_reader = thread::spawn(move || read_probe_pipe(stderr_pipe));

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() >= AGENT_RUNTIME_PROBE_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_reader.join();
                    let _ = stderr_reader.join();
                    let timeout_msg = if cfg!(windows) {
                        format!(
                            "内置 Python 自检超时（{} 秒无响应），可能被安全软件拦截",
                            AGENT_RUNTIME_PROBE_TIMEOUT.as_secs()
                        )
                    } else {
                        format!(
                            "Python 解释器自检超时（{} 秒无响应）",
                            AGENT_RUNTIME_PROBE_TIMEOUT.as_secs()
                        )
                    };
                    return Err(timeout_msg);
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(format!("Python 解释器自检失败：{}", err));
            }
        }
    };

    let stdout = stdout_reader.join().unwrap_or_default();
    let stderr = stderr_reader.join().unwrap_or_default();
    classify_runtime_probe(status.code(), status.success(), &stdout, &stderr)
}

/// 读完一条子进程管道：进程退出后写端关闭，`read_to_end` 自然返回。
fn read_probe_pipe<R: Read>(pipe: Option<R>) -> String {
    let Some(mut pipe) = pipe else {
        return String::new();
    };
    let mut buffer = Vec::new();
    let _ = pipe.read_to_end(&mut buffer);
    String::from_utf8_lossy(&buffer).into_owned()
}

/// `Option<i32>` 的 `{:?}` 会打印成 `Some(1)`，面向用户统一成纯数字或「未知」。
fn describe_exit_code(exit_code: Option<i32>) -> String {
    exit_code.map_or_else(|| "未知".to_string(), |code| code.to_string())
}

/// stderr 常以 `Traceback (most recent call last):` 开头，真正的结论在最后一行；
/// 优先取最后一条像异常的行（`XxxError: ...`），否则退回最后一行非空内容。
fn summarize_probe_stderr(stderr: &str, stdout: &str) -> String {
    let last_non_empty = |text: &str| {
        text.lines()
            .rev()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(str::to_string)
    };

    if let Some(line) = stderr
        .lines()
        .rev()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .find(|line| looks_like_exception(line))
    {
        return line.to_string();
    }
    if let Some(line) = last_non_empty(stderr) {
        return line;
    }
    stdout.trim().to_string()
}

/// 判断一行是否形如 `ImportError: No module named 'maa'` / `SystemExit: 1`。
fn looks_like_exception(line: &str) -> bool {
    let Some((kind, _)) = line.split_once(':') else {
        return false;
    };
    let kind = kind.trim();
    kind.chars()
        .next()
        .is_some_and(|ch| ch.is_ascii_uppercase())
        && (kind.ends_with("Error") || kind.ends_with("Exception") || kind.ends_with("Exit"))
}

/// 解释器自检结果判定，单独拆出便于单测覆盖。
fn classify_runtime_probe(
    exit_code: Option<i32>,
    success: bool,
    stdout: &str,
    stderr: &str,
) -> Result<(), String> {
    let stdout = stdout.trim();
    let stderr = stderr.trim();

    // 零输出 + 非 0 退出码 = 典型的依赖库加载失败，读不到任何 Python 层报错。
    if stdout.is_empty() && stderr.is_empty() {
        let hint = if cfg!(windows) {
            "常见原因是解压不完整或依赖 DLL 被安全软件隔离"
        } else {
            "请确认解释器可执行，且依赖的 .so 库可被动态链接器找到"
        };
        return Err(match exit_code {
            Some(code) => format!(
                "Python 解释器无法启动（退出码 {}，十六进制 0x{:08X}）：{}",
                code, code as u32, hint
            ),
            None => format!("Python 解释器无法启动且没有任何输出：{}", hint),
        });
    }

    if !success {
        let detail = summarize_probe_stderr(stderr, stdout);
        let label = if cfg!(windows) {
            "内置 Python 运行时自检失败"
        } else {
            "Python 解释器自检失败"
        };
        return Err(format!(
            "{}（退出码 {}）：{}",
            label,
            describe_exit_code(exit_code),
            truncate_for_log(&detail, 300)
        ));
    }

    Ok(())
}

/// Owned inputs moved together to the blocking agent launcher.
struct AgentLaunch {
    timeouts: tokio::sync::watch::Sender<Option<crate::NoCatch>>,
    events: Arc<EventBus>,
    agent: AgentConfig,
    agent_index: usize,
    stop: crate::StopSignal,
    instance_id: String,
    cwd: String,
    tcp_compat_mode: bool,
    resource: Resource,
    controller: ManagedController,
    tasker: BoundTasker,
    pi_envs: Arc<HashMap<String, String>>,
}

/// 启动单个 Agent 子进程并完成连接
async fn start_single_agent(
    launch: AgentLaunch,
) -> Result<Agent, String> {
    let AgentLaunch {
        timeouts,
        events,
        agent,
        agent_index,
        stop,
        instance_id,
        cwd,
        tcp_compat_mode,
        resource,
        controller,
        tasker,
        pi_envs,
    } = launch;
    info!("[agent#{}] Starting agent: {:?}", agent_index, agent);

    // 将整个启动过程移入 spawn_blocking，避免阻塞 async runtime 线程
    tokio::task::spawn_blocking(move || {
        let create_client = || -> Result<AgentClient, String> {
            if tcp_compat_mode {
                debug!("[agent#{}] Creating TCP agent client...", agent_index);
                AgentClient::create_tcp(0).or_else(|e| {
                    warn!(
                        "[agent#{}] TCP compat mode requested but failed: {}, falling back to default (IPC)",
                        agent_index, e
                    );
                    AgentClient::new(None)
                }).map_err(|e| e.to_string())
            } else {
                debug!("[agent#{}] Creating default agent client...", agent_index);
                AgentClient::new(None).map_err(|e| e.to_string())
            }
        };
        // MaaAgentClient 动态库缺失时 FFI shim 会 panic；转换为可读错误而不是终止进程。
        let mut client = std::panic::catch_unwind(std::panic::AssertUnwindSafe(create_client))
            .map_err(|_| {
                format!(
                    "启动任务失败：Agent 客户端不可用，请确认 MaaFramework 动态库（libMaaAgentClient）及其依赖完整（agent #{}）。",
                    agent_index
                )
            })??;

        if let Err(e) = client.bind(resource.clone()) {
            warn!("[agent#{}] Failed to bind resource: {}", agent_index, e);
            return Err(e.to_string());
        }

        let socket_id = client
            .identifier()
            .ok_or_else(|| format!("Failed to get identifier for agent #{}", agent_index))?;
        info!("[agent#{}] Agent socket_id: {}", agent_index, socket_id);

        // 启动子进程
        let mut args = agent.child_args.clone().unwrap_or_default();
        args.push(socket_id.clone());

        let child_exec = agent.child_exec.trim();
        if child_exec.is_empty() {
            return Err(format!(
                "Failed to spawn agent #{}: child_exec is empty",
                agent_index
            ));
        }

        let exec_path = resolve_agent_exec_path(child_exec, &cwd);

        // 内置 Python 缺依赖 DLL 时，CreateProcess 会“成功”但子进程立刻退出且零输出，
        // 后续 socket 握手只能无限等待。这里先探活一次，把「不可用」变成可读错误。
        if is_python_executable(&exec_path) {
            if let Err(detail) = probe_agent_runtime(&exec_path, &cwd) {
                write_runtime_probe_log(agent_index, &exec_path, &cwd, &detail);
                let guidance = if cfg!(windows) {
                    "请重新解压完整安装包（不要用增量包覆盖），并确认安全软件没有隔离 python 目录。"
                } else {
                    "请确认 child_exec 指向可执行的 Python 解释器，且已安装 agent 所需的 Python 依赖。"
                };
                return Err(format!("启动任务失败：{}。{}", detail, guidance));
            }
            debug!(
                "[agent#{}] Built-in Python runtime probe passed",
                agent_index
            );
        }

        info!(
            "[agent#{}] Spawning process: {:?} {:?} in {}",
            agent_index, exec_path, args, cwd
        );

        #[cfg(windows)]
        let mut cmd = {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let mut c = Command::new(&exec_path);
            c.creation_flags(CREATE_NO_WINDOW);
            c
        };

        #[cfg(not(windows))]
        let mut cmd = Command::new(&exec_path);

        #[cfg(windows)]
        cmd.env("MAAPETIT_VIDEO_CHANNEL", crate::MaaState::video_channel(&instance_id));

        cmd.args(&args)
            .current_dir(&cwd)
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUTF8", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        cmd.env("MAAPETIT_DATA_DIR", maapetit_storage::get_app_data_dir()?);

        #[cfg(windows)]
        if let Some(guard_channel) = maapetit_platform::ensure_mouse_guard_channel() {
            cmd.env("MAAPETIT_MOUSE_GUARD_CHANNEL", guard_channel);
        }

        // PI v2.5.0: 仅允许注入 PI_* 环境变量，避免覆盖宿主进程关键环境。
        let mut injected_count = 0usize;
        for (key, value) in pi_envs.iter() {
            if !key.starts_with("PI_") {
                warn!(
                    "[agent#{}] Skipping non-PI_ env key from pi_envs: {}",
                    agent_index, key
                );
                continue;
            }

            cmd.env(key, value);
            injected_count += 1;
        }
        if injected_count > 0 {
            info!(
                "[agent#{}] Injected {} PI_* env vars (requested: {})",
                agent_index,
                injected_count,
                pi_envs.len()
            );
        } else if !pi_envs.is_empty() {
            warn!(
                "[agent#{}] No PI_* env vars were injected ({} entries provided)",
                agent_index,
                pi_envs.len()
            );
        }

        if stop.requested() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        let child = cmd.spawn().map_err(|e| {
            let mut msg = format!(
                "Failed to spawn agent #{}: {} (path: {:?})",
                agent_index, e, exec_path
            );
            if let Some(tag) = agent_spawn_hint_tag(&e) {
                msg.push_str(tag);
            }
            msg
        })?;

        #[cfg(windows)]
        agent_job::assign_child(&child);
        let pid = child.id();
        let (mut process, stdout, stderr) = Process::attach(child);

        // agent 日志文件路径（延迟创建：仅在有实际输出时才打开文件）
        let log_filename = format!("mxu-agent-{}-{}.log", agent_index, pid);
        let agent_log_path = Arc::new(get_logs_dir().join(&log_filename));
        let log_file: Arc<Mutex<Option<std::fs::File>>> = Arc::new(Mutex::new(None));
        let event_bus = events.clone();
        let output = output(events, instance_id.clone());
        let recent_output = recent_output_new();
        let event_instance_id = instance_id.clone();

        // 在单独线程中读取 stdout
        if let Some(stdout) = stdout {
            let lf = log_file.clone();
            let lf_path = agent_log_path.clone();
            let output = output.clone();
            let recent = recent_output.clone();
            thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut buffer = Vec::new();
                loop {
                    buffer.clear();
                    match reader.read_until(b'\n', &mut buffer) {
                        Ok(0) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buffer);
                            let clean_line = line.trim_end();
                            if crate::no_catch::consume(clean_line, &timeouts) {
                                continue;
                            }
                            if let Ok(mut guard) = lf.lock() {
                                if guard.is_none() {
                                    *guard = OpenOptions::new()
                                        .create(true)
                                        .append(true)
                                        .open(lf_path.as_ref())
                                        .ok();
                                }
                                if let Some(file) = guard.as_mut() {
                                    let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S");
                                    let _ = writeln!(file, "{} [stdout] {}", timestamp, clean_line);
                                }
                            }
                            match parse_agent_event_line(clean_line) {
                                Ok(Some(mut event)) => {
                                    event.instance_id = event_instance_id.clone();
                                    emit_agent_event(&event_bus, event);
                                    continue;
                                }
                                Ok(None) => {}
                                Err(err) => {
                                    debug!("[agent#{}] Ignored client event: {}", agent_index, err);
                                }
                            }
                            info!(target: "agent", "[agent#{}][stdout] {}", agent_index, clean_line);
                            let _ = output.send(("stdout", clean_line.to_owned()));
                            push_recent_output(&recent, "stdout", clean_line);
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        // Stderr thread
        if let Some(stderr) = stderr {
            let lf = log_file.clone();
            let lf_path = agent_log_path.clone();
            let output = output.clone();
            let recent = recent_output.clone();
            thread::spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut buffer = Vec::new();
                loop {
                    buffer.clear();
                    match reader.read_until(b'\n', &mut buffer) {
                        Ok(0) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buffer);
                            let clean_line = line.trim_end();
                            if let Ok(mut guard) = lf.lock() {
                                if guard.is_none() {
                                    *guard = OpenOptions::new()
                                        .create(true)
                                        .append(true)
                                        .open(lf_path.as_ref())
                                        .ok();
                                }
                                if let Some(file) = guard.as_mut() {
                                    let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S");
                                    let _ = writeln!(file, "{} [stderr] {}", timestamp, clean_line);
                                }
                            }
                            warn!(target: "agent", "[agent#{}][stderr] {}", agent_index, clean_line);
                            let _ = output.send(("stderr", clean_line.to_owned()));
                            push_recent_output(&recent, "stderr", clean_line);
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        drop(output);

        // 设置连接超时：`-1` 在 MaaFramework 中等于无限等待，会让任务永久卡在启动阶段。
        let connect_timeout = effective_connect_timeout(agent.timeout);
        if let Err(e) = client.set_timeout(connect_timeout) {
            error!(
                "[agent#{}] Failed to set connect timeout ({}ms): {}",
                agent_index, connect_timeout, e
            );
            return Err(format!(
                "无法为 agent 设置连接超时（{}ms）：{}",
                connect_timeout, e
            ));
        }

        info!(
            "[agent#{}] Connecting to agent... (timeout={}ms)",
            agent_index, connect_timeout
        );

        if stop.requested() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        let connected = process.handshake(&stop, || client.connect());
        if let Err(e) = connected {
            let exit_hint = match process.status() {
                Ok(Some(status)) => match status.code() {
                    Some(code) => format!(
                        "；agent 子进程已退出（退出码 {}，十六进制 0x{:08X}），说明它在建立连接前就结束了",
                        code, code as u32
                    ),
                    None => "；agent 子进程已退出（无退出码）".to_string(),
                },
                Ok(None) => "；agent 子进程仍在运行，但未能完成 socket 握手".to_string(),
                Err(err) => format!("；无法查询 agent 子进程状态：{}", err),
            };
            let tail = recent_output_tail(&recent_output);
            error!(
                "[agent#{}] Connection failed: {}{}",
                agent_index, e, exit_hint
            );
            if !tail.is_empty() {
                warn!(
                    "[agent#{}] Recent agent output before failure: {}",
                    agent_index, tail
                );
            }
            append_agent_log(
                &log_file,
                agent_log_path.as_ref(),
                &format!(
                    "[connect-failure] error={} timeout_ms={}{} recent_output={}",
                    e, connect_timeout, exit_hint, tail
                ),
            );
            return Err(format!("{}{}", e, exit_hint));
        }

        info!("[agent#{}] Connected successfully!", agent_index);
        append_agent_log(
            &log_file,
            agent_log_path.as_ref(),
            &format!("[connected] pid={} timeout_ms={}", pid, connect_timeout),
        );

        // 先绑定 ManagedController RAII 守卫再注册 sink，确保即使半途失败也严格先销毁 client。
        let mut bound_client = BoundAgentClient::new(client, controller.clone());
        if let Err(e) =
            controller.register_agent_sinks(&mut bound_client, resource, tasker.inner().clone())
        {
            error!("[agent#{}] Failed to register sinks: {}", agent_index, e);
            let _ = bound_client.disconnect();
            drop(bound_client);
            return Err(e.to_string());
        }

        Ok(Agent::new(bound_client, process))
    }).await.map_err(|e| e.to_string())?
}

pub(super) struct Jobs {
    pub(super) submitted: crate::SubmittedJobs,
    pub(super) timeouts: tokio::sync::watch::Receiver<Option<crate::NoCatch>>,
    #[cfg(windows)]
    pub(super) regular: bool,
    #[cfg(windows)]
    pub(super) power: Option<super::task_power::TaskPower>,
    pub(super) ids: Box<[i64]>,
    pub(super) tasker: BoundTasker,
    pub(super) _resource: Resource,
    pub(super) expected: usize,
}

/// 启动任务的核心实现（Tauri invoke 和 HTTP handler 共享）
pub(super) async fn start_tasks(
    events: Arc<EventBus>,
    maa_state: &Arc<MaaState>,
    start: TaskStart,
) -> Result<Jobs, String> {
    #[cfg(windows)]
    let mut regular = false;
    let TaskStart {
        instance_id,
        tasks,
        agent_configs,
        cwd,
        tcp_compat_mode,
        pi_envs,
        reset_state,
        controller_info,
    } = start;
    info!("start_tasks called");

    info!("instance_id: {}", instance_id);
    info!("task count: {}", tasks.len());
    info!("agent_configs: {:?}", agent_configs);
    info!("cwd: {}, tcp_compat_mode: {}", cwd, tcp_compat_mode);

    // 声明在锁作用域之外，保证即使重建 tasker 期间提前 `?` 返回也在释放 instances 锁后析构。
    let mut stale_agents = Vec::new();
    let mut stale_tasker: Option<BoundTasker> = None;

    let (resource, controller, tasker, start_generation, stop) = {
        debug!("[start_tasks] Acquiring instances lock...");
        let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        debug!("[start_tasks] Instances lock acquired");
        let instance = instances
            .get_mut(&instance_id)
            .ok_or("Instance not found")?;
        debug!("[start_tasks] Instance found: {}", instance_id);

        let res = instance
            .resource
            .as_ref()
            .ok_or("Resource not loaded")?
            .clone();
        debug!("[start_tasks] Resource acquired");

        let ctrl = instance
            .controller
            .as_ref()
            .ok_or("Controller not connected")?
            .clone();
        debug!("[start_tasks] Controller acquired");

        if maa_state.runs.is_closed() || instance.stop.requested() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        instance.start_generation = instance.start_generation.wrapping_add(1);
        let start_generation = instance.start_generation;
        if reset_state {
            stale_agents = std::mem::take(&mut instance.agents);
        }

        // 创建或获取 tasker（若已有 tasker 但未初始化则移出锁外丢弃并重建）
        let needs_new_tasker = match instance.tasker.as_ref() {
            None => true,
            Some(t) => !t.inited(),
        };
        if needs_new_tasker {
            if instance.tasker.is_some() {
                warn!("[start_tasks] Existing tasker is not initialized, discarding and rebuilding...");
                stale_tasker = instance.tasker.take();
            }

            debug!("[start_tasks] Creating new tasker...");
            let t = Tasker::new().map_err(|e| e.to_string())?;
            debug!("[start_tasks] Tasker created");

            // 添加回调 Sink，用于接收任务状态通知并更新后端 TaskRunState
            debug!("[start_tasks] Adding tasker sink...");
            let events_for_sink = Arc::clone(&events);
            let maa_state_for_sink = Arc::clone(maa_state);
            let inst_id_for_sink = instance_id.clone();
            t.add_sink(move |msg, detail| {
                // 先更新后端 TaskRunState（单一真相来源）
                handle_task_callback(
                    &maa_state_for_sink,
                    &events_for_sink,
                    &inst_id_for_sink,
                    msg,
                    detail,
                );
                // 再转发原始回调到前端
                emit_instance_callback(&events_for_sink, &inst_id_for_sink, msg, detail);
            })
            .map_err(|e| e.to_string())?;
            debug!("[start_tasks] Tasker sink added");

            // 添加 Context Sink，用于接收 Node 级别的通知（包含 focus 消息）
            debug!("[start_tasks] Adding tasker context sink...");
            let events_for_ctx_sink = Arc::clone(&events);
            let inst_id_for_ctx_sink = instance_id.clone();
            t.add_context_sink(move |msg, detail| {
                // 遥测：把失败节点挂到任务 Span 下，形成失败链路
                maapetit_telemetry::on_node_event(&inst_id_for_ctx_sink, msg, detail);
                emit_instance_callback(&events_for_ctx_sink, &inst_id_for_ctx_sink, msg, detail);
            })
            .map_err(|e| e.to_string())?;
            debug!("[start_tasks] Tasker context sink added");

            debug!("[start_tasks] Binding resource and controller...");
            ctrl.bind_tasker(&t, &res)?;
            debug!("[start_tasks] Resource and controller bound");

            instance.tasker = Some(BoundTasker::new(t, ctrl.clone()));
            debug!("[start_tasks] Tasker created and stored");
        } else {
            debug!("[start_tasks] Using existing initialized tasker");
        }

        let t = instance
            .tasker
            .as_ref()
            .ok_or("Tasker not created")?
            .clone();
        (res, ctrl, t, start_generation, instance.stop.clone())
    };
    debug!("[start_tasks] Resource, controller and tasker acquired, proceeding...");

    if !stale_agents.is_empty() || stale_tasker.is_some() {
        let _ = tokio::task::spawn_blocking(move || {
            for agent in &mut stale_agents {
                agent.shrink_timeout_if_dead();
            }
            drop(stale_agents);
            drop(stale_tasker);
        })
        .await;
    }

    // 检查 Tasker 初始化状态
    if !tasker.inited() {
        error!("[start_tasks] Tasker not properly initialized");
        return Err("Tasker not properly initialized".to_string());
    }

    // Keep the new agents local until all handshakes have succeeded. On any early
    // return the instance lock is released before the clients and processes drop.
    let configs = agent_configs.unwrap_or_default();
    let (timeout_tx, timeouts) = tokio::sync::watch::channel(None);
    let mut agents = Vec::with_capacity(configs.len());
    let pi_envs = Arc::new(pi_envs.unwrap_or_default());
    for (agent_index, agent) in configs.into_iter().enumerate() {
        if stop.requested() || maa_state.runs.is_closed() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        let started = start_single_agent(AgentLaunch {
            timeouts: timeout_tx.clone(),
            events: Arc::clone(&events),
            agent,
            agent_index,
            stop: stop.clone(),
            instance_id: instance_id.clone(),
            cwd: cwd.clone(),
            tcp_compat_mode,
            resource: resource.clone(),
            controller: controller.clone(),
            tasker: tasker.clone(),
            pi_envs: Arc::clone(&pi_envs),
        }).await.map_err(|error| format!("Agent start failed: {error}"))?;
        agents.push(started);
    }

    let names = reset_state.then(|| tasks.iter()
        .map(|task| task.task_name.clone().unwrap_or_else(|| task.entry.clone()))
        .collect::<Vec<_>>());
    debug!("[start_tasks] Submitting {} tasks...", tasks.len());
    let task_ids_ret;
    let mut submitted = crate::SubmittedJobs::default();
    {
        // 初始化/追加后端 TaskRunState（单一真相来源）并缓存 task_ids
        debug!(
            "[start_tasks] Updating TaskRunState (reset_state={})...",
            reset_state
        );
        let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get_mut(&instance_id)
            .ok_or("Instance not found")?;
        if instance.start_generation != start_generation || stop.requested() || maa_state.runs.is_closed() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        instance.agents.append(&mut agents);
        // A stop cannot slip between validating the generation and starting telemetry.
        if let Some(names) = names {
            maapetit_telemetry::on_run_start(&instance_id, &names, controller_info.as_ref());
        }
        // 持锁提交，确保任务开始回调不会早于遥测元数据登记，且遵循 instances -> RUNS 锁顺序
        let mut telemetry_posting = maapetit_telemetry::begin_posting(&instance_id);
        if reset_state {
            // 首批：重置任务运行状态
            let state = &mut instance.task_run_state;
            state.statuses.clear();
            state.mappings.clear();
            state.pending_task_ids.clear();
            state.current_task_index = 0;
        }
        for (idx, task) in tasks.iter().enumerate() {
            debug!("[start_tasks] Preparing task {}: entry={}", idx, task.entry);

            info!(
                "[start_tasks] Calling post_task: entry={}, override_len={}",
                task.entry,
                task.pipeline_override.len()
            );
            match tasker.post_task(&task.entry, &task.pipeline_override) {
                Ok(job) if job.id == 0 => warn!("Invalid task ID for {}", task.entry),
                Ok(job) => {
                    info!("[start_tasks] post_task returned task_id: {}", job.id);
                    #[cfg(windows)]
                    {
                        regular |= task.entry != "MaaPetit_Exploration";
                    }
                    if reset_state {
                        submitted.accepted(job.id, idx + 1, &task.entry, task.task_name.as_deref());
                    }
                    instance
                        .task_run_state
                        .register(job.id, task.selected_task_id.as_deref());
                    if let Some(posting) = telemetry_posting.as_mut() {
                        posting.register(
                            job.id,
                            maapetit_telemetry::TaskMeta {
                                // 缺少 interface 任务名时退回 entry，保证 Span 有可读的名字
                                name: task.task_name.clone().unwrap_or_else(|| task.entry.clone()),
                                options: task.options.clone().unwrap_or_default(),
                            },
                        );
                    }
                    debug!(
                        "[start_tasks] Task {} submitted successfully, task_id: {}",
                        idx, job.id
                    );
                }
                Err(_e) => {
                    warn!("[start_tasks] Failed to post task: {}", task.entry);
                }
            }
        }
        let task_ids = &instance.task_run_state.pending_task_ids;
        if task_ids.is_empty() {
            drop(telemetry_posting);
            if reset_state {
                instance.task_run_state.overall_status = Some("Failed".into());
                maapetit_telemetry::on_run_start_failed(&instance_id);
            }
            return Err("没有任务成功提交".into());
        }
        task_ids_ret = task_ids.clone();
        debug!(
            "[start_tasks] All tasks submitted, total: {} task_ids",
            task_ids.len()
        );
        drop(telemetry_posting);
    }

    // 通知所有客户端：任务已启动，需刷新运行时状态
    super::utils::emit_state_changed(&events, &instance_id, "task-started");

    info!(
        "[start_tasks] start_tasks completed successfully, returning {} task_ids",
        task_ids_ret.len()
    );

    Ok(Jobs {
        submitted,
        timeouts,
        #[cfg(windows)]
        regular,
        #[cfg(windows)]
        power: None,
        ids: task_ids_ret.into_boxed_slice(),
        tasker,
        _resource: resource,
        expected: tasks.len(),
    })
}

/// 停止所有 Agent 的核心实现（Tauri invoke 和 HTTP handler 共享）
pub fn stop_agent(maa_state: &Arc<MaaState>, instance_id: &str) -> Result<(), String> {
    info!("stop_agent called for instance: {}", instance_id);

    let agents = {
        let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;
        instance.start_generation = instance.start_generation.wrapping_add(1);
        std::mem::take(&mut instance.agents)
    };
    crate::agent::disconnect_agents(&maa_state.runs, agents);
    Ok(())
}

/// 仅终止实例当前关联的 Agent 子进程，而不提前断开或销毁 SDK Client。
/// 用于强制停止超时场景：先关闭 IPC 对端让 `MaaTasker` 尽快退出运行态，
/// 待 `group.running()` 返回 false 后再由 `stop_agent` 安全断开并销毁 Client。
pub fn terminate_agent_processes(
    maa_state: &Arc<MaaState>,
    instance_id: &str,
) -> Result<(), String> {
    info!(
        "terminate_agent_processes called for instance: {}",
        instance_id
    );
    let mut instances = maa_state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;
    for agent in &mut instance.agents {
        agent.kill_process();
    }
    Ok(())
}

/// Unregister custom actions before allowing the next run to register its own.
#[cfg(all(test, windows))]
mod agent_job_tests {
    use super::agent_job::create_kill_on_close_job;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use windows::Win32::System::Threading::WaitForSingleObject;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::JobObjects::AssignProcessToJobObject;

    #[test]
    fn closing_kill_on_close_job_terminates_assigned_child() {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let job = create_kill_on_close_job().expect("create kill-on-close job");
        let mut child = Command::new("cmd.exe")
            .args(["/d", "/c", "set /p line="]).stdin(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn child");

        unsafe {
            AssignProcessToJobObject(job, HANDLE(child.as_raw_handle()))
                .expect("assign child to job");
            CloseHandle(job).expect("close job handle");
        }

        // The process handle is valid while child is owned here.
        let exited = unsafe { WaitForSingleObject(HANDLE(child.as_raw_handle()), 3000) } == WAIT_OBJECT_0;
        if !exited { let _ = child.kill(); }
        child.wait().unwrap();
        assert!(exited, "child process should be terminated when job closes");
    }
}

#[cfg(test)]
mod agent_runtime_tests {
    use super::*;

    #[test]
    fn cancellation_reaches_the_child_during_native_connect() {
        #[cfg(windows)]
        let mut command = {
            use std::os::windows::process::CommandExt;
            let mut cmd = Command::new("cmd.exe");
            cmd.args(["/d", "/c", "set /p line="]).creation_flags(0x0800_0000);
            cmd
        };
        #[cfg(not(windows))]
        let mut command = Command::new("cat");
        let child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let (mut process, stdout, _) = Process::attach(child);
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let eof = std::io::copy(&mut stdout.unwrap(), &mut std::io::sink());
            let _ = tx.send(eof);
        });
        let stop = crate::StopSignal::default();
        process.handshake(&stop, || {
            stop.set(crate::StopReason::User);
            rx.recv_timeout(Duration::from_secs(3)).expect("child did not close stdout").unwrap();
        });
    }

    #[test]
    fn closing_the_output_queue_drains_both_streams_in_order() {
        let (tx, rx) = std::sync::mpsc::sync_channel(4);
        tx.send(("stdout", "first".into())).unwrap();
        tx.send(("stderr", "last".into())).unwrap();
        drop(tx);
        assert_eq!(batch(&rx, Duration::from_secs(1)), Some(("mixed", "first\nlast".into())));
        assert!(batch(&rx, Duration::ZERO).is_none());
    }

    #[test]
    fn parses_structured_radiant_catch_event() {
        let line = concat!(
            "__MAAPETIT_EVENT_V1__",
            r#"{"v":1,"event_id":"1d8ee7b79ce34f92bbf2281c64ec93ab","kind":"fishing.radiant_catch","occurred_at":"2026-12-12T16:08:01.284+08:00","data":{"mode":"coastal","fish_name":"青鱼","cast_index":12}}"#
        );
        let event = parse_agent_event_line(line)
            .expect("parse client event")
            .expect("recognized client event");
        assert_eq!(event.v, 1);
        assert_eq!(event.kind, "fishing.radiant_catch");
        assert_eq!(event.instance_id, "");
        assert_eq!(event.data.mode, "coastal");
        assert_eq!(event.data.fish_name.as_deref(), Some("青鱼"));
        assert_eq!(event.data.cast_index, Some(12));
    }

    #[test]
    fn ignores_plain_output_and_rejects_malformed_client_events() {
        assert!(parse_agent_event_line("normal agent output")
            .expect("plain output")
            .is_none());
        assert!(parse_agent_event_line("__MAAPETIT_EVENT_V1__not-json").is_err());
        assert!(parse_agent_event_line(concat!(
            "__MAAPETIT_EVENT_V1__",
            r#"{"v":2,"event_id":"1d8ee7b79ce34f92bbf2281c64ec93ab","kind":"fishing.radiant_catch","occurred_at":"now","data":{"mode":"coastal","fish_name":null,"cast_index":null}}"#
        ))
        .is_err());
        assert!(parse_agent_event_line(concat!(
            "__MAAPETIT_EVENT_V1__",
            r#"{"v":1,"event_id":"bad id","kind":"fishing.radiant_catch","occurred_at":"now","data":{"mode":"coastal","fish_name":null,"cast_index":null}}"#
        ))
        .is_err());
    }

    #[test]
    fn connect_timeout_defaults_to_bounded_value() {
        assert_eq!(
            effective_connect_timeout(None),
            DEFAULT_AGENT_CONNECT_TIMEOUT_MS
        );
        // 显式 `-1`（MaaFramework 的无限等待）也必须被收敛。
        assert_eq!(
            effective_connect_timeout(Some(-1)),
            DEFAULT_AGENT_CONNECT_TIMEOUT_MS
        );
        // 误配的 `0` / 其他非正值同样不能透传给底层。
        assert_eq!(
            effective_connect_timeout(Some(0)),
            DEFAULT_AGENT_CONNECT_TIMEOUT_MS
        );
        assert_eq!(
            effective_connect_timeout(Some(-5)),
            DEFAULT_AGENT_CONNECT_TIMEOUT_MS
        );
        assert_eq!(effective_connect_timeout(Some(5_000)), 5_000);
    }

    #[cfg(windows)]
    #[test]
    fn probes_only_python_executables() {
        assert!(is_python_executable(Path::new(r"C:\app\python\python.exe")));
        assert!(is_python_executable(Path::new("./python/PYTHON.EXE")));
        assert!(!is_python_executable(Path::new("./python/python3.dll")));
        assert!(!is_python_executable(Path::new("./node/node.exe")));
    }

    #[cfg(unix)]
    #[test]
    fn resolves_bundled_windows_python_to_unix_interpreter() {
        use std::fs;

        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let unique = format!(
            "maapetit-agent-exec-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        );
        let guard = TempDirGuard(std::env::temp_dir().join(unique));
        let cwd = &guard.0;
        fs::create_dir_all(cwd.join(".venv/bin")).unwrap();
        let venv_python = cwd.join(".venv/bin/python3");
        fs::write(&venv_python, b"").unwrap();
        let cwd_str = cwd.to_str().unwrap();

        let venv = resolve_agent_exec_path_with_env("./python/python.exe", cwd_str, None);
        assert_eq!(venv, venv_python);
        assert_eq!(
            resolve_agent_exec_path_with_env("./python/python.exe", cwd_str, Some("   \t ")),
            venv_python
        );
        assert_eq!(
            resolve_agent_exec_path_with_env("python3.12", cwd_str, None),
            PathBuf::from("python3.12")
        );
        assert_eq!(
            resolve_agent_exec_path_with_env("/opt/python/bin/python3", cwd_str, None),
            PathBuf::from("/opt/python/bin/python3")
        );
        assert_eq!(
            resolve_agent_exec_path_with_env(
                "./python/python.exe",
                cwd.join("missing").to_str().unwrap(),
                None
            ),
            PathBuf::from("python3")
        );
        assert_eq!(
            resolve_agent_exec_path_with_env(
                "./python/python.exe",
                cwd_str,
                Some(" /custom/venv/bin/python ")
            ),
            PathBuf::from("/custom/venv/bin/python")
        );
        assert_eq!(
            resolve_agent_exec_path_with_env(
                "./python/python.exe",
                cwd_str,
                Some("./.venv/bin/python3")
            ),
            venv_python
        );
    }

    #[cfg(unix)]
    #[test]
    fn probes_only_python_executables_on_unix() {
        assert!(is_python_executable(Path::new("python")));
        assert!(is_python_executable(Path::new("python3")));
        assert!(is_python_executable(Path::new("/usr/bin/python3.12")));
        assert!(!is_python_executable(Path::new("python.")));
        assert!(!is_python_executable(Path::new("python3.")));
        assert!(!is_python_executable(Path::new("python.3")));
        assert!(!is_python_executable(Path::new("python3.so")));
        assert!(!is_python_executable(Path::new("python3.12-config")));
        assert!(!is_python_executable(Path::new("./node")));
    }

    #[cfg(all(windows, debug_assertions))]
    #[test]
    fn bundled_python_takes_precedence_over_the_dev_venv() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let resolve = || resolve_agent_exec_path("./python/python.exe", root.to_str().unwrap());
        let venv = root.join(".venv/Scripts/python.exe");
        std::fs::create_dir_all(venv.parent().unwrap()).unwrap();
        std::fs::write(&venv, []).unwrap();
        assert_eq!(resolve(), venv);

        let bundled = root.join("python/python.exe");
        std::fs::create_dir_all(bundled.parent().unwrap()).unwrap();
        std::fs::write(&bundled, []).unwrap();
        assert_eq!(resolve(), bundled);
    }

    #[cfg(windows)]
    #[test]
    fn missing_dll_exit_code_becomes_readable_error() {
        let error = classify_runtime_probe(Some(-1073741515), false, "", "").unwrap_err();
        assert!(error.contains("0xC0000135"), "unexpected: {error}");
        assert!(error.contains("解压不完整"));
    }

    #[test]
    fn zero_output_with_exit_code_names_the_exit_code() {
        let error = classify_runtime_probe(Some(7), false, "", "").unwrap_err();
        assert!(error.contains("退出码 7"));
        assert!(error.contains("0x00000007"));
        assert!(error.contains("无法启动"));
    }

    #[test]
    fn zero_output_without_exit_code_is_reported() {
        let error = classify_runtime_probe(None, false, "", "").unwrap_err();
        assert!(error.contains("没有任何输出"));
    }

    #[test]
    fn python_traceback_is_kept_for_humans() {
        let stderr = "Traceback (most recent call last):\n  File \"main.py\", line 3, in <module>\nImportError: no maa\n";
        let error = classify_runtime_probe(Some(1), false, "", stderr).unwrap_err();
        // 面向用户的是最后一行的真实原因，而不是 `Traceback (most recent call last):`。
        assert!(error.contains("ImportError: no maa"), "unexpected: {error}");
        assert!(!error.contains("Traceback (most recent call last):"));
        assert!(error.contains("退出码 1"));
        assert!(!error.contains("Some("), "unexpected: {error}");
    }

    #[test]
    fn exception_line_wins_over_trailing_warning() {
        let stderr = "Traceback (most recent call last):\n  File \"x.py\", line 1, in <module>\nModuleNotFoundError: No module named 'maa'\n  warnings.warn(\"deprecated\")\n";
        let error = classify_runtime_probe(Some(1), false, "", stderr).unwrap_err();
        assert!(
            error.contains("ModuleNotFoundError: No module named 'maa'"),
            "unexpected: {error}"
        );
    }

    #[test]
    fn probe_stderr_without_traceback_falls_back_to_last_line() {
        let error = classify_runtime_probe(Some(2), false, "", "fatal: cannot init\n").unwrap_err();
        assert!(error.contains("fatal: cannot init"), "unexpected: {error}");
        assert!(error.contains("退出码 2"));
    }

    #[test]
    fn missing_exit_code_is_reported_as_unknown() {
        let error = classify_runtime_probe(None, false, "", "boom\n").unwrap_err();
        assert!(error.contains("退出码 未知"), "unexpected: {error}");
    }

    #[test]
    fn healthy_version_output_passes() {
        assert!(classify_runtime_probe(Some(0), true, "3.12.10 (main)", "").is_ok());
    }

    #[test]
    fn recent_output_keeps_only_the_tail() {
        let recent = recent_output_new();
        for index in 0..(RECENT_OUTPUT_LINES + 3) {
            push_recent_output(&recent, "stdout", &format!("line-{index}"));
        }
        let tail = recent_output_tail(&recent);
        assert!(!tail.contains("line-0"));
        assert!(tail.contains(&format!("line-{}", RECENT_OUTPUT_LINES + 2)));
        assert_eq!(tail.matches('|').count(), RECENT_OUTPUT_LINES - 1);
    }

    #[test]
    fn probe_output_is_truncated_for_display() {
        let long = "x".repeat(1000);
        let truncated = truncate_for_log(&long, 10);
        assert_eq!(truncated.chars().count(), 11);
        assert!(truncated.ends_with('…'));
        assert_eq!(truncate_for_log("short", 10), "short");
    }
}
