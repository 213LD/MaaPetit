//! 动态加载 `d3dcompiler_47.dll` 编译内嵌 `hdr_tonemap.hlsl` 及 WinRT/OS Build 辅助函数。
//!
//! 零静态 `d3dcompiler` 链接依赖：即使精简版 Windows 缺失 DLL 也不会阻止客户端启动，
//! 仅返回 `Err` 触发 8-bit 采集透明兜底。

use std::ffi::{c_char, c_void};
use std::mem::{size_of, zeroed};
use std::ptr;
use std::sync::OnceLock;
use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE};
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

const HLSL_SOURCE: &str = include_str!("hdr_tonemap.hlsl");
/// `D3DCOMPILE_IEEE_STRICTNESS | D3DCOMPILE_OPTIMIZATION_LEVEL3`。
const D3DCOMPILE_FLAGS: u32 = (1 << 13) | (1 << 15);

#[repr(C)]
struct RawD3DBlobVtbl {
    _query_interface: usize,
    _add_ref: usize,
    release: unsafe extern "system" fn(*mut RawD3DBlob) -> u32,
    get_buffer_pointer: unsafe extern "system" fn(*mut RawD3DBlob) -> *const c_void,
    get_buffer_size: unsafe extern "system" fn(*mut RawD3DBlob) -> usize,
}

#[repr(C)]
struct RawD3DBlob {
    vtbl: *const RawD3DBlobVtbl,
}

struct BlobGuard(*mut RawD3DBlob);

impl BlobGuard {
    fn as_bytes(&self) -> &[u8] {
        if self.0.is_null() {
            return &[];
        }
        unsafe {
            let vtbl = (*self.0).vtbl;
            let ptr = ((*vtbl).get_buffer_pointer)(self.0) as *const u8;
            let len = ((*vtbl).get_buffer_size)(self.0);
            if ptr.is_null() || len == 0 {
                &[]
            } else {
                std::slice::from_raw_parts(ptr, len)
            }
        }
    }
}

impl Drop for BlobGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                ((*(*self.0).vtbl).release)(self.0);
            }
        }
    }
}

type D3DCompileFn = unsafe extern "system" fn(
    p_src_data: *const c_void,
    src_data_size: usize,
    p_source_name: *const c_char,
    p_defines: *const c_void,
    p_include: *const c_void,
    p_entrypoint: *const c_char,
    p_target: *const c_char,
    flags1: u32,
    flags2: u32,
    pp_code: *mut *mut RawD3DBlob,
    pp_error_msgs: *mut *mut RawD3DBlob,
) -> i32;

static TONEMAP_SHADER_CACHE: OnceLock<Vec<u8>> = OnceLock::new();

/// 获取进程级缓存的 `hdr_tonemap.hlsl` (`cs_5_0`) DXBC 字节码；仅缓存成功结果。
pub fn cached_tonemap_shader() -> Result<&'static [u8], String> {
    if let Some(bytes) = TONEMAP_SHADER_CACHE.get() {
        return Ok(bytes.as_slice());
    }
    let compiled = compile_tonemap_shader_uncached()?;
    let _ = TONEMAP_SHADER_CACHE.set(compiled);
    Ok(TONEMAP_SHADER_CACHE
        .get()
        .expect("shader cache populated")
        .as_slice())
}

