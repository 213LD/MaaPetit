//! Local 06:00-game-day fishing statistics reader and management commands.
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use chrono::{DateTime, Local, NaiveDateTime, TimeZone};
use serde_json::{json, Value};

use super::account_state::valid_account_key;
use maapetit_storage::read_json;
use maapetit_storage::{get_app_data_dir, write_atomic};

const POLLUTED_NEW_CATCHES_MIGRATION_ID: &str = "cleanup_v026_beta1_new_catches";
// v0.2.6-beta.1 was tagged at 2026-12-10T15:46:00Z and fixed in v0.2.6-beta.2 at
// 2026-12-11T15:35:50Z (commit 58e7745). Keep a ~24h buffer after beta.2 for
// delayed upgraders while bounding rule 2 so post-window sessions are never hit.
const POLLUTED_NEW_CATCHES_WINDOW_START_EPOCH: i64 = 1_796_914_800; // 2026-12-10T15:00:00Z
const POLLUTED_NEW_CATCHES_WINDOW_END_EPOCH: i64 = 1_797_091_200; // 2026-12-12T16:00:00Z
const POLLUTED_NEW_CATCHES_HIGH_COUNT_THRESHOLD: u64 = 10;

pub(crate) fn stats_file_path(root: &Path, key: &str) -> Result<PathBuf, String> {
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

// Desktop and daemon hold the exclusive configuration lease for their data
// directory. A run missing from this host's registry no longer owns a live
// session, including after a host crash and restart.
static ACTIVE_RUNS: LazyLock<Mutex<BTreeSet<String>>> =
    LazyLock::new(|| Mutex::new(BTreeSet::new()));

pub struct FishingRun(String);

/// Keep sessions for this host run live until its native group settles.
pub fn track_fishing_run(run: &str) -> FishingRun {
    ACTIVE_RUNS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .insert(run.to_owned());
    FishingRun(run.to_owned())
}

impl Drop for FishingRun {
    fn drop(&mut self) {
        ACTIVE_RUNS
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .remove(&self.0);
    }
}

pub(crate) fn fishing_run_active(run: &str) -> bool {
    ACTIVE_RUNS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .contains(run)
}

fn session_run(entry: &Value) -> Option<&str> {
    entry["meta"]["maa_run_id"]
        .as_str()
        .filter(|id| !id.is_empty())
}

fn empty_stats(key: &str) -> Value {
    json!({
        "schema_version": 1,
        "scope": "fishing_stats",
        "account_key": key,
        "updated_at": Value::Null,
        "migrations": [POLLUTED_NEW_CATCHES_MIGRATION_ID],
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

/// Prefer the start timestamp, falling back to later lifecycle events.
fn session_timestamp(entry: &Value) -> Option<i64> {
    ["started_at", "updated_at", "ended_at"]
        .into_iter()
        .find_map(|field| parse_iso_millis(entry.get(field)))
}

/// Normalize owned sessions using the host lifecycle, and retain the newest
/// session for compatibility with unowned legacy and resident ledger entries.
pub(crate) fn normalize_stale_running_sessions(doc: &mut Value) {
    let Some(days) = doc.get_mut("days").and_then(Value::as_object_mut) else {
        return;
    };

    // Break timestamp ties by day and position. Only copy the winning key.
    let newest = days
        .iter()
        .filter_map(|(day, doc)| Some((day, doc.get("sessions")?.as_array()?)))
        .flat_map(|(day, sessions)| {
            sessions
                .iter()
                .enumerate()
                .filter(|(_, entry)| entry.is_object())
                .map(move |(idx, entry)| (session_timestamp(entry), day, idx))
        })
        .max();
    let newest = newest.map(|(_, day, idx)| (day.clone(), idx));
    let active = ACTIVE_RUNS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .clone();

    for (day_key, day_doc) in days.iter_mut() {
        let Some(sessions) = day_doc.get_mut("sessions").and_then(Value::as_array_mut) else {
            continue;
        };
        for (idx, entry) in sessions.iter_mut().enumerate() {
            let live = match session_run(entry) {
                Some(run) => active.contains(run),
                None => newest
                    .as_ref()
                    .is_some_and(|(day, pos)| day == day_key && *pos == idx),
            };
            if live {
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

fn has_migration_marker(doc: &Value, migration_id: &str) -> bool {
    doc.get("migrations")
        .and_then(Value::as_array)
        .map(|items| items.iter().any(|v| v.as_str() == Some(migration_id)))
        .unwrap_or(false)
}

fn add_migration_marker(doc: &mut Value, migration_id: &str) {
    let Some(obj) = doc.as_object_mut() else {
        return;
    };
    let mut list: Vec<String> = obj
        .get("migrations")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if !list.iter().any(|m| m == migration_id) {
        list.push(migration_id.to_string());
    }
    obj.insert("migrations".to_string(), json!(list));
}

fn parse_iso_epoch(raw: &str) -> Option<i64> {
    let text = raw.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(text) {
        return Some(dt.timestamp());
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(text, fmt) {
            if let Some(local_dt) = Local.from_local_datetime(&naive).earliest() {
                return Some(local_dt.timestamp());
            }
        }
    }
    None
}

fn session_timestamp_epoch(entry: &Value) -> Option<i64> {
    for field in ["updated_at", "ended_at", "started_at"] {
        if let Some(raw) = entry.get(field).and_then(Value::as_str) {
            if let Some(epoch) = parse_iso_epoch(raw) {
                return Some(epoch);
            }
        }
    }
    None
}

fn is_polluted_new_catches_session(entry: &Value) -> bool {
    let catches = entry.get("catches").and_then(Value::as_u64).unwrap_or(0);
    let new_catches = entry
        .get("new_catches")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if catches == 0 || new_catches != catches {
        return false;
    }

    let mut sanitized: BTreeMap<String, u64> = BTreeMap::new();
    if let Some(fish_obj) = entry.get("fish").and_then(Value::as_object) {
        for (raw_name, raw_qty) in fish_obj {
            let name = raw_name.trim();
            if name.is_empty() || name.chars().count() > 24 {
                continue;
            }
            let qty = raw_qty.as_u64().unwrap_or(0);
            if qty > 0 {
                *sanitized.entry(name.to_string()).or_insert(0) += qty;
            }
        }
    }

    let named_total: u64 = sanitized.values().copied().sum();
    let unidentified = catches.saturating_sub(named_total);
    if !sanitized.is_empty() {
        let max_possible_new = (sanitized.len() as u64).saturating_add(unidentified);
        if new_catches > max_possible_new {
            return true;
        }
    }

    if unidentified > 0 && catches >= POLLUTED_NEW_CATCHES_HIGH_COUNT_THRESHOLD {
        if let Some(epoch) = session_timestamp_epoch(entry) {
            if (POLLUTED_NEW_CATCHES_WINDOW_START_EPOCH..=POLLUTED_NEW_CATCHES_WINDOW_END_EPOCH)
                .contains(&epoch)
            {
                return true;
            }
        }
    }

    false
}

fn has_polluted_new_catches_sessions(doc: &Value) -> bool {
    if doc["schema_version"] != 1 || has_migration_marker(doc, POLLUTED_NEW_CATCHES_MIGRATION_ID) {
        return false;
    }
    let Some(days) = doc.get("days").and_then(Value::as_object) else {
        return false;
    };
    days.values().any(|day_doc| {
        day_doc
            .get("sessions")
            .and_then(Value::as_array)
            .map(|sessions| sessions.iter().any(is_polluted_new_catches_session))
            .unwrap_or(false)
    })
}

fn clean_polluted_new_catches_in_doc(doc: &mut Value) -> usize {
    if doc["schema_version"] != 1 || has_migration_marker(doc, POLLUTED_NEW_CATCHES_MIGRATION_ID) {
        return 0;
    }

    let mut cleaned = 0usize;
    let mut total_new_all = 0u64;
    let mut total_new_by_mode: BTreeMap<String, u64> = BTreeMap::new();

    if let Some(days) = doc.get_mut("days").and_then(Value::as_object_mut) {
        for day_doc in days.values_mut() {
            let mut day_dirty = false;
            let mut day_new = 0u64;
            let mut day_new_by_mode: BTreeMap<String, u64> = BTreeMap::new();

            if let Some(sessions) = day_doc.get_mut("sessions").and_then(Value::as_array_mut) {
                for entry in sessions.iter_mut() {
                    if is_polluted_new_catches_session(entry) {
                        if let Some(entry_obj) = entry.as_object_mut() {
                            entry_obj.insert("new_catches".to_string(), json!(0));
                            cleaned += 1;
                            day_dirty = true;
                        }
                    }
                    let new_c = entry
                        .get("new_catches")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let mode = entry
                        .get("mode")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("spot")
                        .to_string();
                    day_new = day_new.saturating_add(new_c);
                    *day_new_by_mode.entry(mode.clone()).or_insert(0) += new_c;
                    total_new_all = total_new_all.saturating_add(new_c);
                    *total_new_by_mode.entry(mode).or_insert(0) += new_c;
                }
            }

            if day_dirty {
                if let Some(summary) = day_doc.get_mut("summary").and_then(Value::as_object_mut) {
                    summary.insert("new_catches".to_string(), json!(day_new));
                    if let Some(by_mode) = summary.get_mut("by_mode").and_then(Value::as_object_mut)
                    {
                        for (mode, bucket) in by_mode.iter_mut() {
                            if let Some(bucket_obj) = bucket.as_object_mut() {
                                let mode_new = day_new_by_mode.get(mode).copied().unwrap_or(0);
                                bucket_obj.insert("new_catches".to_string(), json!(mode_new));
                            }
                        }
                    }
                }
            }
        }
    }

    if cleaned > 0 {
        if let Some(totals) = doc.get_mut("totals").and_then(Value::as_object_mut) {
            totals.insert("total_new_catches".to_string(), json!(total_new_all));
            if let Some(by_mode) = totals.get_mut("by_mode").and_then(Value::as_object_mut) {
                for (mode, bucket) in by_mode.iter_mut() {
                    if let Some(bucket_obj) = bucket.as_object_mut() {
                        let mode_new = total_new_by_mode.get(mode).copied().unwrap_or(0);
                        bucket_obj.insert("new_catches".to_string(), json!(mode_new));
                    }
                }
            }
        }
        add_migration_marker(doc, POLLUTED_NEW_CATCHES_MIGRATION_ID);
    }

    cleaned
}

fn next_backup_archive_path(path: &Path, suffix: &str) -> PathBuf {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("default");
    let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
    let candidate = parent.join(format!("{stem}.{suffix}-{stamp}.json"));
    if !candidate.exists() {
        return candidate;
    }
    for idx in 1..1000 {
        let alt = parent.join(format!("{stem}.{suffix}-{stamp}-{idx}.json"));
        if !alt.exists() {
            return alt;
        }
    }
    parent.join(format!("{stem}.{suffix}-{stamp}-extra.json"))
}

fn is_retryable_replace_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

fn write_atomic_with_retry(path: &Path, bytes: &[u8]) -> Result<(), std::io::Error> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let tmp_name = match path.file_name().and_then(|n| n.to_str()) {
        Some(name) => format!("{name}.{}.tmp", std::process::id()),
        None => format!("write.{}.tmp", std::process::id()),
    };
    let tmp_path = path.with_file_name(tmp_name);
    let write_res = (|| -> Result<(), std::io::Error> {
        let mut file = std::fs::File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        for attempt in 0..5u32 {
            match std::fs::rename(&tmp_path, path) {
                Ok(()) => return Ok(()),
                Err(err) if is_retryable_replace_error(&err) && attempt < 4 => {
                    std::thread::sleep(Duration::from_millis(50 * (1u64 << attempt)));
                }
                Err(err) => return Err(err),
            }
        }
        unreachable!()
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
}

fn parse_json_bytes_strip_bom(raw_bytes: &[u8]) -> Result<Value, String> {
    let raw_str = std::str::from_utf8(raw_bytes).map_err(|e| e.to_string())?;
    serde_json::from_str::<Value>(raw_str.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())
}

fn read_stats_file_with_cleanup_using<F>(
    root: &Path,
    path: &Path,
    key: &str,
    mut write_fn: F,
) -> Result<Value, String>
where
    F: FnMut(&Path, &[u8]) -> Result<(), std::io::Error>,
{
    let doc = read_stats_file(path, key)?;
    if !path.is_file() || !has_polluted_new_catches_sessions(&doc) {
        return Ok(doc);
    }

    let dir = root.join("config/fishing_stats");
    if let Err(err) = std::fs::create_dir_all(&dir) {
        log::warn!(
            "[fishing_stats] failed to ensure stats dir {}: {err}",
            dir.display()
        );
        return Ok(doc);
    }
    let lock = match std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("store.lock"))
    {
        Ok(lock) => lock,
        Err(err) => {
            log::warn!("[fishing_stats] failed to open store.lock for cleanup: {err}");
            return Ok(doc);
        }
    };
    if let Err(err) = lock.lock() {
        log::warn!("[fishing_stats] failed to acquire store.lock for cleanup: {err}");
        return Ok(doc);
    }

    let raw_bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) => {
            log::warn!(
                "[fishing_stats] failed to re-read ledger {} under lock: {err}",
                path.display()
            );
            return Ok(doc);
        }
    };
    let locked_doc = match parse_json_bytes_strip_bom(&raw_bytes) {
        Ok(parsed) => parsed,
        Err(err) => {
            log::warn!(
                "[fishing_stats] failed to parse ledger {} under lock: {err}",
                path.display()
            );
            return Ok(doc);
        }
    };
    if locked_doc["schema_version"] != 1 || !locked_doc["days"].is_object() {
        return Ok(empty_stats(key));
    }

    let mut result_doc = locked_doc;
    let mut cleaned_doc = result_doc.clone();
    if clean_polluted_new_catches_in_doc(&mut cleaned_doc) > 0 {
        let backup_path = next_backup_archive_path(path, "new-catches-backup");
        if let Err(err) = write_fn(&backup_path, &raw_bytes) {
            log::warn!(
                "[fishing_stats] failed to write pre-cleanup backup {}: {err}",
                backup_path.display()
            );
            normalize_stale_running_sessions(&mut result_doc);
            return Ok(result_doc);
        }
        let updated_bytes = match serde_json::to_vec_pretty(&cleaned_doc) {
            Ok(bytes) => bytes,
            Err(err) => {
                log::warn!(
                    "[fishing_stats] failed to serialize cleaned ledger {}: {err}",
                    path.display()
                );
                let _ = std::fs::remove_file(&backup_path);
                normalize_stale_running_sessions(&mut result_doc);
                return Ok(result_doc);
            }
        };
        if let Err(err) = write_fn(path, &updated_bytes) {
            log::warn!(
                "[fishing_stats] failed to persist cleaned ledger {}: {err}",
                path.display()
            );
            let _ = std::fs::remove_file(&backup_path);
            normalize_stale_running_sessions(&mut result_doc);
            return Ok(result_doc);
        }
        normalize_stale_running_sessions(&mut cleaned_doc);
        return Ok(cleaned_doc);
    }

    normalize_stale_running_sessions(&mut result_doc);
    Ok(result_doc)
}

fn read_stats_file_with_cleanup(root: &Path, path: &Path, key: &str) -> Result<Value, String> {
    read_stats_file_with_cleanup_using(root, path, key, write_atomic_with_retry)
}

pub(crate) fn collect_stats_keys(root: &Path) -> Vec<String> {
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

pub(crate) fn build_fishing_stats_response_in_root(
    root: &Path,
    account_key: Option<String>,
) -> Result<Value, String> {
    let multi_account_enabled = super::account_state::multi_account_stats_enabled_in(root);
    let mut keys = collect_stats_keys(root);
    let selected_key = resolve_key(root, account_key, multi_account_enabled);
    if (!multi_account_enabled || selected_key == "default") && !keys.iter().any(|k| k == "default")
    {
        keys.push("default".to_string());
    }

    let mut accounts = Vec::new();
    let mut selected_stats: Option<Value> = None;
    for key in &keys {
        let path = stats_file_path(root, key)?;
        let doc = read_stats_file_with_cleanup(root, &path, key)?;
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
        if key == &selected_key {
            selected_stats = Some(doc);
        }
    }

    let selected_stats = match selected_stats {
        Some(doc) => doc,
        None => {
            let selected_path = stats_file_path(root, &selected_key)?;
            read_stats_file_with_cleanup(root, &selected_path, &selected_key)?
        }
    };

    Ok(json!({
        "selected_key": selected_key,
        "multi_account_enabled": multi_account_enabled,
        "accounts": accounts,
        "stats": selected_stats,
    }))
}

pub fn build_fishing_stats_response(account_key: Option<String>) -> Result<Value, String> {
    let root = get_app_data_dir()?;
    build_fishing_stats_response_in_root(&root, account_key)
}

/// Read one explicitly selected ledger without enumerating other accounts or
/// running cleanup/migration writes. Used by the Bot query path.
fn build_fishing_stats_readonly_in_root(root: &Path, account_key: &str) -> Result<Value, String> {
    let key = account_key.trim();
    if key.is_empty() || !(key == "default" || valid_account_key(key)) {
        return Err("无效的钓鱼统计账号标识。".into());
    }
    let multi_account_enabled = super::account_state::multi_account_stats_enabled_in(root);
    let path = stats_file_path(root, key)?;
    let doc = read_stats_file(&path, key)?;
    let days_count = doc["days"].as_object().map(|d| d.len()).unwrap_or(0);
    let label = key
        .strip_prefix("CN:")
        .map(|uid| format!("UID {uid}"))
        .unwrap_or_else(|| "默认记录".to_string());
    // A removed UID has no file and is no longer the active game account; omit
    // it so the caller can report a changed scope. The active account may lag
    // behind its first ledger write and still legitimately return empty stats.
    let active_key = read_json(&root.join("config/accounts/index.json"))
        .ok()
        .flatten()
        .and_then(|index| {
            index["active_game_account"]
                .as_str()
                .map(str::to_string)
        });
    let visible = key == "default" || path.is_file() || active_key.as_deref() == Some(key);
    let accounts = if visible {
        vec![json!({
            "key": key,
            "uid": key.strip_prefix("CN:"),
            "label": label,
            "days_count": days_count,
            "updated_at": doc["updated_at"],
        })]
    } else {
        Vec::new()
    };
    Ok(json!({
        "selected_key": key,
        "multi_account_enabled": multi_account_enabled,
        "accounts": accounts,
        "stats": doc,
    }))
}

pub fn build_fishing_stats_readonly(account_key: &str) -> Result<Value, String> {
    let root = get_app_data_dir()?;
    build_fishing_stats_readonly_in_root(&root, account_key)
}

pub async fn get_fishing_stats_readonly(account_key: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || build_fishing_stats_readonly(&account_key))
        .await
        .map_err(|error| error.to_string())?
}

pub fn clear_fishing_stats_file(account_key: Option<String>) -> Result<Value, String> {
    let root = get_app_data_dir()?;
    let multi_account_enabled = super::account_state::multi_account_stats_enabled_in(&root);
    let selected_key = resolve_key(&root, account_key, multi_account_enabled);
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
pub async fn get_fishing_stats(account_key: Option<String>) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || build_fishing_stats_response(account_key))
        .await
        .map_err(|error| error.to_string())?
}

/// 清空指定账号钓鱼统计并通过事件总线广播变更的核心实现（不依赖 Tauri）。
pub async fn clear_fishing_stats(
    on_change: impl FnOnce(),
    account_key: Option<String>,
) -> Result<Value, String> {
    let result = tokio::task::spawn_blocking(move || clear_fishing_stats_file(account_key))
        .await
        .map_err(|error| error.to_string())??;
    on_change();
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn newer_host_session_supersedes_unowned_assist() {
        let mut doc = json!({"days":{"day":{"sessions":[
            {"mode":"assist", "status":"running", "started_at":"2026-12-16T09:00:00+08:00"},
            {"mode":"coastal", "status":"completed", "started_at":"2026-12-16T10:00:00+08:00",
             "meta":{"maa_run_id":"newer-host-run"}},
        ]}}});
        normalize_stale_running_sessions(&mut doc);
        let rows = &doc["days"]["day"]["sessions"];
        assert_eq!(rows[0]["status"], "interrupted");
        assert_eq!(rows[0]["ended_at"], rows[0]["started_at"]);
        assert_eq!(rows[1]["status"], "completed");
    }

    #[test]
    fn session_state_follows_its_own_run_lifetime() {
        let first = track_fishing_run("concurrent-a");
        let second = track_fishing_run("concurrent-b");
        let row = |run| {
            json!({
                "meta": {"maa_run_id": run, "maa_task_id": 7},
                "status": "running", "updated_at": "2026-04-17T10:25:00+08:00",
            })
        };
        let mut doc = json!({"days":{"day":{"sessions":[
            row("concurrent-a"), row("concurrent-b"), row("previous-host-run"),
        ]}}});
        normalize_stale_running_sessions(&mut doc);
        let rows = &doc["days"]["day"]["sessions"];
        assert_eq!(rows[0]["status"], "running");
        assert_eq!(rows[1]["status"], "running");
        assert_eq!(rows[2]["status"], "interrupted");
        assert_eq!(rows[2]["ended_at"], "2026-04-17T10:25:00+08:00");

        drop(first);
        normalize_stale_running_sessions(&mut doc);
        let rows = &doc["days"]["day"]["sessions"];
        assert_eq!(rows[0]["status"], "interrupted");
        assert_eq!(rows[1]["status"], "running");
        drop(second);
    }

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

    fn make_temp_root(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "maapetit_fishing_stats_{tag}_{}_{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn count_backups(dir: &Path, prefix: &str) -> usize {
        std::fs::read_dir(dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .map(|name| name.starts_with(prefix) && name.ends_with(".json"))
                    .unwrap_or(false)
            })
            .count()
    }

    #[test]
    fn build_response_cleans_polluted_new_catches_once_with_backup() {
        let root = make_temp_root("cleanup");
        let cn_dir = root.join("config/fishing_stats/CN");
        std::fs::create_dir_all(&cn_dir).unwrap();
        let ledger_path = cn_dir.join("100000001.json");

        let seeded = json!({
            "schema_version": 1,
            "scope": "fishing_stats",
            "account_key": "CN:100000001",
            "updated_at": "2026-12-11T09:00:00+08:00",
            "totals": {
                "total_catches": 420,
                "total_new_catches": 420,
                "by_mode": {
                    "coastal": { "catches": 418, "new_catches": 418 },
                    "spot": { "catches": 2, "new_catches": 2 }
                }
            },
            "days": {
                "2026-12-11": {
                    "summary": {
                        "catches": 420,
                        "new_catches": 420,
                        "by_mode": {
                            "coastal": { "catches": 418, "new_catches": 418 },
                            "spot": { "catches": 2, "new_catches": 2 }
                        }
                    },
                    "fish": { "沙丁鱼": 200, "红衫鱼": 193, "东星斑": 1 },
                    "sessions": [
                        {
                            "session_id": "coastal-polluted-math",
                            "mode": "coastal",
                            "started_at": "2026-12-11T01:00:00+08:00",
                            "updated_at": "2026-12-11T02:00:00+08:00",
                            "catches": 392,
                            "new_catches": 392,
                            "fish": { "沙丁鱼": 200, "红衫鱼": 192 }
                        },
                        {
                            "session_id": "coastal-polluted-window",
                            "mode": "coastal",
                            "started_at": "2026-12-11T03:00:00+08:00",
                            "updated_at": "2026-12-11T04:00:00+08:00",
                            "catches": 26,
                            "new_catches": 26,
                            "fish": {}
                        },
                        {
                            "session_id": "spot-beginner",
                            "mode": "spot",
                            "started_at": "2026-12-11T08:00:00+08:00",
                            "updated_at": "2026-12-11T08:10:00+08:00",
                            "catches": 2,
                            "new_catches": 2,
                            "fish": { "红衫鱼": 1, "东星斑": 1 }
                        }
                    ]
                }
            }
        });
        std::fs::write(&ledger_path, serde_json::to_vec_pretty(&seeded).unwrap()).unwrap();

        let res1 = build_fishing_stats_response_in_root(&root, None).unwrap();
        let stats1 = &res1["stats"];
        assert_eq!(stats1["totals"]["total_catches"], 420);
        assert_eq!(stats1["totals"]["total_new_catches"], 2);
        assert_eq!(stats1["totals"]["by_mode"]["coastal"]["new_catches"], 0);
        assert_eq!(stats1["totals"]["by_mode"]["spot"]["new_catches"], 2);
        assert_eq!(stats1["days"]["2026-12-11"]["summary"]["new_catches"], 2);
        assert_eq!(
            stats1["days"]["2026-12-11"]["sessions"][0]["new_catches"],
            0
        );
        assert_eq!(
            stats1["days"]["2026-12-11"]["sessions"][1]["new_catches"],
            0
        );
        assert_eq!(
            stats1["days"]["2026-12-11"]["sessions"][2]["new_catches"],
            2
        );
        assert!(has_migration_marker(
            stats1,
            POLLUTED_NEW_CATCHES_MIGRATION_ID
        ));
        assert_eq!(count_backups(&cn_dir, "100000001.new-catches-backup-"), 1);
        // Backup file must not be listed as an account.
        assert_eq!(res1["accounts"].as_array().unwrap().len(), 1);

        // Second read must be idempotent: no second backup.
        let res2 = build_fishing_stats_response_in_root(&root, None).unwrap();
        assert_eq!(res2["stats"]["totals"]["total_new_catches"], 2);
        assert_eq!(count_backups(&cn_dir, "100000001.new-catches-backup-"), 1);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn readonly_bot_query_does_not_clean_other_ledgers() {
        let root = make_temp_root("readonly_bot");
        let cn_dir = root.join("config/fishing_stats/CN");
        std::fs::create_dir_all(&cn_dir).unwrap();
        let default_path = root.join("config/fishing_stats/default.json");
        let polluted_path = cn_dir.join("100000001.json");
        std::fs::write(
            &default_path,
            r#"{"schema_version":1,"account_key":"default","days":{}}"#,
        )
        .unwrap();
        let polluted = json!({
            "schema_version": 1,
            "account_key": "CN:100000001",
            "updated_at": "2026-12-11T09:00:00+08:00",
            "totals": {"total_catches": 20, "total_new_catches": 20},
            "days": {
                "2026-12-11": {
                    "summary": {"catches": 20, "new_catches": 20},
                    "sessions": [{
                        "mode": "coastal",
                        "started_at": "2026-12-11T01:00:00+08:00",
                        "catches": 20,
                        "new_catches": 20,
                        "fish": {}
                    }]
                }
            }
        });
        std::fs::write(&polluted_path, serde_json::to_vec_pretty(&polluted).unwrap()).unwrap();
        let default_before = std::fs::read(&default_path).unwrap();
        let polluted_before = std::fs::read(&polluted_path).unwrap();

        let res = build_fishing_stats_readonly_in_root(&root, "default").unwrap();
        assert_eq!(res["selected_key"], "default");
        assert_eq!(res["accounts"].as_array().unwrap().len(), 1);
        assert_eq!(res["stats"]["days"].as_object().unwrap().len(), 0);
        assert_eq!(std::fs::read(&default_path).unwrap(), default_before);
        assert_eq!(std::fs::read(&polluted_path).unwrap(), polluted_before);
        assert_eq!(count_backups(&cn_dir, "100000001.new-catches-backup-"), 0);

        let polluted_res =
            build_fishing_stats_readonly_in_root(&root, "CN:100000001").unwrap();
        assert_eq!(polluted_res["stats"]["totals"]["total_new_catches"], 20);
        assert_eq!(std::fs::read(&polluted_path).unwrap(), polluted_before);
        assert_eq!(count_backups(&cn_dir, "100000001.new-catches-backup-"), 0);

        std::fs::create_dir_all(root.join("config/accounts")).unwrap();
        std::fs::write(
            root.join("config/accounts/index.json"),
            r#"{"active_game_account":"CN:100000002"}"#,
        )
        .unwrap();
        let active_missing = build_fishing_stats_readonly_in_root(&root, "CN:100000002").unwrap();
        assert_eq!(active_missing["accounts"].as_array().unwrap().len(), 1);
        let removed_uid = build_fishing_stats_readonly_in_root(&root, "CN:100000003").unwrap();
        assert!(removed_uid["accounts"].as_array().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn clean_beginner_and_pre_bug_sessions_are_untouched_without_backup() {
        let root = make_temp_root("clean");
        let stats_dir = root.join("config/fishing_stats");
        std::fs::create_dir_all(&stats_dir).unwrap();
        let ledger_path = stats_dir.join("default.json");

        let seeded = json!({
            "schema_version": 1,
            "scope": "fishing_stats",
            "account_key": "default",
            "updated_at": "2026-12-11T09:00:00+08:00",
            "totals": {
                "total_catches": 62,
                "total_new_catches": 15,
                "by_mode": {
                    "spot": { "catches": 62, "new_catches": 15 }
                }
            },
            "days": {
                "2026-12-09": {
                    "summary": {
                        "catches": 10,
                        "new_catches": 10,
                        "by_mode": { "spot": { "catches": 10, "new_catches": 10 } }
                    },
                    "fish": {},
                    "sessions": [
                        {
                            "session_id": "pre-bug-session",
                            "mode": "spot",
                            "started_at": "2026-12-09T10:00:00+08:00",
                            "updated_at": "2026-12-09T10:30:00+08:00",
                            "catches": 10,
                            "new_catches": 10,
                            "fish": {}
                        }
                    ]
                },
                "2026-12-11": {
                    "summary": {
                        "catches": 52,
                        "new_catches": 5,
                        "by_mode": { "spot": { "catches": 52, "new_catches": 5 } }
                    },
                    "fish": { "沙丁鱼": 51, "东星斑": 1 },
                    "sessions": [
                        {
                            "session_id": "beginner-2",
                            "mode": "spot",
                            "started_at": "2026-12-11T08:00:00+08:00",
                            "updated_at": "2026-12-11T08:10:00+08:00",
                            "catches": 2,
                            "new_catches": 2,
                            "fish": { "沙丁鱼": 1, "东星斑": 1 }
                        },
                        {
                            "session_id": "normal-50",
                            "mode": "spot",
                            "started_at": "2026-12-11T08:20:00+08:00",
                            "updated_at": "2026-12-11T08:50:00+08:00",
                            "catches": 50,
                            "new_catches": 3,
                            "fish": { "沙丁鱼": 50 }
                        }
                    ]
                }
            }
        });
        std::fs::write(&ledger_path, serde_json::to_vec_pretty(&seeded).unwrap()).unwrap();

        let res = build_fishing_stats_response_in_root(&root, None).unwrap();
        assert_eq!(res["stats"]["totals"]["total_new_catches"], 15);
        assert_eq!(count_backups(&stats_dir, "default.new-catches-backup-"), 0);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn distinct_high_count_and_post_window_sessions_are_not_cleared() {
        let root = make_temp_root("rule2_guard");
        let cn_dir = root.join("config/fishing_stats/CN");
        std::fs::create_dir_all(&cn_dir).unwrap();
        let ledger_path = cn_dir.join("100000001.json");

        let seeded = json!({
            "schema_version": 1,
            "scope": "fishing_stats",
            "account_key": "CN:100000001",
            "updated_at": "2026-12-13T08:00:00+08:00",
            "totals": {
                "total_catches": 25,
                "total_new_catches": 25,
                "by_mode": {
                    "spot": { "catches": 10, "new_catches": 10 },
                    "coastal": { "catches": 15, "new_catches": 15 }
                }
            },
            "days": {
                "2026-12-11": {
                    "summary": {
                        "catches": 10,
                        "new_catches": 10,
                        "by_mode": { "spot": { "catches": 10, "new_catches": 10 } }
                    },
                    "fish": {
                        "测试鱼1": 1, "测试鱼2": 1, "测试鱼3": 1, "测试鱼4": 1, "测试鱼5": 1,
                        "测试鱼6": 1, "测试鱼7": 1, "测试鱼8": 1, "测试鱼9": 1, "测试鱼10": 1
                    },
                    "sessions": [
                        {
                            "session_id": "spot-distinct-10",
                            "mode": "spot",
                            "started_at": "2026-12-11T08:00:00+08:00",
                            "updated_at": "2026-12-11T08:30:00+08:00",
                            "catches": 10,
                            "new_catches": 10,
                            "fish": {
                                "测试鱼1": 1, "测试鱼2": 1, "测试鱼3": 1, "测试鱼4": 1, "测试鱼5": 1,
                                "测试鱼6": 1, "测试鱼7": 1, "测试鱼8": 1, "测试鱼9": 1, "测试鱼10": 1
                            }
                        }
                    ]
                },
                "2026-12-13": {
                    "summary": {
                        "catches": 15,
                        "new_catches": 15,
                        "by_mode": { "coastal": { "catches": 15, "new_catches": 15 } }
                    },
                    "fish": {},
                    "sessions": [
                        {
                            "session_id": "coastal-post-window-15",
                            "mode": "coastal",
                            "started_at": "2026-12-13T00:00:01+08:00",
                            "updated_at": "2026-12-13T00:00:01+08:00",
                            "catches": 15,
                            "new_catches": 15,
                            "fish": {}
                        }
                    ]
                }
            }
        });
        std::fs::write(&ledger_path, serde_json::to_vec_pretty(&seeded).unwrap()).unwrap();

        let res = build_fishing_stats_response_in_root(&root, None).unwrap();
        assert_eq!(res["stats"]["totals"]["total_new_catches"], 25);
        assert_eq!(count_backups(&cn_dir, "100000001.new-catches-backup-"), 0);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_write_failure_returns_original_unmodified_doc_and_cleans_orphan_backup() {
        let root = make_temp_root("write_fail");
        let cn_dir = root.join("config/fishing_stats/CN");
        std::fs::create_dir_all(&cn_dir).unwrap();
        let ledger_path = cn_dir.join("100000001.json");

        let seeded = json!({
            "schema_version": 1,
            "scope": "fishing_stats",
            "account_key": "CN:100000001",
            "updated_at": "2026-12-11T09:00:00+08:00",
            "totals": {
                "total_catches": 20,
                "total_new_catches": 20,
                "by_mode": { "coastal": { "catches": 20, "new_catches": 20 } }
            },
            "days": {
                "2026-12-11": {
                    "summary": {
                        "catches": 20,
                        "new_catches": 20,
                        "by_mode": { "coastal": { "catches": 20, "new_catches": 20 } }
                    },
                    "fish": { "沙丁鱼": 20 },
                    "sessions": [
                        {
                            "session_id": "coastal-polluted",
                            "mode": "coastal",
                            "started_at": "2026-12-11T01:00:00+08:00",
                            "updated_at": "2026-12-11T02:00:00+08:00",
                            "catches": 20,
                            "new_catches": 20,
                            "fish": { "沙丁鱼": 20 }
                        }
                    ]
                }
            }
        });
        std::fs::write(&ledger_path, serde_json::to_vec_pretty(&seeded).unwrap()).unwrap();

        // Case 1: backup write fails -> returns original unmodified doc, no backup left.
        let doc_backup_fail = read_stats_file_with_cleanup_using(
            &root,
            &ledger_path,
            "CN:100000001",
            |_target, _bytes| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "simulated backup write denied",
                ))
            },
        )
        .unwrap();
        assert_eq!(doc_backup_fail["totals"]["total_new_catches"], 20);
        assert!(!has_migration_marker(
            &doc_backup_fail,
            POLLUTED_NEW_CATCHES_MIGRATION_ID
        ));
        assert_eq!(count_backups(&cn_dir, "100000001.new-catches-backup-"), 0);

        // Case 2: backup succeeds, main ledger replace fails -> returns original unmodified doc
        // and removes the orphan backup so repeated reads don't pile up backups.
        let doc_replace_fail = read_stats_file_with_cleanup_using(
            &root,
            &ledger_path,
            "CN:100000001",
            |target, bytes| {
                if target == ledger_path {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "simulated ledger replace denied",
                    ))
                } else {
                    write_atomic_with_retry(target, bytes)
                }
            },
        )
        .unwrap();
        assert_eq!(doc_replace_fail["totals"]["total_new_catches"], 20);
        assert!(!has_migration_marker(
            &doc_replace_fail,
            POLLUTED_NEW_CATCHES_MIGRATION_ID
        ));
        assert_eq!(count_backups(&cn_dir, "100000001.new-catches-backup-"), 0);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_handles_utf8_bom_ledger_files() {
        let root = make_temp_root("bom");
        let stats_dir = root.join("config/fishing_stats");
        std::fs::create_dir_all(&stats_dir).unwrap();
        let ledger_path = stats_dir.join("default.json");

        let seeded = json!({
            "schema_version": 1,
            "scope": "fishing_stats",
            "account_key": "default",
            "updated_at": "2026-12-11T09:00:00+08:00",
            "totals": {
                "total_catches": 12,
                "total_new_catches": 12,
                "by_mode": { "coastal": { "catches": 12, "new_catches": 12 } }
            },
            "days": {
                "2026-12-11": {
                    "summary": {
                        "catches": 12,
                        "new_catches": 12,
                        "by_mode": { "coastal": { "catches": 12, "new_catches": 12 } }
                    },
                    "fish": { "沙丁鱼": 12 },
                    "sessions": [
                        {
                            "session_id": "bom-polluted",
                            "mode": "coastal",
                            "started_at": "2026-12-11T01:00:00+08:00",
                            "updated_at": "2026-12-11T02:00:00+08:00",
                            "catches": 12,
                            "new_catches": 12,
                            "fish": { "沙丁鱼": 12 }
                        }
                    ]
                }
            }
        });
        let mut bom_bytes = b"\xEF\xBB\xBF".to_vec();
        bom_bytes.extend_from_slice(&serde_json::to_vec_pretty(&seeded).unwrap());
        std::fs::write(&ledger_path, &bom_bytes).unwrap();

        let res = build_fishing_stats_response_in_root(&root, None).unwrap();
        assert_eq!(res["stats"]["totals"]["total_new_catches"], 0);
        assert!(has_migration_marker(
            &res["stats"],
            POLLUTED_NEW_CATCHES_MIGRATION_ID
        ));
        assert_eq!(count_backups(&stats_dir, "default.new-catches-backup-"), 1);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn single_account_mode_defaults_to_default_and_keeps_legacy_uid_visible() {
        let root = make_temp_root("single_account_mode");
        let cn_dir = root.join("config/fishing_stats/CN");
        std::fs::create_dir_all(&cn_dir).unwrap();
        std::fs::write(
            cn_dir.join("102337275.json"),
            r#"{"schema_version":1,"account_key":"CN:102337275","days":{}}"#,
        )
        .unwrap();

        // Enabled by default: selects CN:102337275.
        let enabled_res = build_fishing_stats_response_in_root(&root, None).unwrap();
        assert_eq!(enabled_res["multi_account_enabled"], true);
        assert_eq!(enabled_res["selected_key"], "CN:102337275");

        // Disabled via mxu-MaaPetit.json: defaults to "default" while retaining legacy UID in list.
        std::fs::write(
            root.join("config/mxu-MaaPetit.json"),
            r#"{"settings":{"multiAccountStats":false}}"#,
        )
        .unwrap();
        let disabled_res = build_fishing_stats_response_in_root(&root, None).unwrap();
        assert_eq!(disabled_res["multi_account_enabled"], false);
        assert_eq!(disabled_res["selected_key"], "default");
        let keys: Vec<&str> = disabled_res["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["key"].as_str())
            .collect();
        assert!(keys.contains(&"default"));
        assert!(keys.contains(&"CN:102337275"));

        // Explicit request for legacy UID still loads it cleanly.
        let explicit_res =
            build_fishing_stats_response_in_root(&root, Some("CN:102337275".into())).unwrap();
        assert_eq!(explicit_res["selected_key"], "CN:102337275");

        let _ = std::fs::remove_dir_all(&root);
    }
}
