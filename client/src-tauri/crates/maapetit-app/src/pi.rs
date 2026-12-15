//! ProjectInterface environment for all saved runs.
use super::prepare::Saved;
use maapetit_maa::{get_version, MaaState};
use serde_json::Value;
use std::collections::HashMap;

/// Map BCP 47 preferences to the project's translation keys.
fn language(locale: &str) -> &'static str {
    let mut parts = locale.split(['-', '_']);
    match parts.next() {
        Some("zh") if parts.any(|part| part == "TW" || part == "Hant") => "zh_tw",
        Some("zh") => "zh_cn",
        Some("vi") => "vi_vn",
        Some("ko") => "ko_kr",
        Some("ja") => "ja_jp",
        _ => "en_us",
    }
}

/// Resolve translated leaves, keeping untranslated keys readable like the interactive client.
fn translate(value: &mut Value, translations: &Value) {
    match value {
        Value::String(text) => {
            if let Some(key) = text.strip_prefix('$') {
                *text = translations[key].as_str().unwrap_or(key).to_owned();
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| translate(v, translations)),
        Value::Object(fields) => fields.values_mut().for_each(|v| translate(v, translations)),
        _ => {}
    }
}

/// Resolve controller and resource against the exact snapshot that compiled the queue.
pub(super) fn environment(
    saved: &Saved<'_>,
    maa: &MaaState,
) -> Result<HashMap<String, String>, String> {
    let locale = match saved.snapshot.value["settings"]["language"].as_str() {
        None | Some("system") => language(&sys_locale::get_locale().unwrap_or_default()),
        Some(pref) => language(pref),
    };
    let translations = saved
        .store
        .translations()
        .get(locale)
        .unwrap_or(&Value::Null);
    let resolved = |definition: &Value| {
        let mut value = definition.clone();
        translate(&mut value, translations);
        value.to_string()
    };
    let mut version = get_version(maa)?;
    if !version.starts_with('v') {
        version.insert(0, 'v');
    }
    let mut env = HashMap::from([
        ("PI_INTERFACE_VERSION".into(), "v2.10.1".into()),
        ("PI_CLIENT_NAME".into(), "MXU".into()),
        ("PI_CLIENT_VERSION".into(), env!("CARGO_PKG_VERSION").into()),
        ("PI_CLIENT_MAAFW_VERSION".into(), version),
        ("PI_CLIENT_LANGUAGE".into(), locale.into()),
        ("PI_CONTROLLER".into(), resolved(saved.options.controller)),
        ("PI_RESOURCE".into(), resolved(saved.options.resource)),
    ]);
    if let Some(version) = saved.options.project.version {
        env.insert("PI_VERSION".into(), version.into());
    }
    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn localize_nested_project_fields() {
        assert_eq!(language("vi-VN"), "vi_vn");
        assert_eq!(language("zh-Hant-TW"), "zh_tw");
        assert_eq!(language("fr-FR"), "en_us");
        let mut data = json!({"label":"$title","items":["$missing", 2, "plain"]});
        translate(&mut data, &json!({"title":"Tiếng Việt"}));
        assert_eq!(
            data,
            json!({"label":"Tiếng Việt","items":["missing", 2, "plain"]})
        );
    }
}
