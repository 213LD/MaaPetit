//! CDK / GitHub PAT 的统一系统凭据库服务。
//!
//! 设计目标：
//! - 完整 secret 只写入 OS 凭据库（Windows Credential Manager、macOS Keychain、
//!   Linux Secret Service），配置文件/备份/导出中只保留 `*Last4` 等非敏感元数据；
//! - 旧版 XOR+Base64 字段仅在启动迁移时读取，迁移成功后才从配置中删除；
//! - 凭据库不可用时明确报错，绝不回退到 XOR、明文或配置文件存储。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Value};

use super::app_config::AppConfigState;
use super::config_secrets::decrypt_legacy_secret;
use super::credential_store::{CredentialStore, OsCredentialStore};
use crate::events::EventBus;

/// 元数据版本。后续若更换存储后端/账户命名，可据此迁移。
pub const CREDENTIAL_VERSION: u32 = 1;

const CDK_ACCOUNT_PREFIX: &str = "mirrorchyan-cdk";
const GITHUB_PAT_ACCOUNT_PREFIX: &str = "github-pat";
const LEGACY_CDK_KEY: &str = "MXU-CDK";
const LEGACY_GITHUB_PAT_KEY: &str = "MXU-GITHUB-PAT";

/// 支持的两类凭据。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CredentialKind {
    Cdk,
    GithubPat,
}

impl CredentialKind {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "cdk" | "CDK" | "mirrorchyan-cdk" | "mirrorchyanCdk" => Ok(Self::Cdk),
            "githubPat" | "github_pat" | "github-pat" | "pat" | "GithubPat" => Ok(Self::GithubPat),
            other => Err(format!("未知的凭据类型：{other}")),
        }
    }

    fn account(self, project: &str) -> String {
        let prefix = match self {
            Self::Cdk => CDK_ACCOUNT_PREFIX,
            Self::GithubPat => GITHUB_PAT_ACCOUNT_PREFIX,
        };
        format!("{prefix}:{}", normalize_project(project))
    }

    fn legacy_plain_field(self) -> &'static str {
        match self {
            Self::Cdk => "cdk",
            Self::GithubPat => "githubPat",
        }
    }

    fn legacy_encrypted_field(self) -> &'static str {
        match self {
            Self::Cdk => "cdkEncrypted",
            Self::GithubPat => "githubPatEncrypted",
        }
    }

    fn last4_field(self) -> &'static str {
        match self {
            Self::Cdk => "cdkLast4",
            Self::GithubPat => "githubPatLast4",
        }
    }

    fn configured_field(self) -> &'static str {
        match self {
            Self::Cdk => "cdkConfigured",
            Self::GithubPat => "githubPatConfigured",
        }
    }

    fn legacy_key(self, project: &str) -> String {
        let base = match self {
            Self::Cdk => LEGACY_CDK_KEY,
            Self::GithubPat => LEGACY_GITHUB_PAT_KEY,
        };
        match project.trim() {
            "" => base.to_string(),
            project => format!("{base}-{project}"),
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Cdk => "MirrorChyan CDK",
            Self::GithubPat => "GitHub PAT",
        }
    }
}

/// 系统凭据清理报告：区分枚举命中的账户与兜底尝试删除的已知键。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ClearCredentialsReport {
    pub enumerated_deleted: Vec<String>,
    pub fallback_attempted: Vec<String>,
    pub failed: Vec<(String, String)>,
}

/// 清理系统凭据库中的 MaaPetit 凭据条目。
///
/// - `project == None`：枚举 `com.maapetit.mxu` 下全部账户并逐项删除。
/// - `project == Some(p)`：按 `:{normalize_project(p)}` 精确匹配枚举项，并合并已知兜底键
///   （`mirrorchyan-cdk`、`github-pat`、`config-v2`）；即使 `list_accounts()` 失败也不短路，
///   继续尝试删除已知兜底键，最后汇总所有错误。
pub(crate) fn clear_credentials(
    store: &dyn CredentialStore,
    project: Option<&str>,
) -> Result<ClearCredentialsReport, String> {
    use std::collections::BTreeSet;

    let mut report = ClearCredentialsReport::default();
    let mut errors: Vec<String> = Vec::new();

    match project {
        None => {
            let accounts = store.list_accounts()?;
            let unique: BTreeSet<String> = accounts.into_iter().collect();
            for account in unique {
                match store.delete(&account) {
                    Ok(()) => report.enumerated_deleted.push(account),
                    Err(err) => {
                        errors.push(format!("{account}: {err}"));
                        report.failed.push((account, err));
                    }
                }
            }
        }
        Some(raw_project) => {
            let norm = normalize_project(raw_project);
            let mut enumerated = BTreeSet::new();
            match store.list_accounts() {
                Ok(accounts) => {
                    for account in accounts {
                        if account
                            .split_once(':')
                            .is_some_and(|(_, proj)| proj == norm)
                        {
                            enumerated.insert(account);
                        }
                    }
                }
                Err(err) => {
                    errors.push(format!("list_accounts: {err}"));
                }
            }

            let fallback_keys = [
                format!("mirrorchyan-cdk:{norm}"),
                format!("github-pat:{norm}"),
                format!("config-v2:{norm}"),
            ];

            for account in &enumerated {
                match store.delete(account) {
                    Ok(()) => report.enumerated_deleted.push(account.clone()),
                    Err(err) => {
                        errors.push(format!("{account}: {err}"));
                        report.failed.push((account.clone(), err));
                    }
                }
            }

            for account in fallback_keys {
                if enumerated.contains(&account) {
                    continue;
                }
                match store.delete(&account) {
                    Ok(()) => report.fallback_attempted.push(account),
                    Err(err) => {
                        errors.push(format!("{account}: {err}"));
                        report.failed.push((account, err));
                    }
                }
            }
        }
    }

    if errors.is_empty() {
        Ok(report)
    } else {
        Err(format!("清理系统凭据失败：{}", errors.join("；")))
    }
}

/// 使用操作系统原生凭据库清理凭据条目。
pub fn clear_os_credentials(project: Option<&str>) -> Result<ClearCredentialsReport, String> {
    clear_credentials(&OsCredentialStore, project)
}

