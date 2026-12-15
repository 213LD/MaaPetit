use serde_json::Value;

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

/// 从配置中删除旧版凭据字段（备份/导出脱敏使用）。
///
/// 返回删除的字段数量。保留 `credentialStorage` / `credentialVersion` 等非敏感元数据，
/// 但 `*Last4`、`*Configured` 也一并删除，避免备份泄露凭据是否存在及其尾号。
pub(super) fn strip_credential_fields(value: &mut Value) -> usize {
    remove_legacy_webhooks(value) + scrub_fields(value, "")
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
