//! Windows Graphics Capture (WGC) FP16 采集 + D3D11 Compute Shader GPU 色调映射。
//!
//! 关键保障：
//! - 像素格式固定为 `DirectXPixelFormat::R16G16B16A16Float`（scRGB FP16），避免 8-bit 采集截断；
//! - D3D11 上下文启用 `ID3D11Multithread::SetMultithreadProtected(true)`；
//! - 通过 `libloading` 动态加载 `d3dcompiler_47.dll` 编译内嵌 HLSL，零静态链接依赖、零 `.cso` 二进制；
//! - Win11 24H2（`build >= 26100`，经 `RtlGetVersion` 真实查询）尽力设置 `MinUpdateInterval` 节流至 ~60fps；
//! - `FrameArrived` 通过 `Arc<EventHandle>` 持有 Win32 事件句柄，杜绝 `Drop` 竞态访问已关闭句柄。

use super::display::{query_window_geometry, WindowGeometry};
use super::shader::{
    create_d3d11_pipeline, create_output_targets, ensure_winrt_mta, windows_build_number,
    OutputTargets,
};
use super::{compute_client_crop_best, strip_bgra_to_bgr, ClientCrop, CROP_ROUNDING_TOLERANCE_PX};
use std::ffi::c_void;
use std::mem::size_of;
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::core::{IInspectable, Interface, HRESULT};
use windows::Foundation::{TimeSpan, TypedEventHandler};
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, WAIT_OBJECT_0};
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Buffer, ID3D11ComputeShader, ID3D11Device, ID3D11DeviceContext,
    ID3D11ShaderResourceView, ID3D11Texture2D, ID3D11UnorderedAccessView,
    D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_MAP_WRITE_DISCARD, D3D11_TEXTURE2D_DESC,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_R16G16B16A16_FLOAT;
use windows::Win32::Graphics::Dxgi::{
    IDXGIDevice, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_DEVICE_HUNG, DXGI_ERROR_DEVICE_REMOVED,
    DXGI_ERROR_DEVICE_RESET, DXGI_ERROR_DRIVER_INTERNAL_ERROR,
};
use windows::Win32::System::Threading::{CreateEventW, ResetEvent, SetEvent, WaitForSingleObject};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindow};

const FIRST_FRAME_TIMEOUT_MS: u32 = 500;
const RESIZE_RETRY_TIMEOUT_MS: u32 = 250;
const STEADY_FRAME_TIMEOUT_MS: u32 = 30;
const MAX_RESIZE_ATTEMPTS: usize = 2;
const MIN_UPDATE_INTERVAL_60FPS_100NS: i64 = 166_667;
const WIN11_24H2_BUILD: u32 = 26100;

/// 32 字节（16 字节对齐）Compute Shader 常量缓冲，与 `hdr_tonemap.hlsl` 严格一致。
#[repr(C)]
#[derive(Clone, Copy)]
struct ShaderParams {
    exposure_scale: f32,
    crop_left: u32,
    crop_top: u32,
    image_width: u32,
    image_height: u32,
    _pad: [u32; 3],
}

/// 采集错误分类，供上层决定重建设备还是透明回退 8-bit。
#[derive(Debug)]
pub enum CaptureError {
    WindowUnavailable(&'static str),
    DeviceLost(String),
    Transient(String),
    Fatal(String),
}

impl std::fmt::Display for CaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WindowUnavailable(m) => write!(f, "window unavailable: {m}"),
            Self::DeviceLost(m) => write!(f, "d3d11 device lost: {m}"),
            Self::Transient(m) => write!(f, "transient capture error: {m}"),
            Self::Fatal(m) => write!(f, "fatal capture error: {m}"),
        }
    }
}

/// RAII Win32 自动重置事件包装，供 `FrameArrived` 回调安全共享。
struct EventHandle(HANDLE);
unsafe impl Send for EventHandle {}
unsafe impl Sync for EventHandle {}
impl Drop for EventHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

pub(crate) fn is_device_lost_hr(code: HRESULT) -> bool {
    code == DXGI_ERROR_DEVICE_REMOVED
        || code == DXGI_ERROR_DEVICE_RESET
        || code == DXGI_ERROR_DEVICE_HUNG
        || code == DXGI_ERROR_DRIVER_INTERNAL_ERROR
        || code == DXGI_ERROR_ACCESS_LOST
}

enum FrameOutcome {
    Captured((u32, u32)),
    NeedsRecreate(SizeInt32),
}

