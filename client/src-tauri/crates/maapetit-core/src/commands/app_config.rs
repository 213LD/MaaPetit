//! 应用配置状态
//!
//! 为 HTTP 服务器提供 interface.json 和配置文件的内存缓存，
//! 与现有 MaaState 并列，由 `app.manage()` 注入。

use chrono::{Local, NaiveDateTime};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::events::EventBus;

use super::credential_store::OsCredentialStore;

/// 备份目录（位于 `{data_path}/cache/` 下）
const BACKUP_SUBDIR: &str = "config_backup";
/// 备份文件名与 `.corrupt-` 后缀共用的时间戳格式
const BACKUP_TIMESTAMP_FORMAT: &str = "%Y%m%d-%H%M%S";
/// 滚动备份最小间隔：距上一份备份不足 1 天则跳过本次备份
const BACKUP_MIN_INTERVAL_SECS: i64 = 24 * 60 * 60;
/// 备份池保留份数。
///
/// 按份数而非天数裁剪：按天数会在长期不使用后把备份池清空到 0 份，
/// 而自愈完全依赖这个池里还有候选可用。
const BACKUP_KEEP_COUNT: usize = 10;

/// 配置损坏自愈的结果类型
#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConfigRecoveryKind {
    /// 已从某份备份恢复
    Restored,
    /// 没有可用备份，已重置为默认配置
    Reset,
}

/// 配置损坏后的自愈结果，供前端提示用户
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigRecoveryNotice {
    pub kind: ConfigRecoveryKind,
    /// kind 为 Restored 时，被采用的那份备份的时间（用于展示）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_time: Option<String>,
}

/// 应用配置状态（供 HTTP server 使用）
#[derive(Default)]
pub struct AppConfigState {
    write_lock: Mutex<()>,
    save_blocked: std::sync::atomic::AtomicBool,
    /// 已加载（含 import 合并、注释剥离）的 interface.json 内容
    project_interface: Mutex<Option<serde_json::Value>>,
    /// 翻译文件内容 (lang -> translations map)
    translations: Mutex<HashMap<String, serde_json::Value>>,
    /// exe 目录（基础路径，用于解析资源相对路径）
    base_path: Mutex<String>,
    /// 数据目录（配置文件存放位置）
    data_path: Mutex<String>,
    /// 项目名称（来自 interface.json 的 "name" 字段）
    project_name: Mutex<Option<String>>,
    /// 当前 MXU 配置（原始 JSON，启动时从磁盘加载，变更时写回）
    config: Mutex<serde_json::Value>,
    /// 配置损坏自愈的结果，等前端取走后清空
    recovery_notice: Mutex<Option<ConfigRecoveryNotice>>,
    /// 下一次允许尝试滚动备份的时刻，仅作为廉价的提前返回缓存
    next_backup_allowed_at: Mutex<Option<NaiveDateTime>>,
}

impl AppConfigState {
    /// 项目名（来自 interface.json）。缺失时回退到 default，保证账户名稳定。
    pub fn project_name(&self) -> String {
        self.project_name
            .lock()
            .ok()
            .and_then(|value| value.clone())
            .unwrap_or_else(|| "default".to_string())
    }

    /// 已加载的项目名（trim 后非空）；缺失时返回 None，绝不回退 default。
    pub fn loaded_project_name(&self) -> Option<String> {
        self.project_name.lock().ok().and_then(|value| value.clone())
    }

    /// 当前配置的只读快照。
    pub fn config_snapshot(&self) -> Result<serde_json::Value, String> {
        self.config
            .lock()
            .map(|config| config.clone())
            .map_err(|_| "读取配置锁失败".to_string())
    }

    /// 已加载 interface 的只读快照。
    pub fn interface_snapshot(&self) -> Result<Option<serde_json::Value>, String> {
        self.project_interface
            .lock()
            .map(|interface| interface.clone())
            .map_err(|_| "读取 interface 状态失败".to_string())
    }

    /// 已加载翻译文件的只读快照。
    pub fn translations_snapshot(&self) -> Result<HashMap<String, serde_json::Value>, String> {
        self.translations
            .lock()
            .map(|translations| translations.clone())
            .map_err(|_| "读取翻译状态失败".to_string())
    }

    /// 资源基础目录快照。
    pub fn base_path(&self) -> Result<String, String> {
        self.base_path
            .lock()
            .map(|path| path.clone())
            .map_err(|_| "读取基础路径失败".to_string())
    }

    /// 配置数据目录原始值快照。
    pub fn data_path(&self) -> Result<String, String> {
        let path = self
            .data_path
            .lock()
            .map_err(|_| "读取数据目录锁失败".to_string())?
            .clone();
        Ok(path)
    }

    /// 配置数据目录快照。
    pub fn data_dir(&self) -> Result<PathBuf, String> {
        let path = self.data_path()?;
        if path.is_empty() {
            return Err("数据目录未初始化".to_string());
        }
        Ok(PathBuf::from(path))
    }

