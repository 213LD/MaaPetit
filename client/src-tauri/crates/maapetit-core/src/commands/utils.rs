//! 辅助函数
//!
//! 提供路径处理和其他通用工具函数

use super::types::{MaaCallbackEvent, MaaState};
use crate::events::{CoreEvent, EventBus};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

/// 发送回调事件（经统一事件总线分发到 WebSocket 与可选桌面宿主）
pub fn emit_callback_event<S: Into<String>>(events: &EventBus, message: S, details: S) {
    events.emit(CoreEvent::MaaCallback(MaaCallbackEvent {
        instance_id: None,
        message: message.into(),
        details: details.into(),
    }));
}

/// 任务和节点回调可能早于前端的任务映射刷新，随原始消息传递所属实例。
pub fn emit_instance_callback(events: &EventBus, instance_id: &str, message: &str, details: &str) {
    events.emit(CoreEvent::MaaCallback(MaaCallbackEvent {
        instance_id: Some(instance_id.to_owned()),
        message: message.to_owned(),
        details: details.to_owned(),
    }));
}

/// 发送实例状态变更事件（经统一事件总线分发到 WebSocket 与可选桌面宿主）
///
/// 桌面端和 WebUI 端都会收到此事件，用于刷新 `isRunning`、连接状态等运行时信息。
pub fn emit_state_changed(events: &EventBus, instance_id: &str, kind: &str) {
    events.emit(CoreEvent::StateChanged {
        instance_id: instance_id.to_string(),
        kind: kind.to_string(),
    });
}

fn emit_task_data_changed(events: &EventBus) {
    events.emit(CoreEvent::FishingStatsChanged);
    events.emit(CoreEvent::HarvestStatsChanged);
    events.emit(CoreEvent::RedeemCodesChanged);
}

/// 处理 MaaFramework 任务回调，在 Rust 侧更新 TaskRunState（单一真相来源）
///
/// 应在 tasker sink 中调用，在 `emit_instance_callback` 之前处理任务状态变更。
/// 负责跟踪 Tasker.Task.Starting / Succeeded / Failed，并在所有任务完成后
/// 更新 `overall_status` 并发射 `tasks-completed` 事件。
pub fn handle_task_callback(
    maa_state: &Arc<MaaState>,
    events: &EventBus,
    instance_id: &str,
    message: &str,
    details: &str,
) {
    let is_started = message == "Tasker.Task.Starting";
    let is_succeeded = message == "Tasker.Task.Succeeded";
    let is_failed = message == "Tasker.Task.Failed";

    if !is_started && !is_succeeded && !is_failed {
        return;
    }

    // 解析 task_id
    let task_id: i64 = match serde_json::from_str::<serde_json::Value>(details)
        .ok()
        .and_then(|v| v.get("task_id").and_then(|id| id.as_i64()))
    {
        Some(id) => id,
        None => return,
    };

    let completed_agents = {
        let mut instances = match maa_state.instances.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let instance = match instances.get_mut(instance_id) {
            Some(i) => i,
            None => return,
        };
        let Some(pos) = instance.task_ids.iter().position(|&id| id == task_id) else {
            // 手动停止会先清空 task_ids，任务退出时仍可能写入最终数据。
            // 迟到或重复的终态只通知刷新，不参与当前队列和遥测结算。
            drop(instances);
            if !is_started {
                emit_task_data_changed(events);
            }
            return;
        };
        let state = &mut instance.task_run_state;

        if is_started {
            // 任务开始：定位该任务在队列中的索引，更新当前索引和状态
            if let Some(idx) = state.pending_task_ids.iter().position(|&id| id == task_id) {
                state.current_task_index = idx;
            }
            if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                state.statuses.insert(selected_id, "running".to_string());
            }
            None // 未完成
        } else {
            // 不等待常驻辅助结束；失败、成功回调均结算普通任务的电源请求。
            #[cfg(windows)]
            if let Some(power) = instance.task_power.as_mut() {
                power.on_finished(task_id);
            }
            // 任务成功或失败
            let status_str = if is_succeeded { "succeeded" } else { "failed" };
            if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                state.statuses.insert(selected_id, status_str.to_string());
            }

            // pending_task_ids 是完整历史，不能用可选的 selected_task_id 判定结束。
            instance.task_ids.swap_remove(pos);
            instance.task_failed |= is_failed;
            if instance.task_ids.is_empty() {
                let result = if instance.task_failed { "Failed" } else { "Succeeded" };
                state.overall_status = Some(result.to_string());
                #[cfg(windows)]
                {
                    instance.task_power = None;
                }
                // 与完成状态一同移出本轮 Agent。自然结束不能递增启动代数，
                // 否则会取消正在启动的新一轮；断开和等待进程必须在锁外进行。
                Some((
                    std::mem::take(&mut instance.agent_clients),
                    std::mem::take(&mut instance.agent_children),
                ))
            } else {
                None
            }
        }
    };
    let all_done = completed_agents.is_some();
    if let Some((clients, children)) = completed_agents {
        super::maa_agent::shutdown_agents(clients, children);
    }

    // 遥测埋点（锁外调用，仅操作 telemetry 内部的 RUNS 锁）
    if is_started {
        super::telemetry::on_task_start(instance_id, task_id);
    } else {
        super::telemetry::on_task_finished(instance_id, task_id, is_succeeded);
        emit_task_data_changed(events);
    }
    if all_done {
        super::telemetry::on_run_finished(instance_id);
    }

    // 通知前端刷新状态
    emit_state_changed(events, instance_id, "task-progress");
    if all_done {
        emit_state_changed(events, instance_id, "tasks-completed");
    }
}

