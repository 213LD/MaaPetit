//! 独立调试信息悬浮窗（Debug HUD Overlay）管理与本地 UDP 遥测接收模块
//!
//! 职责：
//! 1. 按需创建/销毁无边框透明置顶副窗口 `debug-overlay`（与钓鱼数据悬浮窗完全独立，关闭时零开销）；
//! 2. Windows 下调用 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`，彻底排除在
//!    WGC / DXGI / ScreenDC 截图采集之外，确保视觉识别与 ONNX 检测零干扰；
//! 3. 开启时在 `127.0.0.1:0` 启动非阻塞本地 UDP 遥测接收线程，写入 `debug/debug_hud_endpoint.json`
//!    供 Python Agent 零阻塞推送高频状态与 `detail=True` 详细日志；关闭或退出时自动清理端点文件；
//! 4. 内存维护最新状态快照与有界日志环形缓冲（最多 200 条），任务停止/异常时自动保留最后一帧供排障；
//! 5. Per-Monitor DPI 感知的游戏窗口锚定与智能鼠标穿透（仅抬头栏交互；按住 Alt 时全窗可交互以便滚动日志；
//!    `mouse_guard` 激活期间强制全窗穿透）。

use std::collections::VecDeque;
use std::net::UdpSocket;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow};

pub const OVERLAY_WINDOW_LABEL: &str = "debug-overlay";
const ENDPOINT_FILENAME: &str = "debug_hud_endpoint.json";
const ANCHOR_MARGIN_LOGICAL: f64 = 12.0;
const DEFAULT_WIDTH_LOGICAL: f64 = 460.0;
const DEFAULT_HEIGHT_LOGICAL: f64 = 42.0;
const TRACKER_POLL_MS: u64 = 55;
const MAX_BUFFERED_LOGS: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugOverlayOptions {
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
    #[serde(default = "default_show_detail_logs")]
    pub show_detail_logs: bool,
    #[serde(default = "default_max_log_lines")]
    pub max_log_lines: usize,
    #[serde(default)]
    pub task_running: bool,
    #[serde(default)]
    pub language: Option<String>,
}

fn default_position() -> String {
    "top-left".to_string()
}

fn default_opacity() -> f64 {
    0.86
}

fn default_header_height() -> f64 {
    36.0
}

fn default_show_detail_logs() -> bool {
    true
}

fn default_max_log_lines() -> usize {
    60
}