    /// 取走配置自愈通知。
    pub fn take_recovery_notice(&self) -> Result<Option<ConfigRecoveryNotice>, String> {
        self.recovery_notice
            .lock()
            .map_err(|error| error.to_string())
            .map(|mut notice| notice.take())
    }

    /// 持锁提交配置，供桌面端和其他核心模块使用。
    fn save_config(
        &self,
        config: serde_json::Value,
        operation: super::config_secrets::Operation,
    ) -> Result<(), String> {
        let _guard = self.write_lock.lock().map_err(|e| e.to_string())?;
        self.save_config_locked(config, operation)
    }

    /// 原子读取、修改、保存配置；`changed` 为 false 时不写盘。
    pub fn update_config<T>(
        &self,
        operation: super::config_secrets::Operation,
        update: impl FnOnce(&mut serde_json::Value) -> Result<(T, bool), String>,
    ) -> Result<T, String> {
        let _guard = self.write_lock.lock().map_err(|e| e.to_string())?;
        let mut config = self.config.lock().map_err(|e| e.to_string())?.clone();
        let (result, changed) = update(&mut config)?;
        if changed {
            self.save_config_locked(config, operation)?;
        }
        Ok(result)
    }

    /// 在系统凭据库边界打开或封装配置中的敏感字段。
    pub fn transform_config(
        &self,
        mut config: serde_json::Value,
        operation: super::config_secrets::Operation,
    ) -> Result<serde_json::Value, String> {
        super::config_secrets::transform_with_store(
            &OsCredentialStore,
            &self.project_name(),
            &mut config,
            operation,
        )?;
        Ok(config)
    }

    /// 从 exe 目录加载 interface.json（含 import 处理）及翻译文件，写入内存
    pub fn load_interface(&self, exe_dir: &Path) {
        let interface_path = exe_dir.join("interface.json");

        if !interface_path.exists() {
            log::warn!(
                "AppConfigState: interface.json not found at {:?}",
                interface_path
            );
            return;
        }

        let content = match std::fs::read_to_string(&interface_path) {
            Ok(c) => c,
            Err(e) => {
                log::error!("AppConfigState: failed to read interface.json: {}", e);
                return;
            }
        };

        let mut interface: serde_json::Value = match parse_jsonc(&content) {
            Ok(v) => v,
            Err(e) => {
                log::error!("AppConfigState: failed to parse interface.json: {}", e);
                return;
            }
        };

        // 提取项目名称（去除首尾空白并过滤空串）
        let project_name = extract_project_name(&interface);
        log::info!(
            "AppConfigState: loaded interface for project: {:?}",
            project_name
        );

        // 处理 import 字段（将额外文件合并到主 interface）
        process_imports(&mut interface, exe_dir);

        // 加载翻译文件
        let translations = load_translations(&interface, exe_dir);

        *self.project_interface.lock().unwrap() = Some(interface);
        *self.translations.lock().unwrap() = translations;
        *self.project_name.lock().unwrap() = project_name;
        *self.base_path.lock().unwrap() = exe_dir.to_string_lossy().to_string();
    }

    /// 从数据目录加载配置文件，写入内存
    pub fn load_config(&self, data_dir: &Path) {
        *self.data_path.lock().unwrap() = data_dir.to_string_lossy().to_string();

        let project_name = self.project_name.lock().unwrap().clone();
        let config_filename = make_config_filename(project_name.as_deref());
        let config_path = data_dir.join("config").join(&config_filename);

        if config_path.exists() {
            match std::fs::read_to_string(&config_path) {
                Ok(content) => {
                    if is_corrupt_content(&content) {
                        log::error!("AppConfigState: config is corrupt (empty or all-NUL bytes)");
                    } else {
                        match parse_jsonc(&content) {
                            Ok(mut config) if is_valid_mxu_config(&config) => {
                                if self.transform_config(
                                    config.clone(),
                                    super::config_secrets::Operation::Open,
                                )
                                .is_err()
                                {
                                    self.save_blocked
                                        .store(true, std::sync::atomic::Ordering::Release);
                                }
                                if super::config_secrets::remove_legacy_webhooks(&mut config) > 0 {
                                    if let Err(error) = serde_json::to_string_pretty(&config)
                                        .map_err(|error| error.to_string())
                                        .and_then(|json| atomic_write_config(&config_path, &json))
                                    {
                                        log::warn!(
                                            "Failed to persist retired Webhook removal: {error}"
                                        );
                                    }
                                }
                                log::info!("AppConfigState: config loaded from {:?}", config_path);
                                *self.config.lock().unwrap() = config;
                                return;
                            }
                            Ok(_) => {
                                log::error!("AppConfigState: config structure is invalid");
                            }
                            Err(e) => {
                                log::error!("AppConfigState: failed to parse config: {}", e);
                            }
                        }
                    }
                }
                Err(e) => {
                    log::error!("AppConfigState: failed to read config: {}", e);
                }
            }

            // 文件存在但不可用：尝试从备份自愈。
            // 文件不存在时不做恢复，那是全新安装或用户主动移走了配置。
            if let Some(recovered) =
                self.try_recover_config(data_dir, &config_filename, &config_path)
            {
                *self.config.lock().unwrap() = recovered;
                return;
            }
        } else {
            log::info!(
                "AppConfigState: config file not found at {:?}, using default",
                config_path
            );
        }

        // 默认配置（第一次使用时）
        *self.config.lock().unwrap() = default_config();
    }

