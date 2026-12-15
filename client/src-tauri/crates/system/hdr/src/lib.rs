//! Windows HDR WGC FP16 采集与 GPU 色调映射模块（GitHub Issue #50）。
//!
//! - 跨平台导出 `HdrCaptureMode`、`HdrRuntimeConfig` 与纯数学/像素处理函数，便于离线单测；
//! - Windows 平台额外提供显示器 HDR/参考白探测（`display`）、WGC FP16 + D3D11 Compute Shader
//!   采集（`wgc_capture`）与零 PNG 编解码 `CustomController` 代理（`controller_proxy`）。

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU16, AtomicU8, Ordering};

#[cfg(windows)]
mod controller_proxy;
#[cfg(windows)]
mod display;
#[cfg(windows)]
mod ffi;
#[cfg(target_os = "macos")]
pub mod macos_capture;
mod managed;
#[cfg(windows)]
mod shader;
#[cfg(windows)]
mod wgc_capture;

#[cfg(windows)]
pub use ffi::HdrControllerHandle;
#[cfg(target_os = "macos")]
pub use macos_capture::MacOSStreamControllerHandle;
pub use managed::{BoundAgentClient, BoundTasker, ManagedController};

/// `compute_client_crop_best` 允许的 DPI/DWM 坐标取整误差上限（像素）。
pub const CROP_ROUNDING_TOLERANCE_PX: i64 = 2;

/// SDR 参考白默认回退值（ITU-R BT.2408 推荐 203 nit）。
pub const DEFAULT_SDR_WHITE_NITS: f32 = 203.0;
pub const MIN_SDR_WHITE_NITS: f32 = 80.0;
pub const MAX_SDR_WHITE_NITS: f32 = 1000.0;

/// 亮度补偿百分比范围（默认 100%）。
pub const DEFAULT_HDR_BRIGHTNESS: u16 = 100;
pub const MIN_HDR_BRIGHTNESS: u16 = 50;
pub const MAX_HDR_BRIGHTNESS: u16 = 150;

/// scRGB FP16 最大有限正值（IEEE-754 half precision max）。
#[cfg(test)]
const FP16_MAX: f32 = 65504.0;
/// Max-RGB 高光肩部压缩拐点（`<= 0.6` 保持线性，避免破坏中暗部色彩与 UI 模板）。
#[cfg(test)]
const TONEMAP_KNEE: f32 = 0.6;

/// HDR 画面兼容采集模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum HdrCaptureMode {
    /// 自动识别目标窗口所在显示器是否开启 HDR（排除 Win11 ACM）。
    #[default]
    Auto,
    /// 强制走 WGC FP16 + GPU 色调映射。
    Force,
    /// 关闭兼容包装，直接使用原生 `Win32Controller` 8-bit 采集。
    Off,
}

impl HdrCaptureMode {
    pub fn from_str_lossy(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "force" => Self::Force,
            "off" => Self::Off,
            _ => Self::Auto,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Force => "force",
            Self::Off => "off",
        }
    }

    /// 是否需要启用外层 `CustomController` 代理（`Auto` / `Force` 共享同一池键，支持免重连热切）。
    pub fn uses_proxy(self) -> bool {
        !matches!(self, Self::Off)
    }

    fn to_u8(self) -> u8 {
        match self {
            Self::Auto => 0,
            Self::Force => 1,
            Self::Off => 2,
        }
    }

    fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Force,
            2 => Self::Off,
            _ => Self::Auto,
        }
    }
}

/// 客户区在 WGC 窗口帧纹理内的精确裁剪矩形。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientCrop {
    pub left: u32,
    pub top: u32,
    pub width: u32,
    pub height: u32,
}

/// 全局无锁原子运行时配置：允许在运行中实时拖动亮度滑块或切换 `auto <-> force` 而无需重连控制器。
pub struct HdrRuntimeConfig {
    mode: AtomicU8,
    brightness: AtomicU16,
}

impl HdrRuntimeConfig {
    pub const fn new() -> Self {
        Self {
            mode: AtomicU8::new(0), // Auto
            brightness: AtomicU16::new(DEFAULT_HDR_BRIGHTNESS),
        }
    }

    pub fn mode(&self) -> HdrCaptureMode {
        HdrCaptureMode::from_u8(self.mode.load(Ordering::Relaxed))
    }

    pub fn brightness(&self) -> u16 {
        self.brightness.load(Ordering::Relaxed)
    }

