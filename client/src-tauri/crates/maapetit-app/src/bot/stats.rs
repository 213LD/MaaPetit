//! On-demand fishing stats requests and delayed reply ownership.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use maapetit_config::AppConfigState;
use uuid::Uuid;

use super::channel::{send_target_message, ReplyTarget};
use super::i18n::Lang;
use super::{note, StatNotifier};

const STATS_PENDING_TTL: Duration = Duration::from_secs(60);
const STATS_PENDING_LIMIT: usize = 16;

struct PendingStat {
    kind: &'static str,
    target: ReplyTarget,
    created_at: Instant,
}

static PENDING_STATS: LazyLock<Mutex<HashMap<String, PendingStat>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn insert_pending(
    map: &mut HashMap<String, PendingStat>,
    id: String,
    pending: PendingStat,
) -> bool {
    if map.len() >= STATS_PENDING_LIMIT {
        return false;
    }
    map.insert(id, pending);
    true
}

/// Claim a still-live request. Expired entries stay for the timeout task so a
/// late result cannot suppress the timeout notification.
fn claim_live(
    map: &mut HashMap<String, PendingStat>,
    id: &str,
    now: Instant,
    ttl: Duration,
) -> Option<PendingStat> {
    let pending = map.get(id)?;
    if now.saturating_duration_since(pending.created_at) >= ttl {
        return None;
    }
    map.remove(id)
}

fn claim_expired(
    map: &mut HashMap<String, PendingStat>,
    id: &str,
    now: Instant,
    ttl: Duration,
) -> Option<PendingStat> {
    let pending = map.get(id)?;
    if now.saturating_duration_since(pending.created_at) < ttl {
        return None;
    }
    map.remove(id)
}

async fn send_error(config: &Arc<AppConfigState>, target: ReplyTarget, text: &str) {
    if let Err(error) = send_target_message(config, &target, text, None).await {
        note(&format!("stats request error reply dropped: {error}"));
    }
}

/// Queue a stats request owned by the original requester.
///
/// The caller has already parsed the command and checked the switch/binding.
/// A full queue, a failed frontend event or a timeout always produces an
/// explicit result instead of silently dropping the request.
pub async fn request_stats(
    config: Arc<AppConfigState>,
    kind: &'static str,
    target: ReplyTarget,
    on_stats: &StatNotifier,
) {
    let lang = Lang::from_config(&config);
    let id = Uuid::new_v4().simple().to_string();
    let inserted = PENDING_STATS.lock().ok().is_some_and(|mut map| {
        insert_pending(
            &mut map,
            id.clone(),
            PendingStat {
                kind,
                target: target.clone(),
                created_at: Instant::now(),
            },
        )
    });
    if !inserted {
        note("stats request rejected: pending queue is full");
        send_error(&config, target, lang.stats_queue_full()).await;
        return;
    }
    if !(on_stats)(kind, id.clone()) {
        if let Ok(mut map) = PENDING_STATS.lock() {
            map.remove(&id);
        }
        note("stats request failed to reach the desktop frontend");
        send_error(&config, target, lang.stats_emit_failed()).await;
        return;
    }
    let timeout_id = id.clone();
    tokio::spawn(async move {
        loop {
            let remaining = PENDING_STATS.lock().ok().and_then(|map| {
                map.get(&timeout_id).map(|pending| {
                    (pending.created_at + STATS_PENDING_TTL)
                        .saturating_duration_since(Instant::now())
                })
            });
            let Some(remaining) = remaining else { return };
            if !remaining.is_zero() {
                tokio::time::sleep(remaining).await;
                continue;
            }
            let expired = PENDING_STATS.lock().ok().and_then(|mut map| {
                claim_expired(&mut map, &timeout_id, Instant::now(), STATS_PENDING_TTL)
            });
            if let Some(pending) = expired {
                note(&format!("stats timeout kind={}", pending.kind));
                let lang = Lang::from_config(&config);
                if let Err(error) = send_target_message(
                    &config,
                    &pending.target,
                    lang.stats_timeout(),
                    None,
                )
                .await
                {
                    note(&format!("stats timeout reply dropped: {error}"));
                }
            }
            return;
        }
    });
}

/// Complete a pending stats request while it is still live.
pub async fn complete_stats(
    config: &Arc<AppConfigState>,
    request_id: &str,
    plain: &str,
    markdown: Option<&str>,
) -> Result<(), String> {
    let pending = PENDING_STATS
        .lock()
        .ok()
        .and_then(|mut map| claim_live(&mut map, request_id, Instant::now(), STATS_PENDING_TTL));
    let Some(pending) = pending else {
        return Err("统计请求已过期".into());
    };
    if let Err(error) = send_target_message(config, &pending.target, plain, markdown).await {
        note(&format!("stats reply dropped: {error}"));
        return Err(error);
    }
    note("stats reply sent");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending(created_at: Instant) -> PendingStat {
        PendingStat {
            kind: "summary",
            target: ReplyTarget::Weixin {
                binding_id: "binding".into(),
                context_token: "context".into(),
                auth_epoch: 0,
            },
            created_at,
        }
    }

    #[test]
    fn late_completion_leaves_timeout_to_the_timer() {
        let started = Instant::now();
        let mut map = HashMap::new();
        assert!(insert_pending(&mut map, "id".into(), pending(started)));
        let deadline = started + STATS_PENDING_TTL;
        assert!(claim_live(&mut map, "id", deadline, STATS_PENDING_TTL).is_none());
        assert!(map.contains_key("id"));
        assert!(claim_expired(&mut map, "id", deadline, STATS_PENDING_TTL).is_some());
        assert!(claim_expired(&mut map, "id", deadline, STATS_PENDING_TTL).is_none());
    }

    #[test]
    fn live_completion_claims_once_before_deadline() {
        let started = Instant::now();
        let mut map = HashMap::new();
        assert!(insert_pending(&mut map, "id".into(), pending(started)));
        let before = started + STATS_PENDING_TTL - Duration::from_millis(1);
        assert!(claim_live(&mut map, "id", before, STATS_PENDING_TTL).is_some());
        assert!(claim_expired(&mut map, "id", started + STATS_PENDING_TTL, STATS_PENDING_TTL).is_none());
    }

    #[test]
    fn pending_stats_are_bounded() {
        let started = Instant::now();
        let mut map = HashMap::new();
        for index in 0..STATS_PENDING_LIMIT {
            assert!(insert_pending(&mut map, format!("id-{index}"), pending(started)));
        }
        assert!(!insert_pending(&mut map, "one-too-many".into(), pending(started)));
        assert_eq!(map.len(), STATS_PENDING_LIMIT);
    }
}
