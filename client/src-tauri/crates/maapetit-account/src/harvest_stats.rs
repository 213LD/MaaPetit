//! Local 06:00-game-day resident harvest statistics (赶海 / 捕虫) reader and management commands.
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use chrono::{Local, SecondsFormat};
use serde_json::{json, Value};


use super::account_state::{multi_account_stats_enabled_in, valid_account_key};
use super::fishing_stats::normalize_stale_running_sessions;
use maapetit_storage::{get_app_data_dir, read_json, write_atomic};

const VALID_KINDS: [&str; 2] = ["shore", "insect"];

fn stats_file_path(root: &Path, key: &str) -> Result<PathBuf, String> {
    if key == "default" {
        return Ok(root.join("config/harvest_stats/default.json"));
    }
    if valid_account_key(key) {
        return Ok(root
            .join("config/harvest_stats/CN")
            .join(format!("{}.json", &key[3..])));
    }
    Err("无效的收获统计账号标识。".into())
}

fn empty_kind_ledger() -> Value {
    json!({
        "totals": {
            "first_recorded_at": Value::Null,
            "active_days": 0,
            "total_sessions": 0,
            "completed_sessions": 0,
            "total_catches": 0,
            "total_gold_rarity_catches": 0,
            "total_purple_catches": 0,
            "total_radiant_catches": 0,
            "total_new_catches": 0,
            "total_unidentified_catches": 0,
            "total_duration_secs": 0,
            "best_catches_per_hour": 0.0,
            "species": {},
        },
        "days": {},
    })
}

fn empty_stats(key: &str) -> Value {
    json!({
        "schema_version": 1,
        "scope": "harvest_stats",
        "account_key": key,
        "updated_at": Value::Null,
        "kinds": {
            "shore": empty_kind_ledger(),
            "insect": empty_kind_ledger(),
        },
    })
}

fn normalize_doc(mut doc: Value, key: &str) -> Value {
    if doc["schema_version"] != 1 || !doc["kinds"].is_object() {
        return empty_stats(key);
    }
    doc["account_key"] = json!(key);
    if let Some(kinds) = doc["kinds"].as_object_mut() {
        for kind in VALID_KINDS {
            let needs_init = kinds
                .get(kind)
                .map(|v| !v.is_object() || !v["days"].is_object())
                .unwrap_or(true);
            if needs_init {
                kinds.insert(kind.to_string(), empty_kind_ledger());
            } else if let Some(kind_doc) = kinds.get_mut(kind) {
                normalize_stale_running_sessions(kind_doc);
            }
        }
    }
    doc
}

fn read_stats_file(path: &Path, key: &str) -> Result<Value, String> {
    let Some(doc) = read_json(path)? else {
        return Ok(empty_stats(key));
    };
    Ok(normalize_doc(doc, key))
}

fn collect_stats_keys(root: &Path) -> Vec<String> {
    let mut keys = BTreeSet::new();
    let cn_dir = root.join("config/harvest_stats/CN");
    if let Ok(entries) = std::fs::read_dir(cn_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|v| v.to_str()) != Some("json") {
                continue;
            }
            if let Some(uid) = path.file_stem().and_then(|v| v.to_str()) {
                let key = format!("CN:{uid}");
                if valid_account_key(&key) {
                    keys.insert(key);
                }
            }
        }
    }
    let mut list: Vec<String> = keys.into_iter().collect();
    if list.is_empty() || root.join("config/harvest_stats/default.json").is_file() {
        list.push("default".to_string());
    }
    list
}

fn resolve_key(root: &Path, account_key: Option<String>, multi_account_enabled: bool) -> String {
    let requested = account_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty() && (*k == "default" || valid_account_key(k)))
        .map(str::to_string);
    requested.unwrap_or_else(|| {
        if !multi_account_enabled {
            return "default".to_string();
        }
        let keys = collect_stats_keys(root);
        keys.into_iter()
            .next()
            .unwrap_or_else(|| "default".to_string())
    })
}

fn count_kind_days(doc: &Value, kind: &str) -> usize {
    doc["kinds"][kind]["days"]
        .as_object()
        .map(|d| d.len())
        .unwrap_or(0)
}

fn count_union_days(doc: &Value) -> usize {
    let mut days = BTreeSet::new();
    for kind in VALID_KINDS {
        if let Some(obj) = doc["kinds"][kind]["days"].as_object() {
            for k in obj.keys() {
                days.insert(k.as_str());
            }
        }
    }
    days.len()
}

