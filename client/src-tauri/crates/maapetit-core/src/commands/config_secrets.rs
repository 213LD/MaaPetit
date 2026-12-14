//! Desktop-only plaintext boundary. The OS store holds one verified 256-bit key per
//! project, so large templates and old snapshots don't need separate credentials.
use super::{
    credential_store::{CredentialStore, OsCredentialStore},
    types::TaskConfig,
};
use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::sync::Mutex;

const PREFIX: &str = "enc:v2:";
pub(super) const INVALID: &str = "无法验证配置密文，请检查系统凭据库或恢复原配置";
static KEY_LOCK: Mutex<()> = Mutex::new(());

/// 旧版加密算法：Base64(XOR(utf8, key))。仅用于迁移读取，禁止用于新写入。
pub(super) fn decrypt_legacy_secret(encrypted: &str, key: &str) -> Result<String, String> {
    if encrypted.is_empty() {
        return Ok(String::new());
    }
    let decoded = STANDARD
        .decode(encrypted.as_bytes())
        .map_err(|e| format!("旧版 CDK/PAT 密文不是合法 Base64：{e}"))?;
    // 旧前端 `secretCrypto.ts` 用 UTF-8 密钥字节；含非 ASCII 项目名时不能按字符截断。
    let key_bytes = key.as_bytes();
    if key_bytes.is_empty() {
        return Err("旧版加密密钥为空".to_string());
    }
    let plain: Vec<u8> = decoded
        .iter()
        .enumerate()
        .map(|(i, byte)| byte ^ key_bytes[i % key_bytes.len()])
        .collect();
    String::from_utf8(plain).map_err(|_| "旧版 CDK/PAT 解密结果不是合法 UTF-8".to_string())
}

/// Drop retired GET channels before touching the keychain, including unreadable v2 URLs.
pub(super) fn remove_legacy_webhooks(config: &mut Value) -> usize {
    let Some(settings) = config.get_mut("settings").and_then(Value::as_object_mut) else {
        return 0;
    };
    let mut removed = usize::from(settings.remove("runResultWebhook").is_some());
    let Some(notification) = settings.get_mut("externalNotification") else {
        return removed;
    };
    if let Some(channels) = notification
        .get_mut("configs")
        .and_then(Value::as_array_mut)
    {
        let before = channels.len();
        channels.retain(|channel| channel["type"] != "legacyWebhook");
        removed += before - channels.len();
        if removed > 0 && channels.is_empty() {
            if let Some(delivery) = notification
                .get_mut("delivery")
                .and_then(Value::as_object_mut)
            {
                delivery.insert("enable".into(), Value::Bool(false));
            }
        }
    }
    removed
}

fn load_cipher(
    store: &dyn CredentialStore,
    project: &str,
    create: bool,
) -> Result<Aes256Gcm, String> {
    const UNAVAILABLE: &str = "系统凭据库中的配置密钥不可用";
    let _guard = KEY_LOCK.lock().map_err(|_| UNAVAILABLE)?;
    let account = format!("config-v2:{}", super::credential::normalize_project(project));
    let encoded = match store.get(&account)? {
        Some(key) => key,
        None if create => {
            let mut key = [0u8; 32];
            getrandom::getrandom(&mut key).map_err(|_| "无法生成配置密钥")?;
            let encoded = STANDARD.encode(key);
            store.set(&account, &encoded)?;
            if store.get(&account)?.as_ref() != Some(&encoded) {
                return Err("系统凭据库密钥回读校验失败".into());
            }
            encoded
        }
        None => return Err(UNAVAILABLE.into()),
    };
    let key = STANDARD.decode(encoded).map_err(|_| UNAVAILABLE)?;
    Aes256Gcm::new_from_slice(&key).map_err(|_| UNAVAILABLE.into())
}

#[derive(Clone, Copy, PartialEq)]
pub enum Operation {
    Open,
    Seal,
    // CDK/PAT updates receive the original on-disk snapshot, not a desktop form.
    MigrateStored,
}

