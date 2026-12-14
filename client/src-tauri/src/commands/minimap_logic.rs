//! 悬浮小地图纯函数逻辑（无 Tauri 运行时依赖）：ID 安全校验、多屏矩形钳位与 overrides 原子合并。
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_W: f64 = 300.0;
pub const DEFAULT_H: f64 = 300.0;
pub const MIN_SIZE: f64 = 160.0;
pub const MAX_SIZE: f64 = 1200.0;
pub const FALLBACK_MARGIN: f64 = 24.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct WindowRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MinimapOverridesPatch {
    pub excluded_ids: Option<Vec<String>>,
    pub forced_ids: Option<Vec<String>>,
    pub include_rects: Option<Vec<[f64; 4]>>,
    pub exclude_rects: Option<Vec<[f64; 4]>>,
    pub restore_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MinimapSyncedSettings {
    pub auto_show: Option<bool>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub opacity: Option<f64>,
    pub view_mode: Option<String>,
    pub zoom: Option<f64>,
    pub language: Option<String>,
    #[serde(default)]
    pub window_mode: Option<String>,
    #[serde(default)]
    pub allow_capture: Option<bool>,
}

/// 校验并规范化小地图窗口模式（仅接受 `"overlay"` 或 `"windowed"`）。
pub fn normalize_window_mode(raw: &str) -> Result<String, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "overlay" => Ok("overlay".to_string()),
        "windowed" => Ok("windowed".to_string()),
        other => Err(format!("不支持的小地图窗口模式: {other}")),
    }
}

/// 校验 PNG DataURL 前缀与体积上限，返回纯净 Base64 载荷切片。
pub fn validate_png_data_url(data_url: &str, max_raw_bytes: usize) -> Result<&str, String> {
    const PREFIX: &str = "data:image/png;base64,";
    let payload = data_url
        .strip_prefix(PREFIX)
        .ok_or_else(|| "截图数据必须以 data:image/png;base64, 开头。".to_string())?
        .trim();
    if payload.is_empty() {
        return Err("截图 Base64 数据为空。".to_string());
    }
    // Base64 膨胀比约 4/3，预先按编码长度拦阻超大载荷避免无谓内存分配。
    let max_b64_len = (max_raw_bytes / 3 + 2) * 4;
    if payload.len() > max_b64_len {
        return Err("截图体积超过 16 MiB 安全上限。".to_string());
    }
    Ok(payload)
}

fn is_windows_reserved_name(name: &str) -> bool {
    // 拦截 Win32 保留设备名（大小写不敏感），防止 IPC 触发句柄阻塞或异常路径行为。
    let stem = name.split('.').next().unwrap_or(name);
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    )
}

/// 校验岛屿指纹 ID（兼容 Python `slugify_planet_name` 中文/英数字 + `_`/`-`，严防路径穿越与保留设备名）。
pub fn validate_island_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed != id {
        return Err("island_id 不能为空或含首尾空白。".into());
    }
    if trimmed.chars().count() > 96 || trimmed.len() > 256 {
        return Err("island_id 长度超出上限。".into());
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains("..") {
        return Err("island_id 含非法路径片段。".into());
    }
    if !trimmed.chars().all(|c| !c.is_control() && (c.is_alphanumeric() || c == '_' || c == '-')) {
        return Err("island_id 包含不允许的字符。".into());
    }
    if is_windows_reserved_name(trimmed) {
        return Err("island_id 不能使用 Windows 保留设备名。".into());
    }
    Ok(trimmed.to_string())
}

/// 将窗口矩形钳位到当前多显示器可见工作区；拔掉副屏失联时自动回落主屏右上角。
pub fn clamp_rect_to_monitors(rect: WindowRect, monitors: &[MonitorRect]) -> WindowRect {
    let mut w = if rect.width.is_finite() { rect.width } else { DEFAULT_W }.clamp(MIN_SIZE, MAX_SIZE);
    let mut h = if rect.height.is_finite() { rect.height } else { DEFAULT_H }.clamp(MIN_SIZE, MAX_SIZE);
    let x = if rect.x.is_finite() { rect.x } else { f64::NAN };
    let y = if rect.y.is_finite() { rect.y } else { f64::NAN };

    if monitors.is_empty() {
        return WindowRect {
            x: if x.is_finite() { x } else { FALLBACK_MARGIN },
            y: if y.is_finite() { y } else { FALLBACK_MARGIN },
            width: w,
            height: h,
        };
    }
    let primary = monitors.iter().copied().find(|m| m.is_primary).unwrap_or(monitors[0]);
    w = w.min((primary.width * 0.90).max(MIN_SIZE));
    h = h.min((primary.height * 0.90).max(MIN_SIZE));

    if x.is_finite() && y.is_finite() {
        let mut best: Option<(f64, MonitorRect)> = None;
        for &m in monitors {
            let ix = (x + w).min(m.x + m.width) - x.max(m.x);
            let iy = (y + h).min(m.y + m.height) - y.max(m.y);
            let area = ix.max(0.0) * iy.max(0.0);
            if best.is_none_or(|(ba, _)| area > ba) {
                best = Some((area, m));
            }
        }
        if let Some((area, m)) = best {
            if area / (w * h).max(1.0) >= 0.25 {
                let cw = w.min((m.width * 0.95).max(MIN_SIZE));
                let ch = h.min((m.height * 0.95).max(MIN_SIZE));
                return WindowRect {
                    x: x.clamp(m.x, (m.x + m.width - cw).max(m.x)),
                    y: y.clamp(m.y, (m.y + m.height - ch).max(m.y)),
                    width: cw,
                    height: ch,
                };
            }
        }
    }
    WindowRect {
        x: (primary.x + primary.width - w - FALLBACK_MARGIN).max(primary.x),
        y: primary.y + FALLBACK_MARGIN,
        width: w,
        height: h,
    }
}