pub fn build_harvest_stats_response_in(
    root: &Path,
    account_key: Option<String>,
) -> Result<Value, String> {
    let multi_account_enabled = multi_account_stats_enabled_in(root);
    let mut keys = collect_stats_keys(root);
    let selected_key = resolve_key(root, account_key, multi_account_enabled);
    if (!multi_account_enabled || selected_key == "default") && !keys.iter().any(|k| k == "default")
    {
        keys.push("default".to_string());
    }

    let mut accounts = Vec::new();
    for key in &keys {
        let path = stats_file_path(root, key)?;
        let doc = read_stats_file(&path, key)?;
        let label = key
            .strip_prefix("CN:")
            .map(|uid| format!("UID {uid}"))
            .unwrap_or_else(|| "默认记录".to_string());
        accounts.push(json!({
            "key": key,
            "uid": key.strip_prefix("CN:"),
            "label": label,
            "days_count": count_union_days(&doc),
            "shore_days_count": count_kind_days(&doc, "shore"),
            "insect_days_count": count_kind_days(&doc, "insect"),
            "updated_at": doc["updated_at"],
        }));
    }

    let selected_path = stats_file_path(root, &selected_key)?;
    let selected_stats = read_stats_file(&selected_path, &selected_key)?;

    Ok(json!({
        "selected_key": selected_key,
        "multi_account_enabled": multi_account_enabled,
        "accounts": accounts,
        "stats": selected_stats,
    }))
}

pub fn build_harvest_stats_response(account_key: Option<String>) -> Result<Value, String> {
    let root = get_app_data_dir()?;
    build_harvest_stats_response_in(&root, account_key)
}

pub fn clear_harvest_stats_file_in(
    root: &Path,
    account_key: Option<String>,
    kind: Option<String>,
) -> Result<Value, String> {
    let multi_account_enabled = multi_account_stats_enabled_in(root);
    let selected_key = resolve_key(root, account_key, multi_account_enabled);
    let normalized_kind = match kind.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        None => None,
        Some(k) if VALID_KINDS.contains(&k) => Some(k.to_string()),
        Some(_) => return Err("无效的收获统计分类。".into()),
    };

    let dir = root.join("config/harvest_stats");
    std::fs::create_dir_all(&dir).map_err(|_| "无法创建收获统计目录。")?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("store.lock"))
        .map_err(|_| "无法打开收获统计锁文件。")?;
    lock.lock().map_err(|_| "无法锁定收获统计文件。")?;

    let path = stats_file_path(root, &selected_key)?;
    let updated = match normalized_kind {
        Some(target_kind) => {
            let mut doc = read_stats_file(&path, &selected_key)?;
            if let Some(kinds) = doc["kinds"].as_object_mut() {
                kinds.insert(target_kind, empty_kind_ledger());
            }
            doc["updated_at"] = Value::String(Local::now().to_rfc3339_opts(SecondsFormat::Secs, false));
            doc
        }
        None => empty_stats(&selected_key),
    };
    let bytes = serde_json::to_vec_pretty(&updated).map_err(|_| "收获统计编码失败。")?;
    write_atomic(&path, bytes).map_err(|_| "无法重置收获统计文件。")?;
    build_harvest_stats_response_in(root, Some(selected_key))
}

pub fn clear_harvest_stats_file(
    account_key: Option<String>,
    kind: Option<String>,
) -> Result<Value, String> {
    let root = get_app_data_dir()?;
    clear_harvest_stats_file_in(&root, account_key, kind)
}

/// 获取本地常驻收获统计数据的核心实现（不依赖 Tauri）。
pub async fn get_harvest_stats(account_key: Option<String>) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || build_harvest_stats_response(account_key))
        .await
        .map_err(|error| error.to_string())?
}

