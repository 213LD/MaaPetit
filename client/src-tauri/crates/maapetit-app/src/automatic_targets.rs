use maapetit_config::{notification_channels, notification_preference, AppConfigState, Snapshot};
use maapetit_notification::NotificationConfig;
use serde_json::Value;
use std::collections::HashMap;

pub(super) struct Plan {
    preference: Option<&'static str>,
    enabled_at: u64,
    event_at: Option<u64>,
    channels: HashMap<String, (u64, String)>,
    weixin: Option<String>,
}

#[derive(serde::Serialize)]
pub(super) struct Recipient {
    id: String,
    #[serde(rename = "type")]
    kind: String,
}

impl Recipient {
    pub(super) fn identity(&self) -> (&str, &str) {
        (&self.id, &self.kind)
    }
}

impl Plan {
    pub(super) fn capture(
        config: &AppConfigState,
        snapshot: &Snapshot,
        preference: Option<&'static str>,
    ) -> Option<Self> {
        Self::capture_with_weixin(
            config,
            snapshot,
            preference,
            maapetit_notification::weixin::automatic_recipient,
        )
    }

    fn capture_with_weixin(
        config: &AppConfigState,
        snapshot: &Snapshot,
        preference: Option<&'static str>,
        weixin: impl FnOnce() -> Option<String>,
    ) -> Option<Self> {
        let notification = notification(snapshot);
        if !allows(notification, preference) {
            return None;
        }
        let weixin = weixin();
        let channels: HashMap<_, _> = notification_channels(notification)
            .filter_map(|(id, raw)| {
                let target = channel(&id, raw, config.loaded_project_name())?;
                let revision = snapshot.notification_channel_revision(&id);
                Some((id, (revision, target.kind)))
            })
            .collect();
        if channels.is_empty() && weixin.is_none() {
            return None;
        }
        Some(Self {
            preference,
            enabled_at: snapshot.notification_switch_revision("enable"),
            event_at: preference.map(|key| snapshot.notification_switch_revision(key)),
            channels,
            weixin,
        })
    }

    pub(super) fn recipients(&self) -> Vec<Recipient> {
        self.channels
            .iter()
            .map(|(key, (_, kind))| Recipient {
                id: channel_id(key),
                kind: kind.clone(),
            })
            .chain(self.weixin.as_deref().map(|id| Recipient {
                id: receipt_weixin_id(id),
                kind: "clawbotLive".into(),
            }))
            .collect()
    }

    pub(super) fn resolve(
        self,
        config: &AppConfigState,
        snapshot: &Snapshot,
    ) -> Vec<NotificationConfig> {
        self.resolve_with_weixin(
            config,
            snapshot,
            maapetit_notification::weixin::automatic_recipient,
        )
    }

    fn resolve_with_weixin(
        self,
        config: &AppConfigState,
        snapshot: &Snapshot,
        weixin: impl FnOnce() -> Option<String>,
    ) -> Vec<NotificationConfig> {
        if !self.enabled(snapshot) {
            return Vec::new();
        }
        // Opening the credential store can block. Keep the key until the final
        // revision check so an edit (even an edit followed by undo) wins.
        let opened: Vec<_> = notification_channels(notification(snapshot))
            .filter(|(key, _)| self.unchanged(snapshot, key))
            .filter_map(|(key, raw)| {
                let target = channel(&key, raw, config.loaded_project_name())?;
                Some((key, target))
            })
            .collect();
        let binding = weixin().filter(|id| Some(id) == self.weixin.as_ref());
        let latest = config.snapshot();
        if !self.enabled(&latest) {
            return Vec::new();
        }
        opened
            .into_iter()
            .filter(|(key, _)| self.unchanged(&latest, key))
            .map(|(_, target)| target)
            .chain(binding.and_then(|id| {
                serde_json::from_value(serde_json::json!({
                    "type": "clawbotLive",
                    "id": id,
                }))
                .ok()
            }))
            .collect()
    }

    fn enabled(&self, snapshot: &Snapshot) -> bool {
        allows(notification(snapshot), self.preference)
            && self.enabled_at == snapshot.notification_switch_revision("enable")
            && self.event_at
                == self
                    .preference
                    .map(|key| snapshot.notification_switch_revision(key))
    }

    fn unchanged(&self, snapshot: &Snapshot, key: &str) -> bool {
        self.channels
            .get(key)
            .is_some_and(|(revision, _)| *revision == snapshot.notification_channel_revision(key))
    }
}

pub(super) fn notification(snapshot: &Snapshot) -> &Value {
    &snapshot.value["settings"]["externalNotification"]
}

pub(super) fn allows(notification: &Value, preference: Option<&str>) -> bool {
    let delivery = &notification["delivery"];
    notification_preference(delivery, "enable")
        && preference.is_none_or(|key| notification_preference(delivery, key))
}

