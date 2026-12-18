//! Explicit browser projection. Fields added to the disk format remain local.
use super::{
    config_secrets::{inspect_locked, Change::Replace, LockedSecretScope::ExternalNotification},
    CommitReceipt,
};
use crate::{
    AppConfigState, CommitError,
    CommitError::{Conflict, Invalid},
};
use chrono::NaiveTime;
use serde::de::IgnoredAny;
use serde_json::{
    json, Map, Value,
    Value::{Array, Null, Object},
};
use std::{collections::HashSet, io::Result as IoResult};

/// Copy only fields owned by this view.
fn select(source: &Value, fields: &[&str]) -> Value {
    Object(
        fields
            .iter()
            .filter_map(|&key| Some((key.to_owned(), source.get(key)?.clone())))
            .collect(),
    )
}
const DISPLAY: &[&str] = &[
    "language",
    "theme",
    "accentColor",
    "backgroundOpacity",
    "showOptionPreview",
];
const SETTINGS: &[&str] = &[
    "screenshotFrameRate",
    "setupVersion",
    "onboardingCompleted",
    "welcomeShownHash",
    "confirmBeforeDelete",
    "autoStartInstanceId",
    "autoRunOnLaunch",
    "autoStartRemovedInstanceName",
    "releaseWindowWhenIdle",
    "tcpCompatMode",
    "hotkeys",
    "hdrCaptureMode",
    "hdrBrightness",
    "maxLogsPerInstance",
    "preActionConnectDelaySec",
    "preflightAcks",
    "autoClearLogsOnLaunch",
    "logRetentionDays",
    "logRetentionConfigured",
];
const INSTANCE: &[&str] = &[
    "id",
    "name",
    "controllerName",
    "resourceName",
    "controllerId",
    "resourceId",
    "schedulePolicies",
];
const TASK: &[&str] = &[
    "id",
    "taskName",
    "enabled",
    "enabledByController",
    "expanded",
    "collapsedOptions",
    "customName",
];

/// A missing type denotes a select in ProjectInterface v2.
fn option_view(def: &Value, value: &Value) -> Option<Value> {
    let kind = def["type"].as_str().unwrap_or("select");
    if value["type"] != kind {
        return None;
    }
    let view = match kind {
        "select" => select(value, &["type", "caseName"]),
        "checkbox" => select(value, &["type", "caseNames"]),
        "switch" => select(value, &["type", "value"]),
        "input" | "hotkey" => {
            let mut input = select(value, &["type"]);
            let mut fields = Map::new();
            for field in def["inputs"]
                .as_array()
                .into_iter()
                .flatten()
                .chain(def["hotkeys"].as_array().into_iter().flatten())
            {
                if field["password"] == true
                    || matches!(
                        field["input_type"].as_str(),
                        Some("file" | "directory" | "folder")
                    )
                {
                    continue;
                }
                if let Some(name) = field["name"].as_str() {
                    if let Some(text) = value["values"][name].as_str() {
                        fields.insert(name.to_owned(), json!(text));
                    }
                }
            }
            input["values"] = Object(fields);
            input
        }
        _ => return None,
    };
    Some(view)
}

fn options(values: &Value, project: Option<&Value>) -> Value {
    Object(
        values
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(key, value)| {
                let def = project?["option"].get(key)?;
                Some((key.clone(), option_view(def, value)?))
            })
            .collect(),
    )
}

fn task_view(task: &Value, project: Option<&Value>) -> Value {
    let mut visible = select(task, TASK);
    visible["optionValues"] = options(&task["optionValues"], project);
    visible
}

/// Business configuration, never an unrestricted disk image.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigChange {
    /// A client may echo GET metadata. Only the host can determine lock state.
    #[serde(rename = "lockedSecrets")]
    _locks: Option<IgnoredAny>,
    /// Opaque correlation ID. Never used for authorization.
    pub change: Option<String>,
    revision: u64,
    config: Value,
}

/// Only update fields visible to this client. Missing optional fields mean reset.
fn replace(target: &mut Value, source: &Value, keys: &[&str]) {
    if !target.is_object() {
        *target = json!({});
    }
    for &key in keys {
        if let Some(value) = source.get(key) {
            target[key] = value.clone();
        } else if let Some(object) = target.as_object_mut() {
            object.remove(key);
        }
    }
}

