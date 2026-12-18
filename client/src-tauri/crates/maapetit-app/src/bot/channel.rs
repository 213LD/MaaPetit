//! Channel bindings, validation and reply delivery shared by Bot commands.

use maapetit_config::AppConfigState;
use maapetit_notification::qq_command_api::{self, QqSendFailure};
use maapetit_notification::NotificationConfig;
use maapetit_notification::{qq_bot_markdown_chunks, qq_bot_text_chunks};
use serde_json::Value;

use super::auth;
use super::note;

#[derive(Clone, PartialEq, Eq)]
pub struct Target {
    pub app_id: String,
    pub app_secret: String,
    pub openid: String,
    pub markdown: bool,
}

/// Where an asynchronous result (stats, start result or timeout) must go.
#[derive(Clone)]
pub enum ReplyTarget {
    Qq {
        app_id: String,
        app_secret: String,
        openid: String,
        markdown: bool,
        /// Original inbound message id, used for a passive reply when still valid.
        msg_id: String,
        /// Authorization epoch captured when the request was accepted. The
        /// epoch advances on switch off→on or QQ/WeChat binding changes.
        auth_epoch: u64,
    },
    Weixin {
        binding_id: String,
        context_token: String,
        auth_epoch: u64,
    },
}

impl ReplyTarget {
    pub fn from_qq(target: &Target, msg_id: &str, auth_epoch: u64) -> Self {
        Self::Qq {
            app_id: target.app_id.clone(),
            app_secret: target.app_secret.clone(),
            openid: target.openid.clone(),
            markdown: target.markdown,
            msg_id: msg_id.to_string(),
            auth_epoch,
        }
    }

    pub fn auth_epoch(&self) -> u64 {
        match self {
            Self::Qq { auth_epoch, .. } | Self::Weixin { auth_epoch, .. } => *auth_epoch,
        }
    }
}

/// Collect enabled QQ Bot channels that have complete credentials.
pub fn qq_targets(config: &AppConfigState) -> Vec<Target> {
    let snapshot = config.snapshot();
    let value = &snapshot.value;
    let project = config.loaded_project_name().unwrap_or_default().to_string();
    let mut targets = Vec::new();
    let Some(list) = value["settings"]["externalNotification"]["configs"].as_array() else {
        return targets;
    };
    for item in list {
        if item["enabled"] == false || item["type"] != "qqBot" {
            continue;
        }
        let Ok(opened) = maapetit_config::notification(&project, item) else {
            continue;
        };
        let Ok(channel) = serde_json::from_value::<NotificationConfig>(opened) else {
            continue;
        };
        let (Some(app_id), Some(app_secret), Some(openid)) =
            (channel.app_id, channel.app_secret, channel.user_openid)
        else {
            continue;
        };
        if app_id.trim().is_empty() || app_secret.trim().is_empty() || openid.trim().is_empty() {
            continue;
        }
        targets.push(Target {
            app_id,
            app_secret,
            openid,
            markdown: channel.format.as_deref() == Some("markdown"),
        });
    }
    targets
}

/// Which query switch value wins when both the new and legacy keys exist.
/// Missing values default to disabled (explicit opt-in).
pub fn commands_enabled_value(delivery: &Value) -> bool {
    delivery["botCommands"]
        .as_bool()
        .or_else(|| delivery["qqCommands"].as_bool())
        .unwrap_or(false)
}

/// Whether remote start/stop control is explicitly enabled.
/// Requires the Bot command gateway switch (`botCommands`) to be enabled too.
pub fn control_enabled_value(delivery: &Value) -> bool {
    commands_enabled_value(delivery) && delivery["botControl"].as_bool().unwrap_or(false)
}

/// The shared Bot query switch (QQ and WeChat).
pub fn commands_enabled(config: &AppConfigState) -> bool {
    let snapshot = config.snapshot();
    commands_enabled_value(&snapshot.value["settings"]["externalNotification"]["delivery"])
}

/// Whether remote start/stop commands are allowed (requires both switches on).
pub fn control_enabled(config: &AppConfigState) -> bool {
    let snapshot = config.snapshot();
    control_enabled_value(&snapshot.value["settings"]["externalNotification"]["delivery"])
}