fn compile_tonemap_shader_uncached() -> Result<Vec<u8>, String> {
    let lib = unsafe { libloading::Library::new("d3dcompiler_47.dll") }
        .map_err(|e| format!("无法加载 d3dcompiler_47.dll: {e}"))?;
    let compile: libloading::Symbol<D3DCompileFn> = unsafe { lib.get(b"D3DCompile\0") }
        .map_err(|e| format!("d3dcompiler_47.dll 缺少 D3DCompile 导出: {e}"))?;

    let mut code_ptr: *mut RawD3DBlob = ptr::null_mut();
    let mut err_ptr: *mut RawD3DBlob = ptr::null_mut();
    let hr = unsafe {
        compile(
            HLSL_SOURCE.as_ptr() as *const c_void,
            HLSL_SOURCE.len(),
            b"hdr_tonemap.hlsl\0".as_ptr() as *const c_char,
            ptr::null(),
            ptr::null(),
            b"main\0".as_ptr() as *const c_char,
            b"cs_5_0\0".as_ptr() as *const c_char,
            D3DCOMPILE_FLAGS,
            0,
            &mut code_ptr,
            &mut err_ptr,
        )
    };
    let code = BlobGuard(code_ptr);
    let err = BlobGuard(err_ptr);
    if hr < 0 {
        let msg = String::from_utf8_lossy(err.as_bytes()).trim().to_string();
        return Err(format!("D3DCompile 失败 (hr=0x{:08X}): {msg}", hr as u32));
    }
    let bytes = code.as_bytes();
    if bytes.is_empty() {
        return Err("D3DCompile 返回空字节码".to_string());
    }
    Ok(bytes.to_vec())
}

/// 线程级 WinRT MTA 初始化：容忍已初始化（`S_FALSE`）及已设 STA（`RPC_E_CHANGED_MODE`）。
pub fn ensure_winrt_mta() {
    thread_local! {
        static INIT_DONE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }
    INIT_DONE.with(|flag| {
        if flag.get() {
            return;
        }
        match unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
            Ok(()) => flag.set(true),
            Err(e) if e.code() == S_FALSE || e.code() == RPC_E_CHANGED_MODE => flag.set(true),
            Err(e) => log::debug!("HDR WGC: RoInitialize 返回 {:?}，继续尝试创建帧池", e.code()),
        }
    });
}

/// 经 `ntdll!RtlGetVersion` 查询真实 Windows Build 号（避免 manifest 伪造的 `GetVersionEx`）。
pub fn windows_build_number() -> u32 {
    #[repr(C)]
    struct OsVersionInfoW {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform_id: u32,
        csd_version: [u16; 128],
    }
    type RtlGetVersionFn = unsafe extern "system" fn(*mut OsVersionInfoW) -> i32;
    let Ok(lib) = (unsafe { libloading::Library::new("ntdll.dll") }) else {
        return 0;
    };
    let Ok(func) = (unsafe { lib.get::<RtlGetVersionFn>(b"RtlGetVersion\0") }) else {
        return 0;
    };
    let mut info: OsVersionInfoW = unsafe { zeroed() };
    info.size = size_of::<OsVersionInfoW>() as u32;
    if unsafe { func(&mut info) } == 0 {
        info.build
    } else {
        0
    }
}

/// 按需重建的 `R8G8B8A8_UNORM` UAV + CPU Staging 纹理对。
pub struct OutputTargets {
    pub width: u32,
    pub height: u32,
    pub uav_tex: windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
    pub uav: windows::Win32::Graphics::Direct3D11::ID3D11UnorderedAccessView,
    pub staging: windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
}

/// 创建硬件 D3D11 设备（开启 `SetMultithreadProtected(true)`）、Compute Shader 与常量缓冲。
pub fn create_d3d11_pipeline(
    cb_bytes: u32,
) -> Result<
    (
        windows::Win32::Graphics::Direct3D11::ID3D11Device,
        windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
        windows::Win32::Graphics::Direct3D11::ID3D11ComputeShader,
        windows::Win32::Graphics::Direct3D11::ID3D11Buffer,
    ),
    String,
