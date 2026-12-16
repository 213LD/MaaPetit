//! 统一领域事件总线（不依赖 Tauri）
//!
//! 取代原先分散在各处的 `tauri::AppHandle::emit` 与 `WsBroadcast` 双轨广播：
//! - 核心业务模块只依赖 `EventBus`，完全脱离 `tauri`；
//! - WebSocket 客户端通过 `subscribe()` 订阅并转换 `WsEvent`；
//! - Tauri 桌面壳通过 `EventSink` 将 `CoreEvent` 同步桥接到 `AppHandle::emit`；
//! - Headless 守护进程直接使用 `EventBus::new(capacity)` 即可。

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

/// Maa回调事件
#[derive(Clone, Serialize, Deserialize, Debug, Eq, PartialEq)]
pub struct MaaCallbackEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    pub message: String,
    pub details: String,
}

/// 实例状态变更事件（用于 Tauri WebView 端监听）
#[derive(Clone, Serialize, Deserialize)]
pub struct StateChangedEvent {
    pub instance_id: String,
    pub kind: String,
}

/// Agent 输出事件载荷
#[derive(Clone, serde::Serialize)]
pub struct AgentOutputEvent {
    pub instance_id: String,
    pub stream: String,
    pub line: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct RadiantCatchData {
    pub mode: String,
    pub fish_name: Option<String>,
    pub cast_index: Option<u64>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct AgentEventPayload {
    pub v: u8,
    pub event_id: String,
    pub kind: String,
    pub occurred_at: String,
    pub instance_id: String,
    pub data: RadiantCatchData,
}



/// 通过 WebSocket 推送给浏览器客户端的事件线格式。
///
/// JSON 格式与前端 `wsService.ts` 保持兼容：`{ "type": "maa-callback", "payload": { ... } }`。
#[derive(Clone, Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "type", content = "payload")]
pub enum WsEvent {
    /// Maa 框架回调（对应 Tauri `maa-callback` 事件）。
    #[serde(rename = "maa-callback")]
    MaaCallback(MaaCallbackEvent),

    /// Agent 子进程输出（对应 Tauri `maa-agent-output` 事件）。
    #[serde(rename = "maa-agent-output")]
    AgentOutput {
        instance_id: String,
        stream: String,
        line: String,
    },

    /// Structured business event emitted by the Python agent.
    #[serde(rename = "maa-agent-event")]
    AgentEvent(AgentEventPayload),

    /// Account journals are re-read by subscribers with their own account filters.
    #[serde(rename = "fishing-stats-changed")]
    FishingStatsChanged,
    /// Harvest reports changed.
    #[serde(rename = "harvest-stats-changed")]
    HarvestStatsChanged,
    /// Redemption records changed.
    #[serde(rename = "redeem-codes-changed")]
    RedeemCodesChanged,
    /// Local runtime integrity status changed.
    #[serde(rename = "integrity-changed")]
    IntegrityChanged,

    /// 配置被某个客户端修改，其它客户端需重新拉取。
    #[serde(rename = "config-changed")]
    ConfigChanged {
        revision: u64,
        change: Option<String>,
    },

    /// Maa 实例状态变更（连接状态、任务状态等）。
    #[serde(rename = "state-changed")]
    StateChanged { instance_id: String, kind: String },
}

/// 核心层发出的全部领域事件。
#[derive(Clone, Debug)]
pub enum CoreEvent {
    /// MaaFramework 原始回调事件。
    MaaCallback(MaaCallbackEvent),
    /// Agent 子进程 stdout/stderr 批处理输出。
    AgentOutput {
        instance_id: String,
        stream: String,
        line: String,
    },
    /// Structured business event emitted by the Python agent.
    AgentEvent(AgentEventPayload),
    /// 用户配置发生变更。
    ConfigChanged {
        revision: u64,
        change: Option<String>,
    },
    /// 实例运行时状态变更。
    StateChanged { instance_id: String, kind: String },
    /// `MXU_KILLPROC` 触发的自停请求。
    ExitAfterRun { instance_id: String },
    /// 钓鱼统计文件更新。
    FishingStatsChanged,
    /// 常驻收获统计文件更新。
    HarvestStatsChanged,
    /// 兑换码状态更新。
    RedeemCodesChanged,
    /// 客户端完整性校验状态更新。
    IntegrityChanged,
    /// 全局鼠标快捷键触发。
    MouseHotkey { action: String },
}

impl CoreEvent {
    /// 转换为对外 WebSocket 推送事件；无需推送到 WebSocket 的事件返回 `None`。
    pub fn to_ws_event(&self) -> Option<WsEvent> {
        match self {
            Self::MaaCallback(event) => Some(WsEvent::MaaCallback(event.clone())),
            Self::AgentOutput {
                instance_id,
                stream,
                line,
            } => Some(WsEvent::AgentOutput {
                instance_id: instance_id.clone(),
                stream: stream.clone(),
                line: line.clone(),
            }),
            Self::AgentEvent(payload) => Some(WsEvent::AgentEvent(payload.clone())),
            Self::ConfigChanged { revision, change } => Some(WsEvent::ConfigChanged {
                revision: *revision,
                change: change.clone(),
            }),
            Self::StateChanged { instance_id, kind } => Some(WsEvent::StateChanged {
                instance_id: instance_id.clone(),
                kind: kind.clone(),
            }),
            Self::FishingStatsChanged => Some(WsEvent::FishingStatsChanged),
            Self::HarvestStatsChanged => Some(WsEvent::HarvestStatsChanged),
            Self::RedeemCodesChanged => Some(WsEvent::RedeemCodesChanged),
            Self::IntegrityChanged => Some(WsEvent::IntegrityChanged),
            Self::ExitAfterRun { .. } | Self::MouseHotkey { .. } => None,
        }
    }
}

/// 外部宿主事件接收器（例如 Tauri 桌面壳将其桥接到 `AppHandle::emit`）。
pub trait EventSink: Send + Sync + 'static {
    /// 同步分发单条核心事件，返回分发是否成功（仅用于需要确认投递的调用点）。
    fn emit(&self, event: &CoreEvent) -> bool;
}

/// 统一事件总线：同时服务于 WebSocket 广播订阅与可选宿主同步接收器。
pub struct EventBus {
    sender: broadcast::Sender<CoreEvent>,
    agent: broadcast::Sender<AgentEventPayload>,
    sink: Option<Arc<dyn EventSink>>,
}

impl EventBus {
    /// 创建纯无头事件总线（仅内部 broadcast，不挂载桌面宿主接收器）。
    pub fn new(capacity: usize) -> Self {
        let (sender, _) = broadcast::channel(capacity);
        Self { sender, agent: broadcast::channel(128).0, sink: None }
    }

