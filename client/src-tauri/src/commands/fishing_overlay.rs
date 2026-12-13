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
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
};

pub const OVERLAY_WINDOW_LABEL: &str = "fishing-overlay";
const ANCHOR_MARGIN_LOGICAL: f64 = 12.0;
const DEFAULT_WIDTH_LOGICAL: f64 = 520.0;
const DEFAULT_HEIGHT_LOGICAL: f64 = 40.0;
const TRACKER_POLL_MS: u64 = 55;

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
    "top-right".to_string()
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ScreenRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl ScreenRect {
    fn width(self) -> i32 {
        (self.right - self.left).max(1)
    }
}

struct OverlayState {
    options: FishingOverlayOptions,
    logical_width: f64,
    logical_height: f64,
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
            logical_width: DEFAULT_WIDTH_LOGICAL,
            logical_height: DEFAULT_HEIGHT_LOGICAL,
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

fn compute_anchor_position(
    anchor: ScreenRect,
    width_px: i32,
    height_px: i32,
    scale: f64,
    options: &FishingOverlayOptions,
) -> (i32, i32) {
    let margin = (ANCHOR_MARGIN_LOGICAL * scale).round() as i32;
    let max_x = (anchor.right - width_px).max(anchor.left);
    let max_y = (anchor.bottom - height_px).max(anchor.top);

    let (raw_x, raw_y) = match options.position.as_str() {
        "top-left" => (anchor.left + margin, anchor.top + margin),
        "bottom-left" => (anchor.left + margin, anchor.bottom - height_px - margin),
        "bottom-right" => (
            anchor.right - width_px - margin,
            anchor.bottom - height_px - margin,
        ),
        "top-center" => (
            anchor.left + (anchor.width() - width_px) / 2,
            anchor.top + margin,
        ),
        "bottom-center" => (
            anchor.left + (anchor.width() - width_px) / 2,
            anchor.bottom - height_px - margin,
        ),
        "custom" => {
            if let (Some(cx), Some(cy)) = (options.custom_x, options.custom_y) {
                (
                    anchor.left + (cx * scale).round() as i32,
                    anchor.top + (cy * scale).round() as i32,
                )
            } else {
                (anchor.right - width_px - margin, anchor.top + margin)
            }
        }
        // 默认 top-right
        _ => (anchor.right - width_px - margin, anchor.top + margin),
    };

    (
        raw_x.clamp(anchor.left, max_x),
        raw_y.clamp(anchor.top, max_y),
    )
}

#[cfg(target_os = "windows")]
mod win32_overlay {
    use super::ScreenRect;
    use std::ffi::c_void;
    use tauri::WebviewWindow;

    const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0000_0011;
    const SPI_GETWORKAREA: u32 = 0x0030;
    const VK_MENU: i32 = 0x12;
    const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: isize = -4;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowDisplayAffinity(hwnd: *mut c_void, dw_affinity: u32) -> i32;
        fn EnumWindows(
            lp_enum_func: unsafe extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn GetClassNameW(hwnd: *mut c_void, lp_class_name: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowTextLengthW(hwnd: *mut c_void) -> i32;
        fn GetWindowTextW(hwnd: *mut c_void, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn GetClientRect(hwnd: *mut c_void, lp_rect: *mut Rect) -> i32;
        fn GetWindowRect(hwnd: *mut c_void, lp_rect: *mut Rect) -> i32;
        fn ClientToScreen(hwnd: *mut c_void, lp_point: *mut Point) -> i32;
        fn GetCursorPos(lp_point: *mut Point) -> i32;
        fn GetAsyncKeyState(v_key: i32) -> i16;
        fn SystemParametersInfoW(
            ui_action: u32,
            ui_param: u32,
            pv_param: *mut c_void,
            f_win_ini: u32,
        ) -> i32;
        fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
        fn SetThreadDpiAwarenessContext(dpi_context: isize) -> isize;
    }

    struct PerMonitorDpiGuard(isize);

    impl PerMonitorDpiGuard {
        fn enter() -> Self {
            let prev =
                unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
            Self(prev)
        }
    }

    impl Drop for PerMonitorDpiGuard {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    SetThreadDpiAwarenessContext(self.0);
                }
            }
        }
    }

    pub struct GameWindowAnchor {
        pub hwnd: usize,
        pub minimized: bool,
        pub client_rect: Option<ScreenRect>,
    }