    /// 配置损坏时尝试从备份池恢复，成功返回恢复出的配置。
    ///
    /// 按时间从新到旧逐个校验，取第一份有效的。必须能继续往前退——同一次崩溃很可能
    /// 把最新那份备份也一起打成全零。
    fn try_recover_config(
        &self,
        data_path: &Path,
        config_filename: &str,
        config_path: &Path,
    ) -> Option<serde_json::Value> {
        let preserve_corrupt = |reset: bool| {
            // 保留损坏文件，便于事后排查与提 issue
            if config_path.exists() {
                let corrupt_path = config_path.with_file_name(format!(
                    "{}.corrupt-{}",
                    config_filename,
                    Local::now().format(BACKUP_TIMESTAMP_FORMAT)
                ));
                let result = if reset {
                    std::fs::rename(config_path, &corrupt_path)
                } else {
                    std::fs::copy(config_path, &corrupt_path).map(|_| ())
                };
                match result {
                    Ok(()) => {
                        log::warn!("AppConfigState: kept corrupt config at {:?}", corrupt_path)
                    }
                    Err(e) => log::warn!("AppConfigState: failed to keep corrupt config: {}", e),
                }
            }

            prune_corrupt_files(data_path, config_filename);
        };
        let mut rejected = false;
        for backup in list_backups_newest_first(data_path, config_filename) {
            let content = match std::fs::read_to_string(&backup.path) {
                Ok(c) => c,
                Err(e) => {
                    log::warn!(
                        "AppConfigState: backup {} unreadable, trying an older one: {}",
                        backup.name,
                        e
                    );
                    continue;
                }
            };

            if is_corrupt_content(&content) {
                log::warn!(
                    "AppConfigState: backup {} is corrupt, trying an older one",
                    backup.name
                );
                continue;
            }

            let mut parsed = match serde_json::from_str::<serde_json::Value>(&content) {
                Ok(v) if is_valid_mxu_config(&v) => v,
                _ => {
                    log::warn!(
                        "AppConfigState: backup {} is invalid, trying an older one",
                        backup.name
                    );
                    continue;
                }
            };

            super::config_secrets::remove_legacy_webhooks(&mut parsed);
            // 仅验证副本。写回磁盘和缓存的仍是密文。
            if let Err(error) = self.transform_config(
                parsed.clone(),
                super::config_secrets::Operation::Open,
            ) {
                rejected = true;
                if error != super::config_secrets::INVALID {
                    break;
                }
                continue;
            }
            let content = serde_json::to_string_pretty(&parsed).ok()?;
            preserve_corrupt(false);
            if let Err(e) = atomic_write_config(config_path, &content) {
                log::error!("AppConfigState: failed to restore config to disk: {}", e);
                self.save_blocked
                    .store(true, std::sync::atomic::Ordering::Release);
                return None;
            }

            *self.recovery_notice.lock().unwrap() = Some(ConfigRecoveryNotice {
                kind: ConfigRecoveryKind::Restored,
                backup_time: Some(format_backup_display_time(backup.time)),
            });
            log::info!(
                "AppConfigState: config restored from backup {}",
                backup.name
            );
            return Some(parsed);
        }

        if rejected {
            self.save_blocked
                .store(true, std::sync::atomic::Ordering::Release);
            log::error!("Cannot authenticate config backups, preserving original file");
            return None;
        }
        preserve_corrupt(true);
        *self.recovery_notice.lock().unwrap() = Some(ConfigRecoveryNotice {
            kind: ConfigRecoveryKind::Reset,
            backup_time: None,
        });
        log::error!("AppConfigState: no usable backup, config will be reset to default");
        None
    }