const ROOT: &[&str] = &[
    "presetInitialized",
    "nikkiPresetVersion",
    "interfaceTaskSnapshot",
    "newTaskNames",
];
const DEVICE: &[&str] = &["windowName", "adbDeviceName"];
const UPDATE: &[&str] = &["channel", "autoUpdate", "autoCheckIntervalMinutes"];
const STATUS: &[&str] = &[
    "cdkConfigured",
    "cdkLast4",
    "githubPatConfigured",
    "githubPatLast4",
    "credentialStorage",
    "credentialVersion",
];

/// Parse stable IDs before looking up host-only state. Never merge by list position.
fn unique(items: &Value) -> Result<&[Value], CommitError> {
    let values = items.as_array().ok_or(Invalid("缺少列表"))?;
    let mut ids = HashSet::new();
    for value in values {
        let id = value["id"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 256)
            .ok_or(Invalid("无效 ID"))?;
        if !ids.insert(id) {
            return Err(Invalid("重复 ID"));
        }
    }
    Ok(values)
}

/// Recover private fields only for the same logical object.
fn previous(list: &Value, value: &Value) -> Value {
    list.as_array()
        .into_iter()
        .flatten()
        .find(|v| v["id"] == value["id"])
        .cloned()
        .unwrap_or_else(|| json!({}))
}

/// Reject out-of-range weekdays and invalid clock times before publication.
fn schedules(value: &Value) -> Result<(), CommitError> {
    if value.is_null() {
        return Ok(());
    }
    for policy in unique(value)? {
        if !policy["name"].is_string()
            || !policy["enabled"].is_boolean()
            || !policy["weekdays"]
                .as_array()
                .is_some_and(|v| v.iter().all(|n| n.as_u64().is_some_and(|d| d < 7)))
            || !policy["times"].as_array().is_some_and(|v| {
                v.iter().all(|t| {
                    t.as_str().is_some_and(|s| {
                        s.len() == 5 && NaiveTime::parse_from_str(s, "%H:%M").is_ok()
                    })
                })
            })
        {
            return Err(Invalid("无效定时策略"));
        }
    }
    Ok(())
}

/// Preserve password, encrypted and path fields omitted from a client snapshot.
fn merge_options(
    target: &mut Value,
    options: &Value,
    project: Option<&Value>,
) -> Result<(), CommitError> {
    if !target.is_object() {
        *target = json!({});
    }
    for (key, value) in options.as_object().into_iter().flatten() {
        let Some(def) = project.and_then(|pi| pi["option"].get(key)) else {
            continue;
        };
        let value = option_view(def, value).ok_or(Invalid("选项类型与项目声明不符"))?;
        if let Some(fields) = value["values"].as_object() {
            if !target[key].is_object() {
                target[key] = json!({});
            }
            target[key]["type"] = value["type"].clone();
            if !target[key]["values"].is_object() {
                target[key]["values"] = json!({});
            }
            for (name, text) in fields {
                target[key]["values"][name] = text.clone();
            }
        } else {
            target[key] = value;
        }
    }
    Ok(())
}

/// Normalize Bot command authorization keys before projecting or saving,
/// preserving legacy `qqCommands` booleans and stripping non-boolean values.
fn delivery_view(delivery: &Value) -> Value {
    let mut view = select(delivery, DELIVERY);
    if view.get("botCommands").and_then(Value::as_bool).is_none() {
        // A malformed/null new key falls back to the legacy boolean instead of
        // leaving a non-boolean value in the browser projection.
        if let Some(object) = view.as_object_mut() {
            object.remove("botCommands");
        }
        if let Some(legacy) = delivery.get("qqCommands").and_then(Value::as_bool) {
            view["botCommands"] = Value::Bool(legacy);
        }
    }
    if view.get("botControl").and_then(Value::as_bool).is_none() {
        if let Some(object) = view.as_object_mut() {
            object.remove("botControl");
        }
    }
    view
}