    /// 创建带外部接收器的事件总线（供 Tauri 桌面壳或测试挂载）。
    pub fn with_sink(capacity: usize, sink: Arc<dyn EventSink>) -> Self {
        let (sender, _) = broadcast::channel(capacity);
        Self {
            sender,
            agent: broadcast::channel(128).0,
            sink: Some(sink),
        }
    }

    /// 订阅核心事件流（WebSocket 连接与后台消费者使用）。
    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.sender.subscribe()
    }

    /// 发布事件到广播通道及可选外部接收器；返回外部接收器是否投递成功（无接收器时为 `true`）。
    pub fn emit(&self, event: CoreEvent) -> bool {
        if let CoreEvent::AgentEvent(payload) = &event {
            let _ = self.agent.send(payload.clone());
        }
        let sink_ok = self.sink.as_ref().is_none_or(|sink| sink.emit(&event));
        // 无活跃订阅者时 send 返回 Err，这是正常情况，忽略即可。
        let _ = self.sender.send(event);
        sink_ok
    }

    /// Keep low-volume notifications independent of native callback and log bursts.
    pub fn agent_events(&self) -> broadcast::Receiver<AgentEventPayload> {
        self.agent.subscribe()
    }

    /// 是否有挂载外部接收器（例如桌面端 WebView 宿主）。
    pub fn has_sink(&self) -> bool {
        self.sink.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct RecordingSink(Mutex<Vec<String>>);

    impl EventSink for RecordingSink {
        fn emit(&self, event: &CoreEvent) -> bool {
            let tag = match event {
                CoreEvent::MaaCallback(event) => format!("cb:{}", event.message),
                CoreEvent::AgentOutput { instance_id, .. } => format!("agent:{instance_id}"),
                CoreEvent::AgentEvent(payload) => {
                    format!("agent-event:{}:{}", payload.instance_id, payload.event_id)
                }
                CoreEvent::ConfigChanged { .. } => "config".to_string(),
                CoreEvent::StateChanged { kind, .. } => format!("state:{kind}"),
                CoreEvent::ExitAfterRun { instance_id } => format!("self-stop:{instance_id}"),
                CoreEvent::FishingStatsChanged => "fishing".to_string(),
                CoreEvent::HarvestStatsChanged => "harvest".to_string(),
                CoreEvent::RedeemCodesChanged => "redeem".to_string(),
                CoreEvent::IntegrityChanged => "integrity".to_string(),
                CoreEvent::MouseHotkey { action } => format!("hotkey:{action}"),
            };
            self.0.lock().unwrap().push(tag);
            true
        }
    }

    #[test]
    fn event_bus_fans_out_to_subscribers_and_sink() {
        let sink = Arc::new(RecordingSink(Mutex::new(Vec::new())));
        let bus = EventBus::with_sink(16, sink.clone());
        let mut rx = bus.subscribe();

        assert!(bus.emit(CoreEvent::StateChanged {
            instance_id: "inst-1".to_string(),
            kind: "task-started".to_string(),
        }));
        assert!(bus.emit(CoreEvent::ExitAfterRun {
            instance_id: "inst-1".to_string(),
        }));

        let first = rx.try_recv().unwrap();
        assert_eq!(
            first.to_ws_event(),
            Some(WsEvent::StateChanged {
                instance_id: "inst-1".to_string(),
                kind: "task-started".to_string(),
            })
        );
        let second = rx.try_recv().unwrap();
        assert_eq!(second.to_ws_event(), None);

        assert_eq!(
            *sink.0.lock().unwrap(),
            vec!["state:task-started", "self-stop:inst-1"]
        );
    }

    #[test]
    fn ws_event_serializes_with_expected_tagged_json() {
        let json = serde_json::to_value(WsEvent::ConfigChanged {
            revision: 2,
            change: Some("client:1".into()),
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "type": "config-changed","payload":{"revision":2,"change":"client:1"} })
        );

        let cb = serde_json::to_value(WsEvent::MaaCallback(MaaCallbackEvent {
            instance_id: None,
            message: "Tasker.Task.Succeeded".to_string(),
            details: "{}".to_string(),
        }))
        .unwrap();
        assert_eq!(
            cb,
            serde_json::json!({
                "type": "maa-callback",
                "payload": { "message": "Tasker.Task.Succeeded", "details": "{}" }
            })
        );
    }