    pub fn set(&self, mode: HdrCaptureMode, brightness: u16) {
        self.mode.store(mode.to_u8(), Ordering::Relaxed);
        self.brightness.store(
            brightness.clamp(MIN_HDR_BRIGHTNESS, MAX_HDR_BRIGHTNESS),
            Ordering::Relaxed,
        );
    }

    pub fn set_mode(&self, mode: HdrCaptureMode) {
        self.mode.store(mode.to_u8(), Ordering::Relaxed);
    }

    pub fn set_brightness(&self, brightness: u16) {
        self.brightness.store(
            brightness.clamp(MIN_HDR_BRIGHTNESS, MAX_HDR_BRIGHTNESS),
            Ordering::Relaxed,
        );
    }
}

impl Default for HdrRuntimeConfig {
    fn default() -> Self {
        Self::new()
    }
}

static GLOBAL_HDR_CONFIG: HdrRuntimeConfig = HdrRuntimeConfig::new();

/// 获取全局 HDR 运行时配置引用。
pub fn global_config() -> &'static HdrRuntimeConfig {
    &GLOBAL_HDR_CONFIG
}

/// 将 `DISPLAYCONFIG_SDR_WHITE_LEVEL.SDRWhiteLevel` 原始值换算为 nit。
///
/// Windows 定义 `SDRWhiteLevel` 以 `1000 = 80 nit`（步长 `0.08 nit`）编码；`0` 表示未知，回退 `203.0 nit`。
pub fn sdr_white_level_to_nits(raw: u32) -> f32 {
    if raw == 0 {
        return DEFAULT_SDR_WHITE_NITS;
    }
    (raw as f32 * 0.08).clamp(MIN_SDR_WHITE_NITS, MAX_SDR_WHITE_NITS)
}

/// 计算 scRGB 线性曝光归一化系数：`(80.0 / white_nits) * (brightness_pct / 100.0)`。
///
/// scRGB 中 `1.0` 对应 `80 nit`，因此除以显示器 SDR 参考白可将 SDR 白色重新锚定到 `1.0`。
pub fn compute_exposure_scale(white_nits: f32, brightness_pct: u16) -> f32 {
    let safe_nits = if white_nits.is_finite() {
        white_nits.clamp(MIN_SDR_WHITE_NITS, MAX_SDR_WHITE_NITS)
    } else {
        DEFAULT_SDR_WHITE_NITS
    };
    let safe_pct = brightness_pct.clamp(MIN_HDR_BRIGHTNESS, MAX_HDR_BRIGHTNESS) as f32 / 100.0;
    (80.0 / safe_nits) * safe_pct
}

/// 清洗单通道 FP16 线性值：`NaN`/`-Inf`/负值归零，`+Inf` 或超大值钳位至 `65504.0`。
#[inline]
#[cfg(test)]
fn sanitize_hdr_channel(v: f32) -> f32 {
    if v.is_nan() || v <= 0.0 {
        0.0
    } else if !v.is_finite() || v > FP16_MAX {
        FP16_MAX
    } else {
        v
    }
}

/// Max-RGB 保色相色调映射（与 `hdr_tonemap.hlsl` 算法逐项镜像）。
///
/// 三通道按同一比例 `mapped / peak` 缩放，保证红线、金边鱼、咬钩图标等 HSV 色相不漂移。
#[cfg(test)]
fn tonemap_max_rgb(rgb: [f32; 3], exposure_scale: f32) -> [f32; 3] {
    let scale = if exposure_scale.is_finite() && exposure_scale > 0.0 {
        exposure_scale
    } else {
        0.0
    };
    let r = sanitize_hdr_channel(rgb[0]) * scale;
    let g = sanitize_hdr_channel(rgb[1]) * scale;
    let b = sanitize_hdr_channel(rgb[2]) * scale;
    let peak = r.max(g).max(b);
    if peak <= 0.0 {
        return [0.0, 0.0, 0.0];
    }
    let mapped = if peak <= TONEMAP_KNEE {
        peak
    } else {
        let head = 1.0 - TONEMAP_KNEE; // 0.4
        TONEMAP_KNEE + head * (1.0 - (-(peak - TONEMAP_KNEE) / head).exp())
    };
    let ratio = mapped / peak;
    [
        (r * ratio).clamp(0.0, 1.0),
        (g * ratio).clamp(0.0, 1.0),
        (b * ratio).clamp(0.0, 1.0),
    ]
}

