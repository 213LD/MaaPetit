use serde_json::Value;
use std::collections::HashMap;

const SWITCHES: [&str; 5] = [
    "enable",
    "sendWhenComplete",
    "sendWhenError",
    "sendWhenStopped",
    "sendOnRadiantCatch",
];

pub fn preference(delivery: &Value, key: &str) -> bool {
    delivery[key]
        .as_bool()
        .unwrap_or(!matches!(key, "enable" | "sendWhenStopped"))
}

pub fn channels(notification: &Value) -> impl Iterator<Item = (String, &Value)> {
    let configs = notification["configs"].as_array().into_iter().flatten();
    configs
        .clone()
        .enumerate()
        .filter_map(move |(index, channel)| {
            let id = channel["id"].as_str().filter(|id| !id.is_empty());
            let key = match id {
                Some(id) if configs.clone().filter(|other| other["id"] == id).count() == 1 => {
                    format!("id:{id}")
                }
                Some(_) => return None,
                None => format!("legacy:{index}"),
            };
            Some((key, channel))
        })
}

#[derive(Clone, Default)]
pub(crate) struct NotificationRevisions {
    switches: [u64; SWITCHES.len()],
    channels: HashMap<String, u64>,
}

impl NotificationRevisions {
    pub(crate) fn advance(
        &self,
        previous: &Value,
        next: &Value,
        project: &str,
        revision: u64,
    ) -> Self {
        // Compare the persisted configuration without keeping a second copy of credentials.
        let previous = &previous["settings"]["externalNotification"];
        let next = &next["settings"]["externalNotification"];
        let before: HashMap<_, _> = channels(previous).collect();
        let same_fields = |a: &Value, b: &Value| {
            if let (Some(a), Some(b)) = (a.as_object(), b.as_object()) {
                a.iter()
                    .filter(|(key, _)| key.as_str() != "name")
                    .eq(b.iter().filter(|(key, _)| key.as_str() != "name"))
            } else {
                a == b
            }
        };
        let channels = channels(next)
            .map(|(key, value)| {
                let unchanged = before.get(&key).is_some_and(|old| {
                    if same_fields(old, value) {
                        return true;
                    }
                    // Re-encryption can change the nonce without changing the destination.
                    match (
                        crate::notification(project, old),
                        crate::notification(project, value),
                    ) {
                        (Ok(old), Ok(new)) => same_fields(&old, &new),
                        _ => false,
                    }
                });
                let version = if unchanged {
                    self.channel(&key)
                } else {
                    revision
                };
                (key, version)
            })
            .collect();
        let switches = std::array::from_fn(|index| {
            let key = SWITCHES[index];
            if preference(&previous["delivery"], key) == preference(&next["delivery"], key) {
                self.switches[index]
            } else {
                revision
            }
        });
        Self { switches, channels }
    }

    pub(crate) fn switch(&self, key: &str) -> u64 {
        SWITCHES
            .iter()
            .position(|candidate| *candidate == key)
            .map_or(0, |index| self.switches[index])
    }

    pub(crate) fn channel(&self, key: &str) -> u64 {
        self.channels.get(key).copied().unwrap_or_default()
    }
}
