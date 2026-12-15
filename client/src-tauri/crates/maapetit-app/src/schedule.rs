//! Local-time scheduling. A durable claim precedes dispatch, so a restart
//! never replays an already submitted minute, including a repeated DST hour.
use chrono::{DateTime, Datelike, Local, TimeDelta};
use maapetit_config::AppConfigState;
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, sync::Arc};

/// One occurrence of the first enabled policy matching an instance.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Trigger {
    /// Saved instance key.
    pub instance: Box<str>,
    /// Display label.
    pub policy: Box<str>,
    /// Local civil minute for user-facing reports.
    pub slot: Box<str>,
}

fn matching(instance: &Value, day: u32, time: &str) -> Option<Box<str>> {
    instance["schedulePolicies"]
        .as_array()?
        .iter()
        .find_map(|policy| {
            if policy["enabled"] == true
                && policy["weekdays"].as_array()?.iter().any(|v| v == day)
                && policy["times"].as_array()?.iter().any(|v| v == time)
            {
                Some(policy["name"].as_str()?.into())
            } else {
                None
            }
        })
}

/// Resolve a launch target using the same preference order in either host.
pub fn startup(config: &Value, autostart: bool, requested: Option<&str>) -> Option<Box<str>> {
    let settings = &config["settings"];
    if !autostart && settings["autoRunOnLaunch"] != true {
        return None;
    }
    let instances = config["instances"].as_array()?;
    let named = requested.and_then(|name| instances.iter().find(|i| i["name"] == name));
    let target = named.or_else(|| {
        instances
            .iter()
            .find(|i| i["id"] == settings["autoStartInstanceId"])
    })?;
    Some(target["id"].as_str()?.into())
}

/// A separate advisory lock survives atomic replacement of the journal.
/// Reject an unreadable journal instead of potentially executing twice.
fn claim(data: &Path, now: DateTime<Local>, due: &mut Vec<Trigger>) -> Result<(), String> {
    let dir = data.join("config");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("schedule.lock"))
        .map_err(|e| e.to_string())?;
    lock.try_lock().map_err(|e| e.to_string())?;
    let path = dir.join("schedule.json");
    let mut claims: BTreeMap<String, i64> = match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(e) => return Err(e.to_string()),
    };
    claims.retain(|_, at| *at >= (now - TimeDelta::hours(48)).timestamp());
    due.retain(|trigger| {
        let key = format!("{}:{}", trigger.instance, trigger.slot);
        if claims.contains_key(&key) {
            return false;
        }
        claims.insert(key, now.timestamp());
        true
    });
    if !due.is_empty() {
        maapetit_storage::write_atomic(
            &path,
            serde_json::to_vec(&claims).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn due(config: &Value, now: DateTime<Local>) -> Vec<Trigger> {
    let time = now.format("%H:%M").to_string();
    let day = now.weekday().num_days_from_sunday();
    config["instances"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|instance| {
            let policy = matching(instance, day, &time)?;
            Some(Trigger {
                instance: instance["id"].as_str()?.into(),
                policy,
                slot: now.format("%Y-%m-%d %H:%M").to_string().into(),
            })
        })
        .collect()
}

/// Only the current local minute is eligible. Never catch up stale actions after sleep.
pub async fn run(config: Arc<AppConfigState>, mut dispatch: impl FnMut(Trigger)) {
    let mut checked = None;
    loop {
        let now = Local::now();
        let snapshot = config.snapshot();
        let stamp = (now.timestamp().div_euclid(60), snapshot.revision);
        if checked != Some(stamp) {
            let mut ready = due(&snapshot.value, now);
            if ready.is_empty() {
                checked = Some(stamp);
            } else {
                match claim(config.data(), now, &mut ready) {
                    Ok(()) => {
                        checked = Some(stamp);
                        for trigger in ready {
                            dispatch(trigger);
                        }
                    }
                    Err(err) => log::error!("Schedule claim failed: {err}"),
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn first_policy_wins_across_restarts_and_expired_claims_are_pruned() {
        let now = Local::now();
        let root = std::env::temp_dir().join(format!(
            "maapetit-schedule-{}-{}",
            std::process::id(),
            now.timestamp_micros()
        ));
        let mut policy = json!({"enabled":true,"name":"first","weekdays":[now.weekday().num_days_from_sunday()],"times":[now.format("%H:%M").to_string()]});
        let first = policy.clone();
        policy["name"] = json!("second");
        let config = json!({"instances":[{"id":"a:b","schedulePolicies":[null,first,policy]}]});
        let mut candidates = due(&config, now);
        assert_eq!(candidates.len(), 1);
        assert_eq!(&*candidates[0].policy, "first");
        assert!(due(&config, now + TimeDelta::minutes(1)).is_empty());
        let mut retry = candidates.clone();
        claim(&root, now, &mut candidates).unwrap();
        claim(&root, now, &mut retry).unwrap();
        assert!(retry.is_empty());
        claim(&root, now + TimeDelta::hours(49), &mut candidates).unwrap();
        assert_eq!(candidates.len(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }
}