/// 标准 IEC 61966-2-1 sRGB OETF 编码。
#[cfg(test)]
fn encode_srgb(v: f32) -> f32 {
    let x = if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.0 };
    if x <= 0.0031308 {
        12.92 * x
    } else {
        (1.055 * x.powf(1.0 / 2.4) - 0.055).clamp(0.0, 1.0)
    }
}

/// 由窗口外框（`DWMWA_EXTENDED_FRAME_BOUNDS` 或 `GetWindowRect`）、客户区屏幕原点与尺寸、
/// 以及 WGC 实际纹理尺寸安全计算客户区裁剪区域；越界或零尺寸返回 `None`。
#[cfg(test)]
fn compute_client_crop(
    frame_rect: [i32; 4],
    client_origin: [i32; 2],
    client_size: [i32; 2],
    tex_size: [u32; 2],
) -> Option<ClientCrop> {
    let [tex_w, tex_h] = tex_size;
    let [cli_w, cli_h] = client_size;
    if tex_w == 0 || tex_h == 0 || cli_w <= 0 || cli_h <= 0 {
        return None;
    }
    let [fl, ft, fr, fb] = frame_rect;
    if fr <= fl || fb <= ft {
        return None;
    }
    let rel_left = i64::from(client_origin[0]) - i64::from(fl);
    let rel_top = i64::from(client_origin[1]) - i64::from(ft);
    if rel_left < 0 || rel_top < 0 {
        return None;
    }
    let left = u32::try_from(rel_left).ok()?;
    let top = u32::try_from(rel_top).ok()?;
    let width = u32::try_from(cli_w).ok()?;
    let height = u32::try_from(cli_h).ok()?;
    if left.checked_add(width)? > tex_w || top.checked_add(height)? > tex_h {
        return None;
    }
    Some(ClientCrop {
        left,
        top,
        width,
        height,
    })
}

fn compute_client_crop_tolerant(
    frame_rect: [i32; 4],
    client_origin: [i32; 2],
    client_size: [i32; 2],
    tex_size: [u32; 2],
    tol_px: i64,
) -> Option<ClientCrop> {
    let [tex_w, tex_h] = tex_size;
    let [cli_w, cli_h] = client_size;
    if tex_w == 0 || tex_h == 0 || cli_w <= 0 || cli_h <= 0 {
        return None;
    }
    let [fl, ft, fr, fb] = frame_rect;
    if fr <= fl || fb <= ft {
        return None;
    }
    let rel_left = i64::from(client_origin[0]) - i64::from(fl);
    let rel_top = i64::from(client_origin[1]) - i64::from(ft);
    if rel_left < -tol_px || rel_top < -tol_px {
        return None;
    }
    let left = u32::try_from(rel_left.max(0)).ok()?;
    let top = u32::try_from(rel_top.max(0)).ok()?;
    if left >= tex_w || top >= tex_h {
        return None;
    }
    let raw_right = i64::from(left) + i64::from(cli_w);
    let raw_bottom = i64::from(top) + i64::from(cli_h);
    if raw_right - i64::from(tex_w) > tol_px || raw_bottom - i64::from(tex_h) > tol_px {
        return None;
    }
    let width = u32::try_from(cli_w).ok()?.min(tex_w - left);
    let height = u32::try_from(cli_h).ok()?.min(tex_h - top);
    if width == 0 || height == 0 {
        return None;
    }
    Some(ClientCrop {
        left,
        top,
        width,
        height,
    })
}

/// 在 `DWMWA_EXTENDED_FRAME_BOUNDS` 与 `GetWindowRect` 双矩形中选取尺寸最接近 WGC `ContentSize`
/// （`|rw - tw| + |rh - th|` 最小，平局优先 DWM）的外框计算客户区裁剪，并容忍/钳位至多 2px
/// 的 125%/150% DPI 取整误差，避免不可见 ~7px DWM 边框导致偏裁或误报越界。
pub fn compute_client_crop_best(
    dwm_rect: Option<[i32; 4]>,
    window_rect: Option<[i32; 4]>,
    client_origin: [i32; 2],
    client_size: [i32; 2],
    tex_size: [u32; 2],
) -> Option<ClientCrop> {
    let dist = |r: [i32; 4]| -> i64 {
        let rw = i64::from(r[2]) - i64::from(r[0]);
        let rh = i64::from(r[3]) - i64::from(r[1]);
        (rw - i64::from(tex_size[0])).abs() + (rh - i64::from(tex_size[1])).abs()
    };
    let ordered: [Option<[i32; 4]>; 2] = match (dwm_rect, window_rect) {
        (Some(d), Some(w)) if dist(w) < dist(d) => [Some(w), Some(d)],
        (d, w) => [d, w],
    };
    ordered
        .into_iter()
        .flatten()
        .find_map(|rect| {
            compute_client_crop_tolerant(
                rect,
                client_origin,
                client_size,
                tex_size,
                CROP_ROUNDING_TOLERANCE_PX,
            )
        })
}