/// 窗口级 WGC FP16 采集与 GPU 色调映射会话。
pub struct WgcHdrCapturer {
    hwnd: HWND,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt_device: IDirect3DDevice,
    shader: ID3D11ComputeShader,
    cbuffer: ID3D11Buffer,
    _item: GraphicsCaptureItem,
    frame_pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    frame_token: i64,
    frame_event: Arc<EventHandle>,
    pool_size: SizeInt32,
    need_initial_wait: bool,
    targets: Option<OutputTargets>,
    cached_bgr: Vec<u8>,
    cached_size: (u32, u32),
    cached_exposure: f32,
}

impl WgcHdrCapturer {
    pub fn new(hwnd_raw: isize) -> Result<Self, CaptureError> {
        let hwnd = HWND(hwnd_raw as *mut c_void);
        if hwnd_raw == 0 || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            return Err(CaptureError::WindowUnavailable("窗口句柄无效"));
        }
        if unsafe { IsIconic(hwnd) }.as_bool() {
            return Err(CaptureError::WindowUnavailable("窗口已最小化"));
        }
        ensure_winrt_mta();

        // 1. 创建硬件 D3D11 设备（多线程保护）、Compute Shader 与 32B 动态常量缓冲
        let (device, context, shader, cbuffer) =
            create_d3d11_pipeline(size_of::<ShaderParams>() as u32).map_err(CaptureError::Fatal)?;

