//! Local 06:00-game-day fishing statistics reader and management commands.
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use chrono::{DateTime, NaiveDateTime};
use serde_json::{json, Value};

use crate::events::{CoreEvent, EventBus};

use super::account_state::{read_json, valid_account_key};
use super::utils::{get_app_data_dir, write_atomic};

fn stats_file_path(root: &Path, key: &str) -> Result<PathBuf, String> {
    if key == "default" {
        return Ok(root.join("config/fishing_stats/default.json"));
    }
    if valid_account_key(key) {
        return Ok(root
            .join("config/fishing_stats/CN")
            .join(format!("{}.json", &key[3..])));
    }
    Err("无效的钓鱼统计账号标识。".into())
}

fn empty_stats(key: &str) -> Value {
    json!({
        "schema_version": 1,
        "scope": "fishing_stats",
        "account_key": key,
        "updated_at": Value::Null,
        "totals": {
            "first_recorded_at": Value::Null,
            "active_days": 0,
            "total_sessions": 0,
            "completed_sessions": 0,
            "total_casts": 0,
            "total_catches": 0,
            "total_gold_catches": 0,
            "total_purple_catches": 0,
            "total_gold_rarity_catches": 0,
            "total_radiant_catches": 0,
            "total_new_catches": 0,
            "total_unidentified_catches": 0,
            "total_eats": 0,
            "total_escaped": 0,
            "total_timeouts": 0,
            "total_duration_secs": 0,
            "best_catches_per_hour": 0.0,
            "fish": {},
            "by_mode": {},
        },
        "days": {},
    })
}

fn parse_iso_millis(value: Option<&Value>) -> Option<i64> {
    let text = value?.as_str()?.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(text) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(naive) = NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f") {
        return Some(naive.and_utc().timestamp_millis());
    }
    None
}

fn session_order_key(day_key: &str, idx: usize, entry: &Value) -> (u8, i64, String, usize) {
    for field in ["started_at", "updated_at", "ended_at"] {
        if let Some(ms) = parse_iso_millis(entry.get(field)) {
            return (1, ms, day_key.to_string(), idx);
        }
    }
    (0, 0, day_key.to_string(), idx)
}

/// Normalize stale `running` sessions on read so at most the single
/// chronologically newest session in a ledger can remain `running`.
/// Any older `running` session already superseded by a newer record (e.g.
/// after a sudden crash or power outage) is surfaced as `interrupted` with
/// `ended_at` backfilled from `updated_at` / `started_at`.
pub(crate) fn normalize_stale_running_sessions(doc: &mut Value) {
    let Some(days) = doc.get_mut("days").and_then(Value::as_object_mut) else {
        return;
    };

    let mut newest: Option<((u8, i64, String, usize), String, usize)> = None;
    for (day_key, day_doc) in days.iter() {
        let Some(sessions) = day_doc.get("sessions").and_then(Value::as_array) else {
            continue;
        };
        for (idx, entry) in sessions.iter().enumerate() {
            if !entry.is_object() {
                continue;
            }
            let key = session_order_key(day_key, idx, entry);
            let is_newer = newest
                .as_ref()
                .map(|(best_key, _, _)| key > *best_key)
                .unwrap_or(true);
            if is_newer {
                newest = Some((key, day_key.clone(), idx));
            }
        }
    }

    let Some((_, newest_day, newest_idx)) = newest else {
        return;
    };

    for (day_key, day_doc) in days.iter_mut() {
        let Some(sessions) = day_doc.get_mut("sessions").and_then(Value::as_array_mut) else {
            continue;
        };
        for (idx, entry) in sessions.iter_mut().enumerate() {
            if day_key == &newest_day && idx == newest_idx {
                continue;
            }
            let Some(obj) = entry.as_object_mut() else {
                continue;
            };
            if obj.get("status").and_then(Value::as_str) != Some("running") {
                continue;
            }
            obj.insert(
                "status".to_string(),
                Value::String("interrupted".to_string()),
            );
            let has_ended = obj
                .get("ended_at")
                .and_then(Value::as_str)
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            if !has_ended {
                let fallback = ["updated_at", "started_at"].iter().find_map(|field| {
                    obj.get(*field)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                });
                if let Some(ts) = fallback {
                    obj.insert("ended_at".to_string(), Value::String(ts));
                }
            }
        }
    }
}

fn read_stats_file(path: &Path, key: &str) -> Result<Value, String> {
    let Some(mut doc) = read_json(path)? else {
        return Ok(empty_stats(key));
    };
    if doc["schema_version"] != 1 || !doc["days"].is_object() {
        return Ok(empty_stats(key));
    }
    normalize_stale_running_sessions(&mut doc);
    Ok(doc)
}

fn collect_stats_keys(root: &Path) -> Vec<String> {
    let mut keys = BTreeSet::new();
    let cn_dir = root.join("config/fishing_stats/CN");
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
    if list.is_empty() || root.join("config/fishing_stats/default.json").is_file() {
        list.push("default".to_string());
    }
    list
}

fn resolve_key(root: &Path, account_key: Option<String>) -> String {
    let requested = account_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty() && (*k == "default" || valid_account_key(k)))
        .map(str::to_string);
    requested.unwrap_or_else(|| {
        let keys = collect_stats_keys(root);
        keys.into_iter()
            .next()
            .unwrap_or_else(|| "default".to_string())
    })
}

