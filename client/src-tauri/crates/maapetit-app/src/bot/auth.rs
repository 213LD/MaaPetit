//! Authorization epoch for pending Bot requests.
//!
//! Comparing the full config revision would make an active-instance switch
//! invalidate its own start result. The two direct source revisions only move
//! when the command switch / QQ channels or the WeChat binding really change,
//! so a rapid off→on cycle or rebind-back cannot revive old work even between
//! two samples.

use std::sync::{LazyLock, Mutex};

use maapetit_config::AppConfigState;

#[derive(Clone, PartialEq, Eq)]
struct AuthorizationSources {
    bot: u64,
    weixin: u64,
}

#[derive(Default)]
struct AuthState {
    sources: Option<AuthorizationSources>,
    epoch: u64,
}

static AUTH: LazyLock<Mutex<AuthState>> = LazyLock::new(|| Mutex::new(AuthState::default()));

#[cfg(test)]
static TEST_LOCK: Mutex<()> = Mutex::new(());

/// Serialize tests that mutate the process-wide authorization state.
#[cfg(test)]
pub(crate) fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn sources(config: &AppConfigState) -> AuthorizationSources {
    AuthorizationSources {
        bot: config.snapshot().bot_authorization_revision(),
        weixin: maapetit_notification::weixin::binding_epoch(),
    }
}

fn advance(state: &mut AuthState, sources: AuthorizationSources) -> u64 {
    if state.sources.as_ref() != Some(&sources) {
        state.epoch = state.epoch.wrapping_add(1);
        state.sources = Some(sources);
    }
    state.epoch
}

/// Observe the latest authorization state and return its epoch.
pub fn current_epoch(config: &AppConfigState) -> u64 {
    let sources = sources(config);
    let Ok(mut state) = AUTH.lock() else {
        return 0;
    };
    advance(&mut state, sources)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(bot: u64, weixin: u64) -> AuthorizationSources {
        AuthorizationSources { bot, weixin }
    }

    #[test]
    fn epoch_advances_on_monotonic_source_changes_even_without_intermediate_reads() {
        let mut state = AuthState::default();
        let first = advance(&mut state, source(0, 0));
        assert_eq!(advance(&mut state, source(0, 0)), first);

        // Off then on happened between two observations. The config revision
        // is already 2, so the stored epoch from 0 must not be reused.
        let after_off_on = advance(&mut state, source(2, 0));
        assert_ne!(after_off_on, first);
        let after_next_change = advance(&mut state, source(3, 0));
        assert_ne!(after_next_change, after_off_on);

        // An unrelated config save keeps the bot revision stable.
        assert_eq!(advance(&mut state, source(3, 0)), after_next_change);

        // WeChat rebind generations are independent and monotonic too.
        let rebound = advance(&mut state, source(3, 1));
        assert_ne!(rebound, after_off_on);
    }
}