/// 前端可见的凭据状态，只含非敏感元数据。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStatus {
    /// `os` 表示系统凭据库可用；`unavailable` 表示不可用（此时 error 有值）。
    pub storage: String,
    pub available: bool,
    pub cdk_configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cdk_last4: Option<String>,
    pub github_pat_configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub github_pat_last4: Option<String>,
    pub credential_version: u32,
    /// 配置中仍存在旧版明文/密文字段，等待迁移。
    pub legacy_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct MigrationReport {
    pub migrated: Vec<CredentialKind>,
}

pub(crate) fn normalize_project(project: &str) -> String {
    let trimmed = project.trim();
    if trimmed.is_empty() {
        "default".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 只取末四位；按字符而不是字节截取，避免非 ASCII 边界 panic。
///
/// 长度不超过 8 个字符的凭据不生成末四位：短凭据的“末四位”几乎等于完整
/// 凭据，写入配置元数据会重新引入泄露面。调用方仍通过 configured 标记展示
/// “已配置”。
fn last4(secret: &str) -> Option<String> {
    let chars: Vec<char> = secret.chars().collect();
    if chars.len() <= 8 {
        return None;
    }
    let start = chars.len() - 4;
    Some(chars[start..].iter().collect())
}

/// 从 mirrorChyan 设置对象中读取旧版 secret。
///
/// 与旧前端保持一致：明文字段优先；否则读取密文字段并解密。
/// 解密失败返回 Err——调用方必须保留旧字段，不能让用户数据静默丢失。
fn legacy_secret(
    settings: &Value,
    kind: CredentialKind,
    project: &str,
) -> Result<Option<String>, String> {
    let plain = settings
        .get(kind.legacy_plain_field())
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !plain.is_empty() {
        return Ok(Some(plain.to_string()));
    }

    let encrypted = settings
        .get(kind.legacy_encrypted_field())
        .and_then(Value::as_str)
        .unwrap_or("");
    if encrypted.is_empty() {
        return Ok(None);
    }

    let key = kind.legacy_key(project);
    let decrypted = decrypt_legacy_secret(encrypted, &key)?;
    let trimmed = decrypted.trim();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed.to_string()))
    }
}

fn has_legacy_fields(settings: &Value) -> bool {
    [CredentialKind::Cdk, CredentialKind::GithubPat]
        .into_iter()
        .any(|kind| {
            settings
                .get(kind.legacy_plain_field())
                .and_then(Value::as_str)
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false)
                || settings
                    .get(kind.legacy_encrypted_field())
                    .and_then(Value::as_str)
                    .map(|v| !v.is_empty())
                    .unwrap_or(false)
        })
}

fn mirror_chyan_settings(config: &Value) -> Option<&Value> {
    config
        .get("settings")
        .and_then(|s| s.get("mirrorChyan"))
        .filter(|v| v.is_object())
}

fn ensure_mirror_chyan_settings(config: &mut Value) -> &mut Value {
    if !config.is_object() {
        *config = json!({});
    }
    let root = config.as_object_mut().expect("config must be an object");
    let settings = root.entry("settings").or_insert_with(|| json!({}));
    if !settings.is_object() {
        *settings = json!({});
    }
    let settings_obj = settings
        .as_object_mut()
        .expect("settings must be an object");
    let mirror = settings_obj
        .entry("mirrorChyan")
        .or_insert_with(|| json!({ "channel": "stable" }));
    if !mirror.is_object() {
        *mirror = json!({ "channel": "stable" });
    }
    mirror
}

/// 更新单个凭据的非敏感元数据，同时清除该凭据的旧版字段。
fn apply_metadata(
    settings: &mut Value,
    kind: CredentialKind,
    configured: bool,
    last: Option<&str>,
) {
    if !settings.is_object() {
        *settings = json!({});
    }
    let obj = settings
        .as_object_mut()
        .expect("settings must be an object");

    obj.remove(kind.legacy_plain_field());
    obj.remove(kind.legacy_encrypted_field());
    obj.insert(kind.configured_field().to_string(), json!(configured));
    match last {
        Some(value) if configured => {
            obj.insert(kind.last4_field().to_string(), json!(value));
        }
        _ => {
            obj.remove(kind.last4_field());
        }
    }
    obj.insert("credentialStorage".to_string(), json!("os"));
    obj.insert("credentialVersion".to_string(), json!(CREDENTIAL_VERSION));
}

/// 从配置中删除旧版凭据字段（备份/导出脱敏使用）。
///
/// 返回删除的字段数量。保留 `credentialStorage` / `credentialVersion` 等非敏感元数据，
/// 但 `*Last4`、`*Configured` 也一并删除，避免备份泄露凭据是否存在及其尾号。
pub fn strip_credential_fields(value: &mut Value) -> usize {
    super::config_secrets::remove_legacy_webhooks(value) + scrub_fields(value, "")
}

// Keep authenticated envelopes for local rollback. Legacy XOR and plaintext never go into backups.
fn scrub_fields(value: &mut Value, parent: &str) -> usize {
    match value {
        Value::Object(map) => {
            let mut removed = 0;
            map.retain(|key, child| {
                let text = child.as_str().unwrap_or_default();
                let empty_string = child.as_str().is_some_and(str::is_empty);
                let sensitive = parent == "encryptedValues"
                    || matches!(key.as_str(), "appSecret" | "headers" | "body" | "args")
                    || key == "url" && (parent != "proxy" || text.contains('@'));
                if key == "runResultWebhook"
                    || is_credential_key(key)
                    || sensitive && !empty_string && !text.starts_with("enc:v2:")
                {
                    removed += 1;
                    return false;
                }
                removed += scrub_fields(child, key);
                true
            });
            removed
        }
        Value::Array(items) => items.iter_mut().map(|v| scrub_fields(v, parent)).sum(),
        _ => 0,
    }
}

fn is_credential_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    matches!(
        normalized.as_str(),
        "cdk"
            | "cdkencrypted"
            | "cdklast4"
            | "cdkconfigured"
            | "githubpat"
            | "githubpatencrypted"
            | "githubpatlast4"
            | "githubpatconfigured"
    )
}