    /// 滚动备份：把磁盘上的当前配置（即上一代内容）复制进备份池。
    ///
    /// 备份旧文件而不是即将写入的新内容——旧文件写入更早、数据大概率已经落盘，
    /// 拿来当备份更可靠。当前文件本身已损坏时跳过，避免把损坏内容灌进备份池。
    ///
    /// 间隔的权威来源是备份目录里最新那份的文件名时间戳。只靠内存变量的话每次启动
    /// 都会归零，用户一天开关几次程序就会各备份一次，1 天的间隔约束等于失效。
    fn rolling_backup(&self, data_path: &Path, config_filename: &str, config_path: &Path) {
        let now = Local::now().naive_local();
        let interval = chrono::Duration::seconds(BACKUP_MIN_INTERVAL_SECS);

        if let Some(allowed_at) = *self.next_backup_allowed_at.lock().unwrap() {
            if now < allowed_at {
                return;
            }
        }

        let backups = list_backups_newest_first(data_path, config_filename);
        let newest = backups.first();

        if let Some(newest) = newest {
            if now.signed_duration_since(newest.time) < interval {
                *self.next_backup_allowed_at.lock().unwrap() = Some(newest.time + interval);
                return;
            }
        }

        // 还没有配置文件可备份
        let Ok(content) = std::fs::read_to_string(config_path) else {
            return;
        };

        let usable = !is_corrupt_content(&content)
            && serde_json::from_str::<serde_json::Value>(&content)
                .map(|v| is_valid_mxu_config(&v))
                .unwrap_or(false);
        if !usable {
            log::warn!("AppConfigState: current config is unusable, skipping rolling backup");
            return;
        }

        // 与最新一份备份内容相同时没有备份价值；推迟下次尝试，避免每次保存都重复读盘
        if let Some(newest) = newest {
            if std::fs::read_to_string(&newest.path).ok().as_deref() == Some(content.as_str()) {
                *self.next_backup_allowed_at.lock().unwrap() = Some(now + interval);
                return;
            }
        }

        match write_backup(data_path, config_filename, &content) {
            Ok(name) => {
                *self.next_backup_allowed_at.lock().unwrap() = Some(now + interval);
                log::info!("AppConfigState: rolling backup written {}", name);
                prune_backups(data_path, config_filename);
            }
            Err(e) => {
                log::warn!(
                    "AppConfigState: rolling backup failed (save continues): {}",
                    e
                );
            }
        }
    }

    // WebUI 无权修改桌面通知。读取最新通知与写盘必须持有同一把锁。
    pub fn save_web_config(&self, mut config: serde_json::Value) -> Result<(), String> {
        let _guard = self.write_lock.lock().map_err(|e| e.to_string())?;
        let settings = config["settings"].as_object_mut().ok_or("配置格式错误")?;
        settings.remove("externalNotification");
        settings.remove("runResultWebhook");
        if let Some(value) =
            self.config.lock().map_err(|e| e.to_string())?["settings"].get("externalNotification")
        {
            settings.insert("externalNotification".into(), value.clone());
        }
        self.save_config_locked(config, super::config_secrets::Operation::Seal)
    }

    /// 调用方持有 write_lock，直到磁盘与内存都更新完成。
    fn save_config_locked(
        &self,
        config: serde_json::Value,
        operation: super::config_secrets::Operation,
    ) -> Result<(), String> {
        if self.save_blocked.load(std::sync::atomic::Ordering::Acquire) {
            return Err(super::config_secrets::INVALID.into());
        }
        let config = self.transform_config(config, operation)?;
        let data_path = self.data_path.lock().unwrap().clone();
        if data_path.is_empty() {
            return Err("数据路径未初始化".to_string());
        }

        let project_name = self.project_name.lock().unwrap().clone();
        let config_filename = make_config_filename(project_name.as_deref());
        let config_dir = Path::new(&data_path).join("config");

        if !config_dir.exists() {
            std::fs::create_dir_all(&config_dir).map_err(|e| format!("创建配置目录失败: {}", e))?;
        }

        let config_path = config_dir.join(&config_filename);

        // 防止空实例列表覆盖已有非空配置（与前端 configService.ts 保持一致）
        let new_instances_empty = config
            .get("instances")
            .and_then(|v| v.as_array())
            .map(|a| a.is_empty())
            .unwrap_or(true);

        if new_instances_empty && config_path.exists() {
            let content = std::fs::read_to_string(&config_path).map_err(|e| e.to_string())?;
            let existing = parse_jsonc(&content).map_err(|e| e.to_string())?;
            if existing["instances"]
                .as_array()
                .is_none_or(|items| !items.is_empty())
            {
                return Err("拒绝用空实例列表覆盖已有配置".to_string());
            }
        }

        // 滚动备份：把磁盘上的上一代配置存进备份池。
        // 内含 1 天间隔判定，绝大多数保存会在这里直接返回。
        self.rolling_backup(Path::new(&data_path), &config_filename, &config_path);

        let content =
            serde_json::to_string_pretty(&config).map_err(|e| format!("序列化配置失败: {}", e))?;

        atomic_write_config(&config_path, &content)?;

        *self.config.lock().unwrap() = config;
        log::debug!("AppConfigState: config saved to {:?}", config_path);
        Ok(())
    }
}

// ============================================================================
// 核心命令实现（无 Tauri 依赖）
// ============================================================================

/// 桌面端提交配置并通知其他客户端
///
/// 更新 `AppConfigState` 内存缓存，并通过统一事件总线广播 `ConfigChanged`，
/// 使所有其他客户端（浏览器 WebUI 和 Tauri 桌面端）重新拉取最新配置。
/// 各端需配合 `consumeSelfSave` 跳过自身触发的通知。
pub fn save_desktop_config_impl(
    events: &EventBus,
    state: &AppConfigState,
    config: serde_json::Value,
) -> Result<(), String> {
    state.save_config(config, super::config_secrets::Operation::Seal)?;

    super::utils::emit_config_changed(events);

    Ok(())
}