/// Resolve the only QQ channel allowed to execute Bot commands.
pub fn first_qq_target(config: &AppConfigState) -> Option<Target> {
    qq_targets(config).into_iter().next()
}

fn target_matches_first<'a>(mut targets: impl Iterator<Item = &'a Target>, target: &Target) -> bool {
    targets.next().is_some_and(|current| {
        current.app_id == target.app_id
            && current.app_secret == target.app_secret
            && current.openid == target.openid
    })
}

/// Does this QQ target still match the first enabled channel in the latest config?
/// A reorder must invalidate the previous connection immediately, not only at
/// the next heartbeat.
pub fn target_still_valid(config: &AppConfigState, target: &Target) -> bool {
    let targets = qq_targets(config);
    target_matches_first(targets.iter(), target)
}

/// Validate a reply address against the latest config, revision and query switch.
pub fn target_valid(config: &AppConfigState, target: &ReplyTarget) -> Result<(), String> {
    let epoch = auth::current_epoch(config);
    if target.auth_epoch() != epoch {
        return Err("Bot 指令授权已变更".into());
    }
    let snapshot = config.snapshot();
    if !commands_enabled_value(&snapshot.value["settings"]["externalNotification"]["delivery"]) {
        return Err("Bot 指令查询已关闭".into());
    }
    target_binding_valid(config, target)
}

/// Validate a remote-control reply address against query + start/stop switches.
pub fn target_valid_for_control(
    config: &AppConfigState,
    target: &ReplyTarget,
) -> Result<(), String> {
    let epoch = auth::current_epoch(config);
    if target.auth_epoch() != epoch {
        return Err("Bot 指令授权已变更".into());
    }
    let snapshot = config.snapshot();
    let delivery = &snapshot.value["settings"]["externalNotification"]["delivery"];
    if !commands_enabled_value(delivery) {
        return Err("Bot 指令查询已关闭".into());
    }
    if !control_enabled_value(delivery) {
        return Err("Bot 远程启停控制已关闭".into());
    }
    target_binding_valid(config, target)
}

fn target_binding_valid(config: &AppConfigState, target: &ReplyTarget) -> Result<(), String> {
    match target {
        ReplyTarget::Qq {
            app_id,
            app_secret,
            openid,
            ..
        } => {
            let current = Target {
                app_id: app_id.clone(),
                app_secret: app_secret.clone(),
                openid: openid.clone(),
                markdown: false,
            };
            if target_still_valid(config, &current) {
                Ok(())
            } else {
                Err("QQ 机器人绑定已变更".into())
            }
        }
        ReplyTarget::Weixin { binding_id, .. } => {
            if maapetit_notification::weixin::binding_valid(binding_id) {
                Ok(())
            } else {
                Err("微信绑定已变更".into())
            }
        }
    }
}

fn next_active_seq() -> u64 {
    (chrono::Utc::now().timestamp_millis() as u64 % 0xFFFF_FFFF) + 1
}

struct SegmentError {
    failure: QqSendFailure,
    accepted: usize,
}