/// 严格按 D3D11 Staging 纹理的 `row_pitch` 逐行剥离 4 通道 `[B, G, R, A]` 中的 Alpha，
/// 输出紧凑 `CV_8UC3` BGR 字节缓冲（Compute Shader 已将 BGR 排布写入 `R8G8B8A8_UNORM`，零通道交换）。
pub fn strip_bgra_to_bgr(
    src: &[u8],
    row_pitch: usize,
    width: usize,
    height: usize,
    dst: &mut Vec<u8>,
) -> bool {
    if width == 0 || height == 0 {
        return false;
    }
    let Some(min_row_bytes) = width.checked_mul(4) else {
        return false;
    };
    if row_pitch < min_row_bytes {
        return false;
    }
    // D3D11 允许最后一行仅保留有效像素字节，检查 `(height - 1) * row_pitch + min_row_bytes`。
    let Some(required_src) = (height - 1)
        .checked_mul(row_pitch)
        .and_then(|v| v.checked_add(min_row_bytes))
    else {
        return false;
    };
    if src.len() < required_src {
        return false;
    }
    let Some(out_len) = width.checked_mul(height).and_then(|v| v.checked_mul(3)) else {
        return false;
    };
    dst.clear();
    dst.reserve(out_len);
    for y in 0..height {
        let row_start = y * row_pitch;
        let row = &src[row_start..row_start + min_row_bytes];
        for px in row.as_chunks::<4>().0 {
            dst.push(px[0]);
            dst.push(px[1]);
            dst.push(px[2]);
        }
    }
    debug_assert_eq!(dst.len(), out_len);
    true
}

/// 解析 Win11 24H2 `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2.activeColorMode`。
///
/// 返回 `(is_hdr, is_acm)`：`2` 为真 HDR，`1` 为 SDR 自动色彩管理（ACM，不应误判为 HDR），其余为 SDR。
pub fn parse_advanced_color_info_2(active_color_mode: i32) -> (bool, bool) {
    match active_color_mode {
        2 => (true, false),
        1 => (false, true),
        _ => (false, false),
    }
}