    fn matches_game_window(class_name: &str, title: &str) -> bool {
        if class_name != "UnityWndClass" && class_name != "UnrealWindow" {
            return false;
        }
        let trimmed = title.trim();
        if trimmed == "星布谷地" {
            return true;
        }
        let compact: String = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
        compact.eq_ignore_ascii_case("Petit Planet")
    }

    unsafe extern "system" fn find_game_window_cb(hwnd: *mut c_void, lparam: isize) -> i32 {
        if hwnd.is_null() || lparam == 0 {
            return 1;
        }
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut class_buf = [0u16; 128];
        let class_len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
        if class_len <= 0 {
            return 1;
        }
        let class_name = String::from_utf16_lossy(&class_buf[..class_len as usize]);
        if class_name != "UnityWndClass" && class_name != "UnrealWindow" {
            return 1;
        }
        let title_len = GetWindowTextLengthW(hwnd);
        if title_len <= 0 || title_len > 256 {
            return 1;
        }
        let mut title_buf = vec![0u16; (title_len + 1) as usize];
        let copied = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
        if copied <= 0 {
            return 1;
        }
        let title = String::from_utf16_lossy(&title_buf[..copied as usize]);
        if !matches_game_window(&class_name, &title) {
            return 1;
        }

        let out = &mut *(lparam as *mut Option<GameWindowAnchor>);
        let minimized = IsIconic(hwnd) != 0;
        let client_rect = if minimized {
            None
        } else {
            let mut crect = Rect::default();
            let mut top_left = Point::default();
            if GetClientRect(hwnd, &mut crect) != 0
                && ClientToScreen(hwnd, &mut top_left) != 0
                && crect.right - crect.left >= 320
                && crect.bottom - crect.top >= 200
            {
                Some(ScreenRect {
                    left: top_left.x,
                    top: top_left.y,
                    right: top_left.x + (crect.right - crect.left),
                    bottom: top_left.y + (crect.bottom - crect.top),
                })
            } else {
                None
            }
        };

        *out = Some(GameWindowAnchor {
            hwnd: hwnd as usize,
            minimized,
            client_rect,
        });
        0
    }

    pub fn probe_game_window() -> Option<GameWindowAnchor> {
        let _dpi = PerMonitorDpiGuard::enter();
        let mut found: Option<GameWindowAnchor> = None;
        unsafe {
            EnumWindows(
                find_game_window_cb,
                (&mut found as *mut Option<GameWindowAnchor>) as isize,
            );
        }
        found
    }

    pub fn primary_work_area() -> ScreenRect {
        let _dpi = PerMonitorDpiGuard::enter();
        let mut rect = Rect::default();
        let ok = unsafe {
            SystemParametersInfoW(
                SPI_GETWORKAREA,
                0,
                (&mut rect as *mut Rect).cast::<c_void>(),
                0,
            )
        };
        if ok != 0 && rect.right > rect.left && rect.bottom > rect.top {
            ScreenRect {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
            }
        } else {
            ScreenRect {
                left: 0,
                top: 0,
                right: 1920,
                bottom: 1040,
            }
        }
    }

    pub fn configure_overlay_window(window: &WebviewWindow) {
        let Ok(raw_hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = raw_hwnd.0;
        if hwnd.is_null() {
            return;
        }
        unsafe {
            // 排除在 WGC / DXGI / ScreenDC 截屏之外，确保图像识别零干扰；
            // 扩展窗口样式（WS_EX_NOACTIVATE / WS_EX_TRANSPARENT / VISIBLE）完全交由 Tauri/tao
            // 自身的 WindowState 维护，避免 set_ignore_cursor_events 与原生状态失步。
            let ok = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            if ok == 0 {
                log::warn!(
                    "fishing_overlay: SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) failed"
                );
            }
        }
    }

    pub fn show_no_activate(window: &WebviewWindow) {
        let _ = window.show();
    }

    pub fn hide_window(window: &WebviewWindow) {
        let _ = window.hide();
    }

    pub fn window_rect(window: &WebviewWindow) -> Option<ScreenRect> {
        let _dpi = PerMonitorDpiGuard::enter();
        let raw_hwnd = window.hwnd().ok()?;
        let mut rect = Rect::default();
        let ok = unsafe { GetWindowRect(raw_hwnd.0, &mut rect) };
        if ok != 0 {
            Some(ScreenRect {
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
            })
        } else {
            None
        }
    }

    pub fn cursor_in_header(window: &WebviewWindow, header_height_px: i32) -> bool {
        let _dpi = PerMonitorDpiGuard::enter();
        let Some(rect) = window_rect(window) else {
            return false;
        };
        let mut pt = Point::default();
        if unsafe { GetCursorPos(&mut pt) } == 0 {
            return false;
        }
        let header_bottom = (rect.top + header_height_px.max(24)).min(rect.bottom);
        pt.x >= rect.left && pt.x <= rect.right && pt.y >= rect.top && pt.y <= header_bottom
    }

    pub fn is_alt_pressed() -> bool {
        unsafe { (GetAsyncKeyState(VK_MENU) as u16 & 0x8000) != 0 }
    }

    pub fn focus_game_window() -> bool {
        let Some(anchor) = probe_game_window() else {
            return false;
        };
        if anchor.minimized || anchor.hwnd == 0 {
            return false;
        }
        unsafe { SetForegroundWindow(anchor.hwnd as *mut c_void) != 0 }
    }
}

#[cfg(not(target_os = "windows"))]
mod win32_overlay {
    use super::ScreenRect;
    use tauri::WebviewWindow;

