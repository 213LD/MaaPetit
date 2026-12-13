//! 半透明钓鱼数据悬浮窗（HUD Overlay）管理模块
//!
//! 职责：
//! 1. 按需创建/销毁无边框透明置顶副窗口 `fishing-overlay`（关闭时零内存占用）；
//! 2. Windows 下调用 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`，彻底排除在
//!    WGC / DXGI / ScreenDC 截图采集之外，保证游戏视觉识别与 ONNX 检测零干扰；
//! 3. 设置 `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`，避免出现在任务栏/Alt+Tab 并减少抢焦；
//! 4. 后台跟踪游戏窗口客户区（Per-Monitor DPI 感知），支持六方位预设锚定与自由拖动相对偏移，
//!    游戏最小化时自动隐藏；
//! 5. 智能鼠标穿透：面板主体始终穿透（不拦截 `SendInput` 模拟点击），仅当物理鼠标悬停在
//!    顶部抬头栏且未被锁定时临时允许点击展开/收起或拖动（按住 Alt 亦可临时解锁）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow};

use super::overlay_common::{
    apply_physical_size_if_needed, build_layout_event, build_size_result, compute_anchor_position,
    compute_custom_drag_offset, log_geometry_debug, resolve_anchor_rect, sanitize_scale,
    win32_overlay, window_origin_px, OverlayGeometryRequest, OverlayGeometryState,
    OverlaySizeLimits, OverlaySizeResult, ScreenRect,
};

pub const OVERLAY_WINDOW_LABEL: &str = "fishing-overlay";
const OVERLAY_LAYOUT_EVENT: &str = "fishing-overlay-layout";
const DEFAULT_POSITION: &str = "top-right";
const DEFAULT_WIDTH_LOGICAL: f64 = 520.0;
const DEFAULT_HEIGHT_LOGICAL: f64 = 40.0;
const TRACKER_POLL_MS: u64 = 55;