/// 取走并清空配置自愈通知（前端启动时调用一次）
pub fn take_config_recovery_notice_impl(
    state: &AppConfigState,
) -> Result<Option<ConfigRecoveryNotice>, String> {
    state.take_recovery_notice()
}

// ============================================================================
// 内部辅助函数
// ============================================================================

/// 原子写入配置文件：先写到临时文件并落盘，再 rename 覆盖正式文件。
/// 与前端 configService.ts 保持一致，避免进程在写入中途被杀时把配置文件截断为 0 字节。
fn atomic_write_config(config_path: &Path, content: &str) -> Result<(), String> {
    super::utils::write_atomic(config_path, content).map_err(|e| format!("写入配置文件失败: {}", e))
}

fn default_config() -> serde_json::Value {
    serde_json::json!({
        "version": "1.0",
        "instances": [],
        "settings": {
            "theme": "system",
            "language": "system"
        }
    })
}

/// 判断读到的配置内容是否已损坏。
///
/// 断电 / 蓝屏后 NTFS 会保留文件长度但把数据读成全 0（文件大小走 journal 落了盘，
/// 数据没落盘）。NUL 是合法 UTF-8，`read_to_string` 不会失败，所以这种「等长全零」
/// 必须显式识别出来。空文件同样视为损坏。
fn is_corrupt_content(content: &str) -> bool {
    content.chars().all(|c| c == '\0' || c.is_whitespace())
}

/// 判断 JSON 是否是结构上可用的 MXU 配置（与前端 `isValidMxuConfig` 保持一致）
fn is_valid_mxu_config(value: &serde_json::Value) -> bool {
    value.get("version").and_then(|v| v.as_str()).is_some()
        && value.get("instances").and_then(|v| v.as_array()).is_some()
        && value.get("settings").and_then(|v| v.as_object()).is_some()
}

struct BackupEntry {
    name: String,
    path: PathBuf,
    time: NaiveDateTime,
}

fn backup_dir(data_path: &Path) -> PathBuf {
    data_path.join("cache").join(BACKUP_SUBDIR)
}

/// 备份文件名前缀，例如 `mxu-MaaEnd-`
fn make_backup_prefix(config_filename: &str) -> String {
    format!(
        "{}-",
        config_filename
            .strip_suffix(".json")
            .unwrap_or(config_filename)
    )
}

fn parse_backup_timestamp(filename: &str, prefix: &str) -> Option<NaiveDateTime> {
    let stem = filename.strip_prefix(prefix)?.strip_suffix(".json")?;
    NaiveDateTime::parse_from_str(stem, BACKUP_TIMESTAMP_FORMAT).ok()
}

/// 供前端展示的备份时间
fn format_backup_display_time(time: NaiveDateTime) -> String {
    time.format("%Y-%m-%d %H:%M").to_string()
}

/// 列出该项目的所有备份，按时间从新到旧排序
fn list_backups_newest_first(data_path: &Path, config_filename: &str) -> Vec<BackupEntry> {
    let dir = backup_dir(data_path);
    let prefix = make_backup_prefix(config_filename);

    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };

    let mut backups: Vec<BackupEntry> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let time = parse_backup_timestamp(&name, &prefix)?;
            Some(BackupEntry {
                path: dir.join(&name),
                name,
                time,
            })
        })
        .collect();

    backups.sort_by_key(|b| std::cmp::Reverse(b.time));
    backups
}

/// 把内容写入备份池，返回备份文件名。
///
/// 备份是凭据泄露的高风险路径：写入前统一删除 CDK/PAT 明文、密文与末四位元数据，
/// 恢复配置时不会把旧凭据重新带回配置文件。
fn write_backup(
    data_path: &Path,
    config_filename: &str,
    content: &str,
) -> Result<String, std::io::Error> {
    let dir = backup_dir(data_path);
    std::fs::create_dir_all(&dir)?;

    let name = format!(
        "{}{}.json",
        make_backup_prefix(config_filename),
        Local::now().format(BACKUP_TIMESTAMP_FORMAT)
    );
    std::fs::write(dir.join(&name), sanitize_backup_content(content)?)?;
    Ok(name)
}

fn sanitize_backup_content(content: &str) -> std::io::Result<String> {
    let mut value = parse_jsonc(content)?;
    super::credential::strip_credential_fields(&mut value);
    Ok(serde_json::to_string_pretty(&value)?)
}

/// 按份数裁剪备份池，只保留最近 `BACKUP_KEEP_COUNT` 份
fn prune_backups(data_path: &Path, config_filename: &str) {
    let backups = list_backups_newest_first(data_path, config_filename);
    for stale in backups.iter().skip(BACKUP_KEEP_COUNT) {
        match std::fs::remove_file(&stale.path) {
            Ok(()) => log::info!("AppConfigState: removed old backup {}", stale.name),
            Err(e) => log::warn!(
                "AppConfigState: failed to remove old backup {}: {}",
                stale.name,
                e
            ),
        }
    }
}

