//! `MaaCustomControllerCallbacks` 的 21 个 C FFI trampoline 封装。
//!
//! 所有回调均由 `catch_unwind` 兜底，严禁 Rust panic 跨 FFI 边界引发 UB。

use super::controller_proxy::ProxyContext;
use maa_framework::common::MaaId;
use maa_framework::controller::Controller;
use maa_framework::sys;
use std::ffi::{c_char, c_void, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};

#[inline]
fn ffi_bool(trans_arg: *mut c_void, f: impl FnOnce(&ProxyContext) -> bool) -> sys::MaaBool {
    if trans_arg.is_null() {
        return 0;
    }
    let ok = catch_unwind(AssertUnwindSafe(|| {
        let ctx = unsafe { &*(trans_arg as *const ProxyContext) };
        f(ctx)
    }))
    .unwrap_or(false);
    u8::from(ok)
}

#[inline]
fn wait_inner(ctrl: &Controller, res: maa_framework::MaaResult<MaaId>) -> bool {
    res.map(|id| ctrl.wait(id).succeeded()).unwrap_or(false)
}

#[inline]
fn cstr_lossy(ptr: *const c_char) -> String {
    if ptr.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() }
    }
}

#[inline]
fn write_str_buf(buf: *mut sys::MaaStringBuffer, text: &str) -> bool {
    if buf.is_null() {
        return false;
    }
    unsafe {
        sys::MaaStringBufferSetEx(buf, text.as_ptr() as *const c_char, text.len() as u64) != 0
    }
}

unsafe extern "C" fn cb_connect(arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| {
        if !ctx.inner.connected() && !wait_inner(&ctx.inner, ctx.inner.post_connection()) {
            return false;
        }
        if !ctx.inner.connected() {
            return false;
        }
        // 预热检查内层原生分辨率，确保后续 1:1 透传点击/滑动前句柄与客户区尺寸已就绪。
        if ctx.inner.resolution().map_or(true, |(w, h)| w <= 0 || h <= 0)
            && !wait_inner(&ctx.inner, ctx.inner.post_screencap())
        {
            log::warn!("HDR 代理连接预热截屏失败，将在后续采集中重试");
        }
        true
    })
}

unsafe extern "C" fn cb_connected(arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| ctx.inner.connected())
}
unsafe extern "C" fn cb_request_uuid(arg: *mut c_void, buf: *mut sys::MaaStringBuffer) -> sys::MaaBool {
    ffi_bool(arg, |ctx| ctx.inner.uuid().ok().is_some_and(|u| write_str_buf(buf, &u)))
}
unsafe extern "C" fn cb_get_features(_arg: *mut c_void) -> sys::MaaControllerFeature {
    // 保持 NO_SCALING_TOUCH_POINTS=0：外层把 720p 逻辑坐标还原为原生客户区像素后，1:1 交给 raw-size 内层。
    0
}
unsafe extern "C" fn cb_start_app(intent: *const c_char, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_start_app(&cstr_lossy(intent))))
}
unsafe extern "C" fn cb_stop_app(intent: *const c_char, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_stop_app(&cstr_lossy(intent))))
}
unsafe extern "C" fn cb_screencap(arg: *mut c_void, buf: *mut sys::MaaImageBuffer) -> sys::MaaBool {
    ffi_bool(arg, |ctx| ctx.screencap_into(buf))
}
unsafe extern "C" fn cb_click(x: i32, y: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_click(x, y)))
}
unsafe extern "C" fn cb_swipe(x1: i32, y1: i32, x2: i32, y2: i32, dur: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_swipe(x1, y1, x2, y2, dur)))
}
unsafe extern "C" fn cb_touch_down(c: i32, x: i32, y: i32, p: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_touch_down(c, x, y, p)))
}
unsafe extern "C" fn cb_touch_move(c: i32, x: i32, y: i32, p: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_touch_move(c, x, y, p)))
}
unsafe extern "C" fn cb_touch_up(c: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_touch_up(c)))
}
unsafe extern "C" fn cb_click_key(vk: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_click_key(vk)))
}
unsafe extern "C" fn cb_input_text(text: *const c_char, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_input_text(&cstr_lossy(text))))
}
unsafe extern "C" fn cb_key_down(vk: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_key_down(vk)))
}
unsafe extern "C" fn cb_key_up(vk: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_key_up(vk)))
}
unsafe extern "C" fn cb_scroll(dx: i32, dy: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_scroll(dx, dy)))
}
unsafe extern "C" fn cb_relative_move(dx: i32, dy: i32, arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_relative_move(dx, dy)))
}
unsafe extern "C" fn cb_shell(
    cmd: *const c_char,
    timeout: i64,
    arg: *mut c_void,
    buf: *mut sys::MaaStringBuffer,
) -> sys::MaaBool {
    ffi_bool(arg, |ctx| {
        if !wait_inner(&ctx.inner, ctx.inner.post_shell(&cstr_lossy(cmd), timeout)) {
            return false;
        }
        write_str_buf(buf, &ctx.inner.shell_output().unwrap_or_default())
    })
}
unsafe extern "C" fn cb_inactive(arg: *mut c_void) -> sys::MaaBool {
    ffi_bool(arg, |ctx| wait_inner(&ctx.inner, ctx.inner.post_inactive()))
}
unsafe extern "C" fn cb_get_info(arg: *mut c_void, buf: *mut sys::MaaStringBuffer) -> sys::MaaBool {
    ffi_bool(arg, |ctx| write_str_buf(buf, &ctx.build_info_json()))
}

pub static CUSTOM_CALLBACKS: sys::MaaCustomControllerCallbacks = sys::MaaCustomControllerCallbacks {
    connect: Some(cb_connect),
    connected: Some(cb_connected),
    request_uuid: Some(cb_request_uuid),
    get_features: Some(cb_get_features),
    start_app: Some(cb_start_app),
    stop_app: Some(cb_stop_app),
    screencap: Some(cb_screencap),
    click: Some(cb_click),
    swipe: Some(cb_swipe),
    touch_down: Some(cb_touch_down),
    touch_move: Some(cb_touch_move),
    touch_up: Some(cb_touch_up),
    click_key: Some(cb_click_key),
    input_text: Some(cb_input_text),
    key_down: Some(cb_key_down),
    key_up: Some(cb_key_up),
    scroll: Some(cb_scroll),
    relative_move: Some(cb_relative_move),
    shell: Some(cb_shell),
    inactive: Some(cb_inactive),
    get_info: Some(cb_get_info),
};