pub fn build_fishing_stats_response(account_key: Option<String>) -> Result<Value, String> {
    let root = get_app_data_dir()?;
    let keys = collect_stats_keys(&root);
    let selected_key = resolve_key(&root, account_key);

    let mut accounts = Vec::new();
    for key in &keys {
        let path = stats_file_path(&root, key)?;
        let doc = read_stats_file(&path, key)?;
        let days_count = doc["days"].as_object().map(|d| d.len()).unwrap_or(0);
        let label = key
            .strip_prefix("CN:")
            .map(|uid| format!("UID {uid}"))
            .unwrap_or_else(|| "默认记录".to_string());
        accounts.push(json!({
            "key": key,
            "uid": key.strip_prefix("CN:"),
            "label": label,
            "days_count": days_count,
            "updated_at": doc["updated_at"],
        }));
    }

    let selected_path = stats_file_path(&root, &selected_key)?;
    let selected_stats = read_stats_file(&selected_path, &selected_key)?;

    Ok(json!({
        "selected_key": selected_key,
        "accounts": accounts,
        "stats": selected_stats,
    }))
}

pub fn clear_fishing_stats_file(account_key: Option<String>) -> Result<Value, String> {
    let root = get_app_data_dir()?;
    let selected_key = resolve_key(&root, account_key);
    let dir = root.join("config/fishing_stats");
    std::fs::create_dir_all(&dir).map_err(|_| "无法创建钓鱼统计目录。")?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("store.lock"))
        .map_err(|_| "无法打开钓鱼统计锁文件。")?;
    lock.lock().map_err(|_| "无法锁定钓鱼统计文件。")?;

    let path = stats_file_path(&root, &selected_key)?;
    let blank = empty_stats(&selected_key);
    let bytes = serde_json::to_vec_pretty(&blank).map_err(|_| "钓鱼统计编码失败。")?;
    write_atomic(&path, bytes).map_err(|_| "无法重置钓鱼统计文件。")?;
    build_fishing_stats_response(Some(selected_key))
}

/// 获取本地钓鱼统计数据的核心实现（不依赖 Tauri）。
pub async fn get_fishing_stats_impl(account_key: Option<String>) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || build_fishing_stats_response(account_key))
        .await
        .map_err(|error| error.to_string())?
}

/// 清空指定账号钓鱼统计并通过事件总线广播变更的核心实现（不依赖 Tauri）。
pub async fn clear_fishing_stats_impl(
    events: &EventBus,
    account_key: Option<String>,
) -> Result<Value, String> {
    let result = tokio::task::spawn_blocking(move || clear_fishing_stats_file(account_key))
        .await
        .map_err(|error| error.to_string())??;
    events.emit(CoreEvent::FishingStatsChanged);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_older_same_day_running_session_interrupted() {
        let mut doc = json!({
            "schema_version": 1,
            "days": {
                "2026-04-17": {
                    "sessions": [
                        {
                            "session_id": "s1",
                            "started_at": "2026-04-17T10:00:00+08:00",
                            "updated_at": "2026-04-17T10:25:00+08:00",
                            "ended_at": null,
                            "status": "running"
                        },
                        {
                            "session_id": "s2",
                            "started_at": "2026-04-17T11:00:00+08:00",
                            "updated_at": "2026-04-17T11:05:00+08:00",
                            "ended_at": null,
                            "status": "running"
                        }
                    ]
                }
            }
        });

        normalize_stale_running_sessions(&mut doc);

        let sessions = doc["days"]["2026-04-17"]["sessions"].as_array().unwrap();
        assert_eq!(sessions[0]["status"], "interrupted");
        assert_eq!(sessions[0]["ended_at"], "2026-04-17T10:25:00+08:00");
        assert_eq!(sessions[1]["status"], "running");
        assert!(sessions[1]["ended_at"].is_null());
    }

    #[test]
    fn marks_cross_day_stale_running_session_interrupted_when_newer_completed_exists() {
        let mut doc = json!({
            "schema_version": 1,
            "days": {
                "2026-04-16": {
                    "sessions": [
                        {
                            "session_id": "old-crash",
                            "started_at": "2026-04-16T22:00:00+08:00",
                            "ended_at": null,
                            "status": "running"
                        }
                    ]
                },
                "2026-04-17": {
                    "sessions": [
                        {
                            "session_id": "new-done",
                            "started_at": "2026-04-17T08:00:00+08:00",
                            "ended_at": "2026-04-17T08:40:00+08:00",
                            "status": "completed"
                        }
                    ]
                }
            }
        });

        normalize_stale_running_sessions(&mut doc);

        let old = &doc["days"]["2026-04-16"]["sessions"][0];
        let newer = &doc["days"]["2026-04-17"]["sessions"][0];
        assert_eq!(old["status"], "interrupted");
        assert_eq!(old["ended_at"], "2026-04-16T22:00:00+08:00");
        assert_eq!(newer["status"], "completed");
    }

    #[test]
    fn keeps_single_newest_running_session_intact() {
        let mut doc = json!({
            "schema_version": 1,
            "days": {
                "2026-04-17": {
                    "sessions": [
                        {
                            "session_id": "done-1",
                            "started_at": "2026-04-17T08:00:00+08:00",
                            "ended_at": "2026-04-17T08:30:00+08:00",
                            "status": "completed"
                        },
                        {
                            "session_id": "live-1",
                            "started_at": "2026-04-17T09:00:00+08:00",
                            "updated_at": "2026-04-17T09:10:00+08:00",
                            "ended_at": null,
                            "status": "running"
                        }
                    ]
                }
            }
        });

        normalize_stale_running_sessions(&mut doc);

        let sessions = doc["days"]["2026-04-17"]["sessions"].as_array().unwrap();
        assert_eq!(sessions[0]["status"], "completed");
        assert_eq!(sessions[1]["status"], "running");
        assert!(sessions[1]["ended_at"].is_null());
    }
}