const FISHING_SIZE_LIMITS: OverlaySizeLimits = OverlaySizeLimits {
    min_css_width: 220.0,
    max_css_width: 1200.0,
    min_css_height: 28.0,
    max_css_height: 1600.0,
    min_header_css_height: 20.0,
    max_header_css_height: 120.0,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FishingOverlayOptions {
    pub enabled: bool,
    pub visible: bool,
    #[serde(default = "default_position")]
    pub position: String,
    #[serde(default)]
    pub custom_x: Option<f64>,
    #[serde(default)]
    pub custom_y: Option<f64>,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub click_through_locked: bool,
    #[serde(default = "default_opacity")]
    pub opacity: f64,
    #[serde(default = "default_header_height")]
    pub header_height: f64,
    #[serde(default)]
    pub fishing_active: bool,
    #[serde(default)]
    pub language: Option<String>,
}

fn default_position() -> String {
    DEFAULT_POSITION.to_string()
}

fn default_opacity() -> f64 {
    0.84
}

fn default_header_height() -> f64 {
    38.0
}

impl Default for FishingOverlayOptions {
    fn default() -> Self {
        Self {
            enabled: false,
            visible: false,
            position: default_position(),
            custom_x: None,
            custom_y: None,
            collapsed: false,
            click_through_locked: false,
            opacity: default_opacity(),
            header_height: default_header_height(),
            fishing_active: false,
            language: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FishingOverlayDragResult {
    pub position: String,
    pub custom_x: f64,
    pub custom_y: f64,
}

struct OverlayState {
    options: FishingOverlayOptions,
    geometry: OverlayGeometryState,
    dragging: bool,
    hidden_by_minimize: bool,
    tracker_stop: Option<Arc<AtomicBool>>,
    last_anchor: Option<ScreenRect>,
    last_placed: Option<(i32, i32)>,
}

impl Default for OverlayState {
    fn default() -> Self {
        Self {
            options: FishingOverlayOptions::default(),
            geometry: OverlayGeometryState::new(
                DEFAULT_WIDTH_LOGICAL,
                DEFAULT_HEIGHT_LOGICAL,
                default_header_height(),
            ),
            dragging: false,
            hidden_by_minimize: false,
            tracker_stop: None,
            last_anchor: None,
            last_placed: None,
        }
    }
}

static OVERLAY_STATE: OnceLock<Mutex<OverlayState>> = OnceLock::new();

fn state_lock() -> &'static Mutex<OverlayState> {
    OVERLAY_STATE.get_or_init(|| Mutex::new(OverlayState::default()))
}

fn apply_synced_options(st: &mut OverlayState, mut options: FishingOverlayOptions) {
    // 保留前端已实测的抬头高度，防止主窗口周期性配置同步用默认 36px 覆写实测热区。
    if st.geometry.has_measured_size {
        options.header_height = st.geometry.last_request.header_css_height;
    }
    st.options = options;
}

fn compute_fishing_anchor_position(
    anchor: ScreenRect,
    width_px: i32,
    height_px: i32,
    scale: f64,
    options: &FishingOverlayOptions,
) -> (i32, i32) {
    compute_anchor_position(
        anchor,
        width_px,
        height_px,
        scale,
        options.position.as_str(),
        DEFAULT_POSITION,
        options.custom_x,
        options.custom_y,
    )
}

fn reposition_overlay_window(window: &WebviewWindow, force: bool) {
    let scale = sanitize_scale(window.scale_factor().unwrap_or(1.0));
    let (anchor, minimized) = resolve_anchor_rect(Some(window));

    let (should_hide, resize_target, target_pos, layout_event) = {
        let mut st = state_lock().lock().unwrap();
        if !st.options.enabled || !st.options.visible {
            return;
        }
        if st.dragging {
            return;
        }
        if minimized {
            if !st.hidden_by_minimize {
                st.hidden_by_minimize = true;
                (true, None, None, None)
            } else {
                (false, None, None, None)
            }
        } else {
            let was_hidden = st.hidden_by_minimize;
            st.hidden_by_minimize = false;
            let outcome = st
                .geometry
                .recompute_for_anchor(FISHING_SIZE_LIMITS, anchor, scale);
            let width_px = st.geometry.width_px();
            let height_px = st.geometry.height_px();
            let pos =
                compute_fishing_anchor_position(anchor, width_px, height_px, scale, &st.options);
            let moved = force
                || was_hidden
                || outcome.size_changed
                || st.last_anchor != Some(anchor)
                || st.last_placed != Some(pos);
            st.last_anchor = Some(anchor);
            let resize = if outcome.size_changed {
                Some((outcome.resolved.width_px, outcome.resolved.height_px))
            } else {
                None
            };
            let layout = if st.geometry.has_measured_size
                && (outcome.size_changed || outcome.fit_scale_changed || outcome.scale_factor_changed)
            {
                Some(build_layout_event(
                    outcome.resolved,
                    scale,
                    outcome.scale_factor_changed,
                ))
            } else {
                None
            };
            if moved {
                st.last_placed = Some(pos);
                (false, resize, Some((pos, was_hidden)), layout)
            } else {
                (false, resize, None, layout)
            }
        }
    };

    if should_hide {
        win32_overlay::hide_window(window);
        return;
    }

    if let Some((w_px, h_px)) = resize_target {
        apply_physical_size_if_needed(window, w_px, h_px, true);
    }

    if let Some(((x, y), was_hidden)) = target_pos {
        let _ = window.set_position(PhysicalPosition::new(x, y));
        if was_hidden {
            win32_overlay::show_no_activate(window);
        }
    }

    if let Some(event) = layout_event {
        let _ = window.emit(OVERLAY_LAYOUT_EVENT, &event);
    }
}

fn stop_tracker_locked(st: &mut OverlayState) {
    if let Some(flag) = st.tracker_stop.take() {
        flag.store(true, Ordering::Release);
    }
}

fn ensure_tracker_running(app: &AppHandle) {
    let stop_flag = {
        let mut st = state_lock().lock().unwrap();
        if let Some(existing) = &st.tracker_stop {
            if !existing.load(Ordering::Acquire) {
                return;
            }
        }
        let flag = Arc::new(AtomicBool::new(false));
        st.tracker_stop = Some(flag.clone());
        flag
    };

    let app_handle = app.clone();
    std::thread::Builder::new()
        .name("maapetit-fishing-overlay".into())
        .spawn(move || {
            let mut last_ignore: Option<bool> = None;
            let mut tick: u32 = 0;

            while !stop_flag.load(Ordering::Acquire) {
                let Some(window) = app_handle.get_webview_window(OVERLAY_WINDOW_LABEL) else {
                    break;
                };

                let (enabled, visible, dragging, locked, header_px, hidden_by_min) = {
                    let st = state_lock().lock().unwrap();
                    (
                        st.options.enabled,
                        st.options.visible,
                        st.dragging,
                        st.options.click_through_locked,
                        st.geometry.header_height_px(),
                        st.hidden_by_minimize,
                    )
                };

                if !enabled || !visible {
                    break;
                }

                // 每 ~220ms 跟踪一次游戏窗口移动、可用区域缩放与最小化状态
                if tick.is_multiple_of(4) && !dragging {
                    reposition_overlay_window(&window, false);
                }

                // 每 ~55ms 更新一次智能鼠标穿透状态（直接使用已下发的物理抬头高度）
                if !hidden_by_min {
                    let mouse_guard_armed = maapetit_core::mouse_guard::is_armed();

                    let want_interactive = if mouse_guard_armed {
                        false
                    } else if dragging {
                        true
                    } else if locked {
                        win32_overlay::is_alt_pressed()
                            && win32_overlay::cursor_in_header(&window, header_px)
                    } else {
                        win32_overlay::cursor_in_header(&window, header_px)
                    };

                    let ignore = !want_interactive;
                    if last_ignore != Some(ignore)
                        && window.set_ignore_cursor_events(ignore).is_ok()
                    {
                        last_ignore = Some(ignore);
                    }
                }

                tick = tick.wrapping_add(1);
                std::thread::sleep(Duration::from_millis(TRACKER_POLL_MS));
            }
        })
        .ok();
}

fn create_overlay_window(
    app: &AppHandle,
    options: &FishingOverlayOptions,
) -> Result<WebviewWindow, String> {
    #[allow(unused_mut)]
    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        OVERLAY_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=fishing-overlay".into()),
    )
    .title("MaaPetit Fishing Overlay")
    .inner_size(DEFAULT_WIDTH_LOGICAL, DEFAULT_HEIGHT_LOGICAL)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .resizable(false)
    .focused(false)
    .focusable(false)
    .visible(false);

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.transparent(true);
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(data_dir) = maapetit_core::commands::utils::get_app_data_dir() {
            builder = builder.data_directory(data_dir.join("cache").join("webview_data"));
        }
    }

    let window = builder
        .build()
        .map_err(|e| format!("创建钓鱼悬浮窗失败: {e}"))?;

    win32_overlay::configure_overlay_window(&window, "fishing_overlay");
    // 默认先置为穿透，避免首次渲染闪现期间拦截点击
    let _ = window.set_ignore_cursor_events(true);

    // 首次定位：先挪到目标显示器/游戏窗口，再由前端实测上报精确物理尺寸
    let scale = sanitize_scale(window.scale_factor().unwrap_or(1.0));
    let (anchor, minimized) = resolve_anchor_rect(Some(&window));
    let (pos, init_w_px, init_h_px) = {
        let mut st = state_lock().lock().unwrap();
        let outcome = st
            .geometry
            .recompute_for_anchor(FISHING_SIZE_LIMITS, anchor, scale);
        let width_px = outcome.resolved.width_px as i32;
        let height_px = outcome.resolved.height_px as i32;
        let pos = compute_fishing_anchor_position(anchor, width_px, height_px, scale, options);
        st.last_anchor = Some(anchor);
        st.last_placed = Some(pos);
        (pos, outcome.resolved.width_px, outcome.resolved.height_px)
    };
    apply_physical_size_if_needed(&window, init_w_px, init_h_px, false);
    let _ = window.set_position(PhysicalPosition::new(pos.0, pos.1));

    if !minimized {
        win32_overlay::show_no_activate(&window);
    }

    Ok(window)
}

/// 关闭并销毁悬浮窗（应用退出或总开关关闭时调用）
pub fn destroy_overlay(app: &AppHandle) {
    {
        let mut st = state_lock().lock().unwrap();
        stop_tracker_locked(&mut st);
        st.geometry.reset();
        st.dragging = false;
        st.hidden_by_minimize = false;
        st.last_anchor = None;
        st.last_placed = None;
    }
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.destroy();
    }
}