/// 发送配置变更事件（经统一事件总线分发到 WebSocket 与可选桌面宿主）
///
/// 各客户端收到后应重新拉取配置并 `importConfig`（需配合 `consumeSelfSave` 跳过自身触发）。
pub fn emit_config_changed(events: &EventBus) {
    events.emit(CoreEvent::ConfigChanged);
}

/// 运行时项目基础目录覆盖（由无头宿主在启动时按 `--base-dir` 注入）。
static BASE_DIR_OVERRIDE: OnceLock<PathBuf> = OnceLock::new();

/// 运行时应用数据目录覆盖（由无头宿主在启动时按 `--data-dir` 注入）。
static DATA_DIR_OVERRIDE: OnceLock<PathBuf> = OnceLock::new();

/// 设置运行时项目基础目录与数据目录覆盖（每项仅首次调用生效）。
///
/// 供无头守护进程在启动早期将 `--base-dir` / `--data-dir` 注入核心路径决议；
/// 桌面端不调用本函数，继续使用平台默认目录解析。
pub fn set_runtime_dirs(base_dir: Option<PathBuf>, data_dir: Option<PathBuf>) {
    if let Some(dir) = base_dir {
        let _ = BASE_DIR_OVERRIDE.set(normalize_runtime_dir(&dir));
    }
    if let Some(dir) = data_dir {
        let _ = DATA_DIR_OVERRIDE.set(normalize_runtime_dir(&dir));
    }
}

/// 决议单个运行时目录：优先返回已注入覆盖路径，否则执行默认回退逻辑。
fn resolve_dir_with_override<F>(
    override_dir: Option<&std::path::Path>,
    fallback: F,
) -> Result<PathBuf, String>
where
    F: FnOnce() -> Result<PathBuf, String>,
{
    match override_dir {
        Some(dir) => Ok(dir.to_path_buf()),
        None => fallback(),
    }
}

/// 规范化运行时目录覆盖路径，保留非 UTF-8 字节并避免将 `.` 折叠为空路径。
fn normalize_runtime_dir(path: &std::path::Path) -> PathBuf {
    let normalized = normalize_path_ref(path);
    if normalized.as_os_str().is_empty() && !path.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        normalized
    }
}

/// 获取默认应用数据目录（未设置覆盖时的平台约定路径）。
fn default_app_data_dir() -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").map_err(|_| "无法获取 HOME 环境变量".to_string())?;
        let path = PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("MXU");
        Ok(path)
    }

    #[cfg(not(target_os = "macos"))]
    {
        // Windows/Linux 保持便携式，使用基础目录（默认 exe 所在目录）
        get_exe_directory()
    }
}

/// 获取应用数据目录
/// - 若宿主已注入覆盖路径（如 `maapetitd --data-dir`），优先返回覆盖路径
/// - macOS: ~/Library/Application Support/MXU/
/// - Windows/Linux: exe 所在目录（保持便携式部署）
pub fn get_app_data_dir() -> Result<PathBuf, String> {
    resolve_dir_with_override(
        DATA_DIR_OVERRIDE.get().map(PathBuf::as_path),
        default_app_data_dir,
    )
}

