//! Maa 核心命令
//!
//! 提供 MaaFramework 初始化、版本检查、设备搜索、控制器、资源和任务管理

use log::{debug, info, warn};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use maa_framework::controller::{AdbControllerBuilder, Controller};
use maa_framework::resource::Resource;
use maa_framework::tasker::Tasker;
#[cfg(target_os = "macos")]
use maa_framework::toolkit::MacOSPermission;
use maa_framework::toolkit::Toolkit;
use maa_framework::MaaStatus;

use super::types::{
    AdbDevice, ConnectionStatus, ControllerConfig, GamescopeInstance, MaaState, TaskStatus,
    VersionCheckResult, Win32Window,
};
use super::utils::{emit_instance_callback, get_maafw_dir, handle_task_callback, normalize_path};
use crate::events::EventBus;

/// MaaFramework 最小支持版本
const MIN_MAAFW_VERSION: &str = "5.12.1";

/// Linux 控制器所需的最小 MaaFramework 版本（libei 输入 / gamescope 发现 / Portal 辅助）
#[cfg(any(target_os = "linux", test))]
const MIN_LINUX_MAAFW_VERSION: &str = "5.13.0-beta.3";

#[cfg(target_os = "macos")]
const MIN_MACOS_MAAFW_VERSION: &str = "5.10.0-beta.1";

#[cfg(target_os = "macos")]
const MIN_MACOS_VERSION_MAJOR: u64 = 14;

/// ControllerPool 复用时的合成 conn_id（负数，避免与 MaaFramework 正数 ID 冲突）
static SYNTHETIC_CONN_ID: AtomicI64 = AtomicI64::new(-1);

fn next_synthetic_conn_id() -> i64 {
    SYNTHETIC_CONN_ID.fetch_sub(1, Ordering::Relaxed)
}

#[cfg(target_os = "macos")]
fn macos_window_id(handle: u64) -> Result<u32, String> {
    u32::try_from(handle)
        .map_err(|_| format!("Invalid macOS window handle '{handle}': value exceeds u32::MAX"))
}

#[cfg(target_os = "macos")]
fn macos_system_version_supported(current: &str) -> Result<bool, String> {
    let normalized = current.trim();
    if normalized.is_empty() {
        return Err("macOS version is empty".to_string());
    }

    let mut components = normalized.split('.');
    let major_component = components
        .next()
        .ok_or_else(|| format!("macOS version has no components: '{normalized}'"))?;
    let major = major_component.parse::<u64>().map_err(|e| {
        format!("invalid macOS major version '{major_component}' in '{normalized}': {e}")
    })?;

    for component in components {
        if component.is_empty() {
            return Err(format!("empty macOS version component in '{normalized}'"));
        }
        component.parse::<u64>().map_err(|e| {
            format!("invalid macOS version component '{component}' in '{normalized}': {e}")
        })?;
    }

    Ok(major >= MIN_MACOS_VERSION_MAJOR)
}

