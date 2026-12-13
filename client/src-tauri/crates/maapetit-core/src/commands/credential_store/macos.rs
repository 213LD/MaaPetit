//! macOS Keychain 实现（Generic Password）。
//!
//! 凭据保存在系统登录钥匙串中，按 service + account 索引。

use std::collections::BTreeSet;

use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};

/// errSecItemNotFound
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

/// macOS Keychain 是系统组件，恒可用；写入失败必须暴露。
#[cfg(test)]
pub fn is_available() -> bool {
    true
}

fn map_error(action: &str, error: security_framework::base::Error) -> String {
    format!(
        "系统凭据库不可用（{action} Keychain 失败，code {}）：{error}",
        error.code()
    )
}

pub fn set(service: &str, account: &str, secret: &str) -> Result<(), String> {
    if secret.is_empty() {
        return Err("凭据内容为空，拒绝写入 Keychain".to_string());
    }
    set_generic_password(service, account, secret.as_bytes()).map_err(|e| map_error("写入", e))
}

pub fn get(service: &str, account: &str) -> Result<Option<String>, String> {
    match get_generic_password(service, account) {
        Ok(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "Keychain 中的凭据不是合法 UTF-8".to_string()),
        Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
        Err(error) => Err(map_error("读取", error)),
    }
}

pub fn delete(service: &str, account: &str) -> Result<(), String> {
    match delete_generic_password(service, account) {
        Ok(()) => Ok(()),
        Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
        Err(error) => Err(map_error("删除", error)),
    }
}

pub fn list_accounts(service: &str) -> Result<Vec<String>, String> {
    let results = match ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(service)
        .load_attributes(true)
        .limit(Limit::All)
        .search()
    {
        Ok(items) => items,
        Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => return Ok(Vec::new()),
        Err(error) => return Err(map_error("列举", error)),
    };

    let mut accounts = BTreeSet::new();
    for item in results {
        if let Some(account) = item.simplify_dict().and_then(|mut map| map.remove("acct")) {
            if !account.is_empty() {
                accounts.insert(account);
            }
        }
    }
    Ok(accounts.into_iter().collect())
}