/// 规范化 `Path`：移除冗余的 `.`、折叠 `..`，保留非 UTF-8 路径字节。
fn normalize_path_ref(path: &std::path::Path) -> PathBuf {
    use std::path::Component;

    let mut components = Vec::new();

    for component in path.components() {
        match component {
            // 跳过当前目录标记 "."
            Component::CurDir => {}
            // 处理父目录 ".."：如果栈顶是普通目录则弹出，否则保留
            Component::ParentDir => {
                if matches!(components.last(), Some(Component::Normal(_))) {
                    components.pop();
                } else {
                    components.push(component);
                }
            }
            // 保留其他组件（Prefix、RootDir、Normal）
            _ => components.push(component),
        }
    }

    // 重建路径
    components.into_iter().collect()
}

/// 规范化路径：移除冗余的 `.`、处理 `..`、统一分隔符
/// 使用 Path::components() 解析，不需要路径实际存在
pub fn normalize_path(path: &str) -> PathBuf {
    normalize_path_ref(std::path::Path::new(path))
}

/// 获取日志目录（应用数据目录下的 debug 子目录）
pub fn get_logs_dir() -> PathBuf {
    get_app_data_dir()
        .unwrap_or_else(|_| {
            // 回退到 exe 目录
            let exe_path = std::env::current_exe().unwrap_or_default();
            exe_path
                .parent()
                .unwrap_or(std::path::Path::new("."))
                .to_path_buf()
        })
        .join("debug")
}

/// 获取默认项目基础目录（未设置覆盖时的开发/发布约定路径）。
fn default_exe_directory() -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    {
        // Lets a debug build run against a separate home, such as sample data for screenshots.
        if let Some(home) = std::env::var_os("MAAPETIT_DEV_HOME") {
            return Ok(normalize_path(&PathBuf::from(home).to_string_lossy()));
        }
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        Ok(normalize_path(&repo_root.to_string_lossy()))
    }
    #[cfg(not(debug_assertions))]
    {
        let exe_path = std::env::current_exe().map_err(|e| format!("获取 exe 路径失败: {}", e))?;
        exe_path
            .parent()
            .map(|p| p.to_path_buf())
            .ok_or_else(|| "无法获取 exe 所在目录".to_string())
    }
}

/// 获取项目基础目录（默认 exe 所在目录；若宿主通过 `set_runtime_dirs` 注入覆盖则优先返回覆盖路径）
pub fn get_exe_directory() -> Result<PathBuf, String> {
    resolve_dir_with_override(
        BASE_DIR_OVERRIDE.get().map(PathBuf::as_path),
        default_exe_directory,
    )
}