#[cfg(target_os = "macos")]
fn current_macos_system_version() -> Result<String, String> {
    const OS_PRODUCT_VERSION: &[u8] = b"kern.osproductversion\0";
    let mut buffer = [0_u8; 32];
    let mut size = buffer.len();

    // SAFETY: OS_PRODUCT_VERSION is NUL-terminated, buffer is valid for `size` bytes,
    // and this is a read-only sysctl call with no new value supplied.
    let result = unsafe {
        libc::sysctlbyname(
            OS_PRODUCT_VERSION.as_ptr().cast(),
            buffer.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if result != 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    if size == 0 || size > buffer.len() {
        return Err(format!("invalid kern.osproductversion size: {size}"));
    }

    let end = buffer[..size]
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(size);
    if end == 0 {
        return Err("kern.osproductversion returned an empty value".to_string());
    }

    std::str::from_utf8(&buffer[..end])
        .map(str::to_owned)
        .map_err(|e| format!("invalid kern.osproductversion value: {e}"))
}

#[cfg(target_os = "macos")]
fn ensure_macos_system_version() -> Result<(), String> {
    let current = current_macos_system_version().map_err(|e| {
        format!(
            "MACOS_VERSION_REQUIRED: current=unknown, minimum={MIN_MACOS_VERSION_MAJOR}.0, error={e}"
        )
    })?;

    match macos_system_version_supported(&current) {
        Ok(true) => Ok(()),
        Ok(false) => Err(format!(
            "MACOS_VERSION_REQUIRED: current={current}, minimum={MIN_MACOS_VERSION_MAJOR}.0"
        )),
        Err(e) => {
            warn!("Failed to parse macOS system version '{current}': {e}");
            Err(format!(
                "MACOS_VERSION_DETECTION_FAILED: current={current}, error={e}"
            ))
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_maafw_version_supported(current: &str) -> bool {
    let Ok(current) = semver::Version::parse(current.trim().trim_start_matches('v')) else {
        return false;
    };
    let Ok(minimum) = semver::Version::parse(MIN_MACOS_MAAFW_VERSION) else {
        return false;
    };

    current >= minimum
}

#[cfg(target_os = "macos")]
fn catch_macos_maafw_ffi<T>(
    api: &str,
    call: impl FnOnce() -> T + std::panic::UnwindSafe,
) -> Result<T, String> {
    std::panic::catch_unwind(call).map_err(|_| {
        format!(
            "MACOS_MAAFW_VERSION_REQUIRED: {api} unavailable, minimum=v{MIN_MACOS_MAAFW_VERSION}"
        )
    })
}

#[cfg(target_os = "macos")]
fn ensure_macos_maafw_version() -> Result<(), String> {
    let current = catch_macos_maafw_ffi("MaaVersion", || maa_framework::maa_version().to_string())?;

    if macos_maafw_version_supported(&current) {
        Ok(())
    } else {
        Err(format!(
            "MACOS_MAAFW_VERSION_REQUIRED: current={current}, minimum=v{MIN_MACOS_MAAFW_VERSION}"
        ))
    }
}

#[cfg(any(target_os = "linux", test))]
fn linux_maafw_version_supported(current: &str) -> bool {
    let Ok(current) = semver::Version::parse(current.trim().trim_start_matches('v')) else {
        return false;
    };
    let Ok(minimum) = semver::Version::parse(MIN_LINUX_MAAFW_VERSION) else {
        return false;
    };

    current >= minimum
}

#[cfg(target_os = "linux")]
fn ensure_linux_maafw_version() -> Result<(), String> {
    let current = maa_framework::maa_version().to_string();
    if linux_maafw_version_supported(&current) {
        Ok(())
    } else {
        Err(format!(
            "LINUX_MAAFW_VERSION_REQUIRED: current={current}, minimum=v{MIN_LINUX_MAAFW_VERSION}"
        ))
    }
}

#[cfg(not(target_os = "linux"))]
fn ensure_linux_maafw_version() -> Result<(), String> {
    Ok(())
}

/// `CompositeLibrary` 对 `libMaaToolkit` 是静默可选加载；缺库时直接调用 FFI shim 会 panic。
/// 这里统一转成可读错误，避免整个客户端进程被终止。
fn catch_toolkit_ffi<T>(api: &str, call: impl FnOnce() -> T) -> Result<T, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(call)).map_err(|_| {
        format!(
            "{api} 调用失败：MaaFramework 工具库不可用（缺少 libMaaToolkit 或其依赖库）。"
        )
    })
}

#[cfg(target_os = "macos")]
fn check_macos_permission(
    permission: MacOSPermission,
    name: &str,
    action: &str,
) -> Result<bool, String> {
    catch_macos_maafw_ffi("MaaToolkitMacOSCheckPermission", || {
        Toolkit::macos_check_permission(permission)
    })?
    .map_err(|e| format!("MACOS_PERMISSIONS_REQUIRED: failed to {action} {name}: {e}"))
}

#[cfg(target_os = "macos")]
fn ensure_macos_requirements(require_accessibility: bool) -> Result<(), String> {
    ensure_macos_system_version()?;
    ensure_macos_maafw_version()?;

    let permissions = [
        (MacOSPermission::ScreenCapture, "ScreenCapture", true),
        (
            MacOSPermission::Accessibility,
            "Accessibility",
            require_accessibility,
        ),
    ];
    let mut missing = Vec::new();

    for (permission, name, required) in permissions {
        if !required {
            continue;
        }

        let granted = check_macos_permission(permission, name, "check")?;

        if granted {
            continue;
        }

        let request_error = catch_macos_maafw_ffi("MaaToolkitMacOSRequestPermission", || {
            Toolkit::macos_request_permission(permission)
        })
        .and_then(|result| result.map_err(|e| e.to_string()))
        .err();
        if let Some(e) = &request_error {
            warn!("Failed to request macOS {name} permission: {e}");
        }

        let granted = check_macos_permission(permission, name, "recheck")?;
        if !granted {
            if let Some(e) = request_error {
                if e.starts_with("MACOS_MAAFW_VERSION_REQUIRED") {
                    return Err(e);
                }
            }
            missing.push(name);
        }
    }

    if missing.is_empty() {
        Ok(())
    } else {
        Err(format!("MACOS_PERMISSIONS_REQUIRED: {}", missing.join(",")))
    }
}

fn create_macos_controller(
    handle: u64,
    screencap_method: u64,
    input_method: u64,
) -> Result<Controller, String> {
    #[cfg(target_os = "macos")]
    {
        let window_id = macos_window_id(handle)?;
        ensure_macos_requirements(input_method != 0)?;
        catch_macos_maafw_ffi("MaaMacOSControllerCreate", || {
            Controller::new_macos(window_id, screencap_method, input_method)
        })?
        .map_err(|e| e.to_string())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (handle, screencap_method, input_method);
        Err("MACOS_UNSUPPORTED_PLATFORM".to_string())
    }
}

/// 构建 Linux 控制器配置（`Controller::new_linux` 所需）
#[allow(clippy::too_many_arguments)]
fn build_linux_controller_config(
    screencap_method: u64,
    input_method: u64,
    wlr_socket_path: Option<&str>,
    pw_socket_fd: Option<i32>,
    pw_node_id: Option<u32>,
    uinput_path: Option<&str>,
    uinput_screen_width: Option<i32>,
    uinput_screen_height: Option<i32>,
    eis_socket_path: Option<&str>,
    use_win32_vk_code: Option<bool>,
) -> maa_framework::common::LinuxControllerConfig {
    maa_framework::common::LinuxControllerConfig {
        screencap_method,
        input_method,
        wlr_socket_path: wlr_socket_path.map(str::to_owned),
        pw_socket_fd,
        pw_node_id,
        uinput_screen_width,
        uinput_screen_height,
        uinput_path: uinput_path.map(str::to_owned),
        eis_socket_path: eis_socket_path.map(str::to_owned),
        use_win32_vk_code,
    }
}

/// 热更新全局 Windows HDR 采集模式与亮度补偿的内部实现（无需重连即可生效亮度与 `auto <-> force`）。
pub fn set_hdr_capture_settings_impl(mode: &str, brightness: u16) -> Result<(), String> {
    let parsed = crate::hdr::HdrCaptureMode::from_str_lossy(mode);
    crate::hdr::global_config().set(parsed, brightness);
    let clamped = crate::hdr::global_config().brightness();
    info!(
        "HDR capture settings updated: mode={}, brightness={}%",
        parsed.as_str(),
        clamped
    );
    Ok(())
}

/// 将 Win32 配置中的 `hdr_mode` / `hdr_brightness` 同步到全局原子配置，
/// 并归约为仅区分 `Off` 与 `Auto|Force` 的 `hdr_proxy` 池键（拖动亮度滑块不重建控制器）。
fn normalize_win32_hdr_config(config: ControllerConfig) -> ControllerConfig {
    match config {
        ControllerConfig::Win32 {
            handle,
            screencap_method,
            screencap_fallbacks,
            mouse_method,
            keyboard_method,
            display_short_side,
            hdr_mode,
            hdr_brightness,
            hdr_proxy: _,
        } => {
            let cfg = crate::hdr::global_config();
            let eff_mode = match hdr_mode.as_deref() {
                Some(raw) => {
                    let parsed = crate::hdr::HdrCaptureMode::from_str_lossy(raw);
                    cfg.set_mode(parsed);
                    parsed
                }
                None => cfg.mode(),
            };
            if let Some(b) = hdr_brightness {
                cfg.set_brightness(b);
            }
            #[cfg(windows)]
            let use_proxy = eff_mode.uses_proxy();
            #[cfg(not(windows))]
            let use_proxy = {
                let _ = eff_mode;
                false
            };
            ControllerConfig::Win32 {
                handle,
                screencap_method,
                screencap_fallbacks,
                mouse_method,
                keyboard_method,
                display_short_side,
                hdr_mode: None,
                hdr_brightness: None,
                hdr_proxy: Some(use_proxy),
            }
        }
        other => other,
    }
}

/// 更新实例的 Controller 并清理不再使用的旧 Pool 条目
fn update_instance_controller(
    state: &super::types::MaaState,
    instance_id: &str,
    controller: crate::hdr::ManagedController,
    new_config: super::types::ControllerConfig,
) -> Result<(), String> {
    let (old_tasker, old_ctrl, cleanup_config) = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;

        // 递增代数以取消在途异步 `start_single_agent`，防止旧控制器下的 Agent 在切控后落库。
        instance.stop_token = None;
        instance.start_generation = instance.start_generation.wrapping_add(1);
        // 移出旧 tasker 与旧 controller 到锁外析构，避免与 `handle_task_callback` 产生锁序死锁。
        // 既有 `BoundTasker` / `BoundAgentClient` 各自持有 `ManagedController` 守卫，保证零 UAF。
        let old_tasker = instance.tasker.take();
        let old_config = instance.controller_config.clone();
        let old_ctrl = instance.controller.replace(controller);
        instance.controller_config = Some(new_config.clone());

        let cleanup_config = old_config.filter(|old| {
            *old != new_config
                && !instances
                    .values()
                    .any(|inst| inst.controller_config.as_ref() == Some(old))
        });
        (old_tasker, old_ctrl, cleanup_config)
    };

    drop(old_tasker);
    drop(old_ctrl);

    let removed_pool_ctrl = if let Some(old_cfg) = cleanup_config {
        state.controller_pool.lock().ok().and_then(|mut pool| {
            let removed = pool.remove(&old_cfg);
            info!("ControllerPool: removed unused entry for old config");
            removed
        })
    } else {
        None
    };
    drop(removed_pool_ctrl);

    Ok(())
}

// ============================================================================
// 初始化和版本命令
// ============================================================================

/// 初始化 MaaFramework 的内部实现。
/// 如果提供 `lib_dir` 则使用该路径，否则自动从 exe 目录/maafw 加载。
pub fn init_impl(state: &MaaState, lib_dir: Option<String>) -> Result<String, String> {
    info!("maa_init called, lib_dir: {:?}", lib_dir);

    let lib_path = lib_dir
        .filter(|dir| !dir.is_empty())
        .map(std::path::PathBuf::from);
    let version = super::maa_library::load(state, lib_path)?;

    // 初始化 Toolkit 配置，user_path 指向应用数据目录
    let data_dir = crate::commands::utils::get_app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."));
    let user_path_str = data_dir.to_string_lossy();
    // 确保数据目录存在
    let _ = std::fs::create_dir_all(&data_dir);

    // 若同目录未附带 libMaaToolkit，底层动态绑定会 panic；捕获后只记日志，不阻断启动。
    match std::panic::catch_unwind(|| Toolkit::init_option(&user_path_str, "{}")) {
        Ok(Ok(())) => {}
        Ok(Err(e)) => warn!("Failed to init toolkit option: {}", e),
        Err(_) => warn!("Failed to init toolkit option: MaaToolkit unavailable"),
    }

    info!("maa_init success, version: {}", version);

    Ok(version)
}

/// 设置资源目录的内部实现。
pub fn set_resource_dir_impl(state: &MaaState, resource_dir: &str) -> Result<(), String> {
    info!(
        "maa_set_resource_dir called, resource_dir: {}",
        resource_dir
    );
    *state.resource_dir.lock().map_err(|e| e.to_string())? =
        Some(std::path::PathBuf::from(resource_dir));
    info!("maa_set_resource_dir success");
    Ok(())
}

/// 获取 MaaFramework 版本的内部实现。
pub fn get_version_impl(state: &MaaState) -> Result<String, String> {
    super::maa_library::version(state)
}

/// 检查 MaaFramework 版本是否满足最小要求的内部实现。
pub fn check_version_impl(state: &MaaState) -> Result<VersionCheckResult, String> {
    debug!("maa_check_version called");

    let current_str = super::maa_library::version(state)?;

    // 去掉版本号前缀 'v'（如 "v5.12.1" -> "5.12.1"）
    let current_clean = current_str.trim_start_matches('v');
    let min_clean = MIN_MAAFW_VERSION.trim_start_matches('v');

    // 解析最小版本（这个应该总是成功的）
    let minimum = semver::Version::parse(min_clean)
        .map_err(|e| format!("Failed to parse minimum version '{}': {}", min_clean, e))?;

    // 尝试解析当前版本，如果解析失败（如 "DEBUG_VERSION"），视为不兼容
    let is_compatible = semver::Version::parse(current_clean).is_ok_and(|v| v >= minimum);

    Ok(VersionCheckResult {
        current: current_str,
        minimum: format!("v{}", MIN_MAAFW_VERSION),
        is_compatible,
    })
}

// ============================================================================
// 设备搜索命令
// ============================================================================

/// 查找 ADB 设备（结果会缓存到 MaaState）
/// 查找 ADB 设备的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub async fn find_adb_devices_impl(state: Arc<MaaState>) -> Result<Vec<AdbDevice>, String> {
    super::maa_library::ensure_loaded(&state)?;

    tokio::task::spawn_blocking(move || {
        let devices = Toolkit::find_adb_devices().map_err(|e| e.to_string())?;

        let result_devices: Vec<AdbDevice> = devices
            .into_iter()
            .map(|d| AdbDevice {
                name: d.name,
                adb_path: d.adb_path.to_string_lossy().to_string(),
                address: d.address,
                screencap_methods: d.screencap_methods,
                input_methods: d.input_methods,
                config: d.config.to_string(),
            })
            .collect();

        if let Ok(mut cached) = state.cached_adb_devices.lock() {
            *cached = result_devices.clone();
        }

        info!("find_adb_devices_impl: {} device(s)", result_devices.len());
        Ok(result_devices)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Debug, Clone)]
struct DesktopWindowCandidate {
    handle: u64,
    class_name: String,
    window_name: String,
    visible: bool,
    iconic: bool,
    cloaked: bool,
    client_width: i32,
    client_height: i32,
    window_rect: Option<[i32; 4]>,
    primary_monitor: Option<bool>,
    from_enum_windows: bool,
}

fn select_matching_desktop_windows<'a>(
    candidates: &'a [DesktopWindowCandidate],
    class_re: Option<&regex::Regex>,
    window_re: Option<&regex::Regex>,
) -> Vec<(usize, &'a DesktopWindowCandidate)> {
    let mut matched: Vec<(usize, &DesktopWindowCandidate)> = candidates
        .iter()
        .enumerate()
        .filter(|(_, w)| {
            if !w.visible {
                return false;
            }
            if let Some(re) = class_re {
                if !re.is_match(&w.class_name) {
                    return false;
                }
            }
            if let Some(re) = window_re {
                if !re.is_match(&w.window_name) {
                    return false;
                }
            }
            true
        })
        .collect();

    // 优先把可见、未跨虚拟桌面隐藏、未最小化且具备正常客户区尺寸的真实游戏窗口排在最前
    matched.sort_by(|(idx_a, a), (idx_b, b)| {
        let area_a = i64::from(a.client_width.max(0)) * i64::from(a.client_height.max(0));
        let area_b = i64::from(b.client_width.max(0)) * i64::from(b.client_height.max(0));
        let usable_a = a.client_width >= 320 && a.client_height >= 180;
        let usable_b = b.client_width >= 320 && b.client_height >= 180;

        a.cloaked
            .cmp(&b.cloaked)
            .then_with(|| a.iconic.cmp(&b.iconic))
            .then_with(|| usable_b.cmp(&usable_a))
            .then_with(|| area_b.cmp(&area_a))
            .then_with(|| idx_a.cmp(idx_b))
    });

    matched
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn collect_near_miss_windows<'a>(
    candidates: &'a [DesktopWindowCandidate],
    class_re: Option<&regex::Regex>,
    window_re: Option<&regex::Regex>,
) -> Vec<&'a DesktopWindowCandidate> {
    candidates
        .iter()
        .filter(|w| {
            let class_hit = class_re.is_some_and(|re| re.is_match(&w.class_name));
            let title_hit = window_re.is_some_and(|re| re.is_match(&w.window_name));
            let class_lower = w.class_name.to_ascii_lowercase();
            let title_lower = w.window_name.to_ascii_lowercase();
            let keyword_hit = class_lower.contains("unity")
                || class_lower.contains("unreal")
                || title_lower.contains("petit")
                || w.window_name.contains("星布谷地");
            class_hit || title_hit || keyword_hit
        })
        .take(12)
        .collect()
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn merge_window_candidates(
    primary: Vec<DesktopWindowCandidate>,
    fallback_toolkit: Vec<DesktopWindowCandidate>,
) -> Vec<DesktopWindowCandidate> {
    let mut merged = Vec::with_capacity(primary.len() + fallback_toolkit.len());
    let mut seen = std::collections::HashSet::with_capacity(primary.len() + fallback_toolkit.len());
    for item in primary.into_iter().chain(fallback_toolkit) {
        if item.handle != 0 && seen.insert(item.handle) {
            merged.push(item);
        }
    }
    merged
}

#[cfg(target_os = "windows")]
mod win32_window_probe {
    use super::DesktopWindowCandidate;
    use std::ffi::c_void;
    use std::mem::size_of;

    const MONITOR_DEFAULTTONEAREST: u32 = 2;
    const MONITORINFOF_PRIMARY: u32 = 1;
    const DWMWA_CLOAKED: u32 = 14;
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
    #[derive(Clone, Copy)]
    struct MonitorInfo {
        cb_size: u32,
        rc_monitor: Rect,
        rc_work: Rect,
        dw_flags: u32,
    }

    impl Default for MonitorInfo {
        fn default() -> Self {
            Self {
                cb_size: size_of::<MonitorInfo>() as u32,
                rc_monitor: Rect::default(),
                rc_work: Rect::default(),
                dw_flags: 0,
            }
        }
    }

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            cb: unsafe extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn EnumDisplayMonitors(
            hdc: *mut c_void,
            lprc_clip: *const Rect,
            cb: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut Rect, isize) -> i32,
            dw_data: isize,
        ) -> i32;
        fn IsWindow(hwnd: *mut c_void) -> i32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn GetClassNameW(hwnd: *mut c_void, lp_class_name: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowTextLengthW(hwnd: *mut c_void) -> i32;
        fn GetWindowTextW(hwnd: *mut c_void, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowRect(hwnd: *mut c_void, lp_rect: *mut Rect) -> i32;
        fn GetClientRect(hwnd: *mut c_void, lp_rect: *mut Rect) -> i32;
        fn MonitorFromWindow(hwnd: *mut c_void, dw_flags: u32) -> *mut c_void;
        fn GetMonitorInfoW(hmonitor: *mut c_void, lpmi: *mut MonitorInfo) -> i32;
        fn SetThreadDpiAwarenessContext(dpi_context: isize) -> isize;
    }

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmGetWindowAttribute(
            hwnd: *mut c_void,
            dw_attribute: u32,
            pv_attribute: *mut c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    struct PerMonitorDpiGuard {
        prev: isize,
    }

    impl PerMonitorDpiGuard {
        fn enter() -> Self {
            let prev = unsafe {
                SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
            };
            Self { prev }
        }
    }

    impl Drop for PerMonitorDpiGuard {
        fn drop(&mut self) {
            if self.prev != 0 {
                unsafe {
                    let _ = SetThreadDpiAwarenessContext(self.prev);
                }
            }
        }
    }

    unsafe fn is_cloaked(hwnd: *mut c_void) -> bool {
        let mut cloaked: u32 = 0;
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast::<c_void>(),
            size_of::<u32>() as u32,
        );
        hr == 0 && cloaked != 0
    }

    unsafe fn monitor_info_for_hwnd(hwnd: *mut c_void) -> Option<(bool, Rect)> {
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if hmon.is_null() {
            return None;
        }
        let mut mi = MonitorInfo::default();
        if GetMonitorInfoW(hmon, &mut mi) == 0 {
            return None;
        }
        Some(((mi.dw_flags & MONITORINFOF_PRIMARY) != 0, mi.rc_monitor))
    }

    unsafe fn read_window_candidate(hwnd: *mut c_void) -> DesktopWindowCandidate {
        let mut class_buf = [0u16; 256];
        let class_len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
        let class_name = if class_len > 0 {
            String::from_utf16_lossy(&class_buf[..class_len as usize])
        } else {
            String::new()
        };

        let title_len = GetWindowTextLengthW(hwnd);
        let window_name = if title_len > 0 {
            let cap = (title_len as usize).saturating_add(1).min(1024);
            let mut title_buf = vec![0u16; cap];
            let copied = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), cap as i32);
            if copied > 0 {
                String::from_utf16_lossy(&title_buf[..copied as usize])
            } else {
                String::new()
            }
        } else {
            String::new()
        };

        let mut wrect = Rect::default();
        let window_rect = if GetWindowRect(hwnd, &mut wrect) != 0 {
            Some([wrect.left, wrect.top, wrect.right, wrect.bottom])
        } else {
            None
        };

        let mut crect = Rect::default();
        let (client_width, client_height) = if GetClientRect(hwnd, &mut crect) != 0 {
            (crect.right - crect.left, crect.bottom - crect.top)
        } else {
            (0, 0)
        };

        let primary_monitor = monitor_info_for_hwnd(hwnd).map(|(is_primary, _)| is_primary);

        DesktopWindowCandidate {
            handle: hwnd as usize as u64,
            class_name,
            window_name,
            visible: IsWindowVisible(hwnd) != 0,
            iconic: IsIconic(hwnd) != 0,
            cloaked: is_cloaked(hwnd),
            client_width,
            client_height,
            window_rect,
            primary_monitor,
            from_enum_windows: true,
        }
    }

    unsafe extern "system" fn enum_windows_cb(hwnd: *mut c_void, lparam: isize) -> i32 {
        if hwnd.is_null() || lparam == 0 {
            return 1;
        }
        let out = &mut *(lparam as *mut Vec<DesktopWindowCandidate>);
        out.push(read_window_candidate(hwnd));
        1
    }

    unsafe extern "system" fn enum_monitors_cb(
        hmon: *mut c_void,
        _hdc: *mut c_void,
        _rect: *mut Rect,
        lparam: isize,
    ) -> i32 {
        if hmon.is_null() || lparam == 0 {
            return 1;
        }
        let out = &mut *(lparam as *mut Vec<(bool, [i32; 4])>);
        let mut mi = MonitorInfo::default();
        if GetMonitorInfoW(hmon, &mut mi) != 0 {
            out.push((
                (mi.dw_flags & MONITORINFOF_PRIMARY) != 0,
                [
                    mi.rc_monitor.left,
                    mi.rc_monitor.top,
                    mi.rc_monitor.right,
                    mi.rc_monitor.bottom,
                ],
            ));
        }
        1
    }

    /// 使用原子化的 Win32 `EnumWindows` 枚举全部显示器上的顶层窗口（规避 GetTopWindow/GetNextWindow Z-order 断链）。
    pub(super) fn enumerate_all_windows() -> Result<Vec<DesktopWindowCandidate>, String> {
        let _dpi_guard = PerMonitorDpiGuard::enter();
        let mut windows = Vec::with_capacity(256);
        let ok = unsafe {
            EnumWindows(
                enum_windows_cb,
                (&mut windows as *mut Vec<DesktopWindowCandidate>) as isize,
            )
        };
        if ok == 0 {
            return Err("Win32 EnumWindows failed".to_string());
        }
        Ok(windows)
    }

    /// 采集当前全部活跃显示器的物理坐标拓扑，用于双屏排障日志。
    pub(super) fn describe_monitors() -> String {
        let _dpi_guard = PerMonitorDpiGuard::enter();
        let mut monitors: Vec<(bool, [i32; 4])> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(
                std::ptr::null_mut(),
                std::ptr::null(),
                enum_monitors_cb,
                (&mut monitors as *mut Vec<(bool, [i32; 4])>) as isize,
            );
        }
        if monitors.is_empty() {
            return "monitors=unknown".to_string();
        }
        let parts: Vec<String> = monitors
            .iter()
            .enumerate()
            .map(|(idx, (is_primary, r))| {
                let role = if *is_primary { "primary" } else { "secondary" };
                format!(
                    "#{idx}({role}: {}x{} @ [{},{},{},{}])",
                    r[2] - r[0],
                    r[3] - r[1],
                    r[0],
                    r[1],
                    r[2],
                    r[3]
                )
            })
            .collect();
        format!("monitors({}): [{}]", monitors.len(), parts.join(", "))
    }

    /// 采集目标窗口句柄在多屏中的坐标与状态摘要。
    pub(super) fn describe_hwnd(handle: u64) -> String {
        if handle == 0 {
            return "hwnd=0x0(null)".to_string();
        }
        let _dpi_guard = PerMonitorDpiGuard::enter();
        let hwnd = handle as usize as *mut c_void;
        unsafe {
            if IsWindow(hwnd) == 0 {
                return format!("hwnd=0x{handle:X}(invalid)");
            }
            let c = read_window_candidate(hwnd);
            let mon_desc = match monitor_info_for_hwnd(hwnd) {
                Some((is_primary, mr)) => {
                    let role = if is_primary { "primary" } else { "secondary" };
                    format!("{role}[{},{},{},{}]", mr.left, mr.top, mr.right, mr.bottom)
                }
                None => "unknown".to_string(),
            };
            format!(
                "hwnd=0x{handle:X} class={:?} title={:?} visible={} iconic={} cloaked={} client={}x{} rect={:?} monitor={}",
                c.class_name,
                c.window_name,
                c.visible,
                c.iconic,
                c.cloaked,
                c.client_width,
                c.client_height,
                c.window_rect,
                mon_desc
            )
        }
    }
}