fn prune_corrupt_files(data_path: &Path, config_filename: &str) {
    let prefix = format!("{config_filename}.corrupt-");
    let Ok(entries) = std::fs::read_dir(data_path.join("config")) else {
        return;
    };
    let mut files: Vec<_> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix(&prefix))
                .is_some_and(|suffix| {
                    NaiveDateTime::parse_from_str(suffix, BACKUP_TIMESTAMP_FORMAT).is_ok()
                })
        })
        .collect();
    files.sort_unstable();
    for old in files.iter().rev().skip(3) {
        if let Err(error) = std::fs::remove_file(old) {
            log::warn!("Failed to prune corrupt config: {error}");
        }
    }
}

fn make_config_filename(project_name: Option<&str>) -> String {
    match project_name {
        Some(name) => {
            let sanitized: String = name
                .chars()
                .map(|c| {
                    if c == '/' || c == '\\' || c == '.' || c == ':' {
                        '_'
                    } else {
                        c
                    }
                })
                .collect();
            format!("mxu-{}.json", sanitized)
        }
        None => "mxu.json".to_string(),
    }
}

/// 加载 interface.json 中声明的翻译文件
fn load_translations(
    interface: &serde_json::Value,
    base_dir: &Path,
) -> HashMap<String, serde_json::Value> {
    let mut translations = HashMap::new();

    let languages = match interface.get("languages").and_then(|v| v.as_object()) {
        Some(l) => l.clone(),
        None => return translations,
    };

    for (lang, rel_path) in &languages {
        let rel_path_str = match rel_path.as_str() {
            Some(s) => s,
            None => continue,
        };
        let lang_path = base_dir.join(rel_path_str);
        if lang_path.exists() {
            match std::fs::read_to_string(&lang_path) {
                Ok(content) => match parse_jsonc(&content) {
                    Ok(value) => {
                        translations.insert(lang.clone(), value);
                    }
                    Err(e) => {
                        log::warn!("AppConfigState: parse translation [{}] failed: {}", lang, e);
                    }
                },
                Err(e) => {
                    log::warn!("AppConfigState: read translation [{}] failed: {}", lang, e);
                }
            }
        }
    }

    translations
}

/// 处理 interface.json 中的 `import` 字段，将额外文件合并到主 interface
fn process_imports(interface: &mut serde_json::Value, base_dir: &Path) {
    let imports: Vec<String> = match interface.get("import").and_then(|v| v.as_array()) {
        Some(arr) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        None => return,
    };

    for rel_path in &imports {
        let full_path = base_dir.join(rel_path);
        match std::fs::read_to_string(&full_path) {
            Ok(content) => match parse_jsonc(&content) {
                Ok(imported) => {
                    merge_imported(interface, &imported);
                    log::info!("AppConfigState: merged import {:?}", rel_path);
                }
                Err(e) => {
                    log::warn!("AppConfigState: parse import {:?} failed: {}", rel_path, e);
                }
            },
            Err(e) => {
                log::warn!("AppConfigState: read import {:?} failed: {}", rel_path, e);
            }
        }
    }
}

/// 将导入的内容合并到主 interface（与 interfaceLoader.ts 的 mergeImported 行为一致）
fn merge_imported(interface: &mut serde_json::Value, imported: &serde_json::Value) {
    // 合并 task 数组（追加到末尾）
    if let Some(tasks) = imported.get("task").and_then(|v| v.as_array()) {
        if let Some(arr) = interface.get_mut("task").and_then(|v| v.as_array_mut()) {
            arr.extend(tasks.iter().cloned());
        } else {
            interface["task"] = serde_json::Value::Array(tasks.to_vec());
        }
    }

    // 合并 option 对象（后导入覆盖先导入）
    if let Some(options) = imported.get("option").and_then(|v| v.as_object()) {
        if let Some(main_opts) = interface.get_mut("option").and_then(|v| v.as_object_mut()) {
            for (k, v) in options {
                main_opts.insert(k.clone(), v.clone());
            }
        } else {
            interface["option"] = imported["option"].clone();
        }
    }

    // 合并 preset 数组（追加到末尾）
    if let Some(presets) = imported.get("preset").and_then(|v| v.as_array()) {
        if let Some(arr) = interface.get_mut("preset").and_then(|v| v.as_array_mut()) {
            arr.extend(presets.iter().cloned());
        } else {
            interface["preset"] = serde_json::Value::Array(presets.to_vec());
        }
    }

    // MXU 扩展：合并 setting 数组（追加到末尾，保持导入顺序）
    if let Some(settings) = imported.get("setting").and_then(|v| v.as_array()) {
        if let Some(arr) = interface.get_mut("setting").and_then(|v| v.as_array_mut()) {
            arr.extend(settings.iter().cloned());
        } else {
            interface["setting"] = serde_json::Value::Array(settings.to_vec());
        }
    }

    // 合并 group 数组（按 name 去重，先定义优先）
    if let Some(groups) = imported.get("group").and_then(|v| v.as_array()) {
        let existing_names: std::collections::HashSet<String> = interface
            .get("group")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|g| {
                        g.get("name")
                            .and_then(|n| n.as_str())
                            .map(|s| s.to_string())
                    })
                    .collect()
            })
            .unwrap_or_default();

        let new_groups: Vec<serde_json::Value> = groups
            .iter()
            .filter(|g| {
                !g.get("name")
                    .and_then(|n| n.as_str())
                    .map(|name| existing_names.contains(name))
                    .unwrap_or(false)
            })
            .cloned()
            .collect();

        if !new_groups.is_empty() {
            if let Some(arr) = interface.get_mut("group").and_then(|v| v.as_array_mut()) {
                arr.extend(new_groups);
            } else {
                interface["group"] = serde_json::Value::Array(new_groups);
            }
        }
    }

    // v2.7.0: 合并 pretask（单对象视为一项，按导入顺序追加为有序列表）
    let imported_pretasks = normalize_external_task(imported.get("pretask"));
    if !imported_pretasks.is_empty() {
        let mut merged = normalize_external_task(interface.get("pretask"));
        merged.extend(imported_pretasks);
        interface["pretask"] = serde_json::Value::Array(merged);
    }
}

