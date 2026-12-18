//! Remote start requests and delayed result feedback.
//!
//! A request is owned by exactly one finalizer: either the completion report
//! claims it while still live, or the timeout task claims it after the
//! deadline. Expired entries are never removed by a late completion, so its
//! timeout notification cannot be lost.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use maapetit_config::AppConfigState;
use maapetit_maa::MaaState;
use uuid::Uuid;

use super::channel::{
    self, send_claimed_target_message, send_control_target_message, ReplyTarget,
};
use super::command;
use super::i18n::Lang;
use super::{note, StartNotifier};

const START_PENDING_TTL: Duration = Duration::from_secs(120);
const START_PENDING_LIMIT: usize = 8;

#[derive(Clone)]
struct PendingStart {
    instance_id: String,
    target: ReplyTarget,
    name: String,
    created_at: Instant,
    execution_claimed: bool,
}

static PENDING_STARTS: LazyLock<Mutex<HashMap<String, PendingStart>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn insert_pending(map: &mut HashMap<String, PendingStart>, id: String, pending: PendingStart) -> bool {
    if map.len() >= START_PENDING_LIMIT {
        return false;
    }
    map.insert(id, pending);
    true
}

/// Claim a still-live request. An expired entry is intentionally left for the
/// timeout task so a late result cannot suppress its timeout notification.
fn claim_live(
    map: &mut HashMap<String, PendingStart>,
    id: &str,
    now: Instant,
    ttl: Duration,
) -> Option<PendingStart> {
    let pending = map.get(id)?;
    if now.saturating_duration_since(pending.created_at) >= ttl {
        return None;
    }
    map.remove(id)
}

fn claim_expired(
    map: &mut HashMap<String, PendingStart>,
    id: &str,
    now: Instant,
    ttl: Duration,
) -> Option<PendingStart> {
    let pending = map.get(id)?;
    if now.saturating_duration_since(pending.created_at) < ttl {
        return None;
    }
    map.remove(id)
}

fn has_live_instance(
    map: &HashMap<String, PendingStart>,
    instance_id: &str,
    now: Instant,
) -> bool {
    map.values().any(|pending| {
        pending.instance_id == instance_id
            && now.saturating_duration_since(pending.created_at) < START_PENDING_TTL
    })
}

/// Queue a remote start request. Returns the immediate acknowledgement text.
pub async fn queue_start(
    config: Arc<AppConfigState>,
    maa_state: Arc<MaaState>,
    target: ReplyTarget,
    id: &str,
    name: &str,
    on_start: &StartNotifier,
) -> String {
    let lang = Lang::from_config(&config);
    if let Err(error) = channel::target_valid_for_control(&config, &target) {
        note(&format!("start request rejected: {error}"));
        return lang.start_emit_failed().to_string();
    }

    let request_id = Uuid::new_v4().simple().to_string();
    let now = Instant::now();
    let inserted = PENDING_STARTS.lock().ok().map(|mut map| {
        if has_live_instance(&map, id, now) {
            return None;
        }
        Some(insert_pending(
            &mut map,
            request_id.clone(),
            PendingStart {
                instance_id: id.to_string(),
                target: target.clone(),
                name: name.to_string(),
                created_at: now,
                execution_claimed: false,
            },
        ))
    });
    match inserted {
        Some(Some(true)) => {}
        Some(Some(false)) => {
            note("start request rejected: pending queue is full");
            return lang.start_queue_full().to_string();
        }
        Some(None) => {
            note("start request rejected: same instance already pending");
            return lang.start_in_progress().to_string();
        }
        None => {
            note("start request rejected: pending state unavailable");
            return lang.start_emit_failed().to_string();
        }
    }
    if !(on_start)(id.to_string(), request_id.clone()) {
        if let Ok(mut map) = PENDING_STARTS.lock() {
            map.remove(&request_id);
        }
        note("start request failed to reach the desktop frontend");
        return lang.start_emit_failed().to_string();
    }
    let timeout_id = request_id.clone();
    let timeout_config = Arc::clone(&config);
    let timeout_maa = Arc::clone(&maa_state);
    tokio::spawn(async move {
        loop {
            let remaining = PENDING_STARTS.lock().ok().and_then(|map| {
                map.get(&timeout_id).map(|pending| {
                    (pending.created_at + START_PENDING_TTL).saturating_duration_since(Instant::now())
                })
            });
            let Some(remaining) = remaining else { return };
            if !remaining.is_zero() {
                tokio::time::sleep(remaining).await;
                continue;
            }
            let expired = PENDING_STARTS.lock().ok().and_then(|mut map| {
                claim_expired(&mut map, &timeout_id, Instant::now(), START_PENDING_TTL)
            });
            if let Some(pending) = expired {
                note("start request timed out waiting for the desktop");
                let lang = Lang::from_config(&timeout_config);
                let text = if command::is_running(&timeout_maa, &pending.instance_id) {
                    lang.start_timeout_running(&pending.name)
                } else {
                    lang.start_timeout(&pending.name)
                };
                let delivered = if pending.execution_claimed {
                    send_claimed_target_message(&timeout_config, &pending.target, &text, None).await
                } else {
                    send_control_target_message(&timeout_config, &pending.target, &text, None).await
                };
                if let Err(error) = delivered {
                    note(&format!("start timeout reply dropped: {error}"));
                }
            }
            return;
        }
    });
    lang.start_ack(name)
}