/// 查找桌面窗口的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub async fn find_win32_windows_impl(
    state: Arc<MaaState>,
    class_regex: Option<String>,
    window_regex: Option<String>,
) -> Result<Vec<Win32Window>, String> {
    discover_desktop_windows(state, class_regex, window_regex, false)
        .await
        .map(|(windows, _)| windows)
}

pub async fn diagnose_win32_windows_impl(
    state: Arc<MaaState>,
    class_regex: Option<String>,
    window_regex: Option<String>,
) -> Result<&'static str, String> {
    discover_desktop_windows(state, class_regex, window_regex, true)
        .await
        .map(|(_, reason)| reason)
}

async fn discover_desktop_windows(
    state: Arc<MaaState>,
    class_regex: Option<String>,
    window_regex: Option<String>,
    diagnostics: bool,
) -> Result<(Vec<Win32Window>, &'static str), String> {
    super::maa_library::ensure_loaded(&state)?;
    tokio::task::spawn_blocking(move || {
        let class_re = class_regex.as_ref().and_then(|r| regex::Regex::new(r).ok());
        let window_re = window_regex
            .as_ref()
            .and_then(|r| regex::Regex::new(r).ok());

        #[cfg(target_os = "windows")]
        let (all_candidates, enum_count, toolkit_count) = {
            let enum_res = win32_window_probe::enumerate_all_windows();
            let toolkit_res = Toolkit::find_desktop_windows().map_err(|e| e.to_string());

            let enum_list = match enum_res {
                Ok(list) => list,
                Err(err) => {
                    warn!("Win32 EnumWindows failed, falling back to Toolkit only: {err}");
                    Vec::new()
                }
            };
            let toolkit_list: Vec<DesktopWindowCandidate> = match toolkit_res {
                Ok(list) => list
                    .into_iter()
                    .map(|w| DesktopWindowCandidate {
                        handle: w.hwnd as u64,
                        class_name: w.class_name,
                        window_name: w.window_name,
                        visible: true,
                        iconic: false,
                        cloaked: false,
                        client_width: 0,
                        client_height: 0,
                        window_rect: None,
                        primary_monitor: None,
                        from_enum_windows: false,
                    })
                    .collect(),
                Err(err) => {
                    if enum_list.is_empty() {
                        return Err(err);
                    }
                    warn!("Toolkit::find_desktop_windows failed, using EnumWindows results: {err}");
                    Vec::new()
                }
            };
            let ec = enum_list.len();
            let tc = toolkit_list.len();
            (merge_window_candidates(enum_list, toolkit_list), ec, tc)
        };

        #[cfg(not(target_os = "windows"))]
        let all_candidates: Vec<DesktopWindowCandidate> = {
            #[cfg(target_os = "macos")]
            ensure_macos_requirements(false)?;

            #[cfg(target_os = "macos")]
            let windows = catch_macos_maafw_ffi("MaaToolkitDesktopWindowFindAll", || {
                Toolkit::find_desktop_windows()
            })?
            .map_err(|e| e.to_string())?;
            #[cfg(not(target_os = "macos"))]
            let windows = Toolkit::find_desktop_windows().map_err(|e| e.to_string())?;

            windows
                .into_iter()
                .map(|w| DesktopWindowCandidate {
                    handle: w.hwnd as u64,
                    class_name: w.class_name,
                    window_name: w.window_name,
                    visible: true,
                    iconic: false,
                    cloaked: false,
                    client_width: 0,
                    client_height: 0,
                    window_rect: None,
                    primary_monitor: None,
                    from_enum_windows: false,
                })
                .collect()
        };

        let matched =
            select_matching_desktop_windows(&all_candidates, class_re.as_ref(), window_re.as_ref());

        let result_windows: Vec<Win32Window> = matched
            .iter()
            .map(|(_, w)| Win32Window {
                handle: w.handle,
                class_name: w.class_name.clone(),
                window_name: w.window_name.clone(),
            })
            .collect();

        if diagnostics {
            let reason = match (class_re.as_ref(), window_re.as_ref()) {
                (Some(class), Some(title)) if result_windows.is_empty() => {
                    super::window_diagnostics::mismatch_reason(
                        all_candidates.iter().filter(|window| window.visible).map(|window| {
                            (class.is_match(&window.class_name), title.is_match(&window.window_name))
                        }),
                    )
                }
                _ => "noWindowsHint",
            };
            return Ok((result_windows, reason));
        }

        if let Ok(mut cached) = state.cached_win32_windows.lock() {
            *cached = result_windows.clone();
        }

        #[cfg(target_os = "windows")]
        {
            if result_windows.is_empty() {
                let near_misses = collect_near_miss_windows(
                    &all_candidates,
                    class_re.as_ref(),
                    window_re.as_ref(),
                );
                let near_summary: Vec<String> = near_misses
                    .iter()
                    .map(|w| {
                        format!(
                            "0x{:X}(class={:?}, title={:?}, vis={}, iconic={}, cloaked={}, client={}x{}, primary={:?})",
                            w.handle,
                            w.class_name,
                            w.window_name,
                            w.visible,
                            w.iconic,
                            w.cloaked,
                            w.client_width,
                            w.client_height,
                            w.primary_monitor
                        )
                    })
                    .collect();
                warn!(
                    "find_win32_windows_impl: 0 matched window(s) (enum_total={}, toolkit_total={}, {}, class_regex={:?}, window_regex={:?}, near_misses=[{}])",
                    enum_count,
                    toolkit_count,
                    win32_window_probe::describe_monitors(),
                    class_regex,
                    window_regex,
                    near_summary.join("; ")
                );
            } else {
                let matched_summary: Vec<String> = matched
                    .iter()
                    .map(|(_, w)| {
                        format!(
                            "0x{:X}(title={:?}, client={}x{}, iconic={}, cloaked={}, primary={:?}, src={})",
                            w.handle,
                            w.window_name,
                            w.client_width,
                            w.client_height,
                            w.iconic,
                            w.cloaked,
                            w.primary_monitor,
                            if w.from_enum_windows { "EnumWindows" } else { "Toolkit" }
                        )
                    })
                    .collect();
                info!(
                    "find_win32_windows_impl: {} window(s) (enum_total={}, toolkit_total={}, {}): [{}]",
                    result_windows.len(),
                    enum_count,
                    toolkit_count,
                    win32_window_probe::describe_monitors(),
                    matched_summary.join("; ")
                );
            }
        }

        #[cfg(not(target_os = "windows"))]
        info!(
            "find_win32_windows_impl: {} window(s)",
            result_windows.len()
        );

        Ok((result_windows, "noWindowsHint"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 查找 WlRoots 可用的 Wayland socket（结果会缓存到 MaaState）
/// 内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub async fn find_wlroots_sockets_impl(state: Arc<MaaState>) -> Result<Vec<String>, String> {
    super::maa_library::ensure_loaded(&state)?;

    tokio::task::spawn_blocking(move || {
        // Linux 平台上，Toolkit::find_desktop_windows 返回项中的 window_name
        // 即为可用的 wayland socket 名称。
        let windows = catch_toolkit_ffi("MaaToolkitDesktopWindowList", Toolkit::find_desktop_windows)
            .and_then(|result| result.map_err(|e| e.to_string()))?;

        let mut result_sockets = Vec::new();
        for w in windows {
            let socket = w.window_name.trim();
            if !socket.is_empty() {
                result_sockets.push(socket.to_string());
            }
        }

        if let Ok(mut cached) = state.cached_wlroots_sockets.lock() {
            *cached = result_sockets.clone();
        }

        info!(
            "find_wlroots_sockets_impl: {} wlroots socket(s)",
            result_sockets.len()
        );
        Ok(result_sockets)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 查找 gamescope 实例（同一 display 上的 PipeWire 截图节点 + libei EIS socket）
/// 内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub async fn find_gamescope_instances_impl(
    state: Arc<MaaState>,
) -> Result<Vec<GamescopeInstance>, String> {
    super::maa_library::ensure_loaded(&state)?;

    tokio::task::spawn_blocking(move || {
        ensure_linux_maafw_version()?;
        let instances = catch_toolkit_ffi(
            "MaaToolkitFindGamescopeInstances",
            Toolkit::find_gamescope_instances,
        )
        .and_then(|result| result.map_err(|e| e.to_string()))?;

        let result_instances: Vec<GamescopeInstance> = instances
            .into_iter()
            .map(|i| GamescopeInstance {
                display_no: i.display_no,
                pipewire_node_id: i.pipewire_node_id,
                eis_socket_path: i.eis_socket_path,
            })
            .collect();

        if let Ok(mut cached) = state.cached_gamescope_instances.lock() {
            *cached = result_instances.clone();
        }

        info!(
            "find_gamescope_instances_impl: {} instance(s)",
            result_instances.len()
        );
        Ok(result_instances)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ============================================================================
// 实例管理命令
// ============================================================================

/// 创建实例的内部实现（幂等操作，实例已存在时直接返回成功）。
pub fn create_instance_impl(state: &MaaState, instance_id: &str) -> Result<(), String> {
    info!("maa_create_instance called, instance_id: {}", instance_id);

    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;

    if instances.contains_key(instance_id) {
        debug!("maa_create_instance: instance already exists, returning success");
        return Ok(());
    }

    instances.insert(
        instance_id.to_string(),
        super::types::InstanceRuntime::default(),
    );
    info!("maa_create_instance success, instance_id: {}", instance_id);
    Ok(())
}

/// 销毁实例的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub fn destroy_instance_impl(state: &Arc<MaaState>, instance_id: &str) -> Result<(), String> {
    info!("destroy_instance_impl called, instance_id: {}", instance_id);

    let (removed_instance, cleanup_config) = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let old_config = instances
            .get(instance_id)
            .and_then(|inst| inst.controller_config.clone());
        let removed_instance = instances.remove(instance_id);

        let cleanup_config = if removed_instance.is_some() {
            info!(
                "destroy_instance_impl success, instance_id: {}",
                instance_id
            );
            old_config.filter(|cfg| {
                !instances
                    .values()
                    .any(|inst| inst.controller_config.as_ref() == Some(cfg))
            })
        } else {
            warn!(
                "destroy_instance_impl: instance not found, instance_id: {}",
                instance_id
            );
            None
        };
        (removed_instance, cleanup_config)
    };

    // 在 instances 锁外析构 InstanceRuntime（含断开 agent、回收子进程与销毁 Tasker/Controller）。
    drop(removed_instance);

    // ControllerPool: 清理不再被任何实例使用的条目（同样在锁外 drop）。
    let removed_pool_ctrl = if let Some(cfg) = cleanup_config {
        state.controller_pool.lock().ok().and_then(|mut pool| {
            let removed = pool.remove(&cfg);
            info!("ControllerPool: cleaned up entry after instance destroy");
            removed
        })
    } else {
        None
    };
    drop(removed_pool_ctrl);

    if let Ok(mut log_buffer) = state.log_buffer.lock() {
        log_buffer.clear_instance(instance_id);
    }

    Ok(())
}

/// 断开游戏窗口的结果
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ReleaseControllerOutcome {
    Released,
    NotConnected,
    /// 有任务在运行，或正在开始任务（见 `window_hold`）
    Busy,
}

/// 只断开游戏窗口（可从 Tauri 命令和 HTTP 处理器共享调用）
///
/// 释放控制器以及持有它的 Tasker 和 Agent；连接池中没有其他实例在用的控制器也一并释放，
/// 截图会话才会真正关闭。实例、已加载的资源、运行日志和任务结果都保留，下次开始任务时重新连接即可。
pub fn release_controller_impl(
    state: &Arc<MaaState>,
    instance_id: &str,
) -> Result<ReleaseControllerOutcome, String> {
    let is_busy = |instance: &super::types::InstanceRuntime| -> Result<bool, String> {
        Ok(instance.tasker.as_ref().is_some_and(|t| t.running())
            || super::window_hold::is_window_held(state, instance_id)?)
    };

    {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        match instances.get(instance_id) {
            Some(instance) if instance.controller.is_some() => {
                if is_busy(instance)? {
                    return Ok(ReleaseControllerOutcome::Busy);
                }
            }
            _ => return Ok(ReleaseControllerOutcome::NotConnected),
        }
    }

    // Agent 持有控制器守卫，先停掉（同时递增启动代数，作废在途的 Agent 启动）。
    super::maa_agent::stop_agent_impl(state, instance_id)?;

    let (old_tasker, old_ctrl, cleanup_config) = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        // 停 Agent 期间可能刚好开始了任务，再确认一次。
        match instances.get(instance_id) {
            Some(instance) if instance.controller.is_some() => {
                if is_busy(instance)? {
                    return Ok(ReleaseControllerOutcome::Busy);
                }
            }
            _ => return Ok(ReleaseControllerOutcome::NotConnected),
        }
        let Some(instance) = instances.get_mut(instance_id) else {
            return Ok(ReleaseControllerOutcome::NotConnected);
        };
        // 移到锁外析构，避免与 `handle_task_callback` 产生锁序死锁。
        let old_tasker = instance.tasker.take();
        let old_ctrl = instance.controller.take();
        let cleanup_config = instance.controller_config.take().filter(|cfg| {
            !instances
                .values()
                .any(|inst| inst.controller_config.as_ref() == Some(cfg))
        });
        (old_tasker, old_ctrl, cleanup_config)
    };

    drop(old_tasker);
    drop(old_ctrl);

    let removed_pool_ctrl = cleanup_config.and_then(|cfg| {
        state
            .controller_pool
            .lock()
            .ok()
            .and_then(|mut pool| pool.remove(&cfg))
    });
    drop(removed_pool_ctrl);

    info!("release_controller_impl: released instance {}", instance_id);
    Ok(ReleaseControllerOutcome::Released)
}
// ============================================================================
// 控制器命令
// ============================================================================

fn win32_screencap_method_name(method: u64) -> &'static str {
    use maa_framework::common::Win32ScreencapMethod;
    if method == Win32ScreencapMethod::FRAME_POOL.bits() {
        "FramePool"
    } else if method == Win32ScreencapMethod::DXGI_DESKTOP_DUP_WINDOW.bits() {
        "DXGI_DesktopDup_Window"
    } else if method == Win32ScreencapMethod::SCREEN_DC.bits() {
        "ScreenDC"
    } else if method == Win32ScreencapMethod::PRINT_WINDOW.bits() {
        "PrintWindow"
    } else if method == Win32ScreencapMethod::GDI.bits() {
        "GDI"
    } else if method == Win32ScreencapMethod::DXGI_DESKTOP_DUP.bits() {
        "DXGI_DesktopDup"
    } else {
        "custom"
    }
}

/// Shared callback for Maa connection and resource events (message, details).
pub type MaaCallback = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// Try configured window captures in order, publishing one connection result.
fn connect_win32_ordered(
    state: &MaaState,
    instance_id: &str,
    config: ControllerConfig,
    on_event: &MaaCallback,
) -> Result<i64, String> {
    let ControllerConfig::Win32 {
        handle,
        screencap_method,
        screencap_fallbacks,
        mouse_method,
        keyboard_method,
        display_short_side,
        hdr_proxy,
        ..
    } = &config
    else {
        return Err("Ordered screenshot fallback requires a Win32 controller".to_string());
    };
    let use_hdr_proxy = hdr_proxy.unwrap_or(false);
    let target_short_side = display_short_side.unwrap_or(720);
    let mut methods = vec![*screencap_method];
    for method in screencap_fallbacks {
        if *method != 0 && !methods.contains(method) {
            methods.push(*method);
        }
    }
    #[cfg(target_os = "windows")]
    info!(
        "connect_win32_ordered target: {} ({})",
        win32_window_probe::describe_hwnd(*handle),
        win32_window_probe::describe_monitors()
    );
    let conn_id = next_synthetic_conn_id();
    let mut details = serde_json::json!({"ctrl_id": conn_id, "action": "Connect"});
    on_event("Controller.Action.Starting", &details.to_string());
    let mut last_controller = None;
    let mut selected_method = None;
    let mut failures = Vec::new();
    for method in methods {
        use maa_framework::common::{Win32InputMethod, Win32ScreencapMethod};
        let name = win32_screencap_method_name(method);
        info!("Trying Win32 screenshot method {name} ({method})");
        // Native bitmask selection chooses the fastest candidate. Separate
        // controllers preserve the configured preference instead.
        let controller = match Controller::new_win32(
            *handle as *mut std::ffi::c_void,
            Win32ScreencapMethod::from_bits_truncate(method).bits(),
            Win32InputMethod::from_bits_truncate(*mouse_method).bits(),
            Win32InputMethod::from_bits_truncate(*keyboard_method).bits(),
        ) {
            Ok(controller) => controller,
            Err(error) => {
                failures.push(format!("{name}: {error}"));
                continue;
            }
        };
        if use_hdr_proxy {
            // HDR 代理模式下内层保持原生 1:1 客户区坐标，仅由外层 CustomController 执行短边缩放。
            controller
                .set_screenshot_use_raw_size(true)
                .map_err(|e| e.to_string())?;
        } else {
            controller
                .set_screenshot_target_short_side(target_short_side)
                .map_err(|e| e.to_string())?;
        }
        let connected = match controller.post_connection() {
            Ok(id) => controller.wait(id).succeeded() && controller.connected(),
            Err(error) => {
                warn!("Win32 {name} connection could not start: {error}");
                false
            }
        };
        last_controller = Some(controller);
        if connected {
            selected_method = Some(method);
            details["screencap_method"] = name.into();
            details["screencap_fallback"] = (method != *screencap_method).into();
            info!("Win32 screenshot method selected: {name} ({method})");
            break;
        }
        warn!("Win32 screenshot method {name} failed to connect");
        failures.push(format!("{name}: connection failed"));
    }
    if selected_method.is_none() {
        warn!(
            "All Win32 screenshot methods failed: {}",
            failures.join("; ")
        );
        details["error"] =
            "游戏截图初始化失败，已尝试全部截图方式（含回退）。请确认游戏窗口未最小化；双屏或双显卡环境请尝试切换无边框窗口或移至主显示器后重试。"
                .into();
    }
    let Some(native_controller) = last_controller else {
        on_event("Controller.Action.Failed", &details.to_string());
        return Err(details["error"]
            .as_str()
            .unwrap_or("无法创建游戏截图控制器")
            .to_string());
    };
    #[cfg(windows)]
    let controller: crate::hdr::ManagedController = if use_hdr_proxy {
        if let Some(method) = selected_method {
            match crate::hdr::controller_proxy::HdrControllerHandle::wrap(
                native_controller.clone(),
                *handle,
                method,
            ) {
                Ok(hdr_ctrl) => {
                    let _ = hdr_ctrl.set_screenshot_target_short_side(target_short_side);
                    let outer_ok = hdr_ctrl
                        .post_connection()
                        .map(|id| hdr_ctrl.wait(id).succeeded() && hdr_ctrl.connected())
                        .unwrap_or(false);
                    if outer_ok {
                        info!("HDR CustomController proxy attached (target_short_side={target_short_side})");
                        crate::hdr::ManagedController::HdrCustom(hdr_ctrl)
                    } else {
                        warn!("HDR CustomController 外层连接失败，回退原生 Win32Controller");
                        let _ = native_controller.set_screenshot_use_raw_size(false);
                        let _ = native_controller.set_screenshot_target_short_side(target_short_side);
                        crate::hdr::ManagedController::Native(native_controller)
                    }
                }
                Err(err) => {
                    warn!("HDR CustomController 包装失败，回退原生 Win32Controller: {err}");
                    let _ = native_controller.set_screenshot_use_raw_size(false);
                    let _ = native_controller.set_screenshot_target_short_side(target_short_side);
                    crate::hdr::ManagedController::Native(native_controller)
                }
            }
        } else {
            crate::hdr::ManagedController::Native(native_controller)
        }
    } else {
        crate::hdr::ManagedController::Native(native_controller)
    };
    #[cfg(not(windows))]
    let controller = crate::hdr::ManagedController::Native(native_controller);
    // Internal connection failures are hidden until the fallback chain ends.
    // Register the normal sink only after all connection work has completed.
    let sink = on_event.clone();
    controller
        .add_sink(move |message, detail| sink(message, detail))?;
    if selected_method.is_some() {
        let replaced = state
            .controller_pool
            .lock()
            .map_err(|e| e.to_string())?
            .insert(config.clone(), controller.clone());
        drop(replaced);
    }
    update_instance_controller(state, instance_id, controller, config)?;
    on_event(
        if selected_method.is_some() {
            "Controller.Action.Succeeded"
        } else {
            "Controller.Action.Failed"
        },
        &details.to_string(),
    );
    Ok(conn_id)
}

/// 连接控制器的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）。
/// `on_event(message, details)` 用于向客户端推送 Maa 回调事件。
pub async fn connect_controller_impl(
    state_arc: Arc<MaaState>,
    instance_id: String,
    config: ControllerConfig,
    on_event: MaaCallback,
) -> Result<i64, String> {
    super::maa_library::ensure_loaded(&state_arc)?;
    let config = normalize_win32_hdr_config(config);
    tokio::task::spawn_blocking(move || {
        // ControllerPool: 检查是否有可复用的已连接控制器
        let pooled = {
            let pool = state_arc
                .controller_pool
                .lock()
                .map_err(|e| e.to_string())?;
            pool.get(&config).filter(|c| c.connected()).cloned()
        };

        if let Some(pooled_ctrl) = pooled {
            info!(
                "ControllerPool hit: reusing connected controller for {:?}",
                config
            );

            let conn_id = next_synthetic_conn_id();

            update_instance_controller(&state_arc, &instance_id, pooled_ctrl, config)?;

            // 发送合成回调事件，前端无感知
            let details = format!(r#"{{"ctrl_id":{},"action":"Connect"}}"#, conn_id);
            on_event("Controller.Action.Starting", &details);
            on_event("Controller.Action.Succeeded", &details);

            return Ok(conn_id);
        }

        // Pool 中无可用控制器（不存在或已断连），移除过期条目并在锁外析构
        let stale_pooled = {
            let mut pool = state_arc
                .controller_pool
                .lock()
                .map_err(|e| e.to_string())?;
            pool.remove(&config)
        };
        drop(stale_pooled);

        info!(
            "ControllerPool miss: creating new controller for {:?}",
            config
        );
        if matches!(&config, ControllerConfig::Win32 { screencap_fallbacks, .. }
            if !screencap_fallbacks.is_empty())
        {
            return connect_win32_ordered(&state_arc, &instance_id, config, &on_event);
        }

        let controller: crate::hdr::ManagedController = match &config {
            ControllerConfig::Adb {
                adb_path,
                address,
                screencap_methods,
                input_methods,
                config,
                ..
            } => {
                let screencap = screencap_methods.parse::<u64>().map_err(|e| {
                    format!("Invalid screencap_methods '{}': {}", screencap_methods, e)
                })?;
                let input = input_methods
                    .parse::<u64>()
                    .map_err(|e| format!("Invalid input_methods '{}': {}", input_methods, e))?;
                let agent_path = get_maafw_dir()
                    .map(|p| p.join("MaaAgentBinary").to_string_lossy().to_string())
                    .unwrap_or_else(|_| "./MaaAgentBinary".to_string());

                AdbControllerBuilder::new(adb_path, address)
                    .screencap_methods(
                        maa_framework::common::AdbScreencapMethod::from_bits_truncate(screencap)
                            .bits(),
                    )
                    .input_methods(
                        maa_framework::common::AdbInputMethod::from_bits_truncate(input).bits(),
                    )
                    .config(config)
                    .agent_path(&agent_path)
                    .build()
                    .map_err(|e| e.to_string())?
                    .into()
            }
            ControllerConfig::Win32 {
                handle,
                screencap_method,
                mouse_method,
                keyboard_method,
                hdr_proxy,
                ..
            } => {
                let hwnd = *handle as *mut std::ffi::c_void;
                let native = Controller::new_win32(
                    hwnd,
                    maa_framework::common::Win32ScreencapMethod::from_bits_truncate(
                        *screencap_method,
                    )
                    .bits(),
                    maa_framework::common::Win32InputMethod::from_bits_truncate(*mouse_method)
                        .bits(),
                    maa_framework::common::Win32InputMethod::from_bits_truncate(*keyboard_method)
                        .bits(),
                )
                .map_err(|e| e.to_string())?;
                #[cfg(windows)]
                {
                    if hdr_proxy.unwrap_or(false) {
                        match crate::hdr::controller_proxy::HdrControllerHandle::wrap(
                            native.clone(),
                            *handle,
                            *screencap_method,
                        ) {
                            Ok(h) => crate::hdr::ManagedController::HdrCustom(h),
                            Err(err) => {
                                warn!("HDR CustomController 包装失败，回退原生 Win32Controller: {err}");
                                let _ = native.set_screenshot_use_raw_size(false);
                                native.into()
                            }
                        }
                    } else {
                        native.into()
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = hdr_proxy;
                    native.into()
                }
            }
            ControllerConfig::MacOS {
                handle,
                screencap_method,
                input_method,
                ..
            } => create_macos_controller(*handle, *screencap_method, *input_method)?.into(),
            ControllerConfig::WlRoots {
                wlr_socket_path,
                use_win32_vk_code,
                ..
            } => {
                // 迁移：WlRoots 已废弃，内部改用 Linux 控制器（Wlr 截图 + Wlr 输入）
                ensure_linux_maafw_version()?;
                let linux_config = build_linux_controller_config(
                    maa_framework::common::LinuxScreencapMethod::WLR.bits(),
                    maa_framework::common::LinuxInputMethod::WLR.bits(),
                    Some(wlr_socket_path.as_str()),
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(*use_win32_vk_code),
                );
                Controller::new_linux(&linux_config).map_err(|e| e.to_string())?.into()
            }
            ControllerConfig::PlayCover { address, uuid, .. } => {
                let uuid_str = uuid.as_deref().unwrap_or("");
                Controller::new_playcover(address, uuid_str).map_err(|e| e.to_string())?.into()
            }
            ControllerConfig::Gamepad {
                handle,
                gamepad_type,
                screencap_method,
                ..
            } => {
                let hwnd = *handle as *mut std::ffi::c_void;
                let gp_type = match gamepad_type.as_deref() {
                    Some("DualShock4") | Some("DS4") => {
                        maa_framework::common::GamepadType::DualShock4
                    }
                    _ => maa_framework::common::GamepadType::Xbox360,
                };
                let screencap = screencap_method
                    .map(maa_framework::common::Win32ScreencapMethod::from_bits_truncate)
                    .unwrap_or(maa_framework::common::Win32ScreencapMethod::DXGI_DESKTOP_DUP);

                Controller::new_gamepad(hwnd, gp_type, screencap).map_err(|e| e.to_string())?.into()
            }
            ControllerConfig::Linux {
                screencap_method,
                input_method,
                pipewire_source,
                wlr_socket_path,
                pw_socket_fd,
                pw_node_id,
                uinput_path,
                uinput_screen_width,
                uinput_screen_height,
                eis_socket_path,
                use_win32_vk_code,
                ..
            } => {
                ensure_linux_maafw_version()?;
                let mut pw_fd = *pw_socket_fd;
                let mut pw_node = *pw_node_id;

                // Portal 截图：在后端打开 ScreenCast 门户，FD 不离开后端进程
                if pipewire_source.as_deref() == Some("Portal") {
                    let token = {
                        let guard = state_arc
                            .portal_restore_token
                            .lock()
                            .map_err(|e| e.to_string())?;
                        guard.clone()
                    };

                    let helper = catch_toolkit_ffi(
                        "MaaToolkitPortalHelperCreate",
                        maa_framework::toolkit::PortalHelper::new,
                    )
                    .and_then(|result| result.map_err(|e| e.to_string()))?;

                    if let Some(t) = token.as_deref() {
                        if !t.is_empty() {
                            helper.set_restore_token(t).map_err(|e| e.to_string())?;
                        }
                    }
                    helper.set_persist(true);
                    if let Err(error) = helper.open_stream() {
                        // 保存的 restore token 失效时，下次连接不应继续复用它。
                        if token.as_deref().is_some_and(|value| !value.is_empty()) {
                            warn!(
                                "Portal open_stream failed with saved restore token; clearing stale token: {error}"
                            );
                            if let Ok(mut guard) = state_arc.portal_restore_token.lock() {
                                *guard = None;
                            }
                        }
                        return Err(error.to_string());
                    }

                    pw_fd = Some(helper.get_pipewire_fd());
                    pw_node = Some(helper.get_pipewire_node_id());

                    let new_token = helper.get_restore_token();
                    if !new_token.is_empty() {
                        if let Ok(mut guard) = state_arc.portal_restore_token.lock() {
                            *guard = Some(new_token);
                        }
                    }
                }

                let linux_config = build_linux_controller_config(
                    *screencap_method,
                    *input_method,
                    wlr_socket_path.as_deref(),
                    pw_fd,
                    pw_node,
                    uinput_path.as_deref(),
                    *uinput_screen_width,
                    *uinput_screen_height,
                    eis_socket_path.as_deref(),
                    *use_win32_vk_code,
                );
                Controller::new_linux(&linux_config).map_err(|e| e.to_string())?.into()
            }
        };

        // 注册回调（使用 on_event 抽象，Tauri 命令传入 emit_callback_event，HTTP 处理器传入无操作或 WebSocket 推送）
        let on_event_clone = on_event.clone();
        controller
            .add_sink(move |msg, detail| {
                on_event_clone(msg, detail);
            })
            .map_err(|e| e.to_string())?;

        let display_short_side = match &config {
            ControllerConfig::Adb {
                display_short_side, ..
            }
            | ControllerConfig::Win32 {
                display_short_side, ..
            }
            | ControllerConfig::MacOS {
                display_short_side, ..
            }
            | ControllerConfig::WlRoots {
                display_short_side, ..
            }
            | ControllerConfig::Gamepad {
                display_short_side, ..
            }
            | ControllerConfig::PlayCover {
                display_short_side, ..
            }
            | ControllerConfig::Linux {
                display_short_side, ..
            } => display_short_side.unwrap_or(720),
        };

        if let Err(e) = controller.set_screenshot_target_short_side(display_short_side) {
            warn!(
                "Failed to set screenshot target short side to {}: {}",
                display_short_side, e
            );
        }

        // 发起连接
        let conn_id = controller.post_connection().map_err(|e| e.to_string())?;

        // 存入 ControllerPool（被覆盖的旧控制器在锁外析构）
        let replaced_pooled = {
            let mut pool = state_arc
                .controller_pool
                .lock()
                .map_err(|e| e.to_string())?;
            pool.insert(config.clone(), controller.clone())
        };
        drop(replaced_pooled);

        // 更新实例状态
        debug!("Updating instance state...");
        update_instance_controller(&state_arc, &instance_id, controller, config)?;

        Ok(conn_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 获取连接状态的内部实现（通过 MaaControllerConnected API 查询）。
pub fn get_connection_status_impl(
    state: &MaaState,
    instance_id: &str,
) -> Result<ConnectionStatus, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;

    if instance.controller.as_ref().is_some_and(|c| c.connected()) {
        Ok(ConnectionStatus::Connected)
    } else {
        Ok(ConnectionStatus::Disconnected)
    }
}

// ============================================================================
// 资源命令
// ============================================================================

/// 加载资源的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub fn load_resource_impl(
    state: &MaaState,
    instance_id: &str,
    paths: &[String],
    on_event: MaaCallback,
    events: Option<&Arc<EventBus>>,
) -> Result<Vec<i64>, String> {
    info!(
        "load_resource_impl called, instance: {}, paths: {:?}",
        instance_id, paths
    );

    super::maa_library::ensure_loaded(state)?;

    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;

    // 创建或获取资源
    if instance.resource.is_none() {
        let res = Resource::new().map_err(|e| e.to_string())?;

        // 注册回调
        let on_event_clone = on_event.clone();
        res.add_sink(move |msg, detail| {
            on_event_clone(msg, detail);
        })
        .map_err(|e| e.to_string())?;

        // 注册 MXU Custom Actions
        if let Some(event_bus) = events {
            if let Err(e) =
                crate::mxu_actions::register_all_mxu_actions(&res, event_bus, instance_id)
            {
                warn!("Failed to register MXU custom actions: {}", e);
            }
        }

        instance.resource = Some(res);
    }

    let Some(resource) = instance.resource.as_ref() else {
        return Err("Resource not initialized".to_string());
    };
    let mut res_ids = Vec::new();

    for path in paths {
        let normalized = normalize_path(path).to_string_lossy().to_string();
        match resource.post_bundle(&normalized) {
            Ok(job) => {
                info!("Posted resource bundle: {} -> id: {}", normalized, job.id);
                res_ids.push(job.id);
            }
            Err(e) => {
                warn!("Failed to post resource bundle {}: {}", normalized, e);
            }
        }
    }

    Ok(res_ids)
}

/// 检查资源是否已加载的内部实现（通过 MaaResourceLoaded API 查询）。
pub fn is_resource_loaded_impl(state: &MaaState, instance_id: &str) -> Result<bool, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;

    Ok(instance.resource.as_ref().is_some_and(|r| r.loaded()))
}

/// 获取已加载资源 hash 值的内部实现（用于完整性校验）。
pub fn get_resource_hash_impl(
    state: &MaaState,
    instance_id: &str,
) -> Result<Option<String>, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;

    match instance.resource.as_ref() {
        Some(r) => match r.hash() {
            Ok(h) => Ok(Some(h)),
            Err(e) => {
                warn!("Failed to get resource hash for {}: {}", instance_id, e);
                Ok(None)
            }
        },
        None => Ok(None),
    }
}

/// 销毁资源的内部实现（用于切换资源时重新创建）。
pub fn destroy_resource_impl(state: &MaaState, instance_id: &str) -> Result<(), String> {
    let (old_tasker, old_resource) = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances
            .get_mut(instance_id)
            .ok_or("Instance not found")?;

        // 移出旧 tasker 与资源到锁外析构，避免持锁等待回调线程。
        (instance.tasker.take(), instance.resource.take())
    };
    drop(old_tasker);
    drop(old_resource);

    Ok(())
}

// ============================================================================
// 任务命令
// ============================================================================

/// 运行任务（异步，通过回调通知完成状态）
/// 运行单个任务的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub fn run_task_impl(
    events: &Arc<EventBus>,
    state: &Arc<MaaState>,
    instance_id: &str,
    entry: &str,
    pipeline_override: &str,
    selected_task_id: Option<&str>,
) -> Result<i64, String> {
    let _task_start = super::update::reserve_task_start(state)?;
    // 提前声明在锁守卫之前，确保即使重建过程中提前 `?` 返回也在释放 instances 锁后 drop。
    let mut stale_tasker: Option<crate::hdr::BoundTasker> = None;
    let task_id = {
        let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;

        let resource = instance.resource.as_ref().ok_or("Resource not loaded")?;
        let controller = instance
            .controller
            .as_ref()
            .ok_or("Controller not connected")?
            .clone();

        // 创建或获取 tasker
        let needs_new_tasker = match instance.tasker.as_ref() {
            None => true,
            Some(t) => !t.inited(),
        };
        if needs_new_tasker {
            if instance.tasker.is_some() {
                warn!("[run_task] Existing tasker is not initialized, discarding and rebuilding...");
                stale_tasker = instance.tasker.take();
            }

            let tasker = Tasker::new().map_err(|e| e.to_string())?;

            let events_for_sink = Arc::clone(events);
            let maa_state_for_sink = Arc::clone(state);
            let instance_id_for_sink = instance_id.to_string();
            tasker
                .add_sink(move |msg, detail| {
                    handle_task_callback(
                        &maa_state_for_sink,
                        &events_for_sink,
                        &instance_id_for_sink,
                        msg,
                        detail,
                    );
                    emit_instance_callback(&events_for_sink, &instance_id_for_sink, msg, detail);
                })
                .map_err(|e| e.to_string())?;

            let events_for_context_sink = Arc::clone(events);
            let instance_id_for_context_sink = instance_id.to_string();
            tasker
                .add_context_sink(move |msg, detail| {
                    // 遥测：把失败节点挂到任务 Span 下，形成失败链路
                    super::telemetry::on_node_event(&instance_id_for_context_sink, msg, detail);
                    emit_instance_callback(
                        &events_for_context_sink,
                        &instance_id_for_context_sink,
                        msg,
                        detail,
                    );
                })
                .map_err(|e| e.to_string())?;

            controller.bind_tasker(&tasker, resource)?;

            instance.tasker = Some(crate::hdr::BoundTasker::new(tasker, controller));
        }

        let Some(tasker) = instance.tasker.as_ref() else {
            return Err("Tasker not created".to_string());
        };

        if !tasker.inited() {
            return Err("Tasker not initialized even after rebuild".to_string());
        }

        let job = tasker
            .post_task(entry, pipeline_override)
            .map_err(|e| e.to_string())?;
        let task_id = job.id;
        if task_id == 0 {
            return Err("MaaTaskerPostTask returned an invalid task ID".to_string());
        }

        instance.stop_token = None;
        instance.stop_in_progress = false;
        instance.stop_started_at = None;
        if instance.task_ids.is_empty() {
            instance.task_failed = false;
            instance.task_run_state = Default::default();
        }
        let run = &mut instance.task_run_state;
        if !instance.task_ids.contains(&task_id) {
            instance.task_ids.push(task_id);
            run.pending_task_ids.push(task_id);
        }
        if let Some(selected_id) = selected_task_id {
            run.mappings.insert(task_id, selected_id.to_string());
            run.statuses.insert(selected_id.to_string(), "pending".to_string());
        }
        run.overall_status = Some("Running".to_string());

        task_id
    };
    drop(stale_tasker);

    Ok(task_id)
}

/// 获取任务状态的内部实现。
pub fn get_task_status_impl(
    state: &MaaState,
    instance_id: &str,
    task_id: i64,
) -> Result<TaskStatus, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;
    let tasker = instance.tasker.as_ref().ok_or("Tasker not created")?;

    let status = tasker
        .get_task_detail(task_id)
        .map_err(|e| e.to_string())?
        .map(|d| d.status)
        .unwrap_or(MaaStatus::INVALID);

    let result = match status {
        MaaStatus::PENDING => TaskStatus::Pending,
        MaaStatus::RUNNING => TaskStatus::Running,
        MaaStatus::SUCCEEDED => TaskStatus::Succeeded,
        _ => TaskStatus::Failed,
    };

    Ok(result)
}

/// 显式停止请求（实例 id → 请求时刻）。
/// 桌面端与 Web 端共用同一后端进程：把「用户主动停止」的事实放在这里，
/// 通知结算时读取即可，不再依赖某一侧前端的内存标记。
static STOP_REQUESTS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, Instant>>,
> = std::sync::OnceLock::new();

/// 停止请求的有效期：正常结算在秒级完成，超过这个时间视为残留。
const STOP_REQUEST_TTL: Duration = Duration::from_secs(300);

fn stop_requests() -> &'static std::sync::Mutex<std::collections::HashMap<String, Instant>> {
    STOP_REQUESTS.get_or_init(Default::default)
}

fn record_stop_request(instance_id: &str) {
    if let Ok(mut map) = stop_requests().lock() {
        let now = Instant::now();
        map.retain(|_, at| now.duration_since(*at) < STOP_REQUEST_TTL);
        map.insert(instance_id.to_string(), now);
        info!("[stop-request#{}] 记录用户主动停止", instance_id);
    }
}

/// 新一轮在实例锁内启动，丢弃上一轮因快速重启而尚未消费的停止标记。
pub(super) fn clear_previous_stop_request(instance_id: &str) {
    if let Ok(mut map) = stop_requests().lock() {
        map.remove(instance_id);
    }
}

/// 取走一次停止请求标记的内部实现：返回 true 表示本轮由用户主动停止。
pub fn take_stop_request_impl(instance_id: &str) -> bool {
    if let Ok(mut map) = stop_requests().lock() {
        let now = Instant::now();
        map.retain(|_, at| now.duration_since(*at) < STOP_REQUEST_TTL);
        if let Some(at) = map.remove(instance_id) {
            return now.duration_since(at) < STOP_REQUEST_TTL;
        }
    }
    false
}

/// 停止任务
/// 停止任务的内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
/// 返回本次停止令牌；过期的重试返回 None，不触碰新一轮状态。
pub fn stop_task_impl(
    state: &MaaState,
    instance_id: &str,
    expected: Option<&str>,
) -> Result<Option<String>, String> {
    let mut instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get_mut(instance_id).ok_or("Instance not found")?;
    let token = if let Some(token) = expected {
        if instance.stop_token.as_deref() != Some(token) {
            return Ok(None);
        }
        token.to_owned()
    } else {
        let token = sentry::types::random_uuid().to_string();
        instance.start_generation = instance.start_generation.wrapping_add(1);
        instance.stop_token = Some(token.clone());
        token
    };
    #[cfg(windows)]
    {
        instance.task_power = None;
    }
    let Some(tasker) = instance.tasker.as_ref() else {
        instance.stop_in_progress = true;
        instance.stop_started_at = Some(Instant::now());
        return Ok(Some(token));
    };

    if instance.stop_in_progress {
        if !tasker.running() {
            instance.stop_in_progress = false;
            instance.stop_started_at = None;
            return Ok(Some(token));
        }
        let elapsed = instance
            .stop_started_at
            .map(|t| t.elapsed())
            .unwrap_or(Duration::from_secs(0));
        if elapsed < Duration::from_millis(500) {
            return Ok(Some(token));
        }
    }

    instance.stop_in_progress = true;
    instance.stop_started_at = Some(Instant::now());
    instance.task_ids.clear();

    // 将剩余 pending 任务标记为 failed，更新整体状态
    {
        let state = &mut instance.task_run_state;
        for status in state.statuses.values_mut() {
            if status == "pending" || status == "running" {
                *status = "failed".to_string();
            }
        }
        state.overall_status = Some("Failed".to_string());
    }

    // 遥测：用户取消，以 cancelled 结束当前运行的 Transaction（幂等，仅首次生效）
    super::telemetry::on_run_cancelled(instance_id);

    // 记录取消意图：Web 端与桌面端都从这里读取，统一判断手动停止通知条件
    record_stop_request(instance_id);

    tasker.post_stop().map_err(|e| e.to_string())?;
    Ok(Some(token))
}

/// 覆盖已提交任务的 Pipeline 配置（用于运行中修改尚未执行的任务选项）
/// 内部实现（可从 Tauri 命令和 HTTP 处理器共享调用）
pub fn override_pipeline_impl(
    state: &Arc<MaaState>,
    instance_id: &str,
    task_id: i64,
    pipeline_override: &str,
) -> Result<bool, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;
    let tasker = instance.tasker.as_ref().ok_or("Tasker not created")?;

    tasker
        .override_pipeline(task_id, pipeline_override)
        .map_err(|e| e.to_string())
}

/// 检查实例是否正在运行的内部实现。
pub fn is_running_impl(state: &MaaState, instance_id: &str) -> Result<bool, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;

    Ok(instance.tasker.as_ref().is_some_and(|t| t.running()))
}

// ============================================================================
// 控制器输入命令
// ============================================================================

/// 发起点击请求（内部实现）
pub fn post_click_impl(state: &MaaState, instance_id: &str, x: i32, y: i32) -> Result<i64, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;
    let controller = instance
        .controller
        .as_ref()
        .ok_or("Controller not connected")?;
    controller.post_click(x, y).map_err(|e| e.to_string())
}