/// 迁移旧配置：写 OS 凭据库并回读验证，全部成功后才修改内存中的配置。
///
/// 失败时 `config` 保持不变（旧字段仍可用于下次重试），已写入的凭据不会被删除。
fn migrate_legacy_config(
    config: &mut Value,
    project: &str,
    store: &dyn CredentialStore,
) -> Result<MigrationReport, String> {
    let settings = match mirror_chyan_settings(config) {
        Some(settings) => settings.clone(),
        None => return Ok(MigrationReport::default()),
    };

    let mut found: Vec<(CredentialKind, String)> = Vec::new();
    for kind in [CredentialKind::Cdk, CredentialKind::GithubPat] {
        if let Some(secret) = legacy_secret(&settings, kind, project)? {
            found.push((kind, secret));
        }
    }

    if found.is_empty() {
        return Ok(MigrationReport::default());
    }

    let account = |kind: CredentialKind| kind.account(project);

    // 先全部写入并回读验证。任何一步失败都不修改配置。
    for (kind, secret) in &found {
        let account = account(*kind);
        store
            .set(&account, secret)
            .map_err(|e| format!("迁移 {} 到系统凭据库失败：{e}", kind.label()))?;
        match store.get(&account) {
            Ok(Some(stored)) if stored == *secret => {}
            Ok(_) => {
                return Err(format!(
                    "迁移 {} 后回读校验失败，已保留旧配置字段",
                    kind.label()
                ))
            }
            Err(e) => {
                return Err(format!(
                    "迁移 {} 后回读失败（{}），已保留旧配置字段",
                    kind.label(),
                    e
                ))
            }
        }
    }

    // 以凭据库的实际内容为准生成元数据（兼容此前已存在的凭据以及 <= 8 字符不记录末四位的短凭据）。
    let mut meta_by_kind: HashMap<CredentialKind, (bool, Option<String>)> = HashMap::new();
    for kind in [CredentialKind::Cdk, CredentialKind::GithubPat] {
        let secret = store
            .get(&account(kind))
            .map_err(|e| format!("读取 {} 迁移结果失败：{e}", kind.label()))?;
        let configured = secret.as_deref().is_some_and(|s| !s.trim().is_empty());
        let last = if configured {
            secret.as_deref().and_then(last4)
        } else {
            None
        };
        meta_by_kind.insert(kind, (configured, last));
    }

    let settings = ensure_mirror_chyan_settings(config);
    for kind in [CredentialKind::Cdk, CredentialKind::GithubPat] {
        let (configured, ref last) = meta_by_kind[&kind];
        apply_metadata(settings, kind, configured, last.as_deref());
    }

    Ok(MigrationReport {
        migrated: found.into_iter().map(|(kind, _)| kind).collect(),
    })
}

/// 应用启动时执行迁移并清理历史备份。
///
/// 返回值只用于日志；迁移失败不会阻止应用启动，但不会删除任何旧凭据。
pub fn migrate_legacy_at_startup(
    state: &AppConfigState,
    data_dir: &Path,
) -> Result<MigrationReport, String> {
    let project = state.project_name();
    let migration = state
        .update_config(
            super::config_secrets::Operation::MigrateStored,
            |config| {
                let report = migrate_legacy_config(config, &project, &OsCredentialStore)?;
                let changed = !report.migrated.is_empty();
                Ok((report, changed))
            },
        )
        .inspect(|report| {
            if !report.migrated.is_empty() {
                log::info!(
                    "Credential migration: moved {} legacy secret(s) to OS credential store",
                    report.migrated.len()
                );
            }
        });

    // 无论迁移成功与否都清理历史备份中的旧凭据字段：
    // 备份里残留的明文/密文本身就是泄露面，且不影响失败回滚。
    match scrub_backup_directory(data_dir) {
        Ok(count) if count > 0 => {
            log::info!("Credential migration: scrubbed {count} config backup file(s)");
        }
        Ok(_) => {}
        Err(e) => log::warn!("Credential migration: failed to scrub config backups: {e}"),
    }

    migration
}

fn backup_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("cache").join("config_backup")
}

/// 扫描并脱敏备份目录下所有 JSON 备份。无法解析的文件保持原样。
pub fn scrub_backup_directory(data_dir: &Path) -> Result<usize, String> {
    let rolling = scrub_directory(&backup_dir(data_dir));
    let ai = scrub_directory(&data_dir.join("config").join("ai-backups"));
    Ok(rolling? + ai?)
}

fn scrub_directory(dir: &Path) -> Result<usize, String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(format!("读取备份目录失败：{error}")),
    };

    let mut scrubbed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_symlink() || path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut value) = super::app_config::parse_jsonc(content.trim_start_matches('\u{feff}'))
        else {
            continue;
        };
        if strip_credential_fields(&mut value) == 0
            && serde_json::from_str::<Value>(&content).is_ok()
        {
            continue;
        }
        let Ok(redacted) = serde_json::to_string_pretty(&value) else {
            continue;
        };
        // 使用同目录临时文件 + rename，避免写一半留下损坏备份。
        let tmp = path.with_extension("json.tmp");
        if let Err(error) = std::fs::write(&tmp, redacted) {
            log::warn!("Credential migration: failed to write {:?}: {error}", tmp);
            continue;
        }
        if let Err(error) = std::fs::rename(&tmp, &path) {
            log::warn!(
                "Credential migration: failed to replace {:?}: {error}",
                path
            );
            let _ = std::fs::remove_file(&tmp);
            continue;
        }
        scrubbed += 1;
    }
    Ok(scrubbed)
}