/// 主窗口同步悬浮窗开关、显示状态、位置与外观参数
#[tauri::command]
pub async fn sync_fishing_overlay(
    app: AppHandle,
    options: FishingOverlayOptions,
) -> Result<(), String> {
    if !options.enabled || !options.visible {
        {
            let mut st = state_lock().lock().unwrap();
            apply_synced_options(&mut st, options.clone());
            stop_tracker_locked(&mut st);
            st.dragging = false;
            st.hidden_by_minimize = false;
        }
        if !options.enabled {
            destroy_overlay(&app);
        } else if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
            win32_overlay::hide_window(&window);
        }
        return Ok(());
    }

    let effective_options = {
        let mut st = state_lock().lock().unwrap();
        apply_synced_options(&mut st, options.clone());
        st.options.clone()
    };

    let window = if let Some(existing) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        win32_overlay::configure_overlay_window(&existing, "fishing_overlay");
        reposition_overlay_window(&existing, true);
        let (_, minimized) = resolve_anchor_rect(Some(&existing));
        if !minimized {
            win32_overlay::show_no_activate(&existing);
        }
        existing
    } else {
        create_overlay_window(&app, &effective_options)?
    };

    let _ = window.emit("fishing-overlay-config", &effective_options);
    ensure_tracker_running(&app);
    Ok(())
}

