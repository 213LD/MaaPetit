//! Bounded dedupe for inbound command messages.
//!
//! QQ may redeliver an event and WeChat may replay a poll batch after a
//! reconnect. The gateway remembers recent channel-message identities so a
//! duplicate start/stop command is executed at most once.

use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(300);
const LIMIT: usize = 256;

#[derive(Default)]
struct Seen {
    entries: HashMap<String, Instant>,
    order: VecDeque<String>,
}

impl Seen {
    fn prune(&mut self, now: Instant, ttl: Duration) {
        while let Some(key) = self.order.front() {
            let Some(seen_at) = self.entries.get(key).copied() else {
                self.order.pop_front();
                continue;
            };
            if now.saturating_duration_since(seen_at) < ttl {
                break;
            }
            let key = self.order.pop_front().unwrap_or_default();
            self.entries.remove(&key);
        }
    }

    fn claim_at(&mut self, key: &str, now: Instant, ttl: Duration, limit: usize) -> bool {
        self.prune(now, ttl);
        if self.entries.contains_key(key) {
            return false;
        }
        self.entries.insert(key.to_string(), now);
        self.order.push_back(key.to_string());
        while self.entries.len() > limit {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            } else {
                break;
            }
        }
        true
    }
}

static SEEN: LazyLock<Mutex<Seen>> = LazyLock::new(|| Mutex::new(Seen::default()));

/// Returns true for the first occurrence of an inbound message identity.
/// Messages without an identity are not deduplicated.
pub fn claim_inbound(channel: &str, id: &str) -> bool {
    let id = id.trim();
    if id.is_empty() {
        return true;
    }
    let key = format!("{channel}:{id}");
    SEEN.lock()
        .ok()
        .is_none_or(|mut seen| seen.claim_at(&key, Instant::now(), TTL, LIMIT))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_inbound_message_is_rejected_until_ttl() {
        let started = Instant::now();
        let mut seen = Seen::default();
        assert!(seen.claim_at("qq:m1", started, TTL, LIMIT));
        assert!(!seen.claim_at("qq:m1", started + Duration::from_secs(1), TTL, LIMIT));
        assert!(seen.claim_at(
            "wechat:m1",
            started + Duration::from_secs(1),
            TTL,
            LIMIT
        ));
        assert!(seen.claim_at("qq:m1", started + TTL, TTL, LIMIT));
    }

    #[test]
    fn dedupe_keeps_a_bounded_window() {
        let started = Instant::now();
        let mut seen = Seen::default();
        for index in 0..4 {
            assert!(seen.claim_at(
                &format!("qq:{index}"),
                started + Duration::from_millis(index),
                TTL,
                2
            ));
        }
        assert_eq!(seen.entries.len(), 2);
        assert!(seen.claim_at("qq:0", started + Duration::from_secs(2), TTL, 2));
    }

    #[test]
    fn missing_identity_is_not_deduplicated() {
        assert!(claim_inbound("qq", ""));
        assert!(claim_inbound("qq", "   "));
    }
}