fn read_string_set(obj: Option<&Map<String, Value>>, key: &str) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    if let Some(arr) = obj.and_then(|m| m.get(key)).and_then(Value::as_array) {
        for v in arr {
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                set.insert(s.to_string());
            }
        }
    }
    set
}

fn sanitize_rects(rects: &[[f64; 4]]) -> Vec<Value> {
    let round2 = |v: f64| (v * 100.0).round() / 100.0;
    rects
        .iter()
        .filter(|r| r.iter().all(|v| v.is_finite()) && r[2] > 0.0 && r[3] > 0.0)
        .map(|r| json!([round2(r[0]), round2(r[1]), round2(r[2]), round2(r[3])]))
        .collect()
}

fn read_existing_rects(obj: Option<&Map<String, Value>>, key: &str) -> Vec<Value> {
    let Some(arr) = obj.and_then(|m| m.get(key)).and_then(Value::as_array) else { return Vec::new() };
    let parsed: Vec<[f64; 4]> = arr
        .iter()
        .filter_map(|item| {
            let a = item.as_array()?;
            if a.len() != 4 { return None; }
            Some([a[0].as_f64()?, a[1].as_f64()?, a[2].as_f64()?, a[3].as_f64()?])
        })
        .collect();
    sanitize_rects(&parsed)
}

/// 合并 `user_overrides.json`：保留 `runtime_false_positives` 与 `miss_counts`（支持 `restore_ids` 恢复），递增 `revision`。
pub fn merge_overrides_json(existing: Option<&Value>, patch: &MinimapOverridesPatch) -> Value {
    let obj = existing.and_then(Value::as_object);
    let prev_rev = obj.and_then(|m| m.get("revision")).and_then(Value::as_u64).unwrap_or(0);

    let mut excluded = match &patch.excluded_ids {
        Some(list) => list.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
        None => read_string_set(obj, "excluded_ids"),
    };
    let forced: BTreeSet<String> = match &patch.forced_ids {
        Some(list) => list.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
        None => read_string_set(obj, "forced_ids"),
    };
    let mut fps = read_string_set(obj, "runtime_false_positives");
    let mut miss_counts = BTreeMap::<String, u64>::new();
    if let Some(mc) = obj.and_then(|m| m.get("miss_counts")).and_then(Value::as_object) {
        for (k, v) in mc {
            if !k.trim().is_empty() {
                if let Some(cnt) = v.as_u64() {
                    miss_counts.insert(k.clone(), cnt);
                }
            }
        }
    }
    if let Some(restore) = &patch.restore_ids {
        for raw in restore {
            let rid = raw.trim();
            if !rid.is_empty() {
                fps.remove(rid);
                excluded.remove(rid);
                miss_counts.remove(rid);
            }
        }
    }
    let include_rects = match &patch.include_rects {
        Some(r) => sanitize_rects(r),
        None => read_existing_rects(obj, "include_rects"),
    };
    let exclude_rects = match &patch.exclude_rects {
        Some(r) => sanitize_rects(r),
        None => read_existing_rects(obj, "exclude_rects"),
    };
    let mc_val: Map<String, Value> = miss_counts.into_iter().map(|(k, v)| (k, Value::from(v))).collect();
    json!({
        "revision": prev_rev.saturating_add(1),
        "excluded_ids": excluded.into_iter().collect::<Vec<_>>(),
        "forced_ids": forced.into_iter().collect::<Vec<_>>(),
        "runtime_false_positives": fps.into_iter().collect::<Vec<_>>(),
        "miss_counts": Value::Object(mc_val),
        "include_rects": include_rects,
        "exclude_rects": exclude_rects,
    })
}