/// Validate a pending start immediately before the desktop executes it.
/// Checks request id, deadline, latest config revision/switch/binding and the
/// target instance. Removing the instance changes the config revision too.
pub fn validate_start_request(
    config: &AppConfigState,
    request_id: &str,
) -> Result<(), String> {
    let pending = PENDING_STARTS
        .lock()
        .ok()
        .and_then(|map| map.get(request_id).cloned());
    let Some(pending) = pending else {
        return Err("启动请求已过期".into());
    };
    let invalid = if pending.created_at.elapsed() >= START_PENDING_TTL {
        Some("启动请求已过期".to_string())
    } else if !command::instances(config)
        .iter()
        .any(|(id, _)| id == &pending.instance_id)
    {
        Some("找不到实例".to_string())
    } else {
        channel::target_valid_for_control(config, &pending.target).err()
    };
    if let Some(reason) = invalid {
        // A rejected request must release the instance slot immediately; the
        // timeout task then has nothing left to send a misleading timeout for.
        if let Ok(mut map) = PENDING_STARTS.lock() {
            map.remove(request_id);
        }
        return Err(reason);
    }
    Ok(())
}

/// One-time execution claim made immediately before side effects. A later
/// switch/rebind or expiry rejects the claim; once claimed, only the final
/// result can close the pending receipt.
pub fn claim_start_request(config: &AppConfigState, request_id: &str) -> Result<(), String> {
    let mut map = PENDING_STARTS
        .lock()
        .map_err(|_| "启动请求状态不可用".to_string())?;
    let Some(pending) = map.get(request_id) else {
        return Err("启动请求已过期".into());
    };
    if pending.execution_claimed {
        return Err("启动请求已认领".into());
    }
    let instance_id = pending.instance_id.clone();
    let target = pending.target.clone();
    let expired = pending.created_at.elapsed() >= START_PENDING_TTL;
    if expired {
        map.remove(request_id);
        return Err("启动请求已过期".into());
    }
    if !command::instances(config)
        .iter()
        .any(|(id, _)| id == &instance_id)
    {
        map.remove(request_id);
        return Err("找不到实例".into());
    }
    if let Err(error) = channel::target_valid_for_control(config, &target) {
        map.remove(request_id);
        return Err(error);
    }
    if let Some(pending) = map.get_mut(request_id) {
        pending.execution_claimed = true;
        note("start request execution claimed");
        return Ok(());
    }
    Err("启动请求已过期".into())
}