/// 解析旧版 `DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO.value` 位标志。
///
/// bit 1 = `advancedColorEnabled`，bit 3 = `advancedColorForceDisabled`。
pub fn parse_advanced_color_info_v1(flags: u32) -> bool {
    let enabled = (flags & (1 << 1)) != 0;
    let force_disabled = (flags & (1 << 3)) != 0;
    enabled && !force_disabled
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn white_level_and_exposure_scale_clamp_and_fallback() {
        assert!((sdr_white_level_to_nits(0) - 203.0).abs() < 1e-4);
        assert!((sdr_white_level_to_nits(1000) - 80.0).abs() < 1e-4);
        assert!((sdr_white_level_to_nits(3000) - 240.0).abs() < 1e-4);
        assert!((sdr_white_level_to_nits(500) - 80.0).abs() < 1e-4);
        assert!((sdr_white_level_to_nits(20000) - 1000.0).abs() < 1e-4);

        assert!((compute_exposure_scale(80.0, 100) - 1.0).abs() < 1e-6);
        assert!((compute_exposure_scale(160.0, 100) - 0.5).abs() < 1e-6);
        assert!((compute_exposure_scale(160.0, 150) - 0.75).abs() < 1e-6);
        assert!((compute_exposure_scale(160.0, 200) - 0.75).abs() < 1e-6); // 钳位 150
        assert!((compute_exposure_scale(160.0, 10) - 0.25).abs() < 1e-6); // 钳位 50
        assert!((compute_exposure_scale(f32::NAN, 100) - (80.0 / 203.0)).abs() < 1e-6);
    }

    #[test]
    fn tonemap_linear_below_knee_preserves_hue_and_sanitizes() {
        // <= 0.6 严格线性
        let low = tonemap_max_rgb([0.2, 0.4, 0.6], 1.0);
        assert!((low[0] - 0.2).abs() < 1e-6);
        assert!((low[1] - 0.4).abs() < 1e-6);
        assert!((low[2] - 0.6).abs() < 1e-6);

        // > 0.6 平滑肩部压缩且严格保持 R:G:B 比例（保色相）
        let high = tonemap_max_rgb([4.0, 2.0, 1.0], 1.0);
        let expected_peak = 0.6 + 0.4 * (1.0 - (-(4.0_f32 - 0.6) / 0.4).exp());
        assert!((high[0] - expected_peak).abs() < 1e-6);
        assert!((high[0] / high[1] - 2.0).abs() < 1e-5);
        assert!((high[1] / high[2] - 2.0).abs() < 1e-5);
        assert!(high.iter().all(|&c| (0.0..=1.0).contains(&c)));

        // NaN / -Inf / 负值归零，+Inf 钳位到 FP16_MAX 后安全落入 [0, 1]
        let bad = tonemap_max_rgb([f32::NAN, f32::NEG_INFINITY, -3.5], 1.0);
        assert_eq!(bad, [0.0, 0.0, 0.0]);
        let inf = tonemap_max_rgb([f32::INFINITY, 0.0, 0.0], 1.0);
        assert!(inf[0].is_finite() && inf[0] <= 1.0 && inf[0] > 0.99);
        assert_eq!(inf[1], 0.0);
    }

    #[test]
    fn srgb_encoding_boundaries() {
        assert_eq!(encode_srgb(0.0), 0.0);
        assert_eq!(encode_srgb(-0.2), 0.0);
        assert!((encode_srgb(0.003) - 12.92 * 0.003).abs() < 1e-6);
        assert!((encode_srgb(1.0) - 1.0).abs() < 1e-6);
        assert!((encode_srgb(0.5) - 0.7353569).abs() < 1e-4);
    }

    #[test]
    fn client_crop_bounds_and_rejections() {
        assert_eq!(compute_client_crop([100, 50, 1396, 809], [108, 81], [1280, 720], [1296, 759]),
            Some(ClientCrop { left: 8, top: 31, width: 1280, height: 720 }));
        // 副屏负坐标窗口
        assert_eq!(compute_client_crop([-1920, 0, 0, 1080], [-1920, 0], [1920, 1080], [1920, 1080]),
            Some(ClientCrop { left: 0, top: 0, width: 1920, height: 1080 }));
        // 越界/零尺寸/负偏移一律拒绝
        assert_eq!(compute_client_crop([100, 50, 1396, 809], [99, 81], [1280, 720], [1296, 759]), None);
        assert_eq!(compute_client_crop([100, 50, 1396, 809], [108, 81], [1280, 720], [1280, 720]), None);
        assert_eq!(compute_client_crop([0, 0, 100, 100], [0, 0], [0, 100], [100, 100]), None);
    }

    #[test]
    fn client_crop_best_aligns_dwm_and_window_rect_with_dpi_tolerance() {
        // ~7px 不可见 DWM 缩放边框：GetWindowRect=1294x749，DWM=1280x742，客户区=1280x720
        let win_rc = Some([93, 50, 1387, 799]);
        let dwm_rc = Some([100, 50, 1380, 792]);
        let cli_org = [100, 72];
        let cli_sz = [1280, 720];

        // 若 WGC ContentSize 包含不可见边框，应选 GetWindowRect（left=7）而非 DWM（left=0）
        assert_eq!(
            compute_client_crop_best(dwm_rc, win_rc, cli_org, cli_sz, [1294, 749]),
            Some(ClientCrop { left: 7, top: 22, width: 1280, height: 720 })
        );
        // 若 WGC ContentSize 为可见 DWM 边框，应选 DWM（left=0）
        assert_eq!(
            compute_client_crop_best(dwm_rc, win_rc, cli_org, cli_sz, [1280, 742]),
            Some(ClientCrop { left: 0, top: 22, width: 1280, height: 720 })
        );
        // 125% DPI 物理坐标 1-2px 取整误差应安全钳位而非误报越界
        assert_eq!(
            compute_client_crop_best(
                Some([126, 63, 1726, 1001]), // rel_left=-1, bottom overshoot=+1
                Some([117, 63, 1735, 1010]),
                [125, 102],
                [1601, 900],
                [1600, 938],
            ),
            Some(ClientCrop { left: 0, top: 39, width: 1600, height: 899 })
        );
        // 150% DPI 物理尺寸（1920x1080 客户区 + 11px 不可见边框 + 47px 标题栏）
        assert_eq!(
            compute_client_crop_best(
                Some([150, 75, 2070, 1202]),
                Some([139, 75, 2081, 1213]),
                [150, 122],
                [1920, 1080],
                [1942, 1138],
            ),
            Some(ClientCrop { left: 11, top: 47, width: 1920, height: 1080 })
        );
        // 超过 2px 容差的真实越界仍应拒绝
        assert_eq!(
            compute_client_crop_best(Some([100, 50, 1380, 770]), None, [97, 50], [1280, 720], [1280, 720]),
            None
        );
        assert_eq!(
            compute_client_crop_best(Some([100, 50, 1380, 770]), None, [100, 50], [1283, 720], [1280, 720]),
            None
        );
    }

    #[test]
    fn strip_bgra_to_bgr_respects_row_pitch_and_rejects_short_buf() {
        // 2x2 图像，每行有效 8 字节，row_pitch=16（含 8 字节 GPU 对齐填充）
        let mut src = vec![0xEEu8; 16 + 8]; // 第二行仅保留有效 8 字节也应合法
        src[0..8].copy_from_slice(&[1, 2, 3, 255, 4, 5, 6, 255]);
        src[16..24].copy_from_slice(&[7, 8, 9, 255, 10, 11, 12, 255]);
        let mut dst = Vec::new();
        assert!(strip_bgra_to_bgr(&src, 16, 2, 2, &mut dst));
        assert_eq!(dst, vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

        // row_pitch 不足或缓冲截断
        assert!(!strip_bgra_to_bgr(&src, 4, 2, 2, &mut dst));
        assert!(!strip_bgra_to_bgr(&src[..23], 16, 2, 2, &mut dst));
        assert!(!strip_bgra_to_bgr(&src, 16, 0, 2, &mut dst));
    }

    #[test]
    fn display_config_v2_excludes_acm_and_v1_checks_force_disabled() {
        assert_eq!(parse_advanced_color_info_2(0), (false, false)); // SDR
        assert_eq!(parse_advanced_color_info_2(1), (false, true)); // Win11 ACM（非 HDR）
        assert_eq!(parse_advanced_color_info_2(2), (true, false)); // HDR
        assert_eq!(parse_advanced_color_info_2(99), (false, false));

        assert!(!parse_advanced_color_info_v1(0b0001)); // 仅 supported
        assert!(parse_advanced_color_info_v1(0b0011)); // enabled 且未 forceDisabled
        assert!(!parse_advanced_color_info_v1(0b1011)); // forceDisabled 置位
    }

    #[test]
    fn runtime_config_atomic_updates_and_clamps() {
        let cfg = HdrRuntimeConfig::new();
        assert_eq!(cfg.mode(), HdrCaptureMode::Auto);
        assert_eq!(cfg.brightness(), 100);
        cfg.set(HdrCaptureMode::Force, 220);
        assert_eq!(cfg.mode(), HdrCaptureMode::Force);
        assert_eq!(cfg.brightness(), 150);
        cfg.set(HdrCaptureMode::Off, 10);
        assert_eq!(cfg.mode(), HdrCaptureMode::Off);
        assert_eq!(cfg.brightness(), 50);
        assert!(!HdrCaptureMode::Off.uses_proxy());
        assert!(HdrCaptureMode::Auto.uses_proxy());
        assert!(HdrCaptureMode::Force.uses_proxy());
    }

    #[cfg(windows)]
    #[test]
    fn hlsl_compiles_via_d3dcompiler_47_smoke() {
        let first = shader::cached_tonemap_shader()
            .expect("d3dcompiler_47.dll 应能零错误编译 hdr_tonemap.hlsl");
        let second = shader::cached_tonemap_shader()
            .expect("cached_tonemap_shader 第二次调用应命中 OnceLock 缓存");
        assert!(first.len() > 64, "DXBC 字节码异常过短: {}", first.len());
        assert_eq!(first.as_ptr(), second.as_ptr(), "DXBC 字节码应复用同一静态缓存");
    }
}
