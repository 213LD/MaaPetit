//! Advisory checks shared by interactive and unattended runs.
use crate::options::items;
use serde_json::Value;
use std::collections::BTreeMap;

/// A manual run can continue after confirmation. Unattended runs have no confirmer.
#[derive(Debug, serde::Serialize, PartialEq)]
#[serde(tag = "id", rename_all = "kebab-case")]
pub enum Reminder {
    /// Multiple movement actions resolve to the same nonempty binding.
    DuplicateKeys { duplicates: String },
    /// Only local callers supply launch tasks.
    LauncherMissing { path: String },
}

/// Browser callers pass no launcher tasks so they can never probe local paths.
pub fn reminders(options: &Value, movement: &Value, tasks: &[Value]) -> Vec<Reminder> {
    let mut issues = Vec::new();
    let definition = &options["GameKeysMove"];
    if definition["type"] == "input" {
        let mut owners = BTreeMap::<String, Vec<&str>>::new();
        for input in items(&definition["inputs"]) {
            let Some(name) = input["name"].as_str() else {
                continue;
            };
            let saved = (movement["type"] == "input")
                .then(|| movement["values"][name].as_str())
                .flatten();
            let key = saved
                .or_else(|| input["default"].as_str())
                .unwrap_or_default()
                .trim()
                .to_uppercase();
            if !key.is_empty() {
                owners
                    .entry(key)
                    .or_default()
                    .push(input["label"].as_str().unwrap_or(name));
            }
        }
        let duplicates = owners
            .into_iter()
            .filter(|(_, labels)| labels.len() > 1)
            .map(|(key, labels)| format!("{key}（{}）", labels.join("、")))
            .collect::<Vec<_>>()
            .join("; ");
        if !duplicates.is_empty() {
            issues.push(Reminder::DuplicateKeys { duplicates });
        }
    }
    for task in tasks {
        if task["enabled"] != true || task["taskName"] != "__MXU_PRETASK__start_game" {
            continue;
        }
        let option = &task["optionValues"]["StartGameProgram"];
        if option["type"] != "input" {
            continue;
        }
        if let Some(path) = option["values"]["path"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !maapetit_core::local_file_exists(path.to_owned()).unwrap_or(false) {
                issues.push(Reminder::LauncherMissing {
                    path: path.to_owned(),
                });
            }
        }
    }
    issues
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn overrides_collide_with_defaults_but_unbound_keys_do_not() {
        let project = json!({"option":{"GameKeysMove":{"type":"input","inputs":[{"name":"left","default":"A"},{"name":"right","default":"D"},{"name":"up"},{"name":"down"}]}}});
        assert!(reminders(&project["option"], &Value::Null, &[]).is_empty());
        let saved = json!({"type":"input","values":{"left":" d "}});
        assert_eq!(
            reminders(&project["option"], &saved, &[]),
            [Reminder::DuplicateKeys {
                duplicates: "D（left、right）".into()
            }]
        );
        let task = json!({"taskName":"__MXU_PRETASK__start_game","enabled":true,"optionValues":{"StartGameProgram":{"type":"input","values":{"path":"missing-preflight-launcher.exe"}}}});
        assert!(matches!(
            reminders(&project["option"], &Value::Null, &[task]).as_slice(),
            [Reminder::LauncherMissing { .. }]
        ));
    }
}