// ============================================================================
// 截图命令
// ============================================================================

/// 发起截图请求（内部实现）
pub fn post_screencap_impl(state: &MaaState, instance_id: &str) -> Result<i64, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;
    let controller = instance
        .controller
        .as_ref()
        .ok_or("Controller not connected")?;
    controller.post_screencap().map_err(|e| e.to_string())
}

/// 获取缓存的截图（内部实现，返回 base64 编码的 PNG 图像）
pub fn get_cached_image_impl(state: &MaaState, instance_id: &str) -> Result<String, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    let instance = instances.get(instance_id).ok_or("Instance not found")?;
    let controller = instance
        .controller
        .as_ref()
        .ok_or("Controller not connected")?;

    let buffer = controller.cached_image().map_err(|e| e.to_string())?;
    let data = buffer
        .to_vec()
        .ok_or("Failed to convert image buffer".to_string())?;

    if data.is_empty() {
        return Err("No image data available".to_string());
    }

    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let base64_str = STANDARD.encode(&data);
    Ok(format!("data:image/png;base64,{}", base64_str))
}

/// 抓取一帧并返回原始画面尺寸，供客户端在连接窗口/启动自动流时识别画面比例。
///
/// 这里只返回宽高，不把整张 PNG 传给前端；PNG IHDR 固定在偏移 16..24。
pub fn capture_frame_size_impl(state: &MaaState, instance_id: &str) -> Result<[u32; 2], String> {
    // Clone the cheap controller handle and drop the global instances lock before
    // waiting: blocking on `wait(id)` while holding it would stall the screenshot
    // service, task control and every other IPC/HTTP request, and could deadlock if
    // a controller callback needs the same map.
    let controller = {
        let instances = state.instances.lock().map_err(|e| e.to_string())?;
        let instance = instances.get(instance_id).ok_or("Instance not found")?;
        instance.controller.clone().ok_or("Controller not connected")?
    };

    let id = controller.post_screencap().map_err(|e| e.to_string())?;
    if !controller.wait(id).succeeded() {
        return Err("截图失败，无法识别游戏画面比例".to_string());
    }
    let buffer = controller.cached_image().map_err(|e| e.to_string())?;
    let data = buffer
        .to_vec()
        .ok_or("Failed to convert image buffer".to_string())?;
    if data.len() < 24 || &data[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err("截图数据不是有效的 PNG".to_string());
    }
    let width = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
    let height = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
    if width == 0 || height == 0 {
        return Err("截图尺寸无效".to_string());
    }
    Ok([width, height])
}

