//! 基于 `maa_framework::sys::MaaCustomControllerCreate` 的零 PNG 编解码 HDR 代理控制器。
//!
//! 关键设计：
//! 1. **零编解码**：直接使用 `MaaImageBufferSetRawData(..., CV_8UC3=16)`（FP16 路径）与
//!    `MaaImageBufferGetRawData -> SetRawData`（SDR 透传路径），绕过高层 `CustomControllerCallback` 的强制 PNG 编解码；
//! 2. **零二次缩放**：内层 `inner: Win32Controller` 强制启用 `set_screenshot_use_raw_size(true)`（原生 1:1 客户区坐标），
//!    仅在外层 `CustomController` 设置 `set_screenshot_target_short_side(display_short_side)`；
//! 3. **零内存泄漏 / 零 UAF**：`HdrControllerHandle::drop` 严格按
//!    `ClearSinks -> 释放 sink 回调 -> MaaControllerDestroy -> drop(Box::from_raw(ctx_ptr))` 顺序释放；
//! 4. **零 FFI panic UB**：所有 `extern "C"` trampoline 均用 `catch_unwind` 兜底。

use super::display::{query_window_hdr_info, window_monitor_handle, MonitorHdrInfo};
use super::ffi::CUSTOM_CALLBACKS;
use super::wgc_capture::{CaptureError, WgcHdrCapturer};
use super::{compute_exposure_scale, global_config, HdrCaptureMode};
use maa_framework::agent_client::AgentClient;
use maa_framework::buffer::MaaImageBuffer;
use maa_framework::callback::EventCallback;
use maa_framework::common::{MaaId, MaaStatus};
use maa_framework::controller::Controller;
use maa_framework::resource::Resource;
use maa_framework::sys;
use maa_framework::tasker::Tasker;
use std::collections::HashMap;
use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const CV_8UC3: i32 = 16;
const HDR_QUERY_INTERVAL: Duration = Duration::from_secs(1);
const TRANSIENT_RESET_THRESHOLD: u32 = 5;
const DEVICE_LOST_COOLDOWN: Duration = Duration::from_secs(5);
const FATAL_BACKOFF_FIRST: Duration = Duration::from_secs(30);
const FATAL_BACKOFF_SECOND: Duration = Duration::from_secs(60);
const WARN_LOG_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ErrorKind {
    Transient,
    WindowUnavailable,
    DeviceLost,
    Fatal,
}

