//! WeChat ClawBot command loop (inbound authentication and dispatch).

use std::sync::Arc;
use std::time::Duration;

use maapetit_config::AppConfigState;
use maapetit_maa::MaaState;
use maapetit_notification::weixin::{self, CommandUpdate};

use super::auth;
use super::channel::{commands_enabled, ReplyTarget};
use super::command::{self, CommandAction};
use super::seen;
use super::{note, start, stats, StartNotifier, StatNotifier};

const DISABLED_POLL_INTERVAL: Duration = Duration::from_secs(2);

/// Cursor and binding identity for the long-poll loop.
///
/// A changed binding must clear the cursor and discard the current batch;
/// otherwise the next poll can replay messages from the previous binding.
#[derive(Default)]
struct CursorState {
    cursor: String,
    binding: Option<String>,
}

impl CursorState {
    fn accept(&mut self, update: &CommandUpdate) -> bool {
        if self.binding.as_deref() != Some(update.binding_id.as_str()) {
            let changed = self.binding.is_some();
            self.binding = Some(update.binding_id.clone());
            if changed {
                self.cursor.clear();
                return false;
            }
        }
        if !update.cursor.is_empty() {
            self.cursor = update.cursor.clone();
        }
        true
    }

    fn reset(&mut self) {
        self.cursor.clear();
        self.binding = None;
    }
}

fn binding_lost(state: &CursorState, valid: impl Fn(&str) -> bool) -> bool {
    state.binding.as_deref().is_some_and(|binding| !valid(binding))
}

pub async fn run(
    config: Arc<AppConfigState>,
    maa_state: Arc<MaaState>,
    on_start: StartNotifier,
    on_stats: StatNotifier,
) {
    let mut state = CursorState::default();
    let mut connected_noted = false;
    let mut last_error = String::new();
    loop {
        if !commands_enabled(&config) {
            if connected_noted {
                note("weixin command gateway paused (Bot command query switch is off)");
            }
            state.reset();
            connected_noted = false;
            last_error.clear();
            tokio::time::sleep(DISABLED_POLL_INTERVAL).await;
            continue;
        }
        let expected_binding = state.binding.clone();
        match weixin::poll_commands(&state.cursor, expected_binding.as_deref()).await {
            Ok(None) => {
                state.reset();
                connected_noted = false;
                tokio::time::sleep(Duration::from_secs(15)).await;
            }
            Ok(Some(update)) => {
                if !commands_enabled(&config) {
                    state.reset();
                    connected_noted = false;
                    continue;
                }
                if !state.accept(&update) {
                    connected_noted = false;
                    continue;
                }
                last_error.clear();
                if !connected_noted {
                    connected_noted = true;
                    note("weixin command gateway connected");
                }
                if !weixin::binding_valid(&update.binding_id) {
                    state.reset();
                    connected_noted = false;
                    continue;
                }
                for message in update.messages {
                    if !commands_enabled(&config) {
                        state.reset();
                        connected_noted = false;
                        break;
                    }
                    let text = message.text.trim();
                    // 只响应斜杠指令，普通聊天/历史校验码直接忽略
                    if !command::is_command_message(text) {
                        continue;
                    }
                    if !seen::claim_inbound("weixin", &message.id) {
                        log::debug!("weixin command gateway: duplicate message ignored");
                        continue;
                    }
                    note(&format!("weixin received command: {}", command::command_kind(text)));
                    if !weixin::binding_valid(&update.binding_id) {
                        state.reset();
                        connected_noted = false;
                        break;
                    }
                    let check = || commands_enabled(&config);
                    match command::plan(text, &config, &maa_state) {
                        CommandAction::Reply { text: reply, .. } => {
                            if let Err(error) = weixin::reply_command_checked(
                                &update.binding_id,
                                &message.context_token,
                                &reply,
                                &check,
                            )
                            .await
                            {
                                note(&format!("weixin reply failed: {error}"));
                            }
                        }
                        CommandAction::Start { id, name } => {
                            let auth_epoch = auth::current_epoch(&config);
                            let reply = start::queue_start(
                                Arc::clone(&config),
                                Arc::clone(&maa_state),
                                ReplyTarget::Weixin {
                                    binding_id: update.binding_id.clone(),
                                    context_token: message.context_token.clone(),
                                    auth_epoch,
                                },
                                &id,
                                &name,
                                &on_start,
                            )
                            .await;
                            if let Err(error) = weixin::reply_command_checked(
                                &update.binding_id,
                                &message.context_token,
                                &reply,
                                &check,
                            )
                            .await
                            {
                                note(&format!("weixin start acknowledgement failed: {error}"));
                            }
                        }
                        CommandAction::Stats(kind) => {
                            let auth_epoch = auth::current_epoch(&config);
                            stats::request_stats(
                                Arc::clone(&config),
                                kind.as_str(),
                                ReplyTarget::Weixin {
                                    binding_id: update.binding_id.clone(),
                                    context_token: message.context_token.clone(),
                                    auth_epoch,
                                },
                                &on_stats,
                            )
                            .await;
                        }
                    }
                }
            }
            Err(error) => {
                connected_noted = false;
                // Rebind/unlink/suspension must drop the old cursor before any
                // retry; keep it for the same binding on transient errors so a
                // network blip does not replay history.
                if binding_lost(&state, weixin::binding_valid) {
                    state.reset();
                    last_error.clear();
                    continue;
                }
                if error != last_error {
                    note(&format!("weixin command gateway: {error}"));
                    last_error = error;
                }
                tokio::time::sleep(Duration::from_secs(10)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(binding: &str, cursor: &str) -> CommandUpdate {
        CommandUpdate {
            messages: Vec::new(),
            cursor: cursor.to_string(),
            binding_id: binding.to_string(),
        }
    }

    #[test]
    fn binding_change_discards_batch_and_resets_cursor() {
        let mut state = CursorState::default();
        assert!(state.accept(&update("a", "cursor-a")));
        assert_eq!(state.cursor, "cursor-a");
        assert!(!state.accept(&update("b", "cursor-b")));
        assert_eq!(state.cursor, "");
        assert!(state.accept(&update("b", "cursor-b2")));
        assert_eq!(state.cursor, "cursor-b2");
    }

    #[test]
    fn empty_cursor_keeps_previous_position() {
        let mut state = CursorState::default();
        assert!(state.accept(&update("a", "cursor-a")));
        assert!(state.accept(&update("a", "")));
        assert_eq!(state.cursor, "cursor-a");
    }

    #[test]
    fn transient_error_keeps_cursor_but_rebind_clears_it() {
        let mut state = CursorState::default();
        assert!(state.accept(&update("a", "cursor-a")));
        assert!(!binding_lost(&state, |binding| binding == "a"));
        assert!(binding_lost(&state, |binding| binding == "b"));
        state.reset();
        assert_eq!(state.cursor, "");
    }

    #[test]
    fn reset_forces_a_fresh_binding_after_disconnect() {
        let mut state = CursorState::default();
        assert!(state.accept(&update("a", "cursor-a")));
        state.reset();
        assert_eq!(state.cursor, "");
        assert!(state.binding.is_none());
        assert!(state.accept(&update("a", "cursor-b")));
        assert_eq!(state.cursor, "cursor-b");
    }
}
