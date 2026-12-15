//! 辅助函数
//!
//! 提供路径处理和其他通用工具函数

use super::types::MaaState;
use crate::events::MaaCallbackEvent;
use crate::events::{CoreEvent, EventBus};
use std::sync::Arc;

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

/// 处理 MaaFramework 任务回调，在 Rust 侧更新 TaskRunState（单一真相来源）
///
/// 应在 tasker sink 中调用，在 `emit_callback_event` 之前处理任务状态变更。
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

    let all_done = {
        let mut instances = match maa_state.instances.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let instance = match instances.get_mut(instance_id) {
            Some(i) => i,
            None => return,
        };
        let state = &mut instance.task_run_state;

        if !state.pending_task_ids.contains(&task_id) {
            return;
        }
        if is_started {
            // 任务开始：定位该任务在队列中的索引，更新当前索引和状态
            if let Some(idx) = state.pending_task_ids.iter().position(|&id| id == task_id) {
                state.current_task_index = idx;
            }
            if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                state.statuses.insert(selected_id, "running".to_string());
            }
            false // 未完成
        } else {
            // 任务成功或失败
            let status_str = if is_succeeded { "succeeded" } else { "failed" };
            if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                state.statuses.insert(selected_id, status_str.to_string());
            }

            // 检查所有已入队任务是否均已完成
            let all_completed = state.pending_task_ids.iter().all(|id| {
                state
                    .mappings
                    .get(id)
                    .and_then(|sel_id| state.statuses.get(sel_id))
                    .map(|s| s == "succeeded" || s == "failed")
                    .unwrap_or(false)
            });

            if all_completed {
                let has_failed = state.statuses.values().any(|s| s == "failed");
                state.overall_status =
                    Some(if has_failed { "Failed" } else { "Succeeded" }.to_string());
            }

            all_completed
        }
    }; // 锁在此处释放

    // 遥测埋点（锁外调用，仅操作 telemetry 内部的 RUNS 锁）
    if is_started {
        maapetit_telemetry::on_task_start(instance_id, task_id);
    } else {
        maapetit_telemetry::on_task_finished(instance_id, task_id, is_succeeded);
        events.emit(CoreEvent::FishingStatsChanged);
        events.emit(CoreEvent::HarvestStatsChanged);
        events.emit(CoreEvent::RedeemCodesChanged);
    }
    if all_done {
        maapetit_telemetry::on_run_finished(instance_id);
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
pub fn emit_config_changed(events: &EventBus, revision: u64, change: Option<String>) {
    events.emit(CoreEvent::ConfigChanged { revision, change });
}