pub fn default_overrides_value() -> Value {
    json!({
        "revision": 0, "excluded_ids": [], "forced_ids": [],
        "runtime_false_positives": [], "miss_counts": {},
        "include_rects": [], "exclude_rects": [],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_island_id_blocks_traversal_and_allows_unicode() {
        assert_eq!(validate_island_id("星布小岛_a1b2c3d4").unwrap(), "星布小岛_a1b2c3d4");
        assert_eq!(validate_island_id("home-island_00ff").unwrap(), "home-island_00ff");
        assert_eq!(validate_island_id("con_island_1234").unwrap(), "con_island_1234");
        for bad in [
            "", " ", ".", "..", "../etc", "a/b", "a\\b", "c:drive", "foo..bar", "id\0null", " lead",
            "CON", "con", "Prn", "AUX", "nul", "COM1", "com9", "LPT1", "lpt9",
        ] {
            assert!(validate_island_id(bad).is_err(), "should reject {bad:?}");
        }
        assert!(validate_island_id(&"a".repeat(97)).is_err());
    }

    #[test]
    fn clamp_rect_recovers_when_secondary_monitor_unplugged() {
        let primary = MonitorRect { x: 0.0, y: 0.0, width: 1920.0, height: 1040.0, is_primary: true };
        let rescued = clamp_rect_to_monitors(WindowRect { x: 2400.0, y: 120.0, width: 320.0, height: 280.0 }, &[primary]);
        assert!((rescued.x - (1920.0 - 320.0 - FALLBACK_MARGIN)).abs() < 1e-6);
        assert!((rescued.y - FALLBACK_MARGIN).abs() < 1e-6);
        let kept = clamp_rect_to_monitors(WindowRect { x: 100.0, y: 80.0, width: 50.0, height: 2000.0 }, &[primary]);
        assert_eq!(kept.width, MIN_SIZE);
        assert!(kept.height <= primary.height * 0.90 + 1e-6);
        assert_eq!(kept.x, 100.0);
    }

    #[test]
    fn merge_overrides_preserves_runtime_fp_increments_rev_and_restores() {
        let existing = json!({
            "revision": 4,
            "excluded_ids": ["tree_0001"],
            "forced_ids": [],
            "runtime_false_positives": ["tree_0008", "tree_0009"],
            "miss_counts": { "tree_0008": 2, "tree_0009": 3 },
            "include_rects": [[10.0, 20.0, 100.0, 80.0]],
            "exclude_rects": []
        });
        let patch = MinimapOverridesPatch {
            excluded_ids: Some(vec!["tree_0002".into(), "tree_0001".into(), "tree_0002".into()]),
            forced_ids: None,
            include_rects: Some(vec![[5.0, 6.0, 50.0, 40.0], [1.0, 1.0, -3.0, 10.0]]),
            exclude_rects: None,
            restore_ids: Some(vec!["tree_0008".into()]),
        };
        let merged = merge_overrides_json(Some(&existing), &patch);
        assert_eq!(merged["revision"], 5);
        assert_eq!(merged["excluded_ids"], json!(["tree_0001", "tree_0002"]));
        assert_eq!(merged["runtime_false_positives"], json!(["tree_0009"]));
        assert_eq!(merged["miss_counts"], json!({ "tree_0009": 3 }));
        assert_eq!(merged["include_rects"], json!([[5.0, 6.0, 50.0, 40.0]]));
    }

    #[test]
    fn synced_settings_supports_window_mode_and_allow_capture_with_legacy_defaults() {
        let legacy: MinimapSyncedSettings = serde_json::from_value(json!({
            "autoShow": true,
            "opacity": 0.9,
            "viewMode": "overview"
        }))
        .unwrap();
        assert_eq!(legacy.auto_show, Some(true));
        assert_eq!(legacy.window_mode, None);
        assert_eq!(legacy.allow_capture, None);

        let modern = MinimapSyncedSettings {
            window_mode: Some("windowed".into()),
            allow_capture: Some(true),
            ..Default::default()
        };
        let serialized = serde_json::to_value(&modern).unwrap();
        assert_eq!(serialized["windowMode"], "windowed");
        assert_eq!(serialized["allowCapture"], true);
        let roundtrip: MinimapSyncedSettings = serde_json::from_value(serialized).unwrap();
        assert_eq!(roundtrip, modern);
    }

    #[test]
    fn window_mode_and_png_data_url_validation() {
        assert_eq!(normalize_window_mode("overlay").unwrap(), "overlay");
        assert_eq!(normalize_window_mode(" WINDOWED ").unwrap(), "windowed");
        assert!(normalize_window_mode("popup").is_err());

        assert_eq!(validate_png_data_url("data:image/png;base64,iVBORw0KGgo=", 1024).unwrap(), "iVBORw0KGgo=");
        assert!(validate_png_data_url("data:image/jpeg;base64,AAAA", 1024).is_err());
        assert!(validate_png_data_url("data:image/png;base64,", 1024).is_err());
        assert!(validate_png_data_url(&format!("data:image/png;base64,{}", "A".repeat(128)), 16).is_err());
    }
}