/// 订阅实例实时截图的内部实现（须在 tokio 运行时上下文中调用）。
pub fn screenshot_subscribe_impl(
    state: Arc<MaaState>,
    instance_id: String,
    subscriber_id: String,
    interval_ms: u64,
) -> Result<(), String> {
    let handle = tokio::runtime::Handle::try_current()
        .map_err(|e| format!("tokio runtime unavailable: {e}"))?;
    state.screenshot_service.subscribe(
        state.clone(),
        instance_id,
        subscriber_id,
        interval_ms,
        handle,
    );
    Ok(())
}

/// 取消实例实时截图订阅的内部实现。
pub fn screenshot_unsubscribe_impl(
    state: &MaaState,
    instance_id: &str,
    subscriber_id: &str,
) -> Result<(), String> {
    state
        .screenshot_service
        .unsubscribe(instance_id, subscriber_id);
    Ok(())
}

#[cfg(test)]
mod dual_monitor_window_tests {
    use super::*;

    #[test]
    fn merges_enum_windows_and_toolkit_without_duplicates() {
        let enum_list = vec![
            DesktopWindowCandidate {
                handle: 0x1001,
                class_name: "UnityWndClass".into(),
                window_name: "星布谷地".into(),
                visible: true,
                iconic: false,
                cloaked: false,
                client_width: 1920,
                client_height: 1080,
                window_rect: Some([-1920, 0, 0, 1080]),
                primary_monitor: Some(false),
                from_enum_windows: true,
            },
            DesktopWindowCandidate {
                handle: 0x2002,
                class_name: "Chrome_WidgetWin_1".into(),
                window_name: "Browser".into(),
                visible: true,
                iconic: false,
                cloaked: false,
                client_width: 1200,
                client_height: 800,
                window_rect: Some([0, 0, 1200, 800]),
                primary_monitor: Some(true),
                from_enum_windows: true,
            },
        ];
        // 模拟 MaaToolkit GetTopWindow 断链漏掉副屏 0x1001，仅返回 0x2002 与一个额外句柄 0x3003
        let toolkit_list = vec![
            DesktopWindowCandidate {
                handle: 0x2002,
                class_name: "Chrome_WidgetWin_1".into(),
                window_name: "Browser".into(),
                visible: true,
                iconic: false,
                cloaked: false,
                client_width: 0,
                client_height: 0,
                window_rect: Some([0, 0, 0, 0]),
                primary_monitor: None,
                from_enum_windows: false,
            },
            DesktopWindowCandidate {
                handle: 0x3003,
                class_name: "UnityWndClass".into(),
                window_name: "PetitPlanet".into(),
                visible: true,
                iconic: false,
                cloaked: false,
                client_width: 0,
                client_height: 0,
                window_rect: Some([0, 0, 0, 0]),
                primary_monitor: None,
                from_enum_windows: false,
            },
        ];

        let merged = merge_window_candidates(enum_list, toolkit_list);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].handle, 0x1001);
        assert!(merged[0].from_enum_windows);
        assert_eq!(merged[1].handle, 0x2002);
        assert!(merged[1].from_enum_windows);
        assert_eq!(merged[2].handle, 0x3003);
        assert!(!merged[2].from_enum_windows);
    }

    #[test]
    fn prefers_visible_full_size_secondary_monitor_game_window() {
        let class_re = regex::Regex::new("^(UnityWndClass|UnrealWindow)$").unwrap();
        let window_re = regex::Regex::new(r"^\s*(Petit\s*Planet|星布谷地)\s*$").unwrap();

        let candidates = vec![
            // 隐形 Unity 辅助窗口（不可见应被过滤）
            DesktopWindowCandidate {
                handle: 0x10,
                class_name: "UnityWndClass".into(),
                window_name: "星布谷地".into(),
                visible: false,
                iconic: false,
                cloaked: false,
                client_width: 1280,
                client_height: 720,
                window_rect: Some([0, 0, 1280, 720]),
                primary_monitor: Some(true),
                from_enum_windows: true,
            },
            // 位于其他虚拟桌面的 cloaked 窗口
            DesktopWindowCandidate {
                handle: 0x11,
                class_name: "UnityWndClass".into(),
                window_name: "星布谷地".into(),
                visible: true,
                iconic: false,
                cloaked: true,
                client_width: 1920,
                client_height: 1080,
                window_rect: Some([0, 0, 1920, 1080]),
                primary_monitor: Some(true),
                from_enum_windows: true,
            },
            // 0x0 占位子窗
            DesktopWindowCandidate {
                handle: 0x12,
                class_name: "UnityWndClass".into(),
                window_name: "星布谷地".into(),
                visible: true,
                iconic: false,
                cloaked: false,
                client_width: 0,
                client_height: 0,
                window_rect: Some([0, 0, 0, 0]),
                primary_monitor: Some(true),
                from_enum_windows: true,
            },
            // 最小化窗口
            DesktopWindowCandidate {
                handle: 0x13,
                class_name: "UnityWndClass".into(),
                window_name: "PetitPlanet".into(),
                visible: true,
                iconic: true,
                cloaked: false,
                client_width: 0,
                client_height: 0,
                window_rect: Some([-32000, -32000, -31840, -31972]),
                primary_monitor: Some(false),
                from_enum_windows: true,
            },
            // 位于左侧副屏（负坐标）的真实 1920x1080 游戏窗口
            DesktopWindowCandidate {
                handle: 0x14,
                class_name: "UnityWndClass".into(),
                window_name: "星布谷地".into(),
                visible: true,
                iconic: false,
                cloaked: false,
                client_width: 1920,
                client_height: 1080,
                window_rect: Some([-1920, 0, 0, 1080]),
                primary_monitor: Some(false),
                from_enum_windows: true,
            },
        ];

        let matched =
            select_matching_desktop_windows(&candidates, Some(&class_re), Some(&window_re));
        let handles: Vec<u64> = matched.iter().map(|(_, w)| w.handle).collect();
        assert_eq!(handles, vec![0x14, 0x12, 0x13, 0x11]);
    }

    #[test]
    fn collects_near_miss_candidates_for_zero_match_diagnostics() {
        let class_re = regex::Regex::new("^(UnityWndClass|UnrealWindow)$").unwrap();
        let window_re = regex::Regex::new(r"^\s*(Petit\s*Planet|星布谷地)\s*$").unwrap();

        let candidates = vec![
            DesktopWindowCandidate {
                handle: 0x21,
                class_name: "Chrome_WidgetWin_1".into(),
                window_name: "HoYoPlay".into(),
                visible: true,
                iconic: false,
                cloaked: false,
                client_width: 1280,
                client_height: 720,
                window_rect: Some([0, 0, 1280, 720]),
                primary_monitor: Some(true),
                from_enum_windows: true,
            },
            DesktopWindowCandidate {
                handle: 0x22,
                class_name: "UnityWndClass".into(),
                window_name: "星布谷地".into(),
                visible: false,
                iconic: false,
                cloaked: false,
                client_width: 1920,
                client_height: 1080,
                window_rect: Some([-1920, 0, 0, 1080]),
                primary_monitor: Some(false),
                from_enum_windows: true,
            },
            DesktopWindowCandidate {
                handle: 0x23,
                class_name: "Qt5152QWindowIcon".into(),
                window_name: "PetitPlanet Launcher".into(),
                visible: true,
                iconic: false,
                cloaked: false,
                client_width: 1280,
                client_height: 720,
                window_rect: Some([0, 0, 1280, 720]),
                primary_monitor: Some(true),
                from_enum_windows: true,
            },
        ];

        assert!(
            select_matching_desktop_windows(&candidates, Some(&class_re), Some(&window_re))
                .is_empty()
        );
        let near = collect_near_miss_windows(&candidates, Some(&class_re), Some(&window_re));
        let handles: Vec<u64> = near.iter().map(|w| w.handle).collect();
        assert_eq!(handles, vec![0x22, 0x23]);
    }

    #[test]
    fn maps_all_win32_screencap_method_names() {
        use maa_framework::common::Win32ScreencapMethod;
        assert_eq!(
            win32_screencap_method_name(Win32ScreencapMethod::FRAME_POOL.bits()),
            "FramePool"
        );
        assert_eq!(
            win32_screencap_method_name(Win32ScreencapMethod::DXGI_DESKTOP_DUP_WINDOW.bits()),
            "DXGI_DesktopDup_Window"
        );
        assert_eq!(
            win32_screencap_method_name(Win32ScreencapMethod::SCREEN_DC.bits()),
            "ScreenDC"
        );
        assert_eq!(
            win32_screencap_method_name(Win32ScreencapMethod::PRINT_WINDOW.bits()),
            "PrintWindow"
        );
        assert_eq!(
            win32_screencap_method_name(Win32ScreencapMethod::GDI.bits()),
            "GDI"
        );
    }
}

