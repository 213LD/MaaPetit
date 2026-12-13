//! Windows Credential Manager（DPAPI 保护）实现。
//!
//! 使用 `CredWriteW` / `CredReadW` / `CredDeleteW` 存取 Generic 凭据。
//! 凭据由 Windows 用当前用户 DPAPI 主密钥加密后落盘，进程无法直接读取凭据文件。

use std::collections::BTreeSet;
use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Security::Credentials::{
    CredDeleteW, CredEnumerateW, CredFree, CredReadW, CredWriteW, CREDENTIALW,
    CRED_PERSIST_LOCAL_MACHINE,
    CRED_TYPE_GENERIC,
};

/// HRESULT_FROM_WIN32(ERROR_NOT_FOUND)
const ERROR_NOT_FOUND_HRESULT: i32 = 0x8007_0490u32 as i32;
/// Credential blob 上限（CRED_MAX_CREDENTIAL_BLOB_SIZE）。
const MAX_BLOB_BYTES: usize = 2560;

/// Windows Credential Manager 是系统组件，恒可用；写入失败必须暴露。
#[cfg(test)]
pub fn is_available() -> bool {
    true
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn target_name(service: &str, account: &str) -> String {
    format!("{service}/{account}")
}

fn map_error(action: &str, error: windows::core::Error) -> String {
    format!("系统凭据库不可用（{action}失败）：{error}")
}

pub fn set(service: &str, account: &str, secret: &str) -> Result<(), String> {
    let bytes = secret.as_bytes();
    if bytes.is_empty() {
        return Err("凭据内容为空，拒绝写入系统凭据库".to_string());
    }
    if bytes.len() > MAX_BLOB_BYTES {
        return Err(format!(
            "凭据长度 {} 字节超过 Windows Credential Manager 上限 {} 字节",
            bytes.len(),
            MAX_BLOB_BYTES
        ));
    }

    let target = wide(&target_name(service, account));
    let user = wide("MaaPetit");
    let mut blob = bytes.to_vec();

    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: PWSTR(target.as_ptr() as *mut u16),
        CredentialBlobSize: blob.len() as u32,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        UserName: PWSTR(user.as_ptr() as *mut u16),
        ..Default::default()
    };

    // SAFETY: credential 及其指向的 UTF-16/字节缓冲区在本调用期间均有效。
    unsafe { CredWriteW(&credential, 0) }.map_err(|e| map_error("写入", e))
}

pub fn get(service: &str, account: &str) -> Result<Option<String>, String> {
    let target = wide(&target_name(service, account));
    let mut raw: *mut CREDENTIALW = std::ptr::null_mut();

    // SAFETY: target 以 NUL 结尾；成功后 raw 由 Credential Manager 分配，必须 CredFree。
    match unsafe {
        CredReadW(
            PCWSTR(target.as_ptr()),
            CRED_TYPE_GENERIC,
            None,
            &mut raw as *mut *mut CREDENTIALW,
        )
    } {
        Ok(()) => {}
        Err(error) if error.code().0 == ERROR_NOT_FOUND_HRESULT => return Ok(None),
        Err(error) => return Err(map_error("读取", error)),
    }

    if raw.is_null() {
        return Err("系统凭据库返回了空凭据指针".to_string());
    }

    // SAFETY: CredReadW 成功时 raw 指向有效的 CREDENTIALW。
    let result = unsafe {
        let credential = &*raw;
        if credential.CredentialBlob.is_null() || credential.CredentialBlobSize == 0 {
            Err("系统凭据库中的凭据内容为空".to_string())
        } else {
            let bytes = std::slice::from_raw_parts(
                credential.CredentialBlob,
                credential.CredentialBlobSize as usize,
            );
            String::from_utf8(bytes.to_vec())
                .map_err(|_| "系统凭据库中的凭据不是合法 UTF-8".to_string())
        }
    };

    // SAFETY: 指针来自 CredReadW，且只释放一次。
    unsafe { CredFree(raw as *const c_void) };
    result.map(Some)
}

pub fn delete(service: &str, account: &str) -> Result<(), String> {
    let target = wide(&target_name(service, account));
    // SAFETY: target 以 NUL 结尾。
    match unsafe { CredDeleteW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, None) } {
        Ok(()) => Ok(()),
        Err(error) if error.code().0 == ERROR_NOT_FOUND_HRESULT => Ok(()),
        Err(error) => Err(map_error("删除", error)),
    }
}

pub fn list_accounts(service: &str) -> Result<Vec<String>, String> {
    let filter = wide(&format!("{service}/*"));
    let prefix = format!("{service}/");
    let mut count: u32 = 0;
    let mut creds: *mut *mut CREDENTIALW = std::ptr::null_mut();

    // SAFETY: filter 以 NUL 结尾；非空 filter 时 flags 必须为 None（0），
    // 成功后由 Credential Manager 分配 creds 数组指针，必须通过 CredFree 释放一次。
    match unsafe { CredEnumerateW(PCWSTR(filter.as_ptr()), None, &mut count, &mut creds) } {
        Ok(()) => {}
        Err(error) if error.code().0 == ERROR_NOT_FOUND_HRESULT => return Ok(Vec::new()),
        Err(error) => return Err(map_error("列举", error)),
    }

    if creds.is_null() {
        return Ok(Vec::new());
    }

    let mut accounts = BTreeSet::new();
    // SAFETY: CredEnumerateW 成功时 creds 指向包含 count 个有效指针的数组。
    unsafe {
        let entries = std::slice::from_raw_parts(creds, count as usize);
        for &entry_ptr in entries {
            if entry_ptr.is_null() {
                continue;
            }
            let credential = &*entry_ptr;
            if credential.Type != CRED_TYPE_GENERIC || credential.TargetName.is_null() {
                continue;
            }
            if let Ok(target) = credential.TargetName.to_string() {
                if let Some(account) = target.strip_prefix(&prefix) {
                    if !account.is_empty() {
                        accounts.insert(account.to_string());
                    }
                }
            }
        }
        // SAFETY: 仅对 CredEnumerateW 返回的外层数组指针调用一次 CredFree。
        CredFree(creds as *const c_void);
    }

    Ok(accounts.into_iter().collect())
}
