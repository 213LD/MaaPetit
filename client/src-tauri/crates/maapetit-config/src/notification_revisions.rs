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
    bot_authorization: u64,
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
        let bot_enabled = |notification: &Value| {
            let delivery = &notification["delivery"];
            delivery["botCommands"]
                .as_bool()
                .or_else(|| delivery["qqCommands"].as_bool())
                .unwrap_or(false)
        };
        let bot_control = |notification: &Value| {
            bot_enabled(notification)
                && notification["delivery"]["botControl"]
                    .as_bool()
                    .unwrap_or(false)
        };
        let qq_channels = |notification: &Value| {
            notification["configs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|channel| channel["type"] == "qqBot" && channel["enabled"] != false)
                .map(|channel| {
                    let canonical = crate::notification(project, channel)
                        .unwrap_or_else(|_| channel.clone());
                    serde_json::json!({
                        "enabled": channel["enabled"],
                        "channel": canonical,
                    })
                })
                .collect::<Vec<_>>()
        };
        let bot_authorization = if bot_enabled(previous) != bot_enabled(next)
            || bot_control(previous) != bot_control(next)
            || qq_channels(previous) != qq_channels(next)
        {
            revision
        } else {
            self.bot_authorization
        };
        Self {
            switches,
            channels,
            bot_authorization,
        }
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

    pub(crate) fn bot_authorization(&self) -> u64 {
        self.bot_authorization
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(delivery: Value, configs: Vec<Value>) -> Value {
        json!({"settings":{"externalNotification":{"delivery":delivery,"configs":configs}}})
    }

    #[test]
    fn bot_authorization_advances_on_switch_off_and_on_without_intermediate_reads() {
        let previous = config(json!({"botCommands":true}), vec![]);
        let disabled = config(json!({"botCommands":false}), vec![]);
        let enabled = config(json!({"botCommands":true}), vec![]);
        let state = NotificationRevisions::default();
        let after_off = state.advance(&previous, &disabled, "project", 5);
        assert_eq!(after_off.bot_authorization(), 5);

        let after_on = after_off.advance(&disabled, &enabled, "project", 6);
        assert_eq!(after_on.bot_authorization(), 6);

        // An unrelated save keeps the authorization revision.
        let same = config(json!({"botCommands":true,"enable":true}), vec![]);
        assert_eq!(after_on.advance(&enabled, &same, "project", 7).bot_authorization(), 6);
    }

    #[test]
    fn bot_authorization_tracks_qq_channel_order_and_binding() {
        let a = json!({"type":"qqBot","enabled":true,"appId":"a","appSecret":"secret","userOpenid":"ua"});
        let b = json!({"type":"qqBot","enabled":true,"appId":"b","appSecret":"secret","userOpenid":"ub"});
        let first = config(json!({"botCommands":true}), vec![a.clone(), b.clone()]);
        let reordered = config(json!({"botCommands":true}), vec![b, a]);
        let after_reorder = NotificationRevisions::default().advance(&first, &reordered, "project", 8);
        assert_eq!(after_reorder.bot_authorization(), 8);
        let back = after_reorder.advance(&reordered, &first, "project", 9);
        assert_eq!(back.bot_authorization(), 9);
        assert_eq!(back.advance(&first, &first, "project", 10).bot_authorization(), 9);
    }

    #[test]
    fn bot_authorization_uses_the_legacy_switch_when_needed() {
        let new_off = config(json!({"botCommands":false}), vec![]);
        let legacy_off = config(json!({"qqCommands":false}), vec![]);
        let enabled = config(json!({"qqCommands":true}), vec![]);
        let empty = config(json!({}), vec![]);
        let after_legacy = NotificationRevisions::default().advance(&enabled, &legacy_off, "project", 4);
        assert_eq!(after_legacy.bot_authorization(), 4);
        assert_eq!(after_legacy.advance(&legacy_off, &new_off, "project", 5).bot_authorization(), 4);
        // Missing switch defaults to disabled, matching explicit false.
        assert_eq!(after_legacy.advance(&new_off, &empty, "project", 6).bot_authorization(), 4);
    }

    #[test]
    fn bot_authorization_tracks_separate_control_switch() {
        let query_only = config(json!({"botCommands":true,"botControl":false}), vec![]);
        let with_control = config(json!({"botCommands":true,"botControl":true}), vec![]);
        let after_on = NotificationRevisions::default().advance(&query_only, &with_control, "project", 11);
        assert_eq!(after_on.bot_authorization(), 11);
        let after_off = after_on.advance(&with_control, &query_only, "project", 12);
        assert_eq!(after_off.bot_authorization(), 12);
        let after_re_on = after_off.advance(&query_only, &with_control, "project", 13);
        assert_eq!(after_re_on.bot_authorization(), 13);
    }
}
