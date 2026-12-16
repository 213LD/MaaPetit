//! UID-scoped journals shared with Python AccountState.
use maapetit_storage::read_json;
use maapetit_storage::{get_app_data_dir, get_exe_directory};
use serde_json::{json, Value};
use std::path::PathBuf;

pub(super) fn valid_account_key(key: &str) -> bool {
    key.strip_prefix("CN:").is_some_and(|uid| {
        !uid.is_empty() && uid.len() <= 32 && uid.bytes().all(|c| c.is_ascii_digit())
    })
}

fn account_path(key: &str) -> Result<PathBuf, String> {
    if !valid_account_key(key) {
        return Err("账号 UID 无效。".into());
    }
    Ok(get_app_data_dir()?
        .join("config/accounts/CN")
        .join(format!("{}.json", &key[3..])))
}

pub(super) fn read_role(key: &str) -> Result<Value, String> {
    let path = account_path(key)?;
    let value = read_json(&path)?.unwrap_or_else(|| {
        json!({
            "schema_version": 3, "scope": "game_account", "region": "CN", "uid": &key[3..],
            "tasks": {}, "blessing": {}, "observations": {},
        })
    });
    if value["schema_version"] != 3
        || value["uid"] != key[3..]
        || value["region"] != "CN"
        || !value["tasks"].is_object()
        || !value["blessing"].is_object()
        || !value["observations"].is_object()
        || value.get("migration").is_some_and(|v| !v.is_object())
    {
        return Err("UID 账号存档格式无效。".into());
    }
    Ok(value)
}

fn read_account_state() -> Result<Value, String> {
    let root = get_app_data_dir()?;
    let index = read_json(&root.join("config/accounts/index.json"))?.unwrap_or(json!({}));
    let key = index["active_game_account"]
        .as_str()
        .filter(|key| valid_account_key(key));
    if let Some(key) = key {
        if !account_path(key)?.is_file() {
            return Err("当前 UID 的账号存档缺失，请恢复对应 JSON。".into());
        }
    }
    let account = key.map(read_role).transpose()?;
    let legacy = if account.is_none() {
        read_json(&root.join("config/account_state.json"))?
    } else {
        None
    };
    let source = account.as_ref().or(legacy.as_ref());
    let tasks = source.map(|v| v["tasks"].clone()).unwrap_or(json!({}));
    let observations = source
        .and_then(|v| v.get("observations"))
        .cloned()
        .unwrap_or(json!({}));
    let blessing = match source.and_then(|v| v.get("blessing")) {
        Some(value) => value.clone(),
        None => json!({
            "inventory": read_json(&root.join("config/blessing/inventory.json"))?,
            "last_scan": read_json(&root.join("config/blessing/last_scan.json"))?,
        }),
    };
    let latest = ["inventory", "last_scan"]
        .iter()
        .filter_map(|name| blessing.get(name).filter(|v| v.is_object()))
        .max_by_key(|v| v["record"]["updated_at"].as_str().unwrap_or(""));
    let summary = latest.map(|value| {
        let mut record = value.clone();
        if let Some(object) = record.as_object_mut() {
            for key in ["organization", "excluded_items", "unresolved", "items"] {
                object.remove(key);
            }
        }
        record
    });
    let resources = get_exe_directory()?.join("resource/data");
    let mut wardrobe = source
        .and_then(|v| v.get("wardrobe"))
        .cloned()
        .unwrap_or(json!({}));
    for name in ["inventory", "last_scan"] {
        if let Some(parts) = wardrobe
            .get_mut(name)
            .and_then(|v| v.get_mut("parts"))
            .and_then(Value::as_object_mut)
        {
            for part in parts.values_mut() {
                if let Some(object) = part.as_object_mut() {
                    object.remove("items");
                }
            }
        }
    }
    Ok(json!({
        "account_key": key, "uid": account.as_ref().and_then(|v| v["uid"].as_str()),
        "tasks": tasks, "observations": observations, "blessing": summary, "wardrobe": wardrobe,
        "catalog": read_json(&resources.join("blessing_catalog.json"))?,
        "rotation": read_json(&resources.join("xinghai_rotation.json"))?,
    }))
}

/// 读取当前激活账号状态快照的核心实现（不依赖 Tauri）。
pub async fn get_account_state() -> Result<Value, String> {
    tokio::task::spawn_blocking(read_account_state)
        .await
        .map_err(|error| error.to_string())?
}

fn valid_album_sync_session(session: &str) -> bool {
    session.len() == 32 && session.bytes().all(|b| b.is_ascii_hexdigit())
}

fn read_album_sync_from_dir(data_dir: &std::path::Path, session: &str) -> Result<Option<Value>, String> {
    if !valid_album_sync_session(session) {
        return Err("图鉴同步会话无效".into());
    }
    let path = data_dir.join("cache/album-sync.json");
    let report = read_json(&path)?;
    Ok(report.filter(|value| value["session"].as_str() == Some(session)))
}

/// 读取与当前会话匹配的万象收藏本地扫描缓存（桌面端与 Web API 共用）。
pub async fn read_album_sync(session: String) -> Result<Option<Value>, String> {
    tokio::task::spawn_blocking(move || {
        if !valid_album_sync_session(&session) {
            return Err("图鉴同步会话无效".into());
        }
        let data_dir = get_app_data_dir()?;
        read_album_sync_from_dir(&data_dir, &session)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn album_sync_session_validation_requires_32_hex_chars() {
        assert!(valid_album_sync_session("0123456789abcdef0123456789ABCDEF"));
        assert!(!valid_album_sync_session(""));
        assert!(!valid_album_sync_session("short"));
        assert!(!valid_album_sync_session("../etc/passwd0123456789abcdef012"));
        assert!(!valid_album_sync_session("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"));
    }

    #[test]
    fn read_album_sync_filters_by_matching_session() {
        let dir = std::env::temp_dir().join(format!(
            "maapetit-album-sync-test-{}",
            std::process::id()
        ));
        let cache_dir = dir.join("cache");
        std::fs::create_dir_all(&cache_dir).unwrap();
        let session = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
        let other = "00000000000000000000000000000000";
        std::fs::write(
            cache_dir.join("album-sync.json"),
            serde_json::to_string(&json!({
                "session": session,
                "status": "succeeded",
                "lines": ["done"],
                "results": { "fish": { "count": 1, "names": ["草鱼"] } }
            }))
            .unwrap(),
        )
        .unwrap();

        let matched = read_album_sync_from_dir(&dir, session).unwrap();
        assert!(matched.is_some());
        assert_eq!(matched.unwrap()["status"], "succeeded");
        assert!(read_album_sync_from_dir(&dir, other).unwrap().is_none());
        assert!(read_album_sync_from_dir(&dir, "bad").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
