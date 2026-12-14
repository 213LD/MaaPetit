//! 未支持的平台：明确报错，禁止静默降级。

const MESSAGE: &str = "当前平台没有可用的系统凭据库实现（仅支持 Windows Credential Manager、macOS Keychain、Linux Secret Service）。为避免明文/伪加密存储，已拒绝凭据操作。";

#[cfg(test)]
pub fn is_available() -> bool {
    false
}

pub fn set(_service: &str, _account: &str, _secret: &str) -> Result<(), String> {
    Err(MESSAGE.to_string())
}

pub fn get(_service: &str, _account: &str) -> Result<Option<String>, String> {
    Err(MESSAGE.to_string())
}

pub fn delete(_service: &str, _account: &str) -> Result<(), String> {
    Err(MESSAGE.to_string())
}

pub fn list_accounts(_service: &str) -> Result<Vec<String>, String> {
    Err(MESSAGE.to_string())
}