/// 将 pretask 字段（单对象或数组）标准化为 Vec，未定义则返回空 Vec。
fn normalize_external_task(value: Option<&serde_json::Value>) -> Vec<serde_json::Value> {
    match value {
        Some(serde_json::Value::Array(arr)) => arr.clone(),
        Some(v) if v.is_object() => vec![v.clone()],
        _ => Vec::new(),
    }
}

/// 解析 JSONC（带注释的 JSON），去除 `//` 和 `/* */` 注释后用 serde_json 解析
pub fn parse_jsonc(content: &str) -> Result<serde_json::Value, serde_json::Error> {
    let stripped = strip_jsonc_comments(content);
    serde_json::from_str(&stripped)
}

/// 去除 JSONC 中的注释，保留字符串内的斜杠字符
fn strip_jsonc_comments(content: &str) -> String {
    let mut result = String::with_capacity(content.len());
    let mut chars = content.chars().peekable();
    let mut in_string = false;
    let mut escape_next = false;

    while let Some(ch) = chars.next() {
        if escape_next {
            result.push(ch);
            escape_next = false;
            continue;
        }

        if in_string {
            match ch {
                '\\' => {
                    result.push(ch);
                    escape_next = true;
                }
                '"' => {
                    result.push(ch);
                    in_string = false;
                }
                _ => result.push(ch),
            }
            continue;
        }

        match ch {
            '"' => {
                result.push(ch);
                in_string = true;
            }
            '/' => match chars.peek() {
                Some('/') => {
                    chars.next(); // consume second '/'
                    for c in chars.by_ref() {
                        if c == '\n' {
                            result.push('\n');
                            break;
                        }
                    }
                }
                Some('*') => {
                    chars.next(); // consume '*'
                    loop {
                        match chars.next() {
                            Some('*') if chars.peek() == Some(&'/') => {
                                chars.next(); // consume '/'
                                break;
                            }
                            None => break,
                            _ => {}
                        }
                    }
                }
                _ => result.push(ch),
            },
            _ => result.push(ch),
        }
    }

    result
}

#[cfg(test)]
mod backup_sanitize_tests {
    use super::*;