impl From<&CaptureError> for ErrorKind {
    fn from(err: &CaptureError) -> Self {
        match err {
            CaptureError::Transient(_) => Self::Transient,
            CaptureError::WindowUnavailable(_) => Self::WindowUnavailable,
            CaptureError::DeviceLost(_) => Self::DeviceLost,
            CaptureError::Fatal(_) => Self::Fatal,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FailureDecision {
    drop_capturer: bool,
    summary: &'static str,
}

/// 按错误类型分流的退避状态机：
/// - `Transient` 保留帧池仅本帧回退 8-bit，连续 >=5 次后释放重建；
/// - `WindowUnavailable` 立即释放帧池且不进长退避；
/// - `DeviceLost` 释放帧池并冷却 5s；
/// - `Fatal` 释放帧池并指数退避（30s -> 60s -> 暂停，直至 HDR 模式或显示器 HMONITOR 变更）。
#[derive(Debug, Default)]
struct ErrorBackoffState {
    transient_streak: u32,
    fatal_failures: u32,
    fatal_paused: bool,
    cooldown_until: Option<Instant>,
    last_mode: Option<HdrCaptureMode>,
    last_monitor: Option<isize>,
}

impl ErrorBackoffState {
    fn sync_context(&mut self, mode: HdrCaptureMode, monitor_handle: isize) -> bool {
        let changed = self.last_mode.is_some_and(|m| m != mode)
            || self.last_monitor.is_some_and(|h| h != monitor_handle);
        self.last_mode = Some(mode);
        self.last_monitor = Some(monitor_handle);
        if changed {
            let was_paused_or_backing_off =
                self.fatal_paused || self.fatal_failures > 0 || self.cooldown_until.is_some();
            self.transient_streak = 0;
            self.fatal_failures = 0;
            self.fatal_paused = false;
            self.cooldown_until = None;
            return was_paused_or_backing_off;
        }
        false
    }

    fn is_blocked(&self, now: Instant) -> bool {
        self.fatal_paused || self.cooldown_until.is_some_and(|until| now < until)
    }

    fn on_success(&mut self) {
        self.transient_streak = 0;
        self.fatal_failures = 0;
        self.fatal_paused = false;
        self.cooldown_until = None;
    }

    fn on_failure(&mut self, kind: ErrorKind, now: Instant) -> FailureDecision {
        match kind {
            ErrorKind::Transient => {
                self.transient_streak = self.transient_streak.saturating_add(1);
                if self.transient_streak >= TRANSIENT_RESET_THRESHOLD {
                    self.transient_streak = 0;
                    FailureDecision {
                        drop_capturer: true,
                        summary: "连续瞬态失败达到 5 次，已释放帧池待下帧重建",
                    }
                } else {
                    FailureDecision {
                        drop_capturer: false,
                        summary: "保留帧池，仅本帧回退 8-bit",
                    }
                }
            }
            ErrorKind::WindowUnavailable => {
                self.transient_streak = 0;
                self.cooldown_until = None;
                FailureDecision {
                    drop_capturer: true,
                    summary: "窗口暂不可用，已释放帧池（无长退避）",
                }
            }
            ErrorKind::DeviceLost => {
                self.transient_streak = 0;
                self.cooldown_until = Some(now + DEVICE_LOST_COOLDOWN);
                FailureDecision {
                    drop_capturer: true,
                    summary: "D3D11 设备丢失，已释放帧池（冷却 5s）",
                }
            }
            ErrorKind::Fatal => {
                self.transient_streak = 0;
                self.fatal_failures = self.fatal_failures.saturating_add(1);
                match self.fatal_failures {
                    1 => {
                        self.cooldown_until = Some(now + FATAL_BACKOFF_FIRST);
                        FailureDecision {
                            drop_capturer: true,
                            summary: "致命错误，已释放帧池（退避 30s）",
                        }
                    }
                    2 => {
                        self.cooldown_until = Some(now + FATAL_BACKOFF_SECOND);
                        FailureDecision {
                            drop_capturer: true,
                            summary: "连续致命错误，已释放帧池（退避 60s）",
                        }
                    }
                    _ => {
                        self.fatal_paused = true;
                        self.cooldown_until = None;
                        FailureDecision {
                            drop_capturer: true,
                            summary: "连续致命错误，已暂停 WGC 直到 HDR 模式或显示器变更",
                        }
                    }
                }
            }
        }
    }
}

/// 将 `last_info` 拆出 `capture` 互斥锁：`build_info_json` 仅锁轻量 `last_info`，
/// 避免在 WGC 截屏/初始化等待期间阻塞状态查询；锁序固定为 `capture -> last_info`。
struct SplitCaptureState<S> {
    last_info: Mutex<MonitorHdrInfo>,
    capture: Mutex<S>,
}

impl<S> SplitCaptureState<S> {
    fn new(init_info: MonitorHdrInfo, state: S) -> Self {
        Self {
            last_info: Mutex::new(init_info),
            capture: Mutex::new(state),
        }
    }

    fn read_info(&self) -> MonitorHdrInfo {
        self.last_info
            .lock()
            .ok()
            .map(|g| *g)
            .unwrap_or_else(|| MonitorHdrInfo::fallback_sdr(0))
    }

    fn publish_info(&self, info: MonitorHdrInfo) {
        if let Ok(mut g) = self.last_info.lock() {
            *g = info;
        }
    }
}

struct CaptureState {
    capturer: Option<WgcHdrCapturer>,
    bgr_buf: Vec<u8>,
    cached_info: MonitorHdrInfo,
    last_info_at: Option<Instant>,
    backoff: ErrorBackoffState,
    last_warn_at: Option<Instant>,
}

pub(super) struct ProxyContext {
    hwnd: u64,
    screencap_method: u64,
    pub(super) inner: Controller,
    hdr_tonemap_active: AtomicBool,
    state: SplitCaptureState<CaptureState>,
}

impl ProxyContext {
    fn refresh_hdr_info(&self, st: &mut CaptureState) -> MonitorHdrInfo {
        let now = Instant::now();
        let cur_mon = window_monitor_handle(self.hwnd as isize);
        let stale = match st.last_info_at {
            None => true,
            Some(t) => {
                now.duration_since(t) >= HDR_QUERY_INTERVAL
                    || cur_mon != st.cached_info.monitor_handle
            }
        };
        if stale {
            let info = query_window_hdr_info(self.hwnd as isize);
            if st.last_info_at.is_some()
                && (info.is_hdr != st.cached_info.is_hdr
                    || info.monitor_handle != st.cached_info.monitor_handle
                    || (info.white_nits - st.cached_info.white_nits).abs() > 1.0)
            {
                log::info!(
                    "HDR 显示器状态更新: hwnd=0x{:X}, is_hdr={}, acm_only={}, white_nits={:.1}",
                    self.hwnd,
                    info.is_hdr,
                    info.is_acm_only,
                    info.white_nits
                );
            }
            st.cached_info = info;
            st.last_info_at = Some(now);
            self.state.publish_info(info);
        }
        st.cached_info
    }

    fn warn_throttled(st: &mut CaptureState, summary: &str, msg: &str) {
        let now = Instant::now();
        let should_log = st
            .last_warn_at
            .map_or(true, |t| now.duration_since(t) >= WARN_LOG_INTERVAL);
        if should_log {
            st.last_warn_at = Some(now);
            log::warn!("HDR WGC 采集异常（{summary}）: {msg}");
        }
    }

    pub(super) fn screencap_into(&self, out_buf: *mut sys::MaaImageBuffer) -> bool {
        if out_buf.is_null() {
            return false;
        }
        let mode = global_config().mode();
        let brightness = global_config().brightness();

        if let Ok(mut st) = self.state.capture.lock() {
            let info = self.refresh_hdr_info(&mut st);
            if st.backoff.sync_context(mode, info.monitor_handle) {
                log::info!(
                    "HDR WGC: 模式或显示器变更，已重置退避/暂停状态 (mode={}, monitor=0x{:X})",
                    mode.as_str(),
                    info.monitor_handle
                );
            }
            let want_hdr = match mode {
                HdrCaptureMode::Off => false,
                HdrCaptureMode::Force => true,
                HdrCaptureMode::Auto => info.is_hdr,
            };
            if !want_hdr {
                if st.capturer.take().is_some() {
                    log::info!("HDR WGC: 切回 SDR 透传，已释放 FP16 帧池 (mode={})", mode.as_str());
                }
                st.bgr_buf.clear();
                st.backoff.transient_streak = 0;
                self.hdr_tonemap_active.store(false, Ordering::Relaxed);
            } else if st.backoff.is_blocked(Instant::now()) {
                self.hdr_tonemap_active.store(false, Ordering::Relaxed);
            } else {
                let exposure = compute_exposure_scale(info.white_nits, brightness);
                match self.try_wgc_capture(&mut st, exposure, out_buf) {
                    Ok(()) => {
                        st.backoff.on_success();
                        self.hdr_tonemap_active.store(true, Ordering::Relaxed);
                        return true;
                    }
                    Err(err) => {
                        let decision = st.backoff.on_failure(ErrorKind::from(&err), Instant::now());
                        if decision.drop_capturer {
                            st.capturer = None;
                            st.bgr_buf.clear();
                        }
                        Self::warn_throttled(&mut st, decision.summary, &err.to_string());
                        self.hdr_tonemap_active.store(false, Ordering::Relaxed);
                    }
                }
            }
        } else {
            self.hdr_tonemap_active.store(false, Ordering::Relaxed);
        }

        self.screencap_inner_raw(out_buf)
    }

    fn try_wgc_capture(
        &self,
        st: &mut CaptureState,
        exposure: f32,
        out_buf: *mut sys::MaaImageBuffer,
    ) -> Result<(), CaptureError> {
        if st.capturer.is_none() {
            let cap = WgcHdrCapturer::new(self.hwnd as isize)?;
            log::info!(
                "HDR WGC FP16 帧池已就绪: hwnd=0x{:X}, white_nits={:.1}, exposure={:.3}",
                self.hwnd,
                st.cached_info.white_nits,
                exposure
            );
            st.capturer = Some(cap);
        }
        let CaptureState { capturer, bgr_buf, .. } = st;
        let cap = capturer.as_mut().expect("capturer initialized");
        let (w, h) = cap.capture_bgr(exposure, bgr_buf)?;
        let expected_len = (w as usize).saturating_mul(h as usize).saturating_mul(3);
        if w == 0 || h == 0 || bgr_buf.len() != expected_len {
            return Err(CaptureError::Transient("BGR 缓冲尺寸校验失败".into()));
        }
        let ok = unsafe {
            sys::MaaImageBufferSetRawData(
                out_buf,
                bgr_buf.as_ptr() as *mut c_void,
                w as i32,
                h as i32,
                CV_8UC3,
            )
        };
        if ok != 0 {
            Ok(())
        } else {
            Err(CaptureError::Transient("MaaImageBufferSetRawData 写入失败".into()))
        }
    }

    /// 零 PNG 编解码透传内层原生 `Win32Controller` 截屏裸像素。
    fn screencap_inner_raw(&self, out_buf: *mut sys::MaaImageBuffer) -> bool {
        let Ok(id) = self.inner.post_screencap() else {
            return false;
        };
        if !self.inner.wait(id).succeeded() {
            return false;
        }
        let Ok(img) = self.inner.cached_image() else {
            return false;
        };
        unsafe {
            let ptr = sys::MaaImageBufferGetRawData(img.as_ptr());
            let w = sys::MaaImageBufferWidth(img.as_ptr());
            let h = sys::MaaImageBufferHeight(img.as_ptr());
            let ty = sys::MaaImageBufferType(img.as_ptr());
            if ptr.is_null() || w <= 0 || h <= 0 {
                return false;
            }
            sys::MaaImageBufferSetRawData(out_buf, ptr, w, h, ty) != 0
        }
    }

    pub(super) fn build_info_json(&self) -> String {
        let mode = global_config().mode();
        let brightness = global_config().brightness();
        let info = self.state.read_info();
        // `MaaControllerGetInfo` 会将 `type` 覆写为 `"custom"`，因此务必保留整数 `hwnd` 与 `screencap_method`。
        serde_json::json!({
            "hwnd": self.hwnd,
            "screencap_method": self.screencap_method,
            "hdr_mode": mode.as_str(),
            "hdr_tonemap": self.hdr_tonemap_active.load(Ordering::Relaxed),
            "hdr_monitor_active": info.is_hdr,
            "hdr_white_nits": info.white_nits,
            "hdr_brightness": brightness,
            "hdr_acm_only": info.is_acm_only,
        })
        .to_string()
    }
}

/// 拥有底层 `MaaController*` 与 `Box<ProxyContext>` 生命周期的安全句柄。
pub struct HdrControllerHandle {
    handle: NonNull<sys::MaaController>,
    ctx_ptr: *mut ProxyContext,
    callbacks: Mutex<HashMap<sys::MaaSinkId, usize>>,
}

unsafe impl Send for HdrControllerHandle {}
unsafe impl Sync for HdrControllerHandle {}

impl HdrControllerHandle {
    /// 包装一个原生 `Win32Controller`。调用方应保持 `inner` 未设目标短边（本函数强制启用 raw size）。
    pub fn wrap(inner: Controller, hwnd: u64, screencap_method: u64) -> Result<Arc<Self>, String> {
        // 强制内层保持原生 1:1 客户区坐标，避免外层缩放后再被内层二次缩放。
        inner
            .set_screenshot_use_raw_size(true)
            .map_err(|e| format!("设置内层 Win32 控制器 raw size 失败: {e}"))?;

        let init_info = query_window_hdr_info(hwnd as isize);
        let ctx = Box::new(ProxyContext {
            hwnd,
            screencap_method,
            inner,
            hdr_tonemap_active: AtomicBool::new(false),
            state: SplitCaptureState::new(
                init_info,
                CaptureState {
                    capturer: None,
                    bgr_buf: Vec::new(),
                    cached_info: init_info,
                    last_info_at: Some(Instant::now()),
                    backoff: ErrorBackoffState::default(),
                    last_warn_at: None,
                },
            ),
        });
        let ctx_ptr = Box::into_raw(ctx);
        let raw_ctrl = unsafe {
            sys::MaaCustomControllerCreate(
                &CUSTOM_CALLBACKS as *const sys::MaaCustomControllerCallbacks
                    as *mut sys::MaaCustomControllerCallbacks,
                ctx_ptr as *mut c_void,
            )
        };
        let Some(handle) = NonNull::new(raw_ctrl) else {
            unsafe {
                drop(Box::from_raw(ctx_ptr));
            }
            return Err("MaaCustomControllerCreate 返回空句柄".to_string());
        };
        Ok(Arc::new(Self {
            handle,
            ctx_ptr,
            callbacks: Mutex::new(HashMap::new()),
        }))
    }

    pub fn connected(&self) -> bool {
        unsafe { sys::MaaControllerConnected(self.handle.as_ptr()) != 0 }
    }

    pub fn post_connection(&self) -> Result<MaaId, String> {
        Ok(unsafe { sys::MaaControllerPostConnection(self.handle.as_ptr()) })
    }

    pub fn wait(&self, id: MaaId) -> MaaStatus {
        let raw = unsafe { sys::MaaControllerWait(self.handle.as_ptr(), id) };
        MaaStatus::from(raw)
    }

    pub fn post_click(&self, x: i32, y: i32) -> Result<MaaId, String> {
        Ok(unsafe { sys::MaaControllerPostClick(self.handle.as_ptr(), x, y) })
    }

    pub fn post_screencap(&self) -> Result<MaaId, String> {
        Ok(unsafe { sys::MaaControllerPostScreencap(self.handle.as_ptr()) })
    }

    pub fn cached_image(&self) -> Result<MaaImageBuffer, String> {
        let buffer = MaaImageBuffer::new().map_err(|e| e.to_string())?;
        let ret =
            unsafe { sys::MaaControllerCachedImage(self.handle.as_ptr(), buffer.as_ptr()) };
        if ret != 0 {
            Ok(buffer)
        } else {
            Err("MaaControllerCachedImage 失败".to_string())
        }
    }

    pub fn set_screenshot_target_short_side(&self, short_side: i32) -> Result<(), String> {
        let mut val = short_side;
        let ret = unsafe {
            sys::MaaControllerSetOption(
                self.handle.as_ptr(),
                sys::MaaCtrlOptionEnum_MaaCtrlOption_ScreenshotTargetShortSide as i32,
                &mut val as *mut i32 as *mut c_void,
                std::mem::size_of::<i32>() as u64,
            )
        };
        if ret != 0 {
            Ok(())
        } else {
            Err("设置 CustomController ScreenshotTargetShortSide 失败".to_string())
        }
    }

    pub fn add_sink<F>(&self, callback: F) -> Result<sys::MaaSinkId, String>
    where
        F: Fn(&str, &str) + Send + Sync + 'static,
    {
        let (cb_fn, cb_arg) = EventCallback::new(callback);
        let sink_id = unsafe { sys::MaaControllerAddSink(self.handle.as_ptr(), cb_fn, cb_arg) };
        if sink_id == 0 {
            unsafe {
                EventCallback::drop_callback(cb_arg);
            }
            return Err("MaaControllerAddSink 返回 0".to_string());
        }
        if let Ok(mut map) = self.callbacks.lock() {
            map.insert(sink_id, cb_arg as usize);
        }
        Ok(sink_id)
    }

    pub fn bind_tasker(&self, tasker: &Tasker, resource: &Resource) -> Result<(), String> {
        tasker.bind_resource(resource).map_err(|e| e.to_string())?;
        let ret = unsafe { sys::MaaTaskerBindController(tasker.raw(), self.handle.as_ptr()) };
        if ret != 0 {
            Ok(())
        } else {
            Err("MaaTaskerBindController 失败".to_string())
        }
    }

    pub fn register_agent_sinks(
        &self,
        client: &mut AgentClient,
        resource: Resource,
        tasker: Tasker,
    ) -> Result<(), String> {
        client
            .register_resource_sink(resource)
            .map_err(|e| e.to_string())?;
        let ret = unsafe {
            sys::MaaAgentClientRegisterControllerSink(client.raw(), self.handle.as_ptr())
        };
        if ret == 0 {
            return Err("MaaAgentClientRegisterControllerSink 失败".to_string());
        }
        client
            .register_tasker_sink(tasker)
            .map_err(|e| e.to_string())
    }
}

impl Drop for HdrControllerHandle {
    fn drop(&mut self) {
        // 严格先销毁 C++ MaaController（停止工作线程与全部回调），再释放 ProxyContext 防止 UAF。
        unsafe {
            sys::MaaControllerClearSinks(self.handle.as_ptr());
            if let Ok(mut map) = self.callbacks.lock() {
                for (_, ptr) in map.drain() {
                    EventCallback::drop_callback(ptr as *mut c_void);
                }
            }
            sys::MaaControllerDestroy(self.handle.as_ptr());
            drop(Box::from_raw(self.ctx_ptr));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transient_keeps_capturer_until_threshold_and_resets_on_success() {
        let mut st = ErrorBackoffState::default();
        let t0 = Instant::now();
        st.sync_context(HdrCaptureMode::Auto, 100);

        for i in 1..TRANSIENT_RESET_THRESHOLD {
            let d = st.on_failure(ErrorKind::Transient, t0);
            assert!(!d.drop_capturer, "transient #{i} should keep capturer");
            assert!(!st.is_blocked(t0));
        }
        // 第 5 次连续瞬态失败释放重建，无长退避
        let d5 = st.on_failure(ErrorKind::Transient, t0);
        assert!(d5.drop_capturer);
        assert!(!st.is_blocked(t0));

        // 成功后清零计数
        assert!(!st.on_failure(ErrorKind::Transient, t0).drop_capturer);
        assert!(!st.on_failure(ErrorKind::Transient, t0).drop_capturer);
        st.on_success();
        for _ in 1..TRANSIENT_RESET_THRESHOLD {
            assert!(!st.on_failure(ErrorKind::Transient, t0).drop_capturer);
        }
    }

    #[test]
    fn window_unavailable_has_no_cooldown_and_device_lost_waits_5s() {
        let mut st = ErrorBackoffState::default();
        let t0 = Instant::now();
        st.sync_context(HdrCaptureMode::Auto, 100);

        let d_unavail = st.on_failure(ErrorKind::WindowUnavailable, t0);
        assert!(d_unavail.drop_capturer);
        assert!(!st.is_blocked(t0));

        let d_lost = st.on_failure(ErrorKind::DeviceLost, t0);
        assert!(d_lost.drop_capturer);
        assert!(st.is_blocked(t0 + Duration::from_secs(4)));
        assert!(!st.is_blocked(t0 + Duration::from_secs(5)));
    }

    #[test]
    fn fatal_exponential_backoff_pauses_and_resets_on_mode_or_monitor_change() {
        let mut st = ErrorBackoffState::default();
        let t0 = Instant::now();
        st.sync_context(HdrCaptureMode::Auto, 100);

        // 第 1 次 Fatal: 30s
        assert!(st.on_failure(ErrorKind::Fatal, t0).drop_capturer);
        assert!(st.is_blocked(t0 + Duration::from_secs(29)));
        assert!(!st.is_blocked(t0 + Duration::from_secs(30)));

        // 第 2 次 Fatal: 60s
        let t1 = t0 + Duration::from_secs(30);
        assert!(st.on_failure(ErrorKind::Fatal, t1).drop_capturer);
        assert!(st.is_blocked(t1 + Duration::from_secs(59)));
        assert!(!st.is_blocked(t1 + Duration::from_secs(60)));

        // 第 3 次 Fatal: 暂停直至模式或显示器变更
        let t2 = t1 + Duration::from_secs(60);
        assert!(st.on_failure(ErrorKind::Fatal, t2).drop_capturer);
        assert!(st.fatal_paused);
        assert!(st.is_blocked(t2 + Duration::from_secs(3600)));

        // 同模式同显示器不复位
        assert!(!st.sync_context(HdrCaptureMode::Auto, 100));
        assert!(st.is_blocked(t2 + Duration::from_secs(3600)));

        // 切换 HDR 模式立即复位
        assert!(st.sync_context(HdrCaptureMode::Force, 100));
        assert!(!st.fatal_paused);
        assert!(!st.is_blocked(t2));

        // 再次触发暂停后，切换显示器 HMONITOR 立即复位
        for _ in 0..3 {
            st.on_failure(ErrorKind::Fatal, t2);
        }
        assert!(st.fatal_paused);
        assert!(st.sync_context(HdrCaptureMode::Force, 200));
        assert!(!st.fatal_paused);
        assert!(!st.is_blocked(t2));
    }

    #[test]
    fn split_capture_state_reads_last_info_without_blocking_on_capture_mutex() {
        let init = MonitorHdrInfo {
            monitor_handle: 42,
            is_hdr: true,
            is_acm_only: false,
            white_nits: 240.0,
        };
        let hub = Arc::new(SplitCaptureState::new(init, ()));
        // 模拟截屏线程长期持有 capture 锁
        let _cap_guard = hub.capture.lock().unwrap();

        let hub_reader = Arc::clone(&hub);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let info = hub_reader.read_info();
            let _ = tx.send(info);
        });
        let got = rx
            .recv_timeout(Duration::from_millis(500))
            .expect("read_info 不应被 capture 锁阻塞");
        assert_eq!(got.monitor_handle, 42);
        assert!(got.is_hdr);
        assert!((got.white_nits - 240.0).abs() < 1e-4);
    }
}