#[cfg(test)]
mod linux_controller_tests {
    use super::*;

    #[test]
    fn builds_gamescope_and_portal_linux_configs() {
        use maa_framework::common::{LinuxInputMethod, LinuxScreencapMethod};

        let gamescope = build_linux_controller_config(
            LinuxScreencapMethod::PIPEWIRE.bits(),
            LinuxInputMethod::LIBEI.bits(),
            None,
            None,
            Some(42),
            None,
            None,
            None,
            Some("/run/user/1000/gamescope-0-ei"),
            Some(true),
        );
        assert_eq!(gamescope.screencap_method, LinuxScreencapMethod::PIPEWIRE.bits());
        assert_eq!(gamescope.input_method, LinuxInputMethod::LIBEI.bits());
        assert_eq!(gamescope.pw_node_id, Some(42));
        assert_eq!(
            gamescope.eis_socket_path.as_deref(),
            Some("/run/user/1000/gamescope-0-ei")
        );
        assert_eq!(gamescope.use_win32_vk_code, Some(true));

        let portal = build_linux_controller_config(
            LinuxScreencapMethod::PIPEWIRE.bits(),
            LinuxInputMethod::UINPUT.bits(),
            None,
            Some(9),
            Some(8),
            Some("/dev/uinput"),
            Some(1920),
            Some(1080),
            None,
            Some(true),
        );
        assert_eq!(portal.screencap_method, LinuxScreencapMethod::PIPEWIRE.bits());
        assert_eq!(portal.input_method, LinuxInputMethod::UINPUT.bits());
        assert_eq!(portal.pw_socket_fd, Some(9));
        assert_eq!(portal.pw_node_id, Some(8));
        assert_eq!(portal.uinput_path.as_deref(), Some("/dev/uinput"));
        assert_eq!(portal.uinput_screen_width, Some(1920));
        assert_eq!(portal.uinput_screen_height, Some(1080));
        assert_eq!(portal.use_win32_vk_code, Some(true));
    }