/// Channels are replaced as units. Never attach stored headers or body to a new endpoint.
fn notifications(previous_settings: &Value, incoming: &Value) -> Result<Value, CommitError> {
    let mut channels = Vec::new();
    for item in unique(&incoming["configs"])? {
        let old = previous(&previous_settings["configs"], item);
        let (fields, secret) = match item["type"].as_str() {
            Some("customWebhook") => (&["url", "headers", "body"][..], "url"),
            Some("qqBot") => (
                &["appId", "appSecret", "userOpenid", "format"][..],
                "appSecret",
            ),
            _ => return Err(Invalid("未知通知渠道")),
        };
        let mut channel = select(item, &["id", "type"]);
        if !item[secret].as_str().is_some_and(|v| !v.is_empty()) && old["type"] == item["type"] {
            channel = old;
            // Redacted fields round-trip as empty strings. Only explicit replacements edit them.
            for &key in fields {
                if item[key].as_str().is_some_and(|s| !s.is_empty()) {
                    channel[key] = item[key].clone();
                }
            }
        } else {
            replace(&mut channel, item, fields);
        }
        if let Some(enabled) = item.get("enabled") {
            if !enabled.is_boolean() {
                return Err(Invalid("无效的通知渠道开关"));
            }
            channel["enabled"] = enabled.clone();
        }
        channels.push(channel);
    }
    let incoming_delivery = &incoming["delivery"];
    for key in ["botCommands", "qqCommands", "botControl"] {
        if let Some(value) = incoming_delivery.get(key) {
            if !value.is_boolean() {
                return Err(Invalid("无效的 Bot 指令开关"));
            }
        }
    }
    let mut delivery = delivery_view(incoming_delivery);
    // Older Web clients may not send Bot authorization keys at all. Preserve
    // stored values and default to disabled (explicit opt-in) when absent.
    let previous = delivery_view(&previous_settings["delivery"]);
    let commands_provided = incoming_delivery.get("botCommands").is_some()
        || incoming_delivery.get("qqCommands").is_some();
    if !commands_provided {
        delivery["botCommands"] = previous
            .get("botCommands")
            .cloned()
            .unwrap_or(Value::Bool(false));
    }
    if incoming_delivery.get("botControl").is_none() {
        delivery["botControl"] = previous
            .get("botControl")
            .cloned()
            .unwrap_or(Value::Bool(false));
    }
    Ok(json!({"delivery": delivery,"configs":channels}))
}

/// No free-form payloads, URLs, identifiers or secrets in the browser snapshot.
const DELIVERY: &[&str] = &[
    "enable",
    "sendWhenComplete",
    "sendWhenError",
    "sendWhenStopped",
    "sendOnRadiantCatch",
    "detailLevel",
    "includeFishingStats",
    "botCommands",
    "botControl",
];

impl AppConfigState {
    /// Project a versioned browser view, excluding credentials even after failed migration.
    pub fn web_config(&self) -> Value {
        let snapshot = self.snapshot();
        let mut status = inspect_locked(
            self.loaded_project_name().unwrap_or_default(),
            &snapshot.value,
        );
        status
            .locked_secrets
            .retain(|entry| !matches!(entry.scope, ExternalNotification { .. }));
        json!({"revision":snapshot.revision,"config":self.project_config(&snapshot.value),"lockedSecrets":status.locked_secrets})
    }

    /// Backups and live data share the same projection, including nested password filtering.
    pub fn export_config(&self, backup: Option<&str>) -> IoResult<Value> {
        let mut view = match backup {
            Some(id) => self.project_config(&self.read_backup(id)?),
            None => self.project_config(&self.snapshot().value),
        };
        if let Some(settings) = view["settings"].as_object_mut() {
            settings.remove("backgroundImage");
            settings.remove("externalNotification");
            settings.remove("mirrorChyan");
        }
        for instance in view["instances"].as_array_mut().into_iter().flatten() {
            if let Some(fields) = instance.as_object_mut() {
                fields.remove("preActions");
            }
        }
        Ok(view)
    }