/// Complete a pending start request with the result reported by the desktop.
pub async fn complete_start(
    config: &Arc<AppConfigState>,
    request_id: &str,
    status: &str,
    reason: Option<&str>,
) -> Result<(), String> {
    let pending = PENDING_STARTS
        .lock()
        .ok()
        .and_then(|mut map| claim_live(&mut map, request_id, Instant::now(), START_PENDING_TTL));
    let Some(pending) = pending else {
        return Err("启动请求已过期".into());
    };
    let text = Lang::from_config(config).start_result(&pending.name, status, reason);
    let delivered = if pending.execution_claimed {
        send_claimed_target_message(config, &pending.target, &text, None).await
    } else {
        send_control_target_message(config, &pending.target, &text, None).await
    };
    if let Err(error) = delivered {
        note(&format!("start result dropped: {error}"));
        return Err(error);
    }
    note(&format!("start result sent: {status}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bot::auth;
    use serde_json::json;

    fn pending(instance_id: &str, created_at: Instant) -> PendingStart {
        PendingStart {
            instance_id: instance_id.into(),
            target: ReplyTarget::Weixin {
                binding_id: "b".into(),
                context_token: "c".into(),
                auth_epoch: 0,
            },
            name: "n".into(),
            created_at,
            execution_claimed: false,
        }
    }

    #[test]
    fn late_completion_leaves_timeout_to_the_timer() {
        let started = Instant::now();
        let mut map = HashMap::new();
        assert!(insert_pending(&mut map, "id".into(), pending("a", started)));
        let deadline = started + START_PENDING_TTL;
        assert!(claim_live(&mut map, "id", deadline, START_PENDING_TTL).is_none());
        assert!(map.contains_key("id"));
        assert!(claim_expired(&mut map, "id", deadline, START_PENDING_TTL).is_some());
        assert!(claim_expired(&mut map, "id", deadline, START_PENDING_TTL).is_none());
    }

    #[test]
    fn live_completion_claims_once_before_deadline() {
        let started = Instant::now();
        let mut map = HashMap::new();
        assert!(insert_pending(&mut map, "id".into(), pending("a", started)));
        let before = started + START_PENDING_TTL - Duration::from_millis(1);
        assert!(claim_live(&mut map, "id", before, START_PENDING_TTL).is_some());
        assert!(claim_expired(&mut map, "id", started + START_PENDING_TTL, START_PENDING_TTL).is_none());
    }

    #[test]
    fn validate_rejects_expired_or_missing_instance_requests() {
        let _guard = auth::test_lock();
        let dir = std::env::temp_dir().join(format!("maapetit-start-check-{}", Uuid::new_v4()));
        let store = AppConfigState::open(&dir, &dir);
        store
            .save_config(
                0,
                json!({
                    "version":"1.0",
                    "instances":[],
                    "settings":{"externalNotification":{
                        "delivery":{"enable":true,"botCommands":true,"botControl":true},
                        "configs":[]
                    }}
                }),
            )
            .unwrap();
        let epoch = auth::current_epoch(&store);
        let target = ReplyTarget::Weixin {
            binding_id: "b".into(),
            context_token: "c".into(),
            auth_epoch: epoch,
        };
        let expired = Uuid::new_v4().simple().to_string();
        let missing = Uuid::new_v4().simple().to_string();
        PENDING_STARTS
            .lock()
            .unwrap()
            .insert(
                expired.clone(),
                PendingStart {
                    instance_id: "i".into(),
                    target: target.clone(),
                    name: "n".into(),
                    created_at: Instant::now() - START_PENDING_TTL - Duration::from_secs(1),
                    execution_claimed: false,
                },
            );
        PENDING_STARTS.lock().unwrap().insert(
            missing.clone(),
            PendingStart {
                instance_id: "i".into(),
                target: target.clone(),
                name: "n".into(),
                created_at: Instant::now(),
                execution_claimed: false,
            },
        );
        assert!(validate_start_request(&store, &expired)
            .unwrap_err()
            .contains("过期"));
        assert!(validate_start_request(&store, &missing)
            .unwrap_err()
            .contains("找不到实例"));
        assert!(!PENDING_STARTS.lock().unwrap().contains_key(&expired));
        assert!(!PENDING_STARTS.lock().unwrap().contains_key(&missing));

        let expired_claim = Uuid::new_v4().simple().to_string();
        let claimed = Uuid::new_v4().simple().to_string();
        PENDING_STARTS.lock().unwrap().insert(
            expired_claim.clone(),
            PendingStart {
                instance_id: "i".into(),
                target: target.clone(),
                name: "n".into(),
                created_at: Instant::now() - START_PENDING_TTL - Duration::from_secs(1),
                execution_claimed: false,
            },
        );
        PENDING_STARTS.lock().unwrap().insert(
            claimed.clone(),
            PendingStart {
                instance_id: "i".into(),
                target,
                name: "n".into(),
                created_at: Instant::now(),
                execution_claimed: true,
            },
        );
        assert!(claim_start_request(&store, &expired_claim)
            .unwrap_err()
            .contains("过期"));
        assert!(claim_start_request(&store, &claimed)
            .unwrap_err()
            .contains("已认领"));
        assert!(!PENDING_STARTS.lock().unwrap().contains_key(&expired_claim));
        PENDING_STARTS.lock().unwrap().remove(&claimed);

        // Disabling `botControl` while keeping `botCommands` rejects start validation & claim.
        store
            .save_config(
                1,
                json!({
                    "version":"1.0",
                    "instances":[{"id":"i","name":"Flow"}],
                    "settings":{"externalNotification":{
                        "delivery":{"enable":true,"botCommands":true,"botControl":false},
                        "configs":[]
                    }}
                }),
            )
            .unwrap();
        let control_off_epoch = auth::current_epoch(&store);
        let control_off_id = Uuid::new_v4().simple().to_string();
        PENDING_STARTS.lock().unwrap().insert(
            control_off_id.clone(),
            PendingStart {
                instance_id: "i".into(),
                target: ReplyTarget::Weixin {
                    binding_id: "b".into(),
                    context_token: "c".into(),
                    auth_epoch: control_off_epoch,
                },
                name: "Flow".into(),
                created_at: Instant::now(),
                execution_claimed: false,
            },
        );
        assert!(claim_start_request(&store, &control_off_id)
            .unwrap_err()
            .contains("远程启停控制已关闭"));
        assert!(!PENDING_STARTS.lock().unwrap().contains_key(&control_off_id));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pending_starts_are_bounded_and_duplicate_instances_are_detected() {
        let started = Instant::now();
        let mut map = HashMap::new();
        for index in 0..START_PENDING_LIMIT {
            assert!(insert_pending(
                &mut map,
                format!("id-{index}"),
                pending(&format!("i-{index}"), started)
            ));
        }
        assert!(!insert_pending(&mut map, "too-many".into(), pending("i-x", started)));
        assert!(has_live_instance(&map, "i-0", started + Duration::from_secs(1)));
        assert!(!has_live_instance(
            &map,
            "i-0",
            started + START_PENDING_TTL
        ));
    }
}
