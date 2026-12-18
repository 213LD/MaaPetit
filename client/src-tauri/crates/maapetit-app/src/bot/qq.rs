//! QQ Bot WebSocket gateway (inbound authentication and dispatch).

use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use maapetit_config::AppConfigState;
use maapetit_maa::MaaState;
use maapetit_notification::qq_command_api;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

use super::auth;
use super::channel::{
    self, commands_enabled, send_qq_reply, target_still_valid, QqReply, ReplyTarget, Target,
};
use super::command::{self, CommandAction};
use super::seen;
use super::{note, start, stats, StartNotifier, StatNotifier};

const QQ_INTENTS_GROUP_AND_C2C: u32 = 1 << 25;
const QQ_REPLY_QUEUE_CAPACITY: usize = 16;
const CONFIG_CHECK_INTERVAL: Duration = Duration::from_secs(2);

struct QqReplyJob {
    msg_id: String,
    text: String,
    keyboard: Option<Value>,
    label: &'static str,
}

struct ReplyWorkerGuard(tokio::task::JoinHandle<()>);

impl Drop for ReplyWorkerGuard {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Enqueue a bounded reply without blocking the gateway loop (heartbeat and
/// stop commands must keep running while a slow HTTP send is in flight).
fn enqueue_reply(sender: &mpsc::Sender<QqReplyJob>, job: QqReplyJob) -> bool {
    match sender.try_send(job) {
        Ok(()) => true,
        Err(mpsc::error::TrySendError::Full(job)) => {
            note(&format!("QQ reply queue full; dropped {}", job.label));
            false
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {
            note("QQ reply queue closed");
            false
        }
    }
}

async fn run_reply_worker(
    mut rx: mpsc::Receiver<QqReplyJob>,
    config: Arc<AppConfigState>,
    target: Target,
    mut token: String,
) {
    let mut seq = 0u64;
    while let Some(job) = rx.recv().await {
        let QqReplyJob {
            msg_id,
            text,
            keyboard,
            label,
        } = job;
        let check = || target_still_valid(&config, &target) && commands_enabled(&config);
        match send_qq_reply(QqReply {
            token: &mut token,
            target: &target,
            msg_id: &msg_id,
            seq: &mut seq,
            text: &text,
            markdown_override: None,
            keyboard,
            check: &check,
        })
        .await
        {
            Ok(()) => note(&format!("{label} sent")),
            Err(error) => note(&format!("{label} failed: {}", error.safe_message())),
        }
    }
}

/// Run the QQ command gateway forever, reconnecting on configuration changes.
pub async fn run(
    config: Arc<AppConfigState>,
    maa_state: Arc<MaaState>,
    on_start: StartNotifier,
    on_stats: StatNotifier,
) {
    let mut last_key: Option<Target> = None;
    let mut missing_noted = false;
    let mut disabled_noted = false;
    loop {
        if !commands_enabled(&config) {
            if last_key.is_some() || !disabled_noted {
                disabled_noted = true;
                note("QQ command gateway paused (Bot command query switch is off)");
            }
            last_key = None;
            missing_noted = false;
            tokio::time::sleep(CONFIG_CHECK_INTERVAL).await;
            continue;
        }
        disabled_noted = false;
        let target = match channel::first_qq_target(&config) {
            Some(target) => {
                missing_noted = false;
                target
            }
            None => {
                if !missing_noted {
                    missing_noted = true;
                    note("未找到已启用的 QQ 机器人渠道（需要在设置→通知里绑定）");
                }
                tokio::time::sleep(Duration::from_secs(20)).await;
                continue;
            }
        };
        if last_key.as_ref() != Some(&target) {
            note("starting QQ command gateway");
            last_key = Some(target.clone());
        }
        match run_gateway(&config, &maa_state, &target, &on_start, &on_stats).await {
            Ok(()) => {
                // Clean disconnect requested because the switch was turned off.
                last_key = None;
                continue;
            }
            Err(error) => {
                note(&format!("stopped: {error}"));
            }
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

async fn run_gateway(
    config: &Arc<AppConfigState>,
    maa_state: &Arc<MaaState>,
    target: &Target,
    on_start: &StartNotifier,
    on_stats: &StatNotifier,
) -> Result<(), String> {
    let token = channel::token_for(target).await?;
    let gateway = qq_command_api::qq_gateway_url(&target.app_id, &token).await?;

    let mut request = gateway
        .as_str()
        .into_client_request()
        .map_err(|_| "无效的 QQ 网关地址".to_string())?;
    request.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("QQBot {token}"))
            .map_err(|_| "无效的 QQ Authorization 头".to_string())?,
    );
    let (ws, _) = tokio_tungstenite::connect_async(request)
        .await
        .map_err(|_| "连接 QQ 网关失败".to_string())?;
    let (mut write, mut read) = ws.split();
    note("connected");

    let mut heartbeat_interval = Duration::from_secs(30);
    let heartbeat = tokio::time::sleep(heartbeat_interval);
    tokio::pin!(heartbeat);
    let mut config_tick = tokio::time::interval(CONFIG_CHECK_INTERVAL);
    config_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_seq: Option<i64> = None;
    let (reply_tx, reply_rx) = mpsc::channel(QQ_REPLY_QUEUE_CAPACITY);
    let _worker = ReplyWorkerGuard(tokio::spawn(run_reply_worker(
        reply_rx,
        Arc::clone(config),
        target.clone(),
        token.clone(),
    )));

    loop {
        tokio::select! {
            message = read.next() => {
                let Some(message) = message else { break };
                let message = message.map_err(|_| "QQ 网关读取失败".to_string())?;
                match message {
                    Message::Text(text) => {
                        let Ok(payload) = serde_json::from_str::<Value>(&text) else { continue };
                        match payload["op"].as_i64() {
                            Some(10) => {
                                if let Some(ms) = payload["d"]["heartbeat_interval"].as_u64() {
                                    heartbeat_interval = Duration::from_millis(ms.max(5000));
                                }
                                let interval = heartbeat_interval;
                                heartbeat.as_mut().reset(tokio::time::Instant::now() + interval);
                                let identify = json!({
                                    "op": 2,
                                    "d": {
                                        "token": format!("QQBot {token}"),
                                        "intents": QQ_INTENTS_GROUP_AND_C2C,
                                        "shard": [0, 1],
                                        "properties": {"$os": "windows", "$browser": "maapetit", "$device": "maapetit"},
                                    }
                                });
                                write.send(Message::Text(identify.to_string())).await
                                    .map_err(|_| "QQ 网关 identify 失败".to_string())?;
                            }
                            Some(0) => {
                                if let Some(seq) = payload["s"].as_i64() {
                                    last_seq = Some(seq);
                                }
                                if payload["t"].as_str() != Some("C2C_MESSAGE_CREATE") {
                                    continue;
                                }
                                // 换绑/删除渠道后旧连接在心跳前也可能收到消息，先确认身份仍有效
                                if !target_still_valid(config, target) {
                                    return Err("QQ 机器人绑定已变更，重连".into());
                                }
                                let event = &payload["d"];
                                let content = event["content"].as_str().unwrap_or("");
                                let author = event["author"]["user_openid"].as_str()
                                    .or_else(|| event["author"]["id"].as_str())
                                    .unwrap_or("");
                                if author != target.openid.as_str() {
                                    log::debug!("QQ command gateway: ignoring message from another user");
                                    continue;
                                }
                                if !command::is_command_message(content) {
                                    // 普通私聊不解析、不记录、不回复
                                    continue;
                                }
                                let msg_id = event["id"].as_str().unwrap_or("");
                                if !seen::claim_inbound("qq", msg_id) {
                                    log::debug!("QQ command gateway: duplicate message ignored");
                                    continue;
                                }
                                note(&format!("received command: {}", command::command_kind(content)));
                                if !commands_enabled(config) {
                                    note("Bot command switch disabled; disconnecting QQ gateway");
                                    return Ok(());
                                }
                                match command::plan(content, config, maa_state) {
                                    CommandAction::Reply { text, keyboard } => {
                                        let keyboard = keyboard.then(|| command::keyboard(config));
                                        enqueue_reply(&reply_tx, QqReplyJob {
                                            msg_id: msg_id.to_string(),
                                            text,
                                            keyboard,
                                            label: "reply",
                                        });
                                    }
                                    CommandAction::Start { id, name } => {
                                        let auth_epoch = auth::current_epoch(config);
                                        let reply = start::queue_start(
                                            Arc::clone(config),
                                            Arc::clone(maa_state),
                                            ReplyTarget::from_qq(target, msg_id, auth_epoch),
                                            &id,
                                            &name,
                                            on_start,
                                        ).await;
                                        enqueue_reply(&reply_tx, QqReplyJob {
                                            msg_id: msg_id.to_string(),
                                            text: reply,
                                            keyboard: None,
                                            label: "start acknowledgement",
                                        });
                                    }
                                    CommandAction::Stats(kind) => {
                                        let auth_epoch = auth::current_epoch(config);
                                        stats::request_stats(
                                            Arc::clone(config),
                                            kind.as_str(),
                                            ReplyTarget::from_qq(target, msg_id, auth_epoch),
                                            on_stats,
                                        ).await;
                                    }
                                }
                            }
                            Some(1) => {
                                let heartbeat_payload = json!({"op": 1, "d": last_seq});
                                write.send(Message::Text(heartbeat_payload.to_string())).await
                                    .map_err(|_| "QQ 网关心跳失败".to_string())?;
                                let interval = heartbeat_interval;
                                heartbeat.as_mut().reset(tokio::time::Instant::now() + interval);
                            }
                            Some(7) => return Err("QQ 网关要求重连".into()),
                            Some(9) => {
                                qq_command_api::qq_invalidate_token(&target.app_id, &token);
                                return Err("QQ 网关会话无效".into());
                            }
                            _ => {}
                        }
                    }
                    Message::Ping(data) => {
                        write.send(Message::Pong(data)).await.map_err(|_| "QQ 网关 Pong 失败".to_string())?;
                    }
                    Message::Close(_) => return Err("QQ 网关关闭了连接".into()),
                    _ => {}
                }
            }
            _ = config_tick.tick() => {
                if !commands_enabled(config) {
                    note("Bot command switch disabled; disconnecting QQ gateway");
                    return Ok(());
                }
                if channel::first_qq_target(config).as_ref() != Some(target) {
                    return Err("QQ 机器人配置已变更，重连".into());
                }
            }
            _ = &mut heartbeat => {
                if !commands_enabled(config) {
                    note("Bot command switch disabled; disconnecting QQ gateway");
                    return Ok(());
                }
                let heartbeat_payload = json!({"op": 1, "d": last_seq});
                if write.send(Message::Text(heartbeat_payload.to_string())).await.is_err() {
                    return Err("QQ 网关心跳失败".into());
                }
                // 配置变了（换机器人 / 改开关）就重连
                let changed = channel::first_qq_target(config).as_ref() != Some(target);
                if changed {
                    return Err("QQ 机器人配置已变更，重连".into());
                }
                let interval = heartbeat_interval;
                heartbeat.as_mut().reset(tokio::time::Instant::now() + interval);
            }
        }
    }
    Err("QQ 网关断开".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(id: &str) -> QqReplyJob {
        QqReplyJob {
            msg_id: id.into(),
            text: id.into(),
            keyboard: None,
            label: "reply",
        }
    }

    #[test]
    fn reply_queue_is_bounded_and_fifo() {
        let (tx, mut rx) = mpsc::channel(2);
        assert!(enqueue_reply(&tx, job("a")));
        assert!(enqueue_reply(&tx, job("b")));
        assert!(!enqueue_reply(&tx, job("c")));

        assert_eq!(rx.try_recv().unwrap().msg_id, "a");
        assert_eq!(rx.try_recv().unwrap().msg_id, "b");
        assert!(rx.try_recv().is_err());
    }
}