    pub struct GameWindowAnchor {
        pub minimized: bool,
        pub client_rect: Option<ScreenRect>,
    }

    pub fn probe_game_window() -> Option<GameWindowAnchor> {
        None
    }

    pub fn primary_work_area() -> ScreenRect {
        ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        }
    }

    pub fn configure_overlay_window(_window: &WebviewWindow) {}

    pub fn show_no_activate(window: &WebviewWindow) {
        let _ = window.show();
    }

    pub fn hide_window(window: &WebviewWindow) {
        let _ = window.hide();
    }

    pub fn cursor_in_header(_window: &WebviewWindow, _header_height_px: i32) -> bool {
        true
    }

    pub fn is_alt_pressed() -> bool {
        false
    }

    pub fn focus_game_window() -> bool {
        false
    }
}

fn resolve_anchor_rect() -> (ScreenRect, bool) {
    if let Some(game) = win32_overlay::probe_game_window() {
        if game.minimized {
            return (win32_overlay::primary_work_area(), true);
        }
        if let Some(rect) = game.client_rect {
            return (rect, false);
        }
    }
    (win32_overlay::primary_work_area(), false)
}

fn reposition_overlay_window(window: &WebviewWindow, force: bool) {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let (anchor, minimized) = resolve_anchor_rect();

    let (should_hide, target_pos) = {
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
                (true, None)
            } else {
                (false, None)
            }
        } else {
            let was_hidden = st.hidden_by_minimize;
            st.hidden_by_minimize = false;
            let width_px = (st.logical_width * scale).round() as i32;
            let height_px = (st.logical_height * scale).round() as i32;
            let pos = compute_anchor_position(anchor, width_px, height_px, scale, &st.options);
            let moved = force
                || was_hidden
                || st.last_anchor != Some(anchor)
                || st.last_placed != Some(pos);
            st.last_anchor = Some(anchor);
            if moved {
                st.last_placed = Some(pos);
                (false, Some((pos, was_hidden)))
            } else {
                (false, None)
            }
        }
    };

    if should_hide {
        win32_overlay::hide_window(window);
        return;
    }

    if let Some(((x, y), was_hidden)) = target_pos {
        let _ = window.set_position(PhysicalPosition::new(x, y));
        if was_hidden {
            win32_overlay::show_no_activate(window);
        }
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

                let (enabled, visible, dragging, locked, header_h, hidden_by_min) = {
                    let st = state_lock().lock().unwrap();
                    (
                        st.options.enabled,
                        st.options.visible,
                        st.dragging,
                        st.options.click_through_locked,
                        st.options.header_height,
                        st.hidden_by_minimize,
                    )
                };

                if !enabled || !visible {
                    break;
                }

                // 每 ~220ms 跟踪一次游戏窗口移动与最小化状态
                if tick.is_multiple_of(4) && !dragging {
                    reposition_overlay_window(&window, false);
                }

                // 每 ~55ms 更新一次智能鼠标穿透状态
                if !hidden_by_min {
                    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
                    let header_px = (header_h.clamp(24.0, 72.0) * scale).round() as i32;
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

    win32_overlay::configure_overlay_window(&window);
    // 默认先置为穿透，避免首次渲染闪现期间拦截点击
    let _ = window.set_ignore_cursor_events(true);

    // 首次定位
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let (anchor, minimized) = resolve_anchor_rect();
    let width_px = (DEFAULT_WIDTH_LOGICAL * scale).round() as i32;
    let height_px = (DEFAULT_HEIGHT_LOGICAL * scale).round() as i32;
    let (x, y) = compute_anchor_position(anchor, width_px, height_px, scale, options);
    let _ = window.set_position(PhysicalPosition::new(x, y));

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
            st.options = options.clone();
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

    {
        let mut st = state_lock().lock().unwrap();
        st.options = options.clone();
    }

    let window = if let Some(existing) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        win32_overlay::configure_overlay_window(&existing);
        reposition_overlay_window(&existing, true);
        let (_, minimized) = resolve_anchor_rect();
        if !minimized {
            win32_overlay::show_no_activate(&existing);
        }
        existing
    } else {
        create_overlay_window(&app, &options)?
    };

    let _ = window.emit("fishing-overlay-config", &options);
    ensure_tracker_running(&app);
    Ok(())
}