struct ConfigCipher<'a> {
    store: &'a dyn CredentialStore,
    project: &'a str,
    cipher: Option<Aes256Gcm>,
    operation: Operation,
}

impl ConfigCipher<'_> {
    fn field(&mut self, value: &mut Value, context: &str) -> Result<(), String> {
        let Some(text) = value.as_str().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let stored = text.strip_prefix(PREFIX);
        if self.operation == Operation::Open && stored.is_none() {
            return Ok(()); // legacy plaintext or v1, decoded by the existing importer
        }
        let data = stored
            .map(|s| STANDARD.decode(s))
            .transpose()
            .map_err(|_| INVALID)?;
        if data.as_ref().is_some_and(|data| data.len() < 28) {
            return Err(INVALID.into());
        }
        if self.cipher.is_none() {
            self.cipher = Some(load_cipher(self.store, self.project, stored.is_none())?);
        }
        let cipher = self.cipher.as_ref().ok_or(INVALID)?;
        let aad = context.as_bytes();
        if let Some(data) = data {
            // WebUI and backend-only updates carry opaque ciphertext. Verify before reuse.
            let (nonce, msg) = data.split_at_checked(12).ok_or(INVALID)?;
            let plain = cipher
                .decrypt(Nonce::from_slice(nonce), Payload { msg, aad })
                .map_err(|_| INVALID)?;
            if self.operation == Operation::Open {
                *value = Value::String(String::from_utf8(plain).map_err(|_| INVALID)?);
            }
        } else {
            let mut nonce = [0u8; 12];
            getrandom::getrandom(&mut nonce).map_err(|_| "无法生成配置随机数")?;
            let encrypted = cipher
                .encrypt(
                    Nonce::from_slice(&nonce),
                    Payload {
                        msg: text.as_bytes(),
                        aad,
                    },
                )
                .map_err(|_| "配置加密失败")?;
            let mut data = nonce.to_vec();
            data.extend(encrypted);
            *value = Value::String(format!("{PREFIX}{}", STANDARD.encode(data)));
        }
        Ok(())
    }

    fn walk(&mut self, value: &mut Value, parent: &str) -> Result<(), String> {
        match value {
            Value::Array(items) => {
                for item in items {
                    self.walk(item, parent)?;
                }
            }
            Value::Object(map) => {
                if let Some(channels) = map
                    .get_mut("externalNotification")
                    .and_then(|v| v.get_mut("configs"))
                    .and_then(Value::as_array_mut)
                {
                    for channel in channels {
                        let id = channel["id"].as_str().unwrap_or_default().to_owned();
                        for field in ["url", "headers", "body", "appSecret"] {
                            if let Some(secret) = channel.get_mut(field) {
                                self.field(secret, &format!("notification:{id}:{field}"))?;
                            }
                        }
                    }
                }
                if let Some(Value::Object(mut inputs)) = map.remove("encryptedValues") {
                    for (name, secret) in &mut inputs {
                        if self.operation == Operation::Open
                            && !secret.as_str().is_some_and(|s| s.starts_with(PREFIX))
                        {
                            continue;
                        }
                        if self.operation == Operation::MigrateStored {
                            if let Some(legacy) = secret.as_str().filter(|s| !s.starts_with(PREFIX))
                            {
                                let key = format!("MXU-INPUT-{}-{parent}-{name}", self.project);
                                *secret = Value::String(
                                    decrypt_legacy_secret(legacy, &key).map_err(|_| INVALID)?,
                                );
                            }
                        }
                        self.field(secret, &format!("input:{parent}:{name}"))?;
                        if self.operation == Operation::Open {
                            let values =
                                map.entry("values").or_insert_with(|| serde_json::json!({}));
                            values
                                .as_object_mut()
                                .ok_or(INVALID)?
                                .insert(name.clone(), secret.take());
                        }
                    }
                    inputs.retain(|_, secret| !secret.is_null());
                    if !inputs.is_empty() {
                        map.insert("encryptedValues".into(), Value::Object(inputs));
                    }
                }
                let special = match parent {
                    "__MXU_WEBHOOK_OPTION__" => Some("url"),
                    "__MXU_LAUNCH_OPTION__" => Some("args"),
                    _ => None,
                };
                if let Some(name) = special {
                    if let Some(field) = map.get_mut("values").and_then(|v| v.get_mut(name)) {
                        self.field(field, parent)?;
                    }
                }
                for (name, child) in map {
                    match name.as_str() {
                        "args" if matches!(parent, "preAction" | "preActions") => {
                            self.field(child, "preActions:args")?
                        }
                        "externalNotification" | "encryptedValues" => (),
                        _ => self.walk(child, name)?,
                    }
                }
            }
            _ => (),
        }
        Ok(())
    }
}

