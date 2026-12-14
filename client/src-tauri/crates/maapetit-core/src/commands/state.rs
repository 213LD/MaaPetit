//! 状态查询命令
//!
//! 提供实例状态和缓存数据查询功能

use std::collections::HashMap;

use super::types::{AllInstanceStates, InstanceRuntime, InstanceState, MaaState};

fn snapshot_instance_state(instance: &mut InstanceRuntime) -> InstanceState {
    // 通过 Maa API 查询真实状态
    let is_running = instance.tasker.as_ref().is_some_and(|t| t.running());

    if !is_running && instance.stop_in_progress {
        instance.stop_in_progress = false;
        instance.stop_started_at = None;
    }

    InstanceState {
        connected: instance.controller.as_ref().is_some_and(|c| c.connected()),
        resource_loaded: instance.resource.as_ref().is_some_and(|r| r.loaded()),
        tasker_inited: instance.tasker.as_ref().is_some_and(|t| t.inited()),
        is_running,
        task_run_state: instance.task_run_state.clone(),
    }
}

/// 获取单个实例的运行时状态（供 Tauri 命令与 HTTP Web 服务共用）
pub fn get_instance_state_impl(
    state: &MaaState,
    instance_id: &str,
) -> Result<InstanceState, String> {
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;

    Ok(snapshot_instance_state(instance))
}

/// 获取所有实例的状态快照（供 Tauri 命令与 HTTP Web 服务共用）
pub fn get_all_states_impl(state: &MaaState) -> Result<AllInstanceStates, String> {
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let cached_adb = state.cached_adb_devices.lock().map_err(|e| e.to_string())?;
    let cached_win32 = state
        .cached_win32_windows
        .lock()
        .map_err(|e| e.to_string())?;
    let cached_wlroots = state
        .cached_wlroots_sockets
        .lock()
        .map_err(|e| e.to_string())?;
    let cached_gamescope_instances = state
        .cached_gamescope_instances
        .lock()
        .map_err(|e| e.to_string())?;

    let mut instance_states = HashMap::new();

    for (id, instance) in instances.iter_mut() {
        instance_states.insert(id.clone(), snapshot_instance_state(instance));
    }

    Ok(AllInstanceStates {
        instances: instance_states,
        cached_adb_devices: cached_adb.clone(),
        cached_win32_windows: cached_win32.clone(),
        cached_wlroots_sockets: cached_wlroots.clone(),
        cached_gamescope_instances: cached_gamescope_instances.clone(),
    })
}

/// 将已格式化的日志行输出到 stdout（供 Tauri 命令与外部调用共用）
pub fn log_to_stdout_impl(message: &str) {
    let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S.%3f");
    for line in message.lines() {
        println!("[{timestamp}] {line}");
    }
}

/// 由前端调用，将已格式化的日志行输出到 stdout
pub fn log_to_stdout(message: String) {
    log_to_stdout_impl(&message);
}

/// 推送一条运行日志到后端缓冲区（供 Tauri 命令与 HTTP Web 服务共用）
pub fn push_log_impl(
    state: &MaaState,
    instance_id: &str,
    entry: super::types::LogEntryDto,
) -> Result<(), String> {
    let mut buffer = state.log_buffer.lock().map_err(|e| e.to_string())?;
    buffer.push(instance_id, entry);
    Ok(())
}

/// 获取所有实例的运行日志（供 Tauri 命令与 HTTP Web 服务共用）
pub fn get_all_logs_impl(
    state: &MaaState,
) -> Result<HashMap<String, Vec<super::types::LogEntryDto>>, String> {
    let buffer = state.log_buffer.lock().map_err(|e| e.to_string())?;
    Ok(buffer
        .get_all()
        .iter()
        .map(|(k, v)| (k.clone(), v.iter().cloned().collect()))
        .collect())
}

/// 清空指定实例的运行日志（供 Tauri 命令与 HTTP Web 服务共用）
pub fn clear_instance_logs_impl(state: &MaaState, instance_id: &str) -> Result<(), String> {
    let mut buffer = state.log_buffer.lock().map_err(|e| e.to_string())?;
    buffer.clear_instance(instance_id);
    Ok(())
}