/// 悬浮窗启动完成后拉取当前配置快照
#[tauri::command]
pub fn get_fishing_overlay_config() -> FishingOverlayOptions {
    state_lock().lock().unwrap().options.clone()
}

/// 悬浮窗根据内容展开/收起动态调整尺寸并重新锚定到目标角位
#[tauri::command]
pub fn fishing_overlay_set_size(
    app: AppHandle,
    width: f64,
    height: f64,
    header_height: Option<f64>,
) -> Result<(), String> {
    let safe_w = width.clamp(220.0, 760.0).ceil();
    let safe_h = height.clamp(30.0, 680.0).ceil();
    {
        let mut st = state_lock().lock().unwrap();
        st.logical_width = safe_w;
        st.logical_height = safe_h;
        if let Some(hh) = header_height {
            st.options.header_height = hh.clamp(24.0, 72.0);
        }
    }
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.set_size(LogicalSize::new(safe_w, safe_h));
        reposition_overlay_window(&window, true);
    }
    Ok(())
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

/// 结束鼠标拖动：记录相对游戏窗口/工作区的逻辑偏移并通知主窗口持久化
#[tauri::command]
pub fn fishing_overlay_finish_drag(
    app: AppHandle,
) -> Result<Option<FishingOverlayDragResult>, String> {
    let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) else {
        let mut st = state_lock().lock().unwrap();
        st.dragging = false;
        return Ok(None);
    };

    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let (anchor, _) = resolve_anchor_rect();

    let outer = window
        .outer_position()
        .map_err(|e| format!("读取悬浮窗位置失败: {e}"))?;
    let custom_x = ((outer.x - anchor.left) as f64 / scale).round();
    let custom_y = ((outer.y - anchor.top) as f64 / scale).round();

    {
        let mut st = state_lock().lock().unwrap();
        st.dragging = false;
        st.options.position = "custom".to_string();
        st.options.custom_x = Some(custom_x);
        st.options.custom_y = Some(custom_y);
        st.last_anchor = Some(anchor);
        st.last_placed = Some((outer.x, outer.y));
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
            compute_anchor_position(anchor, 400, 200, 1.0, &opts),
            (968, 62)
        );

        opts.position = "top-left".into();
        assert_eq!(
            compute_anchor_position(anchor, 400, 200, 1.0, &opts),
            (112, 62)
        );

        opts.position = "bottom-right".into();
        assert_eq!(
            compute_anchor_position(anchor, 400, 200, 1.0, &opts),
            (968, 558)
        );

        opts.position = "bottom-left".into();
        assert_eq!(
            compute_anchor_position(anchor, 400, 200, 1.0, &opts),
            (112, 558)
        );

        opts.position = "top-center".into();
        assert_eq!(
            compute_anchor_position(anchor, 400, 200, 1.0, &opts),
            (540, 62)
        );

        opts.position = "bottom-center".into();
        assert_eq!(
            compute_anchor_position(anchor, 400, 200, 1.0, &opts),
            (540, 558)
        );

        opts.position = "custom".into();
        opts.custom_x = Some(2000.0);
        opts.custom_y = Some(-50.0);
        // Clamped within anchor bounds
        assert_eq!(
            compute_anchor_position(anchor, 400, 200, 1.0, &opts),
            (980, 50)
        );
    }
}