fn escape_qq_line(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for c in value.chars() {
        // QQ renders escaped parentheses as inline LaTeX. Keep them literal;
        // others remain escaped for QQ Markdown.
        if c.is_ascii_punctuation() && c != '(' && c != ')' {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

/// Retry one authentication failure with a fresh token; never loop forever.
fn should_refresh(failure: &QqSendFailure, refreshed: bool) -> bool {
    failure.is_auth() && !refreshed
}

struct QqChunkRequest<'a> {
    token: &'a mut String,
    target: &'a Target,
    msg_id: Option<&'a str>,
    seq: &'a mut u64,
    chunks: &'a [String],
    markdown: bool,
    keyboard: Option<Value>,
    check: &'a (dyn Fn() -> bool + Send + Sync),
}

async fn send_qq_segments(request: QqChunkRequest<'_>) -> Result<(), SegmentError> {
    let QqChunkRequest {
        token,
        target,
        msg_id,
        seq,
        chunks,
        markdown,
        keyboard,
        check,
    } = request;
    for (index, chunk) in chunks.iter().enumerate() {
        let mut refreshed = false;
        loop {
            if !check() {
                return Err(SegmentError {
                    failure: QqSendFailure::Unknown {
                        http: None,
                        reason: "授权或绑定已变更",
                    },
                    accepted: index,
                });
            }
            *seq += 1;
            let keyboard = if markdown && chunks.len() == 1 {
                keyboard.clone()
            } else {
                None
            };
            match qq_command_api::qq_send_reply(qq_command_api::QqReplyRequest {
                token,
                app_id: &target.app_id,
                openid: &target.openid,
                msg_id,
                seq: *seq,
                content: chunk,
                markdown: markdown.then_some(chunk.as_str()),
                keyboard_rows: keyboard,
            })
            .await
            {
                Ok(()) => break,
                Err(failure) if should_refresh(&failure, refreshed) => {
                    match qq_command_api::qq_access_token(&target.app_id, &target.app_secret).await {
                        Ok(fresh) => {
                            *token = fresh;
                            refreshed = true;
                            note("QQ access token expired; retrying reply with a fresh token");
                        }
                        Err(_) => {
                            return Err(SegmentError { failure, accepted: index });
                        }
                    }
                }
                Err(failure) => return Err(SegmentError { failure, accepted: index }),
            }
        }
    }
    Ok(())
}

async fn send_qq_chunks(request: QqChunkRequest<'_>) -> Result<(), QqSendFailure> {
    let total = request.chunks.len();
    send_qq_segments(request).await.map_err(|error| {
        if error.accepted > 0 {
            note(&format!(
                "QQ reply partial: accepted {} of {} segments",
                error.accepted, total
            ));
        }
        error.failure
    })
}

pub struct QqReply<'a> {
    pub token: &'a mut String,
    pub target: &'a Target,
    pub msg_id: &'a str,
    pub seq: &'a mut u64,
    pub text: &'a str,
    pub markdown_override: Option<&'a str>,
    pub keyboard: Option<Value>,
    pub check: &'a (dyn Fn() -> bool + Send + Sync),
}

/// Send a command reply. `markdown_override` lets the stats path supply its
/// own Markdown body; otherwise a bold title is added to `text`.
///
/// Fallbacks are attempted only after a confirmed rejection and only before
/// any segment was accepted, so an ambiguous timeout never duplicates text.
pub async fn send_qq_reply(request: QqReply<'_>) -> Result<(), QqSendFailure> {
    let QqReply {
        token,
        target,
        msg_id,
        seq,
        text,
        markdown_override,
        keyboard,
        check,
    } = request;
    let msg_id = (!msg_id.is_empty()).then_some(msg_id);
    if target.markdown {
        let markdown = match markdown_override {
            Some(markdown) => markdown.to_string(),
            None => {
                let mut lines = text.lines();
                let title = escape_qq_line(lines.next().unwrap_or("MaaPetit"));
                let rest = lines.map(escape_qq_line).collect::<Vec<_>>().join("\n");
                if rest.is_empty() {
                    format!("**{title}**")
                } else {
                    format!("**{title}**\n{rest}")
                }
            }
        };
        match qq_bot_markdown_chunks(&markdown) {
            Ok(chunks) => {
                let with_keyboard = keyboard.clone();
                match send_qq_chunks(QqChunkRequest {
                    token: &mut *token,
                    target,
                    msg_id,
                    seq: &mut *seq,
                    chunks: &chunks,
                    markdown: true,
                    keyboard: with_keyboard,
                    check,
                })
                .await
                {
                    Ok(()) => return Ok(()),
                    Err(failure)
                        if failure.allows_fallback() && chunks.len() == 1 && keyboard.is_some() =>
                    {
                        // A confirmed rejection means the Markdown+keyboard message
                        // was not accepted; retry once without the keyboard first.
                        match send_qq_chunks(QqChunkRequest {
                            token: &mut *token,
                            target,
                            msg_id,
                            seq: &mut *seq,
                            chunks: &chunks,
                            markdown: true,
                            keyboard: None,
                            check,
                        })
                        .await
                        {
                            Ok(()) => return Ok(()),
                            Err(plain_failure) if plain_failure.allows_fallback() => {
                                return send_plain(
                                    &mut *token,
                                    target,
                                    msg_id,
                                    &mut *seq,
                                    text,
                                    check,
                                )
                                .await;
                            }
                            Err(failure) => return Err(failure),
                        }
                    }
                    Err(failure) if failure.allows_fallback() && chunks.len() == 1 => {
                        return send_plain(
                            &mut *token,
                            target,
                            msg_id,
                            &mut *seq,
                            text,
                            check,
                        )
                        .await;
                    }
                    Err(failure) => return Err(failure),
                }
            }
            Err(_) => {
                return send_plain(&mut *token, target, msg_id, &mut *seq, text, check).await;
            }
        }
    }
    send_plain(&mut *token, target, msg_id, &mut *seq, text, check).await
}

async fn send_plain(
    token: &mut String,
    target: &Target,
    msg_id: Option<&str>,
    seq: &mut u64,
    text: &str,
    check: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(), QqSendFailure> {
    let chunks = qq_bot_text_chunks(text);
    send_qq_chunks(QqChunkRequest {
        token,
        target,
        msg_id,
        seq,
        chunks: &chunks,
        markdown: false,
        keyboard: None,
        check,
    })
    .await
}

async fn deliver_target_message(
    target: &ReplyTarget,
    text: &str,
    markdown: Option<&str>,
    check: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(), String> {
    match target {
        ReplyTarget::Qq {
            app_id,
            app_secret,
            openid,
            markdown: markdown_enabled,
            msg_id,
            ..
        } => {
            let target = Target {
                app_id: app_id.clone(),
                app_secret: app_secret.clone(),
                openid: openid.clone(),
                markdown: *markdown_enabled,
            };
            let mut token = qq_command_api::qq_access_token(app_id, app_secret).await?;
            let mut seq = next_active_seq();
            send_qq_reply(QqReply {
                token: &mut token,
                target: &target,
                msg_id,
                seq: &mut seq,
                text,
                markdown_override: markdown,
                keyboard: None,
                check,
            })
            .await
            .map_err(|error| error.safe_message())
        }
        ReplyTarget::Weixin {
            binding_id,
            context_token,
            ..
        } => {
            maapetit_notification::weixin::reply_command_checked(
                binding_id,
                context_token,
                text,
                check,
            )
            .await
        }
    }
}

/// Send an asynchronous result (stats, start result or timeout) to the original
/// requester after re-checking the current switch, binding and authorization.
pub async fn send_target_message(
    config: &AppConfigState,
    target: &ReplyTarget,
    text: &str,
    markdown: Option<&str>,
) -> Result<(), String> {
    target_valid(config, target)?;
    let check = || target_valid(config, target).is_ok();
    deliver_target_message(target, text, markdown, &check).await
}

/// Send an asynchronous result for a remote-control request that has not yet
/// been execution-claimed (requires both query and control authorization).
pub async fn send_control_target_message(
    config: &AppConfigState,
    target: &ReplyTarget,
    text: &str,
    markdown: Option<&str>,
) -> Result<(), String> {
    target_valid_for_control(config, target)?;
    let check = || target_valid_for_control(config, target).is_ok();
    deliver_target_message(target, text, markdown, &check).await
}

/// Final receipt for an execution-claimed start. The target binding must still
/// exist, but a later switch-off/on must not erase the fact that the task was
/// already submitted.
pub async fn send_claimed_target_message(
    config: &AppConfigState,
    target: &ReplyTarget,
    text: &str,
    markdown: Option<&str>,
) -> Result<(), String> {
    target_binding_valid(config, target)?;
    let check = || target_binding_valid(config, target).is_ok();
    deliver_target_message(target, text, markdown, &check).await
}

/// Get an access token through the shared cache; kept here for the QQ loop.
pub async fn token_for(target: &Target) -> Result<String, String> {
    qq_command_api::qq_access_token(&target.app_id, &target.app_secret).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config_with_switch(dir: &std::path::Path, bot_commands: bool) -> (AppConfigState, u64) {
        let store = AppConfigState::open(dir, dir);
        let revision = store
            .save_config(
                0,
                json!({
                    "version":"1.0",
                    "instances":[],
                    "settings":{"externalNotification":{
                        "delivery":{"enable":true,"botCommands":bot_commands},
                        "configs":[]
                    }}
                }),
            )
            .unwrap();
        (store, revision)
    }

    #[test]
    fn config_change_and_switch_off_on_invalidate_pending_targets() {
        let _guard = auth::test_lock();
        let dir = std::env::temp_dir().join(format!("maapetit-bot-epoch-{}", uuid::Uuid::new_v4()));
        let (store, revision) = config_with_switch(&dir, true);
        let epoch = auth::current_epoch(&store);
        let old = ReplyTarget::Weixin {
            binding_id: "b".into(),
            context_token: "c".into(),
            auth_epoch: epoch,
        };
        // Off then back on between two observations: the old epoch must not
        // become valid again even though no read sampled the intermediate state.
        let _revision = store
            .save_config(revision, json!({"version":"1.0","instances":[],"settings":{"externalNotification":{"delivery":{"enable":true,"botCommands":false},"configs":[]}}}))
            .unwrap();
        let _ = store
            .save_config(_revision, json!({"version":"1.0","instances":[],"settings":{"externalNotification":{"delivery":{"enable":true,"botCommands":true},"configs":[]}}}))
            .unwrap();
        let current_epoch = auth::current_epoch(&store);
        let error = target_valid(&store, &old).unwrap_err();
        assert!(error.contains("授权已变更"), "{error}");

        let current = ReplyTarget::Weixin {
            binding_id: "b".into(),
            context_token: "c".into(),
            auth_epoch: current_epoch,
        };
        let error = target_valid(&store, &current).unwrap_err();
        assert!(error.contains("绑定"), "{error}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn control_switch_off_blocks_remote_control_while_keeping_queries() {
        let _guard = auth::test_lock();
        let dir = std::env::temp_dir().join(format!("maapetit-bot-control-{}", uuid::Uuid::new_v4()));
        let (store, _revision) = config_with_switch(&dir, true);
        let epoch = auth::current_epoch(&store);
        let target = ReplyTarget::Weixin {
            binding_id: "b".into(),
            context_token: "c".into(),
            auth_epoch: epoch,
        };
        // Query check passes switch gate (fails only on missing live WeChat binding).
        let query_error = target_valid(&store, &target).unwrap_err();
        assert!(query_error.contains("绑定"), "{query_error}");
        // Control check rejects when `botControl` is not enabled.
        let control_error = target_valid_for_control(&store, &target).unwrap_err();
        assert!(control_error.contains("远程启停控制已关闭"), "{control_error}");
        assert!(commands_enabled(&store));
        assert!(!control_enabled(&store));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn switch_off_message_wins_for_current_epoch() {
        let _guard = auth::test_lock();
        let dir = std::env::temp_dir().join(format!("maapetit-bot-switch-{}", uuid::Uuid::new_v4()));
        let (store, _revision) = config_with_switch(&dir, false);
        let epoch = auth::current_epoch(&store);
        let target = ReplyTarget::Weixin {
            binding_id: "b".into(),
            context_token: "c".into(),
            auth_epoch: epoch,
        };
        let error = target_valid(&store, &target).unwrap_err();
        assert!(error.contains("已关闭"), "{error}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reordering_qq_channels_invalidates_the_previous_connection() {
        let a = Target {
            app_id: "a".into(),
            app_secret: "s".into(),
            openid: "u-a".into(),
            markdown: false,
        };
        let b = Target {
            app_id: "b".into(),
            app_secret: "s".into(),
            openid: "u-b".into(),
            markdown: false,
        };
        let first = [a.clone(), b.clone()];
        assert!(target_matches_first(first.iter(), &a));
        let reordered = [b, a.clone()];
        assert!(!target_matches_first(reordered.iter(), &a));
    }

    #[test]
    fn auth_failure_refreshes_token_only_once() {
        let auth = QqSendFailure::Auth {
            http: 401,
            code: Some(11244),
        };
        assert!(should_refresh(&auth, false));
        assert!(!should_refresh(&auth, true));
        let rejected = QqSendFailure::Rejected {
            http: 400,
            code: Some(1),
        };
        assert!(!should_refresh(&rejected, false));
        let unknown = QqSendFailure::Unknown {
            http: None,
            reason: "timeout",
        };
        assert!(!should_refresh(&unknown, false));
    }

    #[test]
    fn qq_markdown_lines_escape_user_content() {
        assert_eq!(escape_qq_line("a*b_c"), "a\\*b\\_c");
        assert_eq!(escape_qq_line("中文"), "中文");
        assert_eq!(escape_qq_line("(可选)"), "(可选)");
    }
}