fn metadata_from_config(config: &Value) -> (bool, Option<String>, bool, Option<String>, u32) {
    let settings = mirror_chyan_settings(config);
    let get_bool = |key: &str| {
        settings
            .and_then(|s| s.get(key))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    let get_string = |key: &str| {
        settings
            .and_then(|s| s.get(key))
            .and_then(Value::as_str)
            .map(|v| v.to_string())
    };
    (
        get_bool("cdkConfigured"),
        get_string("cdkLast4"),
        get_bool("githubPatConfigured"),
        get_string("githubPatLast4"),
        settings
            .and_then(|s| s.get("credentialVersion"))
            .and_then(Value::as_u64)
            .map(|v| v as u32)
            .unwrap_or(0),
    )
}

/// 生成凭据状态。以凭据库实际内容为准，元数据仅用于凭据库不可用时的降级展示。
fn status_from_config(
    config: &Value,
    project: &str,
    store: &dyn CredentialStore,
) -> CredentialStatus {
    let (meta_cdk, meta_cdk_last4, meta_pat, meta_pat_last4, version) =
        metadata_from_config(config);
    let legacy_pending = mirror_chyan_settings(config)
        .map(has_legacy_fields)
        .unwrap_or(false);

    let mut errors: Vec<String> = Vec::new();
    let mut read = |kind: CredentialKind| match store.get(&kind.account(project)) {
        Ok(secret) => Ok(secret),
        Err(error) => {
            errors.push(format!("{}：{error}", kind.label()));
            Err(())
        }
    };

    let cdk = read(CredentialKind::Cdk);
    let pat = read(CredentialKind::GithubPat);
    let available = errors.is_empty();

    let (cdk_configured, cdk_last4) = match cdk {
        Ok(Some(secret)) => (true, last4(&secret)),
        Ok(None) => (false, None),
        Err(()) => (meta_cdk, meta_cdk_last4),
    };
    let (pat_configured, pat_last4) = match pat {
        Ok(Some(secret)) => (true, last4(&secret)),
        Ok(None) => (false, None),
        Err(()) => (meta_pat, meta_pat_last4),
    };

    CredentialStatus {
        storage: if available { "os" } else { "unavailable" }.to_string(),
        available,
        cdk_configured,
        cdk_last4,
        github_pat_configured: pat_configured,
        github_pat_last4: pat_last4,
        credential_version: if version == 0 {
            CREDENTIAL_VERSION
        } else {
            version
        },
        legacy_pending,
        error: if errors.is_empty() {
            None
        } else {
            Some(errors.join("；"))
        },
    }
}

/// Rust 侧读取完整凭据（get_credential）的唯一入口。
///
/// 故意不注册为 Tauri IPC 命令：前端只需要“是否已配置/末四位”，
/// 把完整 secret 暴露给 WebView 会重新引入 XSS/扩展窃取风险。
/// GitHub / MirrorChyan 请求由 Rust 在出站前调用本函数取凭据。
pub fn get_credential(
    state: &AppConfigState,
    kind: CredentialKind,
) -> Result<Option<String>, String> {
    let project = state.project_name();
    OsCredentialStore.get(&kind.account(&project))
}

/// 只在“配置里声明过该凭据”时才访问系统凭据库。
///
/// 这样 Linux 没有 Secret Service 时，匿名调用 GitHub API 不会被误伤；
/// 而真正配置过 PAT 的用户会得到明确的凭据库错误，而不是静默降级成匿名请求。
pub fn get_credential_if_configured(
    state: &AppConfigState,
    kind: CredentialKind,
) -> Result<Option<String>, String> {
    let meta_expected = {
        let config = state.config_snapshot()?;
        let Some(settings) = config
            .get("settings")
            .and_then(|s| s.get("mirrorChyan"))
            .and_then(|m| m.as_object())
        else {
            return Ok(None);
        };
        let (configured_key, plain_key, cipher_key, last4_key) = match kind {
            CredentialKind::Cdk => ("cdkConfigured", "cdk", "cdkEncrypted", "cdkLast4"),
            CredentialKind::GithubPat => (
                "githubPatConfigured",
                "githubPat",
                "githubPatEncrypted",
                "githubPatLast4",
            ),
        };
        settings.get(configured_key).and_then(|v| v.as_bool()) == Some(true)
            || settings
                .get(plain_key)
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
            || settings
                .get(cipher_key)
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
            || settings.get(last4_key).and_then(|v| v.as_str()).is_some()
    };

    // 以系统凭据库的实际内容为准，而不是只看配置元数据：
    // 备份会删除 cdkConfigured/githubPatConfigured 等元数据，但系统凭据库里的
    // 凭据仍然存在。若只依赖元数据，恢复备份后虽然凭据还在，却不会被使用。
    match get_credential(state, kind) {
        Ok(Some(secret)) if !secret.trim().is_empty() => Ok(Some(secret)),
        Ok(_) => Ok(None),
        // 凭据库不可用时，只有配置曾声明过凭据才报错；
        // 否则匿名 GitHub 请求不应被 Linux 无 Secret Service 等环境误伤。
        Err(error) if meta_expected => Err(error),
        Err(_) => Ok(None),
    }
}

fn data_dir(state: &AppConfigState) -> Result<PathBuf, String> {
    state.data_dir()
}

fn persist_metadata(
    state: &AppConfigState,
    kind: CredentialKind,
    configured: bool,
    last: Option<&str>,
) -> Result<(), String> {
    state.update_config(
        super::config_secrets::Operation::MigrateStored,
        |config| {
            let settings = ensure_mirror_chyan_settings(config);
            apply_metadata(settings, kind, configured, last);
            Ok(((), true))
        },
    )?;

    let dir = data_dir(state)?;
    if let Err(error) = scrub_backup_directory(&dir) {
        log::warn!("Credential: failed to scrub backups after metadata update: {error}");
    }
    Ok(())
}

fn emit_changed(events: &EventBus) {
    super::utils::emit_config_changed(events);
}

/// 写入/更新凭据（无 Tauri 依赖）。写入后立即回读校验，失败则回滚旧值并报错。
pub fn set_credential_impl(
    events: &EventBus,
    state: &AppConfigState,
    kind: String,
    value: String,
) -> Result<CredentialStatus, String> {
    let kind = CredentialKind::parse(&kind)?;
    let secret = value.trim();
    if secret.is_empty() {
        return Err("凭据内容为空；如需清除请调用清除操作".to_string());
    }

    let project = state.project_name();
    let account = kind.account(&project);
    let previous = OsCredentialStore.get(&account).ok().flatten();

    OsCredentialStore.set(&account, secret)?;
    match OsCredentialStore.get(&account) {
        Ok(Some(stored)) if stored == secret => {}
        Ok(_) => {
            restore_previous(&account, previous.as_deref());
            return Err(format!("{} 写入后回读校验失败", kind.label()));
        }
        Err(error) => {
            restore_previous(&account, previous.as_deref());
            return Err(format!("{} 写入后回读失败：{error}", kind.label()));
        }
    }

    if let Err(error) = persist_metadata(state, kind, true, last4(secret).as_deref()) {
        restore_previous(&account, previous.as_deref());
        return Err(format!(
            "{} 已写入系统凭据库，但配置元数据保存失败，已回滚凭据：{error}",
            kind.label()
        ));
    }

    emit_changed(events);
    Ok(status_from_config(
        &state.config_snapshot()?,
        &project,
        &OsCredentialStore,
    ))
}

/// 删除凭据并清除元数据（无 Tauri 依赖）；删除失败时不修改配置，避免“看起来已清除”。
pub fn delete_credential_impl(
    events: &EventBus,
    state: &AppConfigState,
    kind: String,
) -> Result<CredentialStatus, String> {
    let kind = CredentialKind::parse(&kind)?;
    let project = state.project_name();
    let account = kind.account(&project);
    let previous = OsCredentialStore.get(&account).ok().flatten();

    OsCredentialStore.delete(&account)?;

    if let Err(error) = persist_metadata(state, kind, false, None) {
        if let Some(old) = previous {
            let _ = OsCredentialStore.set(&account, &old);
        }
        return Err(format!(
            "{} 删除后配置元数据保存失败，已尝试恢复凭据：{error}",
            kind.label()
        ));
    }

    emit_changed(events);
    Ok(status_from_config(
        &state.config_snapshot()?,
        &project,
        &OsCredentialStore,
    ))
}

/// 查询凭据状态（无 Tauri 依赖，只返回非敏感元数据）。
pub fn credential_status_impl(state: &AppConfigState) -> Result<CredentialStatus, String> {
    let config = state.config_snapshot()?;
    Ok(status_from_config(
        &config,
        &state.project_name(),
        &OsCredentialStore,
    ))
}

fn restore_previous(account: &str, previous: Option<&str>) {
    match previous {
        Some(old) => {
            if let Err(error) = OsCredentialStore.set(account, old) {
                log::error!("Credential: failed to restore previous secret: {error}");
            }
        }
        None => {
            if let Err(error) = OsCredentialStore.delete(account) {
                log::error!("Credential: failed to delete new secret during rollback: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use super::*;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[derive(Default)]
    struct MemoryStore {
        entries: Mutex<HashMap<String, String>>,
        fail_set: bool,
        fail_get: bool,
        fail_list: bool,
        fail_delete_accounts: Mutex<Vec<String>>,
    }

    impl CredentialStore for MemoryStore {
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            if self.fail_set {
                return Err("测试：凭据库不可用".to_string());
            }
            self.entries
                .lock()
                .unwrap()
                .insert(account.to_string(), secret.to_string());
            Ok(())
        }

        fn get(&self, account: &str) -> Result<Option<String>, String> {
            if self.fail_get {
                return Err("测试：凭据库不可用".to_string());
            }
            Ok(self.entries.lock().unwrap().get(account).cloned())
        }

        fn delete(&self, account: &str) -> Result<(), String> {
            if self
                .fail_delete_accounts
                .lock()
                .unwrap()
                .iter()
                .any(|item| item == account)
            {
                return Err(format!("测试：删除 {account} 失败"));
            }
            self.entries.lock().unwrap().remove(account);
            Ok(())
        }

        fn list_accounts(&self) -> Result<Vec<String>, String> {
            if self.fail_list {
                return Err("测试：列举凭据失败".to_string());
            }
            let mut keys: Vec<String> = self.entries.lock().unwrap().keys().cloned().collect();
            keys.sort();
            Ok(keys)
        }
    }

    #[test]
    fn web_execution_opens_only_matching_saved_tasks() {
        use super::super::config_secrets::{
            open_tasks_with_store, transform_with_store, Operation,
        };
        let store = MemoryStore::default();
        for (entry, field) in [("MXU_LAUNCH", "args"), ("MXU_WEBHOOK", "url")] {
            let option = format!("__{entry}_OPTION__");
            let mut config = json!({"instances":[{"id":"tab","tasks":[{
                "id":"task","taskName":format!("__{entry}__"),
                "optionValues":{(option.clone()):{"values":{(field):"private-value","program":"test"}}}
            }]}]});
            transform_with_store(&store, "default", &mut config, Operation::Seal).unwrap();
            let mut params =
                config["instances"][0]["tasks"][0]["optionValues"][&option]["values"].clone();
            let make_task = |params: &Value| {
                serde_json::from_value(json!({
                "entry":entry,"selected_task_id":"task",
                "pipeline_override":json!([{(entry):{"action":"Custom","custom_action":format!("{entry}_ACTION"),"custom_action_param":params}}]).to_string()
            })).unwrap()
            };
            let mut tasks = [make_task(&params)];
            assert!(
                open_tasks_with_store(&store, "default", &config, "other", &mut tasks).is_err()
            );
            open_tasks_with_store(&store, "default", &config, "tab", &mut tasks).unwrap();
            assert!(tasks[0].pipeline_override.contains("private-value"));
            assert!(!config.to_string().contains("private-value"));
            if entry == "MXU_LAUNCH" {
                params["program"] = json!("other");
                assert!(
                    open_tasks_with_store(
                        &store,
                        "default",
                        &config,
                        "tab",
                        &mut [make_task(&params)]
                    )
                    .is_err()
                );
            }
            params[field] = json!("enc:v2:unrelated");
            assert!(
                open_tasks_with_store(
                    &store,
                    "default",
                    &config,
                    "tab",
                    &mut [make_task(&params)]
                )
                .is_err()
            );
        }
    }

    #[test]
    fn config_secrets_roundtrip_large_templates_and_authenticate_fields() {
        use super::super::config_secrets::{transform_with_store, Operation};
        let store = MemoryStore::default();
        let template = "模板内容".repeat(8192);
        let mut config = json!({
            "settings": {"externalNotification": {"configs": [
                {"id":"c1", "url":"private-url", "body":template, "headers":"private-header"},
                {"id":"q", "appSecret":"private-token", "appId":"public"}
            ]}},
            "instances": [{"preActions":[{"args":"private-args"}], "tasks":[{"optionValues":{
                "__MXU_WEBHOOK_OPTION__":{"values":{"url":"private-webhook"}},
                "__MXU_LAUNCH_OPTION__":{"values":{"args":"private-launch"}}
            }}]}],
            "globalOptionValues":{"input":{"values":{"pin":""}, "encryptedValues":{"pin":"private-pin"}}}
        });
        transform_with_store(&store, "test", &mut config, Operation::Seal).unwrap();
        let sealed = config.clone();
        assert!(!config.to_string().contains("private-"));
        assert!(!config.to_string().contains("模板"));
        assert!(config.to_string().contains("public"));
        assert_eq!(store.entries.lock().unwrap().len(), 1);
        transform_with_store(&store, "test", &mut config, Operation::Seal).unwrap();
        assert_eq!(config, sealed);
        transform_with_store(&store, "test", &mut config, Operation::Open).unwrap();
        assert_eq!(
            config["settings"]["externalNotification"]["configs"][0]["body"],
            template
        );
        assert_eq!(
            config["globalOptionValues"]["input"]["values"]["pin"],
            "private-pin"
        );
        let mut broken = sealed.clone();
        let channel = &mut broken["settings"]["externalNotification"]["configs"][0];
        channel["url"] = channel["body"].clone();
        assert!(transform_with_store(&store, "test", &mut broken, Operation::Open).is_err());
        let missing = MemoryStore::default();
        assert!(
            transform_with_store(&missing, "test", &mut sealed.clone(), Operation::Open).is_err()
        );
        assert!(missing.entries.lock().unwrap().is_empty());

        let legacy = encrypt_legacy("previous", "MXU-INPUT-test-field-pin");
        let mut previous = json!({"field":{"encryptedValues":{"pin":legacy}}});
        transform_with_store(&store, "test", &mut previous, Operation::MigrateStored).unwrap();
        transform_with_store(&store, "test", &mut previous, Operation::Open).unwrap();
        assert_eq!(previous["field"]["values"]["pin"], "previous");
    }

    #[test]
    fn config_secrets_only_require_a_store_for_nonempty_fields() {
        use super::super::config_secrets::{transform_with_store, Operation};
        let store = MemoryStore {
            fail_set: true,
            ..Default::default()
        };
        let mut config = json!({"settings":{
            "runResultWebhook":"enc:v2:invalid",
            "externalNotification":{"delivery":{"enable":true},"configs":[
                {"type":"legacyWebhook","url":"enc:v2:invalid"}
            ]}
        }});
        transform_with_store(&store, "test", &mut config, Operation::Open).unwrap();
        assert_eq!(
            config["settings"]["externalNotification"]["delivery"]["enable"],
            false
        );
        assert!(!config.to_string().contains("invalid"));
        transform_with_store(&store, "test", &mut config, Operation::Seal).unwrap();
        config["settings"]["externalNotification"]["configs"] =
            json!([{"type":"customWebhook","url":"private"}]);
        assert!(transform_with_store(&store, "test", &mut config, Operation::Seal).is_err());
    }

    fn encrypt_legacy(plaintext: &str, key: &str) -> String {
        let key_bytes: Vec<u8> = key.as_bytes().to_vec();
        let bytes: Vec<u8> = plaintext
            .as_bytes()
            .iter()
            .enumerate()
            .map(|(i, byte)| byte ^ key_bytes[i % key_bytes.len()])
            .collect();
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn legacy_decrypt_matches_old_frontend_algorithm() {
        let key = "MXU-CDK-MaaEnd";
        let encrypted = encrypt_legacy("CDK-TEST-1234", key);
        assert_eq!(
            decrypt_legacy_secret(&encrypted, key).unwrap(),
            "CDK-TEST-1234"
        );
        assert!(decrypt_legacy_secret("not-base64!!", key).is_err());
    }

    #[test]
    fn legacy_decrypt_uses_utf8_key_for_non_ascii_project() {
        // 由旧前端 `new TextEncoder().encode('MXU-CDK-测试')` + XOR 生成的固定向量。
        assert_eq!(
            decrypt_legacy_secret("DhweAKXxwMVJIKbZnaZ5", "MXU-CDK-测试").unwrap(),
            "CDK-测试-1234"
        );
    }

    #[test]
    fn migration_moves_both_secrets_and_strips_legacy_fields() {
        let project = "MaaEnd";
        let cdk = "CDK-TEST-1234";
        let pat = "ghp_test_abcd";
        let cdk_encrypted = encrypt_legacy(cdk, &CredentialKind::Cdk.legacy_key(project));
        let mut config = json!({
            "version": "1.0",
            "instances": [],
            "settings": {
                "mirrorChyan": {
                    "cdk": "",
                    "cdkEncrypted": cdk_encrypted,
                    "githubPat": pat,
                    "githubPatEncrypted": "",
                    "channel": "stable"
                }
            }
        });
        let store = MemoryStore::default();

        let report = migrate_legacy_config(&mut config, project, &store).unwrap();
        assert_eq!(
            report.migrated,
            vec![CredentialKind::Cdk, CredentialKind::GithubPat]
        );

        let settings = &config["settings"]["mirrorChyan"];
        assert!(settings.get("cdk").is_none());
        assert!(settings.get("cdkEncrypted").is_none());
        assert!(settings.get("githubPat").is_none());
        assert!(settings.get("githubPatEncrypted").is_none());
        assert_eq!(settings["cdkConfigured"], json!(true));
        assert_eq!(settings["cdkLast4"], json!("1234"));
        assert_eq!(settings["githubPatConfigured"], json!(true));
        assert_eq!(settings["githubPatLast4"], json!("abcd"));
        assert_eq!(settings["credentialStorage"], json!("os"));
        assert_eq!(settings["credentialVersion"], json!(CREDENTIAL_VERSION));

        assert_eq!(
            store
                .get(&CredentialKind::Cdk.account(project))
                .unwrap()
                .as_deref(),
            Some(cdk)
        );
        assert_eq!(
            store
                .get(&CredentialKind::GithubPat.account(project))
                .unwrap()
                .as_deref(),
            Some(pat)
        );
    }

    #[test]
    fn migration_failure_keeps_legacy_fields_and_existing_secret() {
        let project = "MaaEnd";
        let encrypted = encrypt_legacy("CDK-NEW-9999", &CredentialKind::Cdk.legacy_key(project));
        let mut config = json!({
            "settings": {
                "mirrorChyan": { "cdkEncrypted": encrypted, "channel": "stable" }
            }
        });
        let before = config.clone();

        let failing = MemoryStore {
            fail_set: true,
            ..Default::default()
        };
        failing.entries.lock().unwrap().insert(
            CredentialKind::Cdk.account(project),
            "CDK-OLD-0000".to_string(),
        );

        assert!(migrate_legacy_config(&mut config, project, &failing).is_err());
        assert_eq!(config, before);
        assert_eq!(
            failing
                .get(&CredentialKind::Cdk.account(project))
                .unwrap()
                .as_deref(),
            Some("CDK-OLD-0000")
        );
    }

    #[test]
    fn status_reports_last4_and_legacy_pending_without_secret() {
        let project = "MaaEnd";
        let config = json!({
            "settings": {
                "mirrorChyan": {
                    "cdkEncrypted": "abc",
                    "githubPatConfigured": true,
                    "githubPatLast4": "7777"
                }
            }
        });
        let store = MemoryStore::default();
        store
            .set(&CredentialKind::Cdk.account(project), "CDK-SECRET-4321")
            .unwrap();
        store
            .set(
                &CredentialKind::GithubPat.account(project),
                "PAT-SECRET-7777",
            )
            .unwrap();

        let status = status_from_config(&config, project, &store);
        assert!(status.available);
        assert!(status.cdk_configured);
        assert_eq!(status.cdk_last4.as_deref(), Some("4321"));
        assert!(status.github_pat_configured);
        assert_eq!(status.github_pat_last4.as_deref(), Some("7777"));
        assert!(status.legacy_pending);
        assert_eq!(status.storage, "os");

        // 状态对象只能包含“是否配置/末四位”，绝不能包含完整 secret。
        let encoded = serde_json::to_string(&status).unwrap();
        assert!(!encoded.contains("CDK-SECRET"));
        assert!(!encoded.contains("PAT-SECRET"));
    }

    #[test]
    fn status_reports_unavailable_store_without_panicking() {
        let store = MemoryStore {
            fail_get: true,
            ..Default::default()
        };
        let status = status_from_config(&json!({}), "MaaEnd", &store);
        assert!(!status.available);
        assert_eq!(status.storage, "unavailable");
        assert!(status.error.is_some());
        assert!(!status.cdk_configured);
    }

    #[test]
    fn backup_scrub_removes_credentials_but_keeps_other_settings() {
        let dir = std::env::temp_dir().join(format!(
            "mxu-credential-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let backup_dir = dir.join("cache").join("config_backup");
        std::fs::create_dir_all(&backup_dir).unwrap();
        let backup = backup_dir.join("mxu-MaaEnd-20260101-000000.json");
        std::fs::write(
            &backup,
            serde_json::to_string_pretty(&json!({
                "version": "1.0",
                "instances": [],
                "settings": {
                    "theme": "dark",
                    "mirrorChyan": {
                        "cdk": "CDK-PLAIN",
                        "cdkEncrypted": "CDK-CIPHER",
                        "cdkLast4": "1234",
                        "githubPat": "ghp_plain",
                        "githubPatEncrypted": "ghp_cipher",
                        "githubPatLast4": "abcd",
                        "channel": "beta"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let invalid = backup_dir.join("mxu-MaaEnd-20260102-000000.json");
        std::fs::write(&invalid, "{not json").unwrap();

        let ai = dir.join("config/ai-backups");
        std::fs::create_dir_all(&ai).unwrap();
        let snapshot = ai.join("old.json");
        std::fs::write(&snapshot, r#"{"externalNotification":{"configs":[{"body":"enc:v1:old","url":"legacy","appSecret":"secret"}]},"encryptedValues":{"pw":"old","new":"enc:v2:sealed"},"proxy":{"url":"https://user:pass@proxy"}}"#).unwrap();
        let count = scrub_backup_directory(&dir).unwrap();
        assert_eq!(count, 2);
        let clean = std::fs::read_to_string(snapshot).unwrap();
        assert!(clean.contains("enc:v2:sealed"));
        for secret in ["old", "legacy", "secret", "user:pass"] {
            assert!(!clean.contains(secret));
        }

        let sanitized: Value =
            serde_json::from_str(&std::fs::read_to_string(&backup).unwrap()).unwrap();
        let settings = &sanitized["settings"];
        assert_eq!(settings["theme"], json!("dark"));
        assert_eq!(settings["mirrorChyan"]["channel"], json!("beta"));
        for key in [
            "cdk",
            "cdkEncrypted",
            "cdkLast4",
            "githubPat",
            "githubPatEncrypted",
            "githubPatLast4",
        ] {
            assert!(
                settings["mirrorChyan"].get(key).is_none(),
                "{key} should be scrubbed"
            );
        }
        assert_eq!(std::fs::read_to_string(&invalid).unwrap(), "{not json");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_scrub_keeps_empty_sensitive_strings() {
        let mut config = json!({
            "instances": [{
                "preActions": [{ "program": "demo", "args": "" }]
            }],
            "settings": {
                "externalNotification": {
                    "configs": [{ "body": "", "headers": "", "appSecret": "", "url": "" }]
                }
            },
            "globalOptionValues": {
                "input": {
                    "values": { "pin": "" },
                    "encryptedValues": { "pin": "" }
                }
            }
        });

        assert_eq!(strip_credential_fields(&mut config), 0);
        assert_eq!(config["instances"][0]["preActions"][0]["args"], json!(""));
        assert_eq!(
            config["settings"]["externalNotification"]["configs"][0]["body"],
            json!("")
        );
        assert_eq!(
            config["settings"]["externalNotification"]["configs"][0]["headers"],
            json!("")
        );
        assert_eq!(
            config["globalOptionValues"]["input"]["encryptedValues"]["pin"],
            json!("")
        );
    }

    #[test]
    fn short_credentials_do_not_get_last4_metadata() {
        assert_eq!(last4("1234"), None);
        assert_eq!(last4("12345678"), None);
        assert_eq!(last4("123456789").as_deref(), Some("6789"));
    }

    #[test]
    fn short_secret_migration_sets_configured_true_without_last4() {
        let project = "MaaPetit";
        let mut config = json!({
            "settings": {
                "mirrorChyan": {
                    "cdk": "SHORT-8!",
                    "channel": "beta"
                }
            }
        });
        let store = MemoryStore::default();
        let report = migrate_legacy_config(&mut config, project, &store).unwrap();
        assert_eq!(report.migrated, vec![CredentialKind::Cdk]);

        let mirror = &config["settings"]["mirrorChyan"];
        assert_eq!(mirror["cdkConfigured"], true);
        assert!(mirror.get("cdkLast4").is_none());
        assert_eq!(mirror["githubPatConfigured"], false);
        assert!(mirror.get("cdk").is_none());
    }

    #[test]
    fn os_store_roundtrip() {
        let account = format!(
            "test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let service = "com.maapetit.mxu.test";

        if !crate::commands::credential_store::is_available() {
            // 仅在平台确实没有可用凭据库时跳过；Windows/macOS 恒可用，
            // 因此写入失败会直接让测试失败，而不是伪装成通过。
            eprintln!("skip OS credential store test: no available platform store");
            return;
        }
        use crate::commands::credential_store::{
            delete_with_service, get_with_service, list_accounts_with_service, set_with_service,
        };
        struct CleanupGuard<'a> {
            service: &'a str,
            account: &'a str,
        }
        impl Drop for CleanupGuard<'_> {
            fn drop(&mut self) {
                let _ = delete_with_service(self.service, self.account);
            }
        }
        set_with_service(service, &account, "secret-value-1234")
            .expect("OS credential store is available but write failed");
        let _cleanup = CleanupGuard {
            service,
            account: &account,
        };
        assert_eq!(
            get_with_service(service, &account).unwrap().as_deref(),
            Some("secret-value-1234")
        );
        assert!(
            list_accounts_with_service(service)
                .expect("list_accounts failed on the real OS store")
                .contains(&account),
            "written account must be enumerable"
        );
        // Re-writing the same account must not create a duplicate enumeration entry.
        set_with_service(service, &account, "updated-secret-5678")
            .expect("OS credential store is available but overwrite failed");
        let listed = list_accounts_with_service(service).expect("list_accounts failed after rewrite");
        assert_eq!(
            listed.iter().filter(|item| *item == &account).count(),
            1,
            "rewriting one account must not duplicate it"
        );
        delete_with_service(service, &account).unwrap();
        assert_eq!(get_with_service(service, &account).unwrap(), None);
        assert!(
            !list_accounts_with_service(service)
                .expect("list_accounts failed after delete")
                .contains(&account),
            "deleted account must disappear from enumeration"
        );
    }

    #[test]
    fn clear_credentials_for_project_removes_v2_key_and_preserves_other_projects() {
        let store = MemoryStore::default();
        store.set("mirrorchyan-cdk:MaaPetit", "cdk").unwrap();
        store.set("github-pat:MaaPetit", "pat").unwrap();
        store.set("config-v2:MaaPetit", "kek").unwrap();
        store.set("future-kind:MaaPetit", "extra").unwrap();
        store.set("config-v2:OtherProject", "other-kek").unwrap();
        store.set("mirrorchyan-cdk:OtherProject", "other-cdk").unwrap();

        let report = clear_credentials(&store, Some("  MaaPetit ")).unwrap();
        assert_eq!(
            report.enumerated_deleted,
            vec![
                "config-v2:MaaPetit",
                "future-kind:MaaPetit",
                "github-pat:MaaPetit",
                "mirrorchyan-cdk:MaaPetit",
            ]
        );
        assert!(report.fallback_attempted.is_empty());
        assert!(report.failed.is_empty());
        assert_eq!(store.get("config-v2:MaaPetit").unwrap(), None);
        assert_eq!(
            store.get("config-v2:OtherProject").unwrap().as_deref(),
            Some("other-kek")
        );
        assert_eq!(
            store.get("mirrorchyan-cdk:OtherProject").unwrap().as_deref(),
            Some("other-cdk")
        );
    }

    #[test]
    fn clear_credentials_for_project_runs_fallbacks_even_when_list_fails() {
        let store = MemoryStore {
            fail_list: true,
            ..Default::default()
        };
        store.set("mirrorchyan-cdk:MaaPetit", "cdk").unwrap();
        store.set("github-pat:MaaPetit", "pat").unwrap();
        store.set("config-v2:MaaPetit", "kek").unwrap();
        store.set("config-v2:OtherProject", "keep").unwrap();

        let err = clear_credentials(&store, Some("MaaPetit")).unwrap_err();
        assert!(err.contains("list_accounts"));
        assert_eq!(store.get("mirrorchyan-cdk:MaaPetit").unwrap(), None);
        assert_eq!(store.get("github-pat:MaaPetit").unwrap(), None);
        assert_eq!(store.get("config-v2:MaaPetit").unwrap(), None);
        assert_eq!(
            store.get("config-v2:OtherProject").unwrap().as_deref(),
            Some("keep")
        );
    }

    #[test]
    fn clear_credentials_all_continues_past_single_failure() {
        let store = MemoryStore::default();
        store.set("a:MaaPetit", "1").unwrap();
        store.set("b:MaaPetit", "2").unwrap();
        store.set("c:Other", "3").unwrap();
        store
            .fail_delete_accounts
            .lock()
            .unwrap()
            .push("b:MaaPetit".to_string());

        let err = clear_credentials(&store, None).unwrap_err();
        assert!(err.contains("b:MaaPetit"));
        assert_eq!(store.get("a:MaaPetit").unwrap(), None);
        assert_eq!(store.get("b:MaaPetit").unwrap().as_deref(), Some("2"));
        assert_eq!(store.get("c:Other").unwrap(), None);
    }
}
