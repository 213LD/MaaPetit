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