    #[test]
    fn toolkit_panics_become_readable_errors() {
        let result = catch_toolkit_ffi::<()>("MaaToolkitDesktopWindowList", || panic!("boom"));
        let error = result.unwrap_err();
        assert!(error.contains("MaaToolkitDesktopWindowList"));
        assert!(error.contains("libMaaToolkit"));
        assert_eq!(catch_toolkit_ffi("ok", || 7), Ok(7));
    }

    #[test]
    fn linux_version_gate_accepts_supported_and_rejects_old() {
        assert!(linux_maafw_version_supported("5.14.2"));
        assert!(linux_maafw_version_supported("v5.13.0-beta.3"));
        assert!(!linux_maafw_version_supported("5.12.1"));
        assert!(!linux_maafw_version_supported("garbage"));
    }
}

#[cfg(test)]
mod stop_request_tests {
    use super::*;

    #[test]
    fn restarting_drops_only_the_previous_stop() {
        let id = "unit-test-restart";
        record_stop_request(id);
        clear_previous_stop_request(id);
        assert!(!take_stop_request_impl(id));
        record_stop_request(id);
        assert!(take_stop_request_impl(id));
    }

    #[test]
    fn stop_request_is_single_use() {
        let id = "unit-test-single-use";
        record_stop_request(id);
        assert!(take_stop_request_impl(id));
        assert!(!take_stop_request_impl(id));
    }

    #[test]
    fn stop_request_is_per_instance() {
        record_stop_request("unit-test-a");
        assert!(!take_stop_request_impl("unit-test-b"));
        assert!(take_stop_request_impl("unit-test-a"));
    }
}