> {
    use windows::core::Interface;
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0};
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Buffer, ID3D11ComputeShader, ID3D11Device, ID3D11DeviceContext,
        ID3D11Multithread, D3D11_BIND_CONSTANT_BUFFER, D3D11_BUFFER_DESC, D3D11_CPU_ACCESS_WRITE,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11_USAGE_DYNAMIC,
    };

    let bytecode = cached_tonemap_shader()?;
    let levels = [D3D_FEATURE_LEVEL_11_0];
    let (mut dev_opt, mut ctx_opt): (Option<ID3D11Device>, Option<ID3D11DeviceContext>) = (None, None);
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            Some(&levels),
            D3D11_SDK_VERSION,
            Some(&mut dev_opt),
            None,
            Some(&mut ctx_opt),
        )
    }
    .map_err(|e| format!("D3D11CreateDevice 失败: {e}"))?;
    let device = dev_opt.ok_or_else(|| "D3D11Device 为空".to_string())?;
    let context = ctx_opt.ok_or_else(|| "D3D11DeviceContext 为空".to_string())?;
    if let Ok(mt) = context.cast::<ID3D11Multithread>() {
        unsafe {
            let _ = mt.SetMultithreadProtected(true);
        }
    }
    let mut shader_opt: Option<ID3D11ComputeShader> = None;
    unsafe { device.CreateComputeShader(bytecode, None, Some(&mut shader_opt)) }
        .map_err(|e| format!("CreateComputeShader 失败: {e}"))?;
    let shader = shader_opt.ok_or_else(|| "ComputeShader 为空".to_string())?;

    let cb_desc = D3D11_BUFFER_DESC {
        ByteWidth: cb_bytes,
        Usage: D3D11_USAGE_DYNAMIC,
        BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
        CPUAccessFlags: D3D11_CPU_ACCESS_WRITE.0 as u32,
        ..Default::default()
    };
    let mut cb_opt: Option<ID3D11Buffer> = None;
    unsafe { device.CreateBuffer(&cb_desc, None, Some(&mut cb_opt)) }
        .map_err(|e| format!("CreateBuffer 失败: {e}"))?;
    let cbuffer = cb_opt.ok_or_else(|| "ConstantBuffer 为空".to_string())?;
    Ok((device, context, shader, cbuffer))
}

/// 创建与当前客户区同尺寸的 UAV 纹理、UAV 视图与 CPU 可读 Staging 纹理。
pub fn create_output_targets(
    device: &windows::Win32::Graphics::Direct3D11::ID3D11Device,
    width: u32,
    height: u32,
) -> Result<OutputTargets, (&'static str, windows::core::Error)> {
    use windows::Win32::Graphics::Direct3D11::{
        ID3D11Texture2D, ID3D11UnorderedAccessView, D3D11_BIND_SHADER_RESOURCE,
        D3D11_BIND_UNORDERED_ACCESS, D3D11_CPU_ACCESS_READ, D3D11_TEXTURE2D_DESC,
        D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_SAMPLE_DESC};

    let sample = DXGI_SAMPLE_DESC { Count: 1, Quality: 0 };
    let uav_desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_R8G8B8A8_UNORM,
        SampleDesc: sample,
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: (D3D11_BIND_UNORDERED_ACCESS.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
        ..Default::default()
    };
    let mut uav_tex_opt: Option<ID3D11Texture2D> = None;
    unsafe { device.CreateTexture2D(&uav_desc, None, Some(&mut uav_tex_opt)) }
        .map_err(|e| ("CreateTexture2D(UAV)", e))?;
    let uav_tex = uav_tex_opt.expect("D3D11 returned S_OK with null UAV texture");

    let mut uav_opt: Option<ID3D11UnorderedAccessView> = None;
    unsafe { device.CreateUnorderedAccessView(&uav_tex, None, Some(&mut uav_opt)) }
        .map_err(|e| ("CreateUnorderedAccessView", e))?;
    let uav = uav_opt.expect("D3D11 returned S_OK with null UAV");

    let stg_desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_R8G8B8A8_UNORM,
        SampleDesc: sample,
        Usage: D3D11_USAGE_STAGING,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
        ..Default::default()
    };
    let mut stg_opt: Option<ID3D11Texture2D> = None;
    unsafe { device.CreateTexture2D(&stg_desc, None, Some(&mut stg_opt)) }
        .map_err(|e| ("CreateTexture2D(Staging)", e))?;
    let staging = stg_opt.expect("D3D11 returned S_OK with null staging texture");

    Ok(OutputTargets { width, height, uav_tex, uav, staging })
}