pub(super) fn transform_with_store(
    store: &dyn CredentialStore,
    project: &str,
    config: &mut Value,
    operation: Operation,
) -> Result<(), String> {
    remove_legacy_webhooks(config);
    ConfigCipher {
        store,
        project,
        operation,
        cipher: None,
    }
    .walk(config, "")
}

/// Only substitute ciphertext from the selected saved task, at its original action.
pub(super) fn open_tasks_with_store(
    store: &dyn CredentialStore,
    project: &str,
    saved_config: &Value,
    instance_id: &str,
    tasks: &mut [TaskConfig],
) -> Result<(), String> {
    let mut cipher = ConfigCipher {
        store,
        project,
        operation: Operation::Open,
        cipher: None,
    };
    for task in tasks {
        let (option, field) = match task.entry.as_str() {
            "MXU_WEBHOOK" => ("__MXU_WEBHOOK_OPTION__", "url"),
            "MXU_LAUNCH" => ("__MXU_LAUNCH_OPTION__", "args"),
            _ => continue,
        };
        if !task.pipeline_override.contains(PREFIX) {
            continue;
        }
        let id = task.selected_task_id.as_deref().ok_or(INVALID)?;
        let mut pipeline: Value =
            serde_json::from_str(&task.pipeline_override).map_err(|_| INVALID)?;
        let [layer] = pipeline.as_array_mut().ok_or(INVALID)?.as_mut_slice() else {
            return Err(INVALID.into());
        };
        let action = layer.get_mut(&task.entry).ok_or(INVALID)?;
        if action["action"] != "Custom"
            || action["custom_action"] != format!("{}_ACTION", task.entry)
        {
            return Err(INVALID.into());
        }
        let params = action.get_mut("custom_action_param").ok_or(INVALID)?;
        if !params[field]
            .as_str()
            .is_some_and(|s| s.starts_with(PREFIX))
        {
            return Err(INVALID.into());
        }
        let saved = saved_config["instances"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .find(|item| item["id"] == instance_id)
            .ok_or(INVALID)?["tasks"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .find(|item| item["id"] == id && item["taskName"] == format!("__{}__", task.entry))
            .ok_or(INVALID)?;
        let options = &saved["optionValues"];
        let values = &options[option]["values"];
        if values[field] != params[field]
            || (field == "args"
                && (values["program"] != params["program"]
                    || params["use_cmd"].as_bool().unwrap_or(false)
                        != options["__MXU_LAUNCH_CMD_OPTION__"]["value"]
                            .as_bool()
                            .unwrap_or(false)))
        {
            return Err(INVALID.into());
        }
        cipher.field(&mut params[field], option)?;
        task.pipeline_override = pipeline.to_string();
    }
    Ok(())
}

/// Open selected WebUI task secrets from one authenticated config snapshot.
pub(crate) fn open_web_tasks(
    project: &str,
    saved_config: &Value,
    instance_id: &str,
    tasks: &mut [TaskConfig],
) -> Result<(), String> {
    open_tasks_with_store(
        &OsCredentialStore,
        project,
        saved_config,
        instance_id,
        tasks,
    )
}