#[cfg(debug_assertions)]
fn find_venv_maafw_dir(root: &std::path::Path, library: &str) -> Option<PathBuf> {
    for venv in [".venv", "venv"] {
        #[cfg(windows)]
        {
            let candidate = root.join(venv).join("Lib/site-packages/maa/bin");
            if candidate.join(library).is_file() {
                return Some(candidate);
            }
        }
        #[cfg(not(windows))]
        if let Ok(entries) = std::fs::read_dir(root.join(venv).join("lib")) {
            for entry in entries.flatten() {
                let candidate = entry.path().join("site-packages/maa/bin");
                if candidate.join(library).is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// 获取可执行文件所在目录下的 maafw 子目录；
/// debug 构建下若缺少主动态库，按约定回退到 `.venv` 中 `uv sync` 安装的 `maa/bin`。
pub fn get_maafw_dir() -> Result<PathBuf, String> {
    let exe_dir = get_exe_directory()?;
    let default_dir = exe_dir.join("maafw");
    #[cfg(debug_assertions)]
    {
        let library = maa_library_filename();
        if !default_dir.join(library).is_file() {
            if let Some(venv_bin) = find_venv_maafw_dir(&exe_dir, library) {
                return Ok(venv_bin);
            }
        }
    }
    Ok(default_dir)
}

/// MaaFramework 在当前平台的主动态库文件名。
pub fn maa_library_filename() -> &'static str {
    #[cfg(windows)]
    return "MaaFramework.dll";
    #[cfg(target_os = "macos")]
    return "libMaaFramework.dylib";
    #[cfg(target_os = "linux")]
    return "libMaaFramework.so";
}

/// 运行时标识（由宿主在启动时注入，如 `Tauri/2.x.x`；无头模式下默认 `Headless`）。
static USER_AGENT_RUNTIME: OnceLock<String> = OnceLock::new();

/// 设置 `build_user_agent` 使用的运行时标识（仅首次调用生效）。
pub fn set_user_agent_runtime(runtime: impl Into<String>) {
    let _ = USER_AGENT_RUNTIME.set(runtime.into());
}

/// 获取当前宿主运行时版本标识（桌面壳下从 `Tauri/<version>` 提取版本号，无头模式下回退为 `headless`）。
pub fn runtime_version() -> String {
    match USER_AGENT_RUNTIME.get().map(String::as_str) {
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
        .map(String::as_str)
        .unwrap_or("Headless");
    format!("MXU/{} ({}; {}) {}", version, os, arch, runtime)
}

/// 原子写入文件：先写入同目录唯一 `.tmp` 临时文件并落盘 (`sync_all`)，再原子重命名覆盖目标文件。
pub fn write_atomic(path: &std::path::Path, bytes: impl AsRef<[u8]>) -> Result<(), std::io::Error> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let pid = std::process::id();
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = match path.file_name().and_then(|n| n.to_str()) {
        Some(name) => format!("{name}.{pid}.{seq}.tmp"),
        None => format!("write.{pid}.{seq}.tmp"),
    };
    let tmp_path = path.with_file_name(tmp_name);
    let write_res = (|| -> Result<(), std::io::Error> {
        let mut file = std::fs::File::create(&tmp_path)?;
        file.write_all(bytes.as_ref())?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp_path, path)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn unmapped_terminal_events_finish_once_and_preserve_failures() {
        for (terminal, expected) in [("Tasker.Task.Failed", "Failed"), ("Tasker.Task.Succeeded", "Succeeded")] {
            let state = Arc::new(MaaState::default());
            let events = EventBus::new(32);
            let mut rx = events.subscribe();
            {
                let mut instances = state.instances.lock().unwrap();
                let instance = instances.entry("api".into()).or_default();
                instance.task_ids = vec![1, 2];
                instance.task_run_state.pending_task_ids = vec![1, 2];
                instance.task_run_state.mappings.insert(2, "ui".into());
            }
            handle_task_callback(&state, &events, "api", terminal, r#"{"task_id":1}"#);
            assert_eq!(state.instances.lock().unwrap()["api"].task_ids, [2]);
            for _ in 0..2 {
                handle_task_callback(&state, &events, "api", "Tasker.Task.Succeeded", r#"{"task_id":2}"#);
            }
            let instances = state.instances.lock().unwrap();
            let run = &instances["api"].task_run_state;
            assert_eq!(run.overall_status.as_deref(), Some(expected));
            assert_eq!(run.pending_task_ids, [1, 2]);
            let mut completed = 0;
            while let Ok(event) = rx.try_recv() {
                if matches!(event, CoreEvent::StateChanged { kind, .. } if kind == "tasks-completed") {
                    completed += 1;
                }
            }
            assert_eq!(completed, 1);
        }
    }

    #[test]
    fn late_callbacks_after_stop_only_refresh_persisted_data() {
        let state = Arc::new(MaaState::default());
        let events = EventBus::new(16);
        let mut rx = events.subscribe();
        {
            let mut instances = state.instances.lock().unwrap();
            let instance = instances.entry("q".into()).or_default();
            // 停止已清空 task_ids，但保留本轮历史和取消结果。
            instance.task_run_state.pending_task_ids.push(1);
            instance.task_run_state.overall_status = Some("Failed".into());
        }
        let details = r#"{"task_id":1}"#;
        handle_task_callback(&state, &events, "q", "Tasker.Task.Starting", details);
        assert!(rx.try_recv().is_err());
        for terminal in ["Tasker.Task.Failed", "Tasker.Task.Succeeded"] {
            handle_task_callback(&state, &events, "q", terminal, details);
            assert!(matches!(rx.try_recv(), Ok(CoreEvent::FishingStatsChanged)));
            assert!(matches!(rx.try_recv(), Ok(CoreEvent::HarvestStatsChanged)));
            assert!(matches!(rx.try_recv(), Ok(CoreEvent::RedeemCodesChanged)));
            assert!(rx.try_recv().is_err());
            let instances = state.instances.lock().unwrap();
            assert_eq!(instances["q"].task_run_state.overall_status.as_deref(), Some("Failed"));
        }
    }

    #[test]
    fn stale_stop_cannot_repost_or_disconnect_a_replacement_instance() {
        use super::super::{maa_agent::stop_agent_if_current, maa_core::stop_task_impl};
        let state = Arc::new(MaaState::default());
        state.instances.lock().unwrap().entry("q".into()).or_default();
        let token = stop_task_impl(&state, "q", None).unwrap().unwrap();
        assert!(stop_agent_if_current(&state, "q", Some(&token)).unwrap());
        assert_eq!(stop_task_impl(&state, "q", Some(&token)).unwrap().as_ref(), Some(&token));
        state.instances.lock().unwrap().insert("q".into(), Default::default());
        assert!(stop_task_impl(&state, "q", Some(&token)).unwrap().is_none());
        assert!(!stop_agent_if_current(&state, "q", Some(&token)).unwrap());
        let instances = state.instances.lock().unwrap();
        assert_eq!(instances["q"].start_generation, 0);
        assert!(!instances["q"].stop_in_progress);
    }

    #[test]
    fn completion_event_cannot_cancel_a_new_start_on_the_same_instance() {
        // 同步事件接收器在完成通知返回前模拟另一个客户端接管同一实例。
        struct Restart(Arc<MaaState>);
        impl crate::events::EventSink for Restart {
            fn emit(&self, event: &CoreEvent) -> bool {
                if matches!(event, CoreEvent::StateChanged { kind, .. } if kind == "tasks-completed") {
                    let mut instances = self.0.instances.try_lock().expect("event outside lock");
                    let instance = instances.get_mut("queue").unwrap();
                    assert!(instance.task_ids.is_empty());
                    instance.start_generation = 42;
                    instance.task_ids.push(2);
                }
                true
            }
        }
        let state = Arc::new(MaaState::default());
        let events = EventBus::with_sink(16, Arc::new(Restart(state.clone())));
        {
            let mut instances = state.instances.lock().unwrap();
            let instance = instances.entry("queue".to_string()).or_default();
            instance.start_generation = 41;
            instance.task_ids.push(1);
            let run = &mut instance.task_run_state;
            run.pending_task_ids.push(1);
            run.mappings.insert(1, "first".to_string());
            run.statuses.insert("first".to_string(), "running".to_string());
        }
        handle_task_callback(&state, &events, "queue", "Tasker.Task.Succeeded", r#"{"task_id":1}"#);
        let instances = state.instances.lock().unwrap();
        assert_eq!(instances["queue"].start_generation, 42);
        assert_eq!(instances["queue"].task_ids, [2]);
    }

    #[test]
    fn resolve_dir_with_override_prefers_override_without_calling_fallback() {
        let overridden = Path::new("/srv/maapetit/custom");
        let resolved = resolve_dir_with_override(Some(overridden), || {
            Err("fallback should not be invoked when override is set".to_string())
        })
        .expect("override should take precedence");

        assert_eq!(resolved, overridden);
    }

    #[test]
    fn resolve_dir_with_override_uses_fallback_when_unset() {
        let resolved =
            resolve_dir_with_override(None, || Ok(PathBuf::from("/opt/maapetit/default")))
                .expect("fallback should resolve when override is unset");
        assert_eq!(resolved, PathBuf::from("/opt/maapetit/default"));

        let err = resolve_dir_with_override(None, || Err("missing default dir".to_string()));
        assert_eq!(err, Err("missing default dir".to_string()));
    }

    #[test]
    fn normalize_runtime_dir_collapses_dots_and_preserves_current_dir() {
        assert_eq!(
            normalize_runtime_dir(Path::new("/srv/app/./sub/../data")),
            PathBuf::from("/srv/app/data")
        );
        assert_eq!(normalize_runtime_dir(Path::new(".")), PathBuf::from("."));
    }

    #[test]
    fn write_atomic_handles_concurrent_writes_without_tmp_collision() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::{Arc, Barrier};

        static SEQ: AtomicU64 = AtomicU64::new(1);
        let dir = std::env::temp_dir().join(format!(
            "maapetit-write-atomic-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let target = Arc::new(dir.join("mxu-MaaPetit.json"));
        let workers = 8usize;
        let barrier = Arc::new(Barrier::new(workers));
        let mut handles = Vec::with_capacity(workers);

        for idx in 0..workers {
            let target = Arc::clone(&target);
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                let payload = format!("{{\"worker\":{idx}}}");
                barrier.wait();
                for _ in 0..5 {
                    write_atomic(&target, &payload).unwrap();
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }

        let final_content = std::fs::read_to_string(target.as_ref()).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&final_content).unwrap();
        assert!(parsed.get("worker").and_then(|v| v.as_u64()).is_some());

        let leftover_tmps: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmps.is_empty(), "leftover tmp files: {leftover_tmps:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