fn channel(id: &str, raw: &Value, project: Option<&str>) -> Option<NotificationConfig> {
    if raw["enabled"] == false {
        return None;
    }
    let mut opened = maapetit_config::notification(project.unwrap_or_default(), raw).ok()?;
    if id.starts_with("legacy:") {
        opened["id"] = Value::String(channel_id(id));
    }
    let target: NotificationConfig = serde_json::from_value(opened).ok()?;
    target.valid_automatic_destination().then_some(target)
}

fn channel_id(key: &str) -> String {
    if let Some(id) = key.strip_prefix("id:") {
        id.to_owned()
    } else {
        format!(
            "__legacy_channel_idx_{}__",
            key.trim_start_matches("legacy:")
        )
    }
}

pub(super) fn receipt_weixin_id(handle: &str) -> String {
    handle.split(':').next().unwrap_or_default().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn weixin_only_accepts_each_event_and_rejects_later_consent_generations() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = AppConfigState::open(&root, &root);
        config
            .commit(
                0,
                json!({
                    "version":"1.0","instances":[],
                    "settings":{"externalNotification":{"delivery":{"enable":true}}},
                }),
            )
            .unwrap();
        let snapshot = config.snapshot();
        for preference in [
            None,
            Some("sendOnRadiantCatch"),
            Some("sendWhenComplete"),
            Some("sendWhenError"),
        ] {
            let collect = |before: &str, after: &str| {
                Plan::capture_with_weixin(&config, &snapshot, preference, || Some(before.into()))
                    .unwrap()
                    .resolve_with_weixin(&config, &snapshot, || Some(after.into()))
            };
            let accepted = collect("bound-b:0", "bound-b:0");
            assert_eq!(accepted.len(), 1);
            assert_eq!(accepted[0].kind, "clawbotLive");
            assert_eq!(receipt_weixin_id(&accepted[0].id), "bound-b");
            assert!(collect("bound-a:0", "bound-b:0").is_empty());
            assert!(collect("bound-a:0", "bound-a:2").is_empty());
        }
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn locked_header_and_disabled_channel_are_ineligible() {
        let mut raw = json!({"id":"a","type":"customWebhook","url":"enc:v1:JSwhXT11e2YjMSIsJCUqYEQjFwA8DBA=","body":"{}"});
        assert_eq!(
            channel("id:a", &raw, Some("MaaPetit"))
                .unwrap()
                .url
                .as_deref(),
            Some("https://example.invalid")
        );
        raw["headers"] = json!("enc:v1:!!");
        assert!(channel("id:a", &raw, Some("MaaPetit")).is_none());
        raw["headers"] = json!("X-Test: sample");
        raw["enabled"] = json!(false);
        assert!(channel("id:a", &raw, Some("MaaPetit")).is_none());
    }

    #[test]
    fn revocation_during_destination_lookup_wins_over_a_stale_snapshot() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = AppConfigState::open(&root, &root);
        let settings = |enabled| {
            json!({
                "version":"1.0", "instances":[],
                "settings":{"externalNotification":{
                    "delivery":{"enable":true},
                    "configs":[
                        {"id":"a","enabled":enabled,"type":"customWebhook","url":"http://127.0.0.1:1","body":"{}"},
                        {"id":"b","type":"customWebhook","url":"http://127.0.0.1:2","body":"{}"}
                    ]
                }}
            })
        };
        let rev = config.commit(0, settings(true)).unwrap();
        let snapshot = config.snapshot();
        let plan = Plan::capture_with_weixin(&config, &snapshot, None, || None).unwrap();
        let targets = plan.resolve_with_weixin(&config, &snapshot, || {
            let rev = config.commit(rev, settings(false)).unwrap();
            config.commit(rev, settings(true)).unwrap();
            None
        });
        assert_eq!(
            targets.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["b"]
        );
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn total_and_event_switch_changes_invalidate_only_related_plans() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = AppConfigState::open(&root, &root);
        let settings = |enable, catch| {
            json!({
                "version":"1.0", "instances":[],
                "settings":{"externalNotification":{
                    "delivery":{"enable":enable,"sendOnRadiantCatch":catch},
                    "configs":[{"id":"hook","type":"customWebhook","url":"http://127.0.0.1:1","body":"{}"}]
                }}
            })
        };
        let rev = config.commit(0, settings(true, true)).unwrap();
        let snapshot = config.snapshot();
        let catch = Plan::capture(&config, &snapshot, Some("sendOnRadiantCatch")).unwrap();
        let progress = Plan::capture(&config, &snapshot, None).unwrap();
        let rev = config.commit(rev, settings(true, false)).unwrap();
        let rev = config.commit(rev, settings(true, true)).unwrap();
        let snapshot = config.snapshot();
        assert!(catch.resolve(&config, &snapshot).is_empty());
        assert_eq!(progress.resolve(&config, &snapshot).len(), 1);
        let progress = Plan::capture(&config, &snapshot, None).unwrap();
        let rev = config.commit(rev, settings(false, true)).unwrap();
        assert!(Plan::capture(&config, &config.snapshot(), None).is_none());
        config.commit(rev, settings(true, true)).unwrap();
        assert!(progress.resolve(&config, &config.snapshot()).is_empty());
        drop(config);
        std::fs::remove_dir_all(root).unwrap();
    }
}
