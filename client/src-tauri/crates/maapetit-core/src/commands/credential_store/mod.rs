//! 平台原生系统凭据库实现。
//!
//! 只负责“按 account 存取一段 UTF-8 secret”，不包含业务语义。
//! 任何平台不可用时都返回明确错误，调用方禁止回退到文件/XOR/明文。

#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "linux")]
mod linux;

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
mod unsupported;

#[cfg(target_os = "windows")]
use windows as platform;

#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(target_os = "linux")]
use linux as platform;

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
use unsupported as platform;

/// 凭据服务名。账户名由上层拼装（`kind:project`）。
pub const SERVICE: &str = "com.maapetit.mxu";

pub fn set(account: &str, secret: &str) -> Result<(), String> {
    platform::set(SERVICE, account, secret)
}

pub fn get(account: &str) -> Result<Option<String>, String> {
    platform::get(SERVICE, account)
}

pub fn delete(account: &str) -> Result<(), String> {
    platform::delete(SERVICE, account)
}

/// 枚举 SERVICE 下的全部账户名（跨平台）。
pub fn list_accounts() -> Result<Vec<String>, String> {
    platform::list_accounts(SERVICE)
}

/// 凭据存储边界。生产环境使用系统凭据库，测试使用内存实现。
pub(crate) trait CredentialStore {
    fn set(&self, account: &str, secret: &str) -> Result<(), String>;
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn delete(&self, account: &str) -> Result<(), String>;
    fn list_accounts(&self) -> Result<Vec<String>, String>;
}

/// 生产凭据存储适配器。
pub(crate) struct OsCredentialStore;

impl CredentialStore for OsCredentialStore {
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        set(account, secret)
    }

    fn get(&self, account: &str) -> Result<Option<String>, String> {
        get(account)
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        delete(account)
    }

    fn list_accounts(&self) -> Result<Vec<String>, String> {
        list_accounts()
    }
}

/// 当前平台是否存在可用的系统凭据库。
///
/// Windows/macOS 恒定可用；Linux 需要 D-Bus 会话中确实有
/// `org.freedesktop.secrets` 提供方。仅用于测试跳过判断，不参与
/// 生产写入路径的降级。
#[cfg(test)]
pub fn is_available() -> bool {
    platform::is_available()
}

/// 测试专用：允许使用独立的 service，避免污染真实应用凭据。
#[cfg(test)]
pub fn set_with_service(service: &str, account: &str, secret: &str) -> Result<(), String> {
    platform::set(service, account, secret)
}

#[cfg(test)]
pub fn get_with_service(service: &str, account: &str) -> Result<Option<String>, String> {
    platform::get(service, account)
}

#[cfg(test)]
pub fn delete_with_service(service: &str, account: &str) -> Result<(), String> {
    platform::delete(service, account)
}

#[cfg(test)]
pub fn list_accounts_with_service(service: &str) -> Result<Vec<String>, String> {
    platform::list_accounts(service)
}