    #[test]
    fn recovery_authenticates_before_replacing_and_web_preserves_desktop_settings() {
        let dir = std::env::temp_dir().join(format!(
            "mxu-recovery-{}-{}",
            std::process::id(),
            Local::now().timestamp_nanos_opt().unwrap()
        ));
        let path = dir.join("config/mxu.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::create_dir_all(backup_dir(&dir)).unwrap();
        std::fs::write(&path, "broken").unwrap();
        let mut invalid = default_config();
        invalid["settings"]["externalNotification"] =
            serde_json::json!({"configs":[{"url":"enc:v2:broken!"}]});
        std::fs::write(
            backup_dir(&dir).join("mxu-20250102-000000.json"),
            invalid.to_string(),
        )
        .unwrap();
        let state = AppConfigState::default();
        state.load_config(&dir);
        assert!(state.save_web_config(default_config()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "broken");

        let mut valid = default_config();
        valid["settings"]["theme"] = serde_json::json!("dark");
        std::fs::write(
            backup_dir(&dir).join("mxu-20250101-000000.json"),
            valid.to_string(),
        )
        .unwrap();
        let state = AppConfigState::default();
        state.load_config(&dir);
        assert_eq!(*state.config.lock().unwrap(), valid);
        valid["settings"]["externalNotification"] = serde_json::json!({"configs":[{"id":"new"}]});
        {
            let _guard = state.write_lock.lock().unwrap();
            state
                .save_config_locked(
                    valid.clone(),
                    crate::commands::config_secrets::Operation::Seal,
                )
                .unwrap();
        }
        state.save_web_config(invalid).unwrap();
        let saved = parse_jsonc(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(
            saved["settings"]["externalNotification"],
            valid["settings"]["externalNotification"]
        );
        assert_eq!(saved, *state.config.lock().unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn startup_removes_retired_webhooks_from_disk_without_accessing_keys() {
        let root = std::env::temp_dir().join(format!("mxu-webhook-{}", std::process::id()));
        let dir = root.join("config");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("mxu.json");
        let config = serde_json::json!({"version":"1.0","instances":[],"settings":{
            "runResultWebhook":"old", "externalNotification":{"delivery":{"enable":true},"configs":[
                {"type":"legacyWebhook","url":"enc:v2:old"},
                {"type":"customWebhook","url":"enc:v2:kept"},
                {"type":"qqBot","appId":"kept"}
            ]}
        }});
        std::fs::write(&path, config.to_string()).unwrap();
        let state = super::AppConfigState::default();
        state.load_config(&root);
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved, *state.config.lock().unwrap());
        assert!(!saved.to_string().contains("old"));
        let notification = &saved["settings"]["externalNotification"];
        assert_eq!(notification["configs"].as_array().unwrap().len(), 2);
        assert_eq!(notification["configs"][0]["url"], "enc:v2:kept");
        assert_eq!(notification["delivery"]["enable"], true);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn corrupt_retention_only_prunes_this_projects_timestamped_files() {
        let root = std::env::temp_dir().join(format!("mxu-prune-{}", std::process::id()));
        let dir = root.join("config");
        std::fs::create_dir_all(&dir).unwrap();
        for day in 1..=5 {
            std::fs::write(dir.join(format!("a.json.corrupt-2026010{day}-010203")), "").unwrap();
        }
        std::fs::write(dir.join("a.json.corrupt-keep"), "").unwrap();
        std::fs::write(dir.join("b.json.corrupt-20250101-010203"), "").unwrap();
        super::prune_corrupt_files(&root, "a.json");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 5);
        assert!(!dir.join("a.json.corrupt-20260102-010203").exists());
        assert!(dir.join("a.json.corrupt-20260103-010203").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn backup_sanitize_removes_all_credential_fields() {
        let content = r#"{
          "settings": {
            "mirrorChyan": {
              "channel": "beta",
              "cdk": "cdk-secret",
              "cdkEncrypted": "cdk-cipher",
              "cdkLast4": "1234",
              "cdkConfigured": true,
              "githubPat": "ghp_secret",
              "githubPatEncrypted": "pat-cipher",
              "githubPatLast4": "7890",
              "githubPatConfigured": true
            },
            "proxy": { "url": "http://127.0.0.1:7897" }
          }
        }"#;

        let sanitized = sanitize_backup_content(content).unwrap();
        assert!(!sanitized.contains("cdk-secret"));
        assert!(!sanitized.contains("cdk-cipher"));
        assert!(!sanitized.contains("1234"));
        assert!(!sanitized.contains("ghp_secret"));
        assert!(!sanitized.contains("pat-cipher"));
        assert!(!sanitized.contains("7890"));
        assert!(sanitized.contains("\"channel\": \"beta\""));
        assert!(sanitized.contains("http://127.0.0.1:7897"));
    }

    #[test]
    fn backup_sanitize_rejects_unparsable_content() {
        assert!(sanitize_backup_content("not json").is_err());
    }
}

fn extract_project_name(interface: &serde_json::Value) -> Option<String> {
    interface
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 从指定目录的 `interface.json` 读取项目名称（支持 JSONC 注释，trim 并过滤空串）。
pub(crate) fn read_interface_project_name(dir: &Path) -> Option<String> {
    let content = std::fs::read_to_string(dir.join("interface.json")).ok()?;
    let interface: serde_json::Value = parse_jsonc(&content).ok()?;
    extract_project_name(&interface)
}

#[cfg(test)]
mod interface_project_name_tests {
    use super::read_interface_project_name;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "maapetit-cfg-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reads_jsonc_interface_project_name_and_trims() {
        let dir = make_temp_dir("jsonc");
        std::fs::write(
            dir.join("interface.json"),
            r#"// comment
{
  /* block */
  "name": "  MaaPetit  "
}
"#,
        )
        .unwrap();
        assert_eq!(
            read_interface_project_name(&dir).as_deref(),
            Some("MaaPetit")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn blank_or_missing_interface_project_name_returns_none() {
        let dir = make_temp_dir("blank");
        assert_eq!(read_interface_project_name(&dir), None);
        std::fs::write(dir.join("interface.json"), r#"{"name": "   "}"#).unwrap();
        assert_eq!(read_interface_project_name(&dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