        // 2. 绑定 WinRT IDirect3DDevice 与窗口级 GraphicsCaptureItem
        let dxgi_dev: IDXGIDevice = device
            .cast()
            .map_err(|e| CaptureError::Fatal(format!("cast IDXGIDevice 失败: {e}")))?;
        let inspectable = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi_dev) }
            .map_err(|e| CaptureError::Fatal(format!("CreateDirect3D11Device 失败: {e}")))?;
        let winrt_device: IDirect3DDevice = inspectable
            .cast()
            .map_err(|e| CaptureError::Fatal(format!("cast IDirect3DDevice 失败: {e}")))?;

        let interop = windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(|e| CaptureError::Fatal(format!("获取 IGraphicsCaptureItemInterop 失败: {e}")))?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd) }
            .map_err(|e| CaptureError::Fatal(format!("CreateForWindow 失败: {e}")))?;
        let item_size = item
            .Size()
            .map_err(|e| CaptureError::Fatal(format!("读取 GraphicsCaptureItem.Size 失败: {e}")))?;
        if item_size.Width <= 0 || item_size.Height <= 0 {
            return Err(CaptureError::WindowUnavailable("WGC 目标尺寸为空"));
        }

        // 4. 创建 R16G16B16A16Float (FP16) 双缓冲无锁帧池并挂接 Win32 事件
        let frame_pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::R16G16B16A16Float,
            2,
            item_size,
        )
        .map_err(|e| CaptureError::Fatal(format!("CreateFreeThreaded(FP16) 失败: {e}")))?;

        let raw_ev = unsafe { CreateEventW(None, false, false, None) }
            .map_err(|e| CaptureError::Fatal(format!("CreateEventW 失败: {e}")))?;
        let frame_event = Arc::new(EventHandle(raw_ev));
        let ev_cb = Arc::clone(&frame_event);
        let handler = TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
            move |_pool, _args| {
                unsafe {
                    let _ = SetEvent(ev_cb.0);
                }
                Ok(())
            },
        );
        let frame_token = frame_pool
            .FrameArrived(&handler)
            .map_err(|e| CaptureError::Fatal(format!("注册 FrameArrived 失败: {e}")))?;

        let session = frame_pool
            .CreateCaptureSession(&item)
            .map_err(|e| CaptureError::Fatal(format!("CreateCaptureSession 失败: {e}")))?;
        // 尽力关闭黄色采集边框与光标叠加（旧版 Windows 10 不支持时忽略错误）。
        let _ = session.SetIsBorderRequired(false);
        let _ = session.SetIsCursorCaptureEnabled(false);
        // Win11 24H2+ 限制帧池推送至 ~60fps，避免 144Hz/240Hz 高刷屏无谓灌帧。
        if windows_build_number() >= WIN11_24H2_BUILD {
            let _ = session.SetMinUpdateInterval(TimeSpan {
                Duration: MIN_UPDATE_INTERVAL_60FPS_100NS,
            });
        }
        session
            .StartCapture()
            .map_err(|e| CaptureError::Fatal(format!("StartCapture 失败: {e}")))?;

        Ok(Self {
            hwnd,
            device,
            context,
            winrt_device,
            shader,
            cbuffer,
            _item: item,
            frame_pool,
            session,
            frame_token,
            frame_event,
            pool_size: item_size,
            need_initial_wait: true,
            targets: None,
            cached_bgr: Vec::new(),
            cached_size: (0, 0),
            cached_exposure: 0.0,
        })
    }

    /// 采集最新 FP16 帧、在 GPU 上裁剪客户区并完成 Max-RGB 色调映射，写入紧凑 `CV_8UC3` BGR。
    pub fn capture_bgr(
        &mut self,
        exposure_scale: f32,
        out_bgr: &mut Vec<u8>,
    ) -> Result<(u32, u32), CaptureError> {
        if !unsafe { IsWindow(Some(self.hwnd)) }.as_bool() {
            return Err(CaptureError::WindowUnavailable("窗口已关闭"));
        }
        if unsafe { IsIconic(self.hwnd) }.as_bool() {
            return Err(CaptureError::WindowUnavailable("窗口已最小化"));
        }
        ensure_winrt_mta();

        for attempt in 0..MAX_RESIZE_ATTEMPTS {
            let geom =
                query_window_geometry(self.hwnd).map_err(CaptureError::WindowUnavailable)?;
            let expected_size = (geom.client_size[0] as u32, geom.client_size[1] as u32);
            let exposure_changed = (exposure_scale - self.cached_exposure).abs() > 1e-4;
            let wait_ms = if attempt > 0 {
                RESIZE_RETRY_TIMEOUT_MS
            } else if self.need_initial_wait {
                FIRST_FRAME_TIMEOUT_MS
            } else if exposure_changed {
                120
            } else {
                STEADY_FRAME_TIMEOUT_MS
            };

            let Some(frame) = self.wait_for_latest_frame(wait_ms) else {
                // 稳态静态画面无新帧推送时复用同尺寸缓存，防止菜单/对话静止期间超时报错。
                if attempt == 0 && !self.cached_bgr.is_empty() && self.cached_size == expected_size {
                    out_bgr.clear();
                    out_bgr.extend_from_slice(&self.cached_bgr);
                    return Ok(self.cached_size);
                }
                let msg = if attempt > 0 {
                    "窗口缩放重建 WGC 帧池后等待新尺寸帧超时"
                } else {
                    "等待 WGC FP16 帧超时"
                };
                return Err(CaptureError::Transient(msg.into()));
            };

            let outcome = self.process_frame(&frame, geom, exposure_scale, out_bgr);
            let _ = frame.Close();
            match outcome? {
                FrameOutcome::Captured(size) => return Ok(size),
                FrameOutcome::NeedsRecreate(new_size) => {
                    // 先 Close 旧帧再 Recreate 帧池，随后做一次 ~250ms 短等待直接取新尺寸帧。
                    self.recreate_pool(new_size)?;
                    if attempt + 1 >= MAX_RESIZE_ATTEMPTS {
                        return Err(CaptureError::Transient("窗口持续缩放，已重建 WGC 帧池".into()));
                    }
                }
            }
        }
        Err(CaptureError::Transient("等待 WGC FP16 帧超时".into()))
    }

    /// 基于 deadline 的循环等待：严格先 `ResetEvent` 再 `drain_latest_frame`，
    /// 若为空再 `WaitForSingleObject`，既消除残留信号导致的伪唤醒，也不丢失临界 `SetEvent`。
    fn wait_for_latest_frame(&self, wait_ms: u32) -> Option<Direct3D11CaptureFrame> {
        let deadline = Instant::now() + Duration::from_millis(u64::from(wait_ms));
        loop {
            unsafe {
                let _ = ResetEvent(self.frame_event.0);
            }
            if let Some(frame) = self.drain_latest_frame() {
                return Some(frame);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let remain_ms = deadline
                .saturating_duration_since(now)
                .as_millis()
                .clamp(1, u128::from(u32::MAX - 1)) as u32;
            let wait_res = unsafe { WaitForSingleObject(self.frame_event.0, remain_ms) };
            if wait_res != WAIT_OBJECT_0 {
                return self.drain_latest_frame();
            }
        }
    }

    /// 排空帧池仅保留最新一帧，旧帧立即 `Close()` 防止双缓冲饥饿。
    fn drain_latest_frame(&self) -> Option<Direct3D11CaptureFrame> {
        let mut latest: Option<Direct3D11CaptureFrame> = None;
        while let Ok(next) = self.frame_pool.TryGetNextFrame() {
            if let Some(prev) = latest.replace(next) {
                let _ = prev.Close();
            }
        }
        latest
    }

    fn recreate_pool(&mut self, new_size: SizeInt32) -> Result<(), CaptureError> {
        if new_size.Width <= 0 || new_size.Height <= 0 {
            return Err(CaptureError::WindowUnavailable("重建尺寸无效"));
        }
        self.frame_pool
            .Recreate(
                &self.winrt_device,
                DirectXPixelFormat::R16G16B16A16Float,
                2,
                new_size,
            )
            .map_err(|e| {
                if is_device_lost_hr(e.code()) {
                    CaptureError::DeviceLost(format!("Recreate 设备丢失: {e}"))
                } else {
                    CaptureError::Transient(format!("Recreate 失败: {e}"))
                }
            })?;
        unsafe {
            let _ = ResetEvent(self.frame_event.0);
        }
        self.pool_size = new_size;
        self.need_initial_wait = true;
        self.cached_bgr.clear();
        self.cached_size = (0, 0);
        Ok(())
    }

    fn ensure_targets(&mut self, width: u32, height: u32) -> Result<(), CaptureError> {
        if self.targets.as_ref().is_some_and(|t| t.width == width && t.height == height) {
            return Ok(());
        }
        let created = create_output_targets(&self.device, width, height)
            .map_err(|(stage, err)| self.classify_d3d_err(stage, err))?;
        self.targets = Some(created);
        Ok(())
    }

    fn process_frame(
        &mut self,
        frame: &Direct3D11CaptureFrame,
        geom: WindowGeometry,
        exposure_scale: f32,
        out_bgr: &mut Vec<u8>,
    ) -> Result<FrameOutcome, CaptureError> {
        let content_size = frame
            .ContentSize()
            .map_err(|e| CaptureError::Transient(format!("ContentSize 失败: {e}")))?;
        if content_size.Width != self.pool_size.Width || content_size.Height != self.pool_size.Height {
            return Ok(FrameOutcome::NeedsRecreate(content_size));
        }

        let surface = frame
            .Surface()
            .map_err(|e| CaptureError::Transient(format!("Surface 失败: {e}")))?;
        let access: IDirect3DDxgiInterfaceAccess = surface
            .cast()
            .map_err(|e| CaptureError::Transient(format!("cast IDirect3DDxgiInterfaceAccess 失败: {e}")))?;
        let src_tex: ID3D11Texture2D = unsafe { access.GetInterface() }
            .map_err(|e| self.classify_d3d_err("Surface.GetInterface", e))?;

        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { src_tex.GetDesc(&mut desc) };
        if desc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT {
            return Err(CaptureError::Fatal(format!(
                "WGC 纹理格式非 FP16: {:?}",
                desc.Format
            )));
        }
        if desc.Width < content_size.Width as u32 || desc.Height < content_size.Height as u32 {
            return Ok(FrameOutcome::NeedsRecreate(content_size));
        }

        let content_wh = [content_size.Width as u32, content_size.Height as u32];
        let crop = compute_client_crop_best(
            geom.dwm_rect,
            geom.window_rect,
            geom.client_origin,
            geom.client_size,
            content_wh,
        )
        .or_else(|| {
            let dw = (i64::from(content_wh[0]) - i64::from(geom.client_size[0])).abs();
            let dh = (i64::from(content_wh[1]) - i64::from(geom.client_size[1])).abs();
            if dw <= CROP_ROUNDING_TOLERANCE_PX && dh <= CROP_ROUNDING_TOLERANCE_PX {
                Some(ClientCrop {
                    left: 0,
                    top: 0,
                    width: content_wh[0],
                    height: content_wh[1],
                })
            } else {
                None
            }
        })
        .ok_or_else(|| CaptureError::Transient("客户区裁剪越界（窗口可能正在缩放）".into()))?;

        self.ensure_targets(crop.width, crop.height)?;
        let mut srv_opt: Option<ID3D11ShaderResourceView> = None;
        unsafe { self.device.CreateShaderResourceView(&src_tex, None, Some(&mut srv_opt)) }
            .map_err(|e| self.classify_d3d_err("CreateShaderResourceView", e))?;
        let srv = srv_opt.ok_or_else(|| CaptureError::Transient("SRV 为空".into()))?;

        // 更新常量缓冲
        let mut cb_map = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            self.context.Map(&self.cbuffer, 0, D3D11_MAP_WRITE_DISCARD, 0, Some(&mut cb_map))
        }
        .map_err(|e| self.classify_d3d_err("Map(cbuffer)", e))?;
        unsafe {
            *(cb_map.pData as *mut ShaderParams) = ShaderParams {
                exposure_scale,
                crop_left: crop.left,
                crop_top: crop.top,
                image_width: crop.width,
                image_height: crop.height,
                _pad: [0; 3],
            };
            self.context.Unmap(&self.cbuffer, 0);
        }

        let targets = self.targets.as_ref().expect("ensure_targets initialized");
        let srvs = [Some(srv)];
        let uavs = [Some(targets.uav.clone())];
        let cbs = [Some(self.cbuffer.clone())];
        let gx = crop.width.div_ceil(16);
        let gy = crop.height.div_ceil(16);
        unsafe {
            self.context.CSSetShader(&self.shader, None);
            self.context.CSSetConstantBuffers(0, Some(&cbs));
            self.context.CSSetShaderResources(0, Some(&srvs));
            self.context.CSSetUnorderedAccessViews(0, 1, Some(uavs.as_ptr()), None);
            self.context.Dispatch(gx, gy, 1);
            // 立即解绑 SRV/UAV，释放对 WGC 帧池纹理的持有避免饥饿。
            let empty_srv: [Option<ID3D11ShaderResourceView>; 1] = [None];
            let empty_uav: [Option<ID3D11UnorderedAccessView>; 1] = [None];
            self.context.CSSetShaderResources(0, Some(&empty_srv));
            self.context.CSSetUnorderedAccessViews(0, 1, Some(empty_uav.as_ptr()), None);
            self.context.CopyResource(&targets.staging, &targets.uav_tex);
        }

        let mut stg_map = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe { self.context.Map(&targets.staging, 0, D3D11_MAP_READ, 0, Some(&mut stg_map)) }
            .map_err(|e| self.classify_d3d_err("Map(staging)", e))?;
        let row_pitch = stg_map.RowPitch as usize;
        let w = crop.width as usize;
        let h = crop.height as usize;
        let mapped_len = (h - 1).saturating_mul(row_pitch).saturating_add(w.saturating_mul(4));
        let ok = if stg_map.pData.is_null() {
            false
        } else {
            let slice = unsafe { std::slice::from_raw_parts(stg_map.pData as *const u8, mapped_len) };
            strip_bgra_to_bgr(slice, row_pitch, w, h, out_bgr)
        };
        unsafe { self.context.Unmap(&targets.staging, 0) };
        if !ok {
            return Err(CaptureError::Transient("Staging BGRA->BGR 剥离失败".into()));
        }

        self.need_initial_wait = false;
        self.cached_bgr.clear();
        self.cached_bgr.extend_from_slice(out_bgr);
        self.cached_size = (crop.width, crop.height);
        self.cached_exposure = exposure_scale;
        Ok(FrameOutcome::Captured((crop.width, crop.height)))
    }

    fn classify_d3d_err(&self, stage: &str, err: windows::core::Error) -> CaptureError {
        if is_device_lost_hr(err.code()) {
            return CaptureError::DeviceLost(format!("{stage}: {err}"));
        }
        // `GetDeviceRemovedReason` 返回任意 Err(_) 均表明设备已移除/挂起/内部异常，须重建设备。
        if let Err(reason) = unsafe { self.device.GetDeviceRemovedReason() } {
            return CaptureError::DeviceLost(format!("{stage} (removed): {reason}"));
        }
        CaptureError::Transient(format!("{stage}: {err}"))
    }
}

impl Drop for WgcHdrCapturer {
    fn drop(&mut self) {
        let _ = self.frame_pool.RemoveFrameArrived(self.frame_token);
        let _ = self.session.Close();
        let _ = self.frame_pool.Close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::{E_FAIL, S_OK};

    #[test]
    fn is_device_lost_hr_covers_all_dxgi_removal_codes() {
        for hr in [
            DXGI_ERROR_DEVICE_REMOVED,
            DXGI_ERROR_DEVICE_RESET,
            DXGI_ERROR_DEVICE_HUNG,
            DXGI_ERROR_DRIVER_INTERNAL_ERROR,
            DXGI_ERROR_ACCESS_LOST,
        ] {
            assert!(is_device_lost_hr(hr), "expected device-lost for {hr:?}");
        }
        assert!(!is_device_lost_hr(S_OK));
        assert!(!is_device_lost_hr(E_FAIL));
    }
}