    #[test]
    fn task_callback_keeps_source_and_raw_details_on_both_transports() {
        let bus = EventBus::new(1);
        let mut rx = bus.subscribe();
        let details = r#"{"task_id":101}"#;
        crate::commands::utils::emit_instance_callback(
            &bus,
            "tab-b",
            "Tasker.Task.Failed",
            details,
        );
        let event = rx.try_recv().unwrap();
        let CoreEvent::MaaCallback(payload) = &event else {
            panic!("expected task callback");
        };
        let expected = serde_json::json!({
            "instance_id": "tab-b", "message": "Tasker.Task.Failed", "details": details
        });
        assert_eq!(serde_json::to_value(payload).unwrap(), expected);
        let ws = serde_json::to_value(event.to_ws_event().unwrap()).unwrap();
        assert_eq!(ws["payload"], expected);
    }

    #[test]
    fn agent_event_has_a_single_payload_layer() {


        let event = AgentEventPayload {
            v: 1,
            event_id: "catch-1".into(),
            kind: "fishing.radiant_catch".into(),
            occurred_at: "2026-12-12T16:08:01+08:00".into(),
            instance_id: "maapetit".into(),
            data: RadiantCatchData {
                mode: "coastal".into(),
                fish_name: Some("青鱼".into()),
                cast_index: Some(12),
            },
        };
        let expected = serde_json::json!({ "type": "maa-agent-event", "payload": event });
        let ws_event = CoreEvent::AgentEvent(event.clone())
            .to_ws_event()
            .expect("agent event should forward to WebSocket");
        assert_eq!(ws_event, WsEvent::AgentEvent(event));
        let actual = serde_json::to_value(ws_event).unwrap();
        assert_eq!(actual, expected);
    }
}