impl Default for DebugOverlayOptions {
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
            show_detail_logs: default_show_detail_logs(),
            max_log_lines: default_max_log_lines(),
            task_running: false,
            language: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugOverlayDragResult {
    pub position: String,
    pub custom_x: f64,
    pub custom_y: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugOverlaySnapshot {
    pub udp_port: Option<u16>,
    pub latest_state: Option<serde_json::Value>,
    pub logs: Vec<serde_json::Value>,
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

struct TelemetryBuffer {
    udp_port: Option<u16>,
    udp_stop: Option<Arc<AtomicBool>>,
    udp_generation: u64,
    active_generation: Option<u64>,
    latest_state: Option<serde_json::Value>,
    logs: VecDeque<serde_json::Value>,
}

impl Default for TelemetryBuffer {
    fn default() -> Self {
        Self {
            udp_port: None,
            udp_stop: None,
            udp_generation: 0,
            active_generation: None,
            latest_state: None,
            logs: VecDeque::with_capacity(MAX_BUFFERED_LOGS),
        }
    }
}

struct OverlayState {
    options: DebugOverlayOptions,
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
            options: DebugOverlayOptions::default(),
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
static TELEMETRY_STATE: OnceLock<Mutex<TelemetryBuffer>> = OnceLock::new();

fn state_lock() -> &'static Mutex<OverlayState> {
    OVERLAY_STATE.get_or_init(|| Mutex::new(OverlayState::default()))
}

fn telemetry_lock() -> &'static Mutex<TelemetryBuffer> {
    TELEMETRY_STATE.get_or_init(|| Mutex::new(TelemetryBuffer::default()))
}

fn endpoint_file_path() -> Option<PathBuf> {
    maapetit_core::commands::utils::get_app_data_dir()
        .ok()
        .map(|d| d.join("debug").join(ENDPOINT_FILENAME))
}

fn write_endpoint_file_at(path: &Path, port: u16, generation: u64) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let updated_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let payload = serde_json::json!({
        "host": "127.0.0.1",
        "port": port,
        "pid": std::process::id(),
        "generation": generation,
        "updated_at": updated_at,
    });
    let Ok(text) = serde_json::to_string(&payload) else {
        return;
    };
    let tmp = path.with_extension(format!("json.{generation}.tmp"));
    if std::fs::write(&tmp, text.as_bytes()).is_ok() {
        if std::fs::rename(&tmp, path).is_err() {
            let _ = std::fs::write(path, text.as_bytes());
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

fn remove_endpoint_file_at(path: &Path) {
    let _ = std::fs::remove_file(path);
}

fn activate_udp_session(
    buf: &mut TelemetryBuffer,
    port: u16,
    stop_flag: Arc<AtomicBool>,
    endpoint_path: Option<&Path>,
) -> u64 {
    let next_gen = buf.udp_generation.wrapping_add(1).max(1);
    buf.udp_generation = next_gen;
    buf.active_generation = Some(next_gen);
    buf.udp_port = Some(port);
    buf.udp_stop = Some(stop_flag);
    if let Some(path) = endpoint_path {
        write_endpoint_file_at(path, port, next_gen);
    }
    next_gen
}

fn deactivate_udp_session(buf: &mut TelemetryBuffer, endpoint_path: Option<&Path>) -> bool {
    if let Some(flag) = buf.udp_stop.take() {
        flag.store(true, Ordering::Release);
    }
    let had_active = buf.active_generation.take().is_some();
    buf.udp_port = None;
    if had_active {
        if let Some(path) = endpoint_path {
            remove_endpoint_file_at(path);
        }
    }
    had_active
}

/// 仅当退出线程对应的代际仍是当前活动会话时才清理端点文件，
/// 防止快速关闭再重开时旧接收线程（最长 200ms 超时后退出）误删新会话的 endpoint 文件。
fn cleanup_exited_udp_session(
    buf: &mut TelemetryBuffer,
    generation: u64,
    endpoint_path: Option<&Path>,
) -> bool {
    if buf.active_generation != Some(generation) {
        return false;
    }
    buf.active_generation = None;
    buf.udp_port = None;
    buf.udp_stop = None;
    if let Some(path) = endpoint_path {
        remove_endpoint_file_at(path);
    }
    true
}

fn push_log_entry(buf: &mut TelemetryBuffer, entry: serde_json::Value) {
    if buf.logs.len() >= MAX_BUFFERED_LOGS {
        buf.logs.pop_front();
    }
    buf.logs.push_back(entry);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PacketKind {
    State,
    Log,
    Ignored,
}

fn ingest_udp_packet(buf: &mut TelemetryBuffer, raw: &[u8]) -> (PacketKind, Option<serde_json::Value>) {
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(raw) else {
        return (PacketKind::Ignored, None);
    };
    let kind = val.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    match kind {
        "state" => {
            buf.latest_state = Some(val.clone());
            (PacketKind::State, Some(val))
        }
        "log" => {
            push_log_entry(buf, val.clone());
            (PacketKind::Log, Some(val))
        }
        _ => (PacketKind::Ignored, None),
    }
}

fn ensure_udp_receiver_running(app: &AppHandle) {
    let ep_path = endpoint_file_path();
    {
        let tb = telemetry_lock().lock().unwrap();
        if let (Some(stop), Some(port), Some(active_gen)) =
            (&tb.udp_stop, tb.udp_port, tb.active_generation)
        {
            if !stop.load(Ordering::Acquire) {
                if let Some(path) = ep_path.as_deref() {
                    if !path.exists() {
                        write_endpoint_file_at(path, port, active_gen);
                    }
                }
                return;
            }
        }
    }

    let socket = match UdpSocket::bind("127.0.0.1:0") {
        Ok(s) => s,
        Err(err) => {
            log::warn!("debug_overlay: failed to bind local UDP receiver: {err}");
            return;
        }
    };
    let Ok(local_addr) = socket.local_addr() else {
        return;
    };
    let port = local_addr.port();
    let _ = socket.set_read_timeout(Some(Duration::from_millis(200)));

    if !state_lock().lock().unwrap().options.enabled {
        return;
    }

    let stop_flag = Arc::new(AtomicBool::new(false));
    let generation = {
        let mut tb = telemetry_lock().lock().unwrap();
        // 并发双检：若在 bind 期间其他调用已启动新会话，则直接复用并释放临时 socket
        if let Some(existing_stop) = &tb.udp_stop {
            if !existing_stop.load(Ordering::Acquire) && tb.active_generation.is_some() {
                return;
            }
        }
        activate_udp_session(&mut tb, port, stop_flag.clone(), ep_path.as_deref())
    };

    let app_handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("maapetit-debug-hud-udp".into())
        .spawn(move || {
            let mut recv_buf = [0u8; 8192];
            while !stop_flag.load(Ordering::Acquire) {
                match socket.recv_from(&mut recv_buf) {
                    Ok((n, _addr)) if n > 0 => {
                        let (kind, parsed) = {
                            let mut tb = telemetry_lock().lock().unwrap();
                            ingest_udp_packet(&mut tb, &recv_buf[..n])
                        };
                        if let Some(payload) = parsed {
                            if let Some(window) = app_handle.get_webview_window(OVERLAY_WINDOW_LABEL)
                            {
                                match kind {
                                    PacketKind::State => {
                                        let _ = window.emit("debug-overlay-telemetry", &payload);
                                    }
                                    PacketKind::Log => {
                                        let _ = window.emit("debug-overlay-log", &payload);
                                    }
                                    PacketKind::Ignored => {}
                                }
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(err)
                        if matches!(
                            err.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) => {}
                    Err(_) => {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
            }
            let mut tb = telemetry_lock().lock().unwrap();
            cleanup_exited_udp_session(&mut tb, generation, endpoint_file_path().as_deref());
        });

    if spawned.is_err() {
        let mut tb = telemetry_lock().lock().unwrap();
        cleanup_exited_udp_session(&mut tb, generation, ep_path.as_deref());
    }
}

fn stop_udp_receiver() {
    let ep_path = endpoint_file_path();
    let mut tb = telemetry_lock().lock().unwrap();
    deactivate_udp_session(&mut tb, ep_path.as_deref());
}

fn compute_anchor_position(
    anchor: ScreenRect,
    width_px: i32,
    height_px: i32,
    scale: f64,
    options: &DebugOverlayOptions,
) -> (i32, i32) {
    let margin = (ANCHOR_MARGIN_LOGICAL * scale).round() as i32;
    let max_x = (anchor.right - width_px).max(anchor.left);
    let max_y = (anchor.bottom - height_px).max(anchor.top);

    let (raw_x, raw_y) = match options.position.as_str() {
        "top-right" => (anchor.right - width_px - margin, anchor.top + margin),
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
                (anchor.left + margin, anchor.top + margin)
            }
        }
        // 默认 top-left（与钓鱼数据悬浮窗的 top-right 自然错开）
        _ => (anchor.left + margin, anchor.top + margin),
    };

    (raw_x.clamp(anchor.left, max_x), raw_y.clamp(anchor.top, max_y))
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
        fn SetThreadDpiAwarenessContext(dpi_context: isize) -> isize;
    }

    struct PerMonitorDpiGuard(isize);

    impl PerMonitorDpiGuard {
        fn enter() -> Self {
            let prev = unsafe {
                SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
            };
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
        let hwnd = raw_hwnd.0 as *mut c_void;
        if hwnd.is_null() {
            return;
        }
        unsafe {
            let ok = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            if ok == 0 {
                log::warn!("debug_overlay: SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE) failed");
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
        let ok = unsafe { GetWindowRect(raw_hwnd.0 as *mut c_void, &mut rect) };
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

    pub fn cursor_in_window(window: &WebviewWindow) -> bool {
        let _dpi = PerMonitorDpiGuard::enter();
        let Some(rect) = window_rect(window) else {
            return false;
        };
        let mut pt = Point::default();
        if unsafe { GetCursorPos(&mut pt) } == 0 {
            return false;
        }
        pt.x >= rect.left && pt.x <= rect.right && pt.y >= rect.top && pt.y <= rect.bottom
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

    pub fn cursor_in_window(_window: &WebviewWindow) -> bool {
        false
    }

    pub fn cursor_in_header(_window: &WebviewWindow, _header_height_px: i32) -> bool {
        false
    }

    pub fn is_alt_pressed() -> bool {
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
        .name("maapetit-debug-overlay".into())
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

                // 每 ~220ms 跟踪一次游戏窗口位置与最小化状态
                if tick % 4 == 0 && !dragging {
                    reposition_overlay_window(&window, false);
                }

                // 每 ~55ms 更新智能鼠标穿透状态：
                // - mouse_guard 激活期间强制穿透，绝不拦截后台/前台模拟点击；
                // - 按住 Alt 且光标位于调试窗任意区域时允许交互（方便滚动日志或临时解锁）；
                // - 未锁定时仅抬头栏允许点击与拖动，日志主体始终穿透。
                if !hidden_by_min {
                    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
                    let header_px = (header_h.clamp(24.0, 72.0) * scale).round() as i32;
                    let mouse_guard_armed = maapetit_core::mouse_guard::is_armed();

                    let want_interactive = if mouse_guard_armed {
                        false
                    } else if dragging {
                        true
                    } else if win32_overlay::is_alt_pressed()
                        && win32_overlay::cursor_in_window(&window)
                    {
                        true
                    } else if locked {
                        false
                    } else {
                        win32_overlay::cursor_in_header(&window, header_px)
                    };

                    let ignore = !want_interactive;
                    if last_ignore != Some(ignore) {
                        if window.set_ignore_cursor_events(ignore).is_ok() {
                            last_ignore = Some(ignore);
                        }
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
    options: &DebugOverlayOptions,
) -> Result<WebviewWindow, String> {
    #[allow(unused_mut)]
    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        OVERLAY_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=debug-overlay".into()),
    )
    .title("MaaPetit Debug Overlay")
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
        .map_err(|e| format!("创建调试悬浮窗失败: {e}"))?;

    win32_overlay::configure_overlay_window(&window);
    let _ = window.set_ignore_cursor_events(true);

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

/// 关闭并销毁调试悬浮窗及本地 UDP 遥测接收器（应用退出或总开关关闭时调用）
pub fn destroy_overlay(app: &AppHandle) {
    {
        let mut st = state_lock().lock().unwrap();
        stop_tracker_locked(&mut st);
        st.dragging = false;
        st.hidden_by_minimize = false;
        st.last_anchor = None;
        st.last_placed = None;
    }
    stop_udp_receiver();
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.destroy();
    }
}

/// 同步独立调试悬浮窗的配置与显示状态（必须为 async，避免在 Windows WebView2 主线程回调中建窗死锁）
#[tauri::command]
pub async fn sync_debug_overlay(app: AppHandle, options: DebugOverlayOptions) -> Result<(), String> {
    // 悬浮窗依赖 Windows 的 WDA 截图排除与 Win32 命中测试；非 Windows 平台不创建窗口也不启动 UDP 接收。
    if !cfg!(target_os = "windows") {
        destroy_overlay(&app);
        return Ok(());
    }

    let should_exist = options.enabled;
    let should_show = options.enabled && options.visible;

    {
        let mut st = state_lock().lock().unwrap();
        st.options = options.clone();
        if !should_show {
            stop_tracker_locked(&mut st);
            st.hidden_by_minimize = false;
            st.last_placed = None;
        }
    }

    if !should_exist {
        destroy_overlay(&app);
        return Ok(());
    }

    ensure_udp_receiver_running(&app);

    if !should_show {
        if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
            win32_overlay::hide_window(&window);
        }
        return Ok(());
    }

    let window = if let Some(existing) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        win32_overlay::configure_overlay_window(&existing);
        existing
    } else {
        create_overlay_window(&app, &options)?
    };

    let _ = window.emit("debug-overlay-options", &options);

    let (_, minimized) = resolve_anchor_rect();
    if minimized {
        win32_overlay::hide_window(&window);
        let mut st = state_lock().lock().unwrap();
        st.hidden_by_minimize = true;
    } else {
        reposition_overlay_window(&window, true);
        win32_overlay::show_no_activate(&window);
    }

    ensure_tracker_running(&app);
    Ok(())
}

/// 由调试悬浮窗页面根据内容高度自适应更新逻辑尺寸
#[tauri::command]
pub async fn set_debug_overlay_size(
    app: AppHandle,
    width: f64,
    height: f64,
    header_height: Option<f64>,
) -> Result<(), String> {
    let clamped_w = width.clamp(240.0, 620.0);
    let clamped_h = height.clamp(32.0, 680.0);
    {
        let mut st = state_lock().lock().unwrap();
        st.logical_width = clamped_w;
        st.logical_height = clamped_h;
        if let Some(hh) = header_height {
            st.options.header_height = hh.clamp(24.0, 72.0);
        }
    }
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.set_size(LogicalSize::new(clamped_w, clamped_h));
        reposition_overlay_window(&window, true);
    }
    Ok(())
}

/// 开始手动拖动调试悬浮窗（挂起自动定位）
#[tauri::command]
pub async fn debug_overlay_drag_start(app: AppHandle) -> Result<(), String> {
    {
        let mut st = state_lock().lock().unwrap();
        st.dragging = true;
    }
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.set_ignore_cursor_events(false);
    }
    Ok(())
}

/// 结束手动拖动，回算相对游戏客户区（或工作区）左上角的逻辑坐标偏移并通知主窗口持久化
#[tauri::command]
pub async fn debug_overlay_drag_end(app: AppHandle) -> Result<Option<DebugOverlayDragResult>, String> {
    let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) else {
        let mut st = state_lock().lock().unwrap();
        st.dragging = false;
        return Ok(None);
    };

    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let (anchor, _) = resolve_anchor_rect();
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let rel_x = ((pos.x - anchor.left) as f64 / scale).max(0.0).round();
    let rel_y = ((pos.y - anchor.top) as f64 / scale).max(0.0).round();

    {
        let mut st = state_lock().lock().unwrap();
        st.dragging = false;
        st.options.position = "custom".to_string();
        st.options.custom_x = Some(rel_x);
        st.options.custom_y = Some(rel_y);
        st.last_anchor = Some(anchor);
        st.last_placed = Some((pos.x, pos.y));
    }

    let result = DebugOverlayDragResult {
        position: "custom".to_string(),
        custom_x: rel_x,
        custom_y: rel_y,
    };
    let _ = app.emit("debug-overlay-position-changed", &result);
    Ok(Some(result))
}

/// 查询当前调试悬浮窗配置（供副窗口初始化加载）
#[tauri::command]
pub fn get_debug_overlay_options() -> DebugOverlayOptions {
    state_lock().lock().unwrap().options.clone()
}

/// 查询当前最新遥测状态与缓存日志（供副窗口冷启动瞬间回填）
#[tauri::command]
pub fn get_debug_overlay_snapshot() -> DebugOverlaySnapshot {
    let tb = telemetry_lock().lock().unwrap();
    DebugOverlaySnapshot {
        udp_port: tb.udp_port,
        latest_state: tb.latest_state.clone(),
        logs: tb.logs.iter().cloned().collect(),
    }
}

/// 接收主窗口转发的运行日志（info / warning / error / focus）并同步到调试悬浮窗
#[tauri::command]
pub fn push_debug_overlay_ui_log(app: AppHandle, entry: serde_json::Value) {
    if !cfg!(target_os = "windows") {
        return;
    }
    let enabled = state_lock().lock().unwrap().options.enabled;
    if !enabled {
        return;
    }
    {
        let mut tb = telemetry_lock().lock().unwrap();
        push_log_entry(&mut tb, entry.clone());
    }
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.emit("debug-overlay-log", &entry);
    }
}

/// 清空调试悬浮窗内存日志缓冲
#[tauri::command]
pub fn clear_debug_overlay_logs(app: AppHandle) {
    {
        let mut tb = telemetry_lock().lock().unwrap();
        tb.logs.clear();
    }
    if let Some(window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let _ = window.emit("debug-overlay-logs-cleared", ());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_all_six_presets_and_custom_clamping() {
        let anchor = ScreenRect {
            left: 100,
            top: 50,
            right: 1380,
            bottom: 770,
        };
        let mut opts = DebugOverlayOptions::default();

        // 默认 top-left
        assert_eq!(
            compute_anchor_position(anchor, 460, 260, 1.0, &opts),
            (112, 62)
        );

        opts.position = "top-right".into();
        assert_eq!(
            compute_anchor_position(anchor, 460, 260, 1.0, &opts),
            (908, 62)
        );

        opts.position = "bottom-left".into();
        assert_eq!(
            compute_anchor_position(anchor, 460, 260, 1.0, &opts),
            (112, 498)
        );

        opts.position = "bottom-right".into();
        assert_eq!(
            compute_anchor_position(anchor, 460, 260, 1.0, &opts),
            (908, 498)
        );

        opts.position = "top-center".into();
        assert_eq!(
            compute_anchor_position(anchor, 460, 260, 1.0, &opts),
            (510, 62)
        );

        opts.position = "bottom-center".into();
        assert_eq!(
            compute_anchor_position(anchor, 460, 260, 1.0, &opts),
            (510, 498)
        );

        opts.position = "custom".into();
        opts.custom_x = Some(2000.0);
        opts.custom_y = Some(1500.0);
        assert_eq!(
            compute_anchor_position(anchor, 460, 260, 1.0, &opts),
            (920, 510)
        );
    }

    #[test]
    fn ingests_udp_state_and_bounds_log_ring_buffer() {
        let mut buf = TelemetryBuffer::default();
        let (k1, v1) = ingest_udp_packet(&mut buf, b"not-json");
        assert_eq!(k1, PacketKind::Ignored);
        assert!(v1.is_none());

        let (k2, v2) = ingest_udp_packet(
            &mut buf,
            br#"{"v":1,"kind":"state","phase":"reeling","running":true}"#,
        );
        assert_eq!(k2, PacketKind::State);
        assert!(v2.is_some());
        assert_eq!(
            buf.latest_state
                .as_ref()
                .and_then(|s| s.get("phase"))
                .and_then(|v| v.as_str()),
            Some("reeling")
        );

        for i in 0..(MAX_BUFFERED_LOGS + 25) {
            let pkt = format!(r#"{{"v":1,"kind":"log","seq":{i},"message":"msg-{i}"}}"#);
            let (kind, _) = ingest_udp_packet(&mut buf, pkt.as_bytes());
            assert_eq!(kind, PacketKind::Log);
        }
        assert_eq!(buf.logs.len(), MAX_BUFFERED_LOGS);
        assert_eq!(
            buf.logs
                .front()
                .and_then(|v| v.get("seq"))
                .and_then(|v| v.as_u64()),
            Some(25)
        );
    }

    #[test]
    fn udp_generation_guards_endpoint_file_against_stale_thread_cleanup() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "maapetit-debug-overlay-test-{}-{unique}",
            std::process::id()
        ));
        let ep_path = dir.join(ENDPOINT_FILENAME);

        let mut buf = TelemetryBuffer::default();
        let stop1 = Arc::new(AtomicBool::new(false));
        let gen1 = activate_udp_session(&mut buf, 51001, stop1.clone(), Some(&ep_path));
        assert!(ep_path.exists());
        let first_doc: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&ep_path).unwrap()).unwrap();
        assert_eq!(first_doc["port"].as_u64(), Some(51001));
        assert_eq!(first_doc["generation"].as_u64(), Some(gen1));

        // 模拟快速关闭再重开：停用会话 1 并立即启动会话 2（此时旧线程 1 尚未从 recv_from 醒来）
        assert!(deactivate_udp_session(&mut buf, Some(&ep_path)));
        assert!(stop1.load(Ordering::Acquire));
        assert!(!ep_path.exists());

        let stop2 = Arc::new(AtomicBool::new(false));
        let gen2 = activate_udp_session(&mut buf, 51002, stop2.clone(), Some(&ep_path));
        assert!(gen2 > gen1);
        assert!(ep_path.exists());

        // 旧线程 1 延迟 200ms 后退出：不得误删会话 2 的 endpoint 文件或清空其端口状态
        assert!(!cleanup_exited_udp_session(&mut buf, gen1, Some(&ep_path)));
        assert!(ep_path.exists());
        assert_eq!(buf.udp_port, Some(51002));
        assert_eq!(buf.active_generation, Some(gen2));
        let second_doc: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&ep_path).unwrap()).unwrap();
        assert_eq!(second_doc["port"].as_u64(), Some(51002));
        assert_eq!(second_doc["generation"].as_u64(), Some(gen2));

        // 若活动线程 2 自身异常退出，则应正常清理属于自己的 endpoint 文件
        assert!(cleanup_exited_udp_session(&mut buf, gen2, Some(&ep_path)));
        assert!(!ep_path.exists());
        assert_eq!(buf.udp_port, None);
        assert_eq!(buf.active_generation, None);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