    /// Shared positive selection of transferable settings and project tasks.
    fn project_config(&self, data: &Value) -> Value {
        let mut view = select(data, ROOT);
        view["version"] = data["version"].clone();
        view["settings"] = select(&data["settings"], SETTINGS);
        if let Some(server) = data["settings"].get("gameServer").and_then(Value::as_str) {
            view["settings"]["gameServer"] = json!(server);
        }
        replace(&mut view["settings"], &data["settings"], DISPLAY);
        let notify = &data["settings"]["externalNotification"];
        if let Some(channels) = notify["configs"].as_array() {
            let visible: Vec<_> = channels
                .iter()
                .map(|v| select(v, &["id", "type", "enabled", "format"]))
                .collect();
            view["settings"]["externalNotification"] =
                json!({"delivery":delivery_view(&notify["delivery"]),"configs":visible});
        }
        let mirror = &data["settings"]["mirrorChyan"];
        if mirror.is_object() {
            let mut public = select(mirror, UPDATE);
            replace(&mut public, mirror, STATUS);
            view["settings"]["mirrorChyan"] = public;
        }
        if data["settings"]["backgroundImage"].is_string() {
            view["settings"]["backgroundImage"] = json!("managed");
        }
        view["globalOptionValues"] = options(&data["globalOptionValues"], self.interface());
        view["instances"] = Array(
            data["instances"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|instance| {
                    let mut visible = select(instance, INSTANCE);
                    if instance["savedDevice"].is_object() {
                        visible["savedDevice"] = select(&instance["savedDevice"], DEVICE);
                    }
                    if let Some(actions) = instance["preActions"].as_array() {
                        visible["preActions"] = Array(
                            actions
                                .iter()
                                .filter(|a| a["id"].is_string())
                                .map(|action| {
                                    let mut public = select(
                                        action,
                                        &[
                                            "id",
                                            "enabled",
                                            "customName",
                                            "waitForExit",
                                            "skipIfRunning",
                                        ],
                                    );
                                    public["program"] = json!(format!(
                                        "registered:{}",
                                        action["id"].as_str().unwrap_or_default()
                                    ));
                                    public["args"] = json!("");
                                    public["useCmd"] = json!(false);
                                    public
                                })
                                .collect(),
                        );
                    }
                    visible["tasks"] = Array(
                        instance["tasks"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .map(|task| task_view(task, self.interface()))
                            .collect(),
                    );
                    visible
                })
                .collect(),
        );
        view
    }

    /// Merge a complete ordered instance selection against exactly its base revision.
    pub fn apply_web(&self, change: ConfigChange) -> Result<CommitReceipt, CommitError> {
        let snapshot = self.snapshot();
        if change.revision != snapshot.revision {
            return Err(Conflict {
                actual: snapshot.revision,
            });
        }
        let incoming = &change.config;
        if !incoming["settings"].is_object() {
            return Err(Invalid("缺少设置"));
        }
        let mut config = (*snapshot.value).clone();
        replace(&mut config, incoming, ROOT);
        replace(&mut config["settings"], &incoming["settings"], SETTINGS);
        // Older clients omit the clock setting. Keep the host's selection in that case.
        if let Some(server) = incoming["settings"].get("gameServer") {
            match server.as_str() {
                Some("cn" | "asia" | "us" | "eu" | "cht") => {
                    config["settings"]["gameServer"] = server.clone();
                }
                _ => return Err(Invalid("未知游戏区服")),
            }
        }
        let notify = &incoming["settings"]["externalNotification"];
        if notify.is_object() {
            config["settings"]["externalNotification"] =
                notifications(&config["settings"]["externalNotification"], notify)?;
        }
        let mirror = &incoming["settings"]["mirrorChyan"];
        if mirror.is_object() {
            replace(&mut config["settings"]["mirrorChyan"], mirror, UPDATE);
        }
        merge_options(
            &mut config["globalOptionValues"],
            &incoming["globalOptionValues"],
            self.interface(),
        )?;
        let mut instances = Vec::new();
        for selection in unique(&incoming["instances"])? {
            let mut instance = previous(&config["instances"], selection);
            if !selection["name"].is_string() && instance["id"].is_null() {
                return Err(Invalid("缺少实例名称"));
            }
            schedules(&selection["schedulePolicies"])?;
            for (key, scope) in [
                ("controllerName", "controller"),
                ("resourceName", "resource"),
            ] {
                if let Some(name) = selection[key].as_str().filter(|s| !s.is_empty()) {
                    if instance[key] != name
                        && !self
                            .interface()
                            .and_then(|p| p[scope].as_array())
                            .is_some_and(|defs| defs.iter().any(|d| d["name"] == name))
                    {
                        return Err(Invalid("未知控制器或资源"));
                    }
                }
            }
            replace(&mut instance, selection, INSTANCE);
            if selection["savedDevice"].is_object() {
                replace(
                    &mut instance["savedDevice"],
                    &selection["savedDevice"],
                    DEVICE,
                );
            } else if instance["savedDevice"].is_object() {
                replace(&mut instance["savedDevice"], &Null, DEVICE);
            }
            if selection["preActions"].is_array() {
                let mut actions = Vec::new();
                for chosen in unique(&selection["preActions"])? {
                    let mut registered = previous(&instance["preActions"], chosen);
                    if registered["id"].is_null() {
                        let source = chosen["program"]
                            .as_str()
                            .and_then(|value| value.strip_prefix("registered:"))
                            .ok_or(Invalid("前置程序未在宿主登记"))?;
                        let mut matching = snapshot.value["instances"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .flat_map(|i| i["preActions"].as_array().into_iter().flatten())
                            .filter(|a| a["id"] == source);
                        registered = matching.next().ok_or(Invalid("未知前置程序"))?.clone();
                        if matching.next().is_some() {
                            return Err(Invalid("前置程序标识冲突"));
                        }
                        registered["id"] = chosen["id"].clone();
                    }
                    replace(
                        &mut registered,
                        chosen,
                        &["enabled", "customName", "waitForExit", "skipIfRunning"],
                    );
                    actions.push(registered);
                }
                instance["preActions"] = Array(actions);
            }
            let mut tasks = Vec::new();
            for task in unique(&selection["tasks"])? {
                let mut saved = previous(&instance["tasks"], task);
                if !task["enabled"].is_boolean() {
                    return Err(Invalid("任务启用状态无效"));
                }
                if saved["id"].is_null() || saved["taskName"] != task["taskName"] {
                    let name = task["taskName"].as_str().ok_or(Invalid("缺少任务名称"))?;
                    let (scope, entry) = name
                        .strip_prefix("__MXU_PRETASK__")
                        .map_or(("task", name), |n| ("pretask", n));
                    let declared = self
                        .interface()
                        .and_then(|p| p[scope].as_array())
                        .is_some_and(|defs| defs.iter().any(|def| def["name"] == entry));
                    if !declared || !task["taskName"].is_string() {
                        return Err(Invalid("未知项目任务"));
                    }
                    saved = json!({});
                }
                replace(&mut saved, task, TASK);
                merge_options(
                    &mut saved["optionValues"],
                    &task["optionValues"],
                    self.interface(),
                )?;
                tasks.push(saved);
            }
            instance["tasks"] = Array(tasks);
            instances.push(instance);
        }
        config["instances"] = Array(instances);
        let mut receipt = self.write_revision(change.revision, Replace(config))?;
        receipt
            .status
            .locked_secrets
            .retain(|e| !matches!(e.scope, ExternalNotification { .. }));
        receipt.status.store_error = None;
        Ok(receipt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Local;
    use serde_json::{from_value, Result as JsonResult};
    use std::{
        env::temp_dir,
        fs::{create_dir_all, remove_dir_all, write},
        process::id as process_id,
    };
    #[test]
    fn exclude_secret_and_local_input_fields() {
        let project = json!({"option":{"form":{"type":"input","inputs":[{"name":"password","password":true},{"name":"path","input_type":"file"},{"name":"label"}]}}});
        let task = json!({"optionValues":{"form":{"type":"input","values":{"password":"secret","path":"secret","label":"visible"},"encryptedValues":{"password":"secret"}}}});
        let view = task_view(&task, Some(&project));
        assert!(!view.to_string().contains("secret"));
        assert_eq!(view["optionValues"]["form"]["values"]["label"], "visible");
    }

    #[test]
    fn delivery_projection_keeps_bot_command_switch() {
        let delivery = select(
            &json!({"enable":true,"botCommands":false,"qqCommands":true,"secret":"hidden"}),
            DELIVERY,
        );
        assert_eq!(delivery["botCommands"], false);
        assert!(delivery.get("qqCommands").is_none());
        assert!(delivery.get("secret").is_none());
    }

    #[test]
    fn legacy_qq_commands_opt_out_survives_web_round_trip() {
        let dir = temp_dir().join(format!(
            "maapetit-bot-legacy-{}-{}",
            process_id(),
            Local::now().timestamp_micros()
        ));
        let store = AppConfigState::open(&dir, &dir);
        store
            .save_config(
                0,
                json!({
                    "version":"1.0",
                    "instances":[],
                    "settings":{"externalNotification":{
                        "delivery":{"enable":true,"qqCommands":false},
                        "configs":[]
                    }}
                }),
            )
            .unwrap();
        let config = store.web_config()["config"].take();
        let delivery = &config["settings"]["externalNotification"]["delivery"];
        assert_eq!(delivery["botCommands"], false);
        assert!(delivery.get("qqCommands").is_none());
        store
            .apply_web(ConfigChange {
                _locks: None,
                revision: 1,
                config,
                change: None,
            })
            .unwrap();
        let saved = &store.snapshot().value["settings"]["externalNotification"]["delivery"];
        assert_eq!(saved["botCommands"], false);
        remove_dir_all(dir).unwrap();
    }

    #[test]
    fn web_save_preserves_omitted_bot_command_authorization() {
        let dir = temp_dir().join(format!(
            "maapetit-bot-omit-{}-{}",
            process_id(),
            Local::now().timestamp_micros()
        ));
        let store = AppConfigState::open(&dir, &dir);
        store
            .save_config(
                0,
                json!({
                    "version":"1.0",
                    "instances":[],
                    "settings":{"externalNotification":{
                        "delivery":{"enable":true,"botCommands":false},
                        "configs":[]
                    }}
                }),
            )
            .unwrap();
        let mut config = store.web_config()["config"].take();
        config["settings"]["externalNotification"]["delivery"]
            .as_object_mut()
            .unwrap()
            .remove("botCommands");
        store
            .apply_web(ConfigChange {
                _locks: None,
                revision: 1,
                config,
                change: None,
            })
            .unwrap();
        assert_eq!(
            store.snapshot().value["settings"]["externalNotification"]["delivery"]["botCommands"],
            false
        );
        remove_dir_all(dir).unwrap();
    }

    #[test]
    fn web_delivery_rejects_non_boolean_bot_command_switches() {
        let saved = json!({"configs":[],"delivery":{}});
        for delivery in [
            json!({"botCommands":null}),
            json!({"qqCommands":null}),
            json!({"botControl":null}),
            json!({"botCommands":"false"}),
            json!({"qqCommands":0}),
            json!({"botControl":"true"}),
        ] {
            let incoming = json!({"configs":[],"delivery":delivery});
            assert!(matches!(
                notifications(&saved, &incoming),
                Err(Invalid(_))
            ));
        }
    }

    #[test]
    fn web_delivery_defaults_omitted_bot_switches_to_false_and_preserves_opt_in() {
        let empty = json!({"configs":[],"delivery":{}});
        let saved_empty = notifications(&empty, &json!({"configs":[],"delivery":{}})).unwrap();
        assert_eq!(saved_empty["delivery"]["botCommands"], false);
        assert_eq!(saved_empty["delivery"]["botControl"], false);

        let opted_in = json!({"configs":[],"delivery":{"botCommands":true,"botControl":true}});
        let preserved = notifications(&opted_in, &json!({"configs":[],"delivery":{}})).unwrap();
        assert_eq!(preserved["delivery"]["botCommands"], true);
        assert_eq!(preserved["delivery"]["botControl"], true);
    }

    #[test]
    fn projection_falls_back_from_null_new_switch_to_legacy() {
        let delivery = delivery_view(&json!({"botCommands":null,"qqCommands":false,"botControl":null}));
        assert_eq!(delivery["botCommands"], false);
        assert!(delivery.get("qqCommands").is_none());
        assert!(delivery.get("botControl").is_none());
    }

    #[test]
    fn web_round_trip_keeps_bot_command_switch_off() {
        let dir = temp_dir().join(format!(
            "maapetit-bot-switch-{}-{}",
            process_id(),
            Local::now().timestamp_micros()
        ));
        let store = AppConfigState::open(&dir, &dir);
        store
            .save_config(
                0,
                json!({
                    "version":"1.0",
                    "instances":[],
                    "settings":{"externalNotification":{
                        "delivery":{"enable":true,"botCommands":false},
                        "configs":[]
                    }}
                }),
            )
            .unwrap();
        let config = store.web_config()["config"].take();
        assert_eq!(
            config["settings"]["externalNotification"]["delivery"]["botCommands"],
            false
        );
        store
            .apply_web(ConfigChange {
                _locks: None,
                revision: 1,
                config,
                change: None,
            })
            .unwrap();
        assert_eq!(
            store.snapshot().value["settings"]["externalNotification"]["delivery"]["botCommands"],
            false
        );
        remove_dir_all(dir).unwrap();
    }

    #[test]
    fn edits_follow_declared_types_and_keep_hidden_inputs() {
        let pi = json!({"option":{"form":{"type":"input","inputs":[
            {"name":"path","input_type":"folder"},{"name":"label"}
        ]},"mode":{}}});
        let mut saved = json!({"form":{"type":"input","values":{"path":"local","label":"old"},
            "encryptedValues":{"pwd":"sealed"}},"mode":{"type":"select","caseName":"default"}});
        let mut edit = options(&saved, Some(&pi));
        assert_eq!(edit["mode"], saved["mode"]);
        assert_eq!(edit["form"]["values"], json!({"label":"old"}));
        edit["form"]["values"] = json!({"label":"new","path":"other"});
        merge_options(&mut saved, &edit, Some(&pi)).unwrap();
        assert_eq!(
            saved["form"]["values"],
            json!({"label":"new","path":"local"})
        );
        assert_eq!(saved["form"]["encryptedValues"]["pwd"], "sealed");
        edit["form"] = json!({"type":"switch","value":true});
        assert!(matches!(
            merge_options(&mut saved, &edit, Some(&pi)),
            Err(Invalid(_))
        ));
        assert_eq!(saved["form"]["encryptedValues"]["pwd"], "sealed");
    }

    #[test]
    fn internal_fields_never_round_trip() {
        let dir = temp_dir().join(format!(
            "maapetit-view-{}-{}",
            process_id(),
            Local::now().timestamp_micros()
        ));
        let store = AppConfigState::open(&dir, &dir);
        store.save_config(0,json!({"version":"1","settings":{"mirrorChyan":{"cdk":"secret"},"proxy":{"url":"secret"},"backgroundImage":"secret"},"instances":[{"id":"a","preActions":["secret"],"tasks":[{"id":"b","enabled":false}]}]})).unwrap();
        assert!(!store.web_config().to_string().contains("secret"));
        let invalid: JsonResult<ConfigChange> =
            from_value(json!({"revision":1,"instances":[],"settings":{}}));
        assert!(invalid.is_err());
        store.apply_web(from_value(json!({"revision":1,"config":{"settings":{},"instances":[{"id":"a","tasks":[{"id":"b","enabled":true}]}]}})).unwrap()).unwrap();
        let saved = store.snapshot().value;
        assert_eq!(saved["settings"]["proxy"]["url"], "secret");
        assert_eq!(saved["instances"][0]["tasks"][0]["enabled"], true);
        remove_dir_all(dir).unwrap();
    }

    #[test]
    fn first_use_can_create_edit_and_reorder_without_importing_host_actions() {
        let dir = temp_dir().join(format!("maapetit-new-{}", process_id()));
        create_dir_all(&dir).unwrap();
        write(dir.join("interface.json"),r#"{"name":"demo","task":[{"name":"test","entry":"Probe"}],"option":{"mode":{"type":"switch"}}}"#).unwrap();
        let store = AppConfigState::open(&dir, &dir);
        let config = json!({"settings":{"autoRunOnLaunch":true,"autoStartInstanceId":"main","devMode":true},"instances":[{"id":"main","name":"A","preActions":[{"program":"ignored"}],"schedulePolicies":[{"id":"s","enabled":true,"name":"morning","times":["08:30"],"weekdays":[2]}],"tasks":[{"id":"t","taskName":"test","enabled":true,"optionValues":{"mode":{"type":"switch","value":true}}}]},{"id":"b","name":"B","tasks":[]}]});
        let change = |revision, config| ConfigChange {
            _locks: None,
            revision,
            config,
            change: None,
        };
        assert!(matches!(
            store.apply_web(change(0, config.clone())),
            Err(Invalid(_))
        ));
        let mut config = config;
        config["settings"]["gameServer"] = json!("us");
        config["instances"][0]
            .as_object_mut()
            .unwrap()
            .remove("preActions");
        store.apply_web(change(0, config.clone())).unwrap();
        assert!(matches!(
            store.apply_web(change(0, config)),
            Err(Conflict { .. })
        ));
        let mut read = store.web_config()["config"].take();
        assert_eq!(read["settings"]["gameServer"], "us");
        assert_eq!(
            read["instances"][0]["tasks"][0]["optionValues"]["mode"]["value"],
            true
        );
        assert_eq!(
            read["instances"][0]["schedulePolicies"][0]["times"][0],
            "08:30"
        );
        assert!(store.snapshot().value["instances"][0]["preActions"].is_null());
        assert!(store.snapshot().value["settings"]["devMode"].is_null());
        read["settings"].as_object_mut().unwrap().remove("gameServer");
        read["instances"].as_array_mut().unwrap().reverse();
        store.apply_web(change(1, read)).unwrap();
        assert_eq!(store.snapshot().value["settings"]["gameServer"], "us");
        assert_eq!(store.snapshot().value["instances"][0]["id"], "b");
        remove_dir_all(dir).unwrap();
    }

    #[test]
    fn copying_registration_never_uses_the_submitted_command_line() {
        let dir = temp_dir().join(format!("maapetit-actions-{}", process_id()));
        let store = AppConfigState::open(&dir, &dir);
        let data = json!({"version":"1.0","instances":[{"id":"a","name":"first","tasks":[],"preActions":[{"id":"known","program":"local.exe","args":"private"}]}],"settings":{}});
        store.save_config(0, data).unwrap();
        let mut config = store.web_config()["config"].take();
        config["instances"][0]["preActions"] = json!([]);
        config["instances"].as_array_mut().unwrap().push(json!({"id":"b","name":"second","tasks":[],"preActions":[{"id":"copy","program":"registered:known","args":"untrusted","useCmd":true}]}));
        store
            .apply_web(ConfigChange {
                _locks: None,
                config,
                change: None,
                revision: 1,
            })
            .unwrap();
        let snapshot = store.snapshot();
        assert_eq!(snapshot.value["instances"][0]["preActions"], json!([]));
        let copied = &snapshot.value["instances"][1]["preActions"][0];
        assert!(copied["args"].as_str().unwrap().starts_with("enc:v2:"));
        assert_eq!(
            store.desktop_config().unwrap()["config"]["instances"][1]["preActions"][0]["args"],
            "private"
        );
        assert_eq!(copied["program"], "local.exe");
        assert!(copied["useCmd"].is_null());
        assert!(!store.web_config().to_string().contains("private"));
        remove_dir_all(dir).unwrap();
    }

    #[test]
    fn disabled_channels_round_trip_and_can_be_edited_without_reentering_secrets() {
        let root = temp_dir().join(format!("maapetit-channels-{}", process_id()));
        let store = AppConfigState::open(&root, &root);
        let saved = json!({"configs":[{"id":"a","type":"customWebhook","enabled":false,
            "url":"original","headers":"private","body":"old"}]});
        let view = store.project_config(&json!({"settings":{"externalNotification":saved}}));
        let mut edit = view["settings"]["externalNotification"].clone();
        assert_eq!(
            edit["configs"][0],
            json!({"id":"a","type":"customWebhook","enabled":false})
        );
        edit["configs"][0]["enabled"] = json!(true);
        edit["configs"][0]["body"] = json!("new");
        edit["configs"][0]["headers"] = json!("");
        let result = notifications(&saved, &edit).unwrap();
        assert_eq!(
            result["configs"][0],
            json!({"id":"a","type":"customWebhook","enabled":true,
            "url":"original","headers":"private","body":"new"})
        );
    }

    #[test]
    fn hidden_headers_survive_reload_but_never_move_to_a_new_destination() {
        let saved = json!({"configs":[{"id":"a","type":"customWebhook","url":"original","headers":"private"}]});
        let mut browser = json!({"configs":[{"id":"a","type":"customWebhook","url":""}]});
        assert_eq!(
            notifications(&saved, &browser).unwrap()["configs"][0]["headers"],
            "private"
        );
        browser["configs"][0]["url"] = json!("replacement");
        assert!(notifications(&saved, &browser).unwrap()["configs"][0]["headers"].is_null());
    }

    #[test]
    fn backup_catalog_never_returns_an_unrelated_file_or_private_fields() {
        let dir = temp_dir().join(format!("maapetit-backup-{}", process_id()));
        let store = AppConfigState::open(&dir, &dir);
        store.save_config(0,json!({"version":"1.0","instances":[],"settings":{"proxy":{"url":"private"},"externalNotification":{"configs":[{"url":"private"}]}}})).unwrap();
        let id = store.backup().unwrap();
        assert!(store.backup_names().contains(&id));
        assert!(!store
            .export_config(Some(&id))
            .unwrap()
            .to_string()
            .contains("private"));
        assert!(store.export_config(Some("../config/mxu.json")).is_err());
        remove_dir_all(dir).unwrap();
    }
}