/// 悬浮窗启动完成后拉取当前配置快照
#[tauri::command]
pub fn get_fishing_overlay_config() -> FishingOverlayOptions {
    state_lock().lock().unwrap().options.clone()
}

/// 悬浮窗根据自然 CSS 尺寸与有效像素倍率精确调整原生窗口物理尺寸，并重新锚定到目标角位
#[tauri::command]
pub async fn fishing_overlay_set_size(
    app: AppHandle,
    width: f64,
    height: f64,
    header_height: Option<f64>,
    pixel_ratio: Option<f64>,
) -> Result<OverlaySizeResult, String> {
    let window = app.get_webview_window(OVERLAY_WINDOW_LABEL);
    let scale = window
        .as_ref()
        .and_then(|w| w.scale_factor().ok())
        .map(sanitize_scale)
        .unwrap_or(1.0);
    let (anchor, _) = resolve_anchor_rect(window.as_ref());

    let (resolved, changed) = {
        let mut st = state_lock().lock().unwrap();
        let fallback_header = if st.geometry.has_measured_size {
            st.geometry.last_request.header_css_height
        } else {
            st.options.header_height
        };
        let req = OverlayGeometryRequest {
            css_width: width,
            css_height: height,
            header_css_height: header_height.unwrap_or(fallback_header),
            pixel_ratio: pixel_ratio.unwrap_or(scale),
        };
        let (resolved, changed) = st
            .geometry
            .apply_measurement(req, FISHING_SIZE_LIMITS, anchor, scale);
        st.options.header_height = resolved.header_css_height;
        (resolved, changed)
    };

    if changed {
        log_geometry_debug("fishing_overlay", resolved, scale);
    }

    if let Some(window) = window {
        apply_physical_size_if_needed(&window, resolved.width_px, resolved.height_px, changed);
        reposition_overlay_window(&window, true);
    }

    Ok(build_size_result(resolved, scale))
}

/// 开始鼠标拖动悬浮窗：暂停自动锚定并保持交互
#[tauri::command]
pub fn fishing_overlay_begin_drag(app: AppHandle) -> Result<(), String> {
    {
        let mut st = state_lock().lock().unwrap();
        st.dragging = true;
    }
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.set_ignore_cursor_events(false);
    }
    Ok(())
}