/// 清空指定账号常驻收获统计并通过事件总线广播变更的核心实现（不依赖 Tauri）。
pub async fn clear_harvest_stats(
    on_change: impl FnOnce(),
    account_key: Option<String>,
    kind: Option<String>,
) -> Result<Value, String> {
    let result = tokio::task::spawn_blocking(move || clear_harvest_stats_file(account_key, kind))
        .await
        .map_err(|error| error.to_string())??;
    on_change();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "maapetit_harvest_stats_{}_{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn empty_response_defaults_cleanly() {
        let root = temp_root("empty");
        let res = build_harvest_stats_response_in(&root, None).unwrap();
        assert_eq!(res["selected_key"], "default");
        assert!(res["stats"]["kinds"]["shore"]["days"].is_object());
        assert!(res["stats"]["kinds"]["insect"]["days"].is_object());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn clear_single_kind_preserves_sibling_kind_and_refreshes_updated_at() {
        let root = temp_root("clear_single");
        let cn_path = root.join("config/harvest_stats/CN/100000001.json");
        std::fs::create_dir_all(cn_path.parent().unwrap()).unwrap();
        let old_ts = "2020-01-01T08:00:00+08:00";
        let sample = json!({
            "schema_version": 1,
            "scope": "harvest_stats",
            "account_key": "CN:100000001",
            "updated_at": old_ts,
            "kinds": {
                "shore": {
                    "totals": { "total_catches": 3, "species": { "草莓蟹": { "count": 3 } } },
                    "days": { "2026-12-13": { "summary": { "catches": 3 }, "species": { "草莓蟹": 3 }, "sessions": [] } }
                },
                "insect": {
                    "totals": { "total_catches": 2, "species": { "独角仙": { "count": 2 } } },
                    "days": { "2026-12-13": { "summary": { "catches": 2 }, "species": { "独角仙": 2 }, "sessions": [] } }
                }
            }
        });
        std::fs::write(&cn_path, serde_json::to_vec_pretty(&sample).unwrap()).unwrap();

        let after = clear_harvest_stats_file_in(
            &root,
            Some("CN:100000001".into()),
            Some("shore".into()),
        )
        .unwrap();
        assert_eq!(after["stats"]["kinds"]["shore"]["totals"]["total_catches"], 0);
        assert_eq!(after["stats"]["kinds"]["insect"]["totals"]["total_catches"], 2);
        let new_ts = after["stats"]["updated_at"].as_str().unwrap_or("");
        assert!(!new_ts.is_empty());
        assert_ne!(new_ts, old_ts);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn normalizes_stale_running_sessions_independently_per_kind() {
        let root = temp_root("stale_running");
        let cn_path = root.join("config/harvest_stats/CN/100000001.json");
        std::fs::create_dir_all(cn_path.parent().unwrap()).unwrap();
        let sample = json!({
            "schema_version": 1,
            "scope": "harvest_stats",
            "account_key": "CN:100000001",
            "updated_at": "2026-12-13T12:30:00+08:00",
            "kinds": {
                "shore": {
                    "totals": { "total_catches": 4, "species": {} },
                    "days": {
                        "2026-12-12": {
                            "sessions": [
                                {
                                    "session_id": "shore-old",
                                    "started_at": "2026-12-12T20:00:00+08:00",
                                    "updated_at": "2026-12-12T20:15:00+08:00",
                                    "ended_at": null,
                                    "status": "running"
                                }
                            ]
                        },
                        "2026-12-13": {
                            "sessions": [
                                {
                                    "session_id": "shore-new",
                                    "started_at": "2026-12-13T10:00:00+08:00",
                                    "ended_at": "2026-12-13T10:30:00+08:00",
                                    "status": "completed"
                                }
                            ]
                        }
                    }
                },
                "insect": {
                    "totals": { "total_catches": 2, "species": {} },
                    "days": {
                        "2026-12-13": {
                            "sessions": [
                                {
                                    "session_id": "insect-1",
                                    "started_at": "2026-12-13T09:00:00+08:00",
                                    "updated_at": "2026-12-13T09:20:00+08:00",
                                    "ended_at": null,
                                    "status": "running"
                                },
                                {
                                    "session_id": "insect-2",
                                    "started_at": "2026-12-13T12:00:00+08:00",
                                    "updated_at": "2026-12-13T12:10:00+08:00",
                                    "ended_at": null,
                                    "status": "running"
                                }
                            ]
                        }
                    }
                }
            }
        });
        std::fs::write(&cn_path, serde_json::to_vec_pretty(&sample).unwrap()).unwrap();

        let res = build_harvest_stats_response_in(&root, Some("CN:100000001".into())).unwrap();
        let shore_old = &res["stats"]["kinds"]["shore"]["days"]["2026-12-12"]["sessions"][0];
        let shore_new = &res["stats"]["kinds"]["shore"]["days"]["2026-12-13"]["sessions"][0];
        assert_eq!(shore_old["status"], "interrupted");
        assert_eq!(shore_old["ended_at"], "2026-12-12T20:15:00+08:00");
        assert_eq!(shore_new["status"], "completed");

        let insect_sessions = res["stats"]["kinds"]["insect"]["days"]["2026-12-13"]["sessions"]
            .as_array()
            .unwrap();
        assert_eq!(insect_sessions[0]["status"], "interrupted");
        assert_eq!(insect_sessions[0]["ended_at"], "2026-12-13T09:20:00+08:00");
        assert_eq!(insect_sessions[1]["status"], "running");
        assert!(insect_sessions[1]["ended_at"].is_null());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn single_account_mode_defaults_harvest_to_default_and_exposes_legacy_uid() {
        let root = temp_root("single_account_harvest");
        let cn_dir = root.join("config/harvest_stats/CN");
        std::fs::create_dir_all(&cn_dir).unwrap();
        std::fs::write(
            cn_dir.join("100000001.json"),
            r#"{"schema_version":1,"kinds":{"shore":{"days":{}},"insect":{"days":{}}}}"#,
        )
        .unwrap();
        std::fs::write(
            root.join("config/mxu-MaaPetit.json"),
            r#"{"settings":{"multiAccountStats":false}}"#,
        )
        .unwrap();

        let res = build_harvest_stats_response_in(&root, None).unwrap();
        assert_eq!(res["multi_account_enabled"], false);
        assert_eq!(res["selected_key"], "default");
        let keys: Vec<&str> = res["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["key"].as_str())
            .collect();
        assert!(keys.contains(&"default"));
        assert!(keys.contains(&"CN:100000001"));

        let _ = std::fs::remove_dir_all(&root);
    }
}