/// 结束鼠标拖动：记录相对游戏窗口/目标显示器工作区的逻辑偏移并通知主窗口持久化
#[tauri::command]
pub fn fishing_overlay_finish_drag(
    app: AppHandle,
) -> Result<Option<FishingOverlayDragResult>, String> {
    let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) else {
        let mut st = state_lock().lock().unwrap();
        st.dragging = false;
        return Ok(None);
    };

    let scale = sanitize_scale(window.scale_factor().unwrap_or(1.0));
    let (anchor, _) = resolve_anchor_rect(Some(&window));
    let (origin_x, origin_y) = window_origin_px(&window)?;

    let (custom_x, custom_y, resize_target, layout_event) = {
        let mut st = state_lock().lock().unwrap();
        st.dragging = false;
        let outcome = st
            .geometry
            .recompute_for_anchor(FISHING_SIZE_LIMITS, anchor, scale);
        let width_px = st.geometry.width_px();
        let height_px = st.geometry.height_px();
        let (cx, cy) =
            compute_custom_drag_offset(anchor, origin_x, origin_y, width_px, height_px, scale);
        st.options.position = "custom".to_string();
        st.options.custom_x = Some(cx);
        st.options.custom_y = Some(cy);
        st.last_anchor = Some(anchor);
        st.last_placed = Some((origin_x, origin_y));
        let resize = if outcome.size_changed {
            Some((outcome.resolved.width_px, outcome.resolved.height_px))
        } else {
            None
        };
        let layout = if st.geometry.has_measured_size
            && (outcome.size_changed || outcome.fit_scale_changed || outcome.scale_factor_changed)
        {
            Some(build_layout_event(
                outcome.resolved,
                scale,
                outcome.scale_factor_changed,
            ))
        } else {
            None
        };
        (cx, cy, resize, layout)
    };

    if let Some((w_px, h_px)) = resize_target {
        apply_physical_size_if_needed(&window, w_px, h_px, true);
    }
    if let Some(event) = layout_event {
        let _ = window.emit(OVERLAY_LAYOUT_EVENT, &event);
    }

    let result = FishingOverlayDragResult {
        position: "custom".to_string(),
        custom_x,
        custom_y,
    };
    let _ = app.emit("fishing-overlay-position-changed", &result);
    win32_overlay::focus_game_window();
    Ok(Some(result))
}

/// 点击抬头展开/收起或锁穿透后，立即将前台焦点归还游戏窗口，防止触发挂机失焦暂停
#[tauri::command]
pub fn fishing_overlay_focus_game() -> bool {
    win32_overlay::focus_game_window()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_all_corner_and_center_anchors() {
        let anchor = ScreenRect {
            left: 100,
            top: 50,
            right: 1380,
            bottom: 770,
        };
        let mut opts = FishingOverlayOptions {
            enabled: true,
            visible: true,
            ..Default::default()
        };

        opts.position = "top-right".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts),
            (968, 62)
        );

        opts.position = "top-left".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts),
            (112, 62)
        );

        opts.position = "bottom-right".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts),
            (968, 558)
        );

        opts.position = "bottom-left".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts),
            (112, 558)
        );

        opts.position = "top-center".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts),
            (540, 62)
        );

        opts.position = "bottom-center".into();
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts),
            (540, 558)
        );

        opts.position = "custom".into();
        opts.custom_x = Some(2000.0);
        opts.custom_y = Some(-50.0);
        // Clamped within anchor bounds
        assert_eq!(
            compute_fishing_anchor_position(anchor, 400, 200, 1.0, &opts),
            (980, 50)
        );
    }

    #[test]
    fn sync_options_does_not_overwrite_measured_header_height_or_physical_hitbox() {
        let mut st = OverlayState::default();
        let anchor = ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        st.geometry.apply_measurement(
            OverlayGeometryRequest {
                css_width: 548.0,
                css_height: 560.0,
                header_css_height: 41.0,
                pixel_ratio: 1.5,
            },
            FISHING_SIZE_LIMITS,
            anchor,
            1.25,
        );
        assert_eq!(st.geometry.header_height_px(), 62);

        // 主窗口周期性 sync_fishing_overlay 带默认 headerHeight=36 不应覆写已测抬头高度
        apply_synced_options(
            &mut st,
            FishingOverlayOptions {
                enabled: true,
                visible: true,
                header_height: 36.0,
                ..Default::default()
            },
        );
        assert_eq!(st.options.header_height, 41.0);
        assert_eq!(st.geometry.header_height_px(), 62);
    }
}
